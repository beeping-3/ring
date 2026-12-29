import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const db = new Database(path.join(__dirname, '../data/blockchain.sqlite'));

db.exec(`
  CREATE TABLE IF NOT EXISTS blocks (
    idx INTEGER PRIMARY KEY,
    hash TEXT UNIQUE,
    prev_hash TEXT,
    timestamp INTEGER,
    validator TEXT,
    txs_json TEXT,
    reward REAL
  );
  CREATE TABLE IF NOT EXISTS balances (
    address TEXT PRIMARY KEY,
    amount REAL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS stakes (
    address TEXT PRIMARY KEY,
    amount REAL DEFAULT 0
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
    amount REAL,
    data TEXT,
    nonce INTEGER,
    block_idx INTEGER,
    status TEXT DEFAULT 'pending'
  );
`);

export default db;