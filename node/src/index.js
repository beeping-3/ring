import { CONFIG } from './config.js';
import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';
import { startP2P, broadcastBlock } from './p2p.js';

function main() {
  ensureGenesis();
  startApi();
  startP2P();
  startMinter((block) => {
    broadcastBlock(block);
  });
}

main();
