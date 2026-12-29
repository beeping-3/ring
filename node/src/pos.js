import db from './db.js';
import { sha256 } from './crypto.js';

export function selectValidator(prevHash) {
  const stakes = db.prepare('SELECT address, amount FROM stakes WHERE amount > 0').all();
  if (stakes.length === 0) return null;

  const total = stakes.reduce((s, x) => s + x.amount, 0);
  const seed = parseInt(sha256(prevHash + Date.now().toString()).slice(0, 8), 16);
  let r = (seed % 1000000) / 1000000 * total;

  for (const s of stakes) {
    r -= s.amount;
    if (r <= 0) return s.address;
  }
  return stakes[stakes.length - 1].address;
}