const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) {
    console.log('Usage: node server.js <port> [peer-url]');
    process.exit(1);
}
const PUBLIC_URL = normalize(process.env.PUBLIC_URL || `http://localhost:${PORT}`);
const JOURNAL = path.join(__dirname, 'ring_journal.log');
const LEGACY = path.join(__dirname, 'ring_data.json');

const DAILY_BUDGET = 30000;
const MINUTE_POOL = DAILY_BUDGET / 1440;
const SYNC_INTERVAL = 15000;
const RELAY_TTL = 180000;
const PEER_TTL = 120000;
const WINDOW = 60000;
const MIN_REMOTE_PEERS = 1;
const MIN_RELAYERS = 2;
const MIN_RELAYS_PER_MINER = 1;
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

const SELF = PUBLIC_URL;

function isSelf(url) {
    const n = normalize(url);
    return !n || n === SELF;
}

function round(n) {
    return Math.round(n * 1e8) / 1e8;
}

let events = [];

function apply(e) {
    if (e.type === 'user.register') return true;
    if (e.type === 'tx.transfer') return true;
    if (e.type === 'peer.add') return true;
    if (e.type === 'peer.ping') return true;
    if (e.type === 'peer.drop') return true;
    if (e.type === 'witness.relay') return false;
    if (e.type === 'witness.check') return false;
    return false;
}

function append(e) {
    e.id = e.id || crypto.randomBytes(12).toString('hex');
    e.ts = e.ts || Date.now();
    if (e.type === 'witness.relay' || e.type === 'witness.check') return null;
    events.push(e);
    fs.appendFileSync(JOURNAL, JSON.stringify(e) + '\n');
    return e;
}

function appendWitness(e) {
    e.id = e.id || crypto.randomBytes(12).toString('hex');
    e.ts = e.ts || Date.now();
    events.push(e);
    fs.appendFileSync(JOURNAL, JSON.stringify(e) + '\n');
    return e;
}

function load() {
    if (fs.existsSync(JOURNAL)) {
        const raw = fs.readFileSync(JOURNAL, 'utf8');
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            try { const e = JSON.parse(line); if (e && e.type) events.push(e); } catch (err) {}
        }
        return;
    }
    if (fs.existsSync(LEGACY)) {
        try {
            const old = JSON.parse(fs.readFileSync(LEGACY));
            if (old.users) for (const name in old.users) {
                const u = old.users[name];
                append({ type: 'user.register', name, salt: u.salt, hash: u.hash, ts: u.createdAt || Date.now() });
            }
            if (old.txs) for (const id in old.txs) {
                const t = old.txs[id];
                if (t.from !== null) append({ type: 'tx.transfer', id: t.id, from: t.from, to: t.to, amount: t.amount, ts: t.ts });
            }
            if (old.peers) for (const p of old.peers) append({ type: 'peer.add', url: p });
        } catch (e) {}
    }
}
load();

const seeds = [];
if (process.argv[3]) seeds.push(process.argv[3]);
if (process.env.PEERS) for (const p of process.env.PEERS.split(',')) if (p.trim()) seeds.push(p.trim());
for (const s of seeds) append({ type: 'peer.add', url: s });

