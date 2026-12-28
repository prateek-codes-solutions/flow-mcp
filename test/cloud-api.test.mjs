// UGC Ad Maker Cloud: HTTP API - invites and sessions, the CSRF header, isolation between users, codes, uploads, media.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PNG, account, brandFor, fakeExt, scratch, signIn, startApp } from "./cloud-fixtures.mjs";

const { createCodes, generateCode, normalizeCode, displayCode } = await import("../dist/cloud/codes.js");
const { createUser, createInvite } = await import("../dist/cloud/auth.js");

const apps = [];
after(() => {
  for (const t of apps) t.app.close();
  rmSync(scratch, { recursive: true, force: true });
});
const start = async (o) => {
  const t = await startApp(o);
  apps.push(t);
  return t;
};

// A raw request, so a path is sent exactly as written (fetch would normalise "..").
const raw = (base, path, headers = {}) =>
  new Promise((ok, fail) => {
    const u = new URL(base);
    const req = request({ host: u.hostname, port: u.port, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end();
  });

describe("invites and sessions", () => {
  test("an invite signs in once; the cookie is HttpOnly, SameSite=Strict, 180 days, not Secure on 127.0.0.1", async () => {
    const t = await start();
    const me = await signIn(t, "Asha");
    assert.match(me.setCookie, /^ugc_s=[\w-]{40,}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=15552000$/);
    const r = await me.call("GET", "/api/me");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.user, { id: me.id, name: "Asha" });
    assert.partialDeepStrictEqual(r.body.entitlement, { adsLeft: 0, until: 0, today: { used: 0, limit: 2, left: 2 } });
    assert.deepEqual(r.body.agy, { signedIn: true, email: "friend@example.com" });
    assert.deepEqual(r.body.brands, []);
  });

  test("Secure is set behind a public host; a used, unknown or disabled invite fails; no cookie is 401", async () => {
    const t = await start();
    const id = createUser(t.app.db, "Ravi");
    const token = createInvite(t.app.db, id);
    const accept = (tok) => fetch(`${t.base}/api/invite/accept`, { method: "POST", headers: { "x-ugc": "1" }, body: JSON.stringify({ token: tok }) });
    // fetch cannot set Host, so this one goes through node:http, as Caddy's proxied request would.
    const first = await new Promise((ok, fail) => {
      const u = new URL(t.base);
      const req = request({ host: u.hostname, port: u.port, path: "/api/invite/accept", method: "POST", headers: { host: "ugc.example.com", "x-ugc": "1" } }, (res) => {
        res.resume();
        res.on("end", () => ok(res));
      });
      req.on("error", fail);
      req.end(JSON.stringify({ token }));
    });
    assert.equal(first.statusCode, 200);
    assert.match(first.headers["set-cookie"][0], /; HttpOnly; Secure; SameSite=Strict;/);
    const again = await accept(token);
    assert.equal(again.status, 400);
    assert.match((await again.json()).error, /not valid any more/);
    assert.equal((await accept("x".repeat(43))).status, 400);
    const id2 = createUser(t.app.db, "Gone");
    const tok2 = createInvite(t.app.db, id2);
    t.app.db.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(id2);
    assert.equal((await accept(tok2)).status, 400);
    const anon = await fetch(`${t.base}/api/me`);
    assert.equal(anon.status, 401);
    assert.match((await anon.json()).error, /signed out/);
  });

  test("logout ends the session", async () => {
    const t = await start();
    const me = await signIn(t);
    assert.equal((await me.call("POST", "/api/logout")).status, 200);
    assert.equal((await me.call("GET", "/api/me")).status, 401);
  });

  test("a disabled user's session stops working", async () => {
    const t = await start();
    const me = await signIn(t);
    t.app.db.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(me.id);
    assert.equal((await me.call("GET", "/api/me")).status, 401);
  });
});

describe("CSRF guard", () => {
  test("every non-GET without x-ugc: 1 is 403, even with a valid session", async () => {
    const t = await start();
    const me = await signIn(t);
    for (const [method, path] of [["POST", "/api/logout"], ["POST", "/api/invite/accept"], ["POST", "/api/codes/redeem"], ["DELETE", "/api/accounts/1"], ["POST", "/api/jobs"]]) {
      const r = await fetch(`${t.base}${path}`, { method, headers: { cookie: me.cookie, "content-type": "application/json" }, body: method === "DELETE" ? undefined : "{}" });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    assert.equal((await me.call("GET", "/api/me")).status, 200, "the session still works");
  });
});

describe("isolation between users", () => {
  test("another user's brand, accounts, jobs and files are 404", async () => {
    const t = await start();
    const a = await signIn(t, "A");
    const b = await signIn(t, "B");
    const brand = brandFor(t, a.id);
    const acct = account(t, brand, "a@gmail.com");
    const up = await a.call("POST", "/api/upload?kind=product", PNG);
    assert.equal(up.status, 200);
    t.app.db
      .prepare("INSERT INTO jobs(id, user_id, brand_id, status, phase, input, result, created, updated) VALUES (?, ?, ?, 'done', 'done', ?, ?, ?, ?)")
      .run("AAAAAAAAAAAAAAAA", a.id, brand, JSON.stringify({ length: 16 }), JSON.stringify({ seconds: 3 }), Date.now(), Date.now());
    mkdirSync(join(t.home, "jobs", "AAAAAAAAAAAAAAAA"), { recursive: true });
    writeFileSync(join(t.home, "jobs", "AAAAAAAAAAAAAAAA", "final.mp4"), "video");

    assert.equal((await a.call("GET", `/api/brands/${brand}/accounts`)).body.accounts[0].label, "a@gmail.com");
    assert.equal((await a.call("GET", "/api/jobs/AAAAAAAAAAAAAAAA")).status, 200);
    assert.equal((await a.call("GET", "/media/jobs/AAAAAAAAAAAAAAAA/final.mp4")).status, 200);
    assert.equal((await a.call("GET", up.body.url)).status, 200);
    assert.deepEqual((await b.call("GET", "/api/me")).body.brands, []);
    for (const [method, path, body] of [
      ["GET", `/api/brands/${brand}/accounts`],
      ["POST", `/api/brands/${brand}/accounts`, { label: "x" }],
      ["DELETE", `/api/accounts/${acct}`],
      ["POST", `/api/accounts/${acct}/check`],
      ["GET", "/api/jobs/AAAAAAAAAAAAAAAA"],
      ["POST", "/api/jobs/AAAAAAAAAAAAAAAA/confirm"],
      ["POST", "/api/jobs/AAAAAAAAAAAAAAAA/cancel"],
      ["GET", "/media/jobs/AAAAAAAAAAAAAAAA/final.mp4"],
      ["GET", up.body.url],
      ["POST", "/api/jobs", { brandId: brand }],
    ])
      assert.equal((await b.call(method, path, body)).status, 404, `${method} ${path}`);
    assert.deepEqual((await b.call("GET", "/api/jobs")).body.jobs, []);
    assert.equal(t.app.accounts.get(acct).label, "a@gmail.com", "B could not delete A's account");
  });

  test("ext routes are mounted after A's and only reached with a session", async () => {
    const t = await start();
    assert.equal((await fetch(`${t.base}/api/agy/status`)).status, 401);
    const me = await signIn(t);
    assert.deepEqual((await me.call("GET", "/api/agy/status")).body, { ext: true, user: me.id });
  });
});

describe("codes", () => {
  test("format: 16 Crockford chars, grouped by 4; matching ignores case, dashes and look-alikes", () => {
    const c = generateCode();
    assert.match(c, /^[0-9A-HJKMNP-TV-Z]{16}$/);
    assert.match(displayCode(c), /^(\w{4}-){3}\w{4}$/);
    assert.equal(normalizeCode(" abcd-efgh ijkm-nopq "), "ABCDEFGH1JKMN0PQ");
    assert.notEqual(generateCode(), generateCode());
  });

  test("redeem: ads add up, days extend, once only, expired refused", async () => {
    const t = await start();
    const me = await signIn(t);
    const [ads] = createCodes(t.app.db, { kind: "ads", amount: 3, count: 1, expires: null, note: null });
    const r = await me.call("POST", "/api/codes/redeem", { code: ads.toLowerCase().replace(/-/g, "") });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.partialDeepStrictEqual(r.body.entitlement, { adsLeft: 3, until: 0, today: { used: 0, limit: 2, left: 2 } });
    const twice = await me.call("POST", "/api/codes/redeem", { code: ads });
    assert.equal(twice.status, 400);
    assert.match(twice.body.error, /already used/);
    const [days] = createCodes(t.app.db, { kind: "days", amount: 2, count: 1, expires: null, note: "trial" });
    const d = (await me.call("POST", "/api/codes/redeem", { code: days })).body.entitlement;
    assert.equal(d.adsLeft, 3);
    assert.ok(Math.abs(d.until - (Date.now() + 2 * 86_400_000)) < 60_000);
    const [old] = createCodes(t.app.db, { kind: "ads", amount: 1, count: 1, expires: Date.now() - 1, note: null });
    assert.equal((await me.call("POST", "/api/codes/redeem", { code: old })).status, 400);
    const other = await signIn(t, "Other");
    assert.equal((await other.call("POST", "/api/codes/redeem", { code: ads })).status, 400, "a used code is used for everyone");
    assert.match((await other.call("POST", "/api/codes/redeem", { code: "short" })).body.error, /does not look right/);
  });

  test("5 tries a minute per user, then 429", async () => {
    const t = await start();
    const me = await signIn(t);
    for (let i = 0; i < 5; i++) assert.equal((await me.call("POST", "/api/codes/redeem", { code: "AAAA-AAAA-AAAA-AAAA" })).status, 400);
    const r = await me.call("POST", "/api/codes/redeem", { code: "AAAA-AAAA-AAAA-AAAA" });
    assert.equal(r.status, 429);
    assert.match(r.body.error, /Too many tries/);
  });
});

describe("uploads and media", () => {
  test("type is sniffed from the bytes; only JPG, PNG, WEBP; per-user opaque ids", async () => {
    const t = await start();
    const me = await signIn(t);
    const png = await me.call("POST", "/api/upload?kind=model", PNG, { "content-type": "application/octet-stream" });
    assert.equal(png.status, 200);
    assert.match(png.body.path, /^model-[0-9a-f]{24}\.png$/);
    assert.equal(png.body.url, `/media/uploads/${png.body.path}`);
    const jpg = await me.call("POST", "/api/upload?kind=product", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(100)]));
    assert.match(jpg.body.path, /^product-[0-9a-f]{24}\.jpg$/);
    const webp = await me.call("POST", "/api/upload?kind=product", Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBPVP8 "), Buffer.alloc(50)]));
    assert.match(webp.body.path, /\.webp$/);
    const heic = await me.call("POST", "/api/upload?kind=product", Buffer.concat([Buffer.from("\0\0\0\x18ftypheic"), Buffer.alloc(50)]), { "content-type": "image/jpeg" });
    assert.equal(heic.status, 415);
    assert.match(heic.body.error, /JPG, PNG or WEBP/);
    assert.equal((await me.call("POST", "/api/upload?kind=../../x", PNG)).status, 400);
    const got = await me.call("GET", png.body.url);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.deepEqual(got.body, PNG);
  });

  test("over 20 MB is 413", async () => {
    const t = await start();
    const me = await signIn(t);
    const r = await me.call("POST", "/api/upload?kind=product", Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024)]));
    assert.equal(r.status, 413);
    assert.match(r.body.error, /too big/);
  });

  test("Range requests on media", async () => {
    const t = await start();
    const me = await signIn(t);
    const up = await me.call("POST", "/api/upload?kind=product", PNG);
    const r = await me.call("GET", up.body.url, undefined, { range: "bytes=10-19" });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), `bytes 10-19/${PNG.length}`);
    assert.deepEqual(r.body, PNG.subarray(10, 20));
  });

  test("no path from the user ever reaches the disk: traversal is 404 or 400", async () => {
    const t = await start();
    const me = await signIn(t);
    const brand = brandFor(t, me.id);
    for (const p of ["/media/uploads/..%2f..%2fdb.sqlite", "/media/uploads/..%5c..%5cdb.sqlite", "/media/uploads/%2e%2e/%2e%2e/db.sqlite", "/media/jobs/..%2f..%2fdb.sqlite/final.mp4", "/media/uploads/product-000000000000000000000000.png"])
      assert.equal((await raw(t.base, p, { cookie: me.cookie })).status, 404, p);
    for (const p of ["/..%2f..%2fpackage.json", "/%2e%2e/%2e%2e/package.json", "/..\\..\\package.json"]) assert.equal((await raw(t.base, p)).status, 404, p);
    const job = await me.call("POST", "/api/jobs", {
      brandId: brand,
      length: 16,
      resolution: "360p",
      language: "English",
      productName: "X",
      productDescription: "Y",
      speech: "Z",
      productPhoto: "../../db.sqlite",
      modelPhoto: "../../db.sqlite",
    });
    assert.equal(job.status, 400);
    assert.match(job.body.error, /upload the product photo again/);
  });
});

