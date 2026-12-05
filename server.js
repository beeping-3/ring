const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) {
    console.log('Usage: node server.js <port> [peer-url]');
    process.exit(1);
}
const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const DATA_FILE = path.join(__dirname, 'ring_data.json');

const DAILY_BUDGET = 30000;
const MINUTE_POOL = DAILY_BUDGET / 1440;
const SYNC_INTERVAL = 15000;
const RELAY_TTL = 120000;
const MIN_REMOTE_PEERS = 1;

let data = { users: {}, txs: {}, peers: [] };

function isSelfUrl(url) {
    try {
        const u = new URL(url.replace(/^ws/, 'http'));
        return (parseInt(u.port, 10) || 80) === PORT;
    } catch (e) { return true; }
}

function persist() {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data));
}

if (fs.existsSync(DATA_FILE)) {
    try {
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE));
        if (parsed && parsed.users) data = Object.assign({ users: {}, txs: {}, peers: [] }, parsed);
        data.peers = data.peers.filter(p => !isSelfUrl(p));
    } catch (e) {
        console.error('Data file corrupted, starting fresh');
    }
}

const seedPeers = [];
if (process.argv[3]) seedPeers.push(process.argv[3].trim().replace(/\/+$/, ''));
if (process.env.PEERS) for (const p of process.env.PEERS.split(',')) {
    const u = p.trim().replace(/\/+$/, '');
    if (u) seedPeers.push(u);
}
for (const p of seedPeers) {
    const httpUrl = p.replace(/^ws/, 'http');
    if (!isSelfUrl(httpUrl) && !data.peers.includes(httpUrl)) data.peers.push(httpUrl);
}
if (seedPeers.length) persist();

function balance(username) {
    let b = 0;
    for (const id in data.txs) {
        const t = data.txs[id];
        if (t.to === username) b += t.amount;
        if (t.from === username) b -= t.amount;
    }
    return Math.round(b * 1e8) / 1e8;
}

function addTx(from, to, amount) {
    const tx = { id: crypto.randomBytes(12).toString('hex'), from, to, amount, ts: Date.now() };
    data.txs[tx.id] = tx;
    return tx;
}

function hashPassword(salt, password) {
    return crypto.scryptSync(password, salt, 32).toString('hex');
}

function registerUser(username, password) {
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return { error: 'Username: 3-24 chars, letters/digits/_' };
    if (typeof password !== 'string' || password.length < 3) return { error: 'Password must be at least 3 chars' };
    if (data.users[username]) return { error: 'Username already taken' };
    const salt = crypto.randomBytes(8).toString('hex');
    data.users[username] = { salt, hash: hashPassword(salt, password), createdAt: Date.now() };
    return { ok: true };
}

function checkAuth(username, password) {
    const u = data.users[username];
    if (!u) return false;
    return hashPassword(u.salt, password) === u.hash;
}

function announceTxs(txs, users, origin) {
    for (const peer of data.peers) {
        fetch(peer + '/api/announce', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ txs, users, origin: PUBLIC_URL })
        }).catch(() => {});
    }
}

async function syncWithPeers() {
    for (const peer of data.peers) {
        try {
            const res = await fetch(peer + '/api/state', { signal: AbortSignal.timeout(5000) });
            const remote = await res.json();
            let mergedTx = 0, mergedUser = 0;
            for (const id in (remote.txs || {})) {
                if (!data.txs[id]) { data.txs[id] = remote.txs[id]; mergedTx++; }
            }
            for (const name in (remote.users || {})) {
                if (!data.users[name]) { data.users[name] = remote.users[name]; mergedUser++; }
                else if ((remote.users[name].createdAt || 0) < (data.users[name].createdAt || 0)) {
                    data.users[name] = remote.users[name];
                }
            }
            for (const p of (remote.peers || [])) {
                if (!data.peers.includes(p) && !isSelfUrl(p)) data.peers.push(p);
            }
            if (mergedTx || mergedUser) {
                persist();
                console.log(`Synced from ${peer}: +${mergedTx} txs, +${mergedUser} users`);
            }
        } catch (e) {}
    }
}
setInterval(syncWithPeers, SYNC_INTERVAL);

let minuteShares = {};
let lastSeen = {};

