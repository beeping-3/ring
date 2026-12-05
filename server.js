const net = require('net');
const fs = require('fs');
const crypto = require('crypto');

const TARGET_BLOCK_MS = 30000;
const DIFFICULTY_WINDOW = 60;
const REWARD_WINDOW = 100;
const TOTAL_SUPPLY_PER_WINDOW = 3000;
const MIN_DIFFICULTY = 3;
const MAX_DIFFICULTY = 8;
const MAX_OUTBOUND = 16;
const MAX_MSG = 1024 * 1024;
const PEER_TIMEOUT = 10000;
const PEER_DISCOVERY_INTERVAL = 30000;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function txHash(tx) {
  return sha256(JSON.stringify({ inputs: tx.inputs, outputs: tx.outputs }));
}

function blockHash(b) {
  const rewardStr = Number(b.reward).toFixed(3);
  return sha256(
    b.index + b.parentHash +
    JSON.stringify(b.transactions || []) +
    b.coinbase + (b.coinbaseLock || '') +
    rewardStr + b.difficulty + (b.timestamp || 0) + b.nonce
  );
}

function roundReward(x) {
  return Math.round(x * 1000) / 1000;
}

class Blockchain {
  constructor() {
    this.chain = [];
    this.mempool = [];
    this.utxo = new Map();
    this.lockCommits = new Map();
    this.lockRegistry = new Map();
    this.createGenesis();
  }

  calculateReward() {
    if (this.chain.length < 2) return roundReward(TOTAL_SUPPLY_PER_WINDOW / 100);
    const window = this.chain.slice(-REWARD_WINDOW);
    if (window.length === 0) return roundReward(TOTAL_SUPPLY_PER_WINDOW / 100);
    const miners = new Set(window.map(b => b.coinbase)).size;
    const perBlock = TOTAL_SUPPLY_PER_WINDOW / REWARD_WINDOW;
    const share = perBlock / Math.max(1, miners);
    return roundReward(Math.max(0.001, share));
  }

  nextDifficulty() {
    if (this.chain.length < 2) return MIN_DIFFICULTY;
    const latest = this.chain[this.chain.length - 1];
    if (this.chain.length < 10) return latest.difficulty;
    const window = this.chain.slice(-DIFFICULTY_WINDOW);
    if (window.length < 10) return latest.difficulty;
    const times = window.map(b => b.timestamp || 0).filter(t => t > 0).sort((a, b) => a - b);
    if (times.length < 10) return latest.difficulty;
    const totalTime = times[times.length - 1] - times[0];
    const avgTime = totalTime / (times.length - 1);
    if (avgTime <= 0) return latest.difficulty;
    const ratio = TARGET_BLOCK_MS / avgTime;
    const adjustment = Math.log2(ratio) * 0.5;
    let diff = Math.round(latest.difficulty + adjustment);
    return Math.max(MIN_DIFFICULTY, Math.min(MAX_DIFFICULTY, diff));
  }

  createGenesis() {
    let nonce = 0;
    let hash = '';
    const difficulty = MIN_DIFFICULTY;
    const reward = roundReward(TOTAL_SUPPLY_PER_WINDOW / 100);
    while (!hash.startsWith('0'.repeat(difficulty))) {
      hash = sha256('0genesis' + Number(reward).toFixed(3) + difficulty + nonce);
      nonce++;
    }
    this.chain.push({
      index: 0, hash, nonce: nonce - 1,
      parentHash: '0'.repeat(64), transactions: [],
      coinbase: null, coinbaseLock: null,
      reward, difficulty, timestamp: Date.now()
    });
  }

  getLatest() { return this.chain[this.chain.length - 1]; }

  isSpentInMempool(key) {
    for (const t of this.mempool)
      for (const i of t.inputs)
        if (i.txHash + ':' + i.index === key) return true;
    return false;
  }

