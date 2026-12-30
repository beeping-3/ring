import db from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';
import { getSystem, setSystem } from './genesis.js';

function distributeReward(totalRewardUnits) {
  if (totalRewardUnits <= 0n) return;

  const stakes = db.prepare('SELECT address, amount_units FROM stakes WHERE amount_units > 0').all();
  if (stakes.length === 0) return;

  const totalStake = stakes.reduce((s, x) => s + BigInt(x.amount_units), 0n);
  if (totalStake <= 0n) return;

  let distributed = 0n;

  for (const s of stakes) {
    const share = (totalRewardUnits * BigInt(s.amount_units)) / totalStake;
    if (share > 0n) {
      db.prepare(`
        INSERT INTO balances (address, amount_units) VALUES (?, ?)
        ON CONFLICT(address) DO UPDATE SET amount_units = amount_units + excluded.amount_units
      `).run(s.address, Number(share));
      distributed += share;
    }
  }

  const leftover = totalRewardUnits - distributed;
  return leftover;
}

export function startMinter() {
  setInterval(() => {
    const last = db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get();
    if (!last) return;

    const pending = db.prepare("SELECT * FROM txs WHERE status = 'pending' LIMIT 100").all();
    if (pending.length === 0) return;

    const validator = selectValidator(last.hash);
    if (!validator) return;

    const txs = pending.map(t => ({
      type: t.type,
      from: t.from_addr,
      to: t.to_addr,
      amount_units: String(t.amount_units),
      fee_units: String(t.fee_units || 0),
      data: t.data || '',
      nonce: t.nonce,
    }));

    let feeAccum = getSystem('fee_pool_units');
    for (const t of pending) {
      if (t.type === 'transfer') feeAccum += BigInt(t.fee_units || 0);
    }

    let networkPool = getSystem('network_pool_units');
    let totalSupply = getSystem('total_supply_units');

    let rewardFromPool = 0n;
    if (networkPool > 0n) {
      rewardFromPool = CONFIG.REWARD_PER_BLOCK_UNITS;
      if (rewardFromPool > networkPool) rewardFromPool = networkPool;
      networkPool -= rewardFromPool;
      totalSupply += rewardFromPool;
    }

    const totalReward = rewardFromPool + feeAccum;

    const block = {
      index: last.idx + 1,
      prevHash: last.hash,
      timestamp: Math.floor(Date.now() / 1000),
      validator,
      txs,
      reward_units: String(totalReward),
      fee_pool_units: String(feeAccum),
    };
    block.txRoot = sha256(canonical(txs));
    block.hash = sha256(canonical(block));

    db.prepare(`
      INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward_units, fee_pool_units)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      block.index, block.hash, block.prevHash, block.timestamp,
      block.validator, JSON.stringify(txs), Number(totalReward), Number(feeAccum)
    );

    for (const t of pending) {
      const amount = BigInt(t.amount_units);
      const fee = BigInt(t.fee_units || 0);

      if (t.type === 'transfer') {
        db.prepare('UPDATE balances SET amount_units = amount_units - ? WHERE address = ?')
          .run(Number(amount + fee), t.from_addr);
        db.prepare(`
          INSERT INTO balances (address, amount_units) VALUES (?, ?)
          ON CONFLICT(address) DO UPDATE SET amount_units = amount_units + excluded.amount_units
        `).run(t.to_addr, Number(amount));
      } else if (t.type === 'stake') {
        db.prepare('UPDATE balances SET amount_units = amount_units - ? WHERE address = ?')
          .run(Number(amount), t.from_addr);
        db.prepare(`
          INSERT INTO stakes (address, amount_units) VALUES (?, ?)
          ON CONFLICT(address) DO UPDATE SET amount_units = amount_units + excluded.amount_units
        `).run(t.from_addr, Number(amount));
      } else if (t.type === 'unstake') {
        db.prepare('UPDATE stakes SET amount_units = amount_units - ? WHERE address = ?')
          .run(Number(amount), t.from_addr);
        db.prepare(`
          INSERT INTO balances (address, amount_units) VALUES (?, ?)
          ON CONFLICT(address) DO UPDATE SET amount_units = amount_units + excluded.amount_units
        `).run(t.from_addr, Number(amount));
      }

      db.prepare(`
        INSERT INTO nonces (address, nonce) VALUES (?, 1)
        ON CONFLICT(address) DO UPDATE SET nonce = nonce + 1
      `).run(t.from_addr);

      db.prepare("UPDATE txs SET status = 'confirmed', block_idx = ? WHERE txid = ?")
        .run(block.index, t.txid);
    }

    const leftover = distributeReward(totalReward);
    if (leftover && leftover > 0n) {
      networkPool += leftover;
    }

    setSystem('network_pool_units', networkPool);
    setSystem('fee_pool_units', 0n);
    setSystem('total_supply_units', totalSupply);

    console.log(
      `[block] #${block.index} validator=${validator.slice(0, 10)}... txs=${txs.length} reward=${Number(totalReward)} units pool=${networkPool.toString()}`
    );
  }, CONFIG.BLOCK_TIME_MS);
}