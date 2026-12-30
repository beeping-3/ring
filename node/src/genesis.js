import db from './db.js';
import { CONFIG } from './config.js';
import { sha256, canonical, isValidAddress } from './crypto.js';

export function getSystem(key) {
  const row = db.prepare('SELECT value_int FROM system WHERE key = ?').get(key);
  return row ? BigInt(row.value_int) : 0n;
}

export function setSystem(key, value) {
  db.prepare(`
    INSERT INTO system (key, value_int) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value_int = excluded.value_int
  `).run(key, Number(value));
}

export function ensureGenesis() {
  const existing = db.prepare('SELECT * FROM blocks WHERE idx = 0').get();
  if (existing) return;

  if (!isValidAddress(CONFIG.GENESIS_ADDRESS)) {
    throw new Error('GENESIS_ADDRESS must start with rng');
  }

  const genesis = {
    index: 0,
    prevHash: '0'.repeat(64),
    timestamp: Math.floor(Date.now() / 1000),
    validator: CONFIG.GENESIS_ADDRESS,
    txs: [],
    reward_units: 0,
    fee_pool_units: 0,
  };
  genesis.hash = sha256(canonical(genesis));

  db.prepare(`
    INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward_units, fee_pool_units)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    0, genesis.hash, genesis.prevHash, genesis.timestamp,
    genesis.validator, '[]', 0, 0
  );

  db.prepare('INSERT OR REPLACE INTO balances (address, amount_units) VALUES (?, ?)')
    .run(CONFIG.GENESIS_ADDRESS, Number(CONFIG.GENESIS_UNITS));

  setSystem('network_pool_units', CONFIG.NETWORK_POOL_UNITS);
  setSystem('fee_pool_units', 0n);
  setSystem('total_supply_units', CONFIG.GENESIS_UNITS);
  setSystem('staking_active', 0n);

  console.log('[genesis] created, address:', CONFIG.GENESIS_ADDRESS);
  console.log('[genesis] genesis balance:', CONFIG.GENESIS_UNITS.toString(), 'units');
  console.log('[genesis] network pool:', CONFIG.NETWORK_POOL_UNITS.toString(), 'units');
}