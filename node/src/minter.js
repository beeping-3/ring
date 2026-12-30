import db from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';
import { broadcastBlock } from './p2p.js';

function toBigInt(v) {
  return BigInt(v || 0);
}

function distributeStakeReward(totalReward) {
  const stakes = db.prepare('SELECT address, amount FROM stakes').all();
  const eligible = stakes.filter(s => toBigInt(s.amount) > 0n);
  if (eligible.length === 0) return;

  const totalStaked = eligible.reduce((sum, s) => sum + toBigInt(s.amount), 0n);
  if (totalStaked === 0n) return;

  for (const s of eligible) {
    const share = (totalReward * toBigInt(s.amount)) / totalStaked;
    if (share > 0n) {
      db.prepare('UPDATE stakes SET amount = ? WHERE address = ?')
        .run((toBigInt(s.amount) + share).toString(), s.address);
    }
  }
}

export function startMinter() {
  setInterval(() => {
    const last = db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get();
    if (!last) return;

    const validator = selectValidator(last.hash);
    if (!validator) return;

    const pending = db.prepare("SELECT * FROM txs WHERE status = 'confirmed' AND block_idx IS NULL LIMIT 100").all();

    const poolRow = db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get();
    let pool = toBigInt(poolRow?.value);

    let feesRow = db.prepare("SELECT value FROM meta WHERE key = 'fees_pending'").get();
    let fees = toBigInt(feesRow?.value);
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

    const block = {
      index: last.idx + 1,
      prevHash: last.hash,
      timestamp: Math.floor(Date.now() / 1000),
      validator,
      txs: pending.map(t => ({
        type: t.type,
        from: t.from_addr,
        to: t.to_addr,
        amount: t.amount,
        data: t.data || '',
        nonce: t.nonce,
      })),
      reward: stakeReward.toString(),
    };
    block.txRoot = sha256(canonical(block.txs));
    block.hash = sha256(canonical(block));

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      block.index, block.hash, block.prevHash, block.timestamp,
      block.validator, JSON.stringify(block.txs), block.reward
    );

    for (const t of pending) {
      const txid = sha256(canonical({
        type: t.type,
        from: t.from_addr,
        to: t.to_addr,
        amount: t.amount,
        data: t.data || '',
        nonce: t.nonce,
      }));
      db.prepare("UPDATE txs SET block_idx = ? WHERE txid = ?").run(block.index, txid);
    }

    broadcastBlock(block);
    console.log(`[block] #${block.index} validator=${validator.slice(0,10)} txs=${pending.length} stakeReward=${Number(stakeReward)/CONFIG.SATOSHI} pool=${Number(pool)/CONFIG.SATOSHI}`);
  }, CONFIG.BLOCK_TIME_MS);
}