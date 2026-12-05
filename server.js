const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const url = require('url');

const PORT = process.argv[2];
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

function sendJSON(res, obj) {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(obj));
}

function parseBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                resolve(JSON.parse(body));
            } catch (e) {
                reject(e);
            }
        });
    });
}

const server = http.createServer(async (req, res) => {
    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname;
    const method = req.method;

    try {
        if (method === 'POST' && pathname === '/api/wallet/create') {
            const wallet = generateWallet();
            data.wallets[wallet.address] = {
                balance: 0,
                publicKey: wallet.publicKey,
                createdAt: Date.now()
            };
            saveData();
            sendJSON(res, { success: true, wallet });
        }
        else if (method === 'POST' && pathname === '/api/wallet/import') {
            const body = await parseBody(req);
            const privateKey = body.privateKey;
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
            
            sendJSON(res, { success: true, wallet: { address, privateKey, publicKey } });
        }
        else if (method === 'GET' && pathname.startsWith('/api/balance/')) {
            const address = pathname.split('/').pop();
            const balance = getBalance(address);
            sendJSON(res, { balance });
        }
        else if (method === 'POST' && pathname === '/api/transfer') {
            const body = await parseBody(req);
            const { from, to, amount, privateKey } = body;
            
            if (!data.wallets[from]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' });
            }
            
            const publicKey = crypto.createHash('sha256').update(privateKey).digest('hex');
            if (publicKey !== data.wallets[from].publicKey) {
                return sendJSON(res, { success: false, error: 'Invalid private key' });
            }
            
            const balance = getBalance(from);
            if (balance < amount) {
                return sendJSON(res, { success: false, error: 'Insufficient balance' });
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
            
            sendJSON(res, { success: true, transaction });
        }
        else if (method === 'POST' && pathname === '/api/mine/start') {
            const body = await parseBody(req);
            const address = body.address;
            if (!data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' });
            }
            sendJSON(res, { success: true, message: 'Mining started' });
        }
        else if (method === 'POST' && pathname === '/api/mine/submit') {
            const body = await parseBody(req);
            const { address, workType, proof } = body;
            
            if (!data.wallets[address]) {
                return sendJSON(res, { success: false, error: 'Wallet not found' });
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
            
            sendJSON(res, { 
                success: true, 
                reward, 
                log: logMessage || 'Work submitted',
                newBalance: data.wallets[address].balance
            });
        }
        else if (method === 'GET' && pathname === '/api/network/stats') {
            sendJSON(res, {
                totalWallets: Object.keys(data.wallets).length,
                totalTransactions: data.transactions.length,
                totalBlocks: data.blocks.length,
                networkChecks: data.networkChecks,
                lastBlock: data.blocks[data.blocks.length - 1] || null
            });
        }
        else {
            res.writeHead(404);
            res.end('Not found');
        }
    } catch (e) {
        res.writeHead(500);
        res.end('Error: ' + e.message);
    }
});

server.listen(PORT, () => {
    console.log('Ring server running on port ' + PORT);
});
