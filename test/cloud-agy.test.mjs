import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const agy = await import("../dist/cloud/agy.js");

test("a code copied from the address bar is decoded, a full link is kept", () => {
  assert.equal(agy.cleanCode(" 4%2F0AbC-d\n"), "4/0AbC-d");
  assert.equal(agy.cleanCode("4/0AbC"), "4/0AbC");
  assert.equal(agy.cleanCode("https://antigravity.google/oauth-callback?code=4%2F0A"), "https://antigravity.google/oauth-callback?code=4%2F0A");
  assert.equal(agy.cleanCode("%2F%zz"), "%2F%zz");
});

test("no sign-in waiting: says the link expired instead of failing", async () => {
  assert.deepEqual(await agy.submitCode(mkdtempSync(join(tmpdir(), "agy-")), 1, "4/0x"), { signedIn: false, email: null, reason: "expired" });
});

const installed = spawnSync(process.platform === "win32" ? "where" : "which", ["agy"]).status === 0;
test("tapping Submit twice gives one answer and never crashes the server", { skip: !installed && "agy is not installed", timeout: 40_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-"));
  const errors = [];
  const on = (e) => errors.push(e);
  process.on("uncaughtException", on);
  await Promise.all([0, 150, 400, 550].map(async (ms, i) => {
    await agy.startLogin(home, 50 + i);
    const first = agy.submitCode(home, 50 + i, "4/0fake");
    await new Promise((r) => setTimeout(r, ms));
    const second = await agy.submitCode(home, 50 + i, "4/0fake");
    assert.equal((await first).signedIn, false);
    assert.equal(second.signedIn, false);
  }));
  process.off("uncaughtException", on);
  assert.deepEqual(errors, []);
});

test("with the owner's shared Antigravity, friends get no sign-in of their own", async () => {
  const { ext } = await import("../dist/cloud/routes-ext.js");
  process.env.UGC_CLOUD_SHARED_AGY = "1";
  try {
    assert.deepEqual(agy.agyEnv("home", 1), {});
    const posts = [];
    ext.registerRoutes({ get() {}, post: (path, h) => posts.push([path, h]) }, { config: { home: "." }, accounts: {} });
    for (const url of ["/api/agy/start", "/api/agy/code"]) {
      let got;
      const h = posts.find(([p]) => p.test(url))[1];
      await h({ res: {}, user: { id: 1 }, body: async () => ({ code: "4/0x" }), json: (status) => (got = status) });
      assert.equal(got, 403, url);
    }
  } finally {
    delete process.env.UGC_CLOUD_SHARED_AGY;
  }
  assert.ok(agy.agyEnv("home", 1).HOME.includes("agy"));
});
