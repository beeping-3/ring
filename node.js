const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) { console.log('Usage: node node.js <port> [peer-url]'); process.exit(1); }

const PEERS_FILE = path.join(__dirname, 'peers.json');
const CHAIN_FILE = path.join(__dirname, 'chain.jsonl');
const MEMPOOL_FILE = path.join(__dirname, 'mempool.jsonl');
const DATA_FILE = path.join(__dirname, 'data.jsonl');

const GENESIS_REWARD = 30;
const HALVING_EVERY = 100000;
const TARGET_BLOCK_TIME = 30;
const DIFFICULTY_WINDOW = 10;
const MEMORY_SIZE = 16 * 1024 * 1024;
const JUMPS = 1000;
const MAX_TX_SIZE = 200000;
const DATA_MAX = 128;
const FEE_PER_BYTE = 0.00001;
const MIN_FEE = 0.0001;
const SYNC_INTERVAL = 15000;
const FETCH_TIMEOUT = 30000;
const MAX_FUTURE_TS = 60000;
const MAX_TARGET = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');

let peers = [];
let chain = [];
let mempool = [];
let dataStore = {};

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest(); }
function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function log(...a) { console.log(new Date().toISOString(), ...a); }
function err(...a) { console.error(new Date().toISOString(), 'ERROR', ...a); }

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

function loadJSONL(file) {
    const out = [];
    if (!fs.existsSync(file)) return out;
    try {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        for (const line of lines) if (line.trim()) out.push(JSON.parse(line));
    } catch (e) { err('jsonl load error', file, e.message); }
    return out;
}

function normPeer(p) {
    if (typeof p !== 'string') return null;
    p = p.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/.test(p)) return null;
    return p;
}

function loadPeers() {
    peers = loadJSON(PEERS_FILE, []);
    if (!Array.isArray(peers)) peers = [];
    peers = peers.map(normPeer).filter(Boolean).filter(p => p !== selfUrl());
    peers = Array.from(new Set(peers));
}
function savePeers() { saveJSON(PEERS_FILE, peers); }

function loadChain() {
    chain = [];
    const lines = loadJSONL(CHAIN_FILE);
    for (const obj of lines) chain.push(obj);
    if (!chain.length) { chain = [genesisBlock()]; saveChain(); }
}
function saveChain() {
    const lines = chain.map(b => JSON.stringify(b)).join('\n');
    fs.writeFileSync(CHAIN_FILE + '.tmp', lines + '\n');
    fs.renameSync(CHAIN_FILE + '.tmp', CHAIN_FILE);
}

function loadMempool() {
    mempool = loadJSONL(MEMPOOL_FILE);
    if (!Array.isArray(mempool)) mempool = [];
}
function saveMempool() {
    if (!mempool.length) {
        if (fs.existsSync(MEMPOOL_FILE)) fs.unlinkSync(MEMPOOL_FILE);
        return;
    }
    const lines = mempool.map(t => JSON.stringify(t)).join('\n');
    fs.writeFileSync(MEMPOOL_FILE + '.tmp', lines + '\n');
    fs.renameSync(MEMPOOL_FILE + '.tmp', MEMPOOL_FILE);
}

function loadData() {
    dataStore = {};
    const lines = loadJSONL(DATA_FILE);
    for (const obj of lines) {
        if (obj && obj.id) dataStore[obj.id] = obj.data;
    }
}
function saveData() {
    const ids = Object.keys(dataStore);
    if (!ids.length) {
        if (fs.existsSync(DATA_FILE)) fs.unlinkSync(DATA_FILE);
        return;
    }
    const lines = ids.map(id => JSON.stringify({ id, data: dataStore[id] })).join('\n');
    fs.writeFileSync(DATA_FILE + '.tmp', lines + '\n');
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
}
function appendData(id, data) {
    fs.appendFileSync(DATA_FILE, JSON.stringify({ id, data }) + '\n');
    dataStore[id] = data;
}