  addTx(tx) {
    if (!tx || typeof tx.hash !== 'string') return false;
    if (tx.hash !== txHash(tx)) { console.log('addTx: bad tx hash'); return false; }
    if (this.mempool.some(t => t.hash === tx.hash)) { console.log('addTx: already in mempool'); return false; }
    let totalIn = 0, totalOut = 0;
    const seen = new Set();
    for (const i of tx.inputs) {
      const k = i.txHash + ':' + i.index;
      if (!this.utxo.has(k)) { console.log('addTx: no utxo ' + k); return false; }
      if (this.isSpentInMempool(k)) { console.log('addTx: spent in mempool ' + k); return false; }
      if (seen.has(k)) { console.log('addTx: duplicate input ' + k); return false; }
      seen.add(k);
      const u = this.utxo.get(k);
      if (u.amount !== i.amount) { console.log('addTx: bad amount ' + k + ' ' + u.amount + ' vs ' + i.amount); return false; }
      if (sha256(i.secret) !== u.lock) { console.log('addTx: bad secret ' + k); return false; }
      totalIn += i.amount;
    }
    for (const o of tx.outputs) {
      if (typeof o.amount !== 'number' || o.amount <= 0) { console.log('addTx: bad output amount'); return false; }
      if (typeof o.lock !== 'string' || o.lock.length !== 64) { console.log('addTx: bad output lock'); return false; }
      totalOut += o.amount;
    }
    if (Math.abs(totalIn - totalOut) > 0.0001) { console.log('addTx: sum mismatch ' + totalIn + ' vs ' + totalOut); return false; }
    this.mempool.push(tx);
    return true;
  }

  applyBlock(block) {
    const latest = this.getLatest();
    if (block.parentHash !== latest.hash) { console.log('applyBlock: bad parent'); return false; }
    if (block.index !== latest.index + 1) { console.log('applyBlock: bad index'); return false; }
    if (block.reward !== this.calculateReward()) { console.log('applyBlock: bad reward ' + block.reward + ' vs ' + this.calculateReward()); return false; }
    if (block.difficulty !== this.nextDifficulty()) { console.log('applyBlock: bad difficulty ' + block.difficulty + ' vs ' + this.nextDifficulty()); return false; }
    if (blockHash(block) !== block.hash) { console.log('applyBlock: bad hash'); return false; }
    if (!block.hash.startsWith('0'.repeat(block.difficulty))) { console.log('applyBlock: bad pow'); return false; }

    const usedInBlock = new Set();
    const txHashes = new Set();
    for (const tx of block.transactions || []) {
      if (tx.hash !== txHash(tx)) return false;
      if (txHashes.has(tx.hash)) return false;
      txHashes.add(tx.hash);
      let totalIn = 0, totalOut = 0;
      for (const i of tx.inputs) {
        const k = i.txHash + ':' + i.index;
        if (!this.utxo.has(k)) return false;
        if (usedInBlock.has(k)) return false;
        if (this.isSpentInMempool(k) && !this.mempool.some(t => t.hash === tx.hash)) return false;
        usedInBlock.add(k);
        const u = this.utxo.get(k);
        if (u.amount !== i.amount) return false;
        if (sha256(i.secret) !== u.lock) return false;
        totalIn += i.amount;
      }
      for (const o of tx.outputs) {
        if (typeof o.amount !== 'number' || o.amount <= 0) return false;
        totalOut += o.amount;
      }
      if (Math.abs(totalIn - totalOut) > 0.0001) return false;
    }

    this.chain.push(block);
    for (const tx of block.transactions || []) {
      for (const i of tx.inputs) this.utxo.delete(i.txHash + ':' + i.index);
      tx.outputs.forEach((o, idx) => this.utxo.set(tx.hash + ':' + idx, {
        address: o.address, amount: o.amount, lock: o.lock
      }));
    }
    const cbLock = (block.coinbaseLock && block.coinbaseLock.length === 64)
      ? block.coinbaseLock : sha256('cb:' + block.hash);
    this.utxo.set('cb:' + block.hash + ':0', {
      address: block.coinbase, amount: block.reward, lock: cbLock
    });
    const applied = new Set((block.transactions || []).map(t => t.hash));
    this.mempool = this.mempool.filter(t => !applied.has(t.hash));
    return true;
  }