function projection(now) {
    now = now || Date.now();
    const users = {};
    const txs = {};
    const peers = {};
    const peerSeen = {};
    const witnessedRelay = {};
    const witnessedCheck = {};
    const checked = {};
    const rewardEvents = [];

    for (const e of events) {
        if (e.type === 'user.register') {
            if (!users[e.name]) users[e.name] = { salt: e.salt, hash: e.hash, createdAt: e.ts };
        } else if (e.type === 'tx.transfer') {
            if (txs[e.id]) continue;
            if (!users[e.to]) continue;
            if (!users[e.from]) continue;
            if (typeof e.amount !== 'number' || !Number.isFinite(e.amount) || e.amount <= 0) continue;
            txs[e.id] = { id: e.id, from: e.from, to: e.to, amount: e.amount, ts: e.ts };
        } else if (e.type === 'peer.add' || e.type === 'peer.ping') {
            const n = normalize(e.url);
            if (!n || isSelf(n)) continue;
            if (!peers[n]) peers[n] = { url: n, addedAt: e.ts };
            peerSeen[n] = e.ts;
        } else if (e.type === 'peer.drop') {
            const n = normalize(e.url);
            if (!n) continue;
            delete peers[n];
            delete peerSeen[n];
        } else if (e.type === 'witness.relay') {
            if (!e.nonce || !e.by) continue;
            witnessedRelay[e.nonce] = { by: e.by, ts: e.ts };
        } else if (e.type === 'witness.check') {
            if (!e.nonce || !e.by || !e.txId) continue;
            witnessedCheck[e.nonce] = { by: e.by, txId: e.txId, ts: e.ts };
            checked[e.txId] = true;
        }
    }

    const balances = {};
    for (const id in txs) {
        const t = txs[id];
        if (t.from) balances[t.from] = round((balances[t.from] || 0) - t.amount);
        balances[t.to] = round((balances[t.to] || 0) + t.amount);
    }

    const minuteCounts = {};
    const from = now - WINDOW;
    for (const n in witnessedRelay) {
        const w = witnessedRelay[n];
        if (w.ts >= from && users[w.by]) minuteCounts[w.by] = (minuteCounts[w.by] || 0) + 1;
    }
    const workers = Object.keys(minuteCounts).filter(u => minuteCounts[u] >= MIN_RELAYS_PER_MINER);
    let carry = 0;
    if (workers.length >= MIN_RELAYERS) {
        const total = workers.reduce((s, u) => s + minuteCounts[u], 0);
        const pool = MINUTE_POOL + carry;
        for (const u of workers) {
            const amount = Math.floor((minuteCounts[u] / total) * pool * 1e8) / 1e8;
            if (amount <= 0) continue;
            rewardEvents.push({ to: u, amount, reason: 'relay' });
            balances[u] = round((balances[u] || 0) + amount);
        }
    } else {
        carry = MINUTE_POOL;
    }

    for (const n in witnessedCheck) {
        const w = witnessedCheck[n];
        if (!users[w.by]) continue;
        if (!txs[w.txId]) continue;
        const tx = txs[w.txId];
        if (tx.from === w.by || tx.to === w.by) continue;
        if (w.checkRewarded) continue;
        const key = 'check:' + w.txId;
        if (!witnessedCheck[key]) {
            witnessedCheck[key] = true;
            rewardEvents.push({ to: w.by, amount: TX_CHECK_BOUNTY, reason: 'check', txId: w.txId });
            balances[w.by] = round((balances[w.by] || 0) + TX_CHECK_BOUNTY);
        }
    }

    return { users, txs, balances, peers, peerSeen, witnessedRelay, witnessedCheck, checked, rewardEvents, carry, minuteCounts };
}

function checkAuth(name, password) {
    const p = projection();
    const u = p.users[name];
    if (!u) return false;
    return crypto.scryptSync(password, u.salt, 32).toString('hex') === u.hash;
}

function balance(name) {
    return projection().balances[name] || 0;
}

function livePeers(p) {
    p = p || projection();
    const now = Date.now();
    return Object.keys(p.peers).filter(x => now - (p.peerSeen[x] || 0) < PEER_TTL && !isSelf(x));
}

