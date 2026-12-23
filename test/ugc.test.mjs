// UGC Ad Maker: the plan, the money maths, the script parsing and the whole pipeline with fake workers. No browser, no
// Flow, no Antigravity, no credits.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";

const scratch = mkdtempSync(join(tmpdir(), "ugc-test-"));
process.env.UGC_HOME = join(scratch, "home");
process.env.UGC_ADS_DIR = join(scratch, "ads");
after(() => rmSync(scratch, { recursive: true, force: true }));

const plan = await import("../dist/ugc-plan.js");
const { clipPlan, clipCost, chooseAccounts, wordLimit, countWords, tooLong, agyPrompt, scriptSchema, parseAgyOutput, flowPrompt, speechWindow, clipTrims, keptSeconds, expectedSeconds, TRANSITION } = plan;

// 50 ms RMS levels: room tone at `floor` dB, speech at -18 dB from `start` to `end` seconds, with optional quiet dips.
const levels = (seconds, start, end, { floor = -38, dips = [] } = {}) =>
  Array.from({ length: Math.round(seconds / 0.05) }, (_, i) => {
    const t = i * 0.05 + 0.001;
    if (t < start || t >= end) return floor;
    return dips.some(([a, b]) => t >= a && t < b) ? -30 : -18;
  });
const { Ad, Updater, updateGuard, RESTART_CODE } = await import("../dist/ugc.js");

const script = (n) => ({
  model_description: "A woman in her late twenties with shoulder-length black hair",
  pronoun: "she",
  outfit: "She wears a plain white t-shirt",
  product_look: "a white plastic jar with a green screw lid",
  label_text: "GlowFix Night Cream",
  location: "A bright, tidy bedroom",
  lighting: "Soft daylight from a window",
  voice: "A warm, friendly young female voice speaking natural Hinglish",
  clips: Array.from({ length: n }, (_, i) => ({ line: `Line number ${i + 1} is short`, camera: `a phone propped on a stand at chest height, shot ${i + 1}` })),
});

describe("clipPlan and clipCost", () => {
  test("16 s is 10 + 6 on account 1", () => {
    assert.deepEqual(clipPlan(16), [
      { n: 1, seconds: 10, account: 1 },
      { n: 2, seconds: 6, account: 1 },
    ]);
  });
  test("32 s switches to account 2 for clips 3 and 4", () => {
    assert.deepEqual(clipPlan(32).map((c) => [c.n, c.seconds, c.account]), [[1, 10, 1], [2, 6, 1], [3, 10, 2], [4, 6, 2]]);
  });
  test("costs", () => {
    assert.equal(clipCost(10, "720p") + clipCost(6, "720p"), 48);
    assert.equal(clipPlan(32).reduce((s, c) => s + clipCost(c.seconds, "360p"), 0), 32);
    assert.equal(clipCost(10, "360p"), 10);
  });
});

