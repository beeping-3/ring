const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const PORT = parseInt(process.argv[2] || '3001');
const PEERS = process.argv.slice(3).filter(a => a.includes(':'));
const DATA_FILE = './data-' + PORT + '.json';
const MAX_BODY = 64 * 1024 * 1024;
const ADMIN_KEY = process.env.RING3_ADMIN || 'ring3-admin-change-me';

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function randomSecret() {
  return crypto.randomBytes(32).toString('hex');
}

let coins = new Map();
let tasks = new Map();
let pending = new Set();

function load() {
  if (!fs.existsSync(DATA_FILE)) return;
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    for (const c of d.coins || []) coins.set(c.hash, c);
    for (const t of d.tasks || []) tasks.set(t.id, t);
    console.log('Loaded ' + coins.size + ' coins, ' + tasks.size + ' tasks');
  } catch (e) {
    console.log('Load error: ' + e.message);
  }
}

function save() {
  const tmp = DATA_FILE + '.tmp';
  const data = {
    coins: Array.from(coins.values()),
    tasks: Array.from(tasks.values())
  };
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, DATA_FILE);
}

function reply(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function replicate(pathStr, body) {
  for (const p of PEERS) {
    try {
      const u = new URL('http://' + p + pathStr);
      const data = JSON.stringify(body);
      const req = http.request({
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data)
        },
        timeout: 5000
      }, res => { res.resume(); });
      req.on('error', () => {});
      req.on('timeout', () => { req.destroy(); });
      req.write(data);
      req.end();
    } catch (e) {}
  }
}

function mintCoin(hash, amount) {
  if (typeof hash !== 'string' || hash.length !== 64) return { ok: false, reason: 'bad hash' };
  if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: 'bad amount' };
  if (coins.has(hash)) return { ok: false, reason: 'exists' };
  coins.set(hash, { hash, amount });
  return { ok: true };
}

function spendCoin(secret, outputs) {
  if (typeof secret !== 'string' || secret.length !== 64) return { ok: false, reason: 'bad secret' };
  if (!Array.isArray(outputs) || outputs.length === 0) return { ok: false, reason: 'bad outputs' };
  const oldHash = sha256(secret);
  if (!coins.has(oldHash)) return { ok: false, reason: 'unknown' };
  if (pending.has(oldHash)) return { ok: false, reason: 'pending' };
  const coin = coins.get(oldHash);
  let total = 0;
  const seen = new Set();
  for (const o of outputs) {
    if (typeof o.hash !== 'string' || o.hash.length !== 64) return { ok: false, reason: 'bad out hash' };
    if (!Number.isInteger(o.amount) || o.amount <= 0) return { ok: false, reason: 'bad out amount' };
    if (seen.has(o.hash)) return { ok: false, reason: 'dup out' };
    if (coins.has(o.hash)) return { ok: false, reason: 'out exists' };
    seen.add(o.hash);
    total += o.amount;
  }
  if (total !== coin.amount) return { ok: false, reason: 'sum mismatch' };
  pending.add(oldHash);
  try {
    coins.delete(oldHash);
    for (const o of outputs) coins.set(o.hash, { hash: o.hash, amount: o.amount });
    save();
    return { ok: true };
  } finally {
    pending.delete(oldHash);
  }
}

function createTask(body) {
  const id = sha256(body.encrypted + ':' + body.expectedHash + ':' + Date.now());
  if (tasks.has(id)) return { ok: false, reason: 'dup task' };
  if (!Number.isInteger(body.reward) || body.reward <= 0) return { ok: false, reason: 'bad reward' };
  if (typeof body.encrypted !== 'string' || body.encrypted.length === 0) return { ok: false, reason: 'bad encrypted' };
  if (typeof body.expectedHash !== 'string' || body.expectedHash.length !== 64) return { ok: false, reason: 'bad expectedHash' };
  if (typeof body.key !== 'string' || body.key.length !== 64) return { ok: false, reason: 'bad key' };
  if (typeof body.secret !== 'string' || body.secret.length !== 64) return { ok: false, reason: 'bad secret' };
  const oldHash = sha256(body.secret);
  if (!coins.has(oldHash)) return { ok: false, reason: 'unknown coin' };
  const coin = coins.get(oldHash);
  if (coin.amount < body.reward) return { ok: false, reason: 'insufficient' };
  if (pending.has(oldHash)) return { ok: false, reason: 'pending' };
  pending.add(oldHash);
  try {
    coins.delete(oldHash);
    const change = coin.amount - body.reward;
    let changeSecret = null;
    if (change > 0) {
      changeSecret = randomSecret();
      const changeHash = sha256(changeSecret);
      coins.set(changeHash, { hash: changeHash, amount: change });
    }
    const task = {
      id,
      encrypted: body.encrypted,
      key: body.key,
      expectedHash: body.expectedHash,
      reward: body.reward,
      status: 'open',
      createdAt: Date.now(),
      claimedBy: null,
      result: null
    };
    tasks.set(id, task);
    save();
    return { ok: true, taskId: id, changeSecret, changeAmount: change };
  } finally {
    pending.delete(oldHash);
  }
}

function claimTask(id, minerId) {
  const t = tasks.get(id);
  if (!t) return { ok: false, reason: 'not found' };
  if (t.status !== 'open') return { ok: false, reason: 'not open' };
  t.status = 'claimed';
  t.claimedBy = minerId;
  t.claimedAt = Date.now();
  save();
  return { ok: true, task: t };
}

