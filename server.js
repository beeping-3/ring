const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const readline = require('readline');
const WebSocket = require('ws');

const args = process.argv.slice(2);
let p2pPort = 3001;
let apiPort = 3000;
let peers = [];

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) { p2pPort = parseInt(args[i + 1]); i++; }
  if (args[i] === '--api-port' && args[i + 1]) { apiPort = parseInt(args[i + 1]); i++; }
  if (args[i] === '--peer' && args[i + 1]) { peers.push(args[i + 1]); i++; }
}

const CHAIN_FILE = 'chain.jsonl';
const MINT_INTERVAL_MS = 30000;
const MAX_DATA_BYTES = 126 * 1024;
const BASE_MINT_REWARD = 50;
const TRANSFER_FEE = 1;
const MAX_MINTS_PER_ADDRESS = 1000000;

let chain = [];
let wsClients = new Set();
let wsPeers = new Set();
let lastMintTime = 0;

function loadChain() {
  if (fs.existsSync(CHAIN_FILE)) {
    const lines = fs.readFileSync(CHAIN_FILE, 'utf8').split('\n').filter(l => l.trim());
    chain = lines.map(l => JSON.parse(l));
    for (const r of chain) {
      if (r.type === 'MINT' && r.timestamp > lastMintTime) lastMintTime = r.timestamp;
    }
    console.log(`[BOOT] Loaded ${chain.length} blocks from ${CHAIN_FILE}`);
  } else {
    fs.writeFileSync(CHAIN_FILE, '');
    console.log(`[BOOT] Created new ${CHAIN_FILE}`);
  }
}

