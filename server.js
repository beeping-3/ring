const crypto = require('crypto');
const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

class RingNode {
    constructor(port = 3001) {
        this.port = port;
        this.peers = new Set();
        this.blocks = [];
        this.transactions = [];
        this.wallets = new Map();
        this.difficulty = 2;
        this.miningReward = 1.0;
        this.dataDir = path.join(__dirname, 'data');
        
        if (!fs.existsSync(this.dataDir)) {
            fs.mkdirSync(this.dataDir);
        }
        
        this.loadState();
        this.createGenesisBlock();
        this.startServer();
        this.startAutoSave();
    }
    
    loadState() {
        try {
            const stateFile = path.join(this.dataDir, 'state.json');
            if (fs.existsSync(stateFile)) {
                const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
                this.blocks = state.blocks || [];
                this.transactions = state.transactions || [];
                console.log(`State loaded: ${this.blocks.length} blocks`);
            }
        } catch (e) {
            console.error('Failed to load state:', e.message);
        }
    }
    
    saveState() {
        try {
            const stateFile = path.join(this.dataDir, 'state.json');
            const state = {
                blocks: this.blocks,
                transactions: this.transactions,
                timestamp: Date.now()
            };
            fs.writeFileSync(stateFile, JSON.stringify(state));
        } catch (e) {
            console.error('Failed to save state:', e.message);
        }
    }
    
    startAutoSave() {
        setInterval(() => {
            this.saveState();
        }, 30000);
    }
    
    createGenesisBlock() {
        if (this.blocks.length === 0) {
            const genesisBlock = {
                index: 0,
                timestamp: Date.now(),
                transactions: [],
                previousHash: '0'.repeat(64),
                hash: this.calculateHash(0, Date.now(), [], '0'.repeat(64)),
                nonce: 0
            };
            this.blocks.push(genesisBlock);
            this.saveState();
        }
    }
    
    calculateHash(index, timestamp, transactions, previousHash, nonce = 0) {
        const data = index + timestamp + JSON.stringify(transactions) + previousHash + nonce;
        return crypto.createHash('sha256').update(data).digest('hex');
    }
    
    startServer() {
        const wss = new WebSocket.Server({ port: this.port });
        
        wss.on('connection', (ws) => {
            console.log('New peer connected');
            this.peers.add(ws);
            
            ws.on('message', (message) => {
                const data = JSON.parse(message);
                this.handleMessage(data, ws);
            });
            
            ws.on('close', () => {
                this.peers.delete(ws);
            });
            
            this.sendBlockchain(ws);
        });
        
        console.log(`Ring node started on port ${this.port}`);
    }
    
    handleMessage(data, ws) {
        switch (data.type) {
            case 'BLOCKCHAIN':
                this.receiveBlockchain(data.blocks);
                break;
            case 'TRANSACTION':
                this.receiveTransaction(data.transaction);
                break;
            case 'MINING_TASK_REQUEST':
                this.sendMiningTask(ws, data.address);
                break;
            case 'MINING_RESULT':
                this.handleMiningResult(data.result, ws);
                break;
        }
    }
    
    sendBlockchain(ws) {
        ws.send(JSON.stringify({
            type: 'BLOCKCHAIN',
            blocks: this.blocks
        }));
    }
    
    receiveBlockchain(blocks) {
        if (blocks.length > this.blocks.length) {
            this.blocks = blocks;
            this.saveState();
            console.log(`Blockchain updated: ${blocks.length} blocks`);
        }
    }
    
    receiveTransaction(transaction) {
        if (this.isValidTransaction(transaction)) {
            this.transactions.push(transaction);
            this.broadcast({
                type: 'TRANSACTION',
                transaction: transaction
            });
            console.log(`Transaction received: ${transaction.from} -> ${transaction.to}: ${transaction.amount} RING`);
        }
    }
    
    isValidTransaction(transaction) {
        if (!transaction.from || !transaction.to || !transaction.amount) return false;
        if (transaction.amount <= 0) return false;
        
        const senderBalance = this.getBalance(transaction.from);
        return senderBalance >= transaction.amount;
    }
    
