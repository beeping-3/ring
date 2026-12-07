const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) { console.log('Usage: node node.js <port> [peer-url]'); process.exit(1); }

const PEERS_FILE = path.join(__dirname, 'peers.json');
const CHAIN_FILE = path.join(__dirname, 'chain.jsonl');
const MEMPOOL_FILE = path.join(__dirname, 'mempool.json');
const DATA_FILE = path.join(__dirname, 'data.json');

const GENESIS_REWARD = 30;
const HALVING_EVERY = 100000;
const TARGET_BLOCK_TIME = 30;
const DIFFICULTY_WINDOW = 10;
const MEMORY_SIZE = 16 * 1024 * 1024;
const JUMPS = 1000;
const MAX_TX_SIZE = 200000;
const DATA_MAX = 32;
const FEE_PER_BYTE = 0.0001;
const MIN_FEE = 0.0001;

let peers = [];
let chain = [];
let mempool = [];
let dataStore = {};

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function loadJSON(file, def) {
    if (fs.existsSync(file)) {
        try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return def; }
    }
    return def;
}
function saveJSON(file, obj) {
    fs.writeFileSync(file + '.tmp', JSON.stringify(obj));
    fs.renameSync(file + '.tmp', file);
}

function loadPeers() { peers = loadJSON(PEERS_FILE, []); if (!Array.isArray(peers)) peers = []; }
function savePeers() { saveJSON(PEERS_FILE, peers); }

function loadChain() {
    chain = [];
    if (fs.existsSync(CHAIN_FILE)) {
        try {
            const lines = fs.readFileSync(CHAIN_FILE, 'utf8').split('\n');
            for (const line of lines) {
                if (line.trim()) chain.push(JSON.parse(line));
            }
        } catch (e) {
            console.error('Chain file corrupted, starting fresh');
        }
    }
    if (!chain.length) { chain = [genesisBlock()]; saveChain(); }
}
function saveChain() {
    const lines = chain.map(b => JSON.stringify(b)).join('\n');
    fs.writeFileSync(CHAIN_FILE + '.tmp', lines + '\n');
    fs.renameSync(CHAIN_FILE + '.tmp', CHAIN_FILE);
}

function loadMempool() { mempool = loadJSON(MEMPOOL_FILE, []); if (!Array.isArray(mempool)) mempool = []; }
function saveMempool() { saveJSON(MEMPOOL_FILE, mempool.map(stripTxData)); }
function loadData() { dataStore = loadJSON(DATA_FILE, {}); if (typeof dataStore !== 'object' || !dataStore) dataStore = {}; }
function saveData() { saveJSON(DATA_FILE, dataStore); }

function stripTxData(tx) {
    if (!tx || typeof tx !== 'object') return tx;
    const copy = Object.assign({}, tx);
    if (copy.data) { dataStore[copy.id] = copy.data; delete copy.data; }
    return copy;
}
function stripChainData(c) {
    return c.map(b => Object.assign({}, b, { txs: b.txs.map(stripTxData) }));
}

function blockHash(b) {
    return sha256hex(Buffer.from(
        b.index + '|' + b.prev + '|' + b.ts + '|' + b.target + '|' + b.nonce + '|' +
        b.memoryHash + '|' + JSON.stringify(b.txs) + '|' + b.fees
    ));
}
function txId(tx) {
    return sha256hex(Buffer.from(
        tx.type + '|' + (tx.from || '') + '|' + tx.to + '|' + tx.amount + '|' + (tx.nonce || '') + '|' +
        JSON.stringify(tx.inputs || []) + '|' + JSON.stringify(tx.outputs || []) + '|' + (tx.data || '')
    ));
}
function targetFromHex(hex) { return BigInt('0x' + hex); }
function hexFromTarget(t) { return t.toString(16).padStart(64, '0'); }
function targetFromDifficulty(d) {
    const max = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
    return max / d;
}
function rewardAt(index) {
    if (typeof index !== 'number' || !Number.isFinite(index) || index < 0) return 0;
    const r = GENESIS_REWARD / (1 + index / HALVING_EVERY);
    return Math.floor(r * 1e8) / 1e8;
}
function genesisBlock() {
    const tx = { type: 'coinbase', to: sha256hex(Buffer.from('genesis')), amount: GENESIS_REWARD, id: '' };
    tx.id = txId(tx);
    const b = {
        index: 0, prev: '0'.repeat(64), ts: 1700000000000,
        target: hexFromTarget(targetFromDifficulty(1n)),
        nonce: 0, memoryHash: '0'.repeat(64), fees: 0, txs: [tx], hash: ''
    };
    b.hash = blockHash(b);
    return b;
}

