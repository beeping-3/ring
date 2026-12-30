import db, { runTx } from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';

function toBigInt(v) {
  return BigInt(v || 0);
}

function distributeStakeReward(totalReward) {
  const stakes = db.prepare('SELECT address, amount FROM stakes').all()
    .map(s => ({ address: s.address, amount: toBigInt(s.amount) }))
    .filter(s => s.amount > 0n);
  if (stakes.length === 0) return;

  const totalStaked = stakes.reduce((sum, s) => sum + s.amount, 0n);
  if (totalStaked === 0n) return;

  for (const s of stakes) {
    const share = (totalReward * s.amount) / totalStaked;
    if (share > 0n) {
      db.prepare('UPDATE stakes SET amount = ? WHERE address = ?')
        .run((s.amount + share).toString(), s.address);
    }
  }
}

export function buildBlockFromDb() {
  return runTx(() => {
    const last = db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get();
    if (!last) return null;

    const nextIdx = last.idx + 1;
    const validator = selectValidator(last.hash, nextIdx);
    if (!validator) return null;

    const pending = db.prepare(
      'SELECT * FROM txs WHERE status = ? AND block_idx IS NULL ORDER BY rowid ASC LIMIT ?'
    ).all('confirmed', CONFIG.MAX_TX_PER_BLOCK);

    let pool = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get()?.value);
    let fees = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'fees_pending'").get()?.value);
    if (fees > 0n) {
      db.prepare("UPDATE meta SET value = '0' WHERE key = 'fees_pending'").run();
    }

    let stakeReward = CONFIG.STAKE_REWARD_SAT + fees;
    if (stakeReward > pool) stakeReward = pool;
    if (stakeReward > 0n) {
      pool -= stakeReward;
      db.prepare("UPDATE meta SET value = ? WHERE key = 'net_pool'").run(pool.toString());
      distributeStakeReward(stakeReward);
    }

    const txs = pending.map(t => ({
      txid: t.txid,
      type: t.type,
      from: t.from_addr,
      to: t.to_addr,
      amount_sat: t.amount_sat,
      data: t.data || '',
      nonce: t.nonce,
      pubkey: t.pubkey,
      signature: t.signature,
    }));

    const txRoot = sha256(canonical(txs));
    const timestamp = Math.floor(Date.now() / 1000);
    const header = {
      index: nextIdx,
      prevHash: last.hash,
      timestamp,
      validator,
      txRoot,
      txs,
      reward: stakeReward.toString(),
    };
    const hash = sha256(canonical(header));

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      nextIdx, hash, last.hash, timestamp, validator, txRoot, JSON.stringify(txs), stakeReward.toString()
    );

    const upd = db.prepare('UPDATE txs SET block_idx = ? WHERE txid = ?');
    for (const t of pending) upd.run(nextIdx, t.txid);

    return {
      idx: nextIdx,
      hash,
      prev_hash: last.hash,
      timestamp,
      validator,
      tx_root: txRoot,
      txs_json: JSON.stringify(txs),
      reward: stakeReward.toString(),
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

    const reward = toBigInt(block.reward);
    let pool = toBigInt(db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get()?.value);
    if (reward > pool) return false;
    if (reward > 0n) {
      pool -= reward;
      db.prepare("UPDATE meta SET value = ? WHERE key = 'net_pool'").run(pool.toString());
      distributeStakeReward(reward);
    }

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      block.idx, block.hash, block.prev_hash, block.timestamp, block.validator, txRoot, JSON.stringify(txs), reward.toString()
    );

    const upd = db.prepare('UPDATE txs SET block_idx = ? WHERE txid = ?');
    for (const t of txs) {
      if (t.txid) upd.run(block.idx, t.txid);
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
