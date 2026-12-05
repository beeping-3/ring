const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

class RingNode {
    constructor(port = 3001) {
        this.port = port;
        this.blocks = [];
        this.transactions = [];
        this.difficulty = 2;
        this.miningReward = 1.0;
        this.dataDir = path.join(__dirname, 'data');
        this.firstWalletGiven = false;
        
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
                this.firstWalletGiven = state.firstWalletGiven || false;
            }
        } catch (e) {}
    }
    
    saveState() {
        try {
            const stateFile = path.join(this.dataDir, 'state.json');
            fs.writeFileSync(stateFile, JSON.stringify({
                blocks: this.blocks,
                transactions: this.transactions,
                firstWalletGiven: this.firstWalletGiven,
                timestamp: Date.now()
            }));
        } catch (e) {}
    }
    
    startAutoSave() {
        setInterval(() => this.saveState(), 30000);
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
        const server = http.createServer((req, res) => {
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
            res.setHeader('Content-Type', 'application/json');
            
            if (req.method === 'OPTIONS') {
                res.statusCode = 200;
                res.end();
                return;
            }
            
            if (req.url === '/status' && req.method === 'GET') {
                res.end(JSON.stringify({
                    blocks: this.blocks.length,
                    pending: this.transactions.length,
                    difficulty: this.difficulty
                }));
            } else if (req.url === '/wallet' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const wallet = this.generateWallet();
                    
                    if (!this.firstWalletGiven) {
                        this.transactions.push({
                            from: 'SYSTEM',
                            to: wallet.address,
                            amount: 100.0,
                            timestamp: Date.now(),
                            id: crypto.randomBytes(16).toString('hex')
                        });
                        this.firstWalletGiven = true;
                        this.saveState();
                        console.log(`First wallet ${wallet.address} got 100 RING`);
                    }
                    
                    res.end(JSON.stringify(wallet));
                });
            } else if (req.url.startsWith('/balance') && req.method === 'GET') {
                const url = new URL(req.url, `http://localhost:${this.port}`);
                const address = url.searchParams.get('address');
                if (address) {
                    res.end(JSON.stringify({ balance: this.getBalance(address) }));
                } else {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ error: 'Address required' }));
                }
            } else if (req.url === '/send' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const { from, to, amount } = JSON.parse(body);
                    if (from && to && amount && this.getBalance(from) >= amount) {
                        this.transactions.push({
                            from,
                            to,
                            amount: parseFloat(amount),
                            timestamp: Date.now(),
                            id: crypto.randomBytes(16).toString('hex')
                        });
                        res.end(JSON.stringify({ success: true }));
                    } else {
                        res.statusCode = 400;
                        res.end(JSON.stringify({ error: 'Invalid transaction' }));
                    }
                });
            } else if (req.url.startsWith('/get-task') && req.method === 'GET') {
                const url = new URL(req.url, `http://localhost:${this.port}`);
                const minerAddress = url.searchParams.get('address');
                if (minerAddress) {
                    res.end(JSON.stringify({
                        task: {
                            blockIndex: this.blocks.length,
                            timestamp: Date.now(),
                            transactions: [...this.transactions],
                            previousHash: this.blocks[this.blocks.length - 1].hash,
                            difficulty: this.difficulty
                        }
                    }));
                } else {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ error: 'Address required' }));
                }
            } else if (req.url === '/submit-result' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const { address, nonce, hash } = JSON.parse(body);
                    if (address && hash) {
                        this.transactions.push({
                            from: 'SYSTEM',
                            to: address,
                            amount: this.miningReward,
                            timestamp: Date.now(),
                            id: crypto.randomBytes(16).toString('hex')
                        });
                        
                        this.blocks.push({
                            index: this.blocks.length,
                            timestamp: Date.now(),
                            transactions: [...this.transactions],
                            previousHash: this.blocks[this.blocks.length - 1].hash,
                            hash: hash,
                            nonce: nonce
                        });
                        
                        this.transactions = [];
                        this.saveState();
                        res.end(JSON.stringify({ success: true }));
                    } else {
                        res.statusCode = 400;
                        res.end(JSON.stringify({ error: 'Invalid result' }));
                    }
                });
            } else {
                res.statusCode = 404;
                res.end(JSON.stringify({ error: 'Not found' }));
            }
        });
        
        server.listen(this.port, '0.0.0.0', () => {
            console.log(`Ring node on port ${this.port}`);
        });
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
    
    generateWallet() {
        const privateKey = crypto.randomBytes(32).toString('hex');
        const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
        const address = 'RING' + publicKey.substring(0, 32);
        return { address, privateKey };
    }
}

const node = new RingNode(parseInt(process.argv[2]) || 3001);
