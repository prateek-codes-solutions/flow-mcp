import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.UGC_CLOUD_SCRIPTS = "gemini";
process.env.GEMINI_API_KEY = "AQ.test-0123456789abcdefghij";
const { geminiWrite, plainWriter } = await import("../dist/cloud/gemini-script.js");
const { writeScript } = await import("../dist/ugc-pipeline.js");
const { agyStatus } = await import("../dist/cloud/agy.js");

const real = globalThis.fetch;
const src = mkdtempSync(join(tmpdir(), "gem-"));
let sent, answers;
before(() => {
  writeFileSync(join(src, "p.png"), "PRODUCT");
  writeFileSync(join(src, "m.jpg"), "MODEL");
  globalThis.fetch = async (url, o) => {
    sent.push({ url, headers: o.headers, body: JSON.parse(o.body) });
    const [status, body] = answers.shift();
    return new Response(JSON.stringify(body), { status });
  };
});
after(() => (globalThis.fetch = real));

const script = (line = "Main roz thak jaati thi. Ab nahi.") => ({
  model_description: "A woman.", outfit: "She wears blue.", product_look: "white jar", label_text: "ASHWA", location: "A kitchen.", lighting: "Soft.", voice: "Warm.", pronoun: "she",
  clips: [{ line, camera: "a phone propped on a stand" }, { line: "Ek baar try karke dekho.", camera: "a phone propped on a stand" }],
});
const ok = (s) => [200, { status: "completed", steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text: JSON.stringify(s) }] }] }];
const waits = [];
const write = (list) => {
  sent = [];
  answers = list;
  waits.length = 0;
  return writeScript({
    agy: (a, d) => geminiWrite(a, d, () => {}, async (ms) => void waits.push(ms)),
    dir: mkdtempSync(join(tmpdir(), "gem-job-")), length: 16, clipCount: 2, log: () => {}, step: () => {}, signInHint: "",
    input: { productPhoto: join(src, "p.png"), modelPhoto: join(src, "m.jpg"), productName: "Ashwa", productDescription: "Helps sleep", speech: "short", language: "Hinglish", length: 16, resolution: "360p" },
  });
};

test("both photos travel in order, nothing is stored, and no path or key of this machine is in the request", async () => {
  const r = await write([ok(script())]);
  assert.equal(r.script.label_text, "ASHWA");
  const { body, headers, url } = sent[0];
  assert.equal(body.store, false);
  assert.deepEqual(body.input.slice(1).map((i) => [i.mime_type, Buffer.from(i.data, "base64").toString()]), [["image/png", "PRODUCT"], ["image/jpeg", "MODEL"]]);
  assert.ok(headers["x-goog-api-key"] && !url.includes("key"));
  assert.ok(!body.input[0].text.includes(tmpdir()) && !/shell commands|file viewing tool/.test(body.input[0].text));
  assert.match(body.input[0].text, /^Two images are attached\.\nThe first image is the product/);
  assert.equal(body.response_format.schema.properties.clips.minItems, 2);
});

test("a line too long to say is asked for again, shorter", async () => {
  await write([ok(script("bahut ".repeat(60))), ok(script())]);
  assert.match(sent[1].body.input[0].text, /too long to say/);
});

test("a short limit or a hiccup is tried once more; the daily limit and a bad key stop at once, in plain words", async () => {
  await write([[429, { error: { message: "PerMinute limit, retry in 7s" } }], ok(script())]);
  assert.deepEqual(waits, [8000]);
  await assert.rejects(write([[503, {}], [503, {}]]), /busy right now/);
  await assert.rejects(write([[429, { error: { message: "PerDay limit" } }]]), /used up/);
  await assert.rejects(write([[403, { error: { message: "API key AQ.x invalid" } }]]), (e) => /didn't accept/.test(e.message) && !/AQ/.test(e.message));
});

test("nobody needs a sign-in, and Antigravity is never named", async () => {
  assert.deepEqual(await agyStatus("x", 1), { signedIn: true, email: null, shared: true });
  assert.equal(plainWriter("Antigravity's answer was bad. Antigravity failed, asking Antigravity"), "The script writer's answer was bad. The script writer failed, asking the script writer");
  assert.ok(readFileSync(new URL("../Save Gemini Key.cmd", import.meta.url), "utf8").includes("gemini-script.js"));
});

test("the app listens on this machine only unless the setup says otherwise", async () => {
  const { loadConfig } = await import("../dist/cloud/config.js");
  assert.equal(loadConfig({}).host, "127.0.0.1");
  assert.equal(loadConfig({ UGC_CLOUD_HOST: "0.0.0.0" }).host, "0.0.0.0");
});
