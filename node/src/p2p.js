import db from './db.js';
import { CONFIG } from './config.js';
import { applyNextBlock } from './minter.js';

const SELF_URL = (process.env.PUBLIC_URL || `http://127.0.0.1:${CONFIG.API_PORT}`).replace(/\/$/, '');
const PEERS = process.env.PEERS ? process.env.PEERS.split(',').map(s => s.trim()).filter(Boolean) : [];

const peerSet = new Set(PEERS);

function normalize(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let u = raw.trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  return u.replace(/\/$/, '');
}

export function getPeerCount() {
  return peerSet.size;
}

export function getPeerList() {
  return Array.from(peerSet);
}

export function addPeer(raw) {
  const n = normalize(raw);
  if (!n || n === SELF_URL) return false;
  peerSet.add(n);
  return true;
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
    const res = await fetch(url, opts);
    if (!res.ok) return { ok: false };
    const data = await res.json().catch(() => null);
    return { ok: true, data };
  } catch (_) {
    return { ok: false };
  }
}

export async function gossipPeers() {
  for (const peer of Array.from(peerSet).slice(0, 5)) {
    const url = SELF_URL ? `${peer}/p2p/peers?url=${encodeURIComponent(SELF_URL)}` : `${peer}/p2p/peers`;
    const r = await httpJson(url, 'GET');
    if (r.ok && r.data && Array.isArray(r.data.peers)) {
      for (const p of r.data.peers) addPeer(p);
    }
  }
}

export async function syncWithPeers() {
  const local = db.prepare('SELECT idx FROM blocks ORDER BY idx DESC LIMIT 1').get();
  const localHeight = local ? local.idx : -1;
  for (const peer of Array.from(peerSet).slice(0, 5)) {
    const r = await httpJson(peer + `/p2p/blocks?from=${localHeight + 1}&limit=50`, 'GET');
    if (!r.ok || !r.data || !Array.isArray(r.data.blocks)) continue;
    for (const b of r.data.blocks) {
      const res = applyNextBlock(b);
      if (!res.ok) break;
    }
  }
}

export async function broadcastTx(tx) {
  for (const p of Array.from(peerSet).slice(0, 5)) {
    httpJson(p + '/p2p/tx', 'POST', tx).catch(() => {});
  }
}

export async function broadcastBlock(block) {
  for (const p of Array.from(peerSet).slice(0, 5)) {
    httpJson(p + '/p2p/block', 'POST', block).catch(() => {});
  }
}

export function startP2P() {
  gossipPeers().catch(() => {});
  syncWithPeers().catch(() => {});
  setInterval(() => { gossipPeers().catch(() => {}); }, CONFIG.PEER_REFRESH_MS);
  setInterval(() => { syncWithPeers().catch(() => {}); }, 5000);
}
