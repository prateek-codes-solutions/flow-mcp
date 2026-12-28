#!/usr/bin/env node
// UGC Ad Maker: a one-click local app. A page on 127.0.0.1:8850 takes a product photo, a model photo and a few lines of
// text; Antigravity (agy) writes the script; one flow-mcp worker per Google account makes the clips in Flow, one at a
// time; ffmpeg joins them. Any failure stops the whole ad before more credits are spent - nothing is ever retried.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IS_WIN, openUrl } from "./platform.js";
import { inside, readBody, sendFile } from "./server.js";
import {
  chooseAccounts,
  clipCost,
  clipPlan,
  type AccountNo,
  type AdInput,
  type Clip,
  type CostRow,
  type Language,
  type Length,
  type Resolution,
  type Script,
} from "./ugc-plan.js";
import {
  McpWorker,
  Stop,
  advice,
  errText,
  joinClips,
  levels,
  makeClip,
  pad,
  patient,
  probe,
  runAgy,
  tail,
  writeScript,
  type AgyResult,
  type Obj,
  type Worker,
} from "./ugc-pipeline.js";

export { McpWorker, levels, type AgyResult, type Worker };

export const APP_HOME = process.env.UGC_HOME ?? join(homedir(), ".ugc-ad-maker");
export const ADS_DIR = process.env.UGC_ADS_DIR ?? join(homedir(), "Videos", "UGC Ads");
const UPLOADS = join(APP_HOME, "uploads");
const ACCOUNTS_FILE = join(APP_HOME, "accounts.json");
const LOG_FILE = join(APP_HOME, "log.txt");
const PORT = Number(process.env.UGC_PORT ?? 8850);
const PAGE = fileURLToPath(new URL("../studio/ugc.html", import.meta.url));
const LOGIN = fileURLToPath(new URL("./login.js", import.meta.url));
const MAX_UPLOAD = 20 * 1024 * 1024;
const ACCOUNTS: AccountNo[] = [1, 2];

