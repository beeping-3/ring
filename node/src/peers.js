import db from './db.js';
import { CONFIG } from './config.js';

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

export function selfUrl() {
  return SELF_URL;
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
  }
}

export async function broadcastTx(tx) {
  const peers = randomPeers(3);
  await Promise.all(peers.map(p => httpJson(p + '/tx', 'POST', tx)));
}

export async function broadcastBlock(block) {
  const peers = randomPeers(8);
  await Promise.all(peers.map(p => httpJson(p + '/block', 'POST', block)));
}

export function startGossip() {
  gossipPeers().catch(() => {});
  setInterval(() => { gossipPeers().catch(() => {}); }, CONFIG.PEER_REFRESH_MS);
}