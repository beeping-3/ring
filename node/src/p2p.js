import { WebSocketServer, WebSocket } from 'ws';
import db from './db.js';
import { CONFIG } from './config.js';
import { submitTransaction } from './api.js';
import { applyRemoteBlock, reorgToChain } from './minter.js';

const sockets = new Set();
const knownPeers = new Set();
const publicUrl = process.env.PUBLIC_P2P_URL || null;

function normalizeWsUrl(raw) {
  if (!raw) return null;
  let u = raw.trim();
  u = u.replace(/^https?:\/\//i, 'ws://').replace(/^tcp:\/\//i, 'ws://');
  if (!/^wss?:\/\//i.test(u)) u = 'ws://' + u;
  return u.replace(/\/$/, '');
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function broadcast(payload, exclude = null) {
  const raw = JSON.stringify(payload);
  for (const ws of sockets) {
    if (ws !== exclude && ws.readyState === WebSocket.OPEN) {
      ws.send(raw);
    }
  }
}

function getTip() {
  return db.prepare('SELECT idx, hash FROM blocks ORDER BY idx DESC LIMIT 1').get() || { idx: 0, hash: '' };
}

function handleBlocks(ws, blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return;
  const sorted = [...blocks].sort((a, b) => a.idx - b.idx);
  let applied = 0;
  for (const b of sorted) {
    if (applyRemoteBlock(b)) applied++;
  }
  if (applied === 0) {
    if (reorgToChain(sorted)) applied = sorted.length;
  }
  if (applied > 0) {
    const tip = getTip();
    sendJson(ws, { type: 'GET_BLOCKS', from: Math.max(0, tip.idx - 10), limit: CONFIG.MAX_SYNC_BATCH });
  }
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch (_) {
    return;
  }

  if (msg.type === 'HELLO') {
    if (msg.listenUrl) {
      const norm = normalizeWsUrl(msg.listenUrl);
      if (norm && !norm.includes('127.0.0.1') && !norm.includes('localhost')) {
        knownPeers.add(norm);
        db.prepare('INSERT OR REPLACE INTO peers (url, last_seen) VALUES (?, ?)').run(norm, Date.now());
      }
    }
    const tip = getTip();
    sendJson(ws, { type: 'STATUS', height: tip.idx, tip: tip.hash, peers: Array.from(knownPeers) });
    if (typeof msg.height === 'number' && msg.height > tip.idx) {
      sendJson(ws, { type: 'GET_BLOCKS', from: Math.max(0, tip.idx - 10), limit: CONFIG.MAX_SYNC_BATCH });
    }
    return;
  }

  if (msg.type === 'STATUS') {
    if (Array.isArray(msg.peers)) {
      for (const p of msg.peers) {
        const norm = normalizeWsUrl(p);
        if (norm && !norm.includes('127.0.0.1') && !norm.includes('localhost')) knownPeers.add(norm);
      }
    }
    const tip = getTip();
    if (typeof msg.height === 'number' && msg.height > tip.idx) {
      sendJson(ws, { type: 'GET_BLOCKS', from: Math.max(0, tip.idx - 10), limit: CONFIG.MAX_SYNC_BATCH });
    } else if (typeof msg.height === 'number' && msg.height === tip.idx && msg.tip && msg.tip !== tip.hash) {
      sendJson(ws, { type: 'GET_BLOCKS', from: Math.max(0, tip.idx - 10), limit: CONFIG.MAX_SYNC_BATCH });
    }
    return;
  }

  if (msg.type === 'GET_BLOCKS') {
    const from = Math.max(0, Number(msg.from || 0));
    const limit = Math.min(CONFIG.MAX_SYNC_BATCH, Math.max(1, Number(msg.limit || 50)));
    const blocks = db.prepare('SELECT * FROM blocks WHERE idx >= ? ORDER BY idx ASC LIMIT ?').all(from, limit);
    sendJson(ws, { type: 'BLOCKS', blocks });
    return;
  }

  if (msg.type === 'BLOCKS') {
    handleBlocks(ws, msg.blocks);
    return;
  }

  if (msg.type === 'NEW_TX' && msg.tx) {
    const res = submitTransaction(msg.tx);
    if (res.ok && !res.duplicate) broadcast({ type: 'NEW_TX', tx: msg.tx }, ws);
    return;
  }

  if (msg.type === 'NEW_BLOCK' && msg.block) {
    const applied = applyRemoteBlock(msg.block);
    if (applied) {
      broadcast({ type: 'NEW_BLOCK', block: msg.block }, ws);
    } else {
      const tip = getTip();
      sendJson(ws, { type: 'GET_BLOCKS', from: Math.max(0, tip.idx - 10), limit: CONFIG.MAX_SYNC_BATCH });
    }
  }
}

export function connectPeer(rawUrl) {
  const url = normalizeWsUrl(rawUrl);
  if (!url) return;
  knownPeers.add(url);

  try {
    const ws = new WebSocket(url);
    ws._peerUrl = url;
    ws.on('open', () => {
      sockets.add(ws);
      const tip = getTip();
      sendJson(ws, {
        type: 'HELLO',
        height: tip.idx,
        tip: tip.hash,
        listenUrl: publicUrl || undefined,
      });
    });
    ws.on('message', (data) => handleMessage(ws, data));
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => sockets.delete(ws));
  } catch (_) {}
}

export function startP2P(seedPeers = []) {
  const wss = new WebSocketServer({ port: CONFIG.P2P_PORT });
  wss.on('connection', (ws) => {
    sockets.add(ws);
    ws.on('message', (data) => handleMessage(ws, data));
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => sockets.delete(ws));
  });

  const saved = db.prepare('SELECT url FROM peers').all().map(r => r.url);
  for (const p of [...saved, ...seedPeers]) connectPeer(p);

  setInterval(() => {
    const tip = getTip();
    broadcast({ type: 'STATUS', height: tip.idx, tip: tip.hash, peers: Array.from(knownPeers) });
    for (const p of knownPeers) {
      const active = Array.from(sockets).some(s => s._peerUrl === p && s.readyState === WebSocket.OPEN);
      if (!active) connectPeer(p);
    }
  }, 5000);

  if (CONFIG.DEBUG) console.log(`[p2p] :${CONFIG.P2P_PORT}`);
}