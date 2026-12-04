const net = require('net');
const fs = require('fs');
const crypto = require('crypto');

const DIFFICULTY = 4;
const REWARD = 30;
const MAX_PEERS = 8;
const DATA_FILE = './data.json';
const LOCK_FILE = './lockreg.json';
const PEER_TIMEOUT = 10000;
const MAX_MSG = 1024 * 1024;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function txHash(tx) {
  return sha256(JSON.stringify({ inputs: tx.inputs, outputs: tx.outputs }));
}

function blockHash(b) {
  return sha256(b.index + b.parentHash + JSON.stringify(b.transactions) + b.coinbase + b.nonce);
}

function utxoKey(txHash, index) {
  return txHash + ':' + index;
}

class Blockchain {
  constructor() {
    this.chain = [];
    this.mempool = [];
    this.utxo = new Map();
    this.usedLocks = new Set();
    this.createGenesis();
  }

  createGenesis() {
    let nonce = 0;
    let hash = '';
    const parent = '0'.repeat(64);
    while (!hash.startsWith('0'.repeat(DIFFICULTY))) {
      hash = sha256('0' + parent + nonce);
      nonce++;
    }
    this.chain.push({
      index: 0,
      parentHash: parent,
      transactions: [],
      coinbase: null,
      nonce: nonce - 1,
      hash
    });
  }

  getLatest() {
    return this.chain[this.chain.length - 1];
  }

  addTx(tx) {
    if (!tx || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) return false;
    if (tx.inputs.length === 0 || tx.outputs.length === 0) return false;
    if (tx.hash !== txHash(tx)) return false;
    if (this.mempool.some(t => t.hash === tx.hash)) return false;

    let totalIn = 0;
    const seenLocks = new Set();
    for (const i of tx.inputs) {
      if (!Number.isInteger(i.index) || i.index < 0) return false;
      if (typeof i.secret !== 'string' || i.secret.length < 32) return false;
      const k = utxoKey(i.txHash, i.index);
      if (!this.utxo.has(k)) return false;
      const u = this.utxo.get(k);
      if (u.amount !== i.amount) return false;
      if (this.usedLocks.has(u.lock)) return false;
      if (seenLocks.has(u.lock)) return false;
      seenLocks.add(u.lock);
      if (sha256(i.secret) !== u.lock) return false;
      totalIn += i.amount;
    }

    let totalOut = 0;
    for (const o of tx.outputs) {
      if (!Number.isInteger(o.amount) || o.amount <= 0) return false;
      if (typeof o.address !== 'string' || !o.address) return false;
      if (typeof o.lock !== 'string' || o.lock.length !== 64) return false;
      totalOut += o.amount;
    }
    if (totalIn !== totalOut) return false;

    seenLocks.forEach(l => this.usedLocks.add(l));
    this.mempool.push(tx);
    return true;
  }

  applyBlock(block) {
    const latest = this.getLatest();
    if (block.parentHash !== latest.hash) return false;
    if (block.index !== latest.index + 1) return false;
    if (typeof block.nonce !== 'number') return false;
    if (typeof block.coinbase !== 'string' || !block.coinbase) return false;
    if (!Array.isArray(block.transactions)) return false;

    const h = blockHash(block);
    if (h !== block.hash) return false;
    if (!h.startsWith('0'.repeat(DIFFICULTY))) return false;

    const txHashes = new Set();
    const usedInputs = new Set();
    const localLocks = new Set();
    for (const tx of block.transactions) {
      if (tx.hash !== txHash(tx)) return false;
      if (txHashes.has(tx.hash)) return false;
      txHashes.add(tx.hash);
      let totalIn = 0, totalOut = 0;
      for (const i of tx.inputs) {
        const k = utxoKey(i.txHash, i.index);
        if (!this.utxo.has(k)) return false;
        if (usedInputs.has(k)) return false;
        usedInputs.add(k);
        const u = this.utxo.get(k);
        if (u.amount !== i.amount) return false;
        if (this.usedLocks.has(u.lock) || localLocks.has(u.lock)) return false;
        localLocks.add(u.lock);
        if (sha256(i.secret) !== u.lock) return false;
        totalIn += i.amount;
      }
      for (const o of tx.outputs) {
        if (!Number.isInteger(o.amount) || o.amount <= 0) return false;
        if (typeof o.lock !== 'string' || o.lock.length !== 64) return false;
        totalOut += o.amount;
      }
      if (totalIn !== totalOut) return false;
    }

    this.chain.push(block);
    for (const tx of block.transactions) {
      for (const i of tx.inputs) {
        const k = utxoKey(i.txHash, i.index);
        const u = this.utxo.get(k);
        this.usedLocks.add(u.lock);
        this.utxo.delete(k);
      }
      tx.outputs.forEach((o, idx) => this.utxo.set(utxoKey(tx.hash, idx), {
        address: o.address, amount: o.amount, lock: o.lock
      }));
    }
    const cbLock = sha256('cb:' + block.hash);
    this.utxo.set(utxoKey('cb:' + block.hash, 0), {
      address: block.coinbase, amount: REWARD, lock: cbLock
    });

    const applied = new Set(block.transactions.map(t => t.hash));
    this.mempool = this.mempool.filter(t => !applied.has(t.hash));
    return true;
  }

