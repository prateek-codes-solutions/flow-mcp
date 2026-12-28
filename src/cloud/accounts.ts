// UGC Ad Maker Cloud: brand Google accounts, one flow-mcp worker each, and which accounts an ad runs on.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { McpWorker, errText, patient, type Log, type Worker } from "../ugc-pipeline.js";
import { clipCost, clipPlan, type Length, type Resolution } from "../ugc-plan.js";
import type { Config } from "./config.js";
import { all, one, run, type Db, type Row } from "./db.js";
import { HttpError, type AccountView, type AccountsApi, type CloudExt } from "./types.js";

export interface PlanRow {
  clip: number;
  seconds: number;
  accountId: number;
  accountLabel: string;
  credits: number;
}

export type Choice = { ok: true; plan: PlanRow[]; accounts: number[]; total: number } | { ok: false; message: string };

export type MakeWorker = (accountId: number, env: Record<string, string>, label: string) => Worker & { close?(): void };

const view = (r: Row, busy: boolean): AccountView => ({
  id: Number(r.id),
  brandId: Number(r.brand_id),
  label: String(r.label),
  position: Number(r.position),
  signedIn: r.signed_in === 1,
  credits: r.credits === null ? null : Number(r.credits),
  checked: r.checked === null ? null : Number(r.checked),
  message: r.message ?? null,
  busy,
});

export class Accounts implements AccountsApi {
  // Accounts a running job is generating on. One job per account at a time.
  readonly busy = new Set<number>();
  private workers = new Map<number, Worker & { close?(): void }>();
  // Credit readings under way (after a sign-in). ready() waits for them, so an ad never shares the page with one.
  private readings = new Map<number, Promise<void>>();

  // Flow shows its signed-in address for a moment before it moves a signed-out visitor to /about, so "signed in" must hold.
  static confirmMs = 5_000;

  constructor(
    private db: Db,
    private config: Config,
    private ext: CloudExt,
    private log: Log,
    private makeWorker: MakeWorker = (_id, env, label) => new McpWorker(env, label, log),
  ) {}

  env(id: number): Record<string, string> {
    return {
      FLOW_MCP_HOME: join(this.config.home, "accounts", String(id)),
      FLOW_MCP_CDP_PORT: String(this.config.cdpBase + id),
      FLOW_MCP_PORT: String(this.config.httpBase + id),
      FLOW_MCP_OUTPUT: join(this.config.home, "jobs"),
      DISPLAY: this.config.display,
    };
  }

  isBusy = (id: number) => this.busy.has(id);
  inUse = (id: number) => this.busy.has(id) || this.readings.has(id);
  brandOf = (id: number): number | null => (this.row(id) ? Number(this.row(id)!.brand_id) : null);
  userCanUseBrand = (userId: number, brandId: number) => Boolean(one(this.db, "SELECT 1 FROM user_brands WHERE user_id = ? AND brand_id = ?", userId, brandId));

  private row = (id: number) => one(this.db, "SELECT * FROM accounts WHERE id = ?", id);

  get(id: number): AccountView | null {
    const r = this.row(id);
    return r ? view(r, this.isBusy(id)) : null;
  }

  forUser(userId: number, id: number): AccountView | null {
    const r = one(this.db, "SELECT a.* FROM accounts a JOIN user_brands ub ON ub.brand_id = a.brand_id WHERE a.id = ? AND ub.user_id = ?", id, userId);
    return r ? view(r, this.isBusy(id)) : null;
  }

  list(brandId: number): AccountView[] {
    return all(this.db, "SELECT * FROM accounts WHERE brand_id = ? ORDER BY position, id", brandId).map((r) => view(r, this.isBusy(Number(r.id))));
  }

  add(brandId: number, label: string): AccountView {
    const pos = Number(one(this.db, "SELECT COALESCE(MAX(position), 0) + 1 AS p FROM accounts WHERE brand_id = ?", brandId)!.p);
    const id = Number(run(this.db, "INSERT INTO accounts(brand_id, label, position) VALUES (?, ?, ?)", brandId, label, pos).lastInsertRowid);
    return this.get(id)!;
  }

  rename(id: number, label: string): AccountView {
    run(this.db, "UPDATE accounts SET label = ? WHERE id = ?", label, id);
    return this.get(id)!;
  }

  // A clip was made: its price comes off at once, without asking Google. Every ad reads the real number before it starts.
  spend(id: number, credits: number): void {
    run(this.db, "UPDATE accounts SET credits = MAX(0, credits - ?) WHERE id = ? AND credits IS NOT NULL", credits, id);
  }

  usedByActiveJob(id: number): boolean {
    return this.isBusy(id) || all(this.db, "SELECT accounts FROM jobs WHERE status = 'active' AND accounts IS NOT NULL").some((j) => (JSON.parse(j.accounts) as number[]).includes(id));
  }

  remove(id: number): void {
    if (this.usedByActiveJob(id)) throw new HttpError(409, "An ad is using this account. Remove it when the ad is finished.");
    this.workers.get(id)?.close?.();
    this.workers.delete(id);
    run(this.db, "DELETE FROM accounts WHERE id = ?", id);
    // The folder holds the account's Google sign-in (Chrome profile). Best effort: Chrome may still hold files open.
    try {
      rmSync(this.env(id).FLOW_MCP_HOME, { recursive: true, force: true });
    } catch (e) {
      this.log(`account ${id}: profile folder not removed: ${errText(e)}`);
    }
  }

  worker(id: number): Worker {
    let w = this.workers.get(id);
    if (!w) {
      w = this.makeWorker(id, this.env(id), String(this.row(id)?.label ?? `Account ${id}`));
      this.workers.set(id, w);
    }
    return w;
  }

