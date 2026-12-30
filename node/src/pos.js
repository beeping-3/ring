import db from './db.js';
import { sha256 } from './crypto.js';

export function selectValidator(prevHash) {
  const stakes = db.prepare('SELECT address, amount_units FROM stakes WHERE amount_units > 0').all();
  if (stakes.length === 0) return null;

  const total = stakes.reduce((s, x) => s + BigInt(x.amount_units), 0n);
  if (total <= 0n) return null;

  const seed = BigInt('0x' + sha256(prevHash + Date.now().toString()).slice(0, 16));
  const pick = seed % total;

  let acc = 0n;
  for (const s of stakes) {
    acc += BigInt(s.amount_units);
    if (pick < acc) return s.address;
  }
  return stakes[stakes.length - 1].address;
}