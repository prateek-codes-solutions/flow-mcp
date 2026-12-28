// UGC Ad Maker Cloud: jobs. Create (agy writes the script, then the plan is shown), confirm (one ad is charged, then
// queued), the queue (UGC_CLOUD_MAX_JOBS at once, one job per account), cancel, and the refund rule: an ad is given
// back when its job ends before any Flow credits were spent. Everything is kept in SQLite.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { extname, join } from "node:path";
import { plainWriter } from "./gemini-script.js";
import { Stop, errText, writeScript, type AgyResult, type Log, type Media } from "../ugc-pipeline.js";
import { tooLong, type Language, type Length, type Resolution, type Script } from "../ugc-plan.js";
import type { Accounts, PlanRow } from "./accounts.js";
import { ownsBrand } from "./auth.js";
import { canMakeAd, charge, checkToday, entitlement, giveBack } from "./codes.js";
import type { Config } from "./config.js";
import { all, one, run, tx, type Db, type Row } from "./db.js";
import { Cancelled, generate, type PartialAd, type Phase } from "./pipeline.js";
import { HttpError, type CloudExt, type User } from "./types.js";

export type CloudAgy = (args: string[], cwd: string, env: Record<string, string>) => Promise<AgyResult>;

export interface JobDeps {
  db: Db;
  config: Config;
  accounts: Accounts;
  ext: CloudExt;
  agy: CloudAgy;
  media: Media;
  log: Log;
}

export const UPLOAD_ID = /^(product|model)-[0-9a-f]{24}\.(jpg|png|webp)$/;
export const JOB_ID = /^[A-Za-z0-9_-]{16}$/;
const LANGUAGES: Language[] = ["Hinglish", "Hindi", "English"];
const OWNER_AGY = "The script writer isn't available right now. Ask the person who sent you this app to check it.";
const AGY_HINT = "If Antigravity is signed out, sign in to it again on the Antigravity card.";

const text = (v: unknown, name: string, max: number): string => {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `Please fill in ${name}.`);
  if (v.trim().length > max) throw new HttpError(400, `${name[0].toUpperCase()}${name.slice(1)} is too long (at most ${max} characters).`);
  return v.trim();
};

interface Input {
  length: Length;
  resolution: Resolution;
  language: Language;
  productName: string;
  productDescription: string;
  speech: string;
  productPhoto: string;
  modelPhoto: string;
}

export class Jobs {
  private running = new Map<string, { cancel: boolean }>();
  private writing = new Set<string>();

  constructor(private d: JobDeps) {
    this.recover();
  }

  dir = (id: string) => join(this.d.config.home, "jobs", id);
  upload = (userId: number, id: string) => join(this.d.config.home, "uploads", String(userId), id);

