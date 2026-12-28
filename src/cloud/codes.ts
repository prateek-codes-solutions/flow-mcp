// UGC Ad Maker Cloud: paywall codes and what a user is entitled to. A code is 16 Crockford base32 chars (80 random
// bits), shown as XXXX-XXXX-XXXX-XXXX; only sha256 of the normalised code is stored.
import { randomBytes } from "node:crypto";
import { sha256 } from "./auth.js";
import { one, run, tx, type Db } from "./db.js";
import { HttpError } from "./types.js";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DAY = 86_400_000;

export function generateCode(): string {
  const bytes = randomBytes(10);
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = 15; i >= 0; i--) out += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return out;
}

export const displayCode = (c: string) => c.match(/.{4}/g)!.join("-");

// Case, dashes and spaces never matter; Crockford's look-alikes (O, I, L) read as 0 and 1.
export const normalizeCode = (s: string) =>
  s
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");

export const hashCode = (s: string) => sha256(normalizeCode(s));

export interface Entitlement {
  adsLeft: number;
  until: number;
}

export function entitlement(db: Db, userId: number): Entitlement {
  const r = one(db, "SELECT ads_left, until FROM entitlements WHERE user_id = ?", userId);
  return { adsLeft: Number(r?.ads_left ?? 0), until: Number(r?.until ?? 0) };
}

export interface Today {
  used: number;
  limit: number | null;
  left: number | null;
  resetsAt: number;
}

// Ads this person started today, by the server's own calendar day. An ad that ended with nothing spent does not count.
export function today(db: Db, userId: number, limit: number, now = Date.now()): Today {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const from = day.getTime();
  day.setDate(day.getDate() + 1);
  const used = Number(one(db, "SELECT COUNT(*) AS n FROM jobs WHERE user_id = ? AND confirmed >= ?", userId, from)!.n);
  return { used, limit: limit || null, left: limit ? Math.max(0, limit - used) : null, resetsAt: day.getTime() };
}

export function checkToday(db: Db, userId: number, limit: number): void {
  if (today(db, userId, limit).left === 0) throw new HttpError(429, `You have made ${limit === 1 ? "your ad" : `your ${limit} ads`} for today. You can make more tomorrow.`);
}

export const canMakeAd = (e: Entitlement, now = Date.now()) => e.until > now || e.adsLeft > 0;

export function createCodes(db: Db, o: { kind: "ads" | "days"; amount: number; count: number; expires: number | null; note: string | null }): string[] {
  return tx(db, () =>
    Array.from({ length: o.count }, () => {
      const code = generateCode();
      run(db, "INSERT INTO codes(code_hash, kind, amount, created, expires, note) VALUES (?, ?, ?, ?, ?, ?)", hashCode(code), o.kind, o.amount, Date.now(), o.expires, o.note);
      return displayCode(code);
    }),
  );
}

// Once only: the UPDATE claims the code inside the transaction, so two redeems of one code can never both succeed.
export function redeem(db: Db, userId: number, input: string): Entitlement {
  const code = normalizeCode(String(input ?? ""));
  if (!/^[0-9A-HJKMNP-TV-Z]{16}$/.test(code)) throw new HttpError(400, "That code does not look right. It has 16 letters and numbers, like ABCD-EFGH-JKMN-PQRS.");
  const now = Date.now();
  return tx(db, () => {
    const c = one(db, "SELECT kind, amount FROM codes WHERE code_hash = ? AND redeemed_by IS NULL AND (expires IS NULL OR expires > ?)", hashCode(code), now);
    if (!c || Number(run(db, "UPDATE codes SET redeemed_by = ?, redeemed_at = ? WHERE code_hash = ? AND redeemed_by IS NULL", userId, now, hashCode(code)).changes) !== 1)
      throw new HttpError(400, "That code is not valid, has expired, or was already used.");
    run(db, "INSERT OR IGNORE INTO entitlements(user_id) VALUES (?)", userId);
    if (c.kind === "ads") run(db, "UPDATE entitlements SET ads_left = ads_left + ? WHERE user_id = ?", Number(c.amount), userId);
    else run(db, "UPDATE entitlements SET until = MAX(until, ?) + ? WHERE user_id = ?", now, Number(c.amount) * DAY, userId);
    return entitlement(db, userId);
  });
}

// Inside the caller's transaction. Returns 1 when an ad was taken, 0 when an active days pass covers it.
export function charge(db: Db, userId: number, now = Date.now()): 0 | 1 {
  if (entitlement(db, userId).until > now) return 0;
  if (Number(run(db, "UPDATE entitlements SET ads_left = ads_left - 1 WHERE user_id = ? AND ads_left > 0", userId).changes) === 1) return 1;
  throw new HttpError(402, "You have no ads left. Redeem a code to make more.");
}

export const giveBack = (db: Db, userId: number) => run(db, "UPDATE entitlements SET ads_left = ads_left + 1 WHERE user_id = ?", userId);
