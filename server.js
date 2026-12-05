const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const path = require('path');

class RingNode {
    constructor(port = 3001) {
        this.port = port;
        this.blocks = [];
        this.transactions = [];
        this.wallets = new Map();
        this.difficulty = 2;
        this.miningReward = 1.0;
        this.dataDir = path.join(__dirname, 'data');
        this.miners = new Map();
        
        if (!fs.existsSync(this.dataDir)) {
            fs.mkdirSync(this.dataDir);
        }
        
        this.loadState();
        this.createGenesisBlock();
        this.startServer();
        this.startAutoSave();
        this.startMiningDispatcher();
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
            const initialTx = {
                from: 'SYSTEM',
                to: 'INITIAL_REWARD',
                amount: 10.0,
                timestamp: Date.now(),
                id: crypto.randomBytes(16).toString('hex'),
                note: 'Initial reward pool'
            };
            
            const genesisBlock = {
                index: 0,
                timestamp: Date.now(),
                transactions: [initialTx],
                previousHash: '0'.repeat(64),
                hash: this.calculateHash(0, Date.now(), [initialTx], '0'.repeat(64)),
                nonce: 0
            };
            this.blocks.push(genesisBlock);
            this.saveState();
            console.log('Genesis block created with 10 RING initial reward');
        }
    }
    
    calculateHash(index, timestamp, transactions, previousHash, nonce = 0) {
        const data = index + timestamp + JSON.stringify(transactions) + previousHash + nonce;
        return crypto.createHash('sha256').update(data).digest('hex');
    }
    
    startServer() {
        const server = http.createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json');
            
            if (req.url === '/status' && req.method === 'GET') {
                res.end(JSON.stringify(this.getStatus()));
            } else if (req.url === '/wallet' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const wallet = this.generateWallet();
                    res.end(JSON.stringify(wallet));
                });
            } else if (req.url.startsWith('/balance') && req.method === 'GET') {
                const url = new URL(req.url, `http://localhost:${this.port}`);
                const address = url.searchParams.get('address');
                if (address) {
                    const balance = this.getBalance(address);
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
                        const tx = this.createTransaction(from, to, amount);
                        res.end(JSON.stringify({ success: true, transaction: tx }));
                    } else {
                        res.statusCode = 400;
                        res.end(JSON.stringify({ error: 'From, to, and amount required' }));
                    }
                });
            } else if (req.url === '/get-task' && req.method === 'GET') {
                const url = new URL(req.url, `http://localhost:${this.port}`);
                const minerId = url.searchParams.get('minerId');
                const task = {
                    blockIndex: this.blocks.length,
                    timestamp: Date.now(),
                    transactions: [...this.transactions],
                    previousHash: this.blocks[this.blocks.length - 1].hash,
                    difficulty: this.difficulty
                };
                if (minerId) {
                    this.miners.set(minerId, { lastRequest: Date.now() });
                }
                res.end(JSON.stringify({ task }));
            } else if (req.url === '/submit-result' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const { minerId, nonce, hash, reward } = JSON.parse(body);
                    if (minerId && hash) {
                        this.handleMiningResult({ minerAddress: minerId, nonce, hash, reward });
                        res.end(JSON.stringify({ success: true }));
                    } else {
                        res.statusCode = 400;
                        res.end(JSON.stringify({ error: 'Invalid result' }));
                    }
                });
            } else if (req.url === '/claim-initial' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => body += chunk);
                req.on('end', () => {
                    const { address } = JSON.parse(body);
                    if (address) {
                        const claimed = this.claimInitialReward(address);
                        if (claimed) {
                            res.end(JSON.stringify({ success: true, amount: 10.0 }));
                        } else {
                            res.end(JSON.stringify({ success: false, message: 'Already claimed or invalid' }));
                        }
                    } else {
                        res.statusCode = 400;
                        res.end(JSON.stringify({ error: 'Address required' }));
                    }
                });
            } else {
                res.statusCode = 404;
                res.end(JSON.stringify({ error: 'Not found' }));
            }
        });
        
        server.listen(this.port, '0.0.0.0', () => {
            console.log(`Ring node started on port ${this.port}`);
        });
    }
    
    claimInitialReward(address) {
        const initialTx = this.blocks[0].transactions.find(tx => 
            tx.from === 'SYSTEM' && tx.to === 'INITIAL_REWARD' && tx.amount === 10.0
        );
        
        if (!initialTx) return false;
        
        const alreadyClaimed = this.blocks.some(block => 
            block.transactions.some(tx => 
                tx.from === 'INITIAL_REWARD' && tx.to === address
            )
        );
        
        if (alreadyClaimed) return false;
        
        const claimTx = {
            from: 'INITIAL_REWARD',
            to: address,
            amount: 10.0,
            timestamp: Date.now(),
            id: crypto.randomBytes(16).toString('hex'),
            note: 'Initial reward claim'
        };
        
        this.transactions.push(claimTx);
        return true;
    }
    
    startMiningDispatcher() {
        setInterval(() => {
            const now = Date.now();
            for (const [minerId, info] of this.miners.entries()) {
                if (now - info.lastRequest > 60000) {
                    this.miners.delete(minerId);
                }
            }
        }, 30000);
    }
    
    handleMiningResult(result) {
        if (result && result.hash) {
            const rewardTx = {
                from: 'SYSTEM',
                to: result.minerAddress,
                amount: result.reward || this.miningReward,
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
            
            console.log(`New block mined: #${newBlock.index} by ${result.minerAddress}`);
        }
    }
    
    receiveTransaction(transaction) {
        if (this.isValidTransaction(transaction)) {
            this.transactions.push(transaction);
            console.log(`Transaction: ${transaction.from} -> ${transaction.to}: ${transaction.amount} RING`);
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
            blocks: this.blocks.length,
            pendingTransactions: this.transactions.length,
            activeMiners: this.miners.size,
            difficulty: this.difficulty
        };
    }
}

const node = new RingNode(parseInt(process.argv[2]) || 3001);
