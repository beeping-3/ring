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
  const hash = sha256(pubkeyHex);
  return CONFIG.ADDRESS_PREFIX + hash.slice(0, 40);
}

export function isValidAddress(addr) {
  if (typeof addr !== 'string') return false;
  return addr.toLowerCase().startsWith(CONFIG.ADDRESS_PREFIX) && addr.length >= 20;
}

export function verifySignature(pubkeyHex, message, signatureHex) {
  try {
    const pubKey = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from('302a300506032b6570032100', 'hex'),
        Buffer.from(pubkeyHex, 'hex'),
      ]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, Buffer.from(message), pubKey, Buffer.from(signatureHex, 'hex'));
  } catch (e) {
    return false;
  }
}