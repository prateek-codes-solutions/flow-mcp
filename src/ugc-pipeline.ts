// UGC Ad Maker: the I/O half of making an ad, shared by the desktop app (src/ugc.ts) and the cloud server
// (src/cloud/pipeline.ts). A flow-mcp worker over MCP stdio, the agy CLI, ffprobe/ffmpeg, and the three steps that use
// them: write the script, make one clip, join the clips. The caller owns phases, progress text and what a failure means.
import { execFile, execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FFMPEG_HINT, IS_WIN } from "./platform.js";
import {
  FLOW_MODEL,
  agyPrompt,
  clipCost,
  clipTrims,
  expectedSeconds,
  flowPrompt,
  parseAgyOutput,
  retryNoteFor,
  scriptSchema,
  speechWindow,
  tooLong,
  TRANSITION,
  type AdInput,
  type Language,
  type Length,
  type Resolution,
  type Script,
} from "./ugc-plan.js";

const WORKER = fileURLToPath(new URL("./index.js", import.meta.url));
const FFPROBE = process.env.FLOW_MCP_FFPROBE ?? "ffprobe";
const FFMPEG = process.env.FLOW_MCP_FFMPEG ?? "ffmpeg";
export const CLIP_DEADLINE_MS = 20 * 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Obj = Record<string, any>;
export type Log = (msg: string) => void;

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const tail = (s: string, n = 600) => s.trim().slice(-n);
export const pad = (n: number) => String(n).padStart(2, "0");

export interface Worker {
  call(tool: string, args: object, timeoutMs?: number): Promise<Obj>;
}

export interface AgyResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type Agy = (args: string[], cwd: string) => Promise<AgyResult>;

// A failure whose message is already complete and written for the user: shown as is, never re-worded.
export class Stop extends Error {
  constructor(
    message: string,
    readonly account: number | null = null,
    readonly clip: number | null = null,
  ) {
    super(message);
  }
}

// THE STOP RULE: Flow words that mean "leave this account alone for now". Every failure stops the ad anyway (nothing is
// ever retried, no account is ever switched mid-ad); these also mean the account itself needs a rest or a look.
export const STOP_RULE = /unusual activity|captcha|recaptcha|verify (that )?you|rate.?limit|too many|quota|try again later|limit reached|policy|refused|violat|charged \d+ credits/i;

// What to tell a non-technical user next to Flow's own words.
export function advice(message: string): string {
  if (/unusual activity|captcha|recaptcha|verify (that )?you/i.test(message))
    return "Google has paused this account for unusual activity. Wait a few hours before making another ad, and check the account's Chrome window.";
  if (/rate.?limit|too many|quota|try again later|limit reached/i.test(message)) return "Google is limiting how fast this account can make videos. Wait an hour or so, then try again.";
  if (/policy|refused|violat|prominent|public figure/i.test(message)) return "Flow refused to make this clip. Try a different model photo, or change the product description or what the person says.";
  if (/timed? ?out|took (longer|too long)/i.test(message)) return "Flow took too long. Check the account's Chrome window, then try again.";
  if (/not signed in|sign in/i.test(message)) return "Sign in to that account again on this page, then make the ad again.";
  return "";
}

// ---------------------------------------------------------------------------------------------------------------------
// A flow-mcp worker: one per Google account, each with its own env (Chrome profile, ports, output folder).

export class McpWorker implements Worker {
  private client?: Promise<Client>;
  private transport?: StdioClientTransport;
  private tag: string;

  // label is how the user knows the account ("Account 1"); the log tag is the same in lower case ("[account 1]").
  constructor(
    private env: Record<string, string>,
    private label: string,
    private log: Log,
  ) {
    this.tag = `[${label.toLowerCase()}]`;
  }