describe("chooseAccounts", () => {
  test("16 s uses account 1 when it has enough", () => {
    const c = chooseAccounts(16, "720p", { 1: 48, 2: 500 }, { 1: true, 2: true });
    assert.equal(c.ok, true);
    assert.deepEqual(c.clips.map((x) => x.account), [1, 1]);
    assert.equal(c.total, 48);
    assert.deepEqual(c.rows, [
      { clip: 1, seconds: 10, account: 1, credits: 30, creditsLeftAfter: 18 },
      { clip: 2, seconds: 6, account: 1, credits: 18, creditsLeftAfter: 0 },
    ]);
    assert.deepEqual(c.perAccount, { 1: 48 });
  });
  test("16 s falls to account 2 only when 1 is short and 2 is signed in with enough", () => {
    const c = chooseAccounts(16, "720p", { 1: 47, 2: 100 }, { 1: true, 2: true });
    assert.deepEqual(c.clips.map((x) => x.account), [2, 2]);
    assert.equal(c.rows[1].creditsLeftAfter, 52);
    const notIn = chooseAccounts(16, "720p", { 1: 47, 2: 100 }, { 1: true, 2: false });
    assert.equal(notIn.ok, false);
    assert.match(notIn.message, /Account 1 has 47 credits/);
    assert.match(notIn.message, /Account 2 is not signed in/);
    const bothShort = chooseAccounts(16, "720p", { 1: 10, 2: 20 }, { 1: true, 2: true });
    assert.equal(bothShort.ok, false);
    assert.match(bothShort.message, /Account 2 has 20 credits/);
    assert.match(bothShort.message, /needs 48/);
  });
  test("32 s needs both accounts, each covering its own block", () => {
    const ok = chooseAccounts(32, "360p", { 1: 16, 2: 16 }, { 1: true, 2: true });
    assert.deepEqual(ok.clips.map((x) => x.account), [1, 1, 2, 2]);
    assert.equal(ok.total, 32);
    assert.deepEqual(ok.perAccount, { 1: 16, 2: 16 });
    const noTwo = chooseAccounts(32, "720p", { 1: 500 }, { 1: true, 2: false });
    assert.equal(noTwo.ok, false);
    assert.match(noTwo.message, /Account 2/);
    const short2 = chooseAccounts(32, "720p", { 1: 500, 2: 40 }, { 1: true, 2: true });
    assert.equal(short2.ok, false);
    assert.match(short2.message, /Account 2 has 40 credits but needs 48/);
    assert.doesNotMatch(short2.message, /Account 1 has/);
  });
  test("account 1 not signed in", () => {
    assert.match(chooseAccounts(16, "720p", { 1: 100 }, { 1: false }).message, /Account 1 is not signed in/);
  });
});

describe("word limits", () => {
  test("limits per clip", () => {
    assert.equal(wordLimit(10), 27);
    assert.equal(wordLimit(6), 16);
  });
  test("counting ignores stray punctuation", () => {
    assert.equal(countWords("  Yeh cream - bilkul  amazing hai!  "), 5);
    assert.equal(countWords("यह क्रीम"), 2);
  });
  test("tooLong names the clip and limit", () => {
    const s = script(2);
    assert.deepEqual(tooLong(s), []);
    s.clips[1].line = Array.from({ length: 17 }, () => "word").join(" ");
    assert.deepEqual(tooLong(s).map((l) => [l.clip, l.words, l.limit]), [[2, 17, 16]]);
  });
});

describe("agy prompt and schema", () => {
  const input = { productName: "GlowFix", productDescription: "Night cream", speech: "Excited", language: "Hinglish", productPhoto: "C:\\a\\product.jpg", modelPhoto: "C:\\a\\model.png" };
  test("prompt opens both photos and states the limits", () => {
    const p = agyPrompt(input, 32);
    assert.match(p, /^Do not run any shell commands/);
    assert.ok(p.includes("C:\\a\\product.jpg") && p.includes("C:\\a\\model.png"));
    assert.match(p, /never more than 27 words for clip 1, 16 words for clip 2, 27 words for clip 3, 16 words for clip 4/);
    assert.match(p, /Invent no health/);
    assert.match(p, /scroll-stopping hook/);
    assert.match(p, /Never open with "Guys", "Hello everyone", "Kya aap\.\.\.", "Agar aapko \.\.\. chahiye", or the product name/);
    assert.match(p, /voice note, not an advert/);
    assert.match(p, /Never "order karna", "wait mat karna", "link pe click karo"/);
    assert.match(p, /draft three different hooks/);
    assert.match(p, /Bland: .*serum/);
    assert.match(p, /Catchy: .*protein bar|Catchy: .*bar rehta/);
    assert.match(p, /Clip 2: .*how I discovered the product/);
    assert.match(p, /Clip 4: .*call to action/);
    assert.match(agyPrompt(input, 16), /Clip 1: .*hook, my problem, and what changed/);
    assert.match(p, /ad of about 32 seconds/);
    assert.ok(!agyPrompt(input, 16).includes("Clip 3"));
    assert.match(agyPrompt(input, 16, "SHORTER PLEASE"), /SHORTER PLEASE/);
  });
  test("schema fixes the clip count", () => {
    const s = scriptSchema(4);
    assert.equal(s.properties.clips.minItems, 4);
    assert.equal(s.properties.clips.maxItems, 4);
    assert.ok(s.required.includes("label_text"));
  });
});

