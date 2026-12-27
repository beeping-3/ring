const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');

const PROTOCOL_VERSION = '1.0';
const DIFFICULTY = 3;
const MINE_RATE = 3000;
const MINING_REWARD = 50;
const INITIAL_BALANCE = 500;

const CHAIN_FILE = 'chain.jsonl';
const TXPOOL_FILE = 'txpool.jsonl';

const args = process.argv.slice(2);
function getArg(name, def) {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}
function getAllArgs(name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) out.push(args[i + 1]);
  }
  return out;
}

const HTTP_PORT = Number(getArg('--port', 3001));
const P2P_PORT = Number(getArg('--p2p', 5001));
const PEERS = getAllArgs('--peer');

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}
function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest('hex');
}
function now() { return Date.now(); }
function uuid() { return crypto.randomBytes(16).toString('hex'); }

function blockHash(t, lh, d, n, diff) {
  return sha256(`${t}${lh}${JSON.stringify(d)}${n}${diff}`);
}

const GENESIS = (() => {
  const timestamp = 0;
  const lastHash = '-----';
  const data = [];
  const nonce = 0;
  const difficulty = DIFFICULTY;
  return {
    timestamp, lastHash, data, nonce, difficulty,
    hash: blockHash(timestamp, lastHash, data, nonce, difficulty)
  };
})();

function genesisBlock() {
  return {
    timestamp: GENESIS.timestamp,
    lastHash: GENESIS.lastHash,
    hash: GENESIS.hash,
    data: GENESIS.data,
    nonce: GENESIS.nonce,
    difficulty: GENESIS.difficulty
  };
}

function getHash(b) {
  return blockHash(b.timestamp, b.lastHash, b.data, b.nonce, b.difficulty);
}

function mineBlock(last, data) {
  const lastHash = last.hash;
  let nonce = 0, hash, timestamp, difficulty = last.difficulty;
  do {
    nonce++;
    timestamp = now();
    difficulty = last.timestamp + MINE_RATE > timestamp ? difficulty + 1 : Math.max(1, difficulty - 1);
    hash = blockHash(timestamp, lastHash, data, nonce, difficulty);
  } while (hash.substring(0, difficulty) !== '0'.repeat(difficulty));
  return { timestamp, lastHash, hash, data, nonce, difficulty };
}

function isValidChain(chain) {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  const f = chain[0];
  if (f.timestamp !== GENESIS.timestamp ||
      f.lastHash !== GENESIS.lastHash ||
      f.hash !== GENESIS.hash ||
      f.nonce !== GENESIS.nonce ||
      f.difficulty !== GENESIS.difficulty) return false;
  for (let i = 1; i < chain.length; i++) {
    const b = chain[i], p = chain[i - 1];
    if (b.lastHash !== p.hash || b.hash !== getHash(b)) return false;
    if (b.hash.substring(0, b.difficulty) !== '0'.repeat(b.difficulty)) return false;
  }
  return true;
}

function verifyTx(tx) {
  if (!tx || !tx.input || !tx.outputs) return false;
  if (tx.input.address === 'blockchain-wallet') return true;
  const payload = sha256(JSON.stringify(tx.outputs));
  return hmac(tx.input.address, payload) === tx.input.signature;
}

function calculateBalance(chain, address) {
  let balance = INITIAL_BALANCE;
  let recent = null;
  const txs = [];
  for (const block of chain) {
    for (const tx of block.data) {
      if (!tx || !tx.input) continue;
      txs.push(tx);
      if (tx.input.address === address) {
        if (!recent || recent.input.timestamp < tx.input.timestamp) recent = tx;
      }
    }
  }
  let start = 0;
  if (recent) {
    const out = recent.outputs.find(o => o.address === address);
    balance = out ? Number(out.amount) : 0;
    start = recent.input.timestamp;
  }
  for (const tx of txs) {
    if (tx.input.timestamp > start) {
      for (const o of tx.outputs) {
        if (o.address === address) balance += Number(o.amount);
      }
    }
  }
  return balance;
}

function loadChain() {
  if (fs.existsSync(CHAIN_FILE)) {
    try {
      const lines = fs.readFileSync(CHAIN_FILE, 'utf8').split('\n').filter(Boolean);
      const c = lines.map(l => JSON.parse(l));
      if (isValidChain(c)) return c;
    } catch (e) {}
  }
  const g = [genesisBlock()];
  fs.writeFileSync(CHAIN_FILE, JSON.stringify(g[0]) + '\n');
  return g;
}
function saveChain(c) {
  const lines = c.map(b => JSON.stringify(b)).join('\n') + '\n';
  fs.writeFileSync(CHAIN_FILE, lines);
}

function loadTxPool() {
  if (fs.existsSync(TXPOOL_FILE)) {
    try {
      const lines = fs.readFileSync(TXPOOL_FILE, 'utf8').split('\n').filter(Boolean);
      return lines.map(l => JSON.parse(l));
    } catch (e) { return []; }
  }
  return [];
}
function saveTxPool(p) {
  const lines = p.map(tx => JSON.stringify(tx)).join('\n');
  fs.writeFileSync(TXPOOL_FILE, lines + (lines ? '\n' : ''));
}

let chain = loadChain();
let txPool = loadTxPool();

function validTransactions() {
  return txPool.filter(tx => {
    const total = tx.outputs.reduce((s, o) => s + Number(o.amount), 0);
    if (total !== Number(tx.input.amount)) return false;
    return verifyTx(tx);
  });
}

