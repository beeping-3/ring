import { WebSocketServer, WebSocket } from 'ws';
import { CONFIG } from './config.js';
import { applyNextBlock } from './minter.js';

const P2P_PORT = Number(process.env.P2P_PORT || 6001);
const PEERS = process.env.PEERS ? process.env.PEERS.split(',') : [];

let sockets = [];

const MessageType = {
  QUERY_LATEST: 0,
  QUERY_ALL: 1,
  RESPONSE_BLOCKCHAIN: 2,
};

export function getPeerCount() {
  return sockets.length;
}

export function getPeerList() {
  return sockets.map(s => s._socket.remoteAddress + ':' + s._socket.remotePort);
}

function write(ws, message) {
  try {
    ws.send(JSON.stringify(message));
  } catch (_) {}
}

export function broadcast(message) {
  for (const s of sockets) write(s, message);
}

function queryChainLengthMsg() {
  return { type: MessageType.QUERY_LATEST };
}

function queryAllMsg() {
  return { type: MessageType.QUERY_ALL };
}

function responseChainMsg(blocks) {
  return { type: MessageType.RESPONSE_BLOCKCHAIN, data: JSON.stringify(blocks) };
}

export function responseLatestMsg(block) {
  return { type: MessageType.RESPONSE_BLOCKCHAIN, data: JSON.stringify([block]) };
}

function initConnection(ws) {
  sockets.push(ws);
  initMessageHandler(ws);
  initErrorHandler(ws);
  write(ws, queryChainLengthMsg());
}

function initMessageHandler(ws) {
  ws.on('message', (data) => {
    let message;
    try { message = JSON.parse(data); } catch (_) { return; }
    switch (message.type) {
      case MessageType.QUERY_LATEST:
        write(ws, responseChainMsg(getAllBlocks()));
        break;
      case MessageType.QUERY_ALL:
        write(ws, responseChainMsg(getAllBlocks()));
        break;
      case MessageType.RESPONSE_BLOCKCHAIN:
        handleBlockchainResponse(message, ws);
        break;
    }
  });
}

function initErrorHandler(ws) {
  const closeConnection = () => {
    const idx = sockets.indexOf(ws);
    if (idx >= 0) sockets.splice(idx, 1);
  };
  ws.on('close', closeConnection);
  ws.on('error', closeConnection);
}

function getAllBlocks() {
  return dbBlocks();
}

import db from './db.js';
function dbBlocks() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx ASC').all();
}

function getLatestBlock() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get() || null;
}

function handleBlockchainResponse(message, ws) {
  let receivedBlocks;
  try { receivedBlocks = JSON.parse(message.data); } catch (_) { return; }
  if (!Array.isArray(receivedBlocks) || receivedBlocks.length === 0) return;
  receivedBlocks.sort((a, b) => a.idx - b.idx);

  const latestBlockReceived = receivedBlocks[receivedBlocks.length - 1];
  const latestBlockHeld = getLatestBlock();
  if (!latestBlockHeld) return;

  if (latestBlockReceived.idx > latestBlockHeld.idx) {
    if (latestBlockHeld.hash === latestBlockReceived.prev_hash) {
      const res = applyNextBlock(latestBlockReceived);
      if (res.ok) {
        broadcast(responseLatestMsg(latestBlockReceived));
      } else {
        broadcast(queryAllMsg());
      }
    } else if (receivedBlocks.length === 1) {
      broadcast(queryAllMsg());
    } else {
      replaceChain(receivedBlocks);
    }
  }
}

function replaceChain(newBlocks) {
  if (newBlocks.length <= db.prepare('SELECT COUNT(*) AS c FROM blocks').get().c) return;
  const genesisNew = newBlocks[0];
  const genesisLocal = db.prepare('SELECT * FROM blocks WHERE idx = 0').get();
  if (!genesisLocal || genesisNew.hash !== genesisLocal.hash) return;

  const tip = getLatestBlock();
  const commonIdx = findCommonIdx(newBlocks, tip);
  if (commonIdx < 0) return;

  const toApply = newBlocks.filter(b => b.idx > commonIdx);
  if (toApply.length === 0) return;

  for (const b of toApply) {
    const res = applyNextBlock(b);
    if (!res.ok) return;
  }
  broadcast(responseLatestMsg(getLatestBlock()));
}

function findCommonIdx(newBlocks, localTip) {
  const map = new Set(newBlocks.map(b => b.hash));
  let cursor = localTip;
  while (cursor) {
    if (map.has(cursor.hash)) return cursor.idx;
    if (cursor.idx === 0) break;
    cursor = db.prepare('SELECT * FROM blocks WHERE idx = ?').get(cursor.idx - 1);
  }
  return -1;
}

function connectToPeers(newPeers) {
  for (const peer of newPeers) {
    if (!peer) continue;
    const ws = new WebSocket(peer);
    ws.on('open', () => initConnection(ws));
    ws.on('error', () => {});
  }
}

export function initP2P() {
  const server = new WebSocketServer({ port: P2P_PORT });
  server.on('connection', (ws) => initConnection(ws));
  if (CONFIG.DEBUG) console.log('[p2p] ws :' + P2P_PORT);
  connectToPeers(PEERS);
}