function memoryHashFor(index, prev, ts, target, nonce) {
    const seed = sha256(Buffer.from(index + '|' + prev + '|' + ts + '|' + target));
    const mem = Buffer.alloc(MEMORY_SIZE);
    let h = sha256(seed);
    for (let i = 0; i < MEMORY_SIZE; i += 32) { h.copy(mem, i); h = sha256(h); }
    const base = sha256(Buffer.from(String(nonce)));
    let idx = base.readUInt32BE(0) % MEMORY_SIZE;
    for (let i = 0; i < JUMPS; i++) {
        const v = mem.readUInt32BE((idx % (MEMORY_SIZE - 4)) & ~3);
        idx = (idx + v) % MEMORY_SIZE;
    }
    const val = mem.readUInt32BE((idx % (MEMORY_SIZE - 4)) & ~3);
    return sha256hex(Buffer.from(idx + '|' + val));
}

function utxoFromChain(upToIndex) {
    const utxo = new Map();
    const limit = upToIndex === undefined ? chain.length : upToIndex;
    for (let bi = 0; bi < limit; bi++) {
        for (const tx of chain[bi].txs) {
            if (tx.type === 'coinbase') {
                utxo.set(tx.id + ':0', { address: tx.to, amount: tx.amount, spent: false });
            } else {
                for (let i = 0; i < tx.outputs.length; i++) {
                    utxo.set(tx.id + ':' + i, { address: tx.outputs[i].address, amount: tx.outputs[i].amount, spent: false });
                }
                for (const inp of tx.inputs) {
                    const key = inp.tx + ':' + inp.index;
                    if (utxo.has(key)) utxo.get(key).spent = true;
                }
            }
        }
    }
    return utxo;
}

function balanceOf(address) {
    const utxo = utxoFromChain();
    let s = 0;
    for (const [, v] of utxo) if (!v.spent && v.address === address) s += v.amount;
    return Math.round(s * 1e8) / 1e8;
}

function txSize(tx) {
    return JSON.stringify(tx).length;
}

function minFeeFor(tx) {
    return Math.max(MIN_FEE, Math.round(FEE_PER_BYTE * txSize(tx) * 1e8) / 1e8);
}

function verifyTxAgainst(utxo, tx, seen) {
    if (!tx || tx.type !== 'transfer') return 'bad tx type';
    if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return 'bad tx shape';
    if (!tx.inputs.length || !tx.outputs.length) return 'empty inputs/outputs';
    if (tx.data !== undefined && tx.data !== null && tx.data !== '') {
        if (typeof tx.data !== 'string' || tx.data.length > DATA_MAX || !/^[a-zA-Z0-9]+$/.test(tx.data)) {
            return 'bad data';
        }
    }
    let inSum = 0, outSum = 0;
    for (const inp of tx.inputs) {
        const key = inp.tx + ':' + inp.index;
        if (!utxo.has(key)) return 'missing utxo ' + key;
        const u = utxo.get(key);
        if (u.spent) return 'utxo already spent ' + key;
        if (seen.has(key)) return 'double spend ' + key;
        seen.add(key);
        const phrase = inp.phrase;
        if (typeof phrase !== 'string' || phrase.length < 16) return 'bad phrase';
        if (sha256hex(Buffer.from(phrase)) !== u.address) return 'phrase mismatch ' + key;
        inSum += u.amount;
        u.spent = true;
    }
    for (const out of tx.outputs) {
        if (typeof out.address !== 'string' || out.address.length !== 64) return 'bad out address';
        if (typeof out.amount !== 'number' || !Number.isFinite(out.amount) || out.amount <= 0) return 'bad out amount';
        outSum += out.amount;
    }
    if (outSum > inSum) return 'outputs exceed inputs';
    if (txId(tx) !== tx.id) return 'bad tx id';
    const fee = Math.round((inSum - outSum) * 1e8) / 1e8;
    const need = minFeeFor(tx);
    if (fee < need) return 'fee too low, need ' + need + ' for ' + txSize(tx) + ' bytes';
    return null;
}

