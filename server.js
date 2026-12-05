const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.argv[2] || process.env.PORT;
if (!PORT) {
    console.error('Usage: node server.js <port>');
    process.exit(1);
}

const PUBLIC_URL = process.env.PUBLIC_URL || `http://localhost:${PORT}`;
const DATA_FILE = path.join(__dirname, 'ring_data.json');
const DIFFICULTY = 4;
const MAX_TXS_PER_BLOCK = 10;
const INITIAL_REWARD = 50;
const HALVING_INTERVAL = 100;
const HEARTBEAT_INTERVAL = 300000;
const HEARTBEAT_REWARD = 1;
const VALIDATOR_BONUS_SHARE = 0.1;
const SYNC_INTERVAL = 30000;
const RATE_LIMITS = { transfer: 10, mine: 40, wallet: 5, stake: 10, peers: 10 };
const RATE_WINDOW = 60000;

let data = { wallets: {}, mempool: [], chain: [], stakes: {}, peers: [] };

if (fs.existsSync(DATA_FILE)) {
    try {
        const parsed = JSON.parse(fs.readFileSync(DATA_FILE));
        if (parsed && parsed.chain && parsed.chain.length > 0) {
            data = parsed;
            if (!data.stakes) data.stakes = {};
            if (!data.peers) data.peers = [];
        }
    } catch (e) {
        console.error('Data file corrupted, starting fresh');
    }
}

if (process.env.PEERS) {
    for (const p of process.env.PEERS.split(',')) {
        const url = p.trim().replace(/\/+$/, '');
        if (url && url !== PUBLIC_URL && !data.peers.includes(url)) data.peers.push(url);
    }
    persist();
}

function blockHash(block) {
    return crypto.createHash('sha256')
        .update(block.index + String(block.timestamp) + block.prevHash + JSON.stringify(block.txs) + (block.miner || '') + String(block.reward) + String(block.nonce))
        .digest('hex');
}

function makeGenesis() {
    const block = {
        index: 0,
        timestamp: Date.now(),
        prevHash: '0'.repeat(64),
        txs: [],
        miner: null,
        reward: 0,
        nonce: 0
    };
    block.hash = blockHash(block);
    return block;
}

if (data.chain.length === 0) {
    data.chain.push(makeGenesis());
    persist();
}

