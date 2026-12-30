import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.RING_DATA || path.join(__dirname, '../data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'blockchain.sqlite'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;

  CREATE TABLE IF NOT EXISTS blocks (
    idx INTEGER PRIMARY KEY,
    hash TEXT UNIQUE,
    prev_hash TEXT,
    timestamp INTEGER,
    validator TEXT,
    tx_root TEXT,
    txs_json TEXT,
    reward TEXT
  );
  CREATE TABLE IF NOT EXISTS balances (
    address TEXT PRIMARY KEY,
    amount TEXT DEFAULT '0'
  );
  CREATE TABLE IF NOT EXISTS stakes (
    address TEXT PRIMARY KEY,
    amount TEXT DEFAULT '0'
  );
  CREATE TABLE IF NOT EXISTS nonces (
    address TEXT PRIMARY KEY,
    nonce INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS txs (
    txid TEXT PRIMARY KEY,
    type TEXT,
    from_addr TEXT,
    to_addr TEXT,
    amount_sat TEXT,
    data TEXT,
    nonce INTEGER,
    pubkey TEXT,
    signature TEXT,
    block_idx INTEGER,
    status TEXT DEFAULT 'pending'
  );
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS peers (
    url TEXT PRIMARY KEY,
    last_seen INTEGER DEFAULT 0
  );
`);

export function runTx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    throw err;
  }
}

export default db;
