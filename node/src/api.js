import express from 'express';
import db, { runTx } from './db.js';
import { CONFIG } from './config.js';
import {
  getBalance,
  getStake,
  getNonce,
  getMetaBigInt,
  toBigInt,
  normalizeAndVerifyTx,
} from './state.js';
import { applyNextBlock } from './minter.js';
import {
  addPeer,
  getPeerCount,
  getPeerList,
  selfUrl,
  broadcastTx,
  broadcastBlock,
} from './p2p.js';

function log(...args) {
  console.log('[api]', ...args);
}

function computePendingDelta(addr) {
  const rows = db.prepare(
    'SELECT type, from_addr, to_addr, amount_sat FROM txs WHERE block_idx IS NULL AND (from_addr = ? OR to_addr = ?)'
  ).all(addr, addr);

  let balDelta = 0n;
  let stkDelta = 0n;
  for (const r of rows) {
    const amt = toBigInt(r.amount_sat);
    if (r.type === 'transfer') {
      if (r.from_addr === addr) balDelta -= amt + CONFIG.FEE_SAT;
      if (r.to_addr === addr) balDelta += amt;
    } else if (r.type === 'stake') {
      if (r.from_addr === addr) { balDelta -= amt; stkDelta += amt; }
    } else if (r.type === 'unstake') {
      if (r.from_addr === addr) { stkDelta -= amt; balDelta += amt; }
    }
  }
  return { balDelta, stkDelta };
}

export function submitTransaction(rawTx) {
  const check = normalizeAndVerifyTx(rawTx);
  if (!check.ok) {
    log('submitTransaction rejected:', check.error);
    return { ok: false, status: 400, error: check.error };
  }

  const { tx, txid, amountSat } = check;

  return runTx(() => {
    const existing = db.prepare('SELECT txid, status FROM txs WHERE txid = ?').get(txid);
    if (existing) return { ok: true, status: 200, txid, duplicate: true, tx };

    const pendingForSender = db.prepare(
      'SELECT amount_sat, type, nonce FROM txs WHERE from_addr = ? AND block_idx IS NULL ORDER BY nonce ASC'
    ).all(tx.from);

    const baseNonce = getNonce(tx.from);
    let maxPendingNonce = -1;
    for (const p of pendingForSender) {
      if (typeof p.nonce === 'number' && p.nonce > maxPendingNonce) maxPendingNonce = p.nonce;
    }
    const expectedNonce = Math.max(baseNonce, maxPendingNonce + 1);
    if (tx.nonce !== expectedNonce) {
      return { ok: false, status: 400, error: 'invalid nonce', expected: expectedNonce };
    }

    let simBal = getBalance(tx.from);
    let simStk = getStake(tx.from);
    for (const p of pendingForSender) {
      const pAmt = toBigInt(p.amount_sat);
      if (p.type === 'transfer') {
        if (simBal < pAmt + CONFIG.FEE_SAT) return { ok: false, status: 400, error: 'insufficient pending balance' };
        simBal -= pAmt + CONFIG.FEE_SAT;
      } else if (p.type === 'stake') {
        if (simBal < pAmt) return { ok: false, status: 400, error: 'insufficient pending balance for stake' };
        simBal -= pAmt;
        simStk += pAmt;
      } else if (p.type === 'unstake') {
        if (simStk < pAmt) return { ok: false, status: 400, error: 'insufficient pending stake' };
        simStk -= pAmt;
        simBal += pAmt;
      }
    }

    if (tx.type === 'transfer') {
      if (simBal < amountSat + CONFIG.FEE_SAT) return { ok: false, status: 400, error: 'insufficient balance' };
    } else if (tx.type === 'stake') {
      if (simBal < amountSat) return { ok: false, status: 400, error: 'insufficient balance for stake' };
    } else if (tx.type === 'unstake') {
      if (simStk < amountSat) return { ok: false, status: 400, error: 'insufficient stake' };
    }

    db.prepare(`INSERT INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`).run(
      txid, tx.type, tx.from, tx.to, amountSat.toString(), tx.data, tx.nonce, tx.pubkey, tx.signature
    );

    log('submitTransaction accepted:', txid.slice(0, 12), tx.type, amountSat.toString());
    return { ok: true, status: 200, txid, tx };
  });
}

