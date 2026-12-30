import { CONFIG } from './config.js';
import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';
import { initP2P, broadcast, responseLatestMsg } from './p2p.js';

function main() {
  ensureGenesis();
  initP2P();
  startApi();

  startMinter((block) => {
    broadcast(responseLatestMsg(block));
  });

  if (CONFIG.DEBUG) console.log('[node] ready');
}

main();