function verifyBlock(block, prev) {
    if (!block || typeof block.index !== 'number') return 'bad index';
    if (block.index !== prev.index + 1) return 'bad index';
    if (block.prev !== prev.hash) return 'bad prev';
    if (!/^[0-9a-f]{64}$/.test(block.target)) return 'bad target';
    if (typeof block.fees !== 'number' || block.fees < 0) return 'bad fees';
    if (!Array.isArray(block.txs) || !block.txs.length) return 'no txs';
    if (block.txs[0].type !== 'coinbase') return 'first not coinbase';
    if (block.txs[0].amount !== Math.round((rewardAt(block.index) + block.fees) * 1e8) / 1e8) return 'bad coinbase amount';
    if (block.txs[0].to.length !== 64) return 'bad coinbase address';
    const expectedMemory = memoryHashFor(block.index, block.prev, block.ts, block.target, block.nonce);
    if (expectedMemory !== block.memoryHash) return 'bad memoryHash';
    if (blockHash(block) !== block.hash) return 'bad hash';
    const h = BigInt('0x' + block.hash);
    const t = targetFromHex(block.target);
    if (h > t) return 'hash above target';
    const utxo = utxoFromChain(block.index);
    const seen = new Set();
    let fees = 0;
    for (let i = 1; i < block.txs.length; i++) {
        const tx = block.txs[i];
        const err = verifyTxAgainst(utxo, tx, seen);
        if (err) return err;
        let inSum = 0, outSum = 0;
        for (const inp of tx.inputs) {
            const key = inp.tx + ':' + inp.index;
            if (utxo.has(key)) inSum += utxo.get(key).amount;
        }
        for (const out of tx.outputs) outSum += out.amount;
        fees += (inSum - outSum);
    }
    fees = Math.round(fees * 1e8) / 1e8;
    if (fees !== block.fees) return 'fees mismatch';
    return null;
}

function validateChain(c) {
    if (!Array.isArray(c) || !c.length) return 'empty';
    if (c[0].index !== 0 || c[0].hash !== blockHash(c[0])) return 'bad genesis';
    for (let i = 1; i < c.length; i++) {
        const err = verifyBlock(c[i], c[i - 1]);
        if (err) return 'block ' + i + ': ' + err;
    }
    return null;
}

function replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length <= chain.length) return { ok: false, error: 'not longer' };
    const err = validateChain(newChain);
    if (err) return { ok: false, error: err };
    chain = newChain;
    saveChain();
    mempool = [];
    saveMempool();
    return { ok: true };
}

function nextTarget() {
    if (!chain.length) return targetFromDifficulty(1n);
    const last = chain[chain.length - 1];
    if (!last || typeof last.target !== 'string' || !/^[0-9a-f]{64}$/.test(last.target)) {
        return targetFromDifficulty(1n);
    }
    if (chain.length < DIFFICULTY_WINDOW + 1) return targetFromHex(last.target);
    const first = chain[chain.length - DIFFICULTY_WINDOW];
    if (!first || typeof first.ts !== 'number' || !Number.isFinite(first.ts) ||
        typeof last.ts !== 'number' || !Number.isFinite(last.ts)) {
        return targetFromHex(last.target);
    }
    const elapsed = last.ts - first.ts;
    const expected = TARGET_BLOCK_TIME * DIFFICULTY_WINDOW;
    const lastTarget = targetFromHex(last.target);
    if (elapsed <= 0) return lastTarget;
    let nt = lastTarget * BigInt(Math.floor(elapsed)) / BigInt(expected);
    const maxTarget = targetFromDifficulty(1n);
    if (nt > maxTarget) nt = maxTarget;
    if (nt < 1n) nt = 1n;
    return nt;
}

function selfUrl() { return 'http://localhost:' + PORT; }

async function fetchJSON(url, opts) {
    try {
        const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(5000) }, opts || {}));
        return await r.json();
    } catch (e) { return null; }
}