function appendToChain(record) {
  chain.push(record);
  fs.appendFileSync(CHAIN_FILE, JSON.stringify(record) + '\n');
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function buildPayload(record) {
  return '{"index":' + record.index +
    ',"timestamp":' + record.timestamp +
    ',"type":"' + record.type +
    '","coinId":"' + record.coinId +
    '","title":"' + record.title +
    '","encryptedData":"' + record.encryptedData +
    '","encryptedCoinKey":"' + record.encryptedCoinKey +
    '","sizeBytes":' + record.sizeBytes +
    ',"from":"' + record.from +
    '","to":"' + record.to +
    '","prevHash":"' + record.prevHash + '"}';
}

function hashRecord(record) {
  return sha256Hex(buildPayload(record));
}

function verifySignature(record) {
  if (!record.from || !record.signature) return false;
  const payload = buildPayload(record);
  const expectedSig = sha256Hex('sigpub:' + record.from + ':' + payload);
  return expectedSig === record.signature;
}

function validateRecord(record) {
  if (typeof record.index !== 'number') return { ok: false, error: 'invalid index' };
  if (typeof record.timestamp !== 'number') return { ok: false, error: 'invalid timestamp' };
  if (record.type !== 'MINT' && record.type !== 'TRANSFER') return { ok: false, error: 'invalid type' };
  if (typeof record.coinId !== 'string' || !record.coinId) return { ok: false, error: 'invalid coinId' };
  if (typeof record.title !== 'string') return { ok: false, error: 'invalid title' };
  if (typeof record.encryptedData !== 'string') return { ok: false, error: 'invalid encryptedData' };
  if (typeof record.encryptedCoinKey !== 'string') return { ok: false, error: 'invalid encryptedCoinKey' };
  if (typeof record.sizeBytes !== 'number') return { ok: false, error: 'invalid sizeBytes' };
  if (typeof record.from !== 'string') return { ok: false, error: 'invalid from' };
  if (typeof record.to !== 'string') return { ok: false, error: 'invalid to' };
  if (typeof record.prevHash !== 'string') return { ok: false, error: 'invalid prevHash' };
  if (typeof record.signature !== 'string') return { ok: false, error: 'invalid signature' };
  if (record.sizeBytes > MAX_DATA_BYTES) return { ok: false, error: 'data too large (max 126 KB)' };
  if (record.index !== chain.length) return { ok: false, error: 'wrong index' };
  const expectedPrev = chain.length > 0 ? chain[chain.length - 1].hash : '0'.repeat(64);
  if (record.prevHash !== expectedPrev) return { ok: false, error: 'wrong prevHash' };
  if (!verifySignature(record)) return { ok: false, error: 'invalid signature' };
  if (record.type === 'MINT') {
    const existing = chain.find(r => r.coinId === record.coinId);
    if (existing) return { ok: false, error: 'coin already exists' };
    if (record.from !== record.to) return { ok: false, error: 'MINT from must equal to' };
    const now = Date.now();
    if (now - lastMintTime < MINT_INTERVAL_MS)
      return { ok: false, error: 'mint cooldown, next mint in ' + Math.ceil((MINT_INTERVAL_MS - (now - lastMintTime)) / 1000) + 's' };
    const mintedBy = chain.filter(r => r.type === 'MINT' && r.from === record.from).length;
    if (mintedBy >= MAX_MINTS_PER_ADDRESS) return { ok: false, error: 'mint limit for address' };
  }
  if (record.type === 'TRANSFER') {
    const coinRecords = chain.filter(r => r.coinId === record.coinId);
    if (coinRecords.length === 0) return { ok: false, error: 'coin does not exist' };
    const last = coinRecords[coinRecords.length - 1];
    if (last.to !== record.from) return { ok: false, error: 'sender is not current owner' };
  }
  return { ok: true };
}

function computeCoinMetrics(coinId) {
  const records = chain.filter(r => r.coinId === coinId);
  if (records.length === 0) return null;
  const mintRecord = records[0];
  const lastRecord = records[records.length - 1];
  const now = Date.now();
  const creationTimestamp = mintRecord.timestamp;
  const ageSeconds = Math.floor((now - creationTimestamp) / 1000);
  let layers = 0;
  let weightBytes = 0;
  const uniqueOwners = new Set();
  uniqueOwners.add(mintRecord.to);
  let trust = 1.0;
  const seenOwnerPairs = new Set();
  for (const r of records) {
    layers += 1;
    weightBytes += r.sizeBytes;
    if (r.type === 'TRANSFER') {
      const pairKey = r.coinId + ':' + r.from + ':' + r.to;
      const newOwner = !uniqueOwners.has(r.to);
      if (newOwner && !seenOwnerPairs.has(pairKey)) {
        trust += 0.05;
        seenOwnerPairs.add(pairKey);
      }
      uniqueOwners.add(r.to);
    }
  }
  const inactiveDays = ageSeconds / 86400;
  if (inactiveDays > 30) {
    trust -= Math.min(0.2, (inactiveDays - 30) * 0.001);
  }
  trust = Math.max(0, Math.min(1.0 + records.length * 0.05, trust));
  const price = Math.round((BASE_MINT_REWARD * trust + weightBytes / 1024) * 100) / 100;
  return {
    coinId,
    title: lastRecord.title,
    trust: Math.round(trust * 100) / 100,
    weightBytes,
    layers,
    ageSeconds,
    ownersCount: uniqueOwners.size,
    currentOwner: lastRecord.to,
    creationTimestamp,
    mintIndex: mintRecord.index,
    lastIndex: lastRecord.index,
    price
  };
}

function getAllCoins() {
  const coinIds = [...new Set(chain.map(r => r.coinId))];
  return coinIds.map(id => computeCoinMetrics(id)).filter(Boolean);
}

function getCoinHistory(coinId) {
  return chain.filter(r => r.coinId === coinId);
}

function getBalances() {
  const bal = {};
  for (const r of chain) {
    if (r.type === 'MINT') {
      bal[r.to] = (bal[r.to] || 0) + BASE_MINT_REWARD;
    } else if (r.type === 'TRANSFER') {
      bal[r.from] = (bal[r.from] || 0) - TRANSFER_FEE;
      bal[r.to] = (bal[r.to] || 0) + TRANSFER_FEE;
    }
  }
  return bal;
}

function broadcastToPeers(record) {
  const msg = JSON.stringify({ type: 'BLOCK', record });
  for (const ws of wsClients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }
  for (const ws of wsPeers) {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }
}

function connectToPeer(url) {
  const ws = new WebSocket(url);
  ws.on('open', () => {
    console.log(`[P2P] Connected to peer ${url}`);
    wsPeers.add(ws);
    ws.send(JSON.stringify({ type: 'REQUEST_CHAIN' }));
  });
  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'REQUEST_CHAIN') {
        ws.send(JSON.stringify({ type: 'CHAIN', records: chain }));
      } else if (msg.type === 'CHAIN') {
        for (const rec of msg.records) {
          if (rec.index >= chain.length) {
            const v = validateRecord(rec);
            if (v.ok) {
              rec.hash = hashRecord(rec);
              appendToChain(rec);
              if (rec.type === 'MINT') lastMintTime = rec.timestamp;
              broadcastToPeers(rec);
            }
          }
        }
        console.log(`[P2P] Synced chain from peer, now ${chain.length} blocks`);
      } else if (msg.type === 'BLOCK') {
        const rec = msg.record;
        if (rec.index >= chain.length) {
          const v = validateRecord(rec);
          if (v.ok) {
            rec.hash = hashRecord(rec);
            appendToChain(rec);
            if (rec.type === 'MINT') lastMintTime = rec.timestamp;
            broadcastToPeers(rec);
            console.log(`[P2P] Accepted block ${rec.index} from peer`);
          }
        }
      }
    } catch (e) {
      console.log(`[P2P] Message error: ${e.message}`);
    }
  });
  ws.on('close', () => {
    wsPeers.delete(ws);
    console.log(`[P2P] Disconnected from peer ${url}`);
  });
  ws.on('error', (e) => {
    console.log(`[P2P] Peer error ${url}: ${e.message}`);
  });
}

