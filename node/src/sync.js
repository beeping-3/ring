import db from './db.js';
import { CONFIG } from './config.js';
import { applyRemoteBlock, reorgToChain } from './minter.js';

const SELF_URL = (process.env.PUBLIC_URL || `http://127.0.0.1:${CONFIG.API_PORT}`).replace(/\/$/, '');

export function normalizePeer(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let u = raw.trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  u = u.replace(/\/$/, '');
  return u;
}

export function getPeers() {
  return db.prepare('SELECT url FROM peers').all().map(r => r.url);
}

export function addPeer(raw) {
  const n = normalizePeer(raw);
  if (!n || n === SELF_URL) return false;
  const res = db.prepare('INSERT OR IGNORE INTO peers (url, last_seen) VALUES (?, ?)').run(n, Date.now());
  return res.changes > 0;
}

export function touchPeer(url) {
  db.prepare('UPDATE peers SET last_seen = ? WHERE url = ?').run(Date.now(), url);
}

export function randomPeers(count) {
  const all = getPeers();
  for (let i = all.length - 1; i > 0; --i) {
    const j = Math.floor(Math.random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all.slice(0, count);
}

async function httpJson(url, method, body) {
  try {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    opts.signal = ctrl.signal;
    const res = await fetch(url, opts);
    clearTimeout(t);
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => null);
    return { ok: true, status: res.status, data };
  } catch (_) {
    return { ok: false, status: 0 };
  }
}

export async function gossipPeers() {
  for (const peer of randomPeers(3)) {
    const url = SELF_URL ? `${peer}/peers?url=${encodeURIComponent(SELF_URL)}` : `${peer}/peers`;
    const r = await httpJson(url, 'GET');
    if (!r.ok || !r.data || !Array.isArray(r.data.peers)) continue;
    touchPeer(peer);
    for (const p of r.data.peers) addPeer(p);
    if (r.data.you) addPeer(r.data.you);
  }
}

export async function syncWithPeers() {
  const local = db.prepare('SELECT idx, hash FROM blocks ORDER BY idx DESC LIMIT 1').get();
  const localHeight = local ? local.idx : -1;

  for (const peer of randomPeers(5)) {
    const r = await httpJson(peer + '/blocks?from=0&limit=' + CONFIG.MAX_SYNC_BATCH, 'GET');
    if (!r.ok || !r.data || !Array.isArray(r.data.blocks) || r.data.blocks.length === 0) continue;
    touchPeer(peer);

    const blocks = r.data.blocks;
    const remoteTip = blocks[blocks.length - 1];
    if (typeof remoteTip.idx !== 'number' || remoteTip.idx <= localHeight) continue;

    if (remoteTip.idx - localHeight === 1) {
      if (applyRemoteBlock(remoteTip)) {
        if (CONFIG.DEBUG) console.log('[sync] applied block', remoteTip.idx, 'from', peer);
      }
      continue;
    }

    const hashes = new Set(blocks.map(b => b.hash));
    let commonIdx = -1;
    for (let i = localHeight; i >= 0; --i) {
      const row = db.prepare('SELECT hash FROM blocks WHERE idx = ?').get(i);
      if (row && hashes.has(row.hash)) { commonIdx = i; break; }
    }

    if (commonIdx >= 0 && commonIdx < remoteTip.idx) {
      const fetched = [];
      let cursor = commonIdx + 1;
      let failed = false;
      while (cursor <= remoteTip.idx) {
        const rr = await httpJson(peer + `/blocks?from=${cursor}&limit=${CONFIG.MAX_SYNC_BATCH}`, 'GET');
        if (!rr.ok || !rr.data || !Array.isArray(rr.data.blocks) || rr.data.blocks.length === 0) {
          failed = true;
          break;
        }
        fetched.push(...rr.data.blocks);
        cursor = rr.data.blocks[rr.data.blocks.length - 1].idx + 1;
      }
      if (!failed && fetched.length > 0) {
        if (reorgToChain(fetched)) {
          if (CONFIG.DEBUG) console.log('[sync] reorged to', remoteTip.idx, 'from', peer);
        }
      }
    }
  }
}

export async function broadcastTx(tx) {
  const peers = randomPeers(3);
  await Promise.all(peers.map(p => httpJson(p + '/tx', 'POST', tx)));
}

export async function broadcastBlock(block) {
  const peers = randomPeers(4);
  await Promise.all(peers.map(p => httpJson(p + '/block', 'POST', block)));
}

export function startSync() {
  setInterval(() => { gossipPeers().catch(() => {}); }, CONFIG.PEER_REFRESH_MS);
  setInterval(() => { syncWithPeers().catch(() => {}); }, CONFIG.SYNC_INTERVAL_MS);
}