  validateChain(chain) {
    if (!Array.isArray(chain) || chain.length < 1) return false;
    const g = chain[0];
    if (g.index !== 0 || g.parentHash !== '0'.repeat(64)) return false;
    if (!g.hash.startsWith('0'.repeat(g.difficulty))) return false;
    const tmpUtxo = new Map();
    const tmpWindow = [];
    for (let i = 1; i < chain.length; i++) {
      const b = chain[i];
      const prev = chain[i - 1];
      if (b.index !== prev.index + 1) return false;
      if (b.parentHash !== prev.hash) return false;
      if (blockHash(b) !== b.hash) return false;
      if (!b.hash.startsWith('0'.repeat(b.difficulty))) return false;
      tmpWindow.push(b);
      const recent = tmpWindow.slice(-REWARD_WINDOW);
      const miners = new Set(recent.map(x => x.coinbase)).size;
      const expectedReward = roundReward(Math.max(0.001, (TOTAL_SUPPLY_PER_WINDOW / REWARD_WINDOW) / Math.max(1, miners)));
      if (b.reward !== expectedReward) return false;
      const used = new Set();
      for (const tx of b.transactions || []) {
        if (tx.hash !== txHash(tx)) return false;
        let totalIn = 0, totalOut = 0;
        for (const inp of tx.inputs) {
          const k = inp.txHash + ':' + inp.index;
          if (!tmpUtxo.has(k) || used.has(k)) return false;
          used.add(k);
          const u = tmpUtxo.get(k);
          if (u.amount !== inp.amount) return false;
          if (sha256(inp.secret) !== u.lock) return false;
          totalIn += inp.amount;
        }
        for (const o of tx.outputs) {
          if (typeof o.amount !== 'number' || o.amount <= 0) return false;
          totalOut += o.amount;
        }
        if (Math.abs(totalIn - totalOut) > 0.0001) return false;
      }
      for (const tx of b.transactions || []) {
        for (const inp of tx.inputs) tmpUtxo.delete(inp.txHash + ':' + inp.index);
        tx.outputs.forEach((o, idx) => tmpUtxo.set(tx.hash + ':' + idx, {
          address: o.address, amount: o.amount, lock: o.lock
        }));
      }
      const cbLock = (b.coinbaseLock && b.coinbaseLock.length === 64)
        ? b.coinbaseLock : sha256('cb:' + b.hash);
      tmpUtxo.set('cb:' + b.hash + ':0', {
        address: b.coinbase, amount: b.reward, lock: cbLock
      });
    }
    return true;
  }

  replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length <= this.chain.length) return false;
    if (!this.validateChain(newChain)) return false;
    this.chain = newChain;
    this.mempool = [];
    this.rebuildUtxo();
    return true;
  }

  rebuildUtxo() {
    this.utxo = new Map();
    for (let i = 1; i < this.chain.length; i++) {
      const b = this.chain[i];
      for (const tx of b.transactions || []) {
        for (const input of tx.inputs) this.utxo.delete(input.txHash + ':' + input.index);
        tx.outputs.forEach((o, idx) => this.utxo.set(tx.hash + ':' + idx, {
          address: o.address, amount: o.amount, lock: o.lock
        }));
      }
      const cbLock = (b.coinbaseLock && b.coinbaseLock.length === 64)
        ? b.coinbaseLock : sha256('cb:' + b.hash);
      this.utxo.set('cb:' + b.hash + ':0', {
        address: b.coinbase, amount: b.reward, lock: cbLock
      });
    }
  }

  listUtxo(address) {
    const out = [];
    for (const [k, v] of this.utxo) {
      if (v.address !== address) continue;
      if (this.isSpentInMempool(k)) continue;
      const sep = k.lastIndexOf(':');
      out.push({
        txHash: k.substring(0, sep),
        index: parseInt(k.substring(sep + 1)),
        amount: v.amount, lock: v.lock
      });
    }
    return out;
  }

  balance(address) {
    let b = 0;
    for (const [, v] of this.utxo) if (v.address === address) b += v.amount;
    return Math.round(b * 1000) / 1000;
  }
}

const bc = new Blockchain();
const PEERS = process.argv.slice(3).filter(a => a.includes(':'));
const PORT = parseInt(process.argv[2] || '3001');
const sockets = new Set();
const peers = new Map();