loadChain();

const wss = new WebSocket.Server({ port: p2pPort, host: '0.0.0.0' });
console.log(`[BOOT] P2P WebSocket server on port ${p2pPort}`);

wss.on('connection', (ws) => {
  wsClients.add(ws);
  console.log(`[P2P] Client connected`);
  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'REQUEST_CHAIN') {
        ws.send(JSON.stringify({ type: 'CHAIN', records: chain }));
      } else if (msg.type === 'BLOCK') {
        const rec = msg.record;
        const v = validateRecord(rec);
        if (v.ok) {
          rec.hash = hashRecord(rec);
          appendToChain(rec);
          if (rec.type === 'MINT') lastMintTime = rec.timestamp;
          broadcastToPeers(rec);
          console.log(`[BLOCK] Accepted block ${rec.index} (${rec.type} ${rec.coinId})`);
        } else {
          console.log(`[BLOCK] Rejected: ${v.error}`);
        }
      }
    } catch (e) {
      console.log(`[P2P] Parse error: ${e.message}`);
    }
  });
  ws.on('close', () => {
    wsClients.delete(ws);
  });
});

for (const peer of peers) {
  connectToPeer(peer);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Connection': 'close'
  });
  res.end(body);
}

const apiServer = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Content-Length': 0
    });
    res.end();
    return;
  }
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/api/network') {
    const lastHash = chain.length > 0 ? chain[chain.length - 1].hash : '0'.repeat(64);
    const now = Date.now();
    const nextMintIn = Math.max(0, Math.ceil((MINT_INTERVAL_MS - (now - lastMintTime)) / 1000));
    sendJson(res, 200, {
      coins: getAllCoins(),
      blockCount: chain.length,
      lastHash,
      balances: getBalances(),
      nextMintIn,
      mintInterval: MINT_INTERVAL_MS / 1000,
      transferFee: TRANSFER_FEE,
      mintReward: BASE_MINT_REWARD
    });
    return;
  }
  if (req.method === 'GET' && url.startsWith('/api/coin/')) {
    const coinId = decodeURIComponent(url.slice('/api/coin/'.length));
    const history = getCoinHistory(coinId);
    if (history.length === 0) {
      sendJson(res, 404, { error: 'coin not found' });
      return;
    }
    const metrics = computeCoinMetrics(coinId);
    sendJson(res, 200, { coinId, metrics, history });
    return;
  }
  if (req.method === 'POST' && url === '/api/tx') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const record = JSON.parse(body);
        const v = validateRecord(record);
        if (!v.ok) {
          console.log(`[TX] Rejected: ${v.error}`);
          sendJson(res, 400, { ok: false, error: v.error });
          return;
        }
        record.hash = hashRecord(record);
        appendToChain(record);
        if (record.type === 'MINT') lastMintTime = record.timestamp;
        broadcastToPeers(record);
        console.log(`[BLOCK] Accepted block ${record.index} (${record.type} ${record.coinId})`);
        sendJson(res, 200, { ok: true, index: record.index, hash: record.hash });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
    });
    return;
  }
  sendJson(res, 404, { error: 'not found' });
});

apiServer.listen(apiPort, '0.0.0.0', () => {
  console.log(`[BOOT] REST API on http://0.0.0.0:${apiPort}`);
  console.log(`[BOOT] RINGC server ready. Blocks: ${chain.length}`);
});

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on('line', (line) => {
  const cmd = line.trim();
  if (cmd === 'status') {
    console.log(`[STATUS] Blocks: ${chain.length}, Coins: ${getAllCoins().length}, Peers: ${wsPeers.size}, Clients: ${wsClients.size}`);
  } else if (cmd === 'peers') {
    console.log(`[PEERS] ${[...wsPeers].length} connected`);
  } else if (cmd === 'exit') {
    process.exit(0);
  }
});
