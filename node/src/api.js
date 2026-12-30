import express from 'express';
import db from './db.js';
import { verifySignature, canonical, sha256, addressFromPubkey } from './crypto.js';
import { CONFIG } from './config.js';
import { broadcastTx } from './p2p.js';

const app = express();
app.use(express.json());

function toBigInt(v) {
  return BigInt(v || 0);
}

function getBal(addr) {
  return toBigInt(db.prepare('SELECT amount FROM balances WHERE address = ?').get(addr)?.amount);
}

function getStk(addr) {
  return toBigInt(db.prepare('SELECT amount FROM stakes WHERE address = ?').get(addr)?.amount);
}

function setBal(addr, v) {
  db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?')
    .run(addr, v.toString(), v.toString());
}

function setStk(addr, v) {
  db.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?')
    .run(addr, v.toString(), v.toString());
}

app.get('/balance/:addr', (req, res) => {
  res.json({
    balance: Number(getBal(req.params.addr)) / CONFIG.SATOSHI,
    staked: Number(getStk(req.params.addr)) / CONFIG.SATOSHI,
    balance_sat: getBal(req.params.addr).toString(),
    staked_sat: getStk(req.params.addr).toString(),
  });
});

app.get('/nonce/:addr', (req, res) => {
  const n = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(req.params.addr);
  res.json({ nonce: n?.nonce || 0 });
});

app.get('/supply', (_req, res) => {
  const blocks = db.prepare('SELECT reward FROM blocks').all();
  let minted = 0n;
  for (const b of blocks) minted += toBigInt(b.reward);
  const pool = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get()?.value);
  res.json({
    minted: Number(minted) / CONFIG.SATOSHI,
    net_pool: Number(pool) / CONFIG.SATOSHI,
    max_supply: CONFIG.MAX_SUPPLY,
  });
});

app.post('/tx', (req, res) => {
  const tx = req.body;
  const { type, from, to, amount, data, nonce, pubkey, signature } = tx;

  if (!['transfer', 'stake', 'unstake'].includes(type)) {
    return res.status(400).json({ error: 'invalid type' });
  }
  if (typeof from !== 'string' || !from.startsWith('RNG')) {
    return res.status(400).json({ error: 'invalid from address' });
  }
  if (typeof to !== 'string' || !to.startsWith('RNG')) {
    return res.status(400).json({ error: 'invalid to address' });
  }
  if (typeof amount !== 'number' || amount <= 0) {
    return res.status(400).json({ error: 'invalid amount' });
  }
  if (data && (typeof data !== 'string' || data.length > 128)) {
    return res.status(400).json({ error: 'data must be <= 128 chars' });
  }
  if (addressFromPubkey(pubkey) !== from) {
    return res.status(400).json({ error: 'pubkey does not match from' });
  }

  const msg = sha256(canonical({ type, from, to, amount, data: data || '', nonce, pubkey }));
  if (!verifySignature(pubkey, msg, signature)) {
    return res.status(400).json({ error: 'invalid signature' });
  }

  const curNonce = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(from)?.nonce || 0;
  if (nonce !== curNonce) {
    return res.status(400).json({ error: 'invalid nonce', expected: curNonce });
  }

  const amountSat = BigInt(Math.round(amount * CONFIG.SATOSHI));
  const bal = getBal(from);
  const stk = getStk(from);

  if (type === 'transfer') {
    if (bal < amountSat + CONFIG.FEE_SAT) {
      return res.status(400).json({ error: 'insufficient balance for amount + fee' });
    }
    setBal(from, bal - amountSat - CONFIG.FEE_SAT);
    setBal(to, getBal(to) + amountSat);
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('fees_pending', '0')").run();
    db.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT) WHERE key = 'fees_pending'")
      .run(CONFIG.FEE_SAT.toString());
  } else if (type === 'stake') {
    if (bal < amountSat) {
      return res.status(400).json({ error: 'insufficient balance for stake' });
    }
    setBal(from, bal - amountSat);
    setStk(from, stk + amountSat);
  } else if (type === 'unstake') {
    if (stk < amountSat) {
      return res.status(400).json({ error: 'insufficient stake' });
    }
    setStk(from, stk - amountSat);
    setBal(from, bal + amountSat);
  }

  db.prepare('INSERT INTO nonces (address, nonce) VALUES (?, 1) ON CONFLICT(address) DO UPDATE SET nonce = nonce + 1')
    .run(from);

  const txid = sha256(canonical(tx));
  db.prepare(`INSERT OR IGNORE INTO txs (txid, type, from_addr, to_addr, amount, data, nonce, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed')`).run(
    txid, type, from, to, amountSat.toString(), data || '', nonce
  );

  broadcastTx(tx);

  res.json({ ok: true, txid });
});

export function startApi() {
  app.listen(CONFIG.API_PORT, () => {
    console.log(`[api] listening on :${CONFIG.API_PORT}`);
  });
}