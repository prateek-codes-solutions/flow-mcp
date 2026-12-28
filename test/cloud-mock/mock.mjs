// Mock of the UGC Ad Maker Cloud server (docs/cloud-plan.md) for the phone app: in memory, no Google, no Flow, no deps.
// Serves the real studio/cloud/. By hand: node test/cloud-mock/mock.mjs, then open http://127.0.0.1:8880/#invite=x
// (Google's page is then an empty card; app.mjs passes a real drawing of it.) Used by test/cloud-mock/app.mjs.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "../../studio/cloud");
const LINES = ["Do baje tak main ceiling dekhti thi. Din bhar stress aur neend gayab. Phir maine pure Ashwagandha Powder try kiya. Sach bataun, kaam kar gaya.", "Ab main aaram se so jaati hoon. Trust me yaar, ek baar try karke dekho.",
  "Office ka stress, ghar ka kaam, sab chalta tha. Ab roz raat ko ek chammach doodh mein, bas.", "Aap bhi try karo. Link neeche hai, honestly."];
const LINES2 = ["Yaar, neend hi nahi aati thi mujhe. Ashwagandha Powder shuru kiya aur ab raat ko aaram se so jaati hoon.", "Bas ek chammach doodh mein. Tum bhi try karo.", LINES[2], LINES[3]];
const EMPTY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const words = (t) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

export function fresh(over = {}) {
  return {
    brands: [{ id: 1, name: "Ancient Remedy" }], adsLeft: 5, until: 0, used: 0, limit: 2, agy: { signedIn: true, email: null, shared: true },
    accounts: [], jobs: [], uploads: new Map(), next: 1, requests: [],
    speed: { writing: 1500, clip: 2500, joining: 1500, credits: 4000 }, // milliseconds
    failAt: 0, rewriteFails: false, down: false, video: null, render: null, ...over,
  };
}
export const account = (S, label, o = {}) => { const a = { id: S.next++, brandId: 1, label, position: 1, signedIn: true, credits: 1040, checked: Date.now(), message: null, busy: false, ...o }; S.accounts.push(a); return a; };

