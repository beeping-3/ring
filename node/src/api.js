import express from 'express';
import db, { runTx } from './db.js';
import { verifySignature, canonical, sha256, addressFromPubkey, isValidAddress } from './crypto.js';
import { CONFIG } from './config.js';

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
  db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = excluded.amount')
    .run(addr, v.toString());
}

function setStk(addr, v) {
  db.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = excluded.amount')
    .run(addr, v.toString());
}

function parseAmountSat(tx) {
  if (typeof tx.amount_sat === 'string' && /^\d+$/.test(tx.amount_sat)) {
    const v = BigInt(tx.amount_sat);
    return v > 0n ? v : null;
  }
  if (typeof tx.amount === 'number' && Number.isFinite(tx.amount) && tx.amount > 0) {
    return BigInt(Math.round(tx.amount * Number(CONFIG.SATOSHI)));
  }
  return null;
}

export function computeTxId(tx) {
  return sha256(canonical({
    type: tx.type,
    from: tx.from,
    to: tx.to,
    amount_sat: tx.amount_sat,
    data: tx.data || '',
    nonce: tx.nonce,
    pubkey: tx.pubkey,
    signature: tx.signature,
  }));
}

export function submitTransaction(rawTx) {
  const { type, from, to, data, nonce, pubkey, signature } = rawTx || {};
  if (!['transfer', 'stake', 'unstake'].includes(type)) return { ok: false, status: 400, error: 'invalid type' };
  if (!isValidAddress(from)) return { ok: false, status: 400, error: 'invalid from address' };
  if (!isValidAddress(to)) return { ok: false, status: 400, error: 'invalid to address' };
  if (data !== undefined && (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > 128)) {
    return { ok: false, status: 400, error: 'data must be <= 128 bytes' };
  }
  if (typeof nonce !== 'number' || !Number.isInteger(nonce) || nonce < 0) {
    return { ok: false, status: 400, error: 'invalid nonce' };
  }
  if (addressFromPubkey(pubkey) !== from) return { ok: false, status: 400, error: 'pubkey does not match from' };

  const amountSat = parseAmountSat(rawTx);
  if (!amountSat) return { ok: false, status: 400, error: 'invalid amount' };

  const cleanData = data || '';
  const payload = { type, from, to, amount_sat: amountSat.toString(), data: cleanData, nonce, pubkey };
  const msg = sha256(canonical(payload));
  if (!verifySignature(pubkey, msg, signature)) return { ok: false, status: 400, error: 'invalid signature' };

  const fullTx = { ...payload, signature };
  const txid = computeTxId(fullTx);

  return runTx(() => {
    const existing = db.prepare('SELECT txid FROM txs WHERE txid = ?').get(txid);
    if (existing) return { ok: true, status: 200, txid, duplicate: true };

    const curNonce = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(from)?.nonce || 0;
    if (nonce !== curNonce) return { ok: false, status: 400, error: 'invalid nonce', expected: curNonce };

    const bal = getBal(from);
    const stk = getStk(from);

    if (type === 'transfer') {
      if (bal < amountSat + CONFIG.FEE_SAT) return { ok: false, status: 400, error: 'insufficient balance' };
      setBal(from, bal - amountSat - CONFIG.FEE_SAT);
      setBal(to, getBal(to) + amountSat);
      const pendingFees = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'fees_pending'").get()?.value);
      db.prepare("INSERT INTO meta (key, value) VALUES ('fees_pending', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run((pendingFees + CONFIG.FEE_SAT).toString());
    } else if (type === 'stake') {
      if (bal < amountSat) return { ok: false, status: 400, error: 'insufficient balance for stake' };
      setBal(from, bal - amountSat);
      setStk(from, stk + amountSat);
    } else if (type === 'unstake') {
      if (stk < amountSat) return { ok: false, status: 400, error: 'insufficient stake' };
      setStk(from, stk - amountSat);
      setBal(from, bal + amountSat);
    }

    db.prepare('INSERT INTO nonces (address, nonce) VALUES (?, 1) ON CONFLICT(address) DO UPDATE SET nonce = nonce + 1')
      .run(from);

    db.prepare(`INSERT INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'confirmed')`).run(
      txid, type, from, to, amountSat.toString(), cleanData, nonce, pubkey, signature
    );

    return { ok: true, status: 200, txid, tx: fullTx };
  });
}

export function startApi(onNewTx) {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/health', (_req, res) => {
    const last = db.prepare('SELECT idx, hash FROM blocks ORDER BY idx DESC LIMIT 1').get();
    res.json({ ok: true, height: last ? last.idx : -1, tip: last ? last.hash : null });
  });

  app.get('/balance/:addr', (req, res) => {
    const bal = getBal(req.params.addr);
    const stk = getStk(req.params.addr);
    res.json({
      balance: Number(bal) / Number(CONFIG.SATOSHI),
      staked: Number(stk) / Number(CONFIG.SATOSHI),
      balance_sat: bal.toString(),
      staked_sat: stk.toString(),
    });
  });

  app.get('/nonce/:addr', (req, res) => {
    const row = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(req.params.addr);
    res.json({ nonce: row?.nonce || 0 });
  });

  app.get('/supply', (_req, res) => {
    const blocks = db.prepare('SELECT reward FROM blocks').all();
    let minted = 0n;
    for (const b of blocks) minted += toBigInt(b.reward);
    const pool = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get()?.value);
    res.json({
      minted: Number(minted) / Number(CONFIG.SATOSHI),
      net_pool: Number(pool) / Number(CONFIG.SATOSHI),
      max_supply: CONFIG.MAX_SUPPLY,
    });
  });

  app.get('/blocks', (req, res) => {
    const from = Math.max(0, Number(req.query.from || 0));
    const limit = Math.min(CONFIG.MAX_SYNC_BATCH, Math.max(1, Number(req.query.limit || 50)));
    const rows = db.prepare('SELECT * FROM blocks WHERE idx >= ? ORDER BY idx ASC LIMIT ?').all(from, limit);
    res.json({ blocks: rows });
  });

  app.post('/tx', (req, res) => {
    const result = submitTransaction(req.body);
    if (!result.ok) return res.status(result.status).json({ error: result.error, expected: result.expected });
    if (!result.duplicate && onNewTx) onNewTx(result.tx);
    res.json({ ok: true, txid: result.txid });
  });

  app.listen(CONFIG.API_PORT, () => {
    if (CONFIG.DEBUG) console.log(`[api] :${CONFIG.API_PORT}`);
  });
}
