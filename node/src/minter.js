import db from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';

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

    const pending = db.prepare("SELECT * FROM txs WHERE status = 'pending' LIMIT 100").all();
    const txs = pending.map(t => ({
      type: t.type,
      from: t.from_addr,
      to: t.to_addr,
      amount: t.amount,
      data: t.data || '',
      nonce: t.nonce,
    }));

    let fees = 0n;
    let validTxs = [];

    for (const t of pending) {
      const amountSat = toBigInt(t.amount);
      const fromBal = toBigInt(db.prepare('SELECT amount FROM balances WHERE address = ?').get(t.from_addr)?.amount);
      const fromStk = toBigInt(db.prepare('SELECT amount FROM stakes WHERE address = ?').get(t.from_addr)?.amount);
      const curNonce = db.prepare('SELECT nonce FROM nonces WHERE address = ?').get(t.from_addr)?.nonce || 0;

      if (t.nonce !== curNonce) {
        db.prepare("UPDATE txs SET status = 'rejected' WHERE txid = ?").run(t.txid);
        continue;
      }

      if (t.type === 'transfer') {
        if (fromBal < amountSat + CONFIG.FEE_SAT) {
          db.prepare("UPDATE txs SET status = 'rejected' WHERE txid = ?").run(t.txid);
          continue;
        }
        db.prepare('UPDATE balances SET amount = ? WHERE address = ?')
          .run((fromBal - amountSat - CONFIG.FEE_SAT).toString(), t.from_addr);

        const toBal = toBigInt(db.prepare('SELECT amount FROM balances WHERE address = ?').get(t.to_addr)?.amount);
        db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?')
          .run(t.to_addr, (toBal + amountSat).toString(), (toBal + amountSat).toString());

        fees += CONFIG.FEE_SAT;
      } else if (t.type === 'stake') {
        if (fromBal < amountSat) {
          db.prepare("UPDATE txs SET status = 'rejected' WHERE txid = ?").run(t.txid);
          continue;
        }
        db.prepare('UPDATE balances SET amount = ? WHERE address = ?')
          .run((fromBal - amountSat).toString(), t.from_addr);
        db.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?')
          .run(t.from_addr, (fromStk + amountSat).toString(), (fromStk + amountSat).toString());
      } else if (t.type === 'unstake') {
        if (fromStk < amountSat) {
          db.prepare("UPDATE txs SET status = 'rejected' WHERE txid = ?").run(t.txid);
          continue;
        }
        db.prepare('UPDATE stakes SET amount = ? WHERE address = ?')
          .run((fromStk - amountSat).toString(), t.from_addr);
        db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?')
          .run(t.from_addr, (fromBal + amountSat).toString(), (fromBal + amountSat).toString());
      }

      db.prepare('INSERT INTO nonces (address, nonce) VALUES (?, 1) ON CONFLICT(address) DO UPDATE SET nonce = nonce + 1')
        .run(t.from_addr);
      db.prepare("UPDATE txs SET status = 'confirmed', block_idx = ? WHERE txid = ?")
        .run(last.idx + 1, t.txid);
      validTxs.push(t);
    }

    const poolRow = db.prepare("SELECT value FROM meta WHERE key = 'net_pool'").get();
    let pool = toBigInt(poolRow?.value);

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
      txs: validTxs.map(t => ({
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

    console.log(`[block] #${block.index} validator=${validator.slice(0,10)} txs=${validTxs.length} stakeReward=${Number(stakeReward)/CONFIG.SATOSHI} pool=${Number(pool)/CONFIG.SATOSHI}`);
  }, CONFIG.BLOCK_TIME_MS);
}