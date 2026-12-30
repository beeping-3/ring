import db from './db.js';
import { sha256 } from './crypto.js';

function toBigInt(v) {
  return BigInt(v || 0);
}

export function selectValidator(prevHash, height) {
  const stakes = db.prepare('SELECT address, amount FROM stakes').all()
    .map(s => ({ address: s.address, amount: toBigInt(s.amount) }))
    .filter(s => s.amount > 0n)
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));

  if (stakes.length === 0) return null;

  const total = stakes.reduce((sum, s) => sum + s.amount, 0n);
  const seed = BigInt('0x' + sha256(`${prevHash}:${height}`).slice(0, 32));
  let r = seed % total;

  for (const s of stakes) {
    if (r < s.amount) return s.address;
    r -= s.amount;
  }
  return stakes[stakes.length - 1].address;
}