function makeTask(kind, txId) {
    const targets = livePeers();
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
            const incoming = [];
            for (const e of (remote.events || [])) {
                if (!e || !e.type) continue;
                if (e.type === 'witness.relay' || e.type === 'witness.check') continue;
                if (e.type === 'tx.transfer' && projection().txs[e.id]) continue;
                if (e.type === 'user.register' && projection().users[e.name]) continue;
                incoming.push(e);
            }
            let applied = 0;
            for (const e of incoming) if (append(e)) applied++;
            append({ type: 'peer.ping', url: peer });
            if (applied) console.log(`Synced ${applied} events from ${peer}`);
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
            const k = kind === 'check' ? 'witness.check' : 'witness.relay';
            appendWitness({ type: k, nonce });
            return send(res, { success: true });
        }

        if (req.method === 'GET' && p.startsWith('/api/relay/confirm/')) {
            const nonce = p.split('/').pop();
            const pr = projection();
            if (pr.witnessedRelay[nonce]) return send(res, { seen: true, kind: 'relay' });
            if (pr.witnessedCheck[nonce]) return send(res, { seen: true, kind: 'check' });
            return send(res, { seen: false });
        }

        if (req.method === 'POST' && p === '/api/register') {
            if (!rateOk(ip, 'auth')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password } = await body(req);
            if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) return send(res, { success: false, error: 'bad username' }, 400);
            if (typeof password !== 'string' || password.length < 3) return send(res, { success: false, error: 'bad password' }, 400);
            if (projection().users[username]) return send(res, { success: false, error: 'taken' }, 400);
            const salt = crypto.randomBytes(8).toString('hex');
            const e = append({ type: 'user.register', name: username, salt, hash: crypto.scryptSync(password, salt, 32).toString('hex') });
            if (!e) return send(res, { success: false, error: 'taken' }, 400);
            announce([e], SELF);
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
            const pr = projection();
            if (!pr.users[name]) return send(res, { success: false, error: 'not found' }, 404);
            return send(res, { success: true, username: name, balance: pr.balances[name] || 0 });
        }

        if (req.method === 'POST' && p === '/api/transfer') {
            if (!rateOk(ip, 'write')) return send(res, { success: false, error: 'rate limited' }, 429);
            const { username, password, to, amount } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return send(res, { success: false, error: 'bad amount' }, 400);
            const pr = projection();
            if (!pr.users[to]) return send(res, { success: false, error: 'recipient not found' }, 404);
            if ((pr.balances[username] || 0) < amount) return send(res, { success: false, error: 'insufficient funds' }, 400);
            const e = append({ type: 'tx.transfer', from: username, to, amount });
            if (!e) return send(res, { success: false, error: 'rejected' }, 400);
            announce([e], SELF);
            return send(res, { success: true, tx: e });
        }

        if (req.method === 'POST' && p === '/api/history') {
            const { username, password } = await body(req);
            if (!checkAuth(username, password)) return send(res, { success: false, error: 'wrong credentials' }, 401);
            const pr = projection();
            const list = Object.values(pr.txs)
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
                appendWitness({ type: 'witness.relay', nonce: task.nonce, by: username });
                console.log(`Relay verified: ${username} -> ${task.peer}`);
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
                const pr = projection();
                const candidates = Object.values(pr.txs).filter(t =>
                    t.from !== null && !pr.checked[t.id] && t.from !== username && t.to !== username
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
                appendWitness({ type: 'witness.check', nonce: task.nonce, by: username, txId: task.txId });
            }
            return send(res, { success: true, verified, bounty: verified ? TX_CHECK_BOUNTY : 0 });
        }

        if (req.method === 'GET' && p === '/api/state') {
            const out = events.filter(e => e.type !== 'witness.relay' && e.type !== 'witness.check');
            return send(res, { events: out, self: SELF });
        }

        if (req.method === 'POST' && p === '/api/announce') {
            const { events: incoming, origin } = await body(req);
            const out = [];
            for (const e of (incoming || [])) {
                if (!e || !e.type) continue;
                if (e.type === 'witness.relay' || e.type === 'witness.check') continue;
                if (append(e)) out.push(e);
            }
            if (out.length && origin !== SELF) announce(out, origin);
            return send(res, { success: true, applied: out.length });
        }

        if (req.method === 'POST' && p === '/api/peers') {
            const { peer } = await body(req);
            const e = append({ type: 'peer.add', url: peer });
            const pr = projection();
            return send(res, { success: true, peers: Object.keys(pr.peers) });
        }

        if (req.method === 'GET' && p === '/api/network') {
            const pr = projection();
            const now = Date.now();
            const from = now - WINDOW;
            let relays = 0, active = new Set();
            for (const n in pr.witnessedRelay) {
                const w = pr.witnessedRelay[n];
                if (w.ts >= from) { relays++; if (w.by) active.add(w.by); }
            }
            return send(res, {
                success: true,
                self: SELF,
                peers: Object.keys(pr.peers),
                livePeers: livePeers(pr),
                users: Object.keys(pr.users).length,
                transactions: Object.keys(pr.txs).length,
                minutePool: MINUTE_POOL,
                dailyBudget: DAILY_BUDGET,
                carry: pr.carry,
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

server.listen(PORT, () => {
    const pr = projection();
    console.log(`RING node on ${PORT}, peers: ${livePeers(pr).length}, minute pool: ${MINUTE_POOL.toFixed(4)}, carry: ${pr.carry.toFixed(4)}`);
    syncWithPeers();
});