describe("speechWindow", () => {
  test("finds the line inside a real-shaped clip: head and tail room tone, a breath in the middle", () => {
    // Clip 1 of the 2026-12-23 ad: speech 0.45-8.7 s of 10 s, a 0.3 s breath at 4 s that must not end the window.
    assert.deepEqual(speechWindow(levels(10, 0.45, 8.7, { dips: [[4, 4.3]] })), { start: 0.45, end: 8.7 });
  });
  test("a single loud window (a click) is not speech", () => {
    const l = levels(6, 1, 5);
    l[2] = -10;
    l[115] = -10;
    assert.deepEqual(speechWindow(l), { start: 1, end: 5 });
  });
  test("the threshold follows a noisy room's floor, but never below -34 dB", () => {
    const noisy = levels(6, 1, 5, { floor: -26 });
    assert.deepEqual(speechWindow(noisy), { start: 1, end: 5 });
    assert.equal(speechWindow(levels(6, 1, 5, { floor: -120 })).start, 1);
    assert.equal(speechWindow(levels(6, 1, 5, { floor: -120 }).map((v) => (v === -18 ? -36 : v))), null);
  });
  test("null for silence, for under 1 s of speech, and for nothing", () => {
    assert.equal(speechWindow(levels(6, 0, 0)), null);
    assert.equal(speechWindow(levels(6, 2, 2.9)), null);
    assert.equal(speechWindow([]), null);
  });
});

describe("clipTrims", () => {
  test("the two real clips: tight jump cut, a little more air at the very end, punch-in on clip 2", () => {
    const t = clipTrims([{ start: 0.45, end: 8.7 }, { start: 0.45, end: 5.2 }], [10.027, 6.037]);
    assert.deepEqual(t, [
      { from: 0.37, to: 8.95, fade_in: 0.03, fade_out: 0.06 },
      { from: 0.33, to: 5.8, fade_in: 0.03, fade_out: 0.06, crop: { w: 0.9 } },
    ]);
    assert.equal(keptSeconds(t), 14.05);
    assert.equal(expectedSeconds(t), 13.85);
  });
  test("expected length takes 0.2 s off per dissolve join", () => {
    assert.deepEqual(TRANSITION, { type: "dissolve", seconds: 0.2 });
    const t = clipTrims([{ start: 0.5, end: 8.5 }, { start: 0.45, end: 5 }, { start: 0.5, end: 8.5 }, { start: 0.45, end: 5 }], [10, 6, 10, 6]);
    assert.equal(expectedSeconds(t), Math.round((keptSeconds(t) - 0.6) * 1000) / 1000);
    assert.equal(expectedSeconds(t.slice(0, 1)), keptSeconds(t.slice(0, 1)));
  });
  test("clamped to the clip, no fade on an untouched edge, a clip without speech kept whole", () => {
    const t = clipTrims([{ start: 0.05, end: 9.9 }, null, { start: 1, end: 9 }, { start: 0.5, end: 5.9 }], [10, 6, 10, 6]);
    assert.deepEqual(t[0], { from: 0, to: 10 });
    assert.deepEqual(t[1], { from: 0, to: 6, crop: { w: 0.9 } });
    assert.deepEqual(t[2], { from: 0.88, to: 9.25, fade_in: 0.03, fade_out: 0.06 });
    assert.deepEqual(t[3], { from: 0.38, to: 6, fade_in: 0.03, crop: { w: 0.9 } });
  });
});

describe("parseAgyOutput", () => {
  const line = (inner, extra = {}) =>
    JSON.stringify({ conversation_id: "x", status: "SUCCESS", response: JSON.stringify(inner), structured_output: inner, usage: {}, ...extra });
  test("reads structured_output from agy's one JSON line", () => {
    assert.deepEqual(parseAgyOutput(`some log\n${line(script(2))}\n`, 2), script(2));
  });
  test("falls back to response, fenced or not", () => {
    const raw = JSON.stringify({ conversation_id: "x", status: "SUCCESS", response: "```json\n" + JSON.stringify(script(4)) + "\n```", usage: {} });
    assert.equal(parseAgyOutput(raw, 4).clips.length, 4);
  });
  test("rejects bad input with a clear error", () => {
    assert.throws(() => parseAgyOutput("", 2), /no answer/);
    assert.throws(() => parseAgyOutput("{not json", 2), /not valid JSON/);
    assert.throws(() => parseAgyOutput(line(script(2)), 4), /wrote 2 clips; this ad needs 4/);
    assert.throws(() => parseAgyOutput(line({ ...script(2), label_text: " " }), 2), /label_text/);
    assert.throws(() => parseAgyOutput(line({ ...script(2), pronoun: "they" }), 2), /pronoun/);
    assert.throws(() => parseAgyOutput(line(script(2), { status: "ERROR", response: "quota" }), 2), /status ERROR/);
    assert.throws(() => parseAgyOutput(JSON.stringify({ status: "SUCCESS", response: "Sure! Here it is" }), 2), /expected format/);
  });
});

