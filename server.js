const http = require('http');
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');

const PROTOCOL_VERSION = '1.0';
const DIFFICULTY = 2;
const MIN_DIFFICULTY = 1;
const RETARGET_INTERVAL = 10;
const TARGET_BLOCK_TIME = 3000;
const COIN = 100000000;
const MINING_REWARD = 30 * COIN;
const INITIAL_BALANCE = 0;
const MIN_FEE = 10000;
const TX_EXPIRY = 600000;
const MAX_TX_PER_BLOCK = 100;
const MEMORY_SIZE = 1 << 16;
const MEMORY_ITERATIONS = 16;

const CHAIN_FILE = 'chain.jsonl';
const TXPOOL_FILE = 'txpool.jsonl';
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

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
function now() { return Date.now(); }
function uuid() { return crypto.randomBytes(16).toString('hex'); }

function powHash(header, nonce) {
  const seed = Buffer.from(sha256(header + nonce), 'hex');
  const mem = Buffer.alloc(MEMORY_SIZE);
  for (let i = 0; i < MEMORY_SIZE; i += 32) {
    const h = crypto.createHash('sha256').update(seed).update(Buffer.from([i & 0xff, (i >> 8) & 0xff, (i >> 16) & 0xff, (i >> 24) & 0xff])).digest();
    h.copy(mem, i);
  }
  let cur = seed;
  for (let k = 0; k < MEMORY_ITERATIONS; k++) {
    const idx = cur.readUInt32BE(0) % (MEMORY_SIZE - 32);
    const chunk = mem.slice(idx, idx + 32);
    cur = crypto.createHash('sha256').update(cur).update(chunk).digest();
  }
  return cur.toString('hex');
}

function blockHeader(t, lh, d, diff) {
  return `${t}${lh}${JSON.stringify(d)}${diff}`;
}

