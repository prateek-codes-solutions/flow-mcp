// UGC Ad Maker Cloud: account choice, jobs end to end with fake Flow workers and real ffmpeg joins, charging and
// refunds, the STOP RULE, cancel, and restart recovery.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PNG, account, brandFor, fakeExt, giveAds, realClips, scratch, signIn, startApp, waitFor } from "./cloud-fixtures.mjs";

const { createApp } = await import("../dist/cloud/server.js");
const { loadConfig } = await import("../dist/cloud/config.js");

const apps = [];
after(() => {
  for (const t of apps) {
    try {
      t.app.close();
    } catch {
      // already closed
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});
const start = async (o) => {
  const t = await startApp(o);
  apps.push(t);
  return t;
};

async function photos(me) {
  const p = (await me.call("POST", "/api/upload?kind=product", PNG)).body.path;
  const m = (await me.call("POST", "/api/upload?kind=model", PNG)).body.path;
  return { productPhoto: p, modelPhoto: m };
}

const form = (brandId, ph, over = {}) => ({
  brandId,
  length: 16,
  resolution: "360p",
  language: "Hinglish",
  productName: "GlowFix",
  productDescription: "Night cream",
  speech: "Happy",
  ...ph,
  ...over,
});

const job = async (me, id) => (await me.call("GET", `/api/jobs/${id}`)).body.job;
const until = (me, id, pred, what) => waitFor(async () => {
  const j = await job(me, id);
  return pred(j) ? j : null;
}, what);
const ads = (t, userId) => t.app.db.prepare("SELECT ads_left, until FROM entitlements WHERE user_id = ?").get(userId);

// A user with a brand, signed-in accounts, photos and ads, ready to make an ad.
async function ready(t, { accounts = ["one@gmail.com"], adsLeft = 1, until: u = 0 } = {}) {
  const me = await signIn(t);
  const brand = brandFor(t, me.id);
  const ids = accounts.map((l) => account(t, brand, l));
  giveAds(t, me.id, adsLeft, u);
  return { me, brand, ids, ph: await photos(me) };
}

describe("account choice (brand-scoped)", () => {
  test("16 s on one account, 32 s on two different ones, least recently used first", async () => {
    const t = await start();
    const me = await signIn(t);
    const brand = brandFor(t, me.id);
    const a = account(t, brand, "a");
    const b = account(t, brand, "b");
    const c16 = t.app.accounts.choose(brand, 16, "720p");
    assert.equal(c16.ok, true);
    assert.deepEqual(c16.plan, [
      { clip: 1, seconds: 10, accountId: a, accountLabel: "a", credits: 30 },
      { clip: 2, seconds: 6, accountId: a, accountLabel: "a", credits: 18 },
    ]);
    assert.equal(c16.total, 48);
    const c32 = t.app.accounts.choose(brand, 32, "360p");
    assert.deepEqual(c32.plan.map((p) => p.accountId), [a, a, b, b]);
    assert.deepEqual(c32.accounts, [a, b]);
    assert.equal(c32.total, 32);
    t.app.accounts.markUsed([a]);
    assert.deepEqual(t.app.accounts.choose(brand, 16, "360p").accounts, [b], "rotation: a was just used");
    t.app.accounts.markUsed([b]);
    assert.deepEqual(t.app.accounts.choose(brand, 32, "360p").accounts, [a, b]);
  });

  test("busy, signed-out and short accounts are skipped; not enough says exactly what is missing", async () => {
    const t = await start();
    const me = await signIn(t);
    const brand = brandFor(t, me.id);
    assert.match(t.app.accounts.choose(brand, 16, "360p").message, /no Google accounts yet/);
    const a = account(t, brand, "a@gmail.com");
    const b = account(t, brand, "b@gmail.com", { signedIn: false });
    const c = account(t, brand, "c@gmail.com", { credits: 20 });
    const one = t.app.accounts.choose(brand, 32, "720p");
    assert.equal(one.ok, false);
    assert.match(one.message, /needs 2 different Google accounts .* at least 48 credits each; this brand has 1 ready \(a@gmail\.com\)/);
    assert.match(one.message, /b@gmail\.com is not signed in/);
    assert.match(one.message, /c@gmail\.com has only 20 credits/);
    assert.match(one.message, /A 360p ad needs only 16 credits per account/);
    assert.match(one.message, /Nothing was spent/);
    assert.equal(t.app.accounts.choose(brand, 32, "360p").ok, true, "c's 20 credits cover a 360p half");
    t.app.accounts.busy.add(a);
    const busy = t.app.accounts.choose(brand, 16, "720p");
    assert.equal(busy.ok, false);
    assert.match(busy.message, /a@gmail\.com is busy with another ad/);
    t.app.accounts.busy.delete(a);
    t.app.accounts.update(c, { credits: null });
    t.app.accounts.markUsed([a]);
    assert.deepEqual(t.app.accounts.choose(brand, 16, "720p").accounts, [c], "unknown credits are allowed");
    void b;
  });
});

describe("jobs end to end (fake Flow, real trims and join)", () => {
  test("16 s: writing -> confirm -> charged -> clips -> joined; video served with Range", async () => {
    realClips();
    const t = await start();
    const { me, brand, ids, ph } = await ready(t);
    const created = await me.call("POST", "/api/jobs", form(brand, ph));
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.job.id;
    assert.match(id, /^[\w-]{16}$/);
    assert.equal(created.body.job.phase, "writing");
    const conf = await until(me, id, (j) => j.phase !== "writing", "confirm");
    assert.equal(conf.phase, "confirm", conf.error);
    assert.deepEqual(conf.script.clips.map((c) => Object.keys(c)), [["line"], ["line"]]);
    assert.deepEqual(conf.plan.map((p) => [p.clip, p.seconds, p.accountId, p.credits]), [[1, 10, ids[0], 10], [2, 6, ids[0], 6]]);
    assert.equal(conf.creditsTotal, 16);
    assert.match(conf.progress.message, /16 credits/);
    assert.equal(ads(t, me.id).ads_left, 1, "not charged before confirm");
    assert.equal(t.agy.calls[0].env.HOME, join(scratch, "agy", String(me.id)), "agy runs with the friend's own HOME");
    assert.ok(existsSync(join(t.home, "jobs", id, "product.png")));

    const ok = await me.call("POST", `/api/jobs/${id}/confirm`);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ads(t, me.id).ads_left, 0, "one ad charged on confirm");
    assert.equal((await me.call("POST", `/api/jobs/${id}/confirm`)).status, 409, "confirm only once");
    const done = await until(me, id, (j) => j.status !== "active", "done");
    assert.equal(done.status, "done", done.error);
    assert.equal(done.phase, "done");
    assert.equal(done.creditsUsed, 16);
    assert.ok(Math.abs(done.result.seconds - 3.8) <= 0.5, `${done.result.seconds}`);
    assert.equal(done.result.url, `/media/jobs/${id}/final.mp4`);
    const gens = t.flow.calls.filter((c) => c[1] === "flow_generate");
    assert.deepEqual(gens.map((c) => c[0]), [ids[0], ids[0]]);
    assert.ok(gens.every((c) => c[2].scenes[0].retries === 0 && c[2].project === `${id}.flow`));
    assert.deepEqual(gens.map((c) => c[2].scenes[0].max_credits), [10, 6]);
    const asm = t.flow.calls.find((c) => c[1] === "flow_assemble");
    assert.deepEqual(asm[2].clips, [join(t.home, "jobs", id, "scene-01.mp4"), join(t.home, "jobs", id, "scene-02.mp4")]);
    assert.deepEqual(asm[2].transition, { type: "dissolve", seconds: 0.2 });
    assert.ok(t.app.accounts.get(ids[0]).checked && t.app.accounts.get(ids[0]).credits === 500, "credits read before generating");
    assert.ok(t.app.db.prepare("SELECT last_used FROM accounts WHERE id = ?").get(ids[0]).last_used > 0);
    assert.equal(t.app.accounts.isBusy(ids[0]), false);
    assert.match(readFileSync(join(t.home, "jobs", id, "log.txt"), "utf8"), /DONE/);

    const video = await me.call("GET", done.result.url, undefined, { range: "bytes=0-99" });
    assert.equal(video.status, 206);
    assert.equal(video.headers.get("content-type"), "video/mp4");
    assert.equal(video.body.length, 100);
    assert.equal((await me.call("GET", "/api/jobs")).body.jobs[0].id, id);
  });

  test("32 s switches to a different account for clips 3 and 4", async () => {
    const t = await start();
    const { me, brand, ids, ph } = await ready(t, { accounts: ["a", "b"] });
    const id = (await me.call("POST", "/api/jobs", form(brand, ph, { length: 32 }))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    await me.call("POST", `/api/jobs/${id}/confirm`);
    const done = await until(me, id, (j) => j.status !== "active", "done");
    assert.equal(done.status, "done", done.error);
    assert.deepEqual(t.flow.calls.filter((c) => c[1] === "flow_generate").map((c) => c[0]), [ids[0], ids[0], ids[1], ids[1]]);
    assert.deepEqual(t.flow.calls.filter((c) => c[1] === "flow_new_project").map((c) => c[0]), [ids[0], ids[1]]);
    assert.equal(done.creditsUsed, 32);
    assert.match(readFileSync(join(t.home, "jobs", id, "log.txt"), "utf8"), /switching clip 3: Switching to b for clips 3-4/);
    assert.equal(t.app.accounts.brandOf(ids[1]), brand);
    assert.equal(t.app.accounts.brandOf(99999), null);
    assert.equal(t.app.accounts.userCanUseBrand(me.id, brand), true);
    assert.equal(t.app.accounts.userCanUseBrand(me.id + 1, brand), false);
  });

  test("days pass: confirm charges nothing", async () => {
    const t = await start();
    const { me, brand, ph } = await ready(t, { adsLeft: 0, until: Date.now() + 86_400_000 });
    const id = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    await me.call("POST", `/api/jobs/${id}/confirm`);
    assert.equal(ads(t, me.id).ads_left, 0);
    assert.equal(t.app.db.prepare("SELECT charged FROM jobs WHERE id = ?").get(id).charged, 0);
    assert.equal((await until(me, id, (j) => j.status !== "active", "done")).status, "done");
  });
});

describe("refusals before anything starts", () => {
  test("no ads, agy signed out, not enough accounts", async () => {
    const t = await start({ ext: fakeExt({ agyStatus: async (uid) => ({ signedIn: uid !== 2, email: null }) }) });
    const { me, brand, ph } = await ready(t, { adsLeft: 0 });
    const none = await me.call("POST", "/api/jobs", form(brand, ph));
    assert.equal(none.status, 402);
    assert.match(none.body.error, /no ads left. Redeem a code/);
    giveAds(t, me.id, 1);
    const short = await me.call("POST", "/api/jobs", form(brand, ph, { length: 32 }));
    assert.equal(short.status, 400);
    assert.match(short.body.error, /needs 2 different Google accounts/);
    const two = await ready(t);
    assert.equal(two.me.id, 2);
    const agy = await two.me.call("POST", "/api/jobs", form(two.brand, two.ph));
    assert.equal(agy.status, 400);
    assert.match(agy.body.error, /Sign in to Antigravity first/);
    assert.equal(t.app.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
  });
});

describe("STOP RULE and refunds", () => {
  test("unusual activity on clip 2 stops at once: no retry, no other account, no refund (credits were spent)", async () => {
    const t = await start({ flow: { failAt: 2 } });
    const { me, brand, ids, ph } = await ready(t, { accounts: ["a", "b"] });
    const id = (await me.call("POST", "/api/jobs", form(brand, ph, { length: 32 }))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    await me.call("POST", `/api/jobs/${id}/confirm`);
    const end = await until(me, id, (j) => j.status !== "active", "failed");
    assert.equal(end.status, "failed");
    assert.equal(end.phase, "failed");
    assert.match(end.error, /^Clip 2 on a: Flow said: "We noticed some unusual activity" The ad was stopped here so no more credits are spent; nothing was retried. Google has paused this account/);
    const tools = t.flow.calls.map((c) => c[1]);
    assert.equal(tools.filter((x) => x === "flow_generate").length, 2);
    assert.ok(!tools.includes("flow_retry") && !tools.includes("flow_assemble"));
    assert.deepEqual(t.flow.calls.at(-1).slice(0, 2), [ids[0], "flow_wait"], "nothing was called after the failure");
    assert.equal(end.creditsUsed, 10);
    assert.equal(end.refunded, false);
    assert.equal(ads(t, me.id).ads_left, 0, "not given back: clip 1 spent credits");
    assert.match(t.app.accounts.get(ids[0]).message, /paused this account for unusual activity/);
    assert.equal(t.app.accounts.isBusy(ids[0]), false);
  });

  test("a failure before any credits are spent gives the ad back", async () => {
    const t = await start({ flow: { failAt: 1 } });
    const { me, brand, ph } = await ready(t);
    const id = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    await me.call("POST", `/api/jobs/${id}/confirm`);
    const end = await until(me, id, (j) => j.status !== "active", "failed");
    assert.equal(end.status, "failed");
    assert.match(end.error, /given back/);
    assert.equal(end.refunded, true);
    assert.equal(ads(t, me.id).ads_left, 1);
    assert.equal(t.app.db.prepare("SELECT charged FROM jobs WHERE id = ?").get(id).charged, 0);
  });

  test("a signed-out account found before generating stops with nothing spent, and is marked signed out", async () => {
    const t = await start();
    const { me, brand, ids, ph } = await ready(t);
    t.flow.calls.length = 0;
    const id = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    // The worker now reports the account signed out.
    const real = t.app.accounts.worker(ids[0]);
    const inner = real.call;
    real.call = async (tool, args) => (tool === "flow_status" ? { flow: { signedIn: false } } : inner(tool, args));
    await me.call("POST", `/api/jobs/${id}/confirm`);
    const end = await until(me, id, (j) => j.status !== "active", "failed");
    assert.match(end.error, /is signed out of Google Flow.*Nothing was spent/);
    assert.equal(t.app.accounts.get(ids[0]).signedIn, false);
    assert.equal(ads(t, me.id).ads_left, 1);
  });
});

describe("cancel", () => {
  test("before confirm: cancelled at once and nothing charged", async () => {
    const t = await start();
    const { me, brand, ph } = await ready(t);
    const id = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    const c = await me.call("POST", `/api/jobs/${id}/cancel`);
    assert.equal(c.body.job.status, "cancelled");
    assert.equal(ads(t, me.id).ads_left, 1);
    assert.equal((await me.call("POST", `/api/jobs/${id}/cancel`)).status, 409);
  });

  test("during a clip: takes effect before the next clip; credits were spent so no refund", async () => {
    let release;
    const held = new Promise((r) => (release = r));
    const t = await start({ flow: { gate: (k) => (k === 1 ? held : null) } });
    const { me, brand, ph } = await ready(t);
    const id = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, id, (j) => j.phase === "confirm", "confirm");
    await me.call("POST", `/api/jobs/${id}/confirm`);
    await until(me, id, (j) => j.phase === "clip", "clip 1");
    const c = await me.call("POST", `/api/jobs/${id}/cancel`);
    assert.equal(c.body.job.status, "active");
    assert.equal(c.body.job.cancelling, true);
    release();
    const end = await until(me, id, (j) => j.status !== "active", "cancelled");
    assert.equal(end.status, "cancelled");
    assert.equal(t.flow.calls.filter((x) => x[1] === "flow_generate").length, 1);
    assert.equal(end.creditsUsed, 10);
    assert.equal(ads(t, me.id).ads_left, 0);
  });
});

describe("queue", () => {
  test("one job per account: a second job on the same account waits until the first is done", async () => {
    let release;
    const held = new Promise((r) => (release = r));
    const t = await start({ flow: { gate: (k) => (k === 1 ? held : null) } });
    const { me, brand, ph } = await ready(t, { adsLeft: 2 });
    const first = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, first, (j) => j.phase === "confirm", "confirm 1");
    // The second job is planned before the first starts, so both plan the same (only) account.
    const second = (await me.call("POST", "/api/jobs", form(brand, ph))).body.job.id;
    await until(me, second, (j) => j.phase === "confirm", "confirm 2");
    await me.call("POST", `/api/jobs/${first}/confirm`);
    await until(me, first, (j) => j.phase === "clip", "first generating");
    await me.call("POST", `/api/jobs/${second}/confirm`);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await job(me, second)).phase, "queued");
    assert.equal(t.app.jobs.active, 1);
    release();
    assert.equal((await until(me, first, (j) => j.status !== "active", "first done")).status, "done");
    assert.equal((await until(me, second, (j) => j.status !== "active", "second done")).status, "done");
  });
});