describe("flowPrompt", () => {
  test("the shared block is byte-identical across clips and the line is quoted", () => {
    const s = script(4);
    const prompts = [0, 1, 2, 3].map((i) => flowPrompt(s, "GlowFix", i, i % 2 ? 6 : 10, "Hinglish"));
    const shared = prompts.map((p) => p.split("\n\nCamera:")[0]);
    assert.ok(shared.every((b) => b === shared[0]));
    assert.match(shared[0], /She holds GlowFix still near the lens/);
    assert.match(shared[0], /The label reads: "GlowFix Night Cream"\./);
    assert.ok(prompts[1].includes('"Line number 2 is short"'));
    assert.match(prompts[1], /0\.0-5\.5 s: she looks into the camera/);
    assert.match(prompts[1], /5\.5-6\.0 s: she keeps smiling/);
    assert.match(prompts[0], /Camera: a phone propped on a stand at chest height, shot 1\./);
  });
  test("uses the script's pronoun", () => {
    const p = flowPrompt({ ...script(2), pronoun: "he" }, "GlowFix", 0, 10, "English");
    assert.match(p, /He holds GlowFix/);
    assert.match(p, /he looks into the camera/);
  });
});

describe("pipeline with fake workers", () => {
  const clipFile = join(scratch, "fake-clip.mp4");
  const photo = join(scratch, "p.jpg");
  writeFileSync(clipFile, "x");
  writeFileSync(photo, "x");

  // failAt: the clip number whose job fails. Every call is recorded as [account, tool].
  // Odd clips are 10 s with speech 0.5-8.5 s, even clips 6 s with speech 0.45-5 s. Kept: 16 s ad 13.6 s, 32 s reel 26.89 s;
  // minus 0.2 s per dissolve join: 13.4 s and 26.29 s.
  const kept = { 16: 13.4, 32: 26.29 };
  function fakes({ credits = { 1: 500, 2: 500 }, failAt = 0, length = 32, finalSeconds = kept[length] } = {}) {
    const calls = [];
    let job = 0;
    const worker = (n) => ({
      async call(tool, args) {
        calls.push([n, tool, args]);
        if (tool === "flow_new_project") return { id: "p", title: args.title };
        if (tool === "flow_status") return { flow: { signedIn: true, inProject: true, credits_remaining: credits[n] } };
        if (tool === "flow_generate") return { jobs: [{ id: `j${++job}`, status: "queued" }] };
        if (tool === "flow_wait") {
          const id = args.job_ids[0];
          const n2 = Number(id.slice(1));
          if (n2 === failAt) return { finished: true, jobs: [{ id, status: "failed", error: "We noticed some unusual activity" }] };
          const cost = (n2 % 2 ? 10 : 6) * 3;
          return { finished: true, jobs: [{ id, status: "done", credits: cost, files: [clipFile] }] };
        }
        if (tool === "flow_assemble") return { still_working: true, task_id: "task-1" };
        throw new Error(`unexpected ${tool}`);
      },
    });
    // flow_wait on a task id answers the assemble.
    const workers = { 1: worker(1), 2: worker(2) };
    for (const w of Object.values(workers)) {
      const inner = w.call;
      w.call = async (tool, args) =>
        tool === "flow_wait" && args.job_ids[0].startsWith("task-") ? (calls.push(["?", tool, args]), { finished: true, tasks: [{ status: "done", result: { output: clipFile } }] }) : inner(tool, args);
    }
    const opened = [];
    const deps = {
      worker: (n) => workers[n],
      agy: async () => ({ code: 0, stdout: JSON.stringify({ conversation_id: "x", status: "SUCCESS", response: "", structured_output: script(length === 32 ? 4 : 2), usage: {} }), stderr: "" }),
      probe: async (f) => {
        const n = Number(f.match(/scene-(\d+)\.mp4$/)?.[1]);
        return { audio: true, duration: n ? (n % 2 ? 10 : 6) : finalSeconds };
      },
      levels: async (f) => (Number(f.match(/scene-(\d+)\.mp4$/)[1]) % 2 ? levels(10, 0.5, 8.5) : levels(6, 0.45, 5)),
      open: (f) => opened.push(f),
      signedOut: () => {},
    };
    return { calls, deps, opened };
  }

  const request = (length) => ({ length, resolution: "720p", language: "Hinglish", productName: "GlowFix", productDescription: "Night cream", speech: "Happy", productPhoto: photo, modelPhoto: photo });

  async function runTo(ad, deps, go = true) {
    const done = ad.run(deps, { 1: true, 2: true });
    while (ad.phase !== "confirm" && !ad.finished) await new Promise((r) => setTimeout(r, 5));
    if (ad.phase === "confirm") ad.confirm(go);
    await done;
  }

  test("32 s generates on accounts 1,1,2,2 in order, joins and opens the video", async () => {
    const { calls, deps, opened } = fakes();
    const ad = new Ad(request(32), "test-32");
    await runTo(ad, deps);
    assert.equal(ad.phase, "done", JSON.stringify(ad.error));
    const gens = calls.filter((c) => c[1] === "flow_generate");
    assert.deepEqual(gens.map((c) => c[0]), [1, 1, 2, 2]);
    assert.deepEqual(gens.map((c) => c[2].scenes[0].duration), [10, 6, 10, 6]);
    assert.deepEqual(gens.map((c) => c[2].scenes[0].max_credits), [30, 18, 30, 18]);
    assert.ok(gens.every((c) => c[2].scenes[0].retries === 0 && c[2].scenes[0].model === "Omni 1.2 Flash"));
    const assembleCall = calls.find((c) => c[1] === "flow_assemble");
    assert.equal(assembleCall[0], 1);
    assert.deepEqual(assembleCall[2].trims, [
      { from: 0.42, to: 8.75, fade_in: 0.03, fade_out: 0.06 },
      { from: 0.33, to: 5.25, fade_in: 0.03, fade_out: 0.06, crop: { w: 0.9 } },
      { from: 0.38, to: 8.75, fade_in: 0.03, fade_out: 0.06 },
      { from: 0.33, to: 5.6, fade_in: 0.03, fade_out: 0.06, crop: { w: 0.9 } },
    ]);
    assert.deepEqual(assembleCall[2].transition, { type: "dissolve", seconds: 0.2 });
    const v = ad.view("t");
    assert.equal(v.quote.total, 96);
    assert.deepEqual(v.clips.map((c) => c.status), ["done", "done", "done", "done"]);
    assert.equal(v.script.lines.length, 4);
    assert.match(v.final.url, /^\/media\?path=.*final\.mp4&token=t$/);
    assert.equal(v.final.seconds, 26.3);
    assert.match(ad.step, /Your 26\.3-second ad is ready/);
    assert.equal(opened.length, 1);
  });

  test("stops at the first failed clip without any further call", async () => {
    const { calls, deps } = fakes({ failAt: 2 });
    const ad = new Ad(request(32), "test-fail");
    await runTo(ad, deps);
    assert.equal(ad.phase, "stopped");
    assert.equal(ad.error.account, 1);
    assert.equal(ad.error.clip, 2);
    assert.match(ad.error.message, /unusual activity/);
    assert.equal(calls.filter((c) => c[1] === "flow_generate").length, 2);
    assert.equal(calls.at(-1)[1], "flow_wait");
    assert.deepEqual(ad.view().clips.map((c) => c.status), ["done", "failed", "waiting", "waiting"]);
  });

  test("not enough credits stops before writing or spending", async () => {
    const { calls, deps } = fakes({ credits: { 1: 500, 2: 10 } });
    const ad = new Ad(request(32), "test-short");
    await runTo(ad, deps);
    assert.equal(ad.phase, "stopped");
    assert.match(ad.error.message, /Account 2 has 10 credits/);
    assert.equal(calls.filter((c) => c[1] === "flow_generate").length, 0);
  });

  test("16 s checks only account 1 and a No cancels without spending", async () => {
    const { calls, deps } = fakes({ length: 16 });
    const ad = new Ad(request(16), "test-16");
    await runTo(ad, deps, false);
    assert.equal(ad.phase, "cancelled");
    assert.ok(calls.every((c) => c[0] === 1));
    assert.equal(calls.filter((c) => c[1] === "flow_generate").length, 0);
  });

  test("a charge different from the plan stops the ad", async () => {
    const { deps } = fakes({ length: 16 });
    const real = deps.worker;
    deps.worker = (n) => ({
      call: async (tool, args) => {
        const r = await real(n).call(tool, args);
        if (tool === "flow_wait" && r.jobs) r.jobs[0].credits = 99;
        return r;
      },
    });
    const ad = new Ad(request(16), "test-charge");
    await runTo(ad, deps);
    assert.equal(ad.phase, "stopped");
    assert.match(ad.error.message, /charged 99 credits for this clip instead of the planned 30/);
    assert.equal(ad.error.clip, 1);
  });

  test("the finished length is checked against the kept seconds minus the dissolves, within half a second", async () => {
    for (const [finalSeconds, phase] of [[13.4, "done"], [13.85, "done"], [12.9, "done"], [14.0, "stopped"], [12.8, "stopped"], [16, "stopped"]]) {
      const { deps } = fakes({ length: 16, finalSeconds });
      const ad = new Ad(request(16), `test-len-${finalSeconds}`);
      await runTo(ad, deps);
      assert.equal(ad.phase, phase, `${finalSeconds} s`);
      if (phase === "stopped") assert.match(ad.error.message, /seconds long instead of about 13\.4/);
    }
  });
});