function persist() {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function getTip() {
    return data.chain[data.chain.length - 1];
}

function blockReward(index) {
    const halvings = Math.floor(index / HALVING_INTERVAL);
    return Math.max(Math.floor(INITIAL_REWARD / Math.pow(2, halvings)), 1);
}

function getBalance(address) {
    let balance = 0;
    for (const block of data.chain) {
        if (block.miner === address) {
            balance += block.reward;
        }
        for (const tx of block.txs) {
            if (tx.from === address) balance -= tx.amount;
            if (tx.to === address) balance += tx.amount;
        }
    }
    return balance;
}

function getStake(address) {
    return data.stakes[address] || 0;
}

function getPendingOutgoing(address) {
    let pending = 0;
    for (const tx of data.mempool) {
        if (tx.from === address) pending += tx.amount;
    }
    return pending;
}

function getAvailable(address) {
    return getBalance(address) - getPendingOutgoing(address) - getStake(address);
}

function deriveKeys(privateKey) {
    const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
    const address = 'RING' + publicKey.substring(0, 32);
    return { publicKey, address };
}

function makeRewardTx(to, amount, reason) {
    const tx = {
        id: crypto.randomBytes(16).toString('hex'),
        from: null,
        to,
        amount,
        timestamp: Date.now(),
        reason
    };
    tx.hash = crypto.createHash('sha256')
        .update(tx.id + String(tx.from) + tx.to + String(tx.amount) + String(tx.timestamp) + reason)
        .digest('hex');
    return tx;
}

function pickValidator(blockHashHex) {
    const stakers = Object.keys(data.stakes).filter(a => data.stakes[a] > 0);
    if (stakers.length === 0) return null;
    const totalStake = stakers.reduce((s, a) => s + data.stakes[a], 0);
    const seed = parseInt(blockHashHex.substring(0, 12), 16) % totalStake;
    let acc = 0;
    for (const a of stakers) {
        acc += data.stakes[a];
        if (seed < acc) return a;
    }
    return stakers[stakers.length - 1];
}

function validateBlock(block, prevBlock) {
    if (block.index !== prevBlock.index + 1) return false;
    if (block.prevHash !== prevBlock.hash) return false;
    if (blockHash(block) !== block.hash) return false;
    if (block.reward !== blockReward(block.index)) return false;
    if (!block.miner || typeof block.nonce !== 'number') return false;
    const proof = crypto.createHash('sha256').update(prevBlock.hash + block.miner + String(block.nonce)).digest('hex');
    if (!proof.startsWith('0'.repeat(DIFFICULTY))) return false;
    return true;
}

function validateChain(chain) {
    if (!Array.isArray(chain) || chain.length === 0) return false;
    const genesis = chain[0];
    if (genesis.index !== 0 || genesis.prevHash !== '0'.repeat(64)) return false;
    if (blockHash(genesis) !== genesis.hash) return false;
    for (let i = 1; i < chain.length; i++) {
        if (!validateBlock(chain[i], chain[i - 1])) return false;
    }
    return true;
}

function appendBlock(block) {
    const tip = getTip();
    if (!validateBlock(block, tip)) return false;
    data.chain.push(block);
    const blockTxIds = new Set(block.txs.map(t => t.id));
    data.mempool = data.mempool.filter(t => !blockTxIds.has(t.id));
    persist();
    return true;
}

function broadcastBlock(block) {
    for (const peer of data.peers) {
        fetch(peer + '/api/announce/block', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ block, origin: PUBLIC_URL })
        }).catch(() => {});
    }
}

const peerHealth = new Map();

async function syncWithPeers() {
    if (data.peers.length === 0) return;
    for (const peer of data.peers) {
        try {
            const res = await fetch(peer + '/api/chain', { signal: AbortSignal.timeout(5000) });
            const result = await res.json();
            peerHealth.set(peer, { ok: true, lastSeen: Date.now(), fails: 0 });
            if (result.chain && result.chain.length > data.chain.length && validateChain(result.chain)) {
                data.chain = result.chain;
                const blockTxIds = new Set(data.chain.flatMap(b => b.txs.map(t => t.id)));
                data.mempool = data.mempool.filter(t => !blockTxIds.has(t.id));
                persist();
                console.log(`Synced from ${peer}, new height ${data.chain.length - 1}`);
            }
            if (result.peers) {
                for (const p of result.peers) {
                    if (p !== PUBLIC_URL && !data.peers.includes(p)) data.peers.push(p);
                }
            }
        } catch (e) {
            const h = peerHealth.get(peer) || { fails: 0 };
            h.ok = false;
            h.fails = (h.fails || 0) + 1;
            h.lastSeen = Date.now();
            peerHealth.set(peer, h);
            if (h.fails >= 3) {
                console.log(`Removing dead peer ${peer}`);
                data.peers = data.peers.filter(p => p !== peer);
                peerHealth.delete(peer);
                persist();
            }
        }
    }
}

setInterval(syncWithPeers, SYNC_INTERVAL);

function sendJSON(res, obj, status = 200) {
    res.writeHead(status, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end(JSON.stringify(obj));
}

function serveFile(res, filePath, contentType) {
    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404);
            res.end('Not found');
        } else {
            res.writeHead(200, {
                'Content-Type': contentType,
                'Access-Control-Allow-Origin': '*'
            });
            res.end(content);
        }
    });
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > 2000000) {
                reject(new Error('Body too large'));
                req.destroy();
                return;
            }
            body += chunk;
        });
        req.on('end', () => {
            try {
                resolve(JSON.parse(body));
            } catch (e) {
                reject(e);
            }
        });
        req.on('error', reject);
    });
}

