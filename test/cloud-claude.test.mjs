import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const home = mkdtempSync(join(tmpdir(), "cl-home-"));
mkdirSync(home, { recursive: true });
process.env.FLOW_MCP_HOME = home;
process.env.UGC_CLOUD_SCRIPTS = "gemini";
process.env.UGC_CLOUD_GEMINI_WAIT_MS = "40";
process.env.GEMINI_API_KEY = "AQ.test-0123456789abcdefghij";
const TOKEN = "sk-ant-oat01-" + "x".repeat(40);
const fake = join(home, "fake-claude.mjs");
writeFileSync(fake, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(home, "seen.json"))}, JSON.stringify({ args: process.argv.slice(2), token: process.env.CLAUDE_CODE_OAUTH_TOKEN, apiKey: process.env.ANTHROPIC_API_KEY ?? null }));
const s = { model_description: "A woman.", outfit: "She wears blue.", product_look: "white jar", label_text: "ASHWA", location: "A kitchen.", lighting: "Soft.", voice: "Warm.", pronoun: "she",
  clips: [{ line: "Main roz thak jaati thi. Ab nahi.", camera: "a phone propped on a stand" }, { line: "Ek baar try karke dekho.", camera: "a phone propped on a stand" }] };
console.log(JSON.stringify({ type: "result", is_error: false, structured_output: s }));
`);
process.env.UGC_CLOUD_CLAUDE_BIN = fake;
process.env.ANTHROPIC_API_KEY = "must-not-travel";
const { geminiWrite } = await import("../dist/cloud/gemini-script.js");
const { withClaudeBackup } = await import("../dist/cloud/claude-script.js");
const { writeScript } = await import("../dist/ugc-pipeline.js");

const real = globalThis.fetch;
const src = mkdtempSync(join(tmpdir(), "cl-src-"));
let sent;
before(() => {
  writeFileSync(join(src, "p.png"), "PRODUCT");
  writeFileSync(join(src, "m.jpg"), "MODEL");
  globalThis.fetch = async () => { sent++; return new Response("{}", { status: 503 }); };
});
after(() => (globalThis.fetch = real));
const logs = [];
const write = () => {
  sent = 0;
  return writeScript({
    agy: withClaudeBackup((a, d) => geminiWrite(a, d, () => {}), (m) => logs.push(m)),
    dir: mkdtempSync(join(tmpdir(), "cl-job-")), length: 16, clipCount: 2, log: () => {}, step: () => {}, signInHint: "",
    input: { productPhoto: join(src, "p.png"), modelPhoto: join(src, "m.jpg"), productName: "Ashwa", productDescription: "Helps sleep", speech: "short", language: "Hinglish", length: 16, resolution: "360p" },
  });
};

test("without a token file a busy Gemini is a plain failure and Claude is never started", async () => {
  await assert.rejects(write(), /busy right now/);
  assert.throws(() => readFileSync(join(home, "seen.json")));
});

test("with the owner's token file Claude writes the script, the token only in its environment and no API key", async () => {
  writeFileSync(join(home, "claude-token"), TOKEN + "\n");
  const r = await write();
  assert.equal(r.script.label_text, "ASHWA");
  const seen = JSON.parse(readFileSync(join(home, "seen.json"), "utf8"));
  assert.equal(seen.token, TOKEN);
  assert.equal(seen.apiKey, null);
  assert.ok(!seen.args.join(" ").includes(TOKEN) && !logs.join(" ").includes(TOKEN));
  assert.ok(seen.args.includes("Read") && seen.args.includes("--json-schema"));
  assert.ok(logs.some((l) => /asking Claude/.test(l)));
});

test("a friend's container is never given the token", () => {
  for (const f of ["../src/cloud/friends.ts", "../deploy/cloud/friend.sh", "../deploy/cloud/setup-ubuntu.sh"]) assert.ok(!/claude-token/.test(readFileSync(new URL(f, import.meta.url), "utf8")), f);
});
