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

const DAILY_BUDGET = 30;
const MINUTE_POOL = DAILY_BUDGET / 1440;
const MIN_AUDITS_PER_MINUTE = 1;
const SYNC_INTERVAL = 120000;
const PEER_TTL = 240000;
const WINDOW = 60000;
const MIN_REMOTE_PEERS = 1;
const RATE_WINDOW = 60000;
const RATE = { auth: 20, write: 60, audit: 30 };
const MINUTES_HISTORY = 60;
const MEMO_MAX = 4096;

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
    lastAudit: {},
    carry: 0,
    lastMinute: 0,
    minutes: []
};

function persist() {
    fs.writeFileSync(TMP_FILE, JSON.stringify(data));
    fs.renameSync(TMP_FILE, DATA_FILE);
}

if (fs.existsSync(DATA_FILE)) {
    try {
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE));
        if (parsed && parsed.users) data = Object.assign({ users: {}, txs: {}, peers: {}, lastAudit: {}, carry: 0, lastMinute: 0, minutes: [] }, parsed);
        if (!Array.isArray(data.minutes)) data.minutes = [];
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

function addTx(from, to, amount, reason, memoEnc) {
    const tx = { id: crypto.randomBytes(12).toString('hex'), from, to, amount, ts: Date.now() };
    if (reason) tx.reason = reason;
    if (memoEnc) tx.memoEnc = memoEnc;
    data.txs[tx.id] = tx;
    return tx;
}

function livePeers() {
    const now = Date.now();
    return Object.keys(data.peers).filter(p => now - (data.peers[p].lastSeen || 0) < PEER_TTL && !isSelf(p));
}

function checksum() {
    const users = Object.keys(data.users).sort().map(n => n + ':' + data.users[n].hash).join('|');
    const txs = Object.keys(data.txs).sort().map(id => {
        const t = data.txs[id];
        return id + ':' + (t.from || '') + ':' + t.to + ':' + t.amount;
    }).join('|');
    return crypto.createHash('sha256').update(users + '#' + txs).digest('hex');
}

async function fetchChecksum(peer) {
    try {
        const r = await fetch(peer + '/api/checksum', { signal: AbortSignal.timeout(5000) }).then(x => x.json());
        return r && r.checksum ? r.checksum : null;
    } catch (e) { return null; }
}

