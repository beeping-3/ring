const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) {
    console.log('Usage: PUBLIC_URL=http://host:port node server.js <port> [peer-url]');
    process.exit(1);
}
const PUBLIC_URL = normalize(process.env.PUBLIC_URL || '');
if (!PUBLIC_URL) {
    console.log('PUBLIC_URL is required, e.g. PUBLIC_URL=http://51.75.147.230:30025');
    process.exit(1);
}
const SELF = PUBLIC_URL;
const DATA_FILE = path.join(__dirname, 'ring_data.json');
const TMP_FILE = DATA_FILE + '.tmp';

const DAILY_BUDGET = 30000;
const MINUTE_POOL = DAILY_BUDGET / 1440;
const SYNC_INTERVAL = 120000;
const RELAY_TTL = 180000;
const PEER_TTL = 240000;
const WINDOW = 60000;
const MIN_REMOTE_PEERS = 1;
const MIN_RELAYERS = 2;
const TX_CHECK_BOUNTY = 0.0001;
const RATE_WINDOW = 60000;
const RATE = { auth: 20, relay: 300, write: 60 };

function normalize(url) {
    try {
        const u = new URL(String(url).replace(/^ws/, 'http'));
        const scheme = u.protocol === 'https:' ? 'https' : 'http';
        const host = u.hostname.toLowerCase();
        const port = parseInt(u.port, 10) || (scheme === 'https' ? 443 : 80);
        return scheme + '://' + host + ':' + port;
    } catch (e) { return null; }
}

function isSelf(url) {
    const n = normalize(url);
    return !n || n === SELF;
}

function round(n) {
    return Math.round(n * 1e8) / 1e8;
}

let data = {
    users: {},
    txs: {},
    peers: {},
    witnessed: {},
    checked: {}
};

function persist() {
    fs.writeFileSync(TMP_FILE, JSON.stringify(data));
    fs.renameSync(TMP_FILE, DATA_FILE);
}

if (fs.existsSync(DATA_FILE)) {
    try {
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE));
        if (parsed && parsed.users) data = Object.assign({ users: {}, txs: {}, peers: {}, witnessed: {}, checked: {} }, parsed);
    } catch (e) {
        console.error('Data file corrupted, starting fresh');
    }
}

function addPeer(url) {
    const n = normalize(url);
    if (!n || isSelf(n)) return false;
    if (!data.peers[n]) data.peers[n] = { url: n, lastSeen: Date.now() };
    else data.peers[n].lastSeen = Date.now();
    return true;
}

const seeds = [];
if (process.argv[3]) seeds.push(process.argv[3]);
if (process.env.PEERS) for (const p of process.env.PEERS.split(',')) if (p.trim()) seeds.push(p.trim());
for (const s of seeds) addPeer(s);
persist();

for (const s of seeds) {
    const target = normalize(s);
    if (!target || isSelf(target)) continue;
    fetch(target + '/api/announce', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [{ type: 'peer.add', url: SELF, ts: Date.now() }], origin: SELF })
    }).catch(() => {});
}

function hashPassword(salt, password) {
    return crypto.scryptSync(password, salt, 32).toString('hex');
}

function checkAuth(name, password) {
    const u = data.users[name];
    if (!u) return false;
    return hashPassword(u.salt, password) === u.hash;
}

function balance(name) {
    let b = 0;
    for (const id in data.txs) {
        const t = data.txs[id];
        if (t.to === name) b += t.amount;
        if (t.from === name) b -= t.amount;
    }
    return round(b);
}

function addTx(from, to, amount, reason, txId) {
    const tx = { id: crypto.randomBytes(12).toString('hex'), from, to, amount, ts: Date.now() };
    if (reason) tx.reason = reason;
    if (txId) tx.txId = txId;
    data.txs[tx.id] = tx;
    return tx;
}

function livePeers() {
    const now = Date.now();
    return Object.keys(data.peers).filter(p => now - (data.peers[p].lastSeen || 0) < PEER_TTL && !isSelf(p));
}

function relayTargets() {
    return livePeers();
}