export function startApi() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.use((req, _res, next) => {
    if (req.path.startsWith('/p2p/')) log('P2P', req.method, req.path);
    next();
  });

  app.get('/health', (_req, res) => {
    const last = db.prepare('SELECT idx, hash FROM blocks ORDER BY idx DESC LIMIT 1').get();
    const pending = db.prepare('SELECT COUNT(*) AS cnt FROM txs WHERE block_idx IS NULL').get()?.cnt || 0;
    res.json({
      ok: true,
      height: last ? last.idx : -1,
      tip: last ? last.hash : null,
      pending: Number(pending),
      peers: getPeerCount(),
      self: selfUrl(),
    });
  });

  app.get('/peers', (_req, res) => {
    res.json({ peers: getPeerList() });
  });

  app.get('/balance/:addr', (req, res) => {
    const addr = req.params.addr;
    const bal = getBalance(addr);
    const stk = getStake(addr);
    const { balDelta, stkDelta } = computePendingDelta(addr);
    const effBal = bal + balDelta < 0n ? 0n : bal + balDelta;
    const effStk = stk + stkDelta < 0n ? 0n : stk + stkDelta;

    res.json({
      balance: Number(bal) / Number(CONFIG.SATOSHI),
      staked: Number(stk) / Number(CONFIG.SATOSHI),
      effective_balance: Number(effBal) / Number(CONFIG.SATOSHI),
      effective_staked: Number(effStk) / Number(CONFIG.SATOSHI),
      balance_sat: bal.toString(),
      staked_sat: stk.toString(),
      effective_balance_sat: effBal.toString(),
      effective_staked_sat: effStk.toString(),
      pending_balance_delta_sat: balDelta.toString(),
      pending_staked_delta_sat: stkDelta.toString(),
    });
  });

  app.get('/nonce/:addr', (req, res) => {
    const confirmed = getNonce(req.params.addr);
    const pendingRows = db.prepare(
      'SELECT nonce FROM txs WHERE from_addr = ? AND block_idx IS NULL ORDER BY nonce ASC'
    ).all(req.params.addr);
    let maxPending = -1;
    for (const r of pendingRows) {
      if (typeof r.nonce === 'number' && r.nonce > maxPending) maxPending = r.nonce;
    }
    res.json({ nonce: Math.max(confirmed, maxPending + 1), confirmed_nonce: confirmed });
  });

  app.get('/txs/:addr', (req, res) => {
    const addr = req.params.addr;
    const rows = db.prepare(
      'SELECT type, from_addr, to_addr, amount_sat, data, nonce, block_idx FROM txs WHERE to_addr = ? OR from_addr = ? ORDER BY rowid DESC LIMIT 200'
    ).all(addr, addr);
    res.json({ txs: rows.map(r => ({
      type: r.type,
      from_addr: r.from_addr,
      to_addr: r.to_addr,
      amount_sat: r.amount_sat,
      data: r.data || '',
      nonce: r.nonce,
      confirmed: r.block_idx !== null,
    })) });
  });

  app.get('/supply', (_req, res) => {
    const blocks = db.prepare('SELECT reward FROM blocks').all();
    let minted = 0n;
    for (const b of blocks) minted += toBigInt(b.reward);
    const pool = getMetaBigInt('net_pool');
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
    if (!result.duplicate) broadcastTx(result.tx).catch(() => {});
    res.json({ ok: true, txid: result.txid, status: 'pending' });
  });

  app.post('/block', (req, res) => {
    const result = applyNextBlock(req.body);
    if (!result.ok) return res.status(400).json(result);
    if (!result.duplicate) broadcastBlock(req.body).catch(() => {});
    res.json({ ok: true });
  });

  app.get('/p2p/peers', (req, res) => {
    const incoming = req.query.url;
    if (incoming) {
      const added = addPeer(String(incoming));
      if (added) log('learned new peer:', incoming);
    }
    res.json({ peers: getPeerList() });
  });

  app.get('/p2p/blocks', (req, res) => {
    const from = Math.max(0, Number(req.query.from || 0));
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 50)));
    const rows = db.prepare('SELECT * FROM blocks WHERE idx >= ? ORDER BY idx ASC LIMIT ?').all(from, limit);
    res.json({ blocks: rows });
  });

  app.post('/p2p/tx', (req, res) => {
    const result = submitTransaction(req.body);
    if (result.ok && !result.duplicate) broadcastTx(result.tx).catch(() => {});
    res.json({ ok: true });
  });

  app.post('/p2p/block', (req, res) => {
    const result = applyNextBlock(req.body);
    if (result.ok && !result.duplicate) {
      log('accepted p2p block', req.body.idx);
      broadcastBlock(req.body).catch(() => {});
    } else if (!result.ok) {
      log('rejected p2p block', req.body && req.body.idx, result.error);
    }
    res.json({ ok: true });
  });

  app.listen(CONFIG.API_PORT, () => {
    log('HTTP API listening on port', CONFIG.API_PORT);
  });
}
