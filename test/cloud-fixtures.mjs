// Shared helpers for test/cloud-*.test.mjs: a server on a random port with a temp home, a fake ext (B), a fake agy and
// fake flow-mcp workers that hand out small real mp4s and join them with the real assemble(). No network, no Flow.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createApp } = await import("../dist/cloud/server.js");
(await import("../dist/cloud/accounts.js")).Accounts.confirmMs = 0;
const { loadConfig } = await import("../dist/cloud/config.js");
const { createUser, createInvite } = await import("../dist/cloud/auth.js");
const { assemble } = await import("../dist/assemble.js");

export const scratch = mkdtempSync(join(tmpdir(), "ugc-cloud-test-"));

export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(992, 7)]);

export function fakeExt(over = {}) {
  return {
    registerRoutes(r) {
      r.get(/^\/api\/agy\/status$/, ({ user, json }) => json(200, { ext: true, user: user.id }));
    },
    agyEnv: (id) => ({ HOME: join(scratch, "agy", String(id)), USERPROFILE: join(scratch, "agy", String(id)) }),
    agyStatus: async () => ({ signedIn: true, email: "friend@example.com" }),
    ensureChrome: async () => {
      throw new Error("Chrome start not implemented yet");
    },
    ...over,
  };
}

export const script = (n) => ({
  model_description: "A woman in her late twenties with shoulder-length black hair",
  pronoun: "she",
  outfit: "She wears a plain white t-shirt",
  product_look: "a white plastic jar with a green screw lid",
  label_text: "GlowFix Night Cream",
  location: "A bright, tidy bedroom",
  lighting: "Soft daylight from a window",
  voice: "A warm, friendly young female voice speaking natural Hinglish",
  clips: Array.from({ length: n }, (_, i) => ({ line: `Line number ${i + 1} is short`, camera: `a phone on a stand, shot ${i + 1}` })),
});

export function fakeAgy() {
  const calls = [];
  const agy = async (args, cwd, env) => {
    calls.push({ args, cwd, env });
    const schema = JSON.parse(readFileSync(args[args.indexOf("--json-schema") + 1], "utf8"));
    const n = schema.properties.clips.minItems;
    return { code: 0, stdout: JSON.stringify({ status: "SUCCESS", structured_output: script(n) }), stderr: "" };
  };
  return { agy, calls };
}

// Two 2-second clips (picture + a tone) made once with ffmpeg.
let clips;
export function realClips() {
  if (clips) return clips;
  const dir = join(scratch, "clips");
  mkdirSync(dir, { recursive: true });
  clips = [440, 660].map((hz, i) => {
    const f = join(dir, `clip-${i}.mp4`);
    if (!existsSync(f))
      execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=360x640:rate=24:duration=2", "-f", "lavfi", "-i", `sine=frequency=${hz}:duration=2`, "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", f]);
    return f;
  });
  return clips;
}

// Fake flow-mcp workers. failAt: the n-th generated clip (across the whole app) fails with Flow's "unusual activity".
// gate(n): optional promise a clip's flow_wait waits on, to hold a clip "rendering".
export function fakeFlow(home, { credits = {}, failAt = 0, signedOut = new Set(), gate } = {}) {
  const calls = [];
  const queued = new Map();
  let n = 0;
  const makeWorker = (id) => ({
    async call(tool, args) {
      calls.push([id, tool, args]);
      if (tool === "flow_new_project") return { id: "p" };
      if (tool === "flow_status") return { flow: { signedIn: !signedOut.has(id), inProject: true, ...(args.detailed === false ? {} : { credits_remaining: credits[id] ?? 500 }) } };
      if (tool === "flow_generate") {
        const jid = `j${++n}`;
        queued.set(jid, args.scenes[0]);
        return { jobs: [{ id: jid, status: "queued" }] };
      }
      if (tool === "flow_wait") {
        const jid = args.job_ids[0];
        const k = Number(jid.slice(1));
        if (gate) await gate(k);
        if (k === failAt) return { finished: true, jobs: [{ id: jid, status: "failed", error: "We noticed some unusual activity" }] };
        const s = queued.get(jid);
        return { finished: true, jobs: [{ id: jid, status: "done", credits: s.max_credits, files: [realClips()[k % 2]] }] };
      }
      if (tool === "flow_assemble") {
        const film = await assemble({ dir: join(home, "jobs", args.project), music_volume: 0.3, ...args });
        return { output: film.output };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
    close() {},
  });
  return { makeWorker, calls };
}

export async function startApp({ home = mkdtempSync(join(scratch, "home-")), maxJobs = 2, ext = fakeExt(), flow = {}, agy, staticDir } = {}) {
  const config = loadConfig({ UGC_CLOUD_HOME: home, UGC_CLOUD_PORT: "0", UGC_CLOUD_MAX_JOBS: String(maxJobs), UGC_CLOUD_PUBLIC_URL: "https://ugc.test" });
  const f = fakeFlow(home, flow);
  const a = agy ?? fakeAgy();
  const app = await createApp({ config, ext, makeWorker: f.makeWorker, agy: a.agy, staticDir });
  await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, home, flow: f, agy: a };
}

// A user signed in through the real invite flow. Returns a small client that sends the cookie and the x-ugc header.
export async function signIn(t, name = "Friend") {
  const id = createUser(t.app.db, name);
  const token = createInvite(t.app.db, id);
  const r = await fetch(`${t.base}/api/invite/accept`, { method: "POST", headers: { "x-ugc": "1", "content-type": "application/json" }, body: JSON.stringify({ token }) });
  if (r.status !== 200) throw new Error(`invite accept ${r.status}: ${await r.text()}`);
  const setCookie = r.headers.get("set-cookie");
  const cookie = setCookie.split(";")[0];
  const call = async (method, path, body, headers = {}) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`${t.base}${path}`, {
      method,
      headers: { cookie, ...(method === "GET" ? {} : { "x-ugc": "1" }), ...(body && !raw ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
    });
    const type = res.headers.get("content-type") ?? "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { id, cookie, setCookie, call };
}

export function brandFor(t, userId, name = `Brand ${Math.random().toString(36).slice(2, 8)}`) {
  const id = Number(t.app.db.prepare("INSERT INTO brands(name, created) VALUES (?, ?)").run(name, Date.now()).lastInsertRowid);
  t.app.db.prepare("INSERT INTO user_brands(user_id, brand_id) VALUES (?, ?)").run(userId, id);
  return id;
}

export function account(t, brandId, label, { signedIn = true, credits = null } = {}) {
  const a = t.app.accounts.add(brandId, label);
  t.app.accounts.update(a.id, { signedIn, credits });
  return a.id;
}

export const giveAds = (t, userId, ads, until = 0) =>
  t.app.db.prepare("INSERT INTO entitlements(user_id, ads_left, until) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET ads_left = excluded.ads_left, until = excluded.until").run(userId, ads, until);

export async function waitFor(fn, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
