import { CONFIG } from './config.js';
import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';
import { startP2P, broadcastBlock } from './p2p.js';

console.log('====================================');
console.log('[node] starting');
console.log('[node] HTTP_PORT =', CONFIG.API_PORT);
console.log('[node] PUBLIC_URL =', process.env.PUBLIC_URL || '(auto)');
console.log('[node] PEERS =', process.env.PEERS || '(none)');
console.log('[node] DATA =', process.env.RING_DATA || 'default');
console.log('====================================');

function main() {
  ensureGenesis();
  startApi();
  startP2P();
  startMinter((block) => {
    broadcastBlock(block).catch(() => {});
  });
  console.log('[node] ready');
}

main();
