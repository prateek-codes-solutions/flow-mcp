// UGC Ad Maker Cloud: a container per friend, made from the owner's page. A fake Azure answers; no network.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { fakeExt, scratch } from "./cloud-fixtures.mjs";

process.env.GEMINI_API_KEY = "test-gemini-key-123456789";
process.env.IDENTITY_ENDPOINT = "http://pass.test/token";
process.env.IDENTITY_HEADER = "hdr";
const { createApp } = await import("../dist/cloud/server.js");
const { loadConfig } = await import("../dist/cloud/config.js");
const { admin } = await import("../dist/cloud/admin.js");
const { toClose } = await import("../dist/cloud/routes-ext.js");

const G = "https://azure.test/sandboxGroups/ugc-friends";
const az = { boxes: new Map(), seen: [], fail: "", inspect: "None", n: 0 };
const answer = (status, body) => new Response(JSON.stringify(body), { status });
async function azure(url, o = {}) {
  const u = new URL(url), m = o.method ?? "GET";
  if (u.host === "pass.test") return o.headers["X-IDENTITY-HEADER"] === "hdr" ? answer(200, { access_token: "pass", expires_on: String(Date.now() / 1000 + 3600) }) : answer(400, {});
  if (u.host.endsWith(".box.test")) return answer(az.fail === "health" ? 502 : 200, {});
  assert.equal(o.headers.authorization, "Bearer pass");
  assert.equal(u.searchParams.get("api-version"), u.pathname.includes("/ports") ? "2026-09-01-preview" : "2026-02-01-preview");
  const [, id, what = ""] = u.pathname.split("/sandboxes")[1].match(/^(?:\/([^/]+))?(?:\/(.+))?$/);
  az.seen.push(`${m} ${what || (id ? "one" : "all")}`);
  const box = az.boxes.get(id);
  if (!id && m === "PUT") { const b = { ...JSON.parse(o.body), id: `0000000${++az.n}-0000-0000-0000-000000000000`, state: "Running" }; b.egressPolicy.trafficInspection = az.inspect; az.boxes.set(b.id, b); return answer(200, b); }
  if (!id) return answer(200, [...az.boxes.values()]);
  if (!box) return answer(404, {});
  if (m === "DELETE") { az.boxes.delete(id); return answer(200, {}); }
  if (what === "ports/add") { box.port = JSON.parse(o.body); return answer(200, { ports: [{ url: `https://${id}.box.test` }] }); }
  if (what === "ports") { Object.assign(box.port, JSON.parse(o.body)); return answer(200, {}); }
  if (what === "files") { box.file = [u.searchParams.get("path"), o.body]; return answer(200, {}); }
  if (what === "resume") { box.state = "Running"; return answer(200, {}); }
  if (what === "executeShellCommand") {
    if (box.state !== "Running") return answer(409, {});
    const command = JSON.parse(o.body).command, [, ...args] = command.split(" ");
    assert.match(command, /^\/data\/ugc-cloud-app\/deploy\/cloud\/friend\.sh( [A-Za-z0-9+/=]+)+$/, "nothing but base64 reaches the shell");
    box.did = args.map((a) => Buffer.from(a, "base64").toString());
    if (az.fail === box.did[0]) return answer(200, { exitCode: 1, stdout: "", stderr: "broken" });
    const out = { setup: { id: 1, login: "asha-1234", password: "pw" }, password: { login: "asha-1234", password: "pw2" }, show: { made: 5, today: { used: 1, limit: 2 } } }[box.did[0]] ?? {};
    return answer(200, { exitCode: 0, stderr: "", stdout: `noise\n${JSON.stringify(out)}\n` });
  }
  return answer(200, box);
}

const config = loadConfig({ UGC_CLOUD_HOME: `${scratch}/owner`, UGC_CLOUD_PORT: "0", UGC_CLOUD_FRIENDS: G, UGC_CLOUD_FRIENDS_IMAGE: "img-1", UGC_CLOUD_APP_URL: "https://app.test/", UGC_CLOUD_PUBLIC_URL: "https://owner.box.test" });
const app = await createApp({ config, ext: fakeExt(), azure });
await new Promise((ok) => app.server.listen(0, "127.0.0.1", ok));
after(() => { app.close(); rmSync(scratch, { recursive: true, force: true }); });
const base = `http://127.0.0.1:${app.server.address().port}`;
let cookie = "";
const call = async (method, path, body) => { const r = await fetch(base + path, { method, headers: { "x-ugc": "1", "content-type": "application/json", cookie }, body: body && JSON.stringify(body) }); return { status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] }; };
admin(app.db, ["user", "add", "Owner"]);
const out = admin(app.db, ["user", "admin", "1"]);
cookie = (await call("POST", "/api/login", { login: out.match(/ID: (.+)/)[1], password: out.match(/Password: (.+)/)[1] })).cookie;

