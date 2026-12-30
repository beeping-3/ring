import db from './db.js';
import { sha256 } from './crypto.js';

function toBigInt(v) {
  return BigInt(v || 0);
}

export function selectValidator(prevHash) {
  const stakes = db.prepare('SELECT address, amount FROM stakes').all()
    .filter(s => toBigInt(s.amount) > 0n);
  if (stakes.length === 0) return null;

  const total = stakes.reduce((sum, s) => sum + toBigInt(s.amount), 0n);
  const seed = BigInt('0x' + sha256(prevHash + Date.now().toString()).slice(0, 16));
  let r = seed % total;

  for (const s of stakes) {
    r -= toBigInt(s.amount);
    if (r < 0n) return s.address;
  }
  return stakes[stakes.length - 1].address;
}