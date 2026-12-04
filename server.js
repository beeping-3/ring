const net = require('net');
const fs = require('fs');
const crypto = require('crypto');

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

class Blockchain {
  constructor() {
    this.chain = [];
    this.mempool = [];
    this.utxo = new Map();
    this.reward = 30;
    this.createGenesis();
  }

  createGenesis() {
    let nonce = 0;
    let hash = '';
    while (!hash.startsWith('000')) {
      hash = sha256(`0genesis${nonce}`);
      nonce++;
    }
    this.chain.push({ index: 0, hash, nonce: nonce - 1, parentHash: '0'.repeat(64), transactions: [] });
  }

  getLatest() {
    return this.chain[this.chain.length - 1];
  }

  addTx(tx) {
    if (!tx.hash.startsWith('000')) return false;
    let totalIn = 0, totalOut = 0;
    for (const i of tx.inputs) {
      const k = `${i.txHash}:${i.index}`;
      if (!this.utxo.has(k)) return false;
      if (this.utxo.get(k).amount !== i.amount) return false;
      totalIn += i.amount;
    }
    for (const o of tx.outputs) totalOut += o.amount;
    if (totalIn < totalOut) return false;
    this.mempool.push(tx);
    return true;
  }

  applyBlock(block) {
    if (block.parentHash !== this.getLatest().hash) return false;
    if (block.index !== this.getLatest().index + 1) return false;
    if (!block.hash.startsWith('0'.repeat(block.difficulty || 3))) return false;

    this.chain.push(block);
    for (const tx of block.transactions || []) {
      for (const i of tx.inputs) this.utxo.delete(`${i.txHash}:${i.index}`);
      tx.outputs.forEach((o, idx) => this.utxo.set(`${tx.hash}:${idx}`, o));
    }
    this.utxo.set(`cb:${block.hash}:0`, { address: block.coinbase, amount: this.reward });
    this.mempool = this.mempool.filter(t => !(block.transactions || []).some(x => x.hash === t.hash));
    return true;
  }

  replaceChain(newChain) {
    if (!Array.isArray(newChain) || newChain.length <= this.chain.length) return false;
    this.chain = newChain;
    this.rebuildUtxo();
    return true;
  }

  rebuildUtxo() {
    this.utxo = new Map();
    for (let i = 1; i < this.chain.length; i++) {
      const b = this.chain[i];
      for (const tx of b.transactions || []) {
        for (const input of tx.inputs) this.utxo.delete(`${input.txHash}:${input.index}`);
        tx.outputs.forEach((o, idx) => this.utxo.set(`${tx.hash}:${idx}`, o));
      }
      this.utxo.set(`cb:${b.hash}:0`, { address: b.coinbase, amount: this.reward });
    }
  }
}

const bc = new Blockchain();
const PEERS = process.argv.slice(3).filter(a => a.includes(':'));
const PORT = parseInt(process.argv[2] || '3001');
const MAX_PEERS = 8;
const sockets = new Set();
const peers = new Map();

if (fs.existsSync('./data.json')) {
  try {
    const d = JSON.parse(fs.readFileSync('./data.json'));
    bc.chain = d.chain;
    bc.utxo = new Map(d.utxo);
    console.log(`Loaded ${bc.chain.length} blocks from disk`);
  } catch (e) {}
}

function save() {
  fs.writeFileSync('./data.json', JSON.stringify({
    chain: bc.chain,
    utxo: Array.from(bc.utxo.entries())
  }));
}

function send(sock, msg) {
  try { sock.write(JSON.stringify(msg) + '\n'); } catch (e) {}
}

function broadcast(msg) {
  for (const s of sockets) if (!s.destroyed) send(s, msg);
}

function setupSocket(socket) {
  if (sockets.has(socket)) return;
  sockets.add(socket);
  let buf = '';
  socket.on('data', data => {
    buf += data.toString();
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
  if (msg.type === 'QUERY_CHAIN') {
    send(socket, { type: 'CHAIN', chain: bc.chain });
    send(socket, { type: 'MEMPOOL', txs: bc.mempool });
    send(socket, { type: 'MINING_START', lastIndex: bc.getLatest().index, lastHash: bc.getLatest().hash });
  } else if (msg.type === 'QUERY_UTXO') {
    const utxos = [];
    for (const [k, v] of bc.utxo) {
      if (v.address === msg.address) {
        const [txHash, idx] = k.split(':');
        utxos.push({ txHash, index: parseInt(idx), amount: v.amount });
      }
    }
    send(socket, { type: 'UTXO', utxos });
  } else if (msg.type === 'QUERY_BALANCE') {
    let bal = 0;
    for (const [k, v] of bc.utxo) {
      if (v.address === msg.address) bal += v.amount;
    }
    send(socket, { type: 'BALANCE', balance: bal });
  } else if (msg.type === 'CHAIN') {
    if (bc.replaceChain(msg.chain)) {
      save();
      broadcast({ type: 'CHAIN', chain: bc.chain });
    }
  } else if (msg.type === 'QUERY_PEERS') {
    const list = Array.from(peers.keys());
    send(socket, { type: 'PEERS', peers: list });
  } else if (msg.type === 'PEERS') {
    if (Array.isArray(msg.peers)) {
      for (const addr of msg.peers) connectPeer(addr);
    }
  } else if (msg.type === 'TX') {
    if (bc.addTx(msg.tx)) {
      save();
      broadcast({ type: 'TX', tx: msg.tx });
      send(socket, { type: 'OK' });
    } else {
      send(socket, { type: 'ERR' });
    }
  } else if (msg.type === 'BLOCK') {
    if (bc.applyBlock(msg.block)) {
      save();
      broadcast({ type: 'BLOCK', block: msg.block });
      broadcast({ type: 'MINING_START', lastIndex: bc.getLatest().index, lastHash: bc.getLatest().hash });
      send(socket, { type: 'OK' });
    }
  }
}

function connectPeer(addr) {
  if (!addr || peers.has(addr) || peers.size >= MAX_PEERS) return;
  const [host, port] = addr.split(':');
  const socket = net.connect(parseInt(port), host, () => {
    peers.set(addr, socket);
    setupSocket(socket);
    send(socket, { type: 'QUERY_PEERS' });
    send(socket, { type: 'QUERY_CHAIN' });
  });
  socket.on('error', () => peers.delete(addr));
  socket.on('timeout', () => { socket.destroy(); peers.delete(addr); });
}

const server = net.createServer(socket => setupSocket(socket));
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Node listening on ${PORT}`);
});

PEERS.forEach(addr => connectPeer(addr));
