import { CONFIG } from './config.js';
import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';
import { startP2P, broadcast } from './p2p.js';

function main() {
  ensureGenesis();

  const seedPeers = process.argv.slice(2);
  startP2P(seedPeers);

  startApi((tx) => {
    broadcast({ type: 'NEW_TX', tx });
  });

  startMinter((block) => {
    broadcast({ type: 'NEW_BLOCK', block });
  });

  if (CONFIG.DEBUG) console.log('[node] ready');
}

main();
