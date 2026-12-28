const net = require('net');
const http = require('http');
const crypto = require('crypto');

const args = process.argv.slice(2);
function getArg(name, def) {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
}

const NODE_HOST = getArg('--host', 'http://127.0.0.1:3001');
const POOL_PORT = Number(getArg('--port', 3333));
const POOL_ADDRESS = getArg('--address', '');
const SHARE_DIFFICULTY = Number(getArg('--share-diff', 4));
const STATS_PORT = Number(getArg('--stats-port', 8080));
const MEMORY_SIZE = 1 << 16;
const MEMORY_ITERATIONS = 16;

if (!POOL_ADDRESS) {
  console.log('usage: pool.js --host http://node:3001 --port 3333 --address RC... [--share-diff 4] [--stats-port 8080]');
  process.exit(1);
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}
function now() { return Date.now(); }
function uuid() { return crypto.randomBytes(8).toString('hex'); }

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

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}
function httpPost(url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

let currentJob = null;
const miners = new Map();

async function refreshJob() {
  try {
    const r = await httpGet(NODE_HOST + '/get-work?miner=' + encodeURIComponent(POOL_ADDRESS));
    const job = JSON.parse(r);
    if (job && job.jobId) {
      currentJob = job;
      broadcastJob();
    }
  } catch (e) {}
}

function broadcastJob() {
  if (!currentJob) return;
  const msg = JSON.stringify({
    id: null,
    method: 'mining.notify',
    params: [currentJob.jobId, currentJob.prevHash, currentJob.data, currentJob.difficulty, currentJob.timestamp]
  }) + '\n';
  for (const m of miners.values()) {
    try { m.socket.write(msg); } catch (e) {}
  }
}

const server = net.createServer(socket => {
  socket.setEncoding('utf8');
  let buf = '';
  const miner = { socket, user: null, shares: 0, accepted: 0, rejected: 0, lastShare: 0 };
  const id = uuid();
  miners.set(id, miner);

  socket.on('data', async chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      try { await handle(socket, miner, JSON.parse(line)); } catch (e) {}
    }
  });
  socket.on('close', () => miners.delete(id));
  socket.on('error', () => miners.delete(id));
});

async function handle(socket, miner, msg) {
  if (msg.method === 'mining.subscribe') {
    socket.write(JSON.stringify({ id: msg.id, result: true, error: null }) + '\n');
  } else if (msg.method === 'mining.authorize') {
    miner.user = msg.params && msg.params[0] ? msg.params[0] : 'unknown';
    socket.write(JSON.stringify({ id: msg.id, result: true, error: null }) + '\n');
    if (currentJob) {
      socket.write(JSON.stringify({
        id: null,
        method: 'mining.notify',
        params: [currentJob.jobId, currentJob.prevHash, currentJob.data, currentJob.difficulty, currentJob.timestamp]
      }) + '\n');
    }
  } else if (msg.method === 'mining.submit') {
    const [user, jobId, nonce] = msg.params || [];
    if (!currentJob || jobId !== currentJob.jobId) {
      socket.write(JSON.stringify({ id: msg.id, result: false, error: 'stale' }) + '\n');
      miner.rejected++;
      return;
    }
    const nonceNum = Number(nonce);
    const shareHeader = blockHeader(currentJob.timestamp, currentJob.prevHash, currentJob.data, SHARE_DIFFICULTY);
    const h = powHash(shareHeader, nonceNum);
    if (h.substring(0, SHARE_DIFFICULTY) !== '0'.repeat(SHARE_DIFFICULTY)) {
      socket.write(JSON.stringify({ id: msg.id, result: false, error: 'low difficulty share' }) + '\n');
      miner.rejected++;
      return;
    }
    miner.shares++;
    miner.accepted++;
    miner.lastShare = now();
    const netHeader = blockHeader(currentJob.timestamp, currentJob.prevHash, currentJob.data, currentJob.difficulty);
    const netHash = powHash(netHeader, nonceNum);
    if (netHash.substring(0, currentJob.difficulty) === '0'.repeat(currentJob.difficulty)) {
      const body = JSON.stringify({
        jobId: currentJob.jobId,
        timestamp: currentJob.timestamp,
        lastHash: currentJob.prevHash,
        hash: netHash,
        data: currentJob.data,
        nonce: nonceNum,
        difficulty: currentJob.difficulty
      });
      const r = await httpPost(NODE_HOST + '/submit-block', body);
      if (r.indexOf('"ok":true') !== -1) {
        socket.write(JSON.stringify({ id: msg.id, result: true, error: null }) + '\n');
        refreshJob();
      } else {
        socket.write(JSON.stringify({ id: msg.id, result: false, error: 'rejected by node' }) + '\n');
      }
    } else {
      socket.write(JSON.stringify({ id: msg.id, result: true, error: null }) + '\n');
    }
  }
}

server.listen(POOL_PORT, () => console.log(`stratum pool on ${POOL_PORT}, share difficulty ${SHARE_DIFFICULTY}, node ${NODE_HOST}`));

refreshJob();
setInterval(refreshJob, 5000);

const statsServer = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  res.setHeader('Content-Type', 'application/json');
  if (url === '/stats') {
    const list = [];
    for (const [id, m] of miners) {
      list.push({
        id,
        user: m.user,
        shares: m.shares,
        accepted: m.accepted,
        rejected: m.rejected,
        lastShare: m.lastShare
      });
    }
    res.end(JSON.stringify({ pool: POOL_ADDRESS, shareDifficulty: SHARE_DIFFICULTY, miners: list }));
  } else if (url === '/miners') {
    const list = [];
    for (const [id, m] of miners) list.push({ id, user: m.user, shares: m.shares });
    res.end(JSON.stringify(list));
  } else {
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  }
});
statsServer.listen(STATS_PORT, () => console.log(`pool stats on ${STATS_PORT}`));
