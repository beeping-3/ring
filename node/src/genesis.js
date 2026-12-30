import db, { runTx } from './db.js';
import { CONFIG } from './config.js';
import { sha256, canonical } from './crypto.js';

export function ensureGenesis() {
  const existing = db.prepare('SELECT idx FROM blocks WHERE idx = 0').get();
  if (existing) return;

  runTx(() => {
    const txs = [];
    const txRoot = sha256(canonical(txs));
    const genesis = {
      index: 0,
      prevHash: '0'.repeat(64),
      timestamp: 1735600000,
      validator: CONFIG.GENESIS_ADDRESS,
      txRoot,
      txs,
      reward: '0',
    };
    const hash = sha256(canonical(genesis));

    db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, tx_root, txs_json, reward)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      0, hash, genesis.prevHash, genesis.timestamp, genesis.validator, txRoot, '[]', '0'
    );

    db.prepare('INSERT OR REPLACE INTO balances (address, amount) VALUES (?, ?)')
      .run(CONFIG.GENESIS_ADDRESS, CONFIG.GENESIS_SAT.toString());

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .run('net_pool', CONFIG.NET_POOL_SAT.toString());

    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
      .run('fees_pending', '0');
  });
}
