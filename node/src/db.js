import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, 'blockchain.sqlite'));

db.exec(`
  CREATE TABLE IF NOT EXISTS blocks (
    idx INTEGER PRIMARY KEY,
    hash TEXT UNIQUE,
    prev_hash TEXT,
    timestamp INTEGER,
    validator TEXT,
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
    amount TEXT,
    data TEXT,
    nonce INTEGER,
    block_idx INTEGER,
    status TEXT DEFAULT 'pending'
  );
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

export default db;