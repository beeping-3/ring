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

function getTip() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get() || null;
}

function getBlockByHash(hash) {
  return db.prepare('SELECT * FROM blocks WHERE hash = ?').get(hash) || null;
}

function getBlockByIdx(idx) {
  return db.prepare('SELECT * FROM blocks WHERE idx = ?').get(idx) || null;
}

function rebuildStateToBlock(targetIdx) {
  db.exec('DELETE FROM balances; DELETE FROM stakes; DELETE FROM nonces; DELETE FROM meta; DELETE FROM txs;');
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('net_pool', CONFIG.NET_POOL_SAT.toString());
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('fees_pending', '0');

  const genesis = getBlockByIdx(0);
  if (genesis) {
    const bootstrapStake = CONFIG.GENESIS_SAT / 2n;
    const bootstrapBalance = CONFIG.GENESIS_SAT - bootstrapStake;
    db.prepare('INSERT OR REPLACE INTO balances (address, amount) VALUES (?, ?)')
      .run(CONFIG.GENESIS_ADDRESS, bootstrapBalance.toString());
    db.prepare('INSERT OR REPLACE INTO stakes (address, amount) VALUES (?, ?)')
      .run(CONFIG.GENESIS_ADDRESS, bootstrapStake.toString());
  }

  for (let i = 1; i <= targetIdx; ++i) {
    const b = getBlockByIdx(i);
    if (!b) break;
    let txs = [];
    try { txs = JSON.parse(b.txs_json || '[]'); } catch (_) {}
    let totalFees = 0n;
    for (const t of txs) {
      const applied = applyTxToState(t);
      if (applied.ok) totalFees += applied.fee;
    }
    const reward = toBigInt(b.reward);
    if (reward > 0n) {
      let pool = getMetaBigInt('net_pool');
      if (pool >= reward) {
        pool -= reward;
        setMetaBigInt('net_pool', pool);
        distributeStakeRewardToState(reward);
      }
    }
  }
}

function findCommonAncestor(localTip, remoteBlocks) {
  const remoteByHash = new Map();
  for (const b of remoteBlocks) remoteByHash.set(b.hash, b);

  let cursor = localTip;
  while (cursor) {
    if (cursor.idx === 0) return cursor;
    if (remoteByHash.has(cursor.hash)) return cursor;
    cursor = getBlockByIdx(cursor.idx - 1);
  }
  return getBlockByIdx(0);
}

export function buildBlockFromDb() {
  return runTx(() => {
    const last = getTip();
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
    const existing = getBlockByIdx(block.idx);
    if (existing && existing.hash === block.hash) return true;

    const localTip = getTip();
    if (!localTip) return false;

    if (block.idx <= localTip.idx) {
      return existing ? existing.hash === block.hash : false;
    }

    const prev = getBlockByIdx(block.idx - 1);
    if (!prev) return false;
    if (prev.hash !== block.prev_hash) return false;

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

    const snapshot = new Map();
    for (const tbl of ['balances', 'stakes', 'nonces', 'meta', 'txs']) {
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

      const upsertTx = db.prepare(`INSERT INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed')
        ON CONFLICT(txid) DO UPDATE SET block_idx = excluded.block_idx, status = 'confirmed'`);
      for (const t of normalized) {
        upsertTx.run(t.txid, t.type, t.from, t.to, t.amount_sat, t.data, t.nonce, t.pubkey, t.signature, block.idx);
      }

      db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        block.idx, block.hash, block.prev_hash, block.timestamp, block.validator, txRoot, JSON.stringify(normalized), reward.toString()
      );

      return true;
    } catch (_) {
      for (const tbl of ['balances', 'stakes', 'nonces', 'meta', 'txs']) {
        db.exec(`DELETE FROM ${tbl}`);
        for (const r of snapshot.get(tbl)) {
          const cols = Object.keys(r);
          const placeholders = cols.map(() => '?').join(',');
          db.prepare(`INSERT INTO ${tbl} (${cols.join(',')}) VALUES (${placeholders})`)
            .run(...cols.map(c => r[c]));
        }
      }
      return false;
    }
  });
}

