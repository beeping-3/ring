import { CONFIG } from './config.js';
import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';
import { startGossip, addPeer, broadcastBlock } from './peers.js';

function main() {
  ensureGenesis();

  const seedPeers = process.argv.slice(2);
  for (const p of seedPeers) addPeer(p);

  startApi();
  startGossip();

  startMinter((block) => {
    broadcastBlock(block).catch(() => {});
  });

  if (CONFIG.DEBUG) console.log('[node] ready');
}

main();