const rateMap = new Map();
function rateLimit(ip, type) {
    const now = Date.now();
    const entry = rateMap.get(ip) || {};
    entry[type] = (entry[type] || []).filter(t => now - t < RATE_WINDOW);
    if (entry[type].length >= RATE_LIMITS[type]) return false;
    entry[type].push(now);
    rateMap.set(ip, entry);
    return true;
}

const announcedBlocks = new Set();

const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    const pathname = parsedUrl.pathname;
    const method = req.method;
    const ip = req.socket.remoteAddress || 'unknown';

    if (method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        return res.end();
    }

    try {
        if (pathname === '/' || pathname === '/wallet.html') {
            return serveFile(res, path.join(__dirname, 'wallet.html'), 'text/html');
        }
        if (pathname === '/earner.html') {
            return serveFile(res, path.join(__dirname, 'earner.html'), 'text/html');
        }

        if (method === 'POST' && pathname === '/api/peers') {
            const body = await parseBody(req);
            const added = [];
            const candidates = Array.isArray(body.peers) ? body.peers : [body.peer];
            for (const p of candidates) {
                if (typeof p !== 'string') continue;
                const url = p.trim().replace(/\/+$/, '');
                if (url && url !== PUBLIC_URL && !data.peers.includes(url) && /^https?:\/\//.test(url)) {
                    data.peers.push(url);
                    added.push(url);
                }
            }
            if (added.length > 0) persist();
            return sendJSON(res, { success: true, peers: data.peers, added });
        }

        if (method === 'GET' && pathname === '/api/peers') {
            return sendJSON(res, { peers: data.peers, self: PUBLIC_URL });
        }

        if (method === 'POST' && pathname === '/api/announce/block') {
            const body = await parseBody(req);
            const block = body.block;
            if (!block || typeof block !== 'object') {
                return sendJSON(res, { success: false, error: 'Invalid block' }, 400);
            }
            if (announcedBlocks.has(block.hash)) {
                return sendJSON(res, { success: true, duplicate: true });
            }
            announcedBlocks.add(block.hash);
            if (announcedBlocks.size > 5000) announcedBlocks.clear();

            if (block.index <= getTip().index) {
                return sendJSON(res, { success: true, stale: true });
            }
            if (!appendBlock(block)) {
                return sendJSON(res, { success: false, error: 'Block rejected by validation' }, 400);
            }
            console.log(`Accepted announced block #${block.index} from network`);
            for (const peer of data.peers) {
                if (peer === body.origin) continue;
                fetch(peer + '/api/announce/block', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ block, origin: PUBLIC_URL })
                }).catch(() => {});
            }
            return sendJSON(res, { success: true });
        }

        if (method === 'POST' && pathname === '/api/wallet/create') {
            if (!rateLimit(ip, 'wallet')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const privateKey = crypto.randomBytes(32).toString('hex');
            const { publicKey, address } = deriveKeys(privateKey);
            if (!data.wallets[address]) {
                data.wallets[address] = { publicKey, createdAt: Date.now() };
                persist();
            }
            return sendJSON(res, { success: true, wallet: { address, privateKey, publicKey } });
        }

        if (method === 'POST' && pathname === '/api/wallet/import') {
            if (!rateLimit(ip, 'wallet')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const body = await parseBody(req);
            if (!body.privateKey || typeof body.privateKey !== 'string') {
                return sendJSON(res, { success: false, error: 'Invalid private key' }, 400);
            }
            const { publicKey, address } = deriveKeys(body.privateKey);
            if (!data.wallets[address]) {
                data.wallets[address] = { publicKey, createdAt: Date.now() };
                persist();
            }
            return sendJSON(res, { success: true, wallet: { address, privateKey: body.privateKey, publicKey } });
        }

        if (method === 'GET' && pathname.startsWith('/api/balance/')) {
            const address = decodeURIComponent(pathname.split('/').pop());
            return sendJSON(res, {
                balance: getBalance(address),
                stake: getStake(address),
                pendingOut: getPendingOutgoing(address),
                available: getAvailable(address)
            });
        }

        if (method === 'POST' && pathname === '/api/transfer') {
            if (!rateLimit(ip, 'transfer')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const body = await parseBody(req);
            const { from, to, amount, privateKey } = body;

            if (!data.wallets[from]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            if (!to || typeof to !== 'string' || to === from) {
                return sendJSON(res, { success: false, error: 'Invalid recipient' }, 400);
            }
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
                return sendJSON(res, { success: false, error: 'Invalid amount' }, 400);
            }
            const { publicKey } = deriveKeys(privateKey);
            if (publicKey !== data.wallets[from].publicKey) {
                return sendJSON(res, { success: false, error: 'Invalid private key' }, 401);
            }
            if (getAvailable(from) < amount) {
                return sendJSON(res, { success: false, error: 'Insufficient available balance' }, 400);
            }

            const tx = {
                id: crypto.randomBytes(16).toString('hex'),
                from,
                to,
                amount,
                timestamp: Date.now()
            };
            tx.hash = crypto.createHash('sha256')
                .update(tx.id + tx.from + tx.to + String(tx.amount) + String(tx.timestamp))
                .digest('hex');

            data.mempool.push(tx);
            persist();

            return sendJSON(res, { success: true, transaction: tx, status: 'pending, will be included in the next mined block' });
        }

        if (method === 'POST' && pathname === '/api/stake') {
            if (!rateLimit(ip, 'stake')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const body = await parseBody(req);
            const { address, amount, privateKey } = body;

            if (!data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
                return sendJSON(res, { success: false, error: 'Invalid amount' }, 400);
            }
            const { publicKey } = deriveKeys(privateKey);
            if (publicKey !== data.wallets[address].publicKey) {
                return sendJSON(res, { success: false, error: 'Invalid private key' }, 401);
            }
            if (getAvailable(address) < amount) {
                return sendJSON(res, { success: false, error: 'Insufficient available balance' }, 400);
            }

            data.stakes[address] = (data.stakes[address] || 0) + amount;
            if (!data.wallets[address].validatorSince) {
                data.wallets[address].validatorSince = Date.now();
            }
            persist();

            return sendJSON(res, { success: true, stake: data.stakes[address], available: getAvailable(address) });
        }

        if (method === 'POST' && pathname === '/api/unstake') {
            if (!rateLimit(ip, 'stake')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const body = await parseBody(req);
            const { address, amount, privateKey } = body;

            if (!data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            const { publicKey } = deriveKeys(privateKey);
            if (publicKey !== data.wallets[address].publicKey) {
                return sendJSON(res, { success: false, error: 'Invalid private key' }, 401);
            }
            const stake = getStake(address);
            if (stake <= 0) {
                return sendJSON(res, { success: false, error: 'Nothing staked' }, 400);
            }
            const toRelease = (typeof amount === 'number' && Number.isFinite(amount)) ? Math.min(amount, stake) : stake;

            data.stakes[address] = stake - toRelease;
            if (data.stakes[address] === 0) {
                delete data.stakes[address];
                delete data.wallets[address].validatorSince;
            }
            persist();

            return sendJSON(res, { success: true, released: toRelease, stake: getStake(address) });
        }

        if (method === 'POST' && pathname === '/api/heartbeat') {
            const body = await parseBody(req);
            const { address } = body;

            if (!address || !data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            if (getStake(address) <= 0) {
                return sendJSON(res, { success: false, error: 'Not a validator, stake first' }, 403);
            }
            const now = Date.now();
            const last = data.wallets[address].lastHeartbeat || 0;
            if (now - last < HEARTBEAT_INTERVAL) {
                return sendJSON(res, {
                    success: false,
                    error: 'Too soon, next heartbeat in ' + Math.ceil((HEARTBEAT_INTERVAL - (now - last)) / 1000) + 's'
                }, 429);
            }

            data.wallets[address].lastHeartbeat = now;
            const tx = makeRewardTx(address, HEARTBEAT_REWARD, 'heartbeat');
            data.mempool.push(tx);
            persist();

            return sendJSON(res, { success: true, reward: HEARTBEAT_REWARD, transaction: tx, status: 'reward confirmed when next block is mined' });
        }

        if (method === 'POST' && pathname === '/api/mine/start') {
            const body = await parseBody(req);
            if (!body.address || !data.wallets[body.address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            const tip = getTip();
            return sendJSON(res, {
                success: true,
                lastHash: tip.hash,
                lastIndex: tip.index,
                difficulty: DIFFICULTY,
                reward: blockReward(tip.index + 1),
                pendingTxCount: data.mempool.length,
                validators: Object.keys(data.stakes).length
            });
        }

        if (method === 'POST' && pathname === '/api/mine/submit') {
            if (!rateLimit(ip, 'mine')) {
                return sendJSON(res, { success: false, error: 'Rate limit exceeded' }, 429);
            }
            const body = await parseBody(req);
            const { address, nonce, lastHash } = body;

            if (!address || !data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' }, 404);
            }
            if (typeof nonce !== 'number' || !Number.isFinite(nonce)) {
                return sendJSON(res, { success: false, error: 'Invalid nonce' }, 400);
            }

            const tip = getTip();
            if (lastHash !== tip.hash) {
                return sendJSON(res, { success: false, error: 'Stale block, chain moved on' }, 409);
            }

            const proof = crypto.createHash('sha256').update(lastHash + address + String(nonce)).digest('hex');
            if (!proof.startsWith('0'.repeat(DIFFICULTY))) {
                return sendJSON(res, { success: false, error: 'Invalid proof of work' }, 400);
            }

            const txs = data.mempool.slice(0, MAX_TXS_PER_BLOCK);
            const reward = blockReward(tip.index + 1);

            const validator = pickValidator(blockHash(proof));
            let validatorBonus = 0;
            if (validator) {
                validatorBonus = Math.floor(reward * VALIDATOR_BONUS_SHARE);
                if (validatorBonus > 0) {
                    txs.push(makeRewardTx(validator, validatorBonus, 'validator_bonus'));
                }
            }

            const block = {
                index: tip.index + 1,
                timestamp: Date.now(),
                prevHash: tip.hash,
                txs,
                miner: address,
                reward,
                nonce
            };
            block.hash = blockHash(block);

            data.chain.push(block);
            data.mempool = data.mempool.slice(txs.length);
            persist();

            broadcastBlock(block);

            return sendJSON(res, {
                success: true,
                block,
                reward,
                validator,
                validatorBonus,
                newBalance: getBalance(address),
                log: `Block #${block.index} mined, ${txs.length} txs included` + (validator ? `, validator bonus ${validatorBonus} to ${validator.substring(0, 12)}...` : '')
            });
        }

        if (method === 'GET' && pathname === '/api/chain') {
            return sendJSON(res, { chain: data.chain, mempool: data.mempool, peers: data.peers });
        }

        if (method === 'GET' && pathname === '/api/validators') {
            const validators = Object.keys(data.stakes).map(a => ({
                address: a,
                stake: data.stakes[a],
                lastHeartbeat: data.wallets[a].lastHeartbeat || null
            }));
            return sendJSON(res, { validators, totalStake: validators.reduce((s, v) => s + v.stake, 0) });
        }

        if (method === 'GET' && pathname === '/api/network/stats') {
            const tip = getTip();
            return sendJSON(res, {
                totalWallets: Object.keys(data.wallets).length,
                pendingTransactions: data.mempool.length,
                blockHeight: tip.index,
                difficulty: DIFFICULTY,
                nextReward: blockReward(tip.index + 1),
                totalStake: Object.values(data.stakes).reduce((s, v) => s + v, 0),
                self: PUBLIC_URL,
                peers: data.peers.length,
                peersHealth: data.peers.map(p => {
                    const h = peerHealth.get(p);
                    return { url: p, alive: h ? h.ok : null, fails: h ? h.fails : 0 };
                }),
                lastBlock: tip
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
    console.log(`Ring node running on port ${PORT}, public url: ${PUBLIC_URL}, peers: ${data.peers.length}`);
});
