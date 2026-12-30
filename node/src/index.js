import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const DB_PATH = path.join(dataDir, 'blockchain.sqlite');

const peerArg = process.argv[2];
let peerIp = null, peerPort = null;
if (peerArg) {
  const [ip, port] = peerArg.replace(/^(ws|tcp):\/\//, '').split(':');
  peerIp = ip;
  peerPort = parseInt(port, 10);
}

async function main() {
  const p2p = await import('./p2p.js');

  if (peerIp && peerPort) {
    try {
      console.log('[sync] downloading db from', peerIp, peerPort);
      const dbData = await p2p.downloadDbFromPeer(peerIp, peerPort);
      fs.writeFileSync(DB_PATH, dbData);
      console.log('[sync] got db, size', dbData.length);
    } catch (e) {
      console.log('[sync] failed:', e.message);
    }
  }

  const { sha256, canonical } = await import('./crypto.js');
  globalThis.__ring_crypto = { sha256, canonical };

  const db = (await import('./db.js')).default;

  const { ensureGenesis } = await import('./genesis.js');
  ensureGenesis();

  const { startApi } = await import('./api.js');
  const { startMinter } = await import('./minter.js');

  p2p.startP2PServer();
  startApi();
  startMinter();

  if (peerIp && peerPort) {
    p2p.watchDb([[peerIp, peerPort]]);
  }

  console.log('[node] RingCoin node started');
}

main();