if (fs.existsSync('./data.json')) {
  try {
    const d = JSON.parse(fs.readFileSync('./data.json'));
    if (Array.isArray(d.chain) && d.chain.length > 0 && bc.validateChain(d.chain)) {
      bc.chain = d.chain;
      bc.rebuildUtxo();
      console.log('Loaded ' + bc.chain.length + ' blocks');
    }
  } catch (e) {}
}
if (fs.existsSync('./lockreg.json')) {
  try {
    const arr = JSON.parse(fs.readFileSync('./lockreg.json'));
    if (Array.isArray(arr)) for (const [k, v] of arr) bc.lockRegistry.set(k, v);
  } catch (e) {}
}

function save() {
  fs.writeFileSync('./data.json', JSON.stringify({ chain: bc.chain }));
  fs.writeFileSync('./lockreg.json', JSON.stringify(Array.from(bc.lockRegistry.entries())));
}

function send(sock, msg) {
  if (sock.destroyed) return;
  try { sock.write(JSON.stringify(msg) + '\n'); } catch (e) {}
}

function broadcast(msg, except) {
  for (const s of sockets) if (s !== except && !s.destroyed) send(s, msg);
}

function miningStartPayload() {
  const l = bc.getLatest();
  return {
    type: 'MINING_START',
    lastIndex: l.index, lastHash: l.hash,
    reward: bc.calculateReward(),
    difficulty: bc.nextDifficulty(),
    timestamp: Date.now()
  };
}

function setupSocket(socket) {
  if (sockets.has(socket)) return;
  sockets.add(socket);
  let buf = '';
  socket.on('data', data => {
    buf += data.toString();
    if (buf.length > MAX_MSG) { socket.destroy(); return; }
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      try { handle(socket, JSON.parse(line)); } catch (e) {}
    }
  });
  socket.on('error', () => sockets.delete(socket));
  socket.on('close', () => sockets.delete(socket));
}