  validateChain(chain) {
    if (!Array.isArray(chain) || chain.length < 1) return false;
    const g = chain[0];
    if (g.index !== 0 || g.parentHash !== '0'.repeat(64)) return false;
    if (!g.hash.startsWith('0'.repeat(DIFFICULTY))) return false;
    const tmpUtxo = new Map();
    const usedLocks = new Set();
    for (let i = 1; i < chain.length; i++) {
      const b = chain[i];
      const prev = chain[i - 1];
      if (b.index !== prev.index + 1) return false;
      if (b.parentHash !== prev.hash) return false;
      if (blockHash(b) !== b.hash) return false;
      if (!b.hash.startsWith('0'.repeat(DIFFICULTY))) return false;
      const used = new Set();
      for (const tx of b.transactions) {
        if (tx.hash !== txHash(tx)) return false;
        let totalIn = 0, totalOut = 0;
        for (const inp of tx.inputs) {
          const k = utxoKey(inp.txHash, inp.index);
          if (!tmpUtxo.has(k) || used.has(k)) return false;
          used.add(k);
          const u = tmpUtxo.get(k);
          if (u.amount !== inp.amount) return false;
          if (usedLocks.has(u.lock)) return false;
          if (sha256(inp.secret) !== u.lock) return false;
          totalIn += inp.amount;
        }
        for (const o of tx.outputs) {
          if (!Number.isInteger(o.amount) || o.amount <= 0) return false;
          totalOut += o.amount;
        }
        if (totalIn !== totalOut) return false;
      }
      for (const tx of b.transactions) {
        for (const inp of tx.inputs) {
          const k = utxoKey(inp.txHash, inp.index);
          const u = tmpUtxo.get(k);
          usedLocks.add(u.lock);
          tmpUtxo.delete(k);
        }
        tx.outputs.forEach((o, idx) => tmpUtxo.set(utxoKey(tx.hash, idx), {
          address: o.address, amount: o.amount, lock: o.lock
        }));
      }
      tmpUtxo.set(utxoKey('cb:' + b.hash, 0), {
        address: b.coinbase, amount: REWARD, lock: sha256('cb:' + b.hash)
      });
    }
    return true;
  }

  replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length <= this.chain.length) return false;
    if (!this.validateChain(newChain)) return false;
    this.chain = newChain;
    this.rebuildUtxo();
    this.mempool = [];
    return true;
  }

  rebuildUtxo() {
    this.utxo = new Map();
    this.usedLocks = new Set();
    for (let i = 1; i < this.chain.length; i++) {
      const b = this.chain[i];
      for (const tx of b.transactions) {
        for (const inp of tx.inputs) {
          const k = utxoKey(inp.txHash, inp.index);
          const u = this.utxo.get(k);
          if (u) this.usedLocks.add(u.lock);
          this.utxo.delete(k);
        }
        tx.outputs.forEach((o, idx) => this.utxo.set(utxoKey(tx.hash, idx), {
          address: o.address, amount: o.amount, lock: o.lock
        }));
      }
      this.utxo.set(utxoKey('cb:' + b.hash, 0), {
        address: b.coinbase, amount: REWARD, lock: sha256('cb:' + b.hash)
      });
    }
  }

  listUtxo(address) {
    const out = [];
    for (const [k, v] of this.utxo) {
      if (v.address !== address) continue;
      if (this.usedLocks.has(v.lock)) continue;
      const sep = k.lastIndexOf(':');
      out.push({
        txHash: k.substring(0, sep),
        index: parseInt(k.substring(sep + 1)),
        amount: v.amount,
        lock: v.lock
      });
    }
    return out;
  }

  balance(address) {
    let b = 0;
    for (const [, v] of this.utxo) {
      if (v.address === address && !this.usedLocks.has(v.lock)) b += v.amount;
    }
    return b;
  }
}

const bc = new Blockchain();
const PORT = parseInt(process.argv[2] || '3001');
const PEERS = process.argv.slice(3).filter(a => a.includes(':'));
const sockets = new Set();
const peers = new Map();
const lockRegistry = new Map();

if (fs.existsSync(LOCK_FILE)) {
  try {
    const arr = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (Array.isArray(arr)) for (const [k, v] of arr) lockRegistry.set(k, v);
  } catch (e) {}
}

if (fs.existsSync(DATA_FILE)) {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(d.chain) && d.chain.length > 0 && bc.validateChain(d.chain)) {
      bc.chain = d.chain;
      bc.rebuildUtxo();
      console.log('Loaded ' + bc.chain.length + ' blocks');
    } else {
      console.log('Saved chain invalid, starting fresh');
    }
  } catch (e) {
    console.log('Load error: ' + e.message);
  }
}

function saveChain() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ chain: bc.chain }));
  fs.renameSync(tmp, DATA_FILE);
}

function saveLocks() {
  const tmp = LOCK_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(Array.from(lockRegistry.entries())));
  fs.renameSync(tmp, LOCK_FILE);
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
  return { type: 'MINING_START', lastIndex: l.index, lastHash: l.hash };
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
    case 'REGISTER_LOCK':
      if (typeof msg.lock !== 'string' || msg.lock.length !== 64) {
        send(socket, { type: 'ERR', reason: 'bad lock' });
        break;
      }
      if (typeof msg.address !== 'string' || !msg.address) {
        send(socket, { type: 'ERR', reason: 'bad address' });
        break;
      }
      lockRegistry.set(msg.address, msg.lock);
      saveLocks();
      send(socket, { type: 'LOCK_OK', lock: msg.lock });
      break;
    case 'QUERY_LOCK': {
      const l = lockRegistry.get(msg.address);
      if (!l) { send(socket, { type: 'ERR', reason: 'no lock' }); break; }
      send(socket, { type: 'LOCK', lock: l });
      break;
    }
    case 'CHAIN':
      if (bc.replaceChain(msg.chain)) {
        saveChain();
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
    case 'BLOCK': {
      const ok = bc.applyBlock(msg.block);
      if (ok) {
        saveChain();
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
}

function connectPeer(addr) {
  if (!addr || peers.has(addr) || peers.size >= MAX_PEERS) return;
  const idx = addr.lastIndexOf(':');
  if (idx < 1) return;
  const host = addr.substring(0, idx);
  const port = parseInt(addr.substring(idx + 1));
  if (!host || !Number.isInteger(port)) return;
  const socket = net.connect(port, host, () => {
    peers.set(addr, socket);
    setupSocket(socket);
    send(socket, { type: 'QUERY_PEERS' });
    send(socket, { type: 'QUERY_CHAIN' });
  });
  socket.setTimeout(PEER_TIMEOUT);
  socket.on('error', () => peers.delete(addr));
  socket.on('timeout', () => { socket.destroy(); peers.delete(addr); });
  socket.on('close', () => peers.delete(addr));
}

const server = net.createServer(socket => setupSocket(socket));
server.listen(PORT, '0.0.0.0', () => console.log('Node listening on ' + PORT));
PEERS.forEach(addr => connectPeer(addr));