async function syncWithPeers() {
    for (const peer of peers.slice()) {
        try {
            const remote = await fetchJSON(peer + '/chain');
            if (remote && Array.isArray(remote.chain) && remote.chain.length > chain.length) {
                const r = replaceChain(remote.chain);
                if (r.ok) console.log(`[sync] chain replaced from ${peer}, height ${chain.length - 1}`);
                else console.log(`[sync] reject from ${peer}: ${r.error}`);
            }
            const rp = await fetchJSON(peer + '/peers');
            if (rp && Array.isArray(rp.peers)) {
                for (const p of rp.peers) if (p !== selfUrl() && !peers.includes(p)) peers.push(p);
                savePeers();
            }
        } catch (e) {}
    }
}

function broadcastBlock(block) {
    for (const peer of peers) {
        fetch(peer + '/block', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ block })
        }).catch(() => {});
    }
}

function broadcastTx(tx) {
    for (const peer of peers) {
        fetch(peer + '/tx', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tx })
        }).catch(() => {});
    }
}

function send(res, obj, code = 200) {
    res.writeHead(code, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(JSON.stringify(obj));
}

function body(req) {
    return new Promise((resolve, reject) => {
        let b = '';
        req.on('data', c => { if ((b += c).length > MAX_TX_SIZE + 500000) { reject(new Error('too large')); req.destroy(); } });
        req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        return res.end();
    }
    try {
        if (req.method === 'GET' && p === '/') {
            return send(res, { ok: true, port: PORT, height: chain.length - 1, peers: peers.length, mempool: mempool.length });
        }
        if (req.method === 'GET' && p === '/chain') return send(res, { chain: stripChainData(chain) });
        if (req.method === 'GET' && p === '/peers') return send(res, { peers });
        if (req.method === 'POST' && p === '/peers') {
            const { peer } = await body(req);
            if (typeof peer === 'string' && /^https?:\/\//.test(peer) && peer !== selfUrl() && !peers.includes(peer)) {
                peers.push(peer);
                savePeers();
            }
            return send(res, { ok: true, peers });
        }
        if (req.method === 'GET' && p === '/balance') {
            const address = u.searchParams.get('address') || '';
            return send(res, { address, balance: balanceOf(address) });
        }
        if (req.method === 'GET' && p === '/utxo') {
            const address = u.searchParams.get('address');
            const all = [];
            const utxo = utxoFromChain();
            for (const [key, v] of utxo) if (!v.spent) all.push({ key, address: v.address, amount: v.amount });
            return send(res, { utxo: address ? all.filter(x => x.address === address) : all });
        }
        if (req.method === 'GET' && p === '/tip') {
            try {
                if (!chain.length) return send(res, { ok: false, error: 'empty chain' }, 500);
                const tip = chain[chain.length - 1];
                const nt = nextTarget();
                return send(res, {
                    index: tip.index, hash: tip.hash, target: tip.target, ts: Date.now(),
                    nextTarget: hexFromTarget(nt), reward: rewardAt(tip.index + 1), height: chain.length - 1
                });
            } catch (e) {
                console.error('[tip]', e && e.stack ? e.stack : e);
                return send(res, { ok: false, error: String(e && e.message ? e.message : e) }, 500);
            }
        }
        if (req.method === 'GET' && p === '/stats') {
            try {
                const tip = chain[chain.length - 1];
                let totalEmitted = 0;
                for (const b of chain) totalEmitted += b.txs[0].amount;
                return send(res, {
                    ok: true, height: tip.index, tipHash: tip.hash,
                    target: tip.target, peers: peers.length, mempool: mempool.length,
                    totalEmitted: Math.round(totalEmitted * 1e8) / 1e8,
                    nextReward: rewardAt(tip.index + 1),
                    difficultyWindow: DIFFICULTY_WINDOW, targetBlockTime: TARGET_BLOCK_TIME,
                    feePerByte: FEE_PER_BYTE, minFee: MIN_FEE, dataMax: DATA_MAX
                });
            } catch (e) {
                console.error('[stats]', e && e.stack ? e.stack : e);
                return send(res, { ok: false, error: String(e && e.message ? e.message : e) }, 500);
            }
        }
        if (req.method === 'POST' && p === '/tx') {
            const { tx } = await body(req);
            if (!tx) return send(res, { ok: false, error: 'no tx' }, 400);
            if (mempool.find(t => t.id === tx.id)) return send(res, { ok: true, duplicate: true });
            const utxo = utxoFromChain();
            const seen = new Set();
            const err = verifyTxAgainst(utxo, tx, seen);
            if (err) return send(res, { ok: false, error: err }, 400);
            let inSum = 0, outSum = 0;
            for (const inp of tx.inputs) {
                const key = inp.tx + ':' + inp.index;
                if (utxo.has(key)) inSum += utxo.get(key).amount;
            }
            for (const out of tx.outputs) outSum += out.amount;
            const fee = Math.round((inSum - outSum) * 1e8) / 1e8;
            const stored = stripTxData(tx);
            if (tx.data) saveData();
            mempool.push(stored);
            saveMempool();
            broadcastTx(tx);
            return send(res, { ok: true, accepted: true, fee, minFee: minFeeFor(tx), size: txSize(tx) });
        }
        if (req.method === 'POST' && p === '/data') {
            const { txId: id, address } = await body(req);
            if (!id || !address) return send(res, { ok: false, error: 'bad request' }, 400);
            let target = null;
            for (const b of chain) for (const tx of b.txs) if (tx.id === id) target = tx;
            if (!target) for (const tx of mempool) if (tx.id === id) target = tx;
            if (!target) return send(res, { ok: false, error: 'not found' }, 404);
            if (target.to !== address) return send(res, { ok: false, error: 'forbidden' }, 403);
            const d = dataStore[id];
            if (!d) return send(res, { ok: false, error: 'no data' }, 404);
            return send(res, { ok: true, data: d });
        }
        if (req.method === 'POST' && p === '/block') {
            const { block } = await body(req);
            if (!block) return send(res, { ok: false, error: 'no block' }, 400);
            const tip = chain[chain.length - 1];
            const incoming = Object.assign({}, block, { txs: block.txs.map(t => {
                const copy = Object.assign({}, t);
                if (copy.data) { dataStore[copy.id] = copy.data; delete copy.data; }
                return copy;
            }) });
            if (incoming.index === tip.index + 1) {
                const err = verifyBlock(incoming, tip);
                if (err) return send(res, { ok: false, error: err }, 400);
                chain.push(incoming);
                saveData();
                saveChain();
                mempool = mempool.filter(t => !incoming.txs.some(bt => bt.id === t.id));
                saveMempool();
                console.log(`[block] ${incoming.index} ${incoming.hash.slice(0, 12)} txs=${incoming.txs.length} fees=${incoming.fees}`);
                broadcastBlock(incoming);
                return send(res, { ok: true, accepted: true });
            }
            if (incoming.index > tip.index + 1) {
                await syncWithPeers();
                const tip2 = chain[chain.length - 1];
                if (incoming.index === tip2.index + 1) {
                    const err = verifyBlock(incoming, tip2);
                    if (err) return send(res, { ok: false, error: err }, 400);
                    chain.push(incoming);
                    saveData();
                    saveChain();
                    mempool = mempool.filter(t => !incoming.txs.some(bt => bt.id === t.id));
                    saveMempool();
                    broadcastBlock(incoming);
                    return send(res, { ok: true, accepted: true });
                }
            }
            return send(res, { ok: false, error: 'stale block' }, 400);
        }
        if (req.method === 'GET' && p === '/mempool') return send(res, { mempool: mempool.map(stripTxData) });
        res.writeHead(404);
        res.end('Not found');
    } catch (e) {
        console.error('[error]', req.method, req.url, e && e.stack ? e.stack : e);
        res.writeHead(500, {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        res.end(JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }));
    }
});

loadPeers();
loadChain();
loadMempool();
loadData();
if (process.argv[3]) {
    const p = process.argv[3].replace(/\/+$/, '');
    if (p !== selfUrl() && !peers.includes(p)) { peers.push(p); savePeers(); }
}

server.listen(PORT, () => {
    console.log(`node on ${PORT}, height ${chain.length - 1}, peers ${peers.length}, mempool ${mempool.length}`);
    syncWithPeers();
    setInterval(syncWithPeers, 60000);
});
