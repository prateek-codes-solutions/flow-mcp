// UGC Ad Maker Cloud: invites, sessions, the CSRF header and in-memory rate limits. Only sha256 of a token is stored.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { all, one, run, tx, type Db } from "./db.js";
import type { User } from "./types.js";

export const COOKIE = "ugc_s";
export const SESSION_MS = 180 * 86_400_000;
export const INVITE_MS = 7 * 86_400_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

export function createUser(db: Db, name: string): number {
  return Number(run(db, "INSERT INTO users(name, created) VALUES (?, ?)", name, Date.now()).lastInsertRowid);
}

// A one-time sign-up link token, valid 7 days. Earlier unused invites for the user stay valid until they expire.
export function createInvite(db: Db, userId: number): string {
  const token = newToken();
  run(db, "INSERT INTO invites(token_hash, user_id, expires) VALUES (?, ?, ?)", sha256(token), userId, Date.now() + INVITE_MS);
  return token;
}

// Uses the invite up and opens a session. null when the token is unknown, used, expired, or the user is disabled.
export function acceptInvite(db: Db, token: string): { session: string; user: User } | null {
  if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
  const now = Date.now();
  return tx(db, () => {
    const inv = one(db, "SELECT i.user_id, u.name FROM invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = ? AND i.used = 0 AND i.expires > ? AND u.disabled = 0", sha256(token), now);
    if (!inv) return null;
    run(db, "UPDATE invites SET used = 1 WHERE token_hash = ?", sha256(token));
    const session = newToken();
    run(db, "INSERT INTO sessions(token_hash, user_id, created, expires) VALUES (?, ?, ?, ?)", sha256(session), inv.user_id, now, now + SESSION_MS);
    return { session, user: { id: Number(inv.user_id), name: String(inv.name) } };
  });
}

export function sessionUser(db: Db, token: string | null): User | null {
  if (!token) return null;
  const r = one(db, "SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires > ? AND u.disabled = 0", sha256(token), Date.now());
  return r ? { id: Number(r.id), name: String(r.name) } : null;
}

export const endSession = (db: Db, token: string | null) => token && run(db, "DELETE FROM sessions WHERE token_hash = ?", sha256(token));

export function disableUser(db: Db, userId: number): boolean {
  return tx(db, () => {
    const changed = Number(run(db, "UPDATE users SET disabled = 1 WHERE id = ?", userId).changes);
    run(db, "DELETE FROM sessions WHERE user_id = ?", userId);
    return changed === 1;
  });
}

export function readCookie(req: IncomingMessage, name = COOKIE): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=") || null;
  }
  return null;
}

// Secure unless the page is opened on this machine itself (no TLS there).
export function cookieHeader(req: IncomingMessage, value: string, maxAgeMs: number): string {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  const secure = host === "127.0.0.1" || host === "localhost" ? "" : "; Secure";
  return `${COOKIE}=${value}; HttpOnly${secure}; SameSite=Strict; Path=/; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
}

// Behind Caddy the client is the last X-Forwarded-For entry (Caddy appends it and drops untrusted ones). The server only
// listens on 127.0.0.1, so the header always comes from Caddy or from this machine.
export function clientIp(req: IncomingMessage): string {
  const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return xff.at(-1) ?? req.socket.remoteAddress ?? "?";
}

// ponytail: in-memory sliding window, forgotten on restart and per process; fine for one server, move to SQLite if not.
export class RateLimit {
  private hits = new Map<string, number[]>();

  // true = allowed (and counted), false = over the limit.
  hit(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const list = (this.hits.get(key) ?? []).filter((t) => t > now - windowMs);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => t > now - 86_400_000)) this.hits.delete(k);
    return true;
  }
}

export const userBrands = (db: Db, userId: number) =>
  all(db, "SELECT b.id, b.name FROM brands b JOIN user_brands ub ON ub.brand_id = b.id WHERE ub.user_id = ? ORDER BY b.name", userId).map((b) => ({ id: Number(b.id), name: String(b.name) }));

export const ownsBrand = (db: Db, userId: number, brandId: number) => Boolean(one(db, "SELECT 1 FROM user_brands WHERE user_id = ? AND brand_id = ?", userId, brandId));