describe("static app shell", () => {
  test("content types, no-cache for index.html and sw.js, nothing outside the folder", async () => {
    const dir = join(scratch, "static");
    mkdirSync(dir, { recursive: true });
    for (const f of ["index.html", "app.js", "manifest.webmanifest", "app.css"]) writeFileSync(join(dir, f), f);
    writeFileSync(join(dir, "sw.js"), 'const VERSION = "ugc-shell-v1";\nself.x = VERSION;\n');
    const t = await start({ staticDir: dir });
    const get = (p) => fetch(`${t.base}${p}`);
    const index = await get("/");
    assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(index.headers.get("cache-control"), "no-cache");
    assert.equal(await index.text(), "index.html");
    const sw = await get("/sw.js");
    assert.equal(sw.headers.get("cache-control"), "no-cache");
    assert.match(await sw.text(), /^const VERSION = "ugc-shell-[0-9a-f]{12}";\nself\.x = VERSION;\n$/, "VERSION is the app folder's hash");
    assert.equal((await get("/app.js")).headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal((await get("/app.js")).headers.get("cache-control"), "public, max-age=300");
    assert.equal((await get("/manifest.webmanifest")).headers.get("content-type"), "application/manifest+json");
    assert.equal((await get("/missing.js")).status, 404);
    assert.deepEqual(await (await get("/api/health")).json(), { name: "ugc-cloud", ok: true });
  });

  test("ext stub default is replaceable: the server runs with any CloudExt", async () => {
    const t = await start({ ext: fakeExt({ agyStatus: async () => { throw new Error("not implemented"); } }) });
    const me = await signIn(t);
    assert.deepEqual((await me.call("GET", "/api/me")).body.agy, { signedIn: false, email: null });
  });
});