  // B starts the account's Chrome. Until that exists (or if it fails) flow-mcp launches Chrome itself.
  async ready(id: number, done: number[] = []): Promise<void> {
    await this.readings.get(id);
    await this.chrome(id, done);
  }

  private async chrome(id: number, done: number[]): Promise<void> {
    try {
      await this.ext.ensureChrome(id, done);
    } catch (e) {
      this.log(`account ${id}: ensureChrome: ${errText(e)} (flow-mcp will start Chrome itself)`);
    }
  }

  update(id: number, s: { signedIn?: boolean; credits?: number | null; message?: string | null; checked?: boolean }): void {
    const r = this.row(id);
    if (!r) return;
    run(
      this.db,
      "UPDATE accounts SET signed_in = ?, credits = ?, message = ?, checked = ? WHERE id = ?",
      s.signedIn === undefined ? r.signed_in : s.signedIn ? 1 : 0,
      s.credits === undefined ? r.credits : s.credits,
      s.message === undefined ? r.message : s.message,
      s.checked ? Date.now() : r.checked,
      id,
    );
  }

  markUsed = (ids: number[]) => ids.forEach((id) => run(this.db, "UPDATE accounts SET last_used = ? WHERE id = ?", Date.now(), id));

  // detailed:false never opens Flow's account panel. The credits are read afterwards, in the background, only when they
  // are needed: a new sign-in (perhaps another Google account), never read, or too few for an ad (Google adds more monthly).
  async check(id: number): Promise<AccountView> {
    if (!this.row(id)) throw new HttpError(404, "That account was not found.");
    if (this.isBusy(id)) throw new HttpError(409, "This account is making an ad right now. Check it again when the ad is finished.");
    await this.ready(id);
    try {
      const status = async () => ((await this.worker(id).call("flow_status", { detailed: false })).flow ?? {}) as Record<string, unknown>;
      let flow = await status();
      if (flow.signedIn === true) {
        await new Promise((r) => setTimeout(r, Accounts.confirmMs));
        flow = await status();
      }
      const signedIn = flow.signedIn === true;
      const before = this.get(id);
      const read = signedIn && (!before?.signedIn || before.credits === null || before.credits < clipCost(16, "720p"));
      this.update(id, {
        signedIn,
        ...(signedIn && !before?.signedIn ? { credits: null } : {}),
        checked: true,
        message: signedIn ? null : "Not signed in to Google Flow. Tap Sign in.",
        ...(typeof flow.credits_remaining === "number" ? { credits: flow.credits_remaining } : {}),
      });
      if (read) this.readings.set(id, this.readCredits(id).finally(() => this.readings.delete(id)));
    } catch (e) {
      this.update(id, { checked: true, message: `Could not check this account: ${errText(e)}` });
    }
    return this.get(id)!;
  }

  // Resolves when no credit reading is under way for this account.
  settled = async (id: number) => void (await this.readings.get(id));

  // Flow shows the credits only inside a project. Best effort: without them the account still works.
  private async readCredits(id: number): Promise<void> {
    try {
      const w = this.worker(id);
      await patient(w, "flow_new_project", { title: "UGC credits" }, true);
      const flow = ((await w.call("flow_status", {})).flow ?? {}) as Record<string, unknown>;
      if (typeof flow.credits_remaining === "number") this.update(id, { credits: flow.credits_remaining, checked: true });
    } catch (e) {
      this.log(`account ${id}: credits not read: ${errText(e)}`);
    }
  }

  // Brand-scoped choice (generalises chooseAccounts in src/ugc-plan.ts): 16 s runs on ONE account, 32 s puts its second
  // 16 s block on a DIFFERENT account. Candidates are signed in, free, and have enough credits when known, taken least
  // recently used first, so the brand's accounts rotate.
  choose(brandId: number, length: Length, resolution: Resolution): Choice {
    const need = clipCost(10, resolution) + clipCost(6, resolution);
    const rows = all(this.db, "SELECT * FROM accounts WHERE brand_id = ? ORDER BY COALESCE(last_used, 0), position, id", brandId);
    const why = (r: Row): string | null =>
      r.signed_in !== 1 ? "is not signed in" : this.isBusy(Number(r.id)) ? "is busy with another ad" : r.credits !== null && Number(r.credits) < need ? `has only ${r.credits} credits` : null;
    const ready = rows.filter((r) => why(r) === null);
    const want = length === 32 ? 2 : 1;
    if (ready.length < want) {
      const cheaper = resolution === "720p" ? ` A 360p ad needs only ${clipCost(16, "360p")} credits per account.` : "";
      const notes = rows.filter((r) => why(r) !== null).map((r) => `${r.label} ${why(r)}`);
      const head =
        length === 32
          ? `A 32-second ad needs 2 different Google accounts that are signed in, free and have at least ${need} credits each; this brand has ${ready.length} ready${ready.length ? ` (${ready.map((r) => r.label).join(", ")})` : ""}.`
          : `A 16-second ad needs one Google account that is signed in, free and has at least ${need} credits; this brand has none ready.`;
      const tail = rows.length ? ` ${notes.join("; ")}.` : " This brand has no Google accounts yet: add one and sign in to it.";
      return { ok: false, message: `${head}${tail}${cheaper} Nothing was spent.` };
    }
    const picked = ready.slice(0, want);
    const plan = clipPlan(length).map((c) => {
      const a = picked[c.account - 1];
      return { clip: c.n, seconds: c.seconds, accountId: Number(a.id), accountLabel: String(a.label), credits: clipCost(c.seconds, resolution) };
    });
    return { ok: true, plan, accounts: picked.map((a) => Number(a.id)), total: plan.reduce((s, p) => s + p.credits, 0) };
  }

  closeAll(): void {
    for (const w of this.workers.values()) w.close?.();
    this.workers.clear();
  }
}
