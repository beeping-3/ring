import express from 'express';
import db from './db.js';
import { CONFIG } from './config.js';
import { verifySignature, canonical, sha256, addressFromPubkey, isValidAddress } from './crypto.js';

const app = express();
app.use(express.json({ limit: '1mb' }));

function toCoins(units) {
  const u = BigInt(units);
  const whole = u / BigInt(CONFIG.UNITS_PER_COIN);
  const frac = (u % BigInt(CONFIG.UNITS_PER_COIN)).toString().padStart(CONFIG.DECIMALS, '0');
  return `${whole}.${frac}`;
}

function parseCoins(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return null;
    return BigInt(Math.round(input * CONFIG.UNITS_PER_COIN));
  }
  if (typeof input === 'string') {
    const s = input.trim();
    if (!/^\d+(\.\d{1,8})?$/.test(s)) return null;
    const [w, f = ''] = s.split('.');
    const frac = (f + '0'.repeat(CONFIG.DECIMALS)).slice(0, CONFIG.DECIMALS);
    return BigInt(w) * BigInt(CONFIG.UNITS_PER_COIN) + BigInt(frac || '0');
  }
  return null;
}

app.get('/balance/:addr', (req, res) => {
  const addr = req.params.addr;
  const bal = db.prepare('SELECT amount_units FROM balances WHERE address = ?').get(addr);
  const stk = db.prepare('SELECT amount_units FROM stakes WHERE address = ?').get(addr);
  res.json({
    balance_units: String(bal?.amount_units || 0),
    staked_units: String(stk?.amount_units || 0),
    balance: toCoins(bal?.amount_units || 0),
    staked: toCoins(stk?.amount_units || 0),
  });
});

app.get('/nonce/:addr', (req, res) => {
  const n = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(req.params.addr);
  res.json({ nonce: n?.nonce || 0 });
});

app.get('/stats', (req, res) => {
  const pool = db.prepare('SELECT value_int FROM system WHERE key = ?').get('network_pool_units');
  const fees = db.prepare('SELECT value_int FROM system WHERE key = ?').get('fee_pool_units');
  const total = db.prepare('SELECT value_int FROM system WHERE key = ?').get('total_supply_units');
  res.json({
    network_pool: toCoins(pool?.value_int || 0),
    network_pool_units: String(pool?.value_int || 0),
    fee_pool_units: String(fees?.value_int || 0),
    total_supply: toCoins(total?.value_int || 0),
    total_supply_units: String(total?.value_int || 0),
  });
});

app.post('/tx', (req, res) => {
  const tx = req.body || {};
  const { type, from, to, amount, data, nonce, pubkey, signature } = tx;

  if (!['transfer', 'stake', 'unstake'].includes(type)) {
    return res.status(400).json({ error: 'invalid type' });
  }

  if (!isValidAddress(from)) {
    return res.status(400).json({ error: 'invalid from address (must start with rng)' });
  }

  const target = type === 'transfer' ? to : from;
  if (!isValidAddress(target)) {
    return res.status(400).json({ error: 'invalid to address (must start with rng)' });
  }

  if (typeof pubkey !== 'string' || !/^[0-9a-fA-F]+$/.test(pubkey)) {
    return res.status(400).json({ error: 'invalid pubkey' });
  }

  const expectedFrom = addressFromPubkey(pubkey.toLowerCase());
  if (expectedFrom.toLowerCase() !== from.toLowerCase()) {
    return res.status(400).json({ error: 'pubkey does not match from' });
  }

  const amountUnits = parseCoins(amount);
  if (amountUnits === null || amountUnits <= 0n) {
    return res.status(400).json({ error: 'invalid amount' });
  }

  if (data && (typeof data !== 'string' || data.length > 128)) {
    return res.status(400).json({ error: 'data must be <= 128 chars' });
  }

  const dataStr = data || '';
  const msg = sha256(canonical({
    type,
    from,
    to: target,
    amount: amountUnits.toString(),
    data: dataStr,
    nonce,
    pubkey: pubkey.toLowerCase(),
  }));

  if (!verifySignature(pubkey.toLowerCase(), msg, signature)) {
    return res.status(400).json({ error: 'invalid signature' });
  }

  const curNonce = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(from)?.nonce || 0;
  if (nonce !== curNonce) {
    return res.status(400).json({ error: 'invalid nonce', expected: curNonce });
  }

  const bal = BigInt(
    db.prepare('SELECT amount_units FROM balances WHERE address = ?').get(from)?.amount_units || 0
  );

  if (type === 'transfer') {
    const need = amountUnits + CONFIG.TRANSFER_FEE_UNITS;
    if (bal < need) {
      return res.status(400).json({
        error: 'insufficient balance for amount + fee',
        required_units: String(need),
      });
    }
  } else if (type === 'stake') {
    if (bal < amountUnits) {
      return res.status(400).json({ error: 'insufficient balance for stake' });
    }
  } else if (type === 'unstake') {
    const stk = BigInt(
      db.prepare('SELECT amount_units FROM stakes WHERE address = ?').get(from)?.amount_units || 0
    );
    if (stk < amountUnits) {
      return res.status(400).json({ error: 'insufficient stake' });
    }
  }

  const txid = sha256(canonical({
    type, from, to: target, amount: amountUnits.toString(), data: dataStr,
    nonce, pubkey: pubkey.toLowerCase(), signature
  }));

  db.prepare(`
    INSERT OR IGNORE INTO txs (txid, type, from_addr, to_addr, amount_units, fee_units, data, nonce, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `).run(
    txid, type, from, target,
    Number(amountUnits),
    type === 'transfer' ? Number(CONFIG.TRANSFER_FEE_UNITS) : 0,
    dataStr, nonce
  );

  res.json({ ok: true, txid, amount_units: String(amountUnits) });
});

export function startApi() {
  app.listen(CONFIG.API_PORT, () => {
    console.log(`[api] listening on :${CONFIG.API_PORT}`);
  });
}