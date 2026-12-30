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

function log(...args) {
  console.log('[minter]', ...args);
}

function getTip() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get() || null;
}

function getBlockByIdx(idx) {
  return db.prepare('SELECT * FROM blocks WHERE idx = ?').get(idx) || null;
}

export function buildBlockFromDb() {
  return runTx(() => {
    const last = getTip();
    if (!last) {
      log('no tip, cannot mine');
      return null;
    }

    const nextIdx = last.idx + 1;
    const validator = selectValidator(last.hash, nextIdx);
    if (!validator) {
      log('no validator (no stakes?), cannot mine block', nextIdx);
      return null;
    }

    const pendingRows = db.prepare(
      'SELECT * FROM txs WHERE block_idx IS NULL ORDER BY nonce ASC, rowid ASC LIMIT ?'
    ).all(CONFIG.MAX_TX_PER_BLOCK);

    log('building block', nextIdx, 'validator:', validator, 'pending txs:', pendingRows.length);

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
        log('  drop invalid pending tx', row.txid.slice(0, 12), 'reason:', applied.error);
        db.prepare("DELETE FROM txs WHERE txid = ? AND block_idx IS NULL").run(row.txid);
        continue;
      }
      totalFees += applied.fee;
      acceptedTxs.push({ ...applied.tx, txid: applied.txid });
    }
    log('  accepted txs:', acceptedTxs.length, 'total fees:', totalFees.toString());

    let pool = getMetaBigInt('net_pool');
    let reward = CONFIG.STAKE_REWARD_SAT + totalFees;
    if (reward > pool) reward = pool;
    if (reward > 0n) {
      pool -= reward;
      setMetaBigInt('net_pool', pool);
      distributeStakeRewardToState(reward);
    }
    log('  reward:', reward.toString(), 'net_pool after:', pool.toString());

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

    log('block', nextIdx, 'built, hash:', hash.slice(0, 16), 'prev:', last.hash.slice(0, 16));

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

export function applyNextBlock(block) {
  if (!block || typeof block.idx !== 'number' || typeof block.hash !== 'string') {
    log('applyNextBlock: bad block');
    return { ok: false, error: 'bad block' };
  }

  return runTx(() => {
    const localTip = getTip();
    if (!localTip) {
      log('applyNextBlock: no tip');
      return { ok: false, error: 'no tip' };
    }

    if (block.idx <= localTip.idx) {
      const existing = getBlockByIdx(block.idx);
      if (existing && existing.hash === block.hash) {
        log('applyNextBlock: duplicate block', block.idx);
        return { ok: true, duplicate: true };
      }
      log('applyNextBlock: stale block', block.idx, '<= local', localTip.idx);
      return { ok: false, error: 'stale' };
    }

    if (block.idx !== localTip.idx + 1) {
      log('applyNextBlock: gap, need', localTip.idx + 1, 'got', block.idx);
      return { ok: false, error: 'gap', need: localTip.idx + 1 };
    }

    if (block.prev_hash !== localTip.hash) {
      log('applyNextBlock: wrong prev_hash. expected', localTip.hash.slice(0, 12), 'got', String(block.prev_hash).slice(0, 12));
      return { ok: false, error: 'wrong prev' };
    }

    let txs = [];
    try {
      txs = typeof block.txs_json === 'string' ? JSON.parse(block.txs_json) : (block.txs || []);
    } catch (e) {
      log('applyNextBlock: bad txs_json:', e.message);
      return { ok: false, error: 'bad txs' };
    }
    if (!Array.isArray(txs) || txs.length > CONFIG.MAX_TX_PER_BLOCK) {
      log('applyNextBlock: invalid txs array or too many txs');
      return { ok: false, error: 'too many txs' };
    }

    const txRoot = sha256(canonical(txs));
    if (txRoot !== block.tx_root) {
      log('applyNextBlock: tx_root mismatch');
      return { ok: false, error: 'bad tx root' };
    }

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
    if (expectedHash !== block.hash) {
      log('applyNextBlock: hash mismatch. expected', expectedHash.slice(0, 12), 'got', block.hash.slice(0, 12));
      return { ok: false, error: 'bad hash' };
    }

    const expectedValidator = selectValidator(block.prev_hash, block.idx);
    if (!expectedValidator || expectedValidator !== block.validator) {
      log('applyNextBlock: validator mismatch. expected', expectedValidator, 'got', block.validator);
      return { ok: false, error: 'bad validator' };
    }

    const snapshot = new Map();
    for (const tbl of ['balances', 'stakes', 'nonces', 'meta', 'txs']) {
      snapshot.set(tbl, db.prepare(`SELECT * FROM ${tbl}`).all());
    }

    try {
      let totalFees = 0n;
      const normalized = [];

      for (const t of txs) {
        const applied = applyTxToState(t);
        if (!applied.ok) throw new Error('bad tx: ' + applied.error);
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

      log('applyNextBlock: block', block.idx, 'applied successfully, new tip:', block.hash.slice(0, 12));
      return { ok: true };
    } catch (e) {
      log('applyNextBlock: rollback due to error:', e.message);
      for (const tbl of ['balances', 'stakes', 'nonces', 'meta', 'txs']) {
        db.exec(`DELETE FROM ${tbl}`);
        for (const r of snapshot.get(tbl)) {
          const cols = Object.keys(r);
          const placeholders = cols.map(() => '?').join(',');
          db.prepare(`INSERT INTO ${tbl} (${cols.join(',')}) VALUES (${placeholders})`)
            .run(...cols.map(c => r[c]));
        }
      }
      return { ok: false, error: e.message };
    }
  });
}

export function startMinter(onBlock) {
  log('minter started, interval =', CONFIG.BLOCK_TIME_MS, 'ms, first block in 15s');
  const firstDelay = 15000;
  setTimeout(() => {
    const tick = () => {
      try {
        log('tick: trying to mine next block');
        const block = buildBlockFromDb();
        if (block && onBlock) {
          log('mined block', block.idx, '-> handing to broadcast');
          onBlock(block);
        } else if (!block) {
          log('tick: no block produced');
        }
      } catch (err) {
        log('minter error:', err.message);
      }
    };
    tick();
    setInterval(tick, CONFIG.BLOCK_TIME_MS);
  }, firstDelay);
}
