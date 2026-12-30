import { WebSocketServer, WebSocket } from 'ws';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '../data/blockchain.sqlite');

const peers = new Set();
const seenTx = new Set();
const seenBlock = new Set();
let dbRef = null;
let broadcastTxFn = null;
let broadcastBlockFn = null;

export function setDb(db) {
  dbRef = db;
}

export function setBroadcasters(txFn, blockFn) {
  broadcastTxFn = txFn;
  broadcastBlockFn = blockFn;
}

export function broadcastTx(tx) {
  const id = JSON.stringify(tx);
  if (seenTx.has(id)) return;
  seenTx.add(id);
  const data = JSON.stringify({ type: 'tx', tx });
  for (const ws of peers) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

export function broadcastBlock(block) {
  if (seenBlock.has(block.hash)) return;
  seenBlock.add(block.hash);
  const data = JSON.stringify({ type: 'block', block });
  for (const ws of peers) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

function applyTx(tx) {
  if (!dbRef) return;
  const { sha256, canonical } = globalThis.__ring_crypto;
  const txid = sha256(canonical(tx));
  if (seenTx.has(txid)) return;
  seenTx.add(txid);

  const exists = dbRef.prepare('SELECT txid FROM txs WHERE txid = ?').get(txid);
  if (exists) return;

  const { type, from, to, amount, data, nonce } = tx;
  if (!['transfer', 'stake', 'unstake'].includes(type)) return;
  if (typeof from !== 'string' || !from.startsWith('RNG')) return;
  if (typeof to !== 'string' || !to.startsWith('RNG')) return;
  if (typeof amount !== 'number' || amount <= 0) return;
  if (data && (typeof data !== 'string' || data.length > 128)) return;

  const curNonce = dbRef.prepare('SELECT nonce FROM nonces WHERE address = ?').get(from)?.nonce || 0;
  if (nonce !== curNonce) return;

  const amountSat = BigInt(Math.round(amount * CONFIG.SATOSHI));
  const getBal = a => BigInt(dbRef.prepare('SELECT amount FROM balances WHERE address = ?').get(a)?.amount || 0);
  const getStk = a => BigInt(dbRef.prepare('SELECT amount FROM stakes WHERE address = ?').get(a)?.amount || 0);
  const setBal = (a, v) => dbRef.prepare('INSERT INTO balances (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?').run(a, v.toString(), v.toString());
  const setStk = (a, v) => dbRef.prepare('INSERT INTO stakes (address, amount) VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET amount = ?').run(a, v.toString(), v.toString());

  const bal = getBal(from);
  const stk = getStk(from);

  if (type === 'transfer') {
    if (bal < amountSat + CONFIG.FEE_SAT) return;
    setBal(from, bal - amountSat - CONFIG.FEE_SAT);
    setBal(to, getBal(to) + amountSat);
    dbRef.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('fees_pending', '0')").run();
    dbRef.prepare("UPDATE meta SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT) WHERE key = 'fees_pending'").run(CONFIG.FEE_SAT.toString());
  } else if (type === 'stake') {
    if (bal < amountSat) return;
    setBal(from, bal - amountSat);
    setStk(from, stk + amountSat);
  } else if (type === 'unstake') {
    if (stk < amountSat) return;
    setStk(from, stk - amountSat);
    setBal(from, bal + amountSat);
  }

  dbRef.prepare('INSERT INTO nonces (address, nonce) VALUES (?, 1) ON CONFLICT(address) DO UPDATE SET nonce = nonce + 1').run(from);
  dbRef.prepare(`INSERT OR IGNORE INTO txs (txid, type, from_addr, to_addr, amount, data, nonce, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'confirmed')`).run(
    txid, type, from, to, amountSat.toString(), data || '', nonce
  );

  if (broadcastTxFn) broadcastTxFn(tx);
}

function applyBlock(block) {
  if (!dbRef) return;
  if (!block || !block.hash) return;
  if (seenBlock.has(block.hash)) return;
  seenBlock.add(block.hash);

  const last = dbRef.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get();
  if (!last) return;
  if (block.index <= last.idx) return;

  if (block.index !== last.idx + 1) {
    return;
  }
  if (block.prevHash !== last.hash) return;

  dbRef.prepare(`INSERT INTO blocks (idx, hash, prev_hash, timestamp, validator, txs_json, reward)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    block.index, block.hash, block.prevHash, block.timestamp,
    block.validator, JSON.stringify(block.txs || []), block.reward
  );

  const { sha256, canonical } = globalThis.__ring_crypto;
  for (const t of (block.txs || [])) {
    const txid = sha256(canonical(t));
    dbRef.prepare("UPDATE txs SET block_idx = ? WHERE txid = ?").run(block.index, txid);
  }

  if (broadcastBlockFn) broadcastBlockFn(block);
}

function handleMessage(ws, raw) {
  let msg;
  try { msg = JSON.parse(raw.toString()); } catch { return; }

  if (msg.type === 'get_db') {
    try {
      const buf = fs.readFileSync(DB_PATH);
      ws.send(JSON.stringify({ type: 'db', data: buf.toString('base64') }));
    } catch (e) {}
  } else if (msg.type === 'tx') {
    applyTx(msg.tx);
  } else if (msg.type === 'block') {
    applyBlock(msg.block);
  }
}

export function startP2PServer() {
  const wss = new WebSocketServer({ port: CONFIG.P2P_PORT });
  console.log(`[p2p] listening on :${CONFIG.P2P_PORT}`);
  wss.on('connection', (ws) => {
    peers.add(ws);
    ws.on('message', (raw) => handleMessage(ws, raw));
    ws.on('close', () => peers.delete(ws));
    ws.on('error', () => peers.delete(ws));
  });
}

export function connectPeers(urls) {
  for (const url of urls) connectPeer(url);
}

function connectPeer(url) {
  let ws;
  try { ws = new WebSocket(url); } catch { return; }

  ws.on('open', () => {
    peers.add(ws);
    console.log(`[p2p] connected to ${url}`);
  });
  ws.on('message', (raw) => handleMessage(ws, raw));
  ws.on('close', () => {
    peers.delete(ws);
    setTimeout(() => connectPeer(url), 5000);
  });
  ws.on('error', () => peers.delete(ws));
}

export function downloadDbFromPeer(url) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return reject(e); }
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('timeout'));
    }, 15000);

    ws.on('open', () => ws.send(JSON.stringify({ type: 'get_db' })));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'db' && msg.data) {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        resolve(Buffer.from(msg.data, 'base64'));
      }
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}