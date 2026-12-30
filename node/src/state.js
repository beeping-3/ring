import db from './db.js';
import { CONFIG } from './config.js';
import { verifySignature, canonical, sha256, addressFromPubkey, isValidAddress } from './crypto.js';

export function toBigInt(v) {
  return BigInt(v || 0);
}

export function getBalance(addr) {
  return toBigInt(db.prepare('SELECT amount FROM balances WHERE address = ?').get(addr)?.amount);
}

export function getStake(addr) {
  return toBigInt(db.prepare('SELECT amount FROM stakes WHERE address = ?').get(addr)?.amount);
}

export function getNonce(addr) {
  return Number(db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(addr)?.nonce || 0);
}

export function setBalance(addr, amount) {
  db.prepare(
    'INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = excluded.amount'
  ).run(addr, amount.toString());
}

export function setStake(addr, amount) {
  db.prepare(
    'INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = excluded.amount'
  ).run(addr, amount.toString());
}

export function setNonce(addr, nonce) {
  db.prepare(
    'INSERT INTO nonces (address, nonce) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET nonce = excluded.nonce'
  ).run(addr, nonce);
}

export function getMetaBigInt(key) {
  return toBigInt(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value);
}

export function setMetaBigInt(key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value.toString());
}

export function parseAmountSat(tx) {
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
    amount_sat: String(tx.amount_sat),
    data: tx.data || '',
    nonce: tx.nonce,
    pubkey: tx.pubkey,
    signature: tx.signature,
  }));
}

export function normalizeAndVerifyTx(rawTx) {
  const { type, from, to, data, nonce, pubkey, signature } = rawTx || {};
  if (!['transfer', 'stake', 'unstake'].includes(type)) return { ok: false, error: 'invalid type' };
  if (!isValidAddress(from)) return { ok: false, error: 'invalid from address' };
  if (!isValidAddress(to)) return { ok: false, error: 'invalid to address' };
  if (type !== 'transfer' && to !== from) return { ok: false, error: 'invalid target for stake operation' };
  if (data !== undefined && (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > 128)) {
    return { ok: false, error: 'data must be <= 128 bytes' };
  }
  if (typeof nonce !== 'number' || !Number.isInteger(nonce) || nonce < 0) {
    return { ok: false, error: 'invalid nonce' };
  }
  if (addressFromPubkey(pubkey) !== from) return { ok: false, error: 'pubkey does not match from' };

  const amountSat = parseAmountSat(rawTx);
  if (!amountSat) return { ok: false, error: 'invalid amount' };

  const cleanData = data || '';
  const payload = { type, from, to, amount_sat: amountSat.toString(), data: cleanData, nonce, pubkey };
  const msg = sha256(canonical(payload));
  if (!verifySignature(pubkey, msg, signature)) return { ok: false, error: 'invalid signature' };

  const tx = { ...payload, signature };
  return { ok: true, tx, txid: computeTxId(tx), amountSat };
}

export function applyTxToState(tx) {
  const check = normalizeAndVerifyTx(tx);
  if (!check.ok) return { ok: false, error: check.error };

  const { type, from, to, nonce } = check.tx;
  const amountSat = check.amountSat;
  const curNonce = getNonce(from);
  if (nonce !== curNonce) return { ok: false, error: 'invalid nonce', expected: curNonce };

  const bal = getBalance(from);
  const stk = getStake(from);
  let fee = 0n;

  if (type === 'transfer') {
    fee = CONFIG.FEE_SAT;
    if (bal < amountSat + fee) return { ok: false, error: 'insufficient balance' };
    setBalance(from, bal - amountSat - fee);
    setBalance(to, getBalance(to) + amountSat);
  } else if (type === 'stake') {
    if (bal < amountSat) return { ok: false, error: 'insufficient balance for stake' };
    setBalance(from, bal - amountSat);
    setStake(from, stk + amountSat);
  } else if (type === 'unstake') {
    if (stk < amountSat) return { ok: false, error: 'insufficient stake' };
    setStake(from, stk - amountSat);
    setBalance(from, bal + amountSat);
  }

  setNonce(from, curNonce + 1);
  return { ok: true, tx: check.tx, txid: check.txid, fee };
}

export function distributeStakeRewardToState(totalReward) {
  if (totalReward <= 0n) return;
  const rows = db.prepare('SELECT address, amount FROM stakes').all()
    .map(r => ({ address: r.address, amount: toBigInt(r.amount) }))
    .filter(r => r.amount > 0n)
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

  if (rows.length === 0) return;
  const totalStaked = rows.reduce((sum, r) => sum + r.amount, 0n);
  if (totalStaked === 0n) return;

  for (const r of rows) {
    const share = (totalReward * r.amount) / totalStaked;
    if (share > 0n) setStake(r.address, r.amount + share);
  }
}
