import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

const DB_PATH = path.join(dataDir, 'blockchain.sqlite');
const peers = process.argv.slice(2).filter(a => a.startsWith('ws://') || a.startsWith('tcp://'));

async function main() {
  if (peers.length > 0) {
    console.log('[sync] trying peers:', peers);
    const p2p = await import('./p2p.js');
    let got = null;
    for (const url of peers) {
      try {
        console.log('[sync] downloading db from', url);
        got = await p2p.downloadDbFromPeer(url);
        console.log('[sync] got db, size', got.length);
        break;
      } catch (e) {
        console.log('[sync] failed from', url, e.message);
      }
    }
    if (got) {
      if (fs.existsSync(DB_PATH)) fs.unlinkSync(DB_PATH);
      fs.writeFileSync(DB_PATH, got);
      console.log('[sync] local db replaced with peer db');
    } else {
      console.log('[sync] no peer db, using local');
    }
  }

  const db = (await import('./db.js')).default;
  const { sha256, canonical } = await import('./crypto.js');
  globalThis.__ring_crypto = { sha256, canonical };

  const p2p = await import('./p2p.js');
  p2p.setDb(db);

  const { ensureGenesis } = await import('./genesis.js');
  ensureGenesis();

  const { startApi } = await import('./api.js');
  const { startMinter } = await import('./minter.js');

  p2p.startP2PServer();
  startApi();
  startMinter();

  p2p.connectPeers(peers);
  console.log('[node] RingCoin node started');
}

main();