  private async connect(): Promise<Client> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    const transport = new StdioClientTransport({ command: process.execPath, args: [WORKER], env: { ...env, ...this.env }, stderr: "pipe" });
    transport.stderr?.on("data", (b: Buffer) => this.log(`${this.tag} ${b.toString().trimEnd()}`));
    const client = new Client({ name: "ugc-ad-maker", version: "1.0.0" });
    client.onclose = () => {
      this.log(`${this.tag} worker closed`);
      this.client = undefined;
    };
    await client.connect(transport);
    this.transport = transport;
    this.log(`${this.tag} worker started (pid ${transport.pid})`);
    return client;
  }

  async call(tool: string, args: object, timeoutMs = 5 * 60_000): Promise<Obj> {
    this.client ??= this.connect().catch((e) => {
      this.client = undefined;
      throw new Error(`Could not start the Flow helper for ${this.label}: ${errText(e)}`);
    });
    const client = await this.client;
    this.log(`${this.tag} -> ${tool} ${JSON.stringify(args).slice(0, 300)}`);
    let result: Obj;
    try {
      result = (await client.callTool({ name: tool, arguments: args as Record<string, unknown> }, undefined, { timeout: timeoutMs })) as Obj;
    } catch (e) {
      this.log(`${this.tag} <- ${tool} FAILED ${errText(e)}`);
      throw new Error(`The Flow helper did not answer ${tool}: ${errText(e)}`);
    }
    const text = String(result.content?.[0]?.text ?? "");
    this.log(`${this.tag} <- ${tool}${result.isError ? " ERROR" : ""} ${text.slice(0, 600).replace(/\s+/g, " ")}`);
    let data: Obj;
    try {
      data = JSON.parse(text) as Obj;
    } catch {
      if (result.isError) throw new Error(text || `${tool} failed`);
      throw new Error(`${tool} answered something unreadable: ${text.slice(0, 200)}`);
    }
    if (result.isError) throw new Error(String(data.error ?? text));
    return data;
  }

  // Synchronous kill first: this runs from process 'exit', where async work never finishes, and a worker whose stdin
  // closed stays alive (its Studio HTTP server keeps it running) and would hold its port into the next start.
  close(): void {
    const pid = this.transport?.pid;
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    }
    void this.transport?.close().catch(() => undefined);
    this.client = undefined;
  }
}

// A time limit for a wait loop. Normally plain wall-clock time. pauseSafe (the cloud server, whose VM can be paused and
// resumed with memory kept) counts at most 90 s per round, so a clock that jumps across a pause never fails a job, and a
// flow_wait that fails (a timer that fired across the pause, a dead pipe) is asked again up to 3 times: waiting is free,
// unlike generating, which is never retried.
export function waitBudget(ms: number, pauseSafe = false) {
  const start = Date.now();
  let used = 0;
  let last = start;
  return {
    over(): boolean {
      const now = Date.now();
      used += pauseSafe ? Math.min(Math.max(0, now - last), 90_000) : now - last;
      last = now;
      return used > ms;
    },
  };
}

export async function waitCall(w: Worker, args: object, pauseSafe = false): Promise<Obj> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await w.call("flow_wait", args);
    } catch (e) {
      if (!pauseSafe || attempt >= 3 || !/did not answer|timed? ?out|closed|ECONNRESET|EPIPE/i.test(errText(e))) throw e;
    }
  }
}

// Tools that answer still_working (new project, assemble) carry on in the worker; flow_wait collects the answer.
export async function patient(w: Worker, tool: string, args: object, pauseSafe = false): Promise<Obj> {
  let r = await w.call(tool, args);
  const budget = waitBudget(15 * 60_000, pauseSafe);
  while (r?.still_working) {
    if (budget.over()) throw new Error(`${tool} took longer than 15 minutes.`);
    const t = await waitCall(w, { job_ids: [r.task_id], timeout_seconds: 40 }, pauseSafe);
    if (!t.finished) continue;
    const task = t.tasks?.[0] ?? {};
    if (task.status === "done") return (task.result ?? {}) as Obj;
    throw new Error(task.error ?? task.note ?? `${tool} ended with status "${task.status}".`);
  }
  return r;
}