export function log(msg: string): void {
  try {
    mkdirSync(APP_HOME, { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // Logging must never break making an ad.
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Each account has its own flow-mcp home (Chrome profile), Chrome debugging port and Studio port, so the two accounts
// never share a browser, and nothing collides with a flow-mcp the owner runs on 8787/9333.
export const accountEnv = (n: AccountNo): Record<string, string> => ({
  FLOW_MCP_HOME: join(APP_HOME, `account-${n}`),
  FLOW_MCP_CDP_PORT: String(9350 + n),
  FLOW_MCP_PORT: String(8850 + n),
  FLOW_MCP_OUTPUT: join(APP_HOME, "out"),
});

// ---------------------------------------------------------------------------------------------------------------------
// The ad pipeline. Everything outside this process comes in through Deps, so a test can run it with fakes.

export interface Deps {
  worker(n: AccountNo): Worker;
  agy(args: string[], cwd: string): Promise<AgyResult>;
  probe(file: string): Promise<{ audio: boolean; duration: number }>;
  // RMS level in dB of each 50 ms of a clip's sound, in order.
  levels(file: string): Promise<number[]>;
  open(file: string): void;
  signedOut(n: AccountNo): void;
}

export type Phase = "checking" | "writing" | "confirm" | "clip" | "switching" | "joining" | "done" | "stopped" | "cancelled";

export interface AdRequest extends AdInput {
  length: Length;
  resolution: Resolution;
}

export function adId(d = new Date()): string {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export class Ad {
  readonly id: string;
  readonly dir: string;
  readonly project: string;
  phase: Phase = "checking";
  step = "Getting ready";
  script: Script | null = null;
  rows: CostRow[] | null = null;
  total = 0;
  perAccount: Partial<Record<AccountNo, number>> = {};
  plan: Clip[];
  clipState: { status: "waiting" | "rendering" | "done" | "failed"; progress: number | null }[];
  final: string | null = null;
  seconds: number | null = null;
  error: { message: string; account: number | null; clip: number | null } | null = null;
  readonly startedAt = new Date().toISOString();
  finishedAt: string | null = null;
  private where: { account: AccountNo | null; clip: number | null } = { account: null, clip: null };
  private refs: string[] = [];
  private answer?: (go: boolean) => void;

  constructor(
    readonly req: AdRequest,
    id = adId(),
  ) {
    this.id = id;
    this.dir = join(ADS_DIR, id);
    this.project = `ugc-${id}`;
    this.plan = clipPlan(req.length);
    this.clipState = this.plan.map(() => ({ status: "waiting", progress: null }));
  }

  get finished(): boolean {
    return this.phase === "done" || this.phase === "stopped" || this.phase === "cancelled";
  }

  private set(phase: Phase, step: string) {
    this.phase = phase;
    this.step = step;
    log(`[ad ${this.id}] ${phase}: ${step}`);
  }

  confirm(go: boolean): void {
    if (this.phase !== "confirm" || !this.answer) throw new Error("There is nothing waiting for your OK right now.");
    this.answer(go);
    this.answer = undefined;
  }

  view(token = "") {
    const plan = this.plan;
    return {
      id: this.id,
      length: this.req.length,
      resolution: this.req.resolution,
      language: this.req.language,
      phase: this.phase,
      step: this.step,
      script: this.script ? { lines: this.script.clips.map((c, i) => ({ clip: plan[i].n, seconds: plan[i].seconds, account: plan[i].account, text: c.line })) } : null,
      quote: this.rows ? { rows: this.rows, total: this.total, perAccount: this.perAccount } : null,
      clips: plan.map((c, i) => ({ clip: c.n, seconds: c.seconds, account: c.account, ...this.clipState[i] })),
      final: this.final ? { path: this.final, url: mediaUrl(this.final, token), seconds: this.seconds } : null,
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  async run(d: Deps, signedIn: Partial<Record<AccountNo, boolean>>): Promise<void> {
    log(`[ad ${this.id}] start ${JSON.stringify({ ...this.req })}`);
    try {
      await this.check(d, signedIn);
      await this.write(d);
      const go = await this.ask();
      if (!go) {
        this.set("cancelled", "Cancelled. Nothing was spent.");
        return;
      }
      await this.makeClips(d);
      await this.join(d);
    } catch (e) {
      const account = e instanceof Stop ? e.account : this.where.account;
      const clip = e instanceof Stop ? e.clip : this.where.clip;
      const raw = errText(e);
      const tip = e instanceof Stop ? "" : advice(raw);
      const at = clip ? `Clip ${clip} on Account ${account}` : account ? `Account ${account}` : "";
      const message =
        e instanceof Stop
          ? raw
          : `${at ? `${at}: ` : ""}${raw}${/[.!?"]$/.test(raw) ? "" : "."} The ad was stopped here so no more credits are spent; nothing was retried.${tip ? ` ${tip}` : ""}`;
      if (clip) this.clipState[clip - 1].status = "failed";
      this.error = { message, account, clip };
      this.set("stopped", "Stopped. See the message below.");
      log(`[ad ${this.id}] STOPPED account=${account} clip=${clip}: ${raw}`);
    } finally {
      this.finishedAt = new Date().toISOString();
    }
  }

  private async credits(d: Deps, a: AccountNo): Promise<number> {
    this.where = { account: a, clip: null };
    const w = d.worker(a);
    this.step = `Opening a new Flow project on Account ${a} (a Chrome window may appear - leave it open)`;
    await patient(w, "flow_new_project", { title: `UGC ${this.id}` });
    this.step = `Checking Account ${a}'s credits`;
    const flow = (await w.call("flow_status", {})).flow as Obj | undefined;
    if (!flow?.signedIn) {
      d.signedOut(a);
      throw new Stop(`Account ${a} is signed out of Google Flow. Click "Sign in" for Account ${a}, sign in, then make the ad again. Nothing was spent.`, a);
    }
    if (flow.hint) throw new Stop(`Account ${a}: ${flow.hint} Nothing was spent.`, a);
    if (typeof flow.credits_remaining !== "number")
      throw new Stop(`Could not read how many credits Account ${a} has. Look at the Account ${a} Chrome window: Flow should show your plan and credits. Then try again. Nothing was spent.`, a);
    log(`[ad ${this.id}] account ${a}: ${flow.credits_remaining} credits`);
    return flow.credits_remaining;
  }

  private async check(d: Deps, signedIn: Partial<Record<AccountNo, boolean>>) {
    this.set("checking", "Checking your accounts and credits");
    const { length, resolution } = this.req;
    const credits: Partial<Record<AccountNo, number>> = {};
    credits[1] = await this.credits(d, 1);
    const block = clipCost(10, resolution) + clipCost(6, resolution);
    if (length === 32 || (credits[1] < block && signedIn[2])) credits[2] = await this.credits(d, 2);
    this.where = { account: null, clip: null };
    const choice = chooseAccounts(length, resolution, credits, signedIn);
    if (!choice.ok) throw new Stop(choice.message);
    this.plan = choice.clips;
    this.rows = choice.rows;
    this.total = choice.total;
    this.perAccount = choice.perAccount;
  }

  private log = (msg: string) => log(`[ad ${this.id}] ${msg}`);

  private async write(d: Deps) {
    this.set("writing", "Writing the script with Antigravity (about a minute)");
    const { script, refs } = await writeScript({
      agy: d.agy,
      dir: this.dir,
      input: this.req,
      length: this.req.length,
      clipCount: this.plan.length,
      log: this.log,
      step: (s) => (this.step = s),
    });
    this.refs = refs;
    this.script = script;
  }

  private ask(): Promise<boolean> {
    this.set("confirm", `Check the script and the cost (${this.total} credits), then click Go`);
    return new Promise((ok) => (this.answer = ok));
  }

  private async makeClips(d: Deps) {
    const { length, resolution, language } = this.req;
    const count = this.plan.length;
    for (const [i, c] of this.plan.entries()) {
      this.where = { account: c.account, clip: c.n };
      const label = `Making clip ${c.n} of ${count} on Account ${c.account}`;
      // A reel shows "switching" until Account 2's first clip is actually under way.
      if (length === 32 && i === 2) this.set("switching", "Switching to Account 2 for clips 3 and 4");
      else this.set("clip", label);
      this.clipState[i] = { status: "rendering", progress: null };
      const opts = { project: this.project, refs: this.refs, script: this.script!, productName: this.req.productName, language, resolution, index: i, clip: c };
      await makeClip(d.worker(c.account), { ...opts, dest: join(this.dir, `scene-${pad(c.n)}.mp4`), log: (m) => this.log(`${m} (account ${c.account})`) }, (job, pct) => {
        if (job.status === "running" && this.phase === "switching") this.set("clip", label);
        this.clipState[i].progress = pct;
        if (this.phase === "switching") return;
        this.step =
          job.status === "queued"
            ? `${label}: waiting a moment before starting (Flow is used at a person's pace)`
            : pct !== null
              ? `${label} (${pct}%)`
              : `${label}${job.progress ? ` (${job.progress})` : ""}`;
      });
      this.clipState[i] = { status: "done", progress: 100 };
    }
    this.where = { account: null, clip: null };
  }

  private async join(d: Deps) {
    this.set("joining", "Joining the clips into one video");
    const a = this.plan[0].account;
    this.where = { account: a, clip: null };
    const clips = this.plan.map((c) => join(this.dir, `scene-${pad(c.n)}.mp4`));
    const { final, seconds } = await joinClips(d, d.worker(a), {
      dir: this.dir,
      project: this.project,
      clips,
      names: this.plan.map((c) => c.n),
      account: a,
      savedNote: `The clips are saved in ${this.dir}.`,
      log: this.log,
      step: (s) => (this.step = s),
    });
    this.where = { account: null, clip: null };
    this.final = final;
    this.seconds = seconds;
    this.set("done", `Your ${this.seconds}-second ad is ready. It is saved in Videos > UGC Ads > ${this.id}.`);
    d.open(final);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Accounts: sign-in state lives in accounts.json, so starting the app never opens Chrome.

type AccountState = { signedIn: boolean; at: string | null; loggingIn: boolean; message: string | null };
const accounts: Record<AccountNo, AccountState> = {
  1: { signedIn: false, at: null, loggingIn: false, message: null },
  2: { signedIn: false, at: null, loggingIn: false, message: null },
};

function loadAccounts() {
  try {
    const saved = JSON.parse(readFileSync(ACCOUNTS_FILE, "utf8")) as Partial<Record<string, { signedIn?: boolean; at?: string }>>;
    for (const n of ACCOUNTS) {
      accounts[n].signedIn = saved[n]?.signedIn === true;
      accounts[n].at = saved[n]?.at ?? null;
    }
  } catch {
    // First run, or an unreadable file: everyone starts signed out.
  }
}

function saveAccounts() {
  const out = Object.fromEntries(ACCOUNTS.map((n) => [n, { signedIn: accounts[n].signedIn, at: accounts[n].at }]));
  writeFileSync(ACCOUNTS_FILE, JSON.stringify(out, null, 2));
}

function markSignedOut(n: AccountNo) {
  accounts[n].signedIn = false;
  accounts[n].message = "Signed out of Google Flow. Click Sign in.";
  saveAccounts();
  log(`account ${n} marked signed out`);
}

// The tabs open in an account's Chrome, read from Chrome's own DevTools list: unlike flow_status this never opens a
// tab or relaunches Chrome, so it cannot disturb a Google sign-in in progress. null = that Chrome is not running.
async function chromeTabs(n: AccountNo): Promise<string[] | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${9350 + n}/json/list`, { signal: AbortSignal.timeout(2000) });
    return ((await r.json()) as { type?: string; url?: string }[]).filter((t) => t.type === "page").map((t) => t.url ?? "");
  } catch {
    return null;
  }
}
const looksSignedIn = (url: string) => /^https:\/\/(flow\.google\.com|labs\.google\/fx)/.test(url) && !/\/about|accounts\.google\.com/.test(url);

function runLoginScript(n: AccountNo): Promise<void> {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [LOGIN], { env: { ...process.env, ...accountEnv(n) }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr.on("data", (b: Buffer) => (out += b.toString()));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      log(`[account ${n}] login script exit ${code}: ${tail(out, 800)}`);
      if (code === 0) ok();
      else if (/Chrome not found/i.test(out)) fail(new Error("Google Chrome is not installed. Install Chrome, then click Sign in again."));
      else fail(new Error(`The sign-in window could not be opened. ${tail(out, 300)}`));
    });
  });
}

async function login(n: AccountNo, worker: Worker) {
  const acct = accounts[n];
  acct.loggingIn = true;
  acct.message = "Opening a Chrome window for sign-in...";
  log(`[account ${n}] login started`);
  try {
    await runLoginScript(n);
    acct.message = `Sign in to Google in the Chrome window that opened (Account ${n}). This page updates by itself.`;
    const deadline = Date.now() + 15 * 60_000;
    let closed = 0;
    while (Date.now() < deadline) {
      await sleep(5000);
      const tabs = await chromeTabs(n);
      if (tabs === null) {
        if (++closed >= 3) throw new Error("The sign-in window was closed before signing in finished. Click Sign in to try again.");
        continue;
      }
      closed = 0;
      if (!tabs.some(looksSignedIn)) continue;
      // Chrome is open on a signed-in Flow page; confirm with flow-mcp itself, then stop polling at once.
      const state = await worker.call("flow_status", { detailed: false }).catch(() => null);
      if (state?.flow?.signedIn === true) {
        acct.signedIn = true;
        acct.at = new Date().toISOString();
        acct.message = "Signed in. You can close that Chrome window or leave it open.";
        saveAccounts();
        log(`[account ${n}] signed in`);
        return;
      }
    }
    throw new Error("Sign-in was not finished within 15 minutes. Click Sign in to try again.");
  } catch (e) {
    acct.message = errText(e);
    log(`[account ${n}] login failed: ${errText(e)}`);
  } finally {
    acct.loggingIn = false;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP server.

let token = "";
const mediaUrl = (path: string, t = token) => `/media?path=${encodeURIComponent(path)}&token=${t}`;

const json = (res: ServerResponse, code: number, data: unknown) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

class HttpError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

async function bodyJson(req: IncomingMessage): Promise<Obj> {
  const raw = (await readBody(req, 64 * 1024)).toString() || "{}";
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Obj;
  } catch {
    // fall through
  }
  throw new HttpError(400, "The request was not understood. Reload the page and try again.");
}

const IMAGE_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  "image/jpeg": { ext: ".jpg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 },
  "image/png": { ext: ".png", magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  "image/webp": { ext: ".webp", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
};

// ---------------------------------------------------------------------------------------------------------------------
// One-click update. Only a friend's install (a clone of the fork, on main) updates itself: it fetches origin/main,
// resets to it, installs, builds and exits with RESTART_CODE; "UGC Ad Maker.cmd" then starts the new version.

export const RESTART_CODE = 75;
const FORK = "prateek-codes-solutions/flow-mcp";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK_EVERY_MS = 10 * 60_000;

export type UpdateState = "up-to-date" | "available" | "unavailable" | "updating" | "failed" | "restarting";
export interface UpdateView {
  state: UpdateState;
  current: string | null;
  latest: string | null;
  changes: string[];
  message: string | null;
}
// code null = the program could not be started, or timed out.
export type Run = (cmd: "git" | "npm", args: string[], timeoutMs: number) => Promise<{ code: number | null; out: string }>;

// null = this copy may update itself; otherwise why not. Never lets the owner's dev worktree (a feature branch) or any
// other clone be reset.
export function updateGuard(branch: string, remote: string): string | null {
  return branch.trim() === "main" && remote.replace(/\\/g, "/").toLowerCase().includes(FORK) ? null : "Updates are managed by hand in this copy.";
}

const runIn: Run = (cmd, args, timeoutMs) =>
  new Promise((ok) => {
    const opts = { cwd: ROOT, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
    // npm is npm.cmd on Windows, which only starts through a shell. Every argument is a fixed string from this file.
    const child = cmd === "npm" && IS_WIN ? spawn(["npm.cmd", ...args].join(" "), { ...opts, shell: true }) : spawn(cmd, args, opts);
    let out = "";
    child.stdout?.on("data", (b: Buffer) => (out += b.toString()));
    child.stderr?.on("data", (b: Buffer) => (out += b.toString()));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      ok({ code: null, out: `${out}\n${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      ok({ code, out });
    });
  });

export class Updater {
  running: { sha: string; date: string } | null = null;
  delayMs = 1500;
  job: Promise<void> | null = null;
  private gitMissing = false;
  private view: UpdateView = { state: "unavailable", current: null, latest: null, changes: [], message: null };
  private checkedAt = 0;
  private checking: Promise<UpdateView> | null = null;

  constructor(
    private run: Run,
    private exit: (code: number) => void,
    private logFile = join(APP_HOME, "update.log"),
  ) {}

  get busy(): boolean {
    return this.view.state === "updating" || this.view.state === "restarting";
  }

  // The version in memory: what is running, even if the files on disk changed since.
  async load(): Promise<void> {
    const r = await this.run("git", ["log", "-1", "--format=%h %cs"], 15_000);
    this.gitMissing = r.code === null;
    const [sha, date] = r.out.trim().split(" ");
    this.running = r.code === 0 && sha ? { sha, date: date ?? "" } : null;
    this.view.current = this.running?.sha ?? null;
  }

  private git = async (args: string[], timeoutMs = 15_000): Promise<string | null> => {
    const r = await this.run("git", args, timeoutMs);
    return r.code === 0 ? r.out.trim() : null;
  };

  private set(state: UpdateState, message: string | null, rest: Partial<UpdateView> = {}): UpdateView {
    this.view = { ...this.view, latest: null, changes: [], ...rest, state, message };
    return this.view;
  }

  async check(force = false): Promise<UpdateView> {
    if (this.busy || (!force && this.checkedAt && Date.now() - this.checkedAt < CHECK_EVERY_MS)) return this.view;
    this.checking ??= this.fresh().finally(() => {
      this.checkedAt = Date.now();
      this.checking = null;
    });
    return this.checking;
  }

  private async fresh(): Promise<UpdateView> {
    if (!this.running)
      return this.set("unavailable", this.gitMissing ? "Git is not installed, so this copy cannot update itself." : "This app folder is not a git copy, so it cannot update itself.");
    const blocked = updateGuard((await this.git(["rev-parse", "--abbrev-ref", "HEAD"])) ?? "", (await this.git(["remote", "get-url", "origin"])) ?? "");
    if (blocked) return this.set("unavailable", blocked);
    if ((await this.git(["fetch", "--quiet", "origin", "main"], 30_000)) === null) return this.set("unavailable", "Could not check for updates. Is the internet on?");
    // Compared with the running version, not HEAD: after a failed update HEAD is already new but the app is not.
    const range = `${this.running.sha}..origin/main`;
    const behind = Number(await this.git(["rev-list", "--count", range]));
    const latest = await this.git(["rev-parse", "--short", "origin/main"]);
    if (!Number.isFinite(behind) || !latest) return this.set("unavailable", "Could not check for updates.");
    if (behind === 0) return this.set("up-to-date", null, { latest });
    const changes = ((await this.git(["log", "--format=%s", range, "-5"])) ?? "").split(/\r?\n/).filter(Boolean);
    return this.set("available", null, { latest, changes });
  }

  // Throws HttpError when it will not start; otherwise the update runs on in `job`.
  async start(blocker: string | null): Promise<void> {
    if (this.busy) throw new HttpError(409, "The app is already updating.");
    if (blocker) throw new HttpError(409, blocker);
    this.set("updating", null);
    // Checked again here, right before a reset --hard, whatever the page was told earlier.
    const blocked = !this.running
      ? "This copy cannot update itself."
      : updateGuard((await this.git(["rev-parse", "--abbrev-ref", "HEAD"])) ?? "", (await this.git(["remote", "get-url", "origin"])) ?? "");
    if (blocked) {
      this.set("unavailable", blocked);
      throw new HttpError(409, blocked);
    }
    this.job = this.apply();
  }

  private async apply(): Promise<void> {
    const steps: [string, "git" | "npm", string[], number][] = [
      ["download the new version", "git", ["fetch", "origin", "main"], 120_000],
      ["switch to the new version", "git", ["reset", "--hard", "origin/main"], 60_000],
      ["install what the app needs", "npm", ["install", "--no-audit", "--no-fund"], 10 * 60_000],
      ["prepare the app", "npm", ["run", "build"], 5 * 60_000],
    ];
    const write = (s: string) => {
      try {
        mkdirSync(APP_HOME, { recursive: true });
        appendFileSync(this.logFile, s);
      } catch {
        // The update log must never stop the update.
      }
    };
    write(`\n=== ${new Date().toISOString()} update from ${this.running?.sha}\n`);
    log("update started");
    for (const [what, cmd, args, timeoutMs] of steps) {
      const r = await this.run(cmd, args, timeoutMs);
      write(`$ ${cmd} ${args.join(" ")}\n${r.out}\n-> exit ${r.code}\n`);
      if (r.code !== 0) {
        const last = r.out.trim().split(/\r?\n/).slice(-6).join("\n");
        log(`update failed at: ${cmd} ${args.join(" ")} (exit ${r.code})`);
        this.set("failed", `The update could not ${what}.${last ? `\n${last}` : ""}`);
        this.checkedAt = Date.now(); // the page keeps seeing "failed" until a forced check or the next due one
        return;
      }
    }
    log("update done, restarting");
    this.set("restarting", "Updated. Restarting...");
    await sleep(this.delayMs); // lets the page's next poll see "restarting"
    this.exit(RESTART_CODE);
  }
}

const LANGUAGES: Language[] = ["Hinglish", "Hindi", "English"];
const text = (v: unknown, name: string, max: number): string => {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `Please fill in ${name}.`);
  if (v.trim().length > max) throw new HttpError(400, `${name[0].toUpperCase()}${name.slice(1)} is too long (at most ${max} characters).`);
  return v.trim();
};

function startServer(deps: Deps, workers: Record<AccountNo, McpWorker>, updater: Updater) {
  token = randomBytes(24).toString("hex");
  const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
  let current: Ad | null = null;
  let lastFinal: string | null = null;
  const busy = () => Boolean(current && !current.finished);

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // The Host check blocks DNS rebinding; the token blocks other pages on this computer from driving the app.
    if (!allowedHosts.has(req.headers.host ?? "")) return json(res, 403, { error: "Bad host." });
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /api/health") return json(res, 200, { name: "ugc-ad-maker" });
    if (url.pathname === "/favicon.ico") return void res.writeHead(204).end();
    if (route === "GET /") {
      if (!existsSync(PAGE)) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        return res.end("The UGC Ad Maker page (studio/ugc.html) is missing. Update the app folder and start it again.");
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(readFileSync(PAGE, "utf8").replace("__UGC_TOKEN__", token));
    }

    const given = req.headers["x-ugc-token"] ?? (url.pathname === "/media" ? url.searchParams.get("token") : null);
    if (given !== token) return json(res, 401, { error: "This page is out of date. Reload it." });

    if (route === "GET /media") {
      const file = resolve(url.searchParams.get("path") ?? "");
      if (!(inside(file, UPLOADS) || inside(file, ADS_DIR)) || !existsSync(file)) return json(res, 404, { error: "That file was not found." });
      return sendFile(req, res, file);
    }

    if (route === "GET /api/state") {
      return json(res, 200, {
        accounts: ACCOUNTS.map((n) => ({ n, signedIn: accounts[n].signedIn, loggingIn: accounts[n].loggingIn, message: accounts[n].message })),
        job: current ? current.view(token) : null,
        version: updater.running,
      });
    }

    if (route === "GET /api/update") return json(res, 200, await updater.check(url.searchParams.get("force") === "1"));

    if (route === "POST /api/update") {
      const blocker = busy()
        ? "An ad is being made. Update when it is finished."
        : ACCOUNTS.some((n) => accounts[n].loggingIn)
          ? "Finish signing in first, then update."
          : null;
      await updater.start(blocker);
      return json(res, 200, { state: "updating" });
    }

    if (route === "POST /api/upload") {
      const kind = url.searchParams.get("kind");
      if (kind !== "product" && kind !== "model") throw new HttpError(400, "Unknown photo type.");
      if (Number(req.headers["content-length"] ?? 0) > MAX_UPLOAD) throw new HttpError(413, "That photo is too big (more than 20 MB). Please use a smaller one.");
      let body: Buffer;
      try {
        body = await readBody(req, MAX_UPLOAD);
      } catch {
        throw new HttpError(413, "That photo is too big (more than 20 MB). Please use a smaller one.");
      }
      // Sniffed from the bytes: Windows often labels .webp with no type at all, so the browser's label is not trusted.
      const type = Object.values(IMAGE_TYPES).find((t) => body.length > 12 && t.magic(body));
      if (!type) throw new HttpError(415, "Please use a JPG, PNG or WEBP photo. (iPhone HEIC photos are not supported: take a screenshot of the photo, or save it as JPG.)");
      mkdirSync(UPLOADS, { recursive: true });
      const path = join(UPLOADS, `${kind}-${randomBytes(6).toString("hex")}${type.ext}`);
      writeFileSync(path, body);
      log(`upload ${kind}: ${path} (${body.length} bytes)`);
      return json(res, 200, { path, url: mediaUrl(path) });
    }

    if (route === "POST /api/login") {
      const { account } = await bodyJson(req);
      if (account !== 1 && account !== 2) throw new HttpError(400, "Pick Account 1 or Account 2.");
      const n = account as AccountNo;
      if (busy()) throw new HttpError(409, "Wait until the current ad is finished before logging in.");
      if (updater.busy) throw new HttpError(409, "The app is updating. Wait a minute.");
      if (accounts[n].loggingIn) throw new HttpError(409, `Account ${n} is already being signed in. Finish in its Chrome window.`);
      if (n === 2 && !accounts[1].signedIn) throw new HttpError(400, "Sign in to Account 1 first.");
      void login(n, workers[n]);
      return json(res, 200, { ok: true });
    }

    if (route === "POST /api/ad") {
      if (busy()) throw new HttpError(409, "An ad is already being made. Wait for it to finish.");
      if (updater.busy) throw new HttpError(409, "The app is updating. Wait a minute, then make your ad.");
      const b = await bodyJson(req);
      const length = Number(b.length);
      if (length !== 16 && length !== 32) throw new HttpError(400, "Pick a length: 16 seconds or 32 seconds.");
      if (b.resolution !== "720p" && b.resolution !== "360p") throw new HttpError(400, "Pick a quality: 720p or 360p.");
      if (!LANGUAGES.includes(b.language)) throw new HttpError(400, "Pick a language: Hinglish, Hindi or English.");
      const productName = text(b.productName, "the product name", 100);
      const productDescription = text(b.productDescription, "the product description", 2000);
      const speech = text(b.speech, "what the person should say", 1000);
      const photo = (v: unknown, what: string) => {
        const p = typeof v === "string" && v ? resolve(v) : "";
        if (!p || !inside(p, UPLOADS) || !existsSync(p)) throw new HttpError(400, `Please upload the ${what} photo again.`);
        return p;
      };
      const productPhoto = photo(b.productPhoto, "product");
      const modelPhoto = photo(b.modelPhoto, "model");
      if (!accounts[1].signedIn) throw new HttpError(400, "Sign in to Account 1 first.");
      if (length === 32 && !accounts[2].signedIn) throw new HttpError(400, "A 32-second reel uses both accounts. Sign in to Account 2 first.");
      if (accounts[1].loggingIn || accounts[2].loggingIn) throw new HttpError(409, "Finish signing in first.");
      const ad = new Ad({ length, resolution: b.resolution, language: b.language, productName, productDescription, speech, productPhoto, modelPhoto });
      current = ad;
      void ad.run(deps, { 1: accounts[1].signedIn, 2: accounts[2].signedIn }).then(() => {
        if (ad.final) lastFinal = ad.final;
      });
      return json(res, 200, { ok: true, id: ad.id });
    }

    if (route === "POST /api/confirm") {
      const { go } = await bodyJson(req);
      if (typeof go !== "boolean") throw new HttpError(400, "Say yes or no.");
      if (!current || current.phase !== "confirm") throw new HttpError(409, "There is nothing waiting for your OK right now.");
      current.confirm(go);
      return json(res, 200, { ok: true });
    }

    if (route === "POST /api/open") {
      const { what } = await bodyJson(req);
      const final = current?.final ?? lastFinal;
      if (what !== "video" && what !== "folder") throw new HttpError(400, "Open what? A video or a folder.");
      if (!final || !existsSync(final)) throw new HttpError(404, "There is no finished ad to open yet.");
      openUrl(what === "video" ? final : resolve(final, ".."));
      return json(res, 200, { ok: true });
    }

    if (route === "POST /api/reset") {
      if (busy()) throw new HttpError(409, "An ad is still being made. Wait for it to finish.");
      current = null;
      return json(res, 200, { ok: true });
    }

    json(res, 404, { error: "Not found." });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const code = e instanceof HttpError ? e.code : 500;
      if (!(e instanceof HttpError)) log(`http error ${req.method} ${req.url}: ${errText(e)}`);
      if (!res.headersSent) json(res, code, { error: e instanceof HttpError ? e.message : `Something went wrong: ${errText(e)}` });
      else res.end();
    });
  });
  return server;
}

async function main() {
  mkdirSync(UPLOADS, { recursive: true });
  loadAccounts();
  const workers: Record<AccountNo, McpWorker> = { 1: new McpWorker(accountEnv(1), "Account 1", log), 2: new McpWorker(accountEnv(2), "Account 2", log) };
  const deps: Deps = { worker: (n) => workers[n], agy: (args, cwd) => runAgy(args, cwd, log), probe, levels, open: (f) => openUrl(f), signedOut: markSignedOut };
  const updater = new Updater(runIn, (code) => {
    shutdown();
    server.close();
    server.closeAllConnections();
    process.exit(code);
  });
  await updater.load();
  const server = startServer(deps, workers, updater);
  const address = `http://127.0.0.1:${PORT}`;
  const browser = process.env.UGC_NO_BROWSER !== "1";

  const failed = await new Promise<NodeJS.ErrnoException | null>((ok) => {
    server.once("error", (e) => ok(e));
    server.listen(PORT, "127.0.0.1", () => ok(null));
  });
  if (failed) {
    const other = (await fetch(`${address}/api/health`, { signal: AbortSignal.timeout(3000) }).then(
      (r) => r.json(),
      () => null,
    )) as { name?: string } | null;
    if (other?.name === "ugc-ad-maker") {
      console.log(`UGC Ad Maker is already running. Opening ${address}`);
      if (browser) openUrl(address);
      process.exit(0);
    }
    console.error(`UGC Ad Maker could not start: another program is using port ${PORT}. Close that program, or restart the computer, and try again.`);
    log(`port ${PORT} busy: ${failed.message}`);
    process.exit(1);
  }

  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    log("shutting down");
    for (const n of ACCOUNTS) workers[n].close();
  };
  process.on("exit", shutdown);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => {
      shutdown();
      process.exit(0);
    });

  log(`UGC Ad Maker started on ${address}`);
  console.log(`UGC Ad Maker is running at ${address}`);
  if (browser) openUrl(address);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
