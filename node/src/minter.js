import db from './db.js';
import { CONFIG } from './config.js';
import { selectValidator } from './pos.js';
import { sha256, canonical } from './crypto.js';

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

    const totalMinted = db.prepare('SELECT COALESCE(SUM(reward),0) as s FROM blocks').get().s;
    const reward = totalMinted + CONFIG.BLOCK_REWARD <= CONFIG.MAX_SUPPLY
      ? CONFIG.BLOCK_REWARD : 0;

    const block = {
      index: last.idx + 1,
      prevHash: last.hash,
      timestamp: Math.floor(Date.now() / 1000),
      validator,
      txs,
      reward,
    };
    block.txRoot = sha256(canonical(txs));
    block.hash = sha256(canonical(block));

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      block.index, block.hash, block.prevHash, block.timestamp,
      block.validator, JSON.stringify(txs), reward
    );

    for (const t of pending) {
      if (t.type === 'transfer') {
        db.prepare('UPDATE balances SET amount = amount - ? WHERE address = ?').run(t.amount, t.from_addr);
        db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = amount + ?')
          .run(t.to_addr, t.amount, t.amount);
      } else if (t.type === 'stake') {
        db.prepare('UPDATE balances SET amount = amount - ? WHERE address = ?').run(t.amount, t.from_addr);
        db.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = amount + ?')
          .run(t.from_addr, t.amount, t.amount);
      } else if (t.type === 'unstake') {
        db.prepare('UPDATE stakes SET amount = amount - ? WHERE address = ?').run(t.amount, t.from_addr);
        db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = amount + ?')
          .run(t.from_addr, t.amount, t.amount);
      }
      db.prepare('UPDATE nonces SET nonce = nonce + 1 WHERE address = ?').run(t.from_addr);
      db.prepare("UPDATE txs SET status = 'confirmed', block_idx = ? WHERE txid = ?")
        .run(block.index, t.txid);
    }

    if (reward > 0) {
      db.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = amount + ?')
        .run(validator, reward, reward);
    }

    console.log(`[block] #${block.index} validator=${validator.slice(0,10)} txs=${txs.length} reward=${reward}`);
  }, CONFIG.BLOCK_TIME_MS);
}