function submitTask(id, resultHash) {
  const t = tasks.get(id);
  if (!t) return { ok: false, reason: 'not found' };
  if (t.status !== 'claimed') return { ok: false, reason: 'not claimed' };
  if (typeof resultHash !== 'string' || resultHash.length !== 64) return { ok: false, reason: 'bad result' };
  if (resultHash !== t.expectedHash) return { ok: false, reason: 'hash mismatch' };
  t.status = 'done';
  t.result = resultHash;
  t.doneAt = Date.now();
  const minerSecret = randomSecret();
  const minerHash = sha256(minerSecret);
  coins.set(minerHash, { hash: minerHash, amount: t.reward });
  save();
  return { ok: true, reward: t.reward, minerSecret };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
      });
      return res.end();
    }

    if (req.method === 'GET' && req.url === '/state') {
      return reply(res, 200, {
        coins: Array.from(coins.values()),
        tasks: Array.from(tasks.values()).filter(t => t.status === 'open')
      });
    }

    if (req.method === 'GET' && req.url === '/ping') {
      return reply(res, 200, { ok: true, port: PORT, peers: PEERS });
    }

    if (req.method === 'GET' && req.url === '/tasks') {
      return reply(res, 200, { tasks: Array.from(tasks.values()).filter(t => t.status === 'open') });
    }

    if (req.method === 'POST' && req.url === '/issue') {
      const body = await readBody(req);
      if (body.admin !== ADMIN_KEY) return reply(res, 403, { ok: false, reason: 'forbidden' });
      if (typeof body.secret !== 'string' || body.secret.length !== 64) return reply(res, 400, { ok: false, reason: 'bad secret' });
      const h = sha256(body.secret);
      const result = mintCoin(h, body.amount);
      if (result.ok) {
        save();
        replicate('/replicate-mint', { hash: h, amount: body.amount });
      }
      return reply(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && req.url === '/spend') {
      const body = await readBody(req);
      const result = spendCoin(body.secret, body.outputs);
      if (result.ok) {
        replicate('/replicate-spend', { oldHash: sha256(body.secret), outputs: body.outputs });
      }
      return reply(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && req.url === '/task') {
      const body = await readBody(req);
      const result = createTask(body);
      if (result.ok) {
        const t = tasks.get(result.taskId);
        replicate('/replicate-task', t);
      }
      return reply(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && req.url.startsWith('/claim/')) {
      const id = req.url.slice('/claim/'.length);
      const body = await readBody(req);
      const result = claimTask(id, body.minerId || 'anon');
      if (result.ok) {
        replicate('/replicate-claim', { id, minerId: body.minerId || 'anon' });
      }
      return reply(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && req.url.startsWith('/submit/')) {
      const id = req.url.slice('/submit/'.length);
      const body = await readBody(req);
      const result = submitTask(id, body.resultHash);
      if (result.ok) {
        replicate('/replicate-submit', { id, resultHash: body.resultHash, minerSecret: result.minerSecret, reward: result.reward });
      }
      return reply(res, result.ok ? 200 : 400, result);
    }

    if (req.method === 'POST' && req.url === '/replicate-mint') {
      const body = await readBody(req);
      mintCoin(body.hash, body.amount);
      save();
      return reply(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/replicate-spend') {
      const body = await readBody(req);
      if (coins.has(body.oldHash) && !pending.has(body.oldHash)) {
        pending.add(body.oldHash);
        try {
          coins.delete(body.oldHash);
          for (const o of body.outputs) coins.set(o.hash, { hash: o.hash, amount: o.amount });
          save();
        } finally {
          pending.delete(body.oldHash);
        }
      }
      return reply(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/replicate-task') {
      const body = await readBody(req);
      if (!tasks.has(body.id)) { tasks.set(body.id, body); save(); }
      return reply(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/replicate-claim') {
      const body = await readBody(req);
      const t = tasks.get(body.id);
      if (t && t.status === 'open') {
        t.status = 'claimed';
        t.claimedBy = body.minerId;
        t.claimedAt = Date.now();
        save();
      }
      return reply(res, 200, { ok: true });
    }

    if (req.method === 'POST' && req.url === '/replicate-submit') {
      const body = await readBody(req);
      const t = tasks.get(body.id);
      if (t && t.status !== 'done') {
        t.status = 'done';
        t.result = body.resultHash;
        t.doneAt = Date.now();
        const minerHash = sha256(body.minerSecret);
        coins.set(minerHash, { hash: minerHash, amount: body.reward });
        save();
      }
      return reply(res, 200, { ok: true });
    }

    reply(res, 404, { error: 'not found' });
  } catch (e) {
    reply(res, 500, { error: e.message });
  }
});

load();

if (coins.size === 0) {
  const genesisSecret = randomSecret();
  const genesisHash = sha256(genesisSecret);
  coins.set(genesisHash, { hash: genesisHash, amount: 1000 });
  save();
  console.log('=== GENESIS ===');
  console.log('Secret: ' + genesisSecret);
  console.log('Amount: 1000');
  console.log('===============');
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('Ring3 node on ' + PORT);
  if (PEERS.length) console.log('Peers: ' + PEERS.join(', '));
});
