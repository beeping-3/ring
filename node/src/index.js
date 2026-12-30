import { ensureGenesis } from './genesis.js';
import { startApi } from './api.js';
import { startMinter } from './minter.js';

ensureGenesis();
startApi();
startMinter();
console.log('[node] rng node started');