test("adding a friend makes a private container for them; off, on, password, delete", async () => {
  const name = `Asha"; rm -rf / #'`;
  const a = await call("POST", "/api/people", { name });
  assert.equal(a.status, 200);
  const [box] = az.boxes.values();
  assert.partialDeepStrictEqual(a.body, { login: "asha-1234", password: "pw", url: "https://app.test" }, "friends are sent to the shared app page");
  assert.deepEqual(box.did, ["setup", `https://${box.id}.box.test`, name, "https://app.test"]);
  assert.deepEqual(box.labels, { app: "ugc-friend", name: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") });
  assert.equal(box.egressPolicy.trafficInspection, "None");
  assert.equal(box.port.activationMode, "OnDemand");
  assert.deepEqual(box.lifecycle, { autoSuspendPolicy: { enabled: true, interval: 180, mode: "Memory" }, autoDeletePolicy: { enabled: false } });
  assert.deepEqual(box.sourcesRef, { diskImage: { id: "img-1", isPublic: false } });
  assert.deepEqual(box.file, ["/root/gemini-key", "test-gemini-key-123456789"]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM users").get().n, 1, "they are not a user of the owner's container");
  assert.ok(!JSON.stringify(app.db.prepare("SELECT * FROM friends").all()).includes('"pw"'), "the password is not kept");

  box.state = "Stopped";
  az.seen = [];
  const where = (login) => call("POST", "/api/where", { login }).then((r) => [r.status, r.body.url ?? r.body.error]);
  assert.deepEqual(await where(" ASHA-1234 "), [200, `https://${box.id}.box.test`]);
  assert.deepEqual(await where(out.match(/ID: (.+)/)[1]), [200, "https://owner.box.test"]);
  assert.equal((await where("nobody-1"))[0], 400);
  assert.deepEqual(az.seen, [], "asking where someone lives wakes nobody");
  const list = await call("GET", "/api/people");
  assert.deepEqual(az.seen, ["GET all"], "looking at the list wakes nobody");
  assert.deepEqual(list.body.people.map((p) => [p.id, p.name, p.awake]), [[1, "Owner", undefined], ["f1", name, false]]);
  assert.deepEqual((await call("GET", "/api/people/f1")).body, { made: 5, today: { used: 1, limit: 2 } });
  assert.equal(box.state, "Running");
  assert.equal((await call("POST", "/api/people/f1/password", {})).body.password, "pw2");
  assert.equal((await call("POST", "/api/people/f1/delete", {})).status, 409, "only someone turned off can be deleted");
  assert.equal((await call("POST", "/api/people/f1/off", {})).body.people[1].off, true);
  assert.deepEqual([box.did[0], box.port.activationMode], ["off", "Manual"]);
  assert.equal((await where("asha-1234"))[0], 403);
  await call("POST", "/api/people/f1/on", {});
  assert.deepEqual([box.did[0], box.port.activationMode], ["on", "OnDemand"]);
  await call("POST", "/api/people/f1/off", {});
  assert.equal((await call("POST", "/api/people/f1/delete", {})).body.people.length, 1);
  assert.equal(az.boxes.size, 0);
  assert.equal((await call("GET", "/api/people/f1")).status, 404);
});

test("when making one fails, nothing is left behind and the owner is told plainly", async () => {
  for (const [k, v] of [["fail", "setup"], ["fail", "health"], ["inspect", "Full"]]) {
    const was = az[k];
    az[k] = v;
    const r = await call("POST", "/api/people", { name: "Ravi" });
    assert.equal(r.status, 502, v);
    assert.match(r.body.error, /Nothing was left behind/);
    assert.equal(az.boxes.size, 0, v);
    az[k] = was;
  }
  assert.equal((await call("GET", "/api/people")).body.people.length, 1);
});

test("nobody else can use it", async () => {
  const mine = cookie;
  cookie = "";
  for (const [m, p] of [["GET", "/api/people"], ["GET", "/api/people/f1"], ["POST", "/api/people"], ["POST", "/api/people/f1/off"], ["POST", "/api/people/f1/delete"]]) assert.equal((await call(m, p, m === "POST" ? {} : undefined)).status, 401);
  cookie = mine;
});

test("one Chrome at a time: only those not in use, or finished with in this ad, are closed", () => {
  const used = (id) => id === 2 || id === 3;
  assert.deepEqual(toClose([1, 2, 3, 4], 2, [3], used), [1, 3, 4]);
  assert.deepEqual(toClose([1, 2, 3], 1, [], used), []);
});

test("the shared app page: a token instead of a cookie, only from that page; a media key opens media and nothing else", async () => {
  const f = (path, o = {}) => fetch(base + path, { ...o, headers: { "x-ugc": "1", ...o.headers } });
  const own = { origin: "https://app.test" };
  const pre = await f("/api/login", { method: "OPTIONS", headers: { ...own, "access-control-request-method": "POST" } });
  assert.deepEqual([pre.status, pre.headers.get("access-control-allow-origin")], [204, "https://app.test"]);
  for (const origin of ["https://evil.test", "https://app.test.evil.test", "null"]) assert.equal((await f("/api/me", { headers: { origin } })).headers.get("access-control-allow-origin"), null);
  const r = await f("/api/login", { method: "POST", headers: own, body: JSON.stringify({ login: out.match(/ID: (.+)/)[1], password: out.match(/Password: (.+)/)[1], token: true }) });
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://app.test");
  const { token, media } = await r.json(), bearer = { authorization: "Bearer " + token };
  assert.equal((await f("/api/me", { headers: bearer })).status, 200);
  assert.ok(!JSON.stringify(app.db.prepare("SELECT * FROM sessions").all()).includes(media), "the key itself is not kept");
  assert.equal((await f("/media/uploads/x?k=" + media)).status, 404, "signed in, no such picture");
  assert.equal((await f("/media/uploads/x?k=" + token)).status, 401);
  assert.equal((await f("/api/me?k=" + media)).status, 401);
  assert.equal((await f("/api/me", { headers: { authorization: "Bearer " + media } })).status, 401);
  await f("/api/logout", { method: "POST", headers: bearer });
  assert.deepEqual([(await f("/api/me", { headers: bearer })).status, (await f("/media/uploads/x?k=" + media)).status], [401, 401]);
});
