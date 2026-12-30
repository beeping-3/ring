import net from 'net';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '../data/blockchain.sqlite');

export function sendDbToPeer(ip, port) {
  if (!ip || !port) return;
  if (!fs.existsSync(DB_PATH)) return;
  const data = fs.readFileSync(DB_PATH);
  const client = net.connect(port, ip, () => {
    client.end(Buffer.concat([Buffer.from('db|||'), data]));
  });
  client.on('error', () => {});
}

export function startP2PServer(onDbReceived) {
  net.createServer((socket) => {
    const chunks = [];
    let handled = false;

    socket.on('data', (d) => {
      if (handled) return;
      chunks.push(d);
      const all = Buffer.concat(chunks);

      if (all.length >= 7 && all.subarray(0, 7).toString() === 'getdb|||') {
        handled = true;
        if (fs.existsSync(DB_PATH)) {
          const data = fs.readFileSync(DB_PATH);
          socket.end(Buffer.concat([Buffer.from('db|||'), data]));
        } else {
          socket.end();
        }
        return;
      }

      if (all.length >= 5 && all.subarray(0, 5).toString() === 'db|||') {
        handled = true;
        const content = all.subarray(5);
        if (content.length > 0) {
          fs.writeFileSync(DB_PATH, content);
          console.log('[p2p] db received, size', content.length);
          if (onDbReceived) onDbReceived();
        }
        socket.end();
      }
    });

    socket.on('error', () => {});
  }).listen(CONFIG.P2P_PORT, () => {
    console.log(`[p2p] listening on :${CONFIG.P2P_PORT}`);
  });
}

export function downloadDbFromPeer(ip, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, ip, () => {
      socket.write('getdb|||');
    });
    const chunks = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout'));
    }, 10000);
    socket.on('data', (d) => chunks.push(d));
    socket.on('end', () => {
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      if (all.length < 5 || all.subarray(0, 5).toString() !== 'db|||') {
        return reject(new Error('no db'));
      }
      resolve(all.subarray(5));
    });
    socket.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

export function watchDb(peers) {
  watchDb.lastMtime = null;
  const timer = setInterval(() => {
    if (!fs.existsSync(DB_PATH)) return;
    const stat = fs.statSync(DB_PATH);
    if (watchDb.lastMtime !== null && stat.mtimeMs === watchDb.lastMtime) return;
    watchDb.lastMtime = stat.mtimeMs;
    for (const [ip, port] of peers) sendDbToPeer(ip, port);
  }, 2000);
  return timer;
}