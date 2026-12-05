const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

class RingNode {
    constructor(port = 3001) {
        this.port = port;
        this.blocks = [];
        this.transactions = [];
        this.baseDifficulty = 2;
        this.miningReward = 100.0;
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
            }
        } catch (e) {}
    }
    
    saveState() {
        try {
            const stateFile = path.join(this.dataDir, 'state.json');
            fs.writeFileSync(stateFile, JSON.stringify({
                blocks: this.blocks,
                transactions: this.transactions,
                timestamp: Date.now()
            }));
        } catch (e) {}
    }
    
    startAutoSave() {
        setInterval(() => this.saveState(), 10000);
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
    
    getDynamicDifficulty() {
        const txCount = this.transactions.length;
        if (txCount === 0) return 4; 
        if (txCount < 5) return 3;
        return 2;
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
            
            const url = new URL(req.url, `http://localhost:${this.port}`);
            const pathname = url.pathname;
            
            if (pathname === '/status' && req.method === 'GET') {
                res.end(JSON.stringify({
                    blocks: this.blocks.length,
                    pending: this.transactions.length,
                    difficulty: this.getDynamicDifficulty()
                }));
            } else if (pathname === '/wallet' && req.method === 'POST') {
                res.end(JSON.stringify(this.generateWallet()));
            } else if (pathname === '/balance' && req.method === 'GET') {
                const address = url.searchParams.get('address');
                if (address) {
                    res.end(JSON.stringify({ balance: this.getBalance(address) }));
                } else {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ error: 'Address required' }));
                }
            } else if (pathname === '/send' && req.method === 'POST') {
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
            } else if (pathname === '/get-task' && req.method === 'GET') {
                const minerAddress = url.searchParams.get('address');
                if (minerAddress) {
                    const difficulty = this.getDynamicDifficulty();
                    res.end(JSON.stringify({
                        task: {
                            blockIndex: this.blocks.length,
                            timestamp: Date.now(),
                            transactions: [...this.transactions],
                            previousHash: this.blocks[this.blocks.length - 1].hash,
                            difficulty: difficulty
                        }
                    }));
                } else {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ error: 'Address required' }));
                }
            } else if (pathname === '/submit-result' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const { address, nonce, hash, transactions } = JSON.parse(body);
                    
                    if (address && hash && transactions) {
                        const expectedHash = this.calculateHash(
                            this.blocks.length,
                            0, 
                            transactions,
                            this.blocks[this.blocks.length - 1].hash,
                            nonce
                        );
                        
                        const difficulty = this.getDynamicDifficulty();
                        const target = '0'.repeat(difficulty);
                        
                        if (hash === expectedHash && hash.startsWith(target)) {
                            const rewardTx = {
                                from: 'SYSTEM',
                                to: address,
                                amount: this.miningReward,
                                timestamp: Date.now(),
                                id: crypto.randomBytes(16).toString('hex')
                            };
                            
                            const finalTxs = [...transactions, rewardTx];
                            
                            this.blocks.push({
                                index: this.blocks.length,
                                timestamp: Date.now(),
                                transactions: finalTxs,
                                previousHash: this.blocks[this.blocks.length - 1].hash,
                                hash: hash,
                                nonce: nonce
                            });
                            
                            this.transactions = [];
                            this.saveState();
                            res.end(JSON.stringify({ success: true }));
                        } else {
                            res.statusCode = 400;
                            res.end(JSON.stringify({ error: 'Invalid proof' }));
                        }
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