// ---------------------------------------------------------------------------------------------------------------------
// agy, ffprobe, ffmpeg.

function findAgy(): string | null {
  try {
    const found = execFileSync(IS_WIN ? "where" : "which", ["agy"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    // Without a shell only a real executable can be started, never a .cmd wrapper.
    const exe = IS_WIN ? found.find((p) => /\.exe$/i.test(p)) : found[0];
    if (exe) return exe;
  } catch {
    // Not on PATH; try the default install folder.
  }
  const local = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "";
  return local && existsSync(local) ? local : null;
}

// env (the cloud's per-friend HOME) is laid over this process's own environment; without it agy inherits it unchanged.
export function runAgy(args: string[], cwd: string, log: Log, env?: Record<string, string>): Promise<AgyResult> {
  const exe = findAgy();
  if (!exe) {
    return Promise.reject(
      new Stop("Antigravity CLI (agy) is not installed or not signed in. It writes the script. Install Antigravity, open a Command Prompt, run: agy login, then try again. Nothing was spent."),
    );
  }
  log(`agy: ${exe} (cwd ${cwd})`);
  return new Promise((ok) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env: { ...process.env, ...env } } : {}) });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 330_000);
    child.on("error", (e) => {
      clearTimeout(timer);
      ok({ code: null, stdout, stderr: `${stderr}\n${e.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      log(`agy exit ${code}${timedOut ? " (timed out)" : ""}; stdout ${tail(stdout, 1500)}; stderr ${tail(stderr, 800)}`);
      ok({ code, stdout, stderr, timedOut });
    });
  });
}

export async function probe(file: string): Promise<{ audio: boolean; duration: number }> {
  const { stdout } = await promisify(execFile)(FFPROBE, ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file], { windowsHide: true }).catch(
    (e: NodeJS.ErrnoException & { stderr?: string }) => {
      throw new Error(e.code === "ENOENT" ? `FFmpeg is not installed (${FFMPEG_HINT}), so the finished video could not be checked` : `ffprobe could not read the finished video: ${tail(e.stderr ?? errText(e), 300)}`);
    },
  );
  const data = JSON.parse(stdout) as { streams?: { codec_type?: string }[]; format?: { duration?: string } };
  return { audio: Boolean(data.streams?.some((s) => s.codec_type === "audio")), duration: Number(data.format?.duration) };
}

// RMS level in dB of each 50 ms of a clip's sound, in order. "-inf" is digital silence.
export async function levels(file: string): Promise<number[]> {
  const af = "aresample=16000,asetnsamples=n=800,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level";
  const { stderr } = await promisify(execFile)(FFMPEG, ["-hide_banner", "-i", file, "-af", af, "-f", "null", "-"], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }).catch(
    (e: NodeJS.ErrnoException & { stderr?: string }) => {
      throw new Error(e.code === "ENOENT" ? `FFmpeg is not installed (${FFMPEG_HINT}), so the clips could not be joined` : `ffmpeg could not read a clip's sound: ${tail(e.stderr ?? errText(e), 300)}`);
    },
  );
  return [...stderr.matchAll(/lavfi\.astats\.Overall\.RMS_level=(\S+)/g)].map((m) => (Number.isFinite(Number(m[1])) ? Number(m[1]) : -120));
}

export interface Media {
  probe(file: string): Promise<{ audio: boolean; duration: number }>;
  levels(file: string): Promise<number[]>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Step 1: the script. Copies the two photos into the ad's folder (Flow and agy read them from there) and asks agy, once
// more if a line is too long to say in time.

export async function askAgy(agy: Agy, dir: string, prompt: string, schemaFile: string, clipCount: number, signInHint: string): Promise<Script> {
  const r = await agy(["-p", prompt, "--mode", "plan", "--output-format", "json", "--json-schema", schemaFile, "--print-timeout", "300s"], dir);
  if (r.timedOut) throw new Stop("Antigravity took more than 5 minutes to write the script, so it was stopped. Try again; if it keeps happening, check that Antigravity works by opening it. Nothing was spent.");
  if (r.code !== 0) {
    const said = tail(r.stderr || r.stdout, 400);
    throw new Stop(`Antigravity could not write the script${r.code === null ? "" : ` (exit code ${r.code})`}. ${signInHint} Nothing was spent.${said ? ` Its message: ${said}` : ""}`);
  }
  try {
    return parseAgyOutput(r.stdout, clipCount);
  } catch (e) {
    const said = tail(r.stderr, 300);
    throw new Stop(`${errText(e)} Try again. Nothing was spent.${said ? ` Antigravity's message: ${said}` : ""}`);
  }
}

export const DESKTOP_AGY_HINT = "If it is not signed in, open a Command Prompt and run: agy login.";

export async function writeScript(o: {
  agy: Agy;
  dir: string;
  input: AdInput;
  length: Length;
  clipCount: number;
  log: Log;
  step: (s: string) => void;
  signInHint?: string;
}): Promise<{ script: Script; refs: string[] }> {
  const { agy, dir, length, clipCount, log } = o;
  const hint = o.signInHint ?? DESKTOP_AGY_HINT;
  mkdirSync(dir, { recursive: true });
  const product = join(dir, `product${extname(o.input.productPhoto).toLowerCase()}`);
  const model = join(dir, `model${extname(o.input.modelPhoto).toLowerCase()}`);
  copyFileSync(o.input.productPhoto, product);
  copyFileSync(o.input.modelPhoto, model);
  const schemaFile = join(dir, "script-schema.json");
  writeFileSync(schemaFile, JSON.stringify(scriptSchema(clipCount), null, 2));
  const input: AdInput = { ...o.input, productPhoto: product, modelPhoto: model };
  let script = await askAgy(agy, dir, agyPrompt(input, length), schemaFile, clipCount, hint);
  let long = tooLong(script);
  if (long.length) {
    log(`lines too long, asking once more: ${JSON.stringify(long)}`);
    o.step("Some lines were too long to say in time; asking Antigravity for shorter ones");
    script = await askAgy(agy, dir, agyPrompt(input, length, retryNoteFor(long)), schemaFile, clipCount, hint);
    long = tooLong(script);
    if (long.length) {
      throw new Stop(
        `Antigravity's lines are still too long to say in time (${long.map((l) => `clip ${l.clip}: ${l.words} words, at most ${l.limit}`).join("; ")}). Shorten "what to say" and try again. Nothing was spent.`,
      );
    }
  }
  writeFileSync(join(dir, "script.json"), JSON.stringify(script, null, 2));
  return { script, refs: [product, model] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Step 2: one clip. Queued with retries 0 and a credit cap of exactly its price, waited for, checked for the planned
// charge, copied to `dest`. Any failure throws a plain Error (the caller adds where it happened).

export async function makeClip(
  w: Worker,
  o: {
    project: string;
    refs: string[];
    script: Script;
    productName: string;
    language: Language;
    resolution: Resolution;
    index: number;
    clip: { n: number; seconds: number };
    dest: string;
    log: Log;
    pauseSafe?: boolean;
    // Called once, the moment Flow has made the clip (so its credits are gone), before anything else can fail.
    charged?(credits: number): void;
  },
  onWait: (job: Obj, pct: number | null) => void,
): Promise<{ credits: number }> {
  const { clip: c, resolution } = o;
  const cost = clipCost(c.seconds, resolution);
  const queued = await w.call("flow_generate", {
    project: o.project,
    scenes: [
      {
        type: "video",
        model: FLOW_MODEL,
        aspect_ratio: "9:16",
        resolution,
        duration: c.seconds,
        reference_images: o.refs,
        retries: 0,
        max_credits: cost,
        prompt: flowPrompt(o.script, o.productName, o.index, c.seconds, o.language),
      },
    ],
  });
  const id = queued.jobs?.[0]?.id as string | undefined;
  if (!id) throw new Error("Flow did not accept the clip (no job was queued)");
  o.log(`clip ${c.n} queued as job ${id}`);
  const budget = waitBudget(CLIP_DEADLINE_MS, o.pauseSafe);
  let job: Obj | undefined;
  for (;;) {
    const r = await waitCall(w, { job_ids: [id], timeout_seconds: 40 }, o.pauseSafe);
    job = (r.jobs as Obj[] | undefined)?.find((j) => j.id === id);
    if (!job) throw new Error("Flow lost track of the clip");
    if (r.finished || !["queued", "running"].includes(job.status)) break;
    if (budget.over()) throw new Error(`Clip ${c.n} took longer than ${CLIP_DEADLINE_MS / 60_000} minutes`);
    const pct = Number(String(job.progress ?? "").match(/(\d+)%/)?.[1] ?? NaN);
    onWait(job, Number.isFinite(pct) ? pct : null);
  }
  if (job.status !== "done") throw new Error(job.error ? `Flow said: "${job.error}"` : `Flow ended the clip with status "${job.status}"`);
  o.charged?.(typeof job.credits === "number" ? job.credits : cost);
  if (typeof job.credits === "number" && job.credits !== cost) throw new Error(`Flow charged ${job.credits} credits for this clip instead of the planned ${cost}`);
  const file = (job.files as string[] | undefined)?.[0];
  if (!file || !existsSync(file)) throw new Error("Flow finished the clip but the video file was not downloaded");
  copyFileSync(file, o.dest);
  o.log(`clip ${c.n} done (${job.credits ?? "?"} credits): ${file}`);
  return { credits: typeof job.credits === "number" ? job.credits : cost };
}

// ---------------------------------------------------------------------------------------------------------------------
// Step 3: join. Cuts the room tone around each clip's line, so the ad jumps from the last word of one clip to the first
// of the next, joins with flow_assemble, and checks the result has sound and the expected length.

export async function joinClips(
  m: Media,
  w: Worker,
  o: { dir: string; project: string; clips: string[]; names: number[]; account: number | null; savedNote: string; log: Log; step: (s: string) => void; pauseSafe?: boolean },
): Promise<{ final: string; seconds: number }> {
  const { dir, clips, log } = o;
  o.step("Trimming the quiet bits between the clips");
  const durations: number[] = [];
  const windows: ReturnType<typeof speechWindow>[] = [];
  for (const [i, f] of clips.entries()) {
    durations.push((await m.probe(f)).duration);
    const sw = speechWindow(await m.levels(f));
    if (!sw) log(`clip ${o.names[i]}: no clear speech found, kept whole`);
    windows.push(sw);
  }
  const trims = clipTrims(windows, durations);
  const expected = expectedSeconds(trims);
  log(`speech ${JSON.stringify(windows)} trims ${JSON.stringify(trims)} expected ${expected} s`);
  o.step("Joining the clips into one video");
  const r = await patient(w, "flow_assemble", { project: o.project, clips, trims, transition: TRANSITION, loudness: -14, output_name: "final" }, o.pauseSafe);
  const out = r.output as string | undefined;
  if (!out || !existsSync(out)) throw new Error("Joining the clips did not produce a video");
  const final = join(dir, "final.mp4");
  copyFileSync(out, final);
  o.step("Checking the finished video");
  const p = await m.probe(final);
  const saved = o.savedNote ? ` ${o.savedNote}` : "";
  if (!p.audio) throw new Stop(`The finished video has no sound, so it was not marked done.${saved}`, o.account);
  if (!(Math.abs(p.duration - expected) <= 0.5))
    throw new Stop(
      `The finished video is ${Number.isFinite(p.duration) ? p.duration.toFixed(1) : "an unknown number of"} seconds long instead of about ${expected.toFixed(1)}.${saved}`,
      o.account,
    );
  return { final, seconds: Math.round(p.duration * 10) / 10 };
}
