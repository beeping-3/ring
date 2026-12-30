import db, { runTx } from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';
import {
  applyTxToState,
  distributeStakeRewardToState,
  getMetaBigInt,
  setMetaBigInt,
  toBigInt,
  computeTxId,
} from './state.js';

export function buildBlockFromDb() {
  return runTx(() => {
    const last = db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get();
    if (!last) return null;

    const nextIdx = last.idx + 1;
    const validator = selectValidator(last.hash, nextIdx);
    if (!validator) return null;

    const pendingRows = db.prepare(
      'SELECT * FROM txs WHERE block_idx IS NULL ORDER BY nonce ASC, rowid ASC LIMIT ?'
    ).all(CONFIG.MAX_TX_PER_BLOCK);

    const acceptedTxs = [];
    let totalFees = 0n;

    for (const row of pendingRows) {
      const tx = {
        type: row.type,
        from: row.from_addr,
        to: row.to_addr,
        amount_sat: row.amount_sat,
        data: row.data || '',
        nonce: row.nonce,
        pubkey: row.pubkey,
        signature: row.signature,
      };
      const applied = applyTxToState(tx);
      if (!applied.ok) {
        db.prepare("DELETE FROM txs WHERE txid = ? AND block_idx IS NULL").run(row.txid);
        continue;
      }
      totalFees += applied.fee;
      acceptedTxs.push({ ...applied.tx, txid: applied.txid });
    }

    let pool = getMetaBigInt('net_pool');
    let reward = CONFIG.STAKE_REWARD_SAT + totalFees;
    if (reward > pool) reward = pool;
    if (reward > 0n) {
      pool -= reward;
      setMetaBigInt('net_pool', pool);
      distributeStakeRewardToState(reward);
    }

    const txRoot = sha256(canonical(acceptedTxs));
    const timestamp = Math.floor(Date.now() / 1000);
    const header = {
      index: nextIdx,
      prevHash: last.hash,
      timestamp,
      validator,
      txRoot,
      txs: acceptedTxs,
      reward: reward.toString(),
    };
    const hash = sha256(canonical(header));

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      nextIdx, hash, last.hash, timestamp, validator, txRoot, JSON.stringify(acceptedTxs), reward.toString()
    );

    const markConfirmed = db.prepare("UPDATE txs SET block_idx = ?, status = 'confirmed' WHERE txid = ?");
    for (const t of acceptedTxs) markConfirmed.run(nextIdx, t.txid);

    return {
      idx: nextIdx,
      hash,
      prev_hash: last.hash,
      timestamp,
      validator,
      tx_root: txRoot,
      txs_json: JSON.stringify(acceptedTxs),
      reward: reward.toString(),
    };
  });
}

export function applyRemoteBlock(block) {
  if (!block || typeof block.idx !== 'number' || typeof block.hash !== 'string') return false;

  return runTx(() => {
    const existing = db.prepare('SELECT hash FROM blocks WHERE idx = ?').get(block.idx);
    if (existing) return existing.hash === block.hash;

    const prev = db.prepare('SELECT * FROM blocks WHERE idx = ?').get(block.idx - 1);
    if (!prev || prev.hash !== block.prev_hash) return false;

    let txs = [];
    try {
      txs = typeof block.txs_json === 'string' ? JSON.parse(block.txs_json) : (block.txs || []);
    } catch (_) {
      return false;
    }
    if (!Array.isArray(txs) || txs.length > CONFIG.MAX_TX_PER_BLOCK) return false;

    const txRoot = sha256(canonical(txs));
    if (txRoot !== block.tx_root) return false;

    const header = {
      index: block.idx,
      prevHash: block.prev_hash,
      timestamp: block.timestamp,
      validator: block.validator,
      txRoot,
      txs,
      reward: String(block.reward || '0'),
    };
    const expectedHash = sha256(canonical(header));
    if (expectedHash !== block.hash) return false;

    const expectedValidator = selectValidator(block.prev_hash, block.idx);
    if (!expectedValidator || expectedValidator !== block.validator) return false;

    const savepoints = ['balances', 'stakes', 'nonces', 'meta'];
    const snapshot = new Map();
    for (const tbl of savepoints) {
      snapshot.set(tbl, db.prepare(`SELECT * FROM ${tbl}`).all());
    }

    try {
      let totalFees = 0n;
      const normalized = [];

      for (const t of txs) {
        const applied = applyTxToState(t);
        if (!applied.ok) throw new Error('bad tx');
        const expectedId = computeTxId(applied.tx);
        if (t.txid && t.txid !== expectedId) throw new Error('bad txid');
        totalFees += applied.fee;
        normalized.push({ ...applied.tx, txid: expectedId });
      }

      const reward = toBigInt(block.reward);
      const maxReward = CONFIG.STAKE_REWARD_SAT + totalFees;
      if (reward > maxReward) throw new Error('reward overflow');

      let pool = getMetaBigInt('net_pool');
      if (reward > pool) throw new Error('pool underflow');
      if (reward > 0n) {
        pool -= reward;
        setMetaBigInt('net_pool', pool);
        distributeStakeRewardToState(reward);
      }

      db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        block.idx, block.hash, block.prev_hash, block.timestamp, block.validator, txRoot, JSON.stringify(normalized), reward.toString()
      );

      const upsertTx = db.prepare(`INSERT INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed')
        ON CONFLICT(txid) DO UPDATE SET block_idx = excluded.block_idx, status = 'confirmed'`);
      for (const t of normalized) {
        upsertTx.run(t.txid, t.type, t.from, t.to, t.amount_sat, t.data, t.nonce, t.pubkey, t.signature, block.idx);
      }

      return true;
    } catch (_) {
      db.exec('DELETE FROM balances; DELETE FROM stakes; DELETE FROM nonces; DELETE FROM meta;');
      for (const r of snapshot.get('balances')) {
        db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?)').run(r.address, r.amount);
      }
      for (const r of snapshot.get('stakes')) {
        db.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?)').run(r.address, r.amount);
      }
      for (const r of snapshot.get('nonces')) {
        db.prepare('INSERT INTO nonces (address, nonce) VALUES (?, ?)').run(r.address, r.nonce);
      }
      for (const r of snapshot.get('meta')) {
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(r.key, r.value);
      }
      return false;
    }
  });
}

export function startMinter(onBlock) {
  setInterval(() => {
    try {
      const block = buildBlockFromDb();
      if (block && onBlock) onBlock(block);
    } catch (err) {
      if (CONFIG.DEBUG) console.error('[minter]', err.message);
    }
  }, CONFIG.BLOCK_TIME_MS);
}
