import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.RING_DATA || path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const DB_PATH = path.join(dataDir, 'blockchain.sqlite');

const peerArg = process.argv[2];
let peerUrl = null;
if (peerArg) {
  peerUrl = peerArg.replace(/^(ws|tcp):\/\//, 'http://');
  if (!/^https?:\/\//.test(peerUrl)) peerUrl = 'http://' + peerUrl;
}

async function main() {
  const p2p = await import('./p2p.js');

  if (peerUrl) {
    try {
      console.log('[sync] downloading db from', peerUrl);
      const dbData = await p2p.downloadDbFromPeer(peerUrl);
      fs.writeFileSync(DB_PATH, dbData);
      console.log('[sync] got db, size', dbData.length);
    } catch (e) {
      console.log('[sync] failed:', e.message);
    }
  }

  const { sha256, canonical } = await import('./crypto.js');
  globalThis.__ring_crypto = { sha256, canonical };

  await import('./db.js');

  const { ensureGenesis } = await import('./genesis.js');
  ensureGenesis();

  const { startApi } = await import('./api.js');
  const { startMinter } = await import('./minter.js');

  p2p.startP2PServer();
  startApi();
  startMinter();

  if (peerUrl) {
    p2p.watchDb([peerUrl]);
  }

  console.log('[node] RingCoin node started');
}

main();