export function reorgToChain(remoteBlocks) {
  if (!Array.isArray(remoteBlocks) || remoteBlocks.length === 0) return false;

  return runTx(() => {
    const localTip = getTip();
    if (!localTip) return false;

    const sorted = [...remoteBlocks].sort((a, b) => a.idx - b.idx);
    const remoteTip = sorted[sorted.length - 1];
    if (remoteTip.idx <= localTip.idx) return false;

    const common = findCommonAncestor(localTip, sorted);
    if (!common) return false;

    const toApply = sorted.filter(b => b.idx > common.idx);
    if (toApply.length === 0) return false;

    for (const b of toApply) {
      let txs = [];
      try {
        txs = typeof b.txs_json === 'string' ? JSON.parse(b.txs_json) : (b.txs || []);
      } catch (_) {
        return false;
      }
      const txRoot = sha256(canonical(txs));
      if (txRoot !== b.tx_root) return false;

      const header = {
        index: b.idx,
        prevHash: b.prev_hash,
        timestamp: b.timestamp,
        validator: b.validator,
        txRoot,
        txs,
        reward: String(b.reward || '0'),
      };
      const expectedHash = sha256(canonical(header));
      if (expectedHash !== b.hash) return false;

      const expectedValidator = selectValidator(b.prev_hash, b.idx);
      if (!expectedValidator || expectedValidator !== b.validator) return false;
    }

    const orphanedTxs = [];
    const orphanBlocks = db.prepare('SELECT * FROM blocks WHERE idx > ? ORDER BY idx ASC').all(common.idx);
    for (const ob of orphanBlocks) {
      let txs = [];
      try { txs = JSON.parse(ob.txs_json || '[]'); } catch (_) {}
      for (const t of txs) orphanedTxs.push(t);
    }

    rebuildStateToBlock(common.idx);
    db.prepare('DELETE FROM blocks WHERE idx > ?').run(common.idx);

    for (const b of toApply) {
      let txs = [];
      try { txs = JSON.parse(b.txs_json || '[]'); } catch (_) {}
      let totalFees = 0n;
      const normalized = [];
      for (const t of txs) {
        const applied = applyTxToState(t);
        if (!applied.ok) return false;
        const expectedId = computeTxId(applied.tx);
        totalFees += applied.fee;
        normalized.push({ ...applied.tx, txid: expectedId });
      }

      const reward = toBigInt(b.reward);
      const maxReward = CONFIG.STAKE_REWARD_SAT + totalFees;
      if (reward > maxReward) return false;

      let pool = getMetaBigInt('net_pool');
      if (reward > pool) return false;
      if (reward > 0n) {
        pool -= reward;
        setMetaBigInt('net_pool', pool);
        distributeStakeRewardToState(reward);
      }

      db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        b.idx, b.hash, b.prev_hash, b.timestamp, b.validator, b.tx_root, JSON.stringify(normalized), reward.toString()
      );

      const upsertTx = db.prepare(`INSERT INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed')
        ON CONFLICT(txid) DO UPDATE SET block_idx = excluded.block_idx, status = 'confirmed'`);
      for (const t of normalized) {
        upsertTx.run(t.txid, t.type, t.from, t.to, t.amount_sat, t.data, t.nonce, t.pubkey, t.signature, b.idx);
      }
    }

    const reinstate = db.prepare(`INSERT OR IGNORE INTO txs (txid, type, from_addr, to_addr, amount_sat, data, nonce, pubkey, signature, block_idx, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending')`);
    for (const t of orphanedTxs) {
      const txid = t.txid || computeTxId(t);
      reinstate.run(
        txid,
        t.type,
        t.from,
        t.to,
        String(t.amount_sat),
        t.data || '',
        t.nonce,
        t.pubkey,
        t.signature
      );
    }

    return true;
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