import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.RING_DATA || path.join(__dirname, '../data');
const DB_PATH = path.join(dataDir, 'blockchain.sqlite');

export function startP2PServer() {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  app.get('/p2p/db', (_req, res) => {
    if (!fs.existsSync(DB_PATH)) return res.status(404).json({ error: 'no db' });
    res.setHeader('Content-Type', 'application/octet-stream');
    res.send(fs.readFileSync(DB_PATH));
  });

  app.post('/p2p/db', (req, res) => {
    try {
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body.data || '', 'base64');
      if (!buf.length) return res.status(400).json({ error: 'empty' });
      fs.writeFileSync(DB_PATH, buf);
      console.log('[p2p] db received, size', buf.length);
      res.json({ ok: true, size: buf.length });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  const port = Number(process.env.P2P_PORT || CONFIG.P2P_PORT);
  app.listen(port, () => {
    console.log(`[p2p] listening on :${port}`);
  });
}

export async function downloadDbFromPeer(baseUrl) {
  const url = baseUrl.replace(/\/$/, '') + '/p2p/db';
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const ab = await r.arrayBuffer();
  return Buffer.from(ab);
}

export async function sendDbToPeer(baseUrl) {
  if (!fs.existsSync(DB_PATH)) return;
  const data = fs.readFileSync(DB_PATH);
  const url = baseUrl.replace(/\/$/, '') + '/p2p/db';
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: data,
  });
}

export function watchDb(peers) {
  watchDb.lastMtime = null;
  setInterval(async () => {
    if (!fs.existsSync(DB_PATH)) return;
    const stat = fs.statSync(DB_PATH);
    if (watchDb.lastMtime !== null && stat.mtimeMs === watchDb.lastMtime) return;
    watchDb.lastMtime = stat.mtimeMs;
    for (const baseUrl of peers) {
      try { await sendDbToPeer(baseUrl); } catch (_) {}
    }
  }, 2000);
}