function handle(socket, msg) {
  if (!msg || typeof msg.type !== 'string') return;
  switch (msg.type) {
    case 'QUERY_CHAIN':
      send(socket, { type: 'CHAIN', chain: bc.chain });
      send(socket, { type: 'MEMPOOL', txs: bc.mempool });
      send(socket, miningStartPayload());
      break;
    case 'QUERY_UTXO':
      send(socket, { type: 'UTXO', utxos: bc.listUtxo(msg.address) });
      break;
    case 'QUERY_BALANCE':
      send(socket, { type: 'BALANCE', balance: bc.balance(msg.address) });
      break;
    case 'COMMIT_LOCK':
      if (typeof msg.commitment !== 'string' || msg.commitment.length !== 64) {
        send(socket, { type: 'ERR', reason: 'bad commitment' }); break;
      }
      if (typeof msg.address !== 'string' || !msg.address) {
        send(socket, { type: 'ERR', reason: 'bad address' }); break;
      }
      if (bc.lockCommits.has(msg.address) && bc.lockCommits.get(msg.address).commitment !== msg.commitment) {
        send(socket, { type: 'ERR', reason: 'already committed' }); break;
      }
      bc.lockCommits.set(msg.address, { commitment: msg.commitment });
      send(socket, { type: 'COMMIT_OK', address: msg.address });
      break;
    case 'REVEAL_LOCK':
      if (typeof msg.address !== 'string' || !msg.address) {
        send(socket, { type: 'ERR', reason: 'bad address' }); break;
      }
      if (typeof msg.secret !== 'string' || msg.secret.length < 32) {
        send(socket, { type: 'ERR', reason: 'bad secret' }); break;
      }
      if (typeof msg.salt !== 'string' || msg.salt.length < 16) {
        send(socket, { type: 'ERR', reason: 'bad salt' }); break;
      }
      const commit = bc.lockCommits.get(msg.address);
      if (!commit) { send(socket, { type: 'ERR', reason: 'no commit' }); break; }
      const expected = sha256(msg.secret + ':' + msg.address + ':' + msg.salt);
      if (expected !== commit.commitment) {
        send(socket, { type: 'ERR', reason: 'bad reveal' }); break;
      }
      const newLock = sha256(msg.secret);
      bc.lockRegistry.set(msg.address, newLock);
      bc.lockCommits.delete(msg.address);
      save();
      broadcast({ type: 'LOCK_REG', address: msg.address, lock: newLock }, socket);
      send(socket, { type: 'LOCK_OK', lock: newLock });
      break;
    case 'LOCK_REG':
      if (typeof msg.address === 'string' && typeof msg.lock === 'string' && msg.lock.length === 64) {
        if (bc.lockRegistry.get(msg.address) !== msg.lock) {
          bc.lockRegistry.set(msg.address, msg.lock);
          save();
          broadcast({ type: 'LOCK_REG', address: msg.address, lock: msg.lock }, socket);
        }
      }
      break;
    case 'QUERY_LOCK': {
      const l = bc.lockRegistry.get(msg.address);
      if (!l) { send(socket, { type: 'ERR', reason: 'no lock' }); break; }
      send(socket, { type: 'LOCK', lock: l });
      break;
    }
    case 'QUERY_LOCKS':
      send(socket, { type: 'LOCKS', locks: Array.from(bc.lockRegistry.entries()) });
      break;
    case 'LOCKS':
      if (Array.isArray(msg.locks)) {
        let changed = false;
        for (const [addr, lock] of msg.locks) {
          if (typeof addr === 'string' && typeof lock === 'string' && lock.length === 64) {
            if (bc.lockRegistry.get(addr) !== lock) {
              bc.lockRegistry.set(addr, lock);
              changed = true;
            }
          }
        }
        if (changed) save();
      }
      break;
    case 'CHAIN':
      if (bc.replaceChain(msg.chain)) {
        save();
        broadcast({ type: 'CHAIN', chain: bc.chain }, socket);
        broadcast(miningStartPayload());
      }
      break;
    case 'QUERY_PEERS':
      send(socket, { type: 'PEERS', peers: Array.from(peers.keys()) });
      break;
    case 'PEERS':
      if (Array.isArray(msg.peers)) for (const a of msg.peers) connectPeer(a);
      break;
    case 'TX':
      if (bc.addTx(msg.tx)) {
        broadcast({ type: 'TX', tx: msg.tx }, socket);
        send(socket, { type: 'OK' });
      } else {
        send(socket, { type: 'ERR', reason: 'invalid tx' });
      }
      break;
    case 'BLOCK':
      if (bc.applyBlock(msg.block)) {
        save();
        broadcast({ type: 'BLOCK', block: msg.block }, socket);
        broadcast(miningStartPayload());
        send(socket, { type: 'OK' });
      } else {
        send(socket, { type: 'ERR', reason: 'invalid block' });
        send(socket, { type: 'CHAIN', chain: bc.chain });
        send(socket, miningStartPayload());
      }
      break;
  }
}

function connectPeer(addr) {
  if (!addr || peers.has(addr) || peers.size >= MAX_OUTBOUND) return;
  const idx = addr.lastIndexOf(':');
  if (idx < 1) return;
  const host = addr.substring(0, idx);
  const port = parseInt(addr.substring(idx + 1));
  if (!host || !Number.isInteger(port)) return;
  if (host === '0.0.0.0') return;
  const socket = net.connect(port, host, () => {
    peers.set(addr, socket);
    setupSocket(socket);
    send(socket, { type: 'QUERY_PEERS' });
    send(socket, { type: 'QUERY_CHAIN' });
    send(socket, { type: 'QUERY_LOCKS' });
  });
  socket.setTimeout(PEER_TIMEOUT);
  socket.on('error', () => peers.delete(addr));
  socket.on('timeout', () => { socket.destroy(); peers.delete(addr); });
  socket.on('close', () => peers.delete(addr));
}

const server = net.createServer(socket => setupSocket(socket));
server.listen(PORT, '0.0.0.0', () => {
  console.log('Node listening on ' + PORT);
});

setInterval(() => {
  for (const s of sockets) if (!s.destroyed) send(s, { type: 'QUERY_PEERS' });
}, PEER_DISCOVERY_INTERVAL);

PEERS.forEach(addr => connectPeer(addr));