  private log(id: string, msg: string) {
    try {
      mkdirSync(this.dir(id), { recursive: true });
      appendFileSync(join(this.dir(id), "log.txt"), `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // A log line must never break an ad.
    }
  }

  private row(id: string): Row | undefined {
    return one(this.d.db, "SELECT * FROM jobs WHERE id = ?", id);
  }

  // Another user's job is "not found", never "forbidden".
  private own(user: User, id: string): Row {
    const r = JOB_ID.test(id) ? this.row(id) : undefined;
    if (!r || Number(r.user_id) !== user.id) throw new HttpError(404, "That ad was not found.");
    return r;
  }

  view(r: Row) {
    const plan = (r.plan ? JSON.parse(r.plan) : []) as PlanRow[];
    const script = r.script ? { clips: (JSON.parse(r.script) as Script).clips.map((c) => ({ line: c.line })) } : null;
    const made = r.result ? (JSON.parse(r.result) as { seconds: number; partial?: PartialAd | null }) : null;
    return {
      id: String(r.id),
      brandId: Number(r.brand_id),
      status: String(r.status),
      phase: String(r.phase),
      input: JSON.parse(r.input),
      script,
      plan,
      creditsTotal: plan.reduce((s, p) => s + p.credits, 0),
      creditsUsed: Number(r.credits_used),
      progress: r.progress ? JSON.parse(r.progress) : null,
      cancelling: this.running.get(String(r.id))?.cancel === true,
      refunded: r.refunded === 1,
      error: r.error ?? null,
      result: made && { url: `/media/jobs/${r.id}/final.mp4`, seconds: made.seconds },
      partial: made?.partial ?? null,
      created: Number(r.created),
      updated: Number(r.updated),
    };
  }

  get = (user: User, id: string) => this.view(this.own(user, id));
  list = (user: User) => all(this.d.db, "SELECT * FROM jobs WHERE user_id = ? ORDER BY created DESC, rowid DESC LIMIT 50", user.id).map((r) => this.view(r));

  private progress(id: string, phase: Phase, clip: number | null, message: string) {
    const r = this.row(id);
    const of = r?.plan ? (JSON.parse(r.plan) as PlanRow[]).length : null;
    run(this.d.db, "UPDATE jobs SET phase = ?, progress = ?, updated = ? WHERE id = ? AND status = 'active'", phase, JSON.stringify({ clip, of, message }), Date.now(), id);
    this.log(id, `${phase}${clip ? ` clip ${clip}` : ""}: ${message}`);
  }

  // Ends an active job. With no Flow credits spent, a charged ad is given back and does not count for the day.
  private end(id: string, status: "done" | "failed" | "cancelled", fields: { error?: string; result?: string; message: string }) {
    tx(this.d.db, () => {
      const r = this.row(id);
      if (!r || r.status !== "active") return;
      const unspent = status !== "done" && Number(r.credits_used) === 0;
      const refund = unspent && r.charged === 1;
      if (refund) giveBack(this.d.db, Number(r.user_id));
      const note = refund ? " Your ad was given back, so it does not count." : "";
      run(
        this.d.db,
        "UPDATE jobs SET status = ?, phase = ?, confirmed = ?, charged = ?, refunded = ?, error = ?, result = ?, progress = ?, updated = ? WHERE id = ?",
        status,
        status,
        unspent ? null : r.confirmed,
        refund ? 0 : r.charged,
        refund ? 1 : 0,
        fields.error ? fields.error + note : null,
        fields.result ?? null,
        JSON.stringify({ clip: null, of: r.plan ? JSON.parse(r.plan).length : null, message: fields.message + (fields.error ? "" : note) }),
        Date.now(),
        id,
      );
      this.log(id, `${status.toUpperCase()}${fields.error ? `: ${fields.error}` : ""}${refund ? " (ad given back)" : ""}`);
    });
  }

  private fail(id: string, e: unknown) {
    const message = e instanceof Stop || e instanceof HttpError ? e.message : `Something went wrong: ${errText(e)}. The ad was stopped so no more credits are spent.`;
    this.d.log(`job ${id} failed: ${errText(e)}`);
    this.end(id, "failed", { error: message, message: "Stopped. See the message below." });
  }

  // A server restart loses every running pipeline: those jobs fail (and are given back when nothing was spent).
  private recover() {
    for (const r of all(this.d.db, "SELECT id FROM jobs WHERE status = 'active'")) {
      this.end(String(r.id), "failed", { error: "The server restarted while this ad was being made, so it was stopped.", message: "Stopped. See the message below." });
    }
  }

  async create(user: User, b: Record<string, unknown>) {
    const brandId = Number(b.brandId);
    if (!Number.isInteger(brandId) || !ownsBrand(this.d.db, user.id, brandId)) throw new HttpError(404, "That brand was not found.");
    const length = Number(b.length);
    if (length !== 16 && length !== 32) throw new HttpError(400, "Pick a length: 16 seconds or 32 seconds.");
    if (b.resolution !== "720p" && b.resolution !== "360p") throw new HttpError(400, "Pick a quality: 720p or 360p.");
    if (!LANGUAGES.includes(b.language as Language)) throw new HttpError(400, "Pick a language: Hinglish, Hindi or English.");
    const photo = (v: unknown, what: string) => {
      if (typeof v !== "string" || !UPLOAD_ID.test(v) || !v.startsWith(`${what}-`) || !existsSync(this.upload(user.id, v))) throw new HttpError(400, `Please upload the ${what} photo again.`);
      return v;
    };
    const input: Input = {
      length,
      resolution: b.resolution,
      language: b.language as Language,
      productName: text(b.productName, "the product name", 100),
      productDescription: text(b.productDescription, "the product description", 2000),
      speech: text(b.speech, "what the person should say", 1000),
      productPhoto: photo(b.productPhoto, "product"),
      modelPhoto: photo(b.modelPhoto, "model"),
    };
    if (!canMakeAd(entitlement(this.d.db, user.id))) throw new HttpError(402, "You have no ads left. Redeem a code to make more.");
    checkToday(this.d.db, user.id, this.d.config.adsPerDay);
    let agy: { signedIn: boolean; shared?: boolean };
    try {
      agy = await this.d.ext.agyStatus(user.id);
    } catch (e) {
      this.d.log(`agyStatus: ${errText(e)}`);
      throw new HttpError(503, "Antigravity isn't answering on the server, so the script can't be written. Try again in a minute.");
    }
    if (!agy.signedIn && agy.shared) throw new HttpError(503, OWNER_AGY);
    if (!agy.signedIn) throw new HttpError(400, "Sign in to Antigravity first, on the Antigravity card. It writes the script.");
    const choice = this.d.accounts.choose(brandId, length, input.resolution);
    if (!choice.ok) throw new HttpError(400, choice.message);

    const id = randomBytes(12).toString("base64url");
    const now = Date.now();
    run(
      this.d.db,
      "INSERT INTO jobs(id, user_id, brand_id, status, phase, input, progress, created, updated) VALUES (?, ?, ?, 'active', 'writing', ?, ?, ?, ?)",
      id,
      user.id,
      brandId,
      JSON.stringify(input),
      JSON.stringify({ clip: null, of: null, message: plainWriter("Writing the script with Antigravity (about a minute)") }),
      now,
      now,
    );
    this.log(id, `created by user ${user.id}: ${JSON.stringify(input)}`);
    this.writing.add(id);
    void this.write(id, user.id, brandId, input).finally(() => this.writing.delete(id));
    return this.view(this.row(id)!);
  }

  private async write(id: string, userId: number, brandId: number, input: Input) {
    const old = this.row(id)?.script as string | null; // set when this is a rewrite
    try {
      const env = this.d.ext.agyEnv(userId);
      const { script } = await writeScript({
        agy: (args, cwd) => this.d.agy(args, cwd, env),
        dir: this.dir(id),
        input: {
          ...input,
          ...(old ? { speech: `${input.speech}\n(The seller did not like this version, so write a clearly different one: ${(JSON.parse(old) as Script).clips.map((c) => `"${c.line}"`).join(" ")})` } : {}),
          productPhoto: this.upload(userId, input.productPhoto), modelPhoto: this.upload(userId, input.modelPhoto),
        },
        length: input.length,
        clipCount: input.length === 32 ? 4 : 2,
        log: (m) => this.log(id, m),
        step: (s) => this.progress(id, "writing", null, plainWriter(s)),
        signInHint: Object.keys(env).length ? AGY_HINT : OWNER_AGY,
      });
      if (this.row(id)?.status !== "active") return; // cancelled while writing
      const choice = this.d.accounts.choose(brandId, input.length, input.resolution);
      if (!choice.ok) throw new Stop(choice.message);
      run(this.d.db, "UPDATE jobs SET script = ?, plan = ?, accounts = ? WHERE id = ?", JSON.stringify(script), JSON.stringify(choice.plan), JSON.stringify(choice.accounts), id);
      this.progress(id, "confirm", null, `Check the script and the cost (${choice.total} credits), then confirm`);
    } catch (e) {
      if (!old) return this.fail(id, e instanceof Stop ? new Stop(plainWriter(e.message)) : e);
      this.log(id, `rewrite failed: ${errText(e)}`);
      this.progress(id, "confirm", null, "A new script could not be written, so this is the one you had. You can change the words yourself.");
    }
  }

  private confirming(user: User, id: string): Row {
    const r = this.own(user, id);
    if (r.status !== "active" || r.phase !== "confirm") throw new HttpError(409, "This ad is not waiting for your OK.");
    return r;
  }

  // The user's own words in place of the written ones, one line per clip, still short enough to say in time.
  editScript(user: User, id: string, lines: unknown) {
    const r = this.confirming(user, id);
    const script = JSON.parse(r.script) as Script;
    if (!Array.isArray(lines) || lines.length !== script.clips.length) throw new HttpError(400, "The script did not arrive complete. Please try again.");
    script.clips.forEach((c, i) => (c.line = text(lines[i], "every part of the script", 400).replace(/\s+/g, " ")));
    const long = tooLong(script)[0];
    if (long) throw new HttpError(400, `Part ${long.clip} is too long to say in ${long.seconds} seconds: it has ${long.words} words, and at most ${long.limit} fit.`);
    run(this.d.db, "UPDATE jobs SET script = ?, updated = ? WHERE id = ?", JSON.stringify(script), Date.now(), id);
    this.log(id, `script edited: ${JSON.stringify(script.clips.map((c) => c.line))}`);
    return this.view(this.row(id)!);
  }

  rewrite(user: User, id: string) {
    const r = this.confirming(user, id);
    this.progress(id, "writing", null, "Writing a new script (about a minute)");
    this.writing.add(id);
    void this.write(id, user.id, Number(r.brand_id), JSON.parse(r.input) as Input).finally(() => this.writing.delete(id));
    return this.view(this.row(id)!);
  }

  confirm(user: User, id: string) {
    this.confirming(user, id);
    tx(this.d.db, () => {
      checkToday(this.d.db, user.id, this.d.config.adsPerDay);
      const charged = charge(this.d.db, user.id);
      run(this.d.db, "UPDATE jobs SET charged = ?, confirmed = ?, phase = 'queued', updated = ? WHERE id = ?", charged, Date.now(), Date.now(), id);
    });
    this.progress(id, "queued", null, "Waiting for a free slot to start");
    this.pump();
    return this.view(this.row(id)!);
  }

  // Before generation starts the job ends at once. While clips are being made it ends before the next clip. Joining
  // spends nothing and takes seconds, so it is not interrupted.
  cancel(user: User, id: string) {
    const r = this.own(user, id);
    if (r.status !== "active") throw new HttpError(409, "This ad is already finished.");
    const live = this.running.get(id);
    if (!live) this.end(id, "cancelled", { message: "Cancelled." });
    else if (r.phase === "joining") throw new HttpError(409, "All the clips are made; the ad is being joined and is ready in a moment.");
    else {
      live.cancel = true;
      this.log(id, "cancel asked; it takes effect before the next clip");
    }
    return this.view(this.row(id)!);
  }

  pump() {
    for (const r of all(this.d.db, "SELECT id, accounts FROM jobs WHERE status = 'active' AND phase = 'queued' ORDER BY created")) {
      if (this.running.size >= this.d.config.maxJobs) return;
      const id = String(r.id);
      const ids = JSON.parse(r.accounts) as number[];
      if (this.running.has(id) || ids.some((a) => this.d.accounts.isBusy(a))) continue;
      this.start(id, ids);
    }
  }

  private start(id: string, ids: number[]) {
    const r = this.row(id)!;
    const input = JSON.parse(r.input) as Input;
    const live = { cancel: false };
    this.running.set(id, live);
    for (const a of ids) this.d.accounts.busy.add(a);
    this.d.accounts.markUsed(ids);
    const dir = this.dir(id);
    this.log(id, `started on accounts ${ids.join(", ")}`);
    generate({
      jobId: id,
      dir,
      project: `${id}.flow`,
      plan: JSON.parse(r.plan) as PlanRow[],
      script: JSON.parse(r.script) as Script,
      refs: [join(dir, `product${extname(input.productPhoto)}`), join(dir, `model${extname(input.modelPhoto)}`)],
      input,
      worker: (a) => this.d.accounts.worker(a),
      ready: (a) => this.d.accounts.ready(a, ids.filter((x) => x !== a)),
      account: (a, s) => this.d.accounts.update(a, s),
      media: this.d.media,
      progress: (phase, clip, message) => this.progress(id, phase, clip, message),
      spent: (account, credits) =>
        tx(this.d.db, () => {
          run(this.d.db, "UPDATE jobs SET credits_used = credits_used + ?, updated = ? WHERE id = ?", credits, Date.now(), id);
          this.d.accounts.spend(account, credits);
        }),
      cancelled: () => live.cancel,
      log: (m) => this.log(id, m),
    })
      .then(({ seconds, partial }) => this.end(id, "done", { result: JSON.stringify({ seconds, partial }), message: `Your ${seconds}-second ad is ready.` }))
      .catch((e) => (e instanceof Cancelled ? this.end(id, "cancelled", { message: "Cancelled before the next clip." }) : this.fail(id, e)))
      .finally(() => {
        for (const a of ids) this.d.accounts.busy.delete(a);
        this.running.delete(id);
        this.pump();
      });
  }

  get active(): number {
    return this.running.size;
  }

  // Jobs that are doing something right now (agy writing, or generating), not waiting for the user.
  get working(): number {
    return this.running.size + this.writing.size;
  }
}
