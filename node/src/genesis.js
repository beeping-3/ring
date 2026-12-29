import db from './db.js';
import { CONFIG } from './config.js';
import { sha256, canonical } from './crypto.js';

export function ensureGenesis() {
  const existing = db.prepare('SELECT * FROM blocks WHERE idx = 0').get();
  if (existing) return;

  const genesis = {
    index: 0,
    prevHash: '0'.repeat(64),
    timestamp: Math.floor(Date.now() / 1000),
    validator: CONFIG.GENESIS_ADDRESS,
    txs: [],
    reward: 0,
  };
  const hash = sha256(canonical(genesis));
  genesis.hash = hash;

  db.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    0, hash, genesis.prevHash, genesis.timestamp, genesis.validator, '[]', 0
  );

  db.prepare('INSERT OR REPLACE INTO balances (address, amount) VALUES (?, ?)')
    .run(CONFIG.GENESIS_ADDRESS, CONFIG.GENESIS_STAKE);
  db.prepare('INSERT OR REPLACE INTO stakes (address, amount) VALUES (?, ?)')
    .run(CONFIG.GENESIS_ADDRESS, CONFIG.GENESIS_STAKE);

  console.log('[genesis] created, address:', CONFIG.GENESIS_ADDRESS);
}