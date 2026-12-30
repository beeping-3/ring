import net from 'net';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = path.join(__dirname, '../data/blockchain.sqlite');

const peers = new Set();
const seenTx = new Set();
const seenBlock = new Set();

let dbRef = null;
let txHandler = null;
let blockHandler = null;

export function setDb(db) { dbRef = db; }
export function setHandlers(onTx, onBlock) {
  txHandler = onTx;
  blockHandler = onBlock;
}

function sendFrame(socket, obj) {
  if (!socket || socket.destroyed) return;
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(payload.length, 0);
  try {
    socket.write(Buffer.concat([len, payload]));
  } catch {}
}

function broadcast(obj) {
  for (const s of peers) sendFrame(s, obj);
}

export function broadcastTx(tx) {
  const id = JSON.stringify(tx);
  if (seenTx.has(id)) return;
  seenTx.add(id);
  broadcast({ type: 'tx', tx });
}

export function broadcastBlock(block) {
  if (!block || !block.hash) return;
  if (seenBlock.has(block.hash)) return;
  seenBlock.add(block.hash);
  broadcast({ type: 'block', block });
}

function attachReader(socket, onMsg) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg;
      try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
      onMsg(msg);
    }
  });
}

function handleMsg(msg) {
  if (!msg || !msg.type) return;

  if (msg.type === 'get_db') {
    return;
  }
  if (msg.type === 'tx' && msg.tx) {
    if (txHandler) txHandler(msg.tx);
  } else if (msg.type === 'block' && msg.block) {
    if (blockHandler) blockHandler(msg.block);
  }
}

export function startP2PServer() {
  const server = net.createServer((socket) => {
    peers.add(socket);
    attachReader(socket, (msg) => {
      if (msg.type === 'get_db') {
        try {
          const data = fs.readFileSync(DB_PATH);
          sendFrame(socket, { type: 'db', data: data.toString('base64') });
        } catch (e) {}
      } else {
        handleMsg(msg);
      }
    });
    socket.on('close', () => peers.delete(socket));
    socket.on('error', () => peers.delete(socket));
  });

  server.listen(CONFIG.P2P_PORT, () => {
    console.log(`[p2p] tcp listening on :${CONFIG.P2P_PORT}`);
  });
}

export function connectPeers(urls) {
  for (const raw of urls) {
    const url = raw.replace(/^ws:\/\//, 'tcp://');
    let host = '';
    let port = 0;
    try {
      const m = url.replace(/^tcp:\/\//, '').match(/^([^:]+):(\d+)$/);
      if (!m) continue;
      host = m[1];
      port = parseInt(m[2], 10);
    } catch { continue; }
    connectPeer(host, port);
  }
}

function connectPeer(host, port) {
  let socket;
  try { socket = net.createConnection({ host, port }); } catch { return; }

  socket.on('connect', () => {
    peers.add(socket);
    console.log(`[p2p] connected to ${host}:${port}`);
  });

  attachReader(socket, handleMsg);

  socket.on('close', () => {
    peers.delete(socket);
    setTimeout(() => connectPeer(host, port), 5000);
  });

  socket.on('error', () => {
    peers.delete(socket);
  });
}

export function downloadDbFromPeer(urlStr) {
  return new Promise((resolve, reject) => {
    const url = urlStr.replace(/^ws:\/\//, 'tcp://');
    const m = url.replace(/^tcp:\/\//, '').match(/^([^:]+):(\d+)$/);
    if (!m) return reject(new Error('bad url'));

    const host = m[1];
    const port = parseInt(m[2], 10);
    const socket = net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      reject(new Error('timeout'));
    }, 20000);

    socket.on('connect', () => {
      sendFrame(socket, { type: 'get_db' });
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) break;
        const body = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        let msg;
        try { msg = JSON.parse(body.toString('utf8')); } catch { continue; }
        if (msg.type === 'db' && msg.data) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try { socket.destroy(); } catch {}
          resolve(Buffer.from(msg.data, 'base64'));
          return;
        }
      }
    });

    socket.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}