import { WebSocketServer, WebSocket } from 'ws';
import { CONFIG } from './config.js';
import db from './db.js';
import { applyNextBlock } from './minter.js';

const P2P_PORT = Number(process.env.P2P_PORT || 6001);
const PEERS = process.env.PEERS ? process.env.PEERS.split(',').map(s => s.trim()).filter(Boolean) : [];

let sockets = [];

const MessageType = {
  QUERY_LATEST: 0,
  QUERY_ALL: 1,
  RESPONSE_BLOCKCHAIN: 2,
};

function log(...args) {
  console.log('[p2p]', ...args);
}

export function getPeerCount() {
  return sockets.length;
}

export function getPeerList() {
  return sockets.map(s => (s._socket ? `${s._socket.remoteAddress}:${s._socket.remotePort}` : 'unknown'));
}

function write(ws, message) {
  try {
    ws.send(JSON.stringify(message));
    log('-> sent', messageName(message.type), message.type === MessageType.RESPONSE_BLOCKCHAIN ? `blocks=${JSON.parse(message.data).length}` : '');
  } catch (e) {
    log('-> send error', e.message);
  }
}

export function broadcast(message) {
  log('-> broadcast', messageName(message.type), 'to', sockets.length, 'peers');
  for (const s of sockets) write(s, message);
}

function messageName(type) {
  if (type === MessageType.QUERY_LATEST) return 'QUERY_LATEST';
  if (type === MessageType.QUERY_ALL) return 'QUERY_ALL';
  if (type === MessageType.RESPONSE_BLOCKCHAIN) return 'RESPONSE_BLOCKCHAIN';
  return 'UNKNOWN(' + type + ')';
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

function getAllBlocks() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx ASC').all();
}

function getLatestBlock() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get() || null;
}

function initConnection(ws) {
  log('new connection, total peers =', sockets.length + 1);
  sockets.push(ws);
  initMessageHandler(ws);
  initErrorHandler(ws);
  write(ws, queryChainLengthMsg());
}

function initMessageHandler(ws) {
  ws.on('message', (data) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch (e) {
      log('<- bad JSON:', e.message);
      return;
    }
    log('<- received', messageName(message.type));
    switch (message.type) {
      case MessageType.QUERY_LATEST:
        log('peer wants latest chain, sending all blocks');
        write(ws, responseChainMsg(getAllBlocks()));
        break;
      case MessageType.QUERY_ALL:
        log('peer wants full chain, sending all blocks');
        write(ws, responseChainMsg(getAllBlocks()));
        break;
      case MessageType.RESPONSE_BLOCKCHAIN:
        handleBlockchainResponse(message, ws);
        break;
      default:
        log('unknown message type', message.type);
    }
  });
}

function initErrorHandler(ws) {
  const closeConnection = (reason) => {
    const idx = sockets.indexOf(ws);
    if (idx >= 0) sockets.splice(idx, 1);
    log('connection closed (' + reason + '), total peers =', sockets.length);
  };
  ws.on('close', () => closeConnection('close'));
  ws.on('error', (e) => closeConnection('error: ' + e.message));
}

function handleBlockchainResponse(message, ws) {
  let receivedBlocks;
  try {
    receivedBlocks = JSON.parse(message.data);
  } catch (e) {
    log('bad blockchain data:', e.message);
    return;
  }
  if (!Array.isArray(receivedBlocks) || receivedBlocks.length === 0) {
    log('received empty blockchain');
    return;
  }
  receivedBlocks.sort((a, b) => a.idx - b.idx);

  const latestBlockReceived = receivedBlocks[receivedBlocks.length - 1];
  const latestBlockHeld = getLatestBlock();
  if (!latestBlockHeld) {
    log('no local tip yet');
    return;
  }

  log(`local height=${latestBlockHeld.idx} (${latestBlockHeld.hash.slice(0, 12)}), received height=${latestBlockReceived.idx} (${latestBlockReceived.hash.slice(0, 12)})`);

  if (latestBlockReceived.idx > latestBlockHeld.idx) {
    if (latestBlockHeld.hash === latestBlockReceived.prev_hash) {
      log('we are behind by 1 block and prev_hash matches -> applying block', latestBlockReceived.idx);
      const res = applyNextBlock(latestBlockReceived);
      if (res.ok) {
        log('block', latestBlockReceived.idx, 'applied successfully -> broadcasting it');
        broadcast(responseLatestMsg(latestBlockReceived));
      } else {
        log('failed to apply block', latestBlockReceived.idx, 'error:', res.error);
        broadcast(queryAllMsg());
      }
    } else if (receivedBlocks.length === 1) {
      log('we are behind, but prev_hash mismatch -> asking full chain');
      broadcast(queryAllMsg());
    } else {
      log('received chain is longer, replacing local chain');
      replaceChain(receivedBlocks);
    }
  } else {
    log('received chain is not longer than local -> do nothing');
  }
}

function replaceChain(newBlocks) {
  const localCount = db.prepare('SELECT COUNT(*) AS c FROM blocks').get().c;
  log('replaceChain: incoming', newBlocks.length, 'blocks, local', localCount);
  if (newBlocks.length <= localCount) {
    log('incoming chain not longer');
    return;
  }
  const genesisNew = newBlocks[0];
  const genesisLocal = db.prepare('SELECT * FROM blocks WHERE idx = 0').get();
  if (!genesisLocal || genesisNew.hash !== genesisLocal.hash) {
    log('genesis mismatch');
    return;
  }

  const tip = getLatestBlock();
  const commonIdx = findCommonIdx(newBlocks, tip);
  if (commonIdx < 0) {
    log('no common ancestor found');
    return;
  }
  log('common ancestor at idx', commonIdx);

  const toApply = newBlocks.filter(b => b.idx > commonIdx);
  log('applying', toApply.length, 'blocks from common ancestor');
  for (const b of toApply) {
    log('  -> applying block', b.idx, b.hash.slice(0, 12));
    const res = applyNextBlock(b);
    if (!res.ok) {
      log('  -> failed to apply block', b.idx, 'error:', res.error);
      return;
    }
    log('  -> block', b.idx, 'applied ok');
  }
  log('chain replaced, new height =', getLatestBlock().idx);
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
    log('connecting to peer', peer);
    const ws = new WebSocket(peer);
    ws.on('open', () => {
      log('connected to', peer);
      initConnection(ws);
    });
    ws.on('error', (e) => {
      log('connection error to', peer, ':', e.message);
    });
  }
}

export function initP2P() {
  const server = new WebSocketServer({ port: P2P_PORT });
  server.on('listening', () => {
    log('WebSocket server listening on port', P2P_PORT);
  });
  server.on('connection', (ws) => {
    log('incoming WebSocket connection');
    initConnection(ws);
  });
  server.on('error', (e) => {
    log('server error:', e.message);
  });
  log('initial peers from PEERS env:', PEERS.length ? PEERS.join(', ') : '(none)');
  connectToPeers(PEERS);
}
