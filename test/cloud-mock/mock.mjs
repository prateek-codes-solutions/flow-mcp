// Dev mock of the UGC Ad Maker Cloud API (docs/cloud-plan.md), in memory, no deps.
// Serves studio/cloud/ at / and a fake signin.js. Run: node test/cloud-mock/mock.mjs  (PORT=8880, MOCK_SPEED=1)
// Extra mock-only route: GET /mock/set?ads=0&until=<ms>&agy=0|1&reset=1 to put the app in a state for screenshots.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const HERE = import.meta.dirname, ROOT = path.resolve(HERE, "../../studio/cloud");
const PORT = Number(process.env.PORT) || 8880, SPEED = Number(process.env.MOCK_SPEED) || 1;
const DL = "C:/Users/prate/Downloads/";

function testVideo() {
  for (const f of [process.env.MOCK_VIDEO, "C:/Users/prate/Videos/UGC Ads/20261223-182249/final-dissolve.mp4"]) if (f && fs.existsSync(f)) return f;
  const out = path.join(os.tmpdir(), "ugc-cloud-mock-test.mp4");
  if (!fs.existsSync(out)) spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc2=s=360x640:d=3", "-pix_fmt", "yuv420p", out], { stdio: "ignore" });
  return out;
}
const VIDEO = testVideo();
const photo = (f) => (fs.existsSync(DL + f) ? fs.readFileSync(DL + f) : Buffer.alloc(0));

const LINES16 = ["Raat 2 baje tak jaagti rehti thi. Stress jaata hi nahi tha...", "Phir maine Ancient Remedy ka Ashwagandha Powder try kiya - ab neend time pe aati hai."];
const LINES32 = [LINES16[0], "Office ka pressure, ghar ka kaam - mind kabhi rest hi nahi karta tha.",
  "Phir maine Ancient Remedy ka Ashwagandha Powder shuru kiya. Bas ek chammach doodh mein, raat ko.", "Ab main relaxed rehti hoon aur neend bhi poori hoti hai. Aap bhi try karo!"];

let S;
function reset() {
  const now = Date.now(), H = 3600e3;
  S = {
    user: { id: 1, name: "Priya" },
    brands: [{ id: 1, name: "Ancient Remedy" }, { id: 2, name: "Glow Naturals" }],
    ent: { adsLeft: 3, until: 0 },
    agy: { signedIn: false, email: null },
    nextAcct: 4,
    accounts: [
      { id: 1, brandId: 1, label: "Priya's Gmail", position: 1, signedIn: true, credits: 952, checked: now - 2 * H, message: null },
      { id: 2, brandId: 1, label: "Shop account", position: 2, signedIn: false, credits: null, checked: null, message: null },
      { id: 3, brandId: 2, label: "Glow main", position: 1, signedIn: true, credits: 600, checked: now - 26 * H, message: null },
    ],
    uploads: new Map([["u-product", { type: "image/jpeg", body: photo("ashwagandha-product.jpg") }], ["u-model", { type: "image/jpeg", body: photo("model-photo.jpg") }]]),
    jobs: [],
  };
  const input = (length) => ({ length, resolution: "720p", language: "Hinglish", productName: "Ashwagandha Powder", productDescription: "Pure ashwagandha root powder for stress and sleep.", speech: "Talk like a friend.", productPhoto: "u-product", modelPhoto: "u-model" });
  const done = mkJob(1, input(16), now - 30 * H); done.status = "done"; done.phase = "done"; done.result = { url: `/media/jobs/${done.id}/final.mp4`, seconds: 16 }; done.updated = done.created + 7 * 60e3 + 12e3; fill(done);
  const failed = mkJob(1, input(32), now - 50 * H); failed.status = "failed"; failed.phase = "failed"; failed.error = "Google Flow said there was unusual activity on Shop account, so we stopped. Nothing more was spent."; failed.refunded = true; fill(failed);
  const cancelled = mkJob(2, { ...input(16), productName: "Rose Face Serum" }, now - 75 * H); cancelled.status = "cancelled"; cancelled.phase = "cancelled"; fill(cancelled);
  S.jobs.push(done, failed, cancelled);
}

