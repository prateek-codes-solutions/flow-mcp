// One headful Chrome per Google account, on the server's virtual display. flow-mcp attaches to the same Chrome over
// CDP (FLOW_MCP_HOME=accounts/<id>, FLOW_MCP_CDP_PORT=cdpBase+id), so the profile folder here must be the one
// flow-mcp's src/chrome.ts picks: <FLOW_MCP_HOME>/chrome-profile.
// No automation-hiding flags, no stealth, no user-agent changes: if Google blocks this server we say so honestly.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface ChromeConfig {
  home: string;
  cdpBase: number;
  display: string;
}

export const accountHome = (cfg: ChromeConfig, id: number) => join(cfg.home, "accounts", String(id));
export const profileDir = (cfg: ChromeConfig, id: number) => join(accountHome(cfg, id), "chrome-profile");
export const cdpPortFor = (cfg: ChromeConfig, id: number) => cfg.cdpBase + id;

const CHROME_PATHS = [
  process.env.FLOW_MCP_CHROME,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/opt/google/chrome/chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  // Local development on Windows, same places as src/chrome.ts.
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : undefined,
].filter((p): p is string => Boolean(p));

export function chromeArgs(cfg: ChromeConfig, id: number): string[] {
  return [
    `--user-data-dir=${profileDir(cfg, id)}`,
    `--remote-debugging-port=${cdpPortFor(cfg, id)}`,
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    // Xvfb windows count as hidden: without these Chrome slows timers and paints, which stalls Flow and the screencast.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    // A desktop-sized window, because flow-mcp drives Flow in this same Chrome. The sign-in tab alone is made
    // phone-shaped (430x932) by screencast.ts.
    "--window-size=1280,900",
    "--lang=en-US",
    "about:blank",
  ];
}

export function validAccountId(id: unknown): id is number {
  return Number.isInteger(id) && (id as number) > 0 && (id as number) < 10_000;
}

export async function cdpUp(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

const procs = new Map<number, ChildProcess>();
const starting = new Map<number, Promise<{ cdpPort: number }>>();

async function launch(cfg: ChromeConfig, id: number): Promise<{ cdpPort: number }> {
  const port = cdpPortFor(cfg, id);
  if (await cdpUp(port)) return { cdpPort: port };
  const exe = CHROME_PATHS.find((p) => existsSync(p));
  if (!exe) throw new Error("Google Chrome is not installed on the server.");
  mkdirSync(profileDir(cfg, id), { recursive: true });
  const child = spawn(exe, chromeArgs(cfg, id), {
    env: { ...process.env, DISPLAY: cfg.display, LANG: "en_US.UTF-8" },
    stdio: "ignore",
    windowsHide: true,
  });
  procs.set(id, child);
  child.on("exit", () => {
    if (procs.get(id) === child) procs.delete(id);
  });
  child.on("error", () => procs.delete(id));
  for (let i = 0; i < 60; i++) {
    if (await cdpUp(port)) return { cdpPort: port };
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill();
  throw new Error("The server's Chrome for this account did not start. Try again in a minute.");
}

// Reuses the account's Chrome when its debugging port answers, otherwise starts it. Chrome stays running: flow-mcp
// needs it, so there is no idle shutdown.
export function ensureChrome(cfg: ChromeConfig, id: number): Promise<{ cdpPort: number }> {
  if (!validAccountId(id)) return Promise.reject(new Error("That Google account was not found."));
  const pending = starting.get(id);
  if (pending) return pending;
  const p = launch(cfg, id).finally(() => starting.delete(id));
  starting.set(id, p);
  return p;
}

// Stops a Chrome this process started. A Chrome started by someone else (flow-mcp after a crash) is left alone.
// Resolves when it has really ended, so the next start never meets its still-open port or profile.
export async function stop(id: number): Promise<boolean> {
  const child = procs.get(id);
  if (!child) return false;
  procs.delete(id);
  if (child.exitCode !== null || child.signalCode !== null) return true;
  const ended = new Promise((r) => child.once("exit", r));
  child.kill();
  const force = setTimeout(() => child.kill("SIGKILL"), 8000);
  await ended;
  clearTimeout(force);
  return true;
}

export const running = () => [...procs.keys()];
