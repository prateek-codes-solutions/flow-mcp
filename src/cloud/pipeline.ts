// UGC Ad Maker Cloud: making a confirmed ad. Check each planned account (signed in, credits), make the clips in order,
// join them. Same rules as the desktop app: any failure stops the whole ad at once - no retries, no switching accounts
// (the STOP RULE) - and a cancel takes effect only between clips.
import { join } from "node:path";
import { Stop, STOP_RULE, advice, errText, joinClips, makeClip, pad, patient, type Log, type Media, type Obj, type Worker } from "../ugc-pipeline.js";
import type { Language, Length, Resolution, Script } from "../ugc-plan.js";
import type { PlanRow } from "./accounts.js";

export class Cancelled extends Error {}

export type Phase = "writing" | "confirm" | "queued" | "switching" | "clip" | "joining" | "done" | "failed" | "cancelled";

export interface GenerateOptions {
  jobId: string;
  dir: string;
  // Flow project folder (under FLOW_MCP_OUTPUT): a sibling of the job folder, so flow-mcp's own scene numbering never
  // collides with the job's scene-NN.mp4 copies.
  project: string;
  plan: PlanRow[];
  script: Script;
  refs: string[];
  input: { productName: string; language: Language; resolution: Resolution; length: Length };
  worker(accountId: number): Worker;
  ready(accountId: number): Promise<void>;
  account(accountId: number, s: { signedIn?: boolean; credits?: number | null; message?: string | null; checked?: boolean }): void;
  media: Media;
  progress(phase: Phase, clip: number | null, message: string): void;
  spent(credits: number): void;
  cancelled(): boolean;
  log: Log;
}

export async function generate(o: GenerateOptions): Promise<{ final: string; seconds: number }> {
  const { plan, input } = o;
  const where: { account: number | null; label: string; clip: number | null } = { account: null, label: "", clip: null };
  const at = (row: PlanRow, clip: number | null) => Object.assign(where, { account: row.accountId, label: row.accountLabel, clip });
  const checkCancel = () => {
    if (o.cancelled()) throw new Cancelled();
  };
  try {
    // Before anything is spent: a fresh Flow project on every planned account, then its sign-in and credits.
    const firsts = plan.filter((p, i) => plan.findIndex((q) => q.accountId === p.accountId) === i);
    for (const p of firsts) {
      checkCancel();
      at(p, null);
      const need = plan.filter((q) => q.accountId === p.accountId).reduce((s, q) => s + q.credits, 0);
      o.progress("queued", null, `Opening Flow on ${p.accountLabel}`);
      await o.ready(p.accountId);
      const w = o.worker(p.accountId);
      await patient(w, "flow_new_project", { title: `UGC ${o.jobId}` }, true);
      o.progress("queued", null, `Checking ${p.accountLabel}'s credits`);
      const flow = (await w.call("flow_status", {})).flow as Obj | undefined;
      if (!flow?.signedIn) {
        o.account(p.accountId, { signedIn: false, checked: true, message: "Signed out of Google Flow. Tap Sign in." });
        throw new Stop(`${p.accountLabel} is signed out of Google Flow. Sign in to it again on the Google accounts screen, then make the ad again. Nothing was spent.`, p.accountId);
      }
      if (flow.hint) throw new Stop(`${p.accountLabel}: ${flow.hint} Nothing was spent.`, p.accountId);
      if (typeof flow.credits_remaining !== "number")
        throw new Stop(`Could not read how many credits ${p.accountLabel} has. Sign in to it again on the Google accounts screen and check that Flow shows its plan and credits. Nothing was spent.`, p.accountId);
      o.account(p.accountId, { signedIn: true, credits: flow.credits_remaining, checked: true, message: null });
      o.log(`${p.accountLabel} (account ${p.accountId}): ${flow.credits_remaining} credits, needs ${need}`);
      if (flow.credits_remaining < need)
        throw new Stop(`${p.accountLabel} has ${flow.credits_remaining} credits, but this ad needs ${need} on it. Nothing was spent.`, p.accountId);
    }

    for (const [i, c] of plan.entries()) {
      checkCancel();
      at(c, c.clip);
      const label = `Making clip ${c.clip} of ${plan.length} on ${c.accountLabel}`;
      // Phase "switching" (progress.clip = the next clip) until that account's first clip is actually under way.
      let switching = i > 0 && plan[i - 1].accountId !== c.accountId;
      o.progress(switching ? "switching" : "clip", c.clip, switching ? `Switching to ${c.accountLabel} for clips ${c.clip}-${plan.at(-1)!.clip}` : label);
      await o.ready(c.accountId); // Chrome may have gone since the check (a paused and resumed server, a crash)
      const { credits } = await makeClip(
        o.worker(c.accountId),
        {
          project: o.project,
          refs: o.refs,
          script: o.script,
          productName: input.productName,
          language: input.language,
          resolution: input.resolution,
          index: i,
          clip: { n: c.clip, seconds: c.seconds },
          dest: join(o.dir, `scene-${pad(c.clip)}.mp4`),
          log: (m) => o.log(`${m} (account ${c.accountId})`),
          pauseSafe: true,
        },
        (job, pct) => {
          if (job.status === "running") switching = false;
          if (switching) return;
          o.progress("clip", c.clip, job.status === "queued" ? `${label}: waiting a moment before starting` : pct !== null ? `${label} (${pct}%)` : `${label}${job.progress ? ` (${job.progress})` : ""}`);
        },
      );
      o.spent(credits);
    }

    // Joining spends nothing, so a cancel asked during the last clip is not honoured here: the ad is finished instead.
    at(plan[0], null);
    o.progress("joining", null, "Joining the clips into one video");
    const out = await joinClips(o.media, o.worker(plan[0].accountId), {
      dir: o.dir,
      project: o.project,
      clips: plan.map((c) => join(o.dir, `scene-${pad(c.clip)}.mp4`)),
      names: plan.map((c) => c.clip),
      account: plan[0].accountId,
      savedNote: "",
      pauseSafe: true,
      log: o.log,
      step: (s) => o.progress("joining", null, s),
    });
    return out;
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    const raw = errText(e);
    // THE STOP RULE also leaves a note on the account, so the next ad does not walk into the same wall unwarned.
    if (where.account !== null && STOP_RULE.test(raw)) o.account(where.account, { message: advice(raw) || `Flow stopped the last ad: ${raw}` });
    if (e instanceof Stop) throw e;
    const tip = advice(raw);
    const place = where.clip ? `Clip ${where.clip} on ${where.label}` : where.account !== null ? where.label : "";
    throw new Stop(
      `${place ? `${place}: ` : ""}${raw}${/[.!?"]$/.test(raw) ? "" : "."} The ad was stopped here so no more credits are spent; nothing was retried.${tip ? ` ${tip}` : ""}`,
      where.account,
      where.clip,
    );
  }
}
