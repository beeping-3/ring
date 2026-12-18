# RING

Layer 1 cryptocurrency built from scratch in Node.js.  
UTXO model, memory-hard PoW, CPU mining.  
No presale, no ICO, no premine — all coins come from mining.

## What is RING

RING is a standalone Layer 1 blockchain with its own P2P network.  
It uses a UTXO transaction model and one-time signatures (WOTS+) for spending.  
Mining is CPU-only and memory-hard.  
The wallet and miner are small C# applications for Windows.  
Web versions of the wallet and miner are also available.

## Quick start

1. Download `RingWallet.exe` and `RingMiner.exe` from Releases.
2. Run `RingWallet.exe`. Click `New wallet`.  
   Save the secret phrase — it is the only way to restore your wallet.
3. Click `Export .ring` and keep the file offline.
4. Run `RingMiner.exe`. Set the node URL (see below). Start mining.
5. To receive coins — share your address (64 hex chars).  
   To send coins — paste the recipient address, enter amount, click `Send`.

## Nodes

Public nodes are listed in `nodes.txt` in this repository.  
Each line is a node URL, for example:

    http://localhost:3001
    http://node1.example.com:3001

Copy any working URL into the `Node URL` field in the wallet or miner.  
If none of the public nodes work — run your own node (see below).

### Run your own node

1. Install Node.js.
2. Clone this repository.
3. In the project root run:

       npm install
       node node.js

   The node starts on port `3001` by default.
4. Add your node URL to `nodes.txt` and open a Pull Request.  
   Or just share it in Telegram.

## Build from source (Windows, .NET Framework 4.x)

Place `ring.ico` next to the `.cs` files before building.

### Wallet

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:winexe /out:RingWallet.exe /win32icon:ring.ico RingWallet.cs /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Web.Extensions.dll /r:System.Net.Http.dll

### Miner

    C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /target:exe /out:RingMiner.exe /win32icon:ring.ico RingMiner.cs /r:System.Web.Extensions.dll /r:System.Net.Http.dll /r:System.Numerics.dll

After build, `ring.ico` is embedded into the `.exe`.  
The `.exe` is self-contained — no extra files needed next to it.

## Web version

Open `index.html` in a browser.  
From there you can download `wallet.html` and `miner.html` — both work fully in browser.  
They connect to any node URL the same way the desktop apps do.

## Wallet warning

The wallet uses one-time signatures.  
Each transfer consumes one key and the key cannot be reused.  
A wallet has 256 keys.  
When keys run out — create a new wallet and move funds there.  
Always export your `.ring` file and keep the secret phrase offline.

## Mining

- CPU only.
- Memory-hard PoW.
- Run `RingMiner.exe`, set node URL, threads and your wallet address, start.
- No pool required — you mine directly to your address.
- Hashrate and rewards depend on your CPU and network difficulty.

## Network status

Check current block height, mempool and nodes at:

- `nodes.txt` — public nodes list
- node `/stats` endpoint — chain stats
- node `/chain` endpoint — full chain
- node `/mempool` endpoint — pending transactions

## Security

- Secret phrase = full control over funds. Never share it.
- `.ring` file = secret phrase + address. Keep it offline.
- One-time signatures are consumed on every send. Do not reuse a key.
- Verify the recipient address before sending. Transactions are irreversible.

## Links

- Telegram: https://t.me/Rinngc
- Website: https://beeping-3.github.io/ring/index.html
