const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.argv[2], 10);
if (!PORT) { console.log('Usage: node node.js <port> [peer-url]'); process.exit(1); }

const PEERS_FILE = path.join(__dirname, 'peers.json');
const CHAIN_FILE = path.join(__dirname, 'chain.json');
const MEMPOOL_FILE = path.join(__dirname, 'mempool.json');

const GENESIS_REWARD = 50;
const HALVING_EVERY = 100000;
const TARGET_BLOCK_TIME = 30;
const DIFFICULTY_WINDOW = 10;
const MEMORY_SIZE = 16 * 1024 * 1024;
const JUMPS = 1000;
const MAX_TX_SIZE = 200000;

let peers = [];
let chain = [];
let mempool = [];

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
    chain = loadJSON(CHAIN_FILE, []);
    if (!Array.isArray(chain) || !chain.length) { chain = [genesisBlock()]; saveChain(); }
}
function saveChain() { saveJSON(CHAIN_FILE, chain); }
function loadMempool() { mempool = loadJSON(MEMPOOL_FILE, []); if (!Array.isArray(mempool)) mempool = []; }
function saveMempool() { saveJSON(MEMPOOL_FILE, mempool); }

function blockHash(b) {
    return sha256hex(Buffer.from(
        b.index + '|' + b.prev + '|' + b.ts + '|' + b.target + '|' + b.nonce + '|' +
        b.memoryHash + '|' + JSON.stringify(b.txs) + '|' + b.fees
    ));
}
function txId(tx) {
    return sha256hex(Buffer.from(
        tx.type + '|' + (tx.from || '') + '|' + tx.to + '|' + tx.amount + '|' + (tx.nonce || '') + '|' +
        JSON.stringify(tx.inputs || []) + '|' + JSON.stringify(tx.outputs || [])
    ));
}
function targetFromHex(hex) { return BigInt('0x' + hex); }
function hexFromTarget(t) { return t.toString(16).padStart(64, '0'); }
function targetFromDifficulty(d) {
    const max = BigInt('0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff');
    return max / d;
}
function rewardAt(index) {
    const halvings = Math.floor(index / HALVING_EVERY);
    return Math.floor((GENESIS_REWARD / Math.pow(2, halvings)) * 1e8) / 1e8;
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

function unspentFor(address) {
    const utxo = utxoFromChain();
    const out = [];
    for (const [key, v] of utxo) if (!v.spent && v.address === address) out.push({ key, amount: v.amount });
    return out;
}

function verifyTxAgainst(utxo, tx, seen) {
    if (!tx || tx.type !== 'transfer') return 'bad tx type';
    if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return 'bad tx shape';
    if (!tx.inputs.length || !tx.outputs.length) return 'empty inputs/outputs';
    let inSum = 0, outSum = 0;
    for (const inp of tx.inputs) {
        const key = inp.tx + ':' + inp.index;
        if (!utxo.has(key)) return 'missing utxo ' + key;
        const u = utxo.get(key);
        if (u.spent) return 'utxo already spent ' + key;
        if (seen.has(key)) return 'double spend in tx/block ' + key;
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
    if (block.txs[0].amount !== rewardAt(block.index) + block.fees) return 'bad coinbase amount';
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
        for (const inp of tx.inputs) inSum += utxo.get(inp.tx + ':' + inp.index) ? 0 : 0;
        for (const inp of tx.inputs) {
            const k = inp.tx + ':' + inp.index;
            if (!seen.has('sum:' + k)) { seen.add('sum:' + k); }
        }
        for (const inp of tx.inputs) {
            const prevUtxo = utxoFromChain(block.index);
        }
        let s = 0, o = 0;
        for (const inp of tx.inputs) {
            const key = inp.tx + ':' + inp.index;
            const found = utxoFromChain(block.index).get(key);
        }
        for (const out of tx.outputs) o += out.amount;
        for (const inp of tx.inputs) {
            const key = inp.tx + ':' + inp.index;
            const u = utxoFromChain(block.index).get(key);
        }
        let ins = 0;
        for (const inp of tx.inputs) {
            const key = inp.tx + ':' + inp.index;
            const u = utxoFromChain(block.index).get(key);
        }
        const snapshot = utxoFromChain(block.index);
        let totalIn = 0;
        for (const inp of tx.inputs) totalIn += snapshot.get(inp.tx + ':' + inp.index).amount;
        let totalOut = 0;
        for (const out of tx.outputs) totalOut += out.amount;
        fees += totalIn - totalOut;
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
    if (chain.length < DIFFICULTY_WINDOW + 1) return targetFromHex(chain[chain.length - 1].target);
    const first = chain[chain.length - DIFFICULTY_WINDOW];
    const last = chain[chain.length - 1];
    const elapsed = last.ts - first.ts;
    const expected = TARGET_BLOCK_TIME * DIFFICULTY_WINDOW;
    const lastTarget = targetFromHex(last.target);
    if (elapsed <= 0) return lastTarget;
    let nt = lastTarget * BigInt(elapsed) / BigInt(expected);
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

function serveFile(res, name, type) {
    fs.readFile(path.join(__dirname, name), (err, c) => {
        if (err) { res.writeHead(404); res.end('Not found'); }
        else { res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' }); res.end(c); }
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
        if (p === '/' || p === '/wallet.html') return serveFile(res, 'wallet.html', 'text/html; charset=utf-8');
        if (p === '/earner.html') return serveFile(res, 'earner.html', 'text/html; charset=utf-8');

        if (req.method === 'GET' && p === '/') {
            return send(res, { ok: true, port: PORT, height: chain.length - 1, peers: peers.length, mempool: mempool.length });
        }
        if (req.method === 'GET' && p === '/chain') return send(res, { chain });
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
            const tip = chain[chain.length - 1];
            const nt = nextTarget();
            return send(res, {
                index: tip.index, hash: tip.hash, target: tip.target,
                nextTarget: hexFromTarget(nt), reward: rewardAt(tip.index + 1), height: chain.length - 1
            });
        }
        if (req.method === 'GET' && p === '/stats') {
            const tip = chain[chain.length - 1];
            let totalEmitted = 0;
            for (const b of chain) totalEmitted += b.txs[0].amount;
            return send(res, {
                ok: true, height: tip.index, tipHash: tip.hash,
                target: tip.target, peers: peers.length, mempool: mempool.length,
                totalEmitted: Math.round(totalEmitted * 1e8) / 1e8,
                nextReward: rewardAt(tip.index + 1),
                difficultyWindow: DIFFICULTY_WINDOW, targetBlockTime: TARGET_BLOCK_TIME
            });
        }
        if (req.method === 'POST' && p === '/tx') {
            const { tx } = await body(req);
            if (!tx) return send(res, { ok: false, error: 'no tx' }, 400);
            if (mempool.find(t => t.id === tx.id)) return send(res, { ok: true, duplicate: true });
            const utxo = utxoFromChain();
            const seen = new Set();
            const err = verifyTxAgainst(utxo, tx, seen);
            if (err) return send(res, { ok: false, error: err }, 400);
            mempool.push(tx);
            saveMempool();
            broadcastTx(tx);
            return send(res, { ok: true, accepted: true });
        }
        if (req.method === 'POST' && p === '/block') {
            const { block } = await body(req);
            if (!block) return send(res, { ok: false, error: 'no block' }, 400);
            const tip = chain[chain.length - 1];
            if (block.index === tip.index + 1) {
                const err = verifyBlock(block, tip);
                if (err) return send(res, { ok: false, error: err }, 400);
                chain.push(block);
                saveChain();
                mempool = mempool.filter(t => !block.txs.some(bt => bt.id === t.id));
                saveMempool();
                console.log(`[block] ${block.index} ${block.hash.slice(0, 12)} txs=${block.txs.length} fees=${block.fees}`);
                broadcastBlock(block);
                return send(res, { ok: true, accepted: true });
            }
            if (block.index > tip.index + 1) {
                await syncWithPeers();
                const tip2 = chain[chain.length - 1];
                if (block.index === tip2.index + 1) {
                    const err = verifyBlock(block, tip2);
                    if (err) return send(res, { ok: false, error: err }, 400);
                    chain.push(block);
                    saveChain();
                    mempool = mempool.filter(t => !block.txs.some(bt => bt.id === t.id));
                    saveMempool();
                    broadcastBlock(block);
                    return send(res, { ok: true, accepted: true });
                }
            }
            return send(res, { ok: false, error: 'stale block' }, 400);
        }
        if (req.method === 'GET' && p === '/mempool') return send(res, { mempool });
        res.writeHead(404);
        res.end('Not found');
    } catch (e) {
        console.error(e);
        res.writeHead(500);
        res.end('Internal Server Error');
    }
});

loadPeers();
loadChain();
loadMempool();
if (process.argv[3]) {
    const p = process.argv[3].replace(/\/+$/, '');
    if (p !== selfUrl() && !peers.includes(p)) { peers.push(p); savePeers(); }
}

server.listen(PORT, () => {
    console.log(`node on ${PORT}, height ${chain.length - 1}, peers ${peers.length}, mempool ${mempool.length}`);
    syncWithPeers();
    setInterval(syncWithPeers, 60000);
});