describe("paused and resumed server", () => {
  test("a clock jump does not use up a wait's time limit; a failed flow_wait is asked again (pauseSafe only)", async () => {
    const { waitBudget, waitCall } = await import("../dist/ugc-pipeline.js");
    const real = Date.now;
    let now = real();
    Date.now = () => now;
    try {
      const safe = waitBudget(20 * 60_000, true);
      const plain = waitBudget(20 * 60_000);
      now += 60 * 60_000; // a one-hour pause
      assert.equal(safe.over(), false);
      assert.equal(plain.over(), true, "the desktop keeps plain wall-clock limits");
    } finally {
      Date.now = real;
    }
    let fails = 2;
    const w = { call: async () => (fails-- > 0 ? Promise.reject(new Error("The Flow helper did not answer flow_wait: Request timed out")) : { finished: true }) };
    assert.deepEqual(await waitCall(w, {}, true), { finished: true });
    fails = 1;
    await assert.rejects(waitCall(w, {}), /did not answer/);
    await assert.rejects(waitCall({ call: async () => Promise.reject(new Error("Flow said no")) }, {}, true), /Flow said no/);
  });
});

describe("restart", () => {
  test("active jobs are marked failed; given back only when no credits were spent", async () => {
    const t = await start();
    const me = await signIn(t);
    const brand = brandFor(t, me.id);
    giveAds(t, me.id, 0);
    const ins = t.app.db.prepare("INSERT INTO jobs(id, user_id, brand_id, status, phase, input, credits_used, charged, created, updated) VALUES (?, ?, ?, 'active', ?, '{}', ?, 1, ?, ?)");
    ins.run("RRRRRRRRRRRRRRR1", me.id, brand, "queued", 0, Date.now(), Date.now());
    ins.run("RRRRRRRRRRRRRRR2", me.id, brand, "clip", 30, Date.now(), Date.now());
    t.app.close();
    const config = loadConfig({ UGC_CLOUD_HOME: t.home, UGC_CLOUD_PORT: "0" });
    const again = await createApp({ config, ext: fakeExt() });
    apps.push({ app: again });
    const rows = again.db.prepare("SELECT id, status, phase, charged, error FROM jobs ORDER BY id").all();
    assert.deepEqual(rows.map((r) => [r.status, r.phase, r.charged]), [["failed", "failed", 0], ["failed", "failed", 1]]);
    assert.match(rows[0].error, /server restarted.*given back/);
    assert.doesNotMatch(rows[1].error, /given back/);
    assert.equal(again.db.prepare("SELECT ads_left FROM entitlements WHERE user_id = ?").get(me.id).ads_left, 1);
  });
});