function mkJob(brandId, input, created = Date.now()) {
  return { id: crypto.randomBytes(5).toString("hex"), brandId, status: "active", phase: "writing", input, script: null, plan: null, creditsTotal: 0, progress: null, error: null, result: null, created, updated: created, timeline: null, refunded: false };
}

function fill(j, accts) {
  const n = j.input.length === 32 ? 4 : 2, per = j.input.resolution === "720p" ? 24 : 8;
  accts = accts || S.accounts.filter((a) => a.brandId === j.brandId).slice(0, 2);
  j.script = { clips: (n === 4 ? LINES32 : LINES16).map((line) => ({ line })) };
  j.plan = Array.from({ length: n }, (_, i) => { const a = accts[n === 4 && i >= 2 ? 1 : 0] || accts[0]; return { clip: i + 1, seconds: 8, accountId: a.id, accountLabel: a.label, credits: per }; });
  j.creditsTotal = n * per;
}

// Walks an active job through its phases on a timer.
function tick(j) {
  if (j.status !== "active") return j;
  const now = Date.now(), ms = (s) => (s * 1000) / SPEED;
  if (!j.timeline) {
    if (now - j.created > ms(4) && j.phase === "writing") { j.phase = "confirm"; j.updated = now; }
    return j;
  }
  let t = now - j.timeline.start;
  for (const st of j.timeline.steps) {
    if (t < ms(st.dur)) {
      if (j.phase !== st.phase || (j.progress && j.progress.clip) !== st.clip) j.updated = now;
      j.phase = st.phase;
      j.progress = st.clip ? { clip: st.clip, of: j.plan.length, message: st.message } : null;
      return j;
    }
    t -= ms(st.dur);
  }
  j.status = "done"; j.phase = "done"; j.progress = null; j.updated = now;
  j.result = { url: `/media/jobs/${j.id}/final.mp4`, seconds: j.input.length };
  for (const p of j.plan) { const a = S.accounts.find((x) => x.id === p.accountId); if (a && a.credits != null) a.credits -= p.credits; }
  return j;
}

function steps(j) {
  const out = [{ phase: "queued", dur: 2 }];
  j.plan.forEach((p, i) => {
    if (i > 0 && j.plan[i - 1].accountId !== p.accountId) out.push({ phase: "switching", clip: p.clip, dur: 3, message: "Switching to " + p.accountLabel });
    out.push({ phase: "clip", clip: p.clip, dur: 5, message: "Google Flow is making this clip" });
  });
  out.push({ phase: "joining", dur: 3 });
  return out;
}

const pub = (j) => { tick(j); const { timeline, ...rest } = j; return rest; };
const acctOut = (a) => ({ id: a.id, label: a.label, position: a.position, signedIn: a.signedIn, credits: a.credits, checked: a.checked, message: a.message, busy: S.jobs.some((j) => j.status === "active" && j.timeline && j.plan.some((p) => p.accountId === a.id)) });
const myBrand = (id) => S.brands.find((b) => b.id === Number(id));

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml" };

async function readBody(req) { const parts = []; for await (const c of req) parts.push(c); return Buffer.concat(parts); }
function send(res, status, data, headers = {}) { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }); res.end(JSON.stringify(data)); }
const fail = (res, status, error) => send(res, status, { error });

function sendFile(req, res, file, type) {
  const size = fs.statSync(file).size, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (range) {
    const start = range[1] ? Number(range[1]) : size - Number(range[2]), end = range[1] && range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, { "content-type": type, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${size}`, "content-length": end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size, "cache-control": "no-cache" });
  fs.createReadStream(file).pipe(res);
}

reset();
http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x"), p = url.pathname, m = req.method;
  const authed = /(^|;\s*)ugc_s=mock/.test(req.headers.cookie || "");
  try {
    if (p === "/mock/set") {
      if (url.searchParams.get("reset")) reset();
      if (url.searchParams.has("ads")) S.ent.adsLeft = Number(url.searchParams.get("ads"));
      if (url.searchParams.has("until")) S.ent.until = Number(url.searchParams.get("until"));
      if (url.searchParams.has("agy")) S.agy = url.searchParams.get("agy") === "1" ? { signedIn: true, email: "priya.sharma@gmail.com" } : { signedIn: false, email: null };
      return send(res, 200, { ok: true });
    }
    if (p.startsWith("/api/") || p.startsWith("/media/")) {
      if (m !== "GET" && req.headers["x-ugc"] !== "1") return fail(res, 403, "Please reload the app and try again.");
      if (p === "/api/health") return send(res, 200, { name: "ugc-cloud", ok: true });
      if (p === "/api/invite/accept" && m === "POST") {
        const { token } = JSON.parse(await readBody(req) || "{}");
        if (!token || token === "used") return fail(res, 410, "This invite link has already been used or has expired.");
        return send(res, 200, { user: S.user }, { "set-cookie": "ugc_s=mock; HttpOnly; SameSite=Strict; Path=/; Max-Age=15552000" });
      }
      if (!authed) return fail(res, 401, "Please open your invite link to sign in.");
      if (p === "/api/logout" && m === "POST") return send(res, 200, {}, { "set-cookie": "ugc_s=; Path=/; Max-Age=0" });
      if (p === "/api/me") return send(res, 200, { user: S.user, brands: S.brands, entitlement: S.ent, agy: S.agy });
      if (p === "/api/codes/redeem" && m === "POST") {
        const code = String(JSON.parse(await readBody(req)).code || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
        if (code.length !== 16 || code.startsWith("BAD")) return fail(res, 400, "That code doesn't work. Please check it and try again.");
        if (code.startsWith("DAYS")) S.ent.until = Date.now() + 15 * 864e5; else S.ent.adsLeft += 5;
        return send(res, 200, { entitlement: S.ent });
      }
      let r;
      if ((r = /^\/api\/brands\/(\d+)\/accounts$/.exec(p))) {
        if (!myBrand(r[1])) return fail(res, 404, "Not found.");
        if (m === "POST") {
          const { label } = JSON.parse(await readBody(req));
          if (!String(label || "").trim()) return fail(res, 400, "Please type a name for the account.");
          const a = { id: S.nextAcct++, brandId: Number(r[1]), label: String(label).trim().slice(0, 40), position: 9, signedIn: false, credits: null, checked: null, message: null };
          S.accounts.push(a);
          return send(res, 200, { account: acctOut(a) });
        }
        return send(res, 200, { accounts: S.accounts.filter((a) => a.brandId === Number(r[1])).map(acctOut) });
      }
      if ((r = /^\/api\/accounts\/(\d+)(\/check)?$/.exec(p))) {
        const a = S.accounts.find((x) => x.id === Number(r[1]));
        if (!a) return fail(res, 404, "Not found.");
        if (m === "DELETE") {
          if (acctOut(a).busy) return fail(res, 409, "This account is making an ad right now. Try again when it's finished.");
          S.accounts = S.accounts.filter((x) => x !== a);
          return send(res, 200, {});
        }
        if (r[2] && m === "POST") { await new Promise((ok) => setTimeout(ok, 800)); a.checked = Date.now(); return send(res, 200, { account: acctOut(a) }); }
      }
      if ((r = /^\/api\/signin\/(\d+)\/done$/.exec(p)) && m === "POST") {
        const a = S.accounts.find((x) => x.id === Number(r[1]));
        if (!a) return fail(res, 404, "Not found.");
        Object.assign(a, { signedIn: true, credits: 1000, checked: Date.now(), message: null });
        return send(res, 200, { account: acctOut(a) });
      }
      if (p === "/api/agy/status") return send(res, 200, S.agy);
      if (p === "/api/agy/start" && m === "POST") return send(res, 200, { url: "https://accounts.google.com/o/oauth2/auth?mock=1" });
      if (p === "/api/agy/code" && m === "POST") { S.agy = { signedIn: true, email: "priya.sharma@gmail.com" }; return send(res, 200, S.agy); }
      if (p === "/api/upload" && m === "POST") {
        const body = await readBody(req);
        if (body.length > 20 * 1024 * 1024) return fail(res, 413, "That photo is too big. Please choose one under 20 MB.");
        const sig = body.subarray(0, 12).toString("latin1");
        const type = sig.startsWith("\xff\xd8\xff") ? "image/jpeg" : sig.startsWith("\x89PNG") ? "image/png" : sig.startsWith("RIFF") && sig.slice(8) === "WEBP" ? "image/webp" : null;
        if (!type) return fail(res, 400, "Please choose a JPG, PNG or WEBP photo.");
        const id = "u-" + crypto.randomBytes(6).toString("hex");
        S.uploads.set(id, { type, body });
        return send(res, 200, { path: id, url: "/media/uploads/" + id });
      }
      if ((r = /^\/media\/uploads\/([\w-]+)$/.exec(p))) {
        const u = S.uploads.get(r[1]);
        if (!u) return fail(res, 404, "Not found.");
        res.writeHead(200, { "content-type": u.type, "cache-control": "private, max-age=3600" });
        return res.end(u.body);
      }
      if ((r = /^\/media\/jobs\/(\w+)\/final\.mp4$/.exec(p))) return sendFile(req, res, VIDEO, "video/mp4");
      if (p === "/api/jobs" && m === "GET") return send(res, 200, { jobs: [...S.jobs].sort((a, b) => b.created - a.created).slice(0, 50).map(pub) });
      if (p === "/api/jobs" && m === "POST") {
        const b = JSON.parse(await readBody(req));
        if (!myBrand(b.brandId)) return fail(res, 404, "Not found.");
        if (!(S.ent.until > Date.now()) && S.ent.adsLeft < 1) return fail(res, 402, "You have no ads left. Enter a code to get more.");
        if (!S.agy.signedIn) return fail(res, 400, "Please sign in to Antigravity first - it writes your script.");
        const ok = S.accounts.filter((a) => a.brandId === b.brandId && a.signedIn), need = b.length === 32 ? 2 : 1;
        if (ok.length < need) return fail(res, 400, `A ${b.length}-second ad needs ${need} signed-in Google account${need > 1 ? "s" : ""}. ${myBrand(b.brandId).name} has ${ok.length}. Sign in on the Accounts screen.`);
        const j = mkJob(b.brandId, { length: b.length, resolution: b.resolution, language: b.language, productName: b.productName, productDescription: b.productDescription, speech: b.speech, productPhoto: b.productPhoto, modelPhoto: b.modelPhoto });
        fill(j, ok);
        S.jobs.push(j);
        return send(res, 200, { job: pub(j) });
      }
      if ((r = /^\/api\/jobs\/(\w+)(\/confirm|\/cancel)?$/.exec(p))) {
        const j = S.jobs.find((x) => x.id === r[1]);
        if (!j) return fail(res, 404, "We couldn't find that ad.");
        tick(j);
        if (r[2] === "/confirm" && m === "POST") {
          if (j.phase !== "confirm") return fail(res, 409, "This ad has already started.");
          if (!(S.ent.until > Date.now())) { if (S.ent.adsLeft < 1) return fail(res, 402, "You have no ads left. Enter a code to get more."); S.ent.adsLeft--; }
          j.timeline = { start: Date.now(), steps: steps(j) };
          return send(res, 200, { job: pub(j) });
        }
        if (r[2] === "/cancel" && m === "POST") {
          if (j.status !== "active" || ["clip", "switching", "joining"].includes(j.phase)) return fail(res, 409, "This ad can't be cancelled now - it's being made.");
          if (j.timeline && !(S.ent.until > Date.now())) S.ent.adsLeft++;
          Object.assign(j, { status: "cancelled", phase: "cancelled", timeline: null, updated: Date.now() });
          return send(res, 200, { job: pub(j) });
        }
        return send(res, 200, { job: pub(j) });
      }
      return fail(res, 404, "Not found.");
    }
    // static app
    const rel = p === "/" ? "index.html" : decodeURIComponent(p.slice(1));
    const file = rel === "signin.js" ? path.join(HERE, "signin.js") : path.join(ROOT, rel);
    if (!file.startsWith(ROOT) && rel !== "signin.js") return fail(res, 404, "Not found.");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return fail(res, 404, "Not found.");
    sendFile(req, res, file, TYPES[path.extname(file)] || "application/octet-stream");
  } catch (e) { console.error(e); fail(res, 500, "Something went wrong. Please try again."); }
}).listen(PORT, "127.0.0.1", () => console.log(`ugc cloud mock on http://127.0.0.1:${PORT}  video: ${VIDEO}`));