async function syncWithPeers() {
    for (const peer of livePeers()) {
        try {
            const res = await fetch(peer + '/api/state', { signal: AbortSignal.timeout(5000) });
            const remote = await res.json();
            let merged = 0;
            for (const name in (remote.users || {})) {
                if (!data.users[name]) {
                    data.users[name] = remote.users[name];
                    merged++;
                } else if (!data.users[name].publicKey && remote.users[name].publicKey) {
                    data.users[name].publicKey = remote.users[name].publicKey;
                    data.users[name].privateKeyEnc = remote.users[name].privateKeyEnc;
                    merged++;
                }
            }
            for (const id in (remote.txs || {})) {
                if (!data.txs[id]) {
                    const t = remote.txs[id];
                    if (t.from !== null && !data.users[t.from]) continue;
                    if (!data.users[t.to]) continue;
                    const tx = { id: t.id, from: t.from, to: t.to, amount: t.amount, ts: t.ts };
                    if (t.reason) tx.reason = t.reason;
                    if (t.memoEnc && typeof t.memoEnc === 'string' && t.memoEnc.length <= MEMO_MAX) tx.memoEnc = t.memoEnc;
                    data.txs[id] = tx;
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

function minuteJob() {
    const now = Date.now();
    const from = now - WINDOW;
    const counts = {};
    for (const u in data.lastAudit) {
        if (data.lastAudit[u] >= from) counts[u] = (counts[u] || 0) + 1;
    }
    const workers = Object.keys(counts);
    const carryBefore = data.carry || 0;
    if (workers.length < MIN_AUDITS_PER_MINUTE) {
        data.carry = round(carryBefore + MINUTE_POOL);
        data.lastMinute = now;
        data.minutes.push({ ts: now, auditors: workers.length, relays: 0, distributed: 0, carry: data.carry });
        if (data.minutes.length > MINUTES_HISTORY) data.minutes.splice(0, data.minutes.length - MINUTES_HISTORY);
        persist();
        console.log(`Minute: only ${workers.length} auditors (< ${MIN_AUDITS_PER_MINUTE}), carry=${data.carry}`);
        return;
    }
    const total = workers.reduce((s, u) => s + counts[u], 0);
    const pool = MINUTE_POOL + carryBefore;
    let distributed = 0;
    const out = [];
    for (const u of workers) {
        const amount = Math.floor((counts[u] / total) * pool * 1e8) / 1e8;
        if (amount <= 0) continue;
        const tx = addTx(null, u, amount, 'audit');
        out.push({ type: 'tx.transfer', id: tx.id, from: null, to: tx.to, amount: tx.amount, ts: tx.ts });
        distributed += amount;
    }
    data.carry = round(Math.max(0, pool - distributed));
    data.lastMinute = now;
    data.minutes.push({ ts: now, auditors: workers.length, relays: total, distributed: round(distributed), carry: data.carry });
    if (data.minutes.length > MINUTES_HISTORY) data.minutes.splice(0, data.minutes.length - MINUTES_HISTORY);
    persist();
    if (out.length) announce(out, SELF);
    console.log(`Minute: ${workers.length} auditors, distributed ${distributed.toFixed(8)}, carry=${data.carry}`);
}
setInterval(minuteJob, 60000);

function announce(eventsOut, origin) {
    for (const p of livePeers()) {
        fetch(p + '/api/announce', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ events: eventsOut, origin: SELF })
        }).catch(() => {});
    }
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
        req.on('data', c => { if ((b += c).length > 500000) { reject(new Error('too large')); req.destroy(); } });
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

        if (req.method === 'GET' && p === '/api/checksum') {
            return send(res, { success: true, self: SELF, checksum: checksum() });
        }

        if (req.method === 'GET' && p === '/api/stats') {
            const now = Date.now();
            const from = now - WINDOW;
            let totalEmitted = 0;
            let totalTx = 0;
            for (const id in data.txs) {
                totalTx++;
                const t = data.txs[id];
                if (t.from === null) totalEmitted += t.amount;
            }
            const auditors = {};
            let relaysThisMinute = 0;
            for (const u in data.lastAudit) {
                if (data.lastAudit[u] >= from) { auditors[u] = true; relaysThisMinute++; }
            }
            const auditorsNow = Object.keys(auditors).length;
            const carry = data.carry || 0;
            const nextPool = round(MINUTE_POOL + carry);
            return send(res, {
                success: true,
                self: SELF,
                uptimeSec: Math.floor(process.uptime()),
                livePeers: livePeers().length,
                totalUsers: Object.keys(data.users).length,
                totalTx,
                totalEmitted: round(totalEmitted),
                auditorsNow,
                relaysThisMinute,
                minutePool: MINUTE_POOL,
                carry: round(carry),
                nextPool,
                dailyBudget: DAILY_BUDGET,
                minAuditsPerMinute: MIN_AUDITS_PER_MINUTE
            });
        }

        if (req.method === 'GET' && p === '/api/minutes') {
            return send(res, { success: true, minutes: data.minutes || [] });
        }

        if (req.method === 'GET' && p.startsWith('/api/pubkey/')) {
            const name = decodeURIComponent(p.split('/').pop());
            const u = data.users[name];
            if (!u || !u.publicKey) return send(res, { success: false, error: 'no key' }, 404);
            return send(res, { success: true, username: name, publicKey: u.publicKey });
        }

        if (req.method === 'POST' && p === '/api/keys') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const u = data.users[username];
            if (!u.publicKey) return send(res, { success: false, error: 'no keys' }, 404);
            return send(res, { success: true, publicKey: u.publicKey, privateKeyEnc: u.privateKeyEnc, salt: u.salt });
        }

        if (req.method === 'POST' && p === '/api/keys/init') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password, publicKey, privateKeyEnc } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (typeof publicKey !== 'string' || typeof privateKeyEnc !== 'string') return send(res, { success: false, error: 'bad keys' }, 400);
            if (publicKey.length > 4096 || privateKeyEnc.length > 4096) return send(res, { success: false, error: 'keys too large' }, 400);
            const u = data.users[username];
            if (u.publicKey) return send(res, { success: false, error: 'keys already set' }, 400);
            u.publicKey = publicKey;
            u.privateKeyEnc = privateKeyEnc;
            persist();
            announce([{ type: 'user.register', name: username, salt: u.salt, hash: u.hash, publicKey: u.publicKey, privateKeyEnc: u.privateKeyEnc, ts: Date.now() }], SELF);
            return send(res, { success: true });
        }

        if (req.method === 'POST' && p === '/api/profile/export') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const u = data.users[username];
            return send(res, {
                success: true,
                profile: {
                    version: 1,
                    username,
                    salt: u.salt,
                    hash: u.hash,
                    publicKey: u.publicKey || null,
                    privateKeyEnc: u.privateKeyEnc || null,
                    createdAt: u.createdAt || null
                }
            });
        }

        if (req.method === 'POST' && p === '/api/profile/import') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { profile } = await body(req);
            if (!profile || typeof profile !== 'object') return send(res, { success: false, error: 'bad profile' }, 400);
            const { username, salt, hash, publicKey, privateKeyEnc, createdAt } = profile;
            if (typeof username !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(username)) return send(res, { success: false, error: 'bad username' }, 400);
            if (typeof salt !== 'string' || !/^[a-f0-9]{16}$/.test(salt)) return send(res, { success: false, error: 'bad salt' }, 400);
            if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) return send(res, { success: false, error: 'bad hash' }, 400);
            if (publicKey && (typeof publicKey !== 'string' || publicKey.length > 4096)) return send(res, { success: false, error: 'bad publicKey' }, 400);
            if (privateKeyEnc && (typeof privateKeyEnc !== 'string' || privateKeyEnc.length > 4096)) return send(res, { success: false, error: 'bad privateKeyEnc' }, 400);
            if (data.users[username]) {
                if (data.users[username].hash !== hash) return send(res, { success: false, error: 'username taken by different profile' }, 409);
                if (publicKey && !data.users[username].publicKey) {
                    data.users[username].publicKey = publicKey;
                    data.users[username].privateKeyEnc = privateKeyEnc;
                    persist();
                }
                return send(res, { success: true, already: true });
            }
            const user = { salt, hash, createdAt: createdAt || Date.now() };
            if (publicKey) { user.publicKey = publicKey; user.privateKeyEnc = privateKeyEnc; }
            data.users[username] = user;
            persist();
            announce([{ type: 'user.register', name: username, salt: user.salt, hash: user.hash, publicKey: user.publicKey, privateKeyEnc: user.privateKeyEnc, ts: Date.now() }], SELF);
            return send(res, { success: true });
        }

        if (req.method === 'POST' && p === '/api/audit') {
            if (!rateOk(ip, 'audit')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password, target, checksum: claimed, ok } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const nTarget = normalize(target);
            if (!nTarget || isSelf(nTarget) || !data.peers[nTarget]) return send(res, { success: false, error: 'bad target' }, 400);
            if (typeof claimed !== 'string' || !claimed) return send(res, { success: false, error: 'bad checksum' }, 400);
            const now = Date.now();
            const last = data.lastAudit[username] || 0;
            if (now - last < WINDOW) return send(res, { success: false, error: 'too soon' }, 429);
            const realTarget = await fetchChecksum(nTarget);
            if (!realTarget) return send(res, { success: false, error: 'target unreachable' }, 502);
            const matches = claimed === realTarget;
            if (matches !== !!ok) return send(res, { success: false, error: 'checksum mismatch with your claim' }, 400);
            data.lastAudit[username] = now;
            persist();
            console.log(`Audit ${ok ? 'OK' : 'REPORT'}: ${username} -> ${nTarget}`);
            return send(res, { success: true, counted: true });
        }

        if (req.method === 'POST' && p === '/api/register') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password, publicKey, privateKeyEnc } = await body(req);
            if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return send(res, { success: false, error: 'bad username' }, 400);
            if (typeof password !== 'string' || password.length < 3) return send(res, { success: false, error: 'bad password' }, 400);
            if (data.users[username]) return send(res, { success: false, error: 'taken' }, 400);
            const salt = crypto.randomBytes(8).toString('hex');
            const user = { salt, hash: hashPassword(salt, password), createdAt: Date.now() };
            if (typeof publicKey === 'string' && typeof privateKeyEnc === 'string' && publicKey && privateKeyEnc) {
                if (publicKey.length > 4096 || privateKeyEnc.length > 4096) return send(res, { success: false, error: 'keys too large' }, 400);
                user.publicKey = publicKey;
                user.privateKeyEnc = privateKeyEnc;
            }
            data.users[username] = user;
            persist();
            announce([{ type: 'user.register', name: username, salt: user.salt, hash: user.hash, publicKey: user.publicKey, privateKeyEnc: user.privateKeyEnc, ts: Date.now() }], SELF);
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
            const { username, password, to, amount, memoEnc } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return send(res, { success: false, error: 'bad amount' }, 400);
            if (!data.users[to]) return send(res, { success: false, error: 'recipient not found' }, 404);
            if (balance(username) < amount) return send(res, { success: false, error: 'insufficient funds' }, 400);
            let cleanMemo = null;
            if (memoEnc !== undefined && memoEnc !== null && memoEnc !== '') {
                if (typeof memoEnc !== 'string' || memoEnc.length > MEMO_MAX) return send(res, { success: false, error: 'bad memo' }, 400);
                cleanMemo = memoEnc;
            }
            const tx = addTx(username, to, amount, null, cleanMemo);
            persist();
            announce([{ type: 'tx.transfer', id: tx.id, from: tx.from, to: tx.to, amount: tx.amount, ts: tx.ts, memoEnc: tx.memoEnc }], SELF);
            return send(res, { success: true, tx: { id: tx.id, from: tx.from, to: tx.to, amount: tx.amount, ts: tx.ts, memoEnc: tx.memoEnc } });
        }

        if (req.method === 'POST' && p === '/api/history') {
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const list = Object.values(data.txs)
                .filter(t => t.from === username || t.to === username)
                .sort((a, b) => b.ts - a.ts).slice(0, 50)
                .map(t => {
                    const copy = { id: t.id, from: t.from, to: t.to, amount: t.amount, ts: t.ts };
                    if (t.reason) copy.reason = t.reason;
                    if (t.memoEnc && (t.from === username || t.to === username)) copy.memoEnc = t.memoEnc;
                    return copy;
                });
            return send(res, { success: true, txs: list });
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
                    if (data.users[e.name]) {
                        if (!data.users[e.name].publicKey && e.publicKey) {
                            data.users[e.name].publicKey = e.publicKey;
                            data.users[e.name].privateKeyEnc = e.privateKeyEnc;
                            merged++;
                        }
                        continue;
                    }
                    const user = { salt: e.salt, hash: e.hash, createdAt: e.ts || Date.now() };
                    if (e.publicKey) { user.publicKey = e.publicKey; user.privateKeyEnc = e.privateKeyEnc; }
                    data.users[e.name] = user;
                    merged++;
                } else if (e.type === 'tx.transfer') {
                    if (data.txs[e.id]) continue;
                    if (!data.users[e.to]) continue;
                    if (e.from !== null && !data.users[e.from]) continue;
                    const tx = { id: e.id, from: e.from, to: e.to, amount: e.amount, ts: e.ts };
                    if (e.memoEnc && typeof e.memoEnc === 'string' && e.memoEnc.length <= MEMO_MAX) tx.memoEnc = e.memoEnc;
                    data.txs[e.id] = tx;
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
            const auditors = new Set();
            for (const u in data.lastAudit) if (data.lastAudit[u] >= from) auditors.add(u);
            return send(res, {
                success: true,
                self: SELF,
                peers: Object.keys(data.peers),
                livePeers: livePeers(),
                users: Object.keys(data.users).length,
                transactions: Object.keys(data.txs).length,
                dailyBudget: DAILY_BUDGET,
                minutePool: MINUTE_POOL,
                minAuditsPerMinute: MIN_AUDITS_PER_MINUTE,
                carry: data.carry || 0,
                activeAuditors: auditors.size,
                checksum: checksum()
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
    console.log(`RING node on ${PORT}, self: ${SELF}, peers: ${livePeers().length}, daily budget: ${DAILY_BUDGET}, minute pool: ${MINUTE_POOL.toFixed(8)}, carry: ${(data.carry || 0).toFixed(8)}`);
    syncWithPeers();
});
