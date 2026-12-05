const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 30025;
const DATA_FILE = 'ring_data.json';

let data = {
    wallets: {},
    transactions: [],
    blocks: [],
    networkChecks: 0
};

if (fs.existsSync(DATA_FILE)) {
    data = JSON.parse(fs.readFileSync(DATA_FILE));
}

function saveData() {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

function generateWallet() {
    const privateKey = crypto.randomBytes(32).toString('hex');
    const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
    const address = 'RING' + crypto.createHash('md5').update(publicKey).digest('hex').substring(0, 32);
    return { address, privateKey, publicKey };
}

function getBalance(address) {
    if (!data.wallets[address]) return 0;
    return data.wallets[address].balance || 0;
}

app.post('/api/wallet/create', (req, res) => {
    const wallet = generateWallet();
    data.wallets[wallet.address] = {
        balance: 0,
        publicKey: wallet.publicKey,
        createdAt: Date.now()
    };
    saveData();
    res.json({ success: true, wallet });
});

app.post('/api/wallet/import', (req, res) => {
    const { privateKey } = req.body;
    const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
    const address = 'RING' + crypto.createHash('md5').update(publicKey).digest('hex').substring(0, 32);
    
    if (!data.wallets[address]) {
        data.wallets[address] = {
            balance: 0,
            publicKey: publicKey,
            createdAt: Date.now()
        };
        saveData();
    }
    
    res.json({ success: true, wallet: { address, privateKey, publicKey } });
});

app.get('/api/balance/:address', (req, res) => {
    const balance = getBalance(req.params.address);
    res.json({ balance });
});

app.post('/api/transfer', (req, res) => {
    const { from, to, amount, privateKey } = req.body;
    
    if (!data.wallets[from]) {
        return res.json({ success: false, error: 'Wallet not found' });
    }
    
    const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
    if (publicKey !== data.wallets[from].publicKey) {
        return res.json({ success: false, error: 'Invalid private key' });
    }
    
    const balance = getBalance(from);
    if (balance < amount) {
        return res.json({ success: false, error: 'Insufficient balance' });
    }
    
    data.wallets[from].balance -= amount;
    if (!data.wallets[to]) {
        data.wallets[to] = { balance: 0, publicKey: '', createdAt: Date.now() };
    }
    data.wallets[to].balance += amount;
    
    const transaction = {
        id: crypto.randomBytes(16).toString('hex'),
        from,
        to,
        amount,
        timestamp: Date.now(),
        verified: true
    };
    
    data.transactions.push(transaction);
    saveData();
    
    res.json({ success: true, transaction });
});

app.post('/api/mine/start', (req, res) => {
    const { address } = req.body;
    if (!data.wallets[address]) {
        return res.json({ success: false, error: 'Wallet not found' });
    }
    res.json({ success: true, message: 'Mining started' });
});

app.post('/api/mine/submit', (req, res) => {
    const { address, workType, proof } = req.body;
    
    if (!data.wallets[address]) {
        return res.json({ success: false, error: 'Wallet not found' });
    }
    
    let reward = 0;
    let logMessage = '';
    
    if (workType === 'transaction_validation') {
        const validProof = proof.validated > 0 && proof.total > 0;
        if (validProof) {
            reward = Math.floor(proof.validated * 0.5);
            logMessage = 'Validated ' + proof.validated + '/' + proof.total + ' transactions';
        }
    } else if (workType === 'network_check') {
        const validProof = proof.checks > 0;
        if (validProof) {
            reward = Math.floor(proof.checks * 0.3);
            data.networkChecks += proof.checks;
            logMessage = 'Performed ' + proof.checks + ' network checks';
        }
    } else if (workType === 'block_verification') {
        const validProof = proof.blocks > 0;
        if (validProof) {
            reward = Math.floor(proof.blocks * 1.0);
            logMessage = 'Verified ' + proof.blocks + ' blocks';
        }
    }
    
    if (reward > 0) {
        data.wallets[address].balance += reward;
        
        const block = {
            id: crypto.randomBytes(16).toString('hex'),
            miner: address,
            workType,
            reward,
            timestamp: Date.now(),
            proof
        };
        data.blocks.push(block);
        saveData();
    }
    
    res.json({ 
        success: true, 
        reward, 
        log: logMessage || 'Work submitted',
        newBalance: data.wallets[address].balance
    });
});

app.get('/api/network/stats', (req, res) => {
    res.json({
        totalWallets: Object.keys(data.wallets).length,
        totalTransactions: data.transactions.length,
        totalBlocks: data.blocks.length,
        networkChecks: data.networkChecks,
        lastBlock: data.blocks[data.blocks.length - 1] || null
    });
});

app.listen(PORT, () => {
    console.log('Ring server running on port ' + PORT);
});