function makeTask(kind, txId) {
    const targets = relayTargets();
    if (!targets.length) return null;
    const peer = targets[Math.floor(Math.random() * targets.length)];
    return {
        id: crypto.randomBytes(6).toString('hex'),
        peer,
        kind,
        txId: txId || null,
        nonce: crypto.randomBytes(12).toString('hex'),
        url: peer + '/api/relay'
    };
}

const pending = new Map();

function announce(eventsOut, origin) {
    for (const p of livePeers()) {
        fetch(p + '/api/announce', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ events: eventsOut, origin: SELF })
        }).catch(() => {});
    }
}

async function syncWithPeers() {
    for (const peer of livePeers()) {
        try {
            const res = await fetch(peer + '/api/state', { signal: AbortSignal.timeout(5000) });
            const remote = await res.json();
            let merged = 0;
            for (const name in (remote.users || {})) {
                if (!data.users[name]) { data.users[name] = remote.users[name]; merged++; }
            }
            for (const id in (remote.txs || {})) {
                if (!data.txs[id]) {
                    const t = remote.txs[id];
                    if (t.from !== null && !data.users[t.from]) continue;
                    if (!data.users[t.to]) continue;
                    data.txs[id] = t;
                    merged++;
                }
            }
            for (const p of (remote.peers || [])) {
                const n = normalize(p);
                if (n && !isSelf(n) && !data.peers[n]) { data.peers[n] = { url: n, lastSeen: 0 }; merged++; }
            }
            data.peers[peer].lastSeen = Date.now();
            if (merged) { persist(); console.log(`Synced ${merged} from ${peer}`); }
        } catch (e) {}
    }
}
setInterval(syncWithPeers, SYNC_INTERVAL);

async function confirmRemote(task) {
    if (!task || isSelf(task.peer)) return false;
    try {
        const r = await fetch(task.peer + '/api/relay/confirm/' + task.nonce, { signal: AbortSignal.timeout(5000) }).then(x => x.json());
        return !!r.seen && r.kind === task.kind;
    } catch (e) { return false; }
}

const rate = new Map();

function rateOk(ip, cls) {
    const key = ip + ':' + cls;
    const now = Date.now();
    let b = rate.get(key);
    if (!b || now - b.start > RATE_WINDOW) { b = { start: now, count: 0 }; rate.set(key, b); }
    b.count++;
    return b.count <= (RATE[cls] || 60);
}
setInterval(() => {
    const now = Date.now();
    for (const [k, b] of rate) if (now - b.start > RATE_WINDOW * 2) rate.delete(k);
}, 60000);

function send(res, obj, code = 200) {
    res.writeHead(code, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(JSON.stringify(obj));
}

function file(res, name, type) {
    fs.readFile(path.join(__dirname, name), (err, c) => {
        if (err) { res.writeHead(404); res.end('Not found'); }
        else { res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); res.end(c); }
    });
}

