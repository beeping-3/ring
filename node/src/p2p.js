import db from './db.js';
import { CONFIG } from './config.js';
import { applyNextBlock } from './minter.js';

const SELF_URL = (process.env.PUBLIC_URL || `http://127.0.0.1:${CONFIG.API_PORT}`).replace(/\/$/, '');
const PEERS = process.env.PEERS ? process.env.PEERS.split(',').map(s => s.trim()).filter(Boolean) : [];

let peerSet = new Set(PEERS.map(normalize));

function log(...args) {
  console.log('[p2p]', ...args);
}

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
  if (peerSet.has(n)) return false;
  peerSet.add(n);
  log('added peer', n);
  return true;
}

export function selfUrl() {
  return SELF_URL;
}

function getAllBlocks() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx ASC').all();
}

function getLatestBlock() {
  return db.prepare('SELECT * FROM blocks ORDER BY idx DESC LIMIT 1').get() || null;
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
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  }
}

export async function gossipPeers() {
  for (const peer of Array.from(peerSet).slice(0, 5)) {
    const url = SELF_URL ? `${peer}/p2p/peers?url=${encodeURIComponent(SELF_URL)}` : `${peer}/p2p/peers`;
    const r = await httpJson(url, 'GET');
    if (!r.ok || !r.data || !Array.isArray(r.data.peers)) continue;
    for (const p of r.data.peers) addPeer(p);
  }
}

export async function syncWithPeers() {
  const local = db.prepare('SELECT idx FROM blocks ORDER BY idx DESC LIMIT 1').get();
  const localHeight = local ? local.idx : -1;

  for (const peer of Array.from(peerSet).slice(0, 5)) {
    const r = await httpJson(peer + `/p2p/blocks?from=${localHeight + 1}&limit=50`, 'GET');
    if (!r.ok || !r.data || !Array.isArray(r.data.blocks) || r.data.blocks.length === 0) continue;
    log(`sync from ${peer}: got ${r.data.blocks.length} blocks`);
    for (const b of r.data.blocks) {
      const res = applyNextBlock(b);
      if (!res.ok) {
        log('sync block', b.idx, 'rejected:', res.error);
        break;
      }
      log('sync applied block', b.idx);
    }
  }
}

export async function broadcastTx(tx) {
  const peers = Array.from(peerSet).slice(0, 5);
  await Promise.all(peers.map(p => httpJson(p + '/p2p/tx', 'POST', tx)));
}

export async function broadcastBlock(block) {
  const peers = Array.from(peerSet).slice(0, 5);
  log('broadcast block', block.idx, 'to', peers.length, 'peers');
  await Promise.all(peers.map(p => httpJson(p + '/p2p/block', 'POST', block)));
}

export function startP2P() {
  log('self:', SELF_URL);
  log('initial peers:', PEERS.length ? PEERS.join(', ') : '(none)');
  gossipPeers().catch(() => {});
  syncWithPeers().catch(() => {});
  setInterval(() => { gossipPeers().catch(() => {}); }, CONFIG.PEER_REFRESH_MS);
  setInterval(() => { syncWithPeers().catch(() => {}); }, 5000);
}