describe("one-click update", () => {
  const FORK_URL = "https://github.com/prateek-codes-solutions/flow-mcp.git";
  // A fake git/npm: answers by the command line, records every call. Unknown commands succeed with no output.
  function fakeRun(answers = {}) {
    const calls = [];
    const run = async (cmd, args) => {
      const line = `${cmd} ${args.join(" ")}`;
      calls.push(line);
      const a = answers[line];
      return typeof a === "function" ? a() : (a ?? { code: 0, out: "" });
    };
    return { run, calls };
  }
  const ok = (out) => ({ code: 0, out });
  const friend = (extra = {}) => ({
    "git log -1 --format=%h %cs": ok("abc1234 2026-12-20\n"),
    "git rev-parse --abbrev-ref HEAD": ok("main\n"),
    "git remote get-url origin": ok(FORK_URL + "\n"),
    "git rev-list --count abc1234..origin/main": ok("2\n"),
    "git rev-parse --short origin/main": ok("def5678\n"),
    "git log --format=%s abc1234..origin/main -5": ok("Catchier scripts\nSofter joins\n"),
    ...extra,
  });
  async function updater(answers) {
    const { run, calls } = fakeRun(answers);
    const exits = [];
    const u = new Updater(run, (code) => exits.push(code), join(scratch, "update.log"));
    u.delayMs = 0;
    await u.load();
    return { u, calls, exits };
  }

  test("the restart exit code the launcher loops on is 75", () => {
    assert.equal(RESTART_CODE, 75);
  });

  test("only a clone of the fork on main may update itself", () => {
    assert.equal(updateGuard("main", FORK_URL), null);
    assert.equal(updateGuard("main\n", "https://github.com/Prateek-Codes-Solutions/flow-mcp"), null);
    assert.equal(updateGuard("main", "D:\\wt\\ugc-scratch\\prateek-codes-solutions\\flow-mcp.git"), null);
    for (const [branch, remote] of [["feat/ugc-update-button", FORK_URL], ["HEAD", FORK_URL], ["main", "https://github.com/GTAI-1/flow-mcp"], ["main", ""], ["", FORK_URL]])
      assert.equal(updateGuard(branch, remote), "Updates are managed by hand in this copy.", `${branch} ${remote}`);
  });

  test("a friend install that is behind sees the changes; checks are cached for 10 minutes unless forced", async () => {
    const { u, calls } = await updater(friend());
    assert.deepEqual(u.running, { sha: "abc1234", date: "2026-12-20" });
    assert.deepEqual(await u.check(), { state: "available", current: "abc1234", latest: "def5678", changes: ["Catchier scripts", "Softer joins"], message: null });
    await u.check();
    assert.equal(calls.filter((c) => c === "git fetch --quiet origin main").length, 1);
    await u.check(true);
    assert.equal(calls.filter((c) => c === "git fetch --quiet origin main").length, 2);
  });

  test("up to date, dev copy, no git, not a repo, offline", async () => {
    assert.equal((await (await updater(friend({ "git rev-list --count abc1234..origin/main": ok("0\n") }))).u.check()).state, "up-to-date");
    const dev = await updater(friend({ "git rev-parse --abbrev-ref HEAD": ok("feat/ugc-update-button\n") }));
    assert.deepEqual(await dev.u.check(), { state: "unavailable", current: "abc1234", latest: null, changes: [], message: "Updates are managed by hand in this copy." });
    assert.ok(!dev.calls.some((c) => c.includes("fetch")), "never fetches in a dev copy");
    assert.match((await (await updater({ "git log -1 --format=%h %cs": { code: null, out: "spawn git ENOENT" } })).u.check()).message, /Git is not installed/);
    assert.match((await (await updater({ "git log -1 --format=%h %cs": { code: 128, out: "fatal: not a git repository" } })).u.check()).message, /not a git copy/);
    const off = await (await updater(friend({ "git fetch --quiet origin main": { code: 128, out: "Could not resolve host" } }))).u.check();
    assert.equal(off.state, "unavailable");
    assert.match(off.message, /internet/);
  });

  test("update: fetch, reset, install, build, then exit 75", async () => {
    const { u, calls, exits } = await updater(friend());
    await u.start(null);
    assert.equal(u.busy, true);
    assert.equal((await u.check(true)).state, "updating", "a check during an update does not touch git");
    await u.job;
    const from = calls.indexOf("git fetch origin main");
    assert.deepEqual(calls.slice(from), ["git fetch origin main", "git reset --hard origin/main", "npm install --no-audit --no-fund", "npm run build"]);
    assert.deepEqual(exits, [75]);
    assert.equal((await u.check()).state, "restarting");
    assert.match(readFileSync(join(scratch, "update.log"), "utf8"), /\$ npm run build/);
  });

  test("a failed step keeps the old app running and says why", async () => {
    const { u, calls, exits } = await updater(friend({ "npm install --no-audit --no-fund": { code: 1, out: "npm ERR! network\nnpm ERR! ETIMEDOUT" } }));
    await u.start(null);
    await u.job;
    assert.deepEqual(exits, []);
    assert.ok(!calls.includes("npm run build"));
    const v = await u.check();
    assert.equal(v.state, "failed");
    assert.match(v.message, /^The update could not install what the app needs\.\n.*ETIMEDOUT/s);
    assert.equal(u.busy, false);
    assert.equal((await u.check(true)).state, "available", "after a failed update the running version is still behind, so it can be tried again");
  });

  test("refused with 409 while an ad is made, in a dev copy, or when already updating", async () => {
    const { u, calls } = await updater(friend());
    await assert.rejects(u.start("An ad is being made. Update when it is finished."), (e) => e.code === 409 && /ad is being made/.test(e.message));
    assert.equal(u.busy, false);
    const dev = await updater(friend({ "git remote get-url origin": ok("https://github.com/GTAI-1/flow-mcp\n") }));
    await assert.rejects(dev.u.start(null), (e) => e.code === 409 && /managed by hand/.test(e.message));
    assert.ok(!dev.calls.some((c) => c.includes("reset")), "never resets a copy that is not a friend install");
    await u.start(null);
    await assert.rejects(u.start(null), (e) => e.code === 409);
    await u.job;
    assert.equal(calls.filter((c) => c.includes("reset")).length, 1);
  });
});
