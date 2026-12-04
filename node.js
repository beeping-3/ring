const net = require('net');
const fs = require('fs');
const path = require('path');
const Blockchain = require('./blockchain');
const Transaction = require('./transaction');
const Block = require('./block');

const MAX_PEERS = 8;
const MAX_MSG = 1024 * 1024;

class Node {
  constructor(port, peers = [], difficulty = 3) {
    this.port = port;
    this.bc = new Blockchain(difficulty);
    this.peers = new Map();
    this.sockets = new Set();
    this.dataDir = './data';
    if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir);
    this.chainFile = path.join(this.dataDir, 'chain.json');
    this.mempoolFile = path.join(this.dataDir, 'mempool.json');
    this.load();
    this.startServer();
    this.connectPeers(peers);
  }

  load() {
    if (fs.existsSync(this.chainFile)) {
      try {
        this.bc.chain = JSON.parse(fs.readFileSync(this.chainFile));
        this.bc.rebuildUtxo();
        console.log(`Loaded ${this.bc.chain.length} blocks from disk`);
      } catch (e) {}
    }
    if (fs.existsSync(this.mempoolFile)) {
      try {
        const txs = JSON.parse(fs.readFileSync(this.mempoolFile));
        for (const t of txs) this.bc.addTransactionToMempool(Object.assign(new Transaction([], []), t));
      } catch (e) {}
    }
  }

  save() {
    fs.writeFileSync(this.chainFile, JSON.stringify(this.bc.chain));
    fs.writeFileSync(this.mempoolFile, JSON.stringify(this.bc.mempool));
  }

  startServer() {
    this.server = net.createServer(socket => {
      this.sockets.add(socket);
      this.setupSocket(socket);
    });
    this.server.listen(this.port, '0.0.0.0', () => {
      console.log(`Node listening on ${this.port}, blocks: ${this.bc.chain.length}`);
    });
  }

  setupSocket(socket) {
    let buf = '';
    socket.on('data', data => {
      buf += data.toString();
      if (buf.length > MAX_MSG) return socket.destroy();
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const p of parts) {
        if (!p.trim()) continue;
        try { this.handle(socket, JSON.parse(p)); } catch (e) {}
      }
    });
    socket.on('error', () => this.sockets.delete(socket));
    socket.on('close', () => this.sockets.delete(socket));
  }

  connectPeers(peers) {
    for (const addr of peers) {
      if (this.peers.has(addr) || this.peers.size >= MAX_PEERS) continue;
      const [host, port] = addr.split(':');
      const socket = net.connect(parseInt(port), host, () => {
        this.peers.set(addr, socket);
        this.setupSocket(socket);
        this.send(socket, { type: 'QUERY_CHAIN' });
      });
      socket.on('error', () => this.peers.delete(addr));
      socket.on('timeout', () => { socket.destroy(); this.peers.delete(addr); });
    }
  }

  handle(socket, msg) {
    if (msg.type === 'QUERY_CHAIN') {
      this.send(socket, { type: 'CHAIN', chain: this.bc.chain });
      this.send(socket, { type: 'MEMPOOL', txs: this.bc.mempool });
    } else if (msg.type === 'CHAIN') {
      if (this.bc.replaceChain(msg.chain)) {
        this.save();
        this.broadcast({ type: 'CHAIN', chain: this.bc.chain });
      }
    } else if (msg.type === 'TX') {
      const tx = Object.assign(new Transaction([], []), msg.tx);
      if (this.bc.addTransactionToMempool(tx)) {
        this.save();
        this.broadcast({ type: 'TX', tx: msg.tx });
        console.log('Accepted TX:', tx.hash);
      } else {
        console.log('Rejected TX:', tx.hash);
      }
    } else if (msg.type === 'BLOCK') {
      const b = msg.block;
      const last = this.bc.getLatest();
      if (b.index === last.index + 1 && b.parentHash === last.hash && b.hash.startsWith('0'.repeat(b.difficulty))) {
        this.bc.chain.push(b);
        this.bc.rebuildUtxo();
        this.bc.mempool = this.bc.mempool.filter(t => !b.transactions.some(x => x.hash === t.hash));
        this.save();
        this.broadcast({ type: 'BLOCK', block: b });
        this.broadcast({ type: 'CHAIN', chain: this.bc.chain });
        console.log(`Accepted block #${b.index}`);
      }
    }
  }

  send(socket, msg) {
    try { socket.write(JSON.stringify(msg) + '\n'); } catch (e) {}
  }

  broadcast(msg) {
    for (const s of this.sockets) if (!s.destroyed) this.send(s, msg);
  }
}

const port = parseInt(process.argv[2] || '3001');
const peers = process.argv.slice(3).filter(a => a.includes(':'));
new Node(port, peers);