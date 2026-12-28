// Docker check for remote sign-in, using the built modules in /app/dist. No Google traffic: the screencast shows
// example.com and a local test page. agy: only --status and printing the --no-browser link (killed, never completed).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const { ext } = await import("/app/dist/cloud/routes-ext.js");
const { startSession } = await import("/app/dist/cloud/screencast.js");
const { cdpUp } = await import("/app/dist/cloud/chrome.js");
const agy = await import("/app/dist/cloud/agy.js");

const OUT = "/out";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log("[harness]", ...a);

// --- a local test page: an input at a known place, a form that shows what was typed, a link for Back, a tall body.
const PAGE = `<!doctype html><meta name=viewport content="width=device-width">
<body style="margin:0;font:20px sans-serif;height:3000px">
<form id=f style="position:absolute;top:100px;left:20px" onsubmit="event.preventDefault();out.textContent=q.value">
<input id=q style="width:300px;height:40px;font-size:20px;box-sizing:border-box"></form>
<div id=out style="position:absolute;top:180px;left:20px;color:green"></div>
<a href="/page2" style="position:absolute;top:240px;left:20px;font-size:28px">next page</a></body>`;
const site = createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html" });
  res.end(req.url === "/page2" ? "<h1>page 2</h1>" : PAGE);
}).listen(8123, "127.0.0.1");

// --- a tiny stand-in for A's router, so the real /api/signin routes are exercised over HTTP.
const routes = [];
const deps = {
  db: null,
  config: { home: mkdtempSync("/tmp/ugc-"), cdpBase: 9400, display: ":99" },
  accounts: { brandOf: () => 1, userCanUseBrand: (u) => u === 1, check: async (id) => ({ id, checked: true }) },
};
ext.registerRoutes({ get: (re, h) => routes.push(["GET", re, h]), post: (re, h) => routes.push(["POST", re, h]) }, deps);
const api = createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  const r = routes.find(([m, re]) => m === req.method && re.test(path));
  if (!r) return res.writeHead(404).end();
  const json = (status, obj) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(obj));
  const body = async () => {
    let s = "";
    for await (const c of req) s += c;
    return s ? JSON.parse(s) : {};
  };
  await r[2]({ req, res, user: { id: 1, name: "test" }, params: r[1].exec(path).slice(1), body, json, db: null });
}).listen(8124, "127.0.0.1");
const BASE = "http://127.0.0.1:8124";
const post = (p, body) => fetch(BASE + p, { method: "POST", headers: { "x-ugc": "1", "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));

// Reads SSE events from /frames; calls onEvent(event, data) until it returns true.
async function sse(onEvent) {
  const ac = new AbortController();
  const r = await fetch(`${BASE}/api/signin/1/frames`, { signal: ac.signal });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /^text\/event-stream/);
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (ev && (await onEvent(ev, JSON.parse(data)))) return ac.abort();
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") throw e;
  }
}

// Runtime.evaluate on the page whose address contains `part`, over Chrome's own DevTools socket.
async function evaluate(port, part, expression) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const t = list.find((p) => p.type === "page" && p.url.includes(part));
  assert.ok(t, `a tab on ${part}`);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const reply = new Promise((r) => (ws.onmessage = (m) => r(JSON.parse(m.data))));
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
  const res = await reply;
  ws.close();
  return res.result.result.value;
}
const tabs = async (port) => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === "page").map((t) => t.url);
const chromePids = () => spawnSync("pgrep", ["-f", "chrome-profile"], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;

// ---------------------------------------------------------------- Chrome + screencast of example.com
const { cdpPort } = await ext.ensureChrome(1);
log("chrome up on", cdpPort, "procs", chromePids());
assert.equal(cdpPort, 9401);
await startSession(1, 1, cdpPort, "https://example.com/");
let n = 0;
let state;
const t0 = Date.now();
await sse((ev, d) => {
  if (ev === "state") state = d;
  if (ev !== "frame") return false;
  writeFileSync(`${OUT}/frame-${++n}.jpg`, Buffer.from(d.jpeg, "base64"));
  log(`frame ${n}: ${d.w}x${d.h}, ${Math.round(d.jpeg.length * 0.75 / 1024)} KB, t=${Date.now() - t0} ms`);
  return n >= 3;
});
log("state", state);
assert.match(state.url, /example\.com/);
assert.equal(state.signedIn, false);
const done1 = await post("/api/signin/1/done");
assert.deepEqual(done1, { status: 200, body: { account: { id: 1, checked: true } } });
assert.ok(!(await tabs(cdpPort)).some((u) => u.includes("example.com")), "sign-in tab closed");
assert.ok(await cdpUp(cdpPort), "Chrome still running after done");

// ---------------------------------------------------------------- input on the local test page
await startSession(1, 1, cdpPort, "http://127.0.0.1:8123/form");
let frame;
let step = 0;
await sse(async (ev, d) => {
  if (ev !== "frame") return false;
  frame = d;
  if (step++ === 0) {
    const s = d.w / 430; // test page CSS px -> frame px
    // Tap the middle of the input (CSS 170,120), type, Enter.
    assert.equal((await post("/api/signin/1/input", { type: "tap", x: 170 * s, y: 120 * s, w: d.w, h: d.h })).status, 200);
    assert.equal((await post("/api/signin/1/input", { type: "text", text: "hello from phone" })).status, 200);
    assert.equal((await post("/api/signin/1/input", { type: "key", key: "Enter" })).status, 200);
    assert.equal((await post("/api/signin/1/input", { type: "key", key: "Escape" })).status, 400);
    await sleep(800);
    return false;
  }
  return step > 3; // a few more frames so the typed text is painted
});
writeFileSync(`${OUT}/frame-typed.jpg`, Buffer.from(frame.jpeg, "base64"));
assert.equal(await evaluate(cdpPort, "8123/form", "q.value"), "hello from phone");
assert.equal(await evaluate(cdpPort, "8123/form", "out.textContent"), "hello from phone");
log("typed text arrived (Runtime.evaluate)");
assert.equal(await evaluate(cdpPort, "8123/form", "innerWidth"), 430);

assert.equal((await post("/api/signin/1/input", { type: "scroll", dy: 600 })).status, 200);
await sleep(500);
const y = await evaluate(cdpPort, "8123/form", "scrollY");
log("scrollY after scroll", y);
assert.ok(y > 0);
assert.equal((await post("/api/signin/1/input", { type: "scroll", dy: -3000 })).status, 200);
await sleep(500);
const s = frame.w / 430;
assert.equal((await post("/api/signin/1/input", { type: "tap", x: 60 * s, y: 255 * s, w: frame.w, h: frame.h })).status, 200);
await sleep(1000);
assert.ok((await tabs(cdpPort)).some((u) => u.endsWith("/page2")), "link tap navigated");
assert.equal((await post("/api/signin/1/input", { type: "back" })).status, 200);
await sleep(800);
assert.ok((await tabs(cdpPort)).some((u) => u.endsWith("/form")), "back went back");
log("scroll, link tap and back work");
await post("/api/signin/1/done");
assert.ok(!(await tabs(cdpPort)).some((u) => u.includes("8123")), "test tab closed");

const procs = chromePids();
assert.equal((await ext.ensureChrome(1)).cdpPort, 9401);
assert.equal(chromePids(), procs, "ensureChrome reused the running Chrome");
log("ensureChrome reuses Chrome; profile", execFileSync("ls", [`${deps.config.home}/accounts/1`]).toString().trim());

// ---------------------------------------------------------------- agy
const exe = agy.findAgy();
if (!exe) log("agy: not installed");
else {
  log("agy:", exe, execFileSync(exe, ["--version"], { env: { ...process.env, ...ext.agyEnv(9) } }).toString().trim());
  const fresh = spawnSync(exe, ["login", "--status"], { env: { ...process.env, ...ext.agyEnv(1) }, encoding: "utf8" });
  log("agy login --status with a fresh HOME: exit", fresh.status, JSON.stringify((fresh.stdout + fresh.stderr).trim()));
  assert.equal(fresh.status, 1);
  assert.deepEqual(await ext.agyStatus(1), { signedIn: false, email: null });
  const { url } = await agy.startLogin(deps.config.home, 2);
  const u = new URL(url);
  log("agy --no-browser link:", u.origin + u.pathname, "params:", [...u.searchParams.keys()].join(","));
  assert.ok(agy.loginPending(2));
  assert.deepEqual(await agy.startLogin(deps.config.home, 2), { url }, "same link while waiting");
  spawnSync("pkill", ["-f", "agy login"]); // never complete a sign-in from a container
  await sleep(500);
  assert.equal(agy.loginPending(2), false);
  log("agy home after:", execFileSync("find", [`${deps.config.home}/agy`, "-maxdepth", "3"]).toString().trim().split("\n").length, "entries");
}

log("ALL OK");
site.close();
api.close();
process.exit(0);