const GENESIS = (() => {
  const timestamp = 0;
  const lastHash = '-----';
  const data = [];
  const nonce = 0;
  const difficulty = DIFFICULTY;
  return {
    timestamp, lastHash, data, nonce, difficulty,
    hash: powHash(blockHeader(timestamp, lastHash, data, difficulty), nonce)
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
  return powHash(blockHeader(b.timestamp, b.lastHash, b.data, b.difficulty), b.nonce);
}

function retargetDifficulty(chain) {
  const height = chain.length;
  if (height === 0) return DIFFICULTY;
  if (height % RETARGET_INTERVAL !== 0) return chain[chain.length - 1].difficulty;
  const start = height - RETARGET_INTERVAL;
  const actual = chain[height - 1].timestamp - chain[start].timestamp;
  const target = TARGET_BLOCK_TIME * RETARGET_INTERVAL;
  const lastDiff = chain[chain.length - 1].difficulty;
  if (actual <= 0) return Math.max(MIN_DIFFICULTY, lastDiff + 1);
  const ratio = actual / target;
  let newDiff;
  if (ratio < 0.5) newDiff = lastDiff + 1;
  else if (ratio > 2) newDiff = lastDiff - 1;
  else newDiff = lastDiff;
  return Math.max(MIN_DIFFICULTY, newDiff);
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
    const expectedDiff = retargetDifficulty(chain.slice(0, i));
    if (b.difficulty !== expectedDiff) return false;
  }
  return true;
}

function addressFromPub(pubHex) {
  return 'RC' + sha256(pubHex + 'ringcoin').substr(0, 38);
}

function verifyTx(tx) {
  if (!tx || !tx.input || !tx.outputs) return false;
  if (tx.input.address === 'blockchain-wallet') return true;
  const total = tx.outputs.reduce((s, o) => s + Number(o.amount), 0);
  const fee = Number(tx.fee || 0);
  if (total + fee !== Number(tx.input.amount)) return false;
  if (fee < MIN_FEE) return false;
  if (!Number.isInteger(total) || !Number.isInteger(fee) || !Number.isInteger(Number(tx.input.amount))) return false;
  const pubHex = tx.input.pubkey;
  if (!pubHex || pubHex.length !== 64) return false;
  if (addressFromPub(pubHex) !== tx.input.address) return false;
  const payload = sha256(JSON.stringify({ outputs: tx.outputs, fee }));
  const pubDer = Buffer.concat([SPKI_PREFIX, Buffer.from(pubHex, 'hex')]);
  try {
    const key = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    const sig = Buffer.from(tx.input.signature, 'hex');
    return crypto.verify(null, Buffer.from(payload), key, sig);
  } catch (e) {
    return false;
  }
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

function cleanupPool() {
  const t = now();
  const before = txPool.length;
  txPool = txPool.filter(tx => {
    if (!tx || !tx.input) return false;
    if (t - tx.input.timestamp > TX_EXPIRY) return false;
    return verifyTx(tx);
  });
  if (txPool.length !== before) saveTxPool(txPool);
}

function validTransactions() {
  return txPool.filter(tx => {
    const total = tx.outputs.reduce((s, o) => s + Number(o.amount), 0);
    if (total + Number(tx.fee || 0) !== Number(tx.input.amount)) return false;
    if (Number(tx.fee || 0) < MIN_FEE) return false;
    return verifyTx(tx);
  });
}

function updateOrAddTx(tx) {
  const idx = txPool.findIndex(t => t.id === tx.id);
  if (idx === -1) txPool.push(tx);
  else txPool[idx] = tx;
  saveTxPool(txPool);
}

function addTxWithPolicy(tx) {
  if (!verifyTx(tx)) return { ok: false, reason: 'invalid' };
  const existing = txPool.find(t => t.input && t.input.address === tx.input.address && t.id !== tx.id);
  if (existing) {
    const oldFee = Number(existing.fee || 0);
    const newFee = Number(tx.fee || 0);
    if (newFee <= oldFee) return { ok: false, reason: 'fee too low for replacement' };
    const idx = txPool.indexOf(existing);
    txPool[idx] = tx;
    saveTxPool(txPool);
    return { ok: true, replaced: existing.id };
  }
  txPool.push(tx);
  saveTxPool(txPool);
  return { ok: true };
}

function replaceChain(newChain) {
  if (newChain.length <= chain.length) return { ok: false, reason: 'not longer' };
  if (!isValidChain(newChain)) return { ok: false, reason: 'invalid or wrong network' };
  chain = newChain;
  saveChain(chain);
  return { ok: true };
}

const jobs = new Map();

function createJob(miner) {
  const last = chain[chain.length - 1];
  const sorted = validTransactions().sort((a, b) => Number(b.fee || 0) - Number(a.fee || 0));
  const picked = sorted.slice(0, MAX_TX_PER_BLOCK);
  const fees = picked.reduce((s, tx) => s + Number(tx.fee || 0), 0);
  const data = picked.slice();
  data.push({
    id: uuid(),
    input: { timestamp: now(), amount: 0, address: 'blockchain-wallet', signature: '' },
    outputs: [{ amount: MINING_REWARD + fees, address: miner }]
  });
  const nextDiff = retargetDifficulty(chain);
  const job = {
    jobId: uuid(),
    prevHash: last.hash,
    difficulty: nextDiff,
    timestamp: now(),
    data,
    miner,
    memorySize: MEMORY_SIZE,
    memoryIterations: MEMORY_ITERATIONS
  };
  jobs.set(job.jobId, job);
  if (jobs.size > 256) {
    const first = jobs.keys().next().value;
    jobs.delete(first);
  }
  return job;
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
      const r = addTxWithPolicy(msg.transaction);
      if (r.ok) broadcast({ type: 'TRANSACTION', transaction: msg.transaction }, socket);
    }
  } else if (msg.type === 'BLOCK') {
    const last = chain[chain.length - 1];
    if (msg.block.lastHash === last.hash && isValidChain([...chain, msg.block])) {
      chain.push(msg.block);
      saveChain(chain);
      txPool = txPool.filter(tx => !msg.block.data.some(t => t.id === tx.id));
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

setInterval(cleanupPool, 60000);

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
          coin: COIN,
          difficulty: DIFFICULTY,
          minDifficulty: MIN_DIFFICULTY,
          retargetInterval: RETARGET_INTERVAL,
          targetBlockTime: TARGET_BLOCK_TIME,
          miningReward: MINING_REWARD,
          initialBalance: INITIAL_BALANCE,
          minFee: MIN_FEE,
          txExpiry: TX_EXPIRY,
          maxTxPerBlock: MAX_TX_PER_BLOCK,
          memorySize: MEMORY_SIZE,
          memoryIterations: MEMORY_ITERATIONS,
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
      if (req.method === 'GET' && url === '/get-work') {
        const u = new URL(req.url, 'http://x');
        const miner = u.searchParams.get('miner');
        if (!miner) return json(res, 400, { error: 'miner required' });
        const job = createJob(miner);
        return json(res, 200, job);
      }
      if (req.method === 'POST' && url === '/submit-block') {
        const b = JSON.parse(body);
        if (!b || !b.jobId) return json(res, 400, { ok: false, reason: 'bad request' });
        const job = jobs.get(b.jobId);
        if (!job) return json(res, 200, { ok: false, reason: 'stale' });
        const last = chain[chain.length - 1];
        if (b.lastHash !== last.hash) return json(res, 200, { ok: false, reason: 'stale' });
        if (JSON.stringify(b.data) !== JSON.stringify(job.data)) return json(res, 200, { ok: false, reason: 'data mismatch' });
        if (b.difficulty !== job.difficulty) return json(res, 200, { ok: false, reason: 'difficulty mismatch' });
        const h = powHash(blockHeader(b.timestamp, b.lastHash, b.data, b.difficulty), b.nonce);
        if (h !== b.hash) return json(res, 200, { ok: false, reason: 'bad hash' });
        if (h.substring(0, b.difficulty) !== '0'.repeat(b.difficulty)) return json(res, 200, { ok: false, reason: 'bad pow' });
        const block = {
          timestamp: b.timestamp,
          lastHash: b.lastHash,
          hash: h,
          data: b.data,
          nonce: b.nonce,
          difficulty: b.difficulty
        };
        if (!isValidChain([...chain, block])) return json(res, 200, { ok: false, reason: 'invalid block' });
        chain.push(block);
        saveChain(chain);
        const ids = new Set(b.data.map(t => t.id));
        txPool = txPool.filter(tx => !ids.has(tx.id));
        saveTxPool(txPool);
        jobs.clear();
        broadcast({ type: 'BLOCK', block });
        return json(res, 200, { ok: true, block });
      }
      if (req.method === 'POST' && url === '/transact') {
        const tx = JSON.parse(body);
        const r = addTxWithPolicy(tx);
        if (!r.ok) return json(res, 400, { error: r.reason });
        broadcast({ type: 'TRANSACTION', transaction: tx });
        return json(res, 200, { ok: true, id: tx.id, replaced: r.replaced || null });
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