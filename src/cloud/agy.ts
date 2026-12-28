// Each friend's own Antigravity CLI sign-in. agy keeps its sign-in under the home folder (~/.gemini/...), so giving
// every friend their own HOME (USERPROFILE on Windows) keeps the sign-ins apart. Never one shared account.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { geminiKey } from "../gemini.js";
import { geminiScripts } from "./gemini-script.js";

const IS_WIN = process.platform === "win32";
const LOGIN_TIMEOUT_MS = 10 * 60_000;

export const agyHome = (home: string, userId: number) => join(home, "agy", String(userId));

// UGC_CLOUD_SHARED_AGY=1: every script is written with the owner's own Antigravity on this machine. Friends then have no
// Antigravity sign-in at all, so they can neither see the owner's address nor replace the owner's sign-in.
export const sharedAgy = () => process.env.UGC_CLOUD_SHARED_AGY === "1" || geminiScripts();

export function agyEnv(home: string, userId: number): Record<string, string> {
  if (sharedAgy()) return {};
  const dir = agyHome(home, userId);
  return {
    HOME: dir,
    USERPROFILE: dir,
    // In case the server itself runs with XDG folders set: they would otherwise be shared by every friend.
    XDG_CONFIG_HOME: join(dir, ".config"),
    XDG_DATA_HOME: join(dir, ".local", "share"),
    XDG_CACHE_HOME: join(dir, ".cache"),
    XDG_STATE_HOME: join(dir, ".local", "state"),
  };
}

// "Signed in as someone@gmail.com (Google OAuth)." (agy 1.6.3, `agy login --status`)
export function parseEmail(out: string): string | null {
  return /Signed in as\s+(\S+@[^\s()]+?)[.,]?(?:\s|$)/i.exec(out)?.[1] ?? null;
}

// The sign-in link `agy login --no-browser` prints.
export function parseLoginUrl(out: string): string | null {
  return /https:\/\/\S+/.exec(out)?.[0] ?? null;
}

let found: string | null = null;
export function findAgy(): string | null {
  if (found) return found;
  try {
    const hits = execFileSync(IS_WIN ? "where" : "which", ["agy"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    found = (IS_WIN ? hits.find((p) => /\.exe$/i.test(p)) : hits[0]) ?? null;
  } catch {
    // Not on PATH.
  }
  found ??=
    [
      "/usr/local/bin/agy",
      join(homedir(), ".local", "bin", "agy"),
      process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : undefined,
    ].find((p): p is string => Boolean(p) && existsSync(p!)) ?? null;
  return found;
}

function exe(): string {
  const p = findAgy();
  if (!p) throw new Error("Antigravity (agy) is not installed on the server. Ask the owner to install it.");
  return p;
}

function run(home: string, userId: number, args: string[], timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((ok) => {
    const child = spawn(exe(), args, { env: { ...process.env, ...agyEnv(home, userId) }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b));
    child.stderr.on("data", (b: Buffer) => (out += b));
    const t = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => (clearTimeout(t), ok({ code: null, out: out + e.message })));
    child.on("close", (code) => (clearTimeout(t), ok({ code, out })));
  });
}

export async function agyStatus(home: string, userId: number): Promise<{ signedIn: boolean; email: string | null; shared?: boolean }> {
  if (geminiScripts()) return { signedIn: Boolean(geminiKey()), email: null, shared: true };
  if (!sharedAgy()) mkdirSync(agyHome(home, userId), { recursive: true });
  const r = await run(home, userId, ["login", "--status"], 30_000);
  if (sharedAgy()) return { signedIn: r.code === 0, email: null, shared: true };
  return r.code === 0 ? { signedIn: true, email: parseEmail(r.out) } : { signedIn: false, email: null };
}

interface Pending {
  child: ChildProcess;
  url: string;
  out: string;
  exited: Promise<number | null>;
  submitting?: Promise<CodeResult>;
}
type CodeResult = { signedIn: boolean; email: string | null; reason?: string };
const pending = new Map<number, Pending>(); // userId -> the one waiting `agy login --no-browser`

// Starts `agy login --no-browser` for this friend and returns the link it prints. The process waits for the code;
// asking again while it waits returns the same link.
export function startLogin(home: string, userId: number): Promise<{ url: string }> {
  const p = pending.get(userId);
  if (p && p.child.exitCode === null) return Promise.resolve({ url: p.url });
  mkdirSync(agyHome(home, userId), { recursive: true });
  const child = spawn(exe(), ["login", "--no-browser"], { env: { ...process.env, ...agyEnv(home, userId) }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const entry: Pending = {
    child,
    url: "",
    out: "",
    exited: new Promise((r) => child.on("close", r)),
  };
  child.stdin!.on("error", () => {}); // agy may quit just as the code is written; unhandled, that EPIPE stops the whole server
  const killer = setTimeout(() => child.kill(), LOGIN_TIMEOUT_MS);
  void entry.exited.then(() => {
    clearTimeout(killer);
    if (pending.get(userId) === entry) pending.delete(userId);
  });
  pending.set(userId, entry);
  return new Promise((ok, fail) => {
    const giveUp = setTimeout(() => {
      child.kill();
      fail(new Error("Antigravity did not give a sign-in link. Try again in a minute."));
    }, 30_000);
    const onData = (b: Buffer) => {
      entry.out += b;
      const url = parseLoginUrl(entry.out);
      // Wait for the line to finish so a link split across two reads is not cut short.
      if (url && !entry.url && /https:\/\/\S+\s/.test(entry.out)) {
        entry.url = url;
        clearTimeout(giveUp);
        ok({ url });
      }
    };
    child.stdout!.on("data", onData);
    child.stderr!.on("data", onData);
    child.on("error", (e) => (clearTimeout(giveUp), fail(new Error(`Antigravity could not start: ${e.message}`))));
    void entry.exited.then(() => {
      clearTimeout(giveUp);
      if (!entry.url) fail(new Error("Antigravity stopped before giving a sign-in link. Try again."));
    });
  });
}

// Gives the code the friend copied from Google to the waiting `agy login`, then reports whether they are signed in.
// A second tap while the first is still being checked gets the first one's answer: a code works only once.
export async function submitCode(home: string, userId: number, code: string): Promise<CodeResult> {
  const p = pending.get(userId);
  if (!p || p.child.exitCode !== null || p.child.signalCode !== null) return { signedIn: false, email: null, reason: "expired" };
  return (p.submitting ??= send(p, home, userId, code));
}

// A code copied out of the address bar is URL-encoded ("4%2F0A..."); agy wants it plain. A full link is passed as it is.
export function cleanCode(code: string): string {
  const c = code.replace(/\s+/g, "");
  if (!/%2f/i.test(c) || c.includes("://")) return c;
  try {
    return decodeURIComponent(c);
  } catch {
    return c;
  }
}

async function send(p: Pending, home: string, userId: number, code: string): Promise<CodeResult> {
  const mark = p.out.length;
  p.child.stdin!.write(`${cleanCode(code)}\n`);
  const done = await Promise.race([p.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 60_000).unref())]);
  if (!done) p.child.kill();
  const s = await agyStatus(home, userId);
  if (s.signedIn) return s;
  // Only Google's own error word (e.g. invalid_grant) is kept: never the code or the link.
  return { ...s, reason: !done ? "timeout" : (/"(invalid_[a-z]+|access_denied)"/.exec(p.out.slice(mark))?.[1] ?? "unknown") };
}

export const loginPending = (userId: number) => {
  const p = pending.get(userId);
  return Boolean(p && p.child.exitCode === null);
};