function body(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        req.on('data', c => { if ((b += c).length > 200000) { reject(new Error('too large')); req.destroy(); } });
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
    const ip = req.socket.remoteAddress || 'unknown';
    try {
        if (p === '/' || p === '/wallet.html') return file(res, 'wallet.html', 'text/html; charset=utf-8');
        if (p === '/earner.html') return file(res, 'earner.html', 'text/html; charset=utf-8');

        if (req.method === 'POST' && p === '/api/relay') {
            if (!rateOk(ip, 'relay')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { nonce, kind } = await body(req);
            if (typeof nonce !== 'string' || !nonce) return send(res, { success: false, error: 'bad nonce' }, 400);
            const k = kind === 'check' ? 'check' : 'relay';
            data.witnessed[nonce] = { kind: k, ts: Date.now() };
            persist();
            return send(res, { success: true });
        }

        if (req.method === 'GET' && p.startsWith('/api/relay/confirm/')) {
            const nonce = p.split('/').pop();
            const w = data.witnessed[nonce];
            if (!w) return send(res, { seen: false });
            return send(res, { seen: true, kind: w.kind });
        }

        if (req.method === 'POST' && p === '/api/register') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return send(res, { success: false, error: 'bad username' }, 400);
            if (typeof password !== 'string' || password.length < 3) return send(res, { success: false, error: 'bad password' }, 400);
            if (data.users[username]) return send(res, { success: false, error: 'taken' }, 400);
            const salt = crypto.randomBytes(8).toString('hex');
            data.users[username] = { salt, hash: hashPassword(salt, password), createdAt: Date.now() };
            persist();
            announce([{ type: 'user.register', name: username, salt, hash: data.users[username].hash, ts: Date.now() }], SELF);
            return send(res, { success: true });
        }

        if (req.method === 'POST' && p === '/api/login') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            return send(res, { success: true });
        }

        if (req.method === 'GET' && p.startsWith('/api/balance/')) {
            const name = decodeURIComponent(p.split('/').pop());
            if (!data.users[name]) return send(res, { success: false, error: 'not found' }, 404);
            return send(res, { success: true, username: name, balance: balance(name) });
        }

        if (req.method === 'POST' && p === '/api/transfer') {
            if (!rateOk(ip, 'write')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password, to, amount } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return send(res, { success: false, error: 'bad amount' }, 400);
            if (!data.users[to]) return send(res, { success: false, error: 'recipient not found' }, 404);
            if (balance(username) < amount) return send(res, { success: false, error: 'insufficient funds' }, 400);
            const tx = addTx(username, to, amount);
            persist();
            announce([{ type: 'tx.transfer', id: tx.id, from: tx.from, to: tx.to, amount: tx.amount, ts: tx.ts }], SELF);
            return send(res, { success: true, tx });
        }

        if (req.method === 'POST' && p === '/api/history') {
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const list = Object.values(data.txs)
                .filter(t => t.from === username || t.to === username)
                .sort((a, b) => b.ts - a.ts).slice(0, 50);
            return send(res, { success: true, txs: list });
        }

        if (req.method === 'POST' && p === '/api/mine/start') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (livePeers().length < MIN_REMOTE_PEERS) return send(res, { success: false, error: 'no peers' }, 400);
            const task = pending.get(username) || makeTask('relay');
            if (!task) return send(res, { success: false, error: 'no peers' }, 400);
            pending.set(username, task);
            return send(res, { success: true, task, minutePool: MINUTE_POOL, minRelayers: MIN_RELAYERS });
        }

        if (req.method === 'POST' && p === '/api/mine/submit') {
            const { username, password, taskId } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const task = pending.get(username);
            if (!task || task.id !== taskId) return send(res, { success: false, error: 'unknown task' }, 400);
            pending.delete(username);
            const verified = await confirmRemote(task);
            if (verified) {
                const since = Date.now() - WINDOW;
                const workers = new Set();
                for (const n in data.witnessed) {
                    const w = data.witnessed[n];
                    if (w.kind === 'relay' && w.ts >= since && w.by) workers.add(w.by);
                }
                data.witnessed[task.nonce] = { kind: 'relay', ts: Date.now(), by: username };
                workers.add(username);
                if (workers.size >= MIN_RELAYERS) {
                    const share = round(MINUTE_POOL / workers.size);
                    for (const w of workers) {
                        const tx = addTx(null, w, share, 'relay');
                        announce([{ type: 'tx.transfer', id: tx.id, from: null, to: tx.to, amount: tx.amount, ts: tx.ts }], SELF);
                    }
                    console.log(`Relay verified: ${username} -> ${task.peer}, pool split ${workers.size} x ${share}`);
                } else {
                    console.log(`Relay verified: ${username} -> ${task.peer}, not enough relayers (${workers.size}/${MIN_RELAYERS})`);
                }
                persist();
            } else {
                console.log(`Relay NOT verified: ${username} -> ${task.peer}`);
            }
            const next = makeTask('relay');
            if (next) pending.set(username, next);
            return send(res, { success: true, task: next, verified });
        }

        if (req.method === 'POST' && p === '/api/verify/start') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (livePeers().length < MIN_REMOTE_PEERS) return send(res, { success: false, error: 'no peers' }, 400);
            let task = pending.get('check:' + username);
            if (!task) {
                const candidates = Object.values(data.txs).filter(t =>
                    t.from !== null && !data.checked[t.id] && t.from !== username && t.to !== username
                );
                if (!candidates.length) return send(res, { success: false, error: 'no txs' }, 400);
                const pick = candidates[Math.floor(Math.random() * Math.min(candidates.length, 50))];
                task = makeTask('check', pick.id);
                if (!task) return send(res, { success: false, error: 'no peers' }, 400);
                pending.set('check:' + username, task);
            }
            return send(res, { success: true, task, bounty: TX_CHECK_BOUNTY });
        }

        if (req.method === 'POST' && p === '/api/verify/submit') {
            const { username, password, taskId } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const key = 'check:' + username;
            const task = pending.get(key);
            if (!task || task.id !== taskId) return send(res, { success: false, error: 'unknown task' }, 400);
            pending.delete(key);
            const verified = await confirmRemote(task);
            if (verified) {
                const tx = data.txs[task.txId];
                if (tx && !data.checked[tx.id] && tx.from !== username && tx.to !== username) {
                    data.checked[tx.id] = true;
                    const bounty = addTx(null, username, TX_CHECK_BOUNTY, 'check', tx.id);
                    persist();
                    announce([{ type: 'tx.transfer', id: bounty.id, from: null, to: bounty.to, amount: bounty.amount, ts: bounty.ts }], SELF);
                    console.log(`Tx check verified: ${username} checked ${tx.id}`);
                }
            }
            return send(res, { success: true, verified, bounty: verified ? TX_CHECK_BOUNTY : 0 });
        }

        if (req.method === 'GET' && p === '/api/state') {
            return send(res, {
                users: data.users,
                txs: data.txs,
                peers: Object.keys(data.peers),
                self: SELF
            });
        }

        if (req.method === 'POST' && p === '/api/announce') {
            const { events: incoming, origin } = await body(req);
            let merged = 0;
            for (const e of (incoming || [])) {
                if (!e || !e.type) continue;
                if (e.type === 'user.register') {
                    if (data.users[e.name]) continue;
                    data.users[e.name] = { salt: e.salt, hash: e.hash, createdAt: e.ts || Date.now() };
                    merged++;
                } else if (e.type === 'tx.transfer') {
                    if (data.txs[e.id]) continue;
                    if (!data.users[e.to]) continue;
                    if (e.from !== null && !data.users[e.from]) continue;
                    data.txs[e.id] = { id: e.id, from: e.from, to: e.to, amount: e.amount, ts: e.ts };
                    merged++;
                } else if (e.type === 'peer.add') {
                    const n = normalize(e.url);
                    if (n && !isSelf(n) && !data.peers[n]) {
                        data.peers[n] = { url: n, lastSeen: 0 };
                        merged++;
                    }
                }
            }
            if (merged) {
                persist();
                const outgoing = [];
                for (const e of (incoming || [])) {
                    if (!e || !e.type) continue;
                    if (e.type === 'user.register' || e.type === 'tx.transfer') outgoing.push(e);
                }
                if (outgoing.length && origin !== SELF) announce(outgoing, origin);
            }
            return send(res, { success: true, applied: merged });
        }

        if (req.method === 'POST' && p === '/api/peers') {
            const { peer } = await body(req);
            addPeer(peer);
            persist();
            return send(res, { success: true, peers: Object.keys(data.peers) });
        }

        if (req.method === 'GET' && p === '/api/network') {
            const now = Date.now();
            const from = now - WINDOW;
            let relays = 0;
            const active = new Set();
            for (const n in data.witnessed) {
                const w = data.witnessed[n];
                if (w.kind === 'relay' && w.ts >= from) { relays++; if (w.by) active.add(w.by); }
            }
            return send(res, {
                success: true,
                self: SELF,
                peers: Object.keys(data.peers),
                livePeers: livePeers(),
                users: Object.keys(data.users).length,
                transactions: Object.keys(data.txs).length,
                minutePool: MINUTE_POOL,
                dailyBudget: DAILY_BUDGET,
                activeRelayers: active.size,
                relaysThisMinute: relays,
                minRelayers: MIN_RELAYERS,
                txCheckBounty: TX_CHECK_BOUNTY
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

setInterval(() => {
    const now = Date.now();
    let removed = 0;
    for (const n in data.witnessed) {
        if (now - data.witnessed[n].ts > RELAY_TTL * 2) { delete data.witnessed[n]; removed++; }
    }
    if (removed) persist();
}, 60000);

server.listen(PORT, () => {
    console.log(`RING node on ${PORT}, self: ${SELF}, peers: ${livePeers().length}, minute pool: ${MINUTE_POOL.toFixed(4)}`);
    syncWithPeers();
});
