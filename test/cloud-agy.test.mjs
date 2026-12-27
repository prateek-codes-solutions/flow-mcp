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