const entitlement = (S) => ({ adsLeft: S.adsLeft, until: S.until, today: { used: S.used, limit: S.limit, left: S.limit === null ? null : Math.max(0, S.limit - S.used), resetsAt: new Date().setHours(24, 0, 0, 0) } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function mkJob(S, input, o = {}) {
  const n = input.length === 32 ? 4 : 2, per = input.resolution === "360p" ? [10, 6] : [30, 18], own = S.accounts.filter((a) => a.signedIn);
  const j = {
    id: `job${S.next++}`.padEnd(16, "x"), brandId: 1, status: "active", phase: "writing", input, script: null, creditsUsed: 0, creditsTotal: 48,
    plan: Array.from({ length: n }, (_, i) => ({ clip: i + 1, seconds: i % 2 ? 6 : 10, accountId: own[i >> 1]?.id, accountLabel: own[i >> 1]?.label, credits: per[i % 2] })),
    progress: { clip: null, of: n, message: "" }, cancelling: false, refunded: false, error: null, result: null, partial: null, created: Date.now(), updated: Date.now(), ...o,
  };
  S.jobs.push(j);
  return j;
}
export const finish = (j, o = {}) => Object.assign(j, { status: "done", phase: "done", script: { clips: LINES.slice(0, j.plan.length).map((line) => ({ line })) }, result: { url: `/media/jobs/${j.id}/final.mp4`, seconds: j.input.length }, ...o });

async function write(S, j, again) {
  j.phase = "writing";
  await sleep(S.speed.writing);
  if (j.status !== "active") return;
  if (again && S.rewriteFails) j.progress.message = "A new script could not be written, so this is the one you had. You can change the words yourself.";
  else { j.script = { clips: (again ? LINES2 : LINES).slice(0, j.plan.length).map((line) => ({ line })) }; j.progress.message = "Check the script and the cost (48 credits), then confirm"; }
  j.phase = "confirm";
}
async function make(S, j) {
  const own = S.accounts.filter((a) => j.plan.some((p) => p.accountId === a.id)), end = (o) => { own.forEach((a) => (a.busy = false)); Object.assign(j, { updated: Date.now(), cancelling: false }, o); };
  j.phase = "queued"; S.adsLeft--; S.used++;
  await sleep(700);
  own.forEach((a) => (a.busy = true));
  for (const [i, p] of j.plan.entries()) {
    if (j.cancelling || j.status !== "active") return j.status === "active" && end({ status: "cancelled", phase: "cancelled" });
    if (i && j.plan[i - 1].accountId !== p.accountId) { j.phase = "switching"; j.progress = { clip: p.clip, of: j.plan.length, message: "" }; await sleep(S.speed.clip / 2); }
    j.phase = "clip";
    j.progress = { clip: p.clip, of: j.plan.length, message: `Making clip ${p.clip} (40%)` };
    await sleep(S.speed.clip);
    if (S.failAt === p.clip) {
      const why = `Clip ${p.clip} on ${p.accountLabel}: We noticed some unusual activity.`;
      if (i === 0) { S.adsLeft++; S.used--; return end({ status: "failed", phase: "failed", refunded: true, error: why + " Your ad was given back, so it does not count." }); }
      j.partial = { made: i, planned: j.plan.length, seconds: 10, reason: why };
      break;
    }
    S.accounts.find((a) => a.id === p.accountId).credits -= p.credits;
    j.creditsUsed += p.credits;
  }
  j.phase = "joining";
  j.progress = { clip: null, of: j.plan.length, message: j.partial ? `Clip ${j.partial.made + 1} did not work, so your ad is being finished with the part that did` : "Joining the clips into one video" };
  await sleep(S.speed.joining);
  end(finish(j, { result: { url: `/media/jobs/${j.id}/final.mp4`, seconds: j.partial ? 10 : j.input.length } }));
}

// Google's sign-in as the phone sees it. Emails: bad@ is refused, odd@ gets a page we know nothing about.
const PW = (w) => ({ key: "0:Passwd", x: 24, y: 196, w: w - 48, h: 56, type: "password", inputmode: "", label: "Enter your password", font: 16, color: "rgb(31,31,31)", bg: "rgb(255,255,255)", empty: true, focused: false });
const COUNTRIES = ["United States (+1)", "Afghanistan (+93)", "\u00c5land Islands (+358)", ...Array.from({ length: 90 }, (_, i) => `Country ${i} (+${i + 400})`), "India (+91)", "Indonesia (+62)", "Zimbabwe (+263)"];
const signins = new Map();
async function push(S, s, phase, name, o = {}) {
  s.head = { phase, error: "", n: s.n, ...o };
  s.image = Buffer.alloc(0);
  if (name) { Object.assign(s.head, { w: s.w, h: s.h, fields: [], help: false, approve: false, welcome: false, inner: false, ...o }); s.image = S.render ? await S.render(name, s.w, s.h) : EMPTY_PNG; }
  s.name = name;
  s.send();
}
async function input(S, s, i) {
  if (i.type === "close") { signins.delete(s.id); return s.res?.end(); }
  if (i.type === "email") {
    await push(S, s, "checking");
    await sleep(300);
    if (i.text.startsWith("bad")) return push(S, s, "email", null, { error: "Google did not accept that email address. Check the spelling and try again." });
    return i.text.startsWith("long") ? (s.h = 1100, push(S, s, "live", "long", { inner: i.text.startsWith("long2") ? { x: 0, y: 0, w: s.w, h: 1100 } : null })) : i.text.startsWith("phone") ? push(S, s, "live", "phone") : i.text.startsWith("odd") ? push(S, s, "live", "odd") : push(S, s, "live", "password", { fields: [PW(s.w)], help: true });
  }
  if (i.type === "help") return push(S, s, "live", "options");
  if (i.type === "tap" && s.name === "phone") return push(S, s, "live", "phone", { options: COUNTRIES });
  if (i.type === "pick") { S.picked = i; return push(S, s, "live", "phone"); }
  if (i.type === "tap" && s.name === "options") return push(S, s, "live", "approve", { approve: true });
  if (i.enter) return push(S, s, "signedIn");
  if (s.name) return push(S, s, s.head.phase, s.name, s.head);
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

export function serve(box, port = 8880) { // box.S is the state; replace it for a new test
  const server = http.createServer(async (req, res) => {
    const S = box.S, p = new URL(req.url, "http://x").pathname, m = req.method;
    const send = (status, data, h = {}) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...h }); res.end(JSON.stringify(data)); };
    const fail = (status, error) => send(status, { error });
    const parts = []; for await (const c of req) parts.push(c);
    const raw = Buffer.concat(parts), body = () => JSON.parse(raw.toString() || "{}");
    const api = /^\/(api|media)\//.test(p);
    if (api && S.down) return req.socket.destroy();
    // The shared app page (another site): a token, never a cookie; media by key.
    if (box.page && req.headers.origin === box.page) {
      res.setHeader("access-control-allow-origin", box.page);
      if (m === "OPTIONS") return res.writeHead(204, { "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "authorization, content-type, x-ugc" }).end();
    }
    if (p === "/api/where") return send(200, { url: "http://" + req.headers.host });
    const key = req.headers.authorization === "Bearer mock" || (p.startsWith("/media/") && new URL(req.url, "http://x").searchParams.get("k") === "mockmedia");
    if (!api) {
      const file = path.join(ROOT, p === "/" ? "index.html" : p);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return fail(404, "Not found.");
      res.writeHead(200, { "content-type": TYPES[path.extname(file)], "cache-control": "no-cache" });
      return res.end(fs.readFileSync(file));
    }
    S.requests.push(`${m} ${p}`);
    if (m !== "GET" && req.headers["x-ugc"] !== "1") return fail(403, "Blocked.");
    if (p === "/api/invite/accept") return body().token === "used" ? fail(400, "This invite link is not valid any more. Ask for a new one.") : send(200, {}, { "set-cookie": "ugc_s=mock; Path=/" });
    if (p === "/api/login" && body().token) return send(200, { token: "mock", media: "mockmedia" });
    if (p === "/api/login") return body().password === "good" ? send(200, {}, { "set-cookie": "ugc_s=mock; Path=/" }) : fail(400, "That ID or password is not right. Please check both.");
    if (!key && (box.page || !/ugc_s=mock/.test(req.headers.cookie || ""))) return fail(401, "You are signed out. Open your invite link again.");
    const live = (job) => send(200, { job, accounts: S.accounts.filter((a) => a.brandId === job.brandId), entitlement: entitlement(S) });
    let r;
    if (p === "/api/logout") return send(200, {}, { "set-cookie": "ugc_s=; Path=/; Max-Age=0" });
    if ((r = /^\/api\/people(?:\/(f?\d+)(?:\/(\w+))?)?$/.exec(p))) {
      const all = S.people, who = all.find((x) => String(x.id) === r[1]);
      if (S.own) await sleep(400);
      if (S.failPeople) return fail(502, S.failPeople);
      if (m === "GET") return send(200, who ? { made: 7, today: { used: 1, limit: 2 } } : { people: all, own: !!S.own });
      if (r[2] === "delete") { S.people = all.filter((x) => x !== who); return send(200, { people: S.people }); }
      if (r[2] === "on" || r[2] === "off") { who.off = r[2] === "off"; return send(200, { people: all }); }
      const one = who || { ...(S.own ? { own: true, awake: true, url: "https://rahul.box.test" } : {}), id: S.own ? "f1" : all.length + 1, name: body().name, login: "rahul-4821", made: 0, today: { used: 0, limit: 2 } };
      if (!who) all.push(one);
      return send(200, { id: one.id, login: one.login, password: "k7mq-w3xt-9hdp", url: one.url, people: all });
    }
    if (p === "/api/me") return send(200, { user: S.user || { id: 1, name: "Priya" }, brands: S.brands, entitlement: entitlement(S), agy: S.agy });
    if (p === "/api/codes/redeem") { if (body().code.startsWith("BAD")) return fail(400, "That code is not valid."); S.adsLeft += 5; return send(200, { entitlement: entitlement(S) }); }
    if ((r = /^\/api\/brands\/(\d+)\/accounts$/.exec(p))) return m === "POST" ? send(200, { account: account(S, body().label, { brandId: Number(r[1]), signedIn: false, credits: null }) }) : send(200, { accounts: S.accounts.filter((a) => a.brandId === Number(r[1])) });
    if ((r = /^\/api\/accounts\/(\d+)(\/\w+)?$/.exec(p))) {
      const a = S.accounts.find((x) => x.id === Number(r[1]));
      if (m === "DELETE") { S.accounts = S.accounts.filter((x) => x !== a); return send(200, {}); }
      if (r[2] === "/rename") a.label = body().label; else { await sleep(600); a.credits = S.checkGives ?? a.credits; a.checked = Date.now(); }
      return send(200, { account: a });
    }
    if ((r = /^\/api\/signin\/(\d+)\/(\w+)$/.exec(p))) {
      const id = Number(r[1]);
      if (r[2] === "start") {
        const s = { id, n: 0, ...body(), send() { if (!this.res || this.res.writableEnded || !this.head) return; const h = Buffer.from(JSON.stringify(this.head)), len = Buffer.alloc(8); len.writeUInt32BE(h.length, 0); len.writeUInt32BE(this.image.length, 4); this.res.write(Buffer.concat([len, h, this.image])); } };
        S.size = { w: s.w, h: s.h };
        s.w = Math.min(560, Math.max(320, s.w)); s.h = Math.min(1000, Math.max(400, s.h)); // viewSize in screencast.ts
        signins.set(id, s);
        setTimeout(() => push(S, s, "email"), 200);
        return send(200, {});
      }
      const s = signins.get(id);
      if (r[2] === "done") {
        const a = S.accounts.find((x) => x.id === id);
        signins.delete(id);
        await sleep(300);
        Object.assign(a, { signedIn: true, credits: null, message: null });
        setTimeout(() => (a.credits = 1050), S.speed.credits);
        return send(200, { account: { ...a } });
      }
      if (!s) return fail(404, "The sign-in screen is closed.");
      if (r[2] === "frames") { res.writeHead(200, { "content-type": "application/octet-stream" }); res.flushHeaders(); s.res = res; return s.send(); }
      for (const i of body().inputs) await input(S, s, i);
      s.n++;
      if (s.head) { s.head.n = s.n; s.send(); }
      return send(200, {});
    }
    if (p === "/api/agy/status") return send(200, S.agy);
    if (p === "/api/agy/start") return send(200, { url: "about:blank" });
    if (p === "/api/agy/code") { S.agy.signedIn = true; return send(200, S.agy); }
    if (p === "/api/upload") {
      if (!(raw[0] === 0xff && raw[1] === 0xd8) && raw.toString("latin1", 1, 4) !== "PNG") return fail(415, "Please use a JPG, PNG or WEBP photo.");
      const id = `u${S.next++}`; S.uploads.set(id, raw);
      return send(200, { path: id, url: "/media/uploads/" + id });
    }
    if ((r = /^\/media\/uploads\/(.+)$/.exec(p))) { const u = S.uploads.get(r[1]); if (!u) return fail(404, "Not found."); res.writeHead(200, { "content-type": "image/jpeg" }); return res.end(u); }
    if (/^\/media\/jobs\//.test(p)) {
      if (!S.video) return fail(404, "Not found.");
      const v = fs.readFileSync(S.video), g = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
      const a = g ? Number(g[1]) : 0, b = g && g[2] ? Number(g[2]) : v.length - 1;
      res.writeHead(g ? 206 : 200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": b - a + 1, ...(g ? { "content-range": `bytes ${a}-${b}/${v.length}` } : {}) });
      return res.end(v.subarray(a, b + 1));
    }
    if (p === "/api/jobs" && m === "GET") return send(200, { jobs: [...S.jobs].sort((a, b) => b.created - a.created) });
    if (p === "/api/jobs") { const { brandId, ...i } = body(); const j = mkJob(S, i, { brandId }); void write(S, j); return live(j); }
    if ((r = /^\/api\/jobs\/(\w+)(\/\w+)?$/.exec(p))) {
      const j = S.jobs.find((x) => x.id === r[1]);
      if (!j) return fail(404, "That ad was not found.");
      if (r[2] && r[2] !== "/cancel" && j.phase !== "confirm") return fail(409, "This ad is not waiting for your OK.");
      if (r[2] === "/confirm") { if (S.limit !== null && S.used >= S.limit) return fail(429, "You have made your 2 ads for today. You can make more tomorrow."); void make(S, j); }
      if (r[2] === "/rewrite") void write(S, j, true);
      if (r[2] === "/script") {
        const { lines } = body(), bad = lines.findIndex((l, i) => words(l) > Math.floor(j.plan[i].seconds * 2.7));
        if (bad >= 0) return fail(400, `Part ${bad + 1} is too long to say in ${j.plan[bad].seconds} seconds.`);
        j.script = { clips: lines.map((line) => ({ line })) };
      }
      if (r[2] === "/cancel") { if (["clip", "switching"].includes(j.phase)) j.cancelling = true; else Object.assign(j, { status: "cancelled", phase: "cancelled" }); }
      return live(j);
    }
    fail(404, "Not found.");
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await serve({ S: fresh() }, Number(process.env.PORT) || 8880);
  console.log("mock on http://127.0.0.1:" + (Number(process.env.PORT) || 8880) + "/#invite=x");
}