function minuteJob() {
    const workers = Object.keys(minuteShares).filter(u => minuteShares[u] > 0 && data.users[u]);
    if (workers.length > 0) {
        const total = workers.reduce((s, u) => s + minuteShares[u], 0);
        const newTxs = [];
        for (const u of workers) {
            const reward = Math.floor((minuteShares[u] / total) * MINUTE_POOL * 1e8) / 1e8;
            if (reward > 0) newTxs.push(addTx(null, u, reward));
        }
        if (newTxs.length) {
            persist();
            announceTxs(newTxs, []);
            console.log(`Minute pool ${MINUTE_POOL.toFixed(4)} RING distributed: ` +
                workers.map(u => `${u}=${minuteShares[u]} relays`).join(', '));
        }
    }
    minuteShares = {};
}
setInterval(minuteJob, 60000);

const pendingTasks = {};

function relayTargets() {
    return data.peers.filter(p => !isSelfUrl(p));
}

function makeTask() {
    const targets = relayTargets();
    if (!targets.length) return null;
    const peer = targets[Math.floor(Math.random() * targets.length)];
    return {
        id: crypto.randomBytes(6).toString('hex'),
        peer,
        nonce: crypto.randomBytes(12).toString('hex'),
        url: peer + '/api/relay'
    };
}

const witnessedRelays = new Map();

function noteRelay(nonce) {
    witnessedRelays.set(nonce, Date.now());
    if (witnessedRelays.size > 5000) {
        const cutoff = Date.now() - RELAY_TTL;
        for (const [n, ts] of witnessedRelays) if (ts < cutoff) witnessedRelays.delete(n);
    }
}

async function verifyRelay(task) {
    if (!task || isSelfUrl(task.peer)) return false;
    try {
        const r = await fetch(task.peer + '/api/relay/confirm/' + task.nonce, { signal: AbortSignal.timeout(5000) }).then(x => x.json());
        return !!r.seen;
    } catch (e) { return false; }
}

setInterval(() => {
    const cutoff = Date.now() - RELAY_TTL;
    for (const [n, ts] of witnessedRelays) if (ts < cutoff) witnessedRelays.delete(n);
}, 30000);

function sendJSON(res, obj, status = 200) {
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(JSON.stringify(obj));
}