function blockHash(b) {
    return sha256hex(Buffer.from(
        b.index + '|' + b.prev + '|' + b.ts + '|' + b.target + '|' + b.nonce + '|' +
        b.memoryHash + '|' + JSON.stringify(b.txs) + '|' + b.fees
    ));
}
function canonTx(tx) {
    const inputs = (tx.inputs || []).map(i => (i.tx || '') + ':' + i.index).join(',');
    const outputs = (tx.outputs || []).map(o => o.address + ':' + o.amount).join(',');
    return tx.type + '|' + (tx.from || '') + '|' + (tx.to || '') + '|' +
        (typeof tx.amount === 'number' ? tx.amount : '') + '|' + (tx.nonce || '') + '|' +
        inputs + '|' + outputs + '|' + (tx.data || '');
}
function txId(tx) {
    return sha256hex(Buffer.from(canonTx(tx)));
}
function targetFromHex(hex) { return BigInt('0x' + hex); }
function hexFromTarget(t) { return t.toString(16).padStart(64, '0'); }
function targetFromDifficulty(d) {
    return MAX_TARGET / d;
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

function utxoFromChain() {
    const utxo = new Map();
    for (let bi = 0; bi < chain.length; bi++) {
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

function txSize(tx) { return JSON.stringify(tx).length; }
function minFeeFor(tx) { return Math.max(MIN_FEE, Math.round(FEE_PER_BYTE * txSize(tx) * 1e8) / 1e8); }

const OTS_CHAINS = 64;
const OTS_LEN = 16;
const OTS_VAL = 16;
const SUB_LEAVES = 16;
const TOP_SUBS = 16;
const SUB_DEPTH = 4;
const TOP_DEPTH = 4;
const PROOF_HEX = (SUB_DEPTH + TOP_DEPTH) * 64;

function verifyWots(pub, sig, digest) {
    if (pub.length !== OTS_CHAINS * OTS_VAL || sig.length !== OTS_CHAINS * OTS_VAL) return false;
    for (let j = 0; j < OTS_CHAINS; j++) {
        const b = digest[j >> 1];
        const digit = (j & 1) === 0 ? b >> 4 : b & 15;
        let y = Buffer.from(sig.subarray(j * OTS_VAL, j * OTS_VAL + OTS_VAL));
        for (let k = 0; k < OTS_LEN - digit; k++) y = sha256(y).subarray(0, OTS_VAL);
        if (!y.equals(pub.subarray(j * OTS_VAL, j * OTS_VAL + OTS_VAL))) return false;
    }
    return true;
}

function merkleRootForPub(pubBuf, mproof, pubIdx) {
    if (!Number.isInteger(pubIdx) || pubIdx < 0 || pubIdx >= SUB_LEAVES * TOP_SUBS) return null;
    if (!Buffer.isBuffer(mproof) || mproof.length !== (SUB_DEPTH + TOP_DEPTH) * 32) return null;
    let h = sha256(pubBuf);
    for (let i = 0; i < SUB_DEPTH; i++) {
        const p = mproof.subarray(i * 32, i * 32 + 32);
        h = ((pubIdx >> i) & 1) === 0 ? sha256(Buffer.concat([h, p])) : sha256(Buffer.concat([p, h]));
    }
    const t = Math.floor(pubIdx / SUB_LEAVES);
    for (let i = 0; i < TOP_DEPTH; i++) {
        const p = mproof.subarray((SUB_DEPTH + i) * 32, (SUB_DEPTH + i) * 32 + 32);
        h = ((t >> i) & 1) === 0 ? sha256(Buffer.concat([h, p])) : sha256(Buffer.concat([p, h]));
    }
    return h;
}

function validData(data) {
    if (data === undefined || data === null || data === '') return true;
    if (typeof data !== 'string') return false;
    if ([...data].length > DATA_MAX) return false;
    if (/[\x00-\x1F\x7F]/.test(data)) return false;
    return true;
}

function verifyTxAgainst(utxo, tx, seen) {
    if (!tx || tx.type !== 'transfer') return 'bad tx type';
    if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return 'bad tx shape';
    if (!tx.inputs.length || !tx.outputs.length) return 'empty inputs/outputs';
    if (!validData(tx.data)) return 'bad data';
    if (typeof tx.pub !== 'string' || !/^[0-9a-f]{2048}$/.test(tx.pub)) return 'bad pub';
    if (typeof tx.sig !== 'string' || !/^[0-9a-f]{2048}$/.test(tx.sig)) return 'bad sig';
    if (typeof tx.mproof !== 'string' || !/^[0-9a-f]{512}$/.test(tx.mproof)) return 'bad merkle proof';
    if (!Number.isInteger(tx.pubIdx)) return 'bad pub index';
    let inSum = 0, outSum = 0;
    let addr = null;
    for (const inp of tx.inputs) {
        if (!inp || typeof inp.tx !== 'string' || !Number.isInteger(inp.index)) return 'bad input';
        const key = inp.tx + ':' + inp.index;
        if (!utxo.has(key)) return 'missing utxo ' + key;
        const u = utxo.get(key);
        if (u.spent) return 'utxo already spent ' + key;
        if (seen.has(key)) return 'double spend ' + key;
        seen.add(key);
        if (addr === null) addr = u.address;
        else if (u.address !== addr) return 'mixed input addresses';
        inSum += u.amount;
        u.spent = true;
    }
    for (const out of tx.outputs) {
        if (typeof out.address !== 'string' || out.address.length !== 64) return 'bad out address';
        if (typeof out.amount !== 'number' || !Number.isFinite(out.amount) || out.amount <= 0) return 'bad out amount';
        outSum += out.amount;
    }
    if (outSum > inSum) return 'outputs exceed inputs';

    const pubBuf = Buffer.from(tx.pub, 'hex');
    const root = merkleRootForPub(pubBuf, Buffer.from(tx.mproof, 'hex'), tx.pubIdx);
    if (root === null || sha256hex(root) !== addr) return 'pub mismatch';
    const digest = sha256(Buffer.from(canonTx(tx)));
    if (!verifyWots(pubBuf, Buffer.from(tx.sig, 'hex'), digest)) return 'bad signature';

    if (txId(tx) !== tx.id) return 'bad tx id';

    const fee = Math.round((inSum - outSum) * 1e8) / 1e8;
    const need = minFeeFor(tx);
    if (fee < need) return 'fee too low, need ' + need + ' for ' + txSize(tx) + ' bytes';
    return null;
}

function verifyBlock(block, prev, utxo) {
    if (!block || typeof block.index !== 'number') return 'bad index';
    if (block.index !== prev.index + 1) return 'bad index';
    if (block.prev !== prev.hash) return 'bad prev';
    if (typeof block.ts !== 'number' || !Number.isFinite(block.ts)) return 'bad ts';
    if (block.ts <= prev.ts) return 'ts not increasing';
    if (block.ts > Date.now() + MAX_FUTURE_TS) return 'ts in the future';
    if (!/^[0-9a-f]{64}$/.test(block.target)) return 'bad target';
    if (typeof block.fees !== 'number' || block.fees < 0) return 'bad fees';
    if (!Array.isArray(block.txs) || !block.txs.length) return 'no txs';
    const cb = block.txs[0];
    if (!cb || cb.type !== 'coinbase') return 'first not coinbase';
    if (typeof cb.to !== 'string' || cb.to.length !== 64) return 'bad coinbase address';
    if (typeof cb.amount !== 'number' || cb.amount !== Math.round((rewardAt(block.index) + block.fees) * 1e8) / 1e8) return 'bad coinbase amount';
    if (txId(cb) !== cb.id) return 'bad coinbase id';
    const expectedMemory = memoryHashFor(block.index, block.prev, block.ts, block.target, block.nonce);
    if (expectedMemory !== block.memoryHash) return 'bad memoryHash';
    if (blockHash(block) !== block.hash) return 'bad hash';
    const h = BigInt('0x' + block.hash);
    const t = targetFromHex(block.target);
    if (h > t) return 'hash above target';
    const localUtxo = new Map();
    for (const [k, v] of utxo) localUtxo.set(k, { address: v.address, amount: v.amount, spent: v.spent });
    const seen = new Set();
    let fees = 0;
    for (let i = 1; i < block.txs.length; i++) {
        const tx = block.txs[i];
        const e = verifyTxAgainst(localUtxo, tx, seen);
        if (e) return e;
        let inSum = 0, outSum = 0;
        for (const inp of tx.inputs) {
            const key = inp.tx + ':' + inp.index;
            if (localUtxo.has(key)) inSum += localUtxo.get(key).amount;
        }
        for (const out of tx.outputs) outSum += out.amount;
        fees += (inSum - outSum);
    }
    fees = Math.round(fees * 1e8) / 1e8;
    if (fees !== block.fees) return 'fees mismatch';
    for (const [k, v] of localUtxo) utxo.set(k, v);
    return null;
}

function validateChain(c) {
    if (!Array.isArray(c) || !c.length) return 'empty';
    if (c[0].index !== 0 || c[0].hash !== blockHash(c[0])) return 'bad genesis';
    let utxo = new Map();
    utxo.set(c[0].txs[0].id + ':0', { address: c[0].txs[0].to, amount: c[0].txs[0].amount, spent: false });
    for (let i = 1; i < c.length; i++) {
        const e = verifyBlock(c[i], c[i - 1], utxo);
        if (e) return 'block ' + i + ': ' + e;
    }
    return null;
}

function replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length <= chain.length) return { ok: false, error: 'not longer' };
    const e = validateChain(newChain);
    if (e) return { ok: false, error: e };
    chain = newChain;
    saveChain();
    mempool = [];
    saveMempool();
    return { ok: true };
}

function nextTarget() {
    if (!chain.length) return targetFromDifficulty(1n);
    const last = chain[chain.length - 1];
    if (!last || typeof last.target !== 'string' || !/^[0-9a-f]{64}$/.test(last.target)) return targetFromDifficulty(1n);
    if (chain.length < DIFFICULTY_WINDOW + 1) return targetFromHex(last.target);
    const first = chain[chain.length - DIFFICULTY_WINDOW];
    if (!first || typeof first.ts !== 'number' || !Number.isFinite(first.ts) ||
        typeof last.ts !== 'number' || !Number.isFinite(last.ts)) return targetFromHex(last.target);
    const elapsed = last.ts - first.ts;
    const expected = (DIFFICULTY_WINDOW - 1) * TARGET_BLOCK_TIME * 1000;
    const lastTarget = targetFromHex(last.target);
    if (elapsed <= 0) return lastTarget;
    let nt = lastTarget * BigInt(Math.floor(elapsed)) / BigInt(expected);
    if (nt > MAX_TARGET) nt = MAX_TARGET;
    if (nt < 1n) nt = 1n;
    return nt;
}

function selfUrl() { return 'http://localhost:' + PORT; }

async function fetchJSON(url, opts) {
    try {
        const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(FETCH_TIMEOUT) }, opts || {}));
        return await r.json();
    } catch (e) { return null; }
}