function updateOrAddTx(tx) {
  const idx = txPool.findIndex(t => t.id === tx.id);
  if (idx === -1) txPool.push(tx);
  else txPool[idx] = tx;
  saveTxPool(txPool);
}

function replaceChain(newChain) {
  if (newChain.length <= chain.length) return { ok: false, reason: 'not longer' };
  if (!isValidChain(newChain)) return { ok: false, reason: 'invalid or wrong network' };
  chain = newChain;
  saveChain(chain);
  return { ok: true };
}

const peers = new Set();

function send(socket, msg) {
  try { socket.write(JSON.stringify(msg) + '\n'); } catch (e) {}
}
function broadcast(msg, except) {
  for (const s of peers) {
    if (s === except) continue;
    send(s, msg);
  }
}
function syncChain(socket) { send(socket, { type: 'CHAIN', chain }); }
function syncTxPool(socket) { send(socket, { type: 'TXPOOL', transactions: txPool }); }

function handleMessage(socket, msg) {
  if (msg.type === 'VERSION') {
    if (msg.version !== PROTOCOL_VERSION) {
      socket.destroy();
    }
  } else if (msg.type === 'CHAIN') {
    const r = replaceChain(msg.chain);
    if (r.ok) broadcast({ type: 'CHAIN', chain }, socket);
  } else if (msg.type === 'TXPOOL') {
    for (const tx of msg.transactions || []) {
      if (verifyTx(tx)) updateOrAddTx(tx);
    }
  } else if (msg.type === 'TRANSACTION') {
    if (verifyTx(msg.transaction)) {
      updateOrAddTx(msg.transaction);
      broadcast({ type: 'TRANSACTION', transaction: msg.transaction }, socket);
    }
  } else if (msg.type === 'BLOCK') {
    const last = chain[chain.length - 1];
    if (msg.block.lastHash === last.hash && isValidChain([...chain, msg.block])) {
      chain.push(msg.block);
      saveChain(chain);
      txPool = [];
      saveTxPool(txPool);
      broadcast({ type: 'BLOCK', block: msg.block }, socket);
    } else {
      syncChain(socket);
    }
  }
}

function setupPeer(socket) {
  peers.add(socket);
  socket.setEncoding('utf8');
  let buf = '';
  socket.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try { handleMessage(socket, JSON.parse(line)); } catch (e) {}
    }
  });
  socket.on('close', () => peers.delete(socket));
  socket.on('error', () => peers.delete(socket));
  send(socket, { type: 'VERSION', version: PROTOCOL_VERSION });
  syncChain(socket);
  syncTxPool(socket);
}

const p2pServer = net.createServer(setupPeer);
p2pServer.listen(P2P_PORT, () => console.log(`P2P on ${P2P_PORT}`));

PEERS.forEach(peer => {
  const [host, port] = peer.split(':');
  const socket = net.createConnection({ host, port: Number(port) }, () => setupPeer(socket));
  socket.on('error', () => {});
});

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    try {
      if (req.method === 'GET' && url === '/health') return json(res, 200, { status: 'ok' });
      if (req.method === 'GET' && url === '/version') return json(res, 200, { version: PROTOCOL_VERSION });
      if (req.method === 'GET' && url === '/config') {
        return json(res, 200, {
          version: PROTOCOL_VERSION,
          difficulty: DIFFICULTY,
          mineRate: MINE_RATE,
          miningReward: MINING_REWARD,
          initialBalance: INITIAL_BALANCE,
          genesis: GENESIS.hash
        });
      }
      if (req.method === 'GET' && url === '/blocks') return json(res, 200, chain);
      if (req.method === 'GET' && url === '/transactions') return json(res, 200, txPool);
      if (req.method === 'GET' && url === '/peers') return json(res, 200, { count: peers.size });
      if (req.method === 'GET' && url === '/balance') {
        const u = new URL(req.url, 'http://x');
        const addr = u.searchParams.get('address');
        if (!addr) return json(res, 400, { error: 'address required' });
        return json(res, 200, { address: addr, balance: calculateBalance(chain, addr) });
      }
      if (req.method === 'POST' && url === '/transact') {
        const tx = JSON.parse(body);
        if (!verifyTx(tx)) return json(res, 400, { error: 'invalid transaction' });
        updateOrAddTx(tx);
        broadcast({ type: 'TRANSACTION', transaction: tx });
        return json(res, 200, { ok: true, id: tx.id });
      }
      if (req.method === 'GET' && url === '/mine-transactions') {
        const u = new URL(req.url, 'http://x');
        const miner = u.searchParams.get('miner') || 'unknown';
        const valid = validTransactions();
        valid.push({
          id: uuid(),
          input: { timestamp: now(), amount: 0, address: 'blockchain-wallet', signature: '' },
          outputs: [{ amount: MINING_REWARD, address: miner }]
        });
        const block = mineBlock(chain[chain.length - 1], valid);
        chain.push(block);
        saveChain(chain);
        txPool = [];
        saveTxPool(txPool);
        broadcast({ type: 'BLOCK', block });
        return json(res, 200, block);
      }
      if (req.method === 'POST' && url === '/sync') {
        const newChain = JSON.parse(body);
        return json(res, 200, replaceChain(newChain));
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      json(res, 500, { error: e.message });
    }
  });
});

server.listen(HTTP_PORT, () => console.log(`HTTP on ${HTTP_PORT}, version ${PROTOCOL_VERSION}`));