function serveFile(res, file, type) {
    fs.readFile(path.join(__dirname, file), (err, c) => {
        if (err) { res.writeHead(404); res.end('Not found'); }
        else { res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); res.end(c); }
    });
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        req.on('data', c => { if ((b += c).length > 100000) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        return res.end();
    }
    try {
        if (p === '/' || p === '/wallet.html') return serveFile(res, 'wallet.html', 'text/html; charset=utf-8');
        if (p === '/earner.html') return serveFile(res, 'earner.html', 'text/html; charset=utf-8');

        if (req.method === 'POST' && p === '/api/relay') {
            const { nonce } = await parseBody(req);
            if (typeof nonce === 'string' && nonce) noteRelay(nonce);
            return sendJSON(res, { success: true });
        }

        if (req.method === 'GET' && p.startsWith('/api/relay/confirm/')) {
            const nonce = p.split('/').pop();
            return sendJSON(res, { seen: witnessedRelays.has(nonce) });
        }

        if (req.method === 'POST' && p === '/api/register') {
            const { username, password } = await parseBody(req);
            const r = registerUser(username, password);
            if (r.error) return sendJSON(res, { success: false, error: r.error }, 400);
            persist();
            announceTxs([], { [username]: data.users[username] });
            return sendJSON(res, { success: true });
        }

        if (req.method === 'POST' && p === '/api/login') {
            const { username, password } = await parseBody(req);
            if (!checkAuth(username, password)) return sendJSON(res, { success: false, error: 'Wrong username or password' }, 401);
            return sendJSON(res, { success: true });
        }

        if (req.method === 'GET' && p.startsWith('/api/balance/')) {
            const username = decodeURIComponent(p.split('/').pop());
            if (!data.users[username]) return sendJSON(res, { success: false, error: 'User not found' }, 404);
            return sendJSON(res, { success: true, username, balance: balance(username) });
        }

        if (req.method === 'POST' && p === '/api/transfer') {
            const { username, password, to, amount } = await parseBody(req);
            if (!checkAuth(username, password)) return sendJSON(res, { success: false, error: 'Wrong username or password' }, 401);
            if (!data.users[to]) return sendJSON(res, { success: false, error: 'Recipient not found' }, 404);
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0)
                return sendJSON(res, { success: false, error: 'Invalid amount' }, 400);
            if (balance(username) < amount) return sendJSON(res, { success: false, error: 'Insufficient funds' }, 400);
            const tx = addTx(username, to, amount);
            persist();
            announceTxs([tx], []);
            return sendJSON(res, { success: true, tx });
        }

        if (req.method === 'POST' && p === '/api/history') {
            const { username, password } = await parseBody(req);
            if (!checkAuth(username, password)) return sendJSON(res, { success: false, error: 'Wrong username or password' }, 401);
            const list = Object.values(data.txs)
                .filter(t => t.from === username || t.to === username)
                .sort((a, b) => b.ts - a.ts).slice(0, 50);
            return sendJSON(res, { success: true, txs: list });
        }

        if (req.method === 'POST' && p === '/api/mine/start') {
            const { username, password } = await parseBody(req);
            if (!checkAuth(username, password)) return sendJSON(res, { success: false, error: 'Wrong username or password' }, 401);
            lastSeen[username] = Date.now();
            if (relayTargets().length < MIN_REMOTE_PEERS) {
                return sendJSON(res, { success: false, error: 'No remote peers configured; relaying requires at least one other node' }, 400);
            }
            const task = pendingTasks[username] || makeTask();
            if (!task) return sendJSON(res, { success: false, error: 'No remote peers available' }, 400);
            pendingTasks[username] = task;
            return sendJSON(res, { success: true, task, minutePool: MINUTE_POOL });
        }

        if (req.method === 'POST' && p === '/api/mine/submit') {
            const { username, password, taskId } = await parseBody(req);
            if (!checkAuth(username, password)) return sendJSON(res, { success: false, error: 'Wrong username or password' }, 401);
            const task = pendingTasks[username];
            if (!task || task.id !== taskId) return sendJSON(res, { success: false, error: 'Unknown task, call /api/mine/start' }, 400);
            delete pendingTasks[username];
            lastSeen[username] = Date.now();
            const verified = await verifyRelay(task);
            if (verified) {
                minuteShares[username] = (minuteShares[username] || 0) + 1;
                console.log(`Relay verified: ${username} -> ${task.peer}`);
            } else {
                console.log(`Relay NOT verified: ${username} -> ${task.peer}`);
            }
            const next = makeTask();
            if (next) pendingTasks[username] = next;
            return sendJSON(res, { success: true, task: next, verified, relaysDone: minuteShares[username] || 0 });
        }

        if (req.method === 'GET' && p === '/api/state') {
            return sendJSON(res, { users: data.users, txs: data.txs, peers: data.peers, self: PUBLIC_URL });
        }

        if (req.method === 'POST' && p === '/api/announce') {
            const { txs, users, origin } = await parseBody(req);
            const relayTxs = [], relayUsers = [];
            for (const t of (txs || [])) if (t && t.id && !data.txs[t.id]) { data.txs[t.id] = t; relayTxs.push(t); }
            for (const [name, u] of Object.entries(users || {})) {
                if (!data.users[name] || (u.createdAt || 0) < (data.users[name].createdAt || 0)) {
                    data.users[name] = u; relayUsers.push([name, u]);
                }
            }
            if (relayTxs.length || relayUsers.length) persist();
            if ((relayTxs.length || relayUsers.length) && origin !== PUBLIC_URL) announceTxs(relayTxs, Object.fromEntries(relayUsers), origin);
            return sendJSON(res, { success: true });
        }

        if (req.method === 'POST' && p === '/api/peers') {
            const { peer } = await parseBody(req);
            const url = String(peer || '').trim().replace(/\/+$/, '');
            if (url && /^https?:\/\//.test(url) && !isSelfUrl(url) && !data.peers.includes(url)) {
                data.peers.push(url);
                persist();
            }
            return sendJSON(res, { success: true, peers: data.peers });
        }

        if (req.method === 'GET' && p === '/api/network') {
            const now = Date.now();
            let online = 0;
            for (const u in lastSeen) if (now - lastSeen[u] < 15000) online++;
            return sendJSON(res, {
                success: true, self: PUBLIC_URL, peers: data.peers,
                users: Object.keys(data.users).length,
                transactions: Object.keys(data.txs).length,
                minutePool: MINUTE_POOL,
                dailyBudget: DAILY_BUDGET,
                activeRelayers: online,
                relaysThisMinute: Object.values(minuteShares).reduce((s, n) => s + n, 0)
            });
        }

        res.writeHead(404);
        res.end('Not found');
    } catch (e) {
        console.error(e);
        res.writeHead(500);
        res.end('Internal Server Error');
    }
});

server.listen(PORT, () => {
    console.log(`RING node running on port ${PORT}, peers: ${data.peers.length}, minute pool: ${MINUTE_POOL.toFixed(4)} RING`);
    syncWithPeers();
});