async function syncWithPeers() {
    for (const peer of peers.slice()) {
        try {
            const remote = await fetchJSON(peer + '/chain');
            if (!remote || !Array.isArray(remote.chain)) { err('sync', peer, 'no chain'); continue; }
            if (remote.chain.length <= chain.length) continue;
            log('sync', peer, 'remote height', remote.chain.length - 1, 'local', chain.length - 1, 'validating...');
            const r = replaceChain(remote.chain);
            if (r.ok) log('sync', peer, 'chain replaced, height', chain.length - 1);
            else err('sync', peer, 'rejected:', r.error);
        } catch (e) { err('sync', peer, 'exception:', e.message); }
        try {
            const rp = await fetchJSON(peer + '/peers');
            if (rp && Array.isArray(rp.peers)) {
                let changed = false;
                for (const p of rp.peers) {
                    const n = normPeer(p);
                    if (n && n !== selfUrl() && !peers.includes(n)) { peers.push(n); changed = true; }
                }
                if (changed) savePeers();
            }
        } catch (e) {}
    }
}

function broadcastBlock(block) {
    for (const peer of peers) {
        fetch(peer + '/block', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ block }), signal: AbortSignal.timeout(FETCH_TIMEOUT)
        }).then(r => r.json()).then(r => {
            if (r && r.ok) log('broadcast block', block.index, '->', peer, 'accepted');
            else log('broadcast block', block.index, '->', peer, 'rejected:', r ? r.error : 'no response');
        }).catch(e => log('broadcast block', block.index, '->', peer, 'failed:', e.message));
    }
}

