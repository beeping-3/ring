import express from 'express';
import db from './db.js';
import { verifySignature, canonical, sha256, addressFromPubkey } from './crypto.js';
import { CONFIG } from './config.js';

const app = express();
app.use(express.json());

app.get('/balance/:addr', (req, res) => {
  const bal = db.prepare('SELECT amount FROM balances WHERE address = ?').get(req.params.addr);
  const stk = db.prepare('SELECT amount FROM stakes WHERE address = ?').get(req.params.addr);
  res.json({ balance: bal?.amount || 0, staked: stk?.amount || 0 });
});

app.get('/nonce/:addr', (req, res) => {
  const n = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(req.params.addr);
  res.json({ nonce: n?.nonce || 0 });
});

app.post('/tx', (req, res) => {
  const tx = req.body;
  const { type, from, to, amount, data, nonce, pubkey, signature } = tx;

  if (!['transfer', 'stake', 'unstake'].includes(type)) {
    return res.status(400).json({ error: 'invalid type' });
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

  const bal = db.prepare('SELECT amount FROM balances WHERE address = ?').get(from)?.amount || 0;
  if ((type === 'transfer' || type === 'stake') && bal < amount) {
    return res.status(400).json({ error: 'insufficient balance' });
  }
  if (type === 'unstake') {
    const stk = db.prepare('SELECT amount FROM stakes WHERE address = ?').get(from)?.amount || 0;
    if (stk < amount) return res.status(400).json({ error: 'insufficient stake' });
  }

  const txid = sha256(canonical(tx));
  db.prepare(`INSERT OR IGNORE INTO txs (txid, type, from_addr, to_addr, amount, data, nonce, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`).run(
    txid, type, from, to, amount, data || '', nonce
  );

  res.json({ ok: true, txid });
});

export function startApi() {
  app.listen(CONFIG.API_PORT, () => {
    console.log(`[api] listening on :${CONFIG.API_PORT}`);
  });
}