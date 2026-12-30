import crypto from 'crypto';
import { CONFIG } from './config.js';

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function canonical(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(canonical).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

export function addressFromPubkey(pubkeyHex) {
  if (typeof pubkeyHex !== 'string') return '';
  const hash = sha256(pubkeyHex.toLowerCase());
  return CONFIG.ADDRESS_PREFIX + hash.slice(0, 40);
}

export function isValidAddress(addr) {
  if (typeof addr !== 'string') return false;
  return addr.startsWith(CONFIG.ADDRESS_PREFIX) && addr.length === 43;
}

export function verifySignature(pubkeyHex, message, signatureHex) {
  try {
    if (typeof pubkeyHex !== 'string' || typeof signatureHex !== 'string') return false;
    const rawPub = Buffer.from(pubkeyHex.toLowerCase(), 'hex');
    const rawSig = Buffer.from(signatureHex.toLowerCase(), 'hex');
    if (rawPub.length !== 32 || rawSig.length !== 64) return false;
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const derKey = Buffer.concat([spkiPrefix, rawPub]);
    const keyObj = crypto.createPublicKey({ key: derKey, format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(message, 'utf8'), keyObj, rawSig);
  } catch (_) {
    return false;
  }
}