function broadcastTx(tx) {
    for (const peer of peers) {
        fetch(peer + '/tx', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tx }), signal: AbortSignal.timeout(FETCH_TIMEOUT)
        }).then(r => r.json()).then(r => {
            if (r && r.ok) log('broadcast tx', tx.id.slice(0, 12), '->', peer, 'accepted');
        }).catch(e => {});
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

function acceptBlock(incoming) {
    const tip = chain[chain.length - 1];
    if (incoming.index !== tip.index + 1) return { ok: false, error: 'stale or out of order' };
    const utxo = utxoFromChain();
    const e = verifyBlock(incoming, tip, utxo);
    if (e) { log('block rejected', incoming.index, e); return { ok: false, error: e }; }
    chain.push(incoming);
    saveChain();
    mempool = mempool.filter(t => !incoming.txs.some(bt => bt.id === t.id));
    saveMempool();
    for (const t of incoming.txs) if (t.data && !dataStore[t.id]) appendData(t.id, t.data);
    log('block accepted', incoming.index, incoming.hash.slice(0, 12), 'txs', incoming.txs.length, 'fees', incoming.fees);
    broadcastBlock(incoming);
    return { ok: true };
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
        if (req.method === 'GET' && p === '/chain') return send(res, { chain });
        if (req.method === 'GET' && p === '/peers') return send(res, { peers });
        if (req.method === 'POST' && p === '/peers') {
            const { peer } = await body(req);
            const n = normPeer(peer);
            if (n && n !== selfUrl() && !peers.includes(n)) {
                peers.push(n);
                savePeers();
                log('peer added', n);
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
                err('tip', e.message);
                return send(res, { ok: false, error: String(e.message || e) }, 500);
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
                err('stats', e.message);
                return send(res, { ok: false, error: String(e.message || e) }, 500);
            }
        }
        if (req.method === 'POST' && p === '/tx') {
            const { tx } = await body(req);
            if (!tx) return send(res, { ok: false, error: 'no tx' }, 400);
            if (mempool.find(t => t.id === tx.id)) return send(res, { ok: true, duplicate: true });
            const utxo = utxoFromChain();
            for (const t of mempool) {
                if (!t || !Array.isArray(t.inputs)) continue;
                for (const inp of t.inputs) {
                    const key = inp.tx + ':' + inp.index;
                    if (utxo.has(key)) utxo.get(key).spent = true;
                }
            }
            const seen = new Set();
            const e = verifyTxAgainst(utxo, tx, seen);
            if (e) { log('tx rejected', tx.id ? tx.id.slice(0, 12) : '?', e); return send(res, { ok: false, error: e }, 400); }
            let inSum = 0, outSum = 0;
            for (const inp of tx.inputs) {
                const key = inp.tx + ':' + inp.index;
                if (utxo.has(key)) inSum += utxo.get(key).amount;
            }
            for (const out of tx.outputs) outSum += out.amount;
            const fee = Math.round((inSum - outSum) * 1e8) / 1e8;

            if (tx.data) appendData(tx.id, tx.data);
            mempool.push(tx);
            saveMempool();
            log('tx accepted', tx.id.slice(0, 12), 'fee', fee, 'size', txSize(tx));
            broadcastTx(tx);
            return send(res, { ok: true, accepted: true, fee, minFee: minFeeFor(tx), size: txSize(tx), id: tx.id });
        }
        if (req.method === 'POST' && p === '/data') {
            const { txId: id, address } = await body(req);
            if (!id || !address) return send(res, { ok: false, error: 'bad request' }, 400);
            let target = null;
            for (const b of chain) for (const tx of b.txs) if (tx.id === id) target = tx;
            if (!target) for (const tx of mempool) if (tx.id === id) target = tx;
            if (!target) return send(res, { ok: false, error: 'not found' }, 404);
            if (target.type === 'coinbase') {
                if (target.to !== address) return send(res, { ok: false, error: 'forbidden' }, 403);
            } else {
                const owns = (target.outputs || []).some(o => o.address === address);
                if (!owns) return send(res, { ok: false, error: 'forbidden' }, 403);
            }
            const d = dataStore[id];
            if (!d) return send(res, { ok: false, error: 'no data' }, 404);
            return send(res, { ok: true, data: d });
        }
        if (req.method === 'POST' && p === '/block') {
            const { block } = await body(req);
            if (!block) return send(res, { ok: false, error: 'no block' }, 400);
            const tip = chain[chain.length - 1];
            if (block.index === tip.index + 1) {
                const r = acceptBlock(block);
                return send(res, r, r.ok ? 200 : 400);
            }
            if (block.index > tip.index + 1) {
                log('block out of order', block.index, 'local tip', tip.index, 'syncing...');
                await syncWithPeers();
                const tip2 = chain[chain.length - 1];
                if (block.index === tip2.index + 1) {
                    const r = acceptBlock(block);
                    return send(res, r, r.ok ? 200 : 400);
                }
            }
            log('block stale', block.index, 'local tip', chain[chain.length - 1].index);
            return send(res, { ok: false, error: 'stale block' }, 400);
        }
        if (req.method === 'GET' && p === '/mempool') return send(res, { mempool });
        res.writeHead(404);
        res.end('Not found');
    } catch (e) {
        err(req.method, req.url, e && e.stack ? e.stack : e);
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
    const n = normPeer(process.argv[3]);
    if (n && n !== selfUrl() && !peers.includes(n)) { peers.push(n); savePeers(); log('bootstrap peer', n); }
}

server.listen(PORT, () => {
    log('node on', PORT, 'height', chain.length - 1, 'peers', peers.length, 'mempool', mempool.length);
    syncWithPeers();
    setInterval(syncWithPeers, SYNC_INTERVAL);
});