    getBalance(address) {
        let balance = 0;
        
        this.blocks.forEach(block => {
            block.transactions.forEach(tx => {
                if (tx.to === address) balance += tx.amount;
                if (tx.from === address) balance -= tx.amount;
            });
        });
        
        this.transactions.forEach(tx => {
            if (tx.to === address) balance += tx.amount;
            if (tx.from === address) balance -= tx.amount;
        });
        
        return Math.max(0, balance);
    }
    
    sendMiningTask(ws, minerAddress) {
        if (this.transactions.length === 0) return;
        
        const task = {
            blockIndex: this.blocks.length,
            timestamp: Date.now(),
            transactions: [...this.transactions],
            previousHash: this.blocks[this.blocks.length - 1].hash
        };
        
        ws.send(JSON.stringify({
            type: 'MINING_TASK',
            task: task
        }));
    }
    
    handleMiningResult(result, ws) {
        if (result && result.hash) {
            const rewardTx = {
                from: 'SYSTEM',
                to: result.minerAddress,
                amount: result.reward,
                timestamp: Date.now(),
                id: crypto.randomBytes(16).toString('hex')
            };
            
            this.transactions.push(rewardTx);
            
            const newBlock = {
                index: this.blocks.length,
                timestamp: Date.now(),
                transactions: [...this.transactions],
                previousHash: this.blocks[this.blocks.length - 1].hash,
                hash: result.hash,
                nonce: result.nonce
            };
            
            this.blocks.push(newBlock);
            this.transactions = [];
            this.saveState();
            
            this.broadcast({
                type: 'BLOCKCHAIN',
                blocks: this.blocks
            });
            
            console.log(`New block mined: #${newBlock.index}`);
        }
    }
    
    broadcast(message) {
        const data = JSON.stringify(message);
        this.peers.forEach(peer => {
            if (peer.readyState === WebSocket.OPEN) {
                peer.send(data);
            }
        });
    }
    
    createTransaction(from, to, amount) {
        const transaction = {
            from,
            to,
            amount: parseFloat(amount),
            timestamp: Date.now(),
            id: crypto.randomBytes(16).toString('hex')
        };
        
        this.receiveTransaction(transaction);
        return transaction;
    }
    
    generateWallet() {
        const privateKey = crypto.randomBytes(32).toString('hex');
        const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
        const address = 'RING' + publicKey.substring(0, 32);
        
        this.wallets.set(address, { privateKey, publicKey });
        
        return { address, privateKey, publicKey };
    }
    
    getStatus() {
        return {
            port: this.port,
            peers: this.peers.size,
            blocks: this.blocks.length,
            pendingTransactions: this.transactions.length,
            difficulty: this.difficulty
        };
    }
}

const node = new RingNode(parseInt(process.argv[2]) || 3001);

const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    
    if (req.url === '/status' && req.method === 'GET') {
        res.end(JSON.stringify(node.getStatus()));
    } else if (req.url === '/wallet' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const wallet = node.generateWallet();
            res.end(JSON.stringify(wallet));
        });
    } else if (req.url === '/balance' && req.method === 'GET') {
        const url = new URL(req.url, `http://localhost:${node.port}`);
        const address = url.searchParams.get('address');
        if (address) {
            const balance = node.getBalance(address);
            res.end(JSON.stringify({ address, balance }));
        } else {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Address parameter required' }));
        }
    } else if (req.url === '/send' && req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            const { from, to, amount } = JSON.parse(body);
            if (from && to && amount) {
                const tx = node.createTransaction(from, to, amount);
                res.end(JSON.stringify({ success: true, transaction: tx }));
            } else {
                res.statusCode = 400;
                res.end(JSON.stringify({ error: 'From, to, and amount required' }));
            }
        });
    } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
    }
});

server.listen(3002, () => {
    console.log(`API server started on port 3002`);
});
