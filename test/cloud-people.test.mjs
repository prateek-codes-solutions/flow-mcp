// UGC Ad Maker Cloud: IDs and passwords, and the owner's page that makes them.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { scratch, signIn, startApp } from "./cloud-fixtures.mjs";

const { admin } = await import("../dist/cloud/admin.js");
const { NO_END } = await import("../dist/cloud/auth.js");

const t = await startApp();
after(() => { t.app.close(); rmSync(scratch, { recursive: true, force: true }); });

const post = (path, body, cookie = "", ip = "9.9.9.9") => fetch(t.base + path, { method: "POST", headers: { "x-ugc": "1", "content-type": "application/json", "x-forwarded-for": ip, cookie }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] }));
const me = (cookie) => fetch(t.base + "/api/me", { headers: { cookie } }).then(async (r) => ({ status: r.status, body: await r.json() }));
const creds = (text) => ({ login: text.match(/ID: (.+)/)[1], password: text.match(/Password: (.+)/)[1] });

const boss = creds((admin(t.app.db, ["user", "add", "Owner"]), admin(t.app.db, ["user", "admin", "1"])));
const owner = (await post("/api/login", boss)).cookie;

test("the owner makes an ID and password; the friend signs in, with 2 ads a day, no total and their own brand", async () => {
  assert.equal((await me(owner)).body.user.admin, true);
  const a = (await post("/api/people", { name: "Rahul Sharma" }, owner)).body, b = (await post("/api/people", { name: "Rahul Sharma" }, owner)).body;
  assert.match(a.login, /^rahulsharma-\d{4}$/);
  assert.match(a.password, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  assert.notEqual(a.login, b.login);
  const r = await post("/api/login", { login: ` ${a.login.toUpperCase()} `, password: a.password.toUpperCase().replaceAll("-", " ") });
  assert.equal(r.status, 200);
  const ra = (await me(r.cookie)).body, rb = (await me((await post("/api/login", b)).cookie)).body;
  assert.deepEqual(ra.user, { id: a.id, name: "Rahul Sharma", login: a.login });
  assert.partialDeepStrictEqual(ra.entitlement, { until: NO_END, today: { used: 0, limit: 2, left: 2 } });
  assert.equal(ra.brands.length, 1);
  assert.notEqual(ra.brands[0].id, rb.brands[0].id);
  const row = JSON.stringify(t.app.db.prepare("SELECT * FROM users WHERE id = ?").get(a.id));
  assert.ok(!row.includes(a.password) && !row.includes(a.password.replaceAll("-", "")), "the password itself is never stored");
});

test("only the owner can use the owner's page", async () => {
  const friend = await signIn(t, "Friend");
  for (const [m, p] of [["GET", "/api/people"], ["POST", "/api/people"], ["POST", "/api/people/1/password"], ["POST", "/api/people/1/off"], ["POST", `/api/people/${friend.id}/on`]]) assert.equal((await friend.call(m, p, m === "POST" ? { name: "x" } : undefined)).status, 404, p);
  assert.equal((await post("/api/people", { name: "x" })).status, 401);
  assert.equal((await fetch(t.base + "/api/people", { method: "POST", headers: { cookie: owner }, body: '{"name":"x"}' })).status, 403);
  for (const name of ["", " ", "x".repeat(41), 5]) assert.equal((await post("/api/people", { name }, owner)).status, 400);
});

test("a new password stops the old one; turned off means out; the owner stays in", async () => {
  const p = (await post("/api/people", { name: "प्रिया" }, owner)).body;
  assert.match(p.login, /^friend-\d{4}$/);
  const first = (await post("/api/login", p)).cookie;
  const next = (await post(`/api/people/${p.id}/password`, {}, owner)).body;
  assert.equal(next.login, p.login);
  assert.equal((await me(first)).status, 401);
  assert.equal((await post("/api/login", p)).status, 400);
  const second = (await post("/api/login", next)).cookie;
  assert.equal((await post(`/api/people/${p.id}/off`, {}, owner)).status, 200);
  assert.equal((await me(second)).status, 401);
  assert.match((await post("/api/login", next)).body.error, /turned off/);
  assert.match((await post("/api/login", { ...next, password: "wrong" })).body.error, /not right/);
  await post(`/api/people/${p.id}/on`, {}, owner);
  assert.equal((await post("/api/login", next)).status, 200);
  assert.equal((await post("/api/people/1/off", {}, owner)).status, 400);
  assert.equal((await post("/api/people/1/password", {}, owner)).status, 200);
  assert.equal((await me(owner)).status, 200);
});

test("wrong sign-ins look the same for a real and an unknown ID, and are limited", async () => {
  const p = (await post("/api/people", { name: "Lim" }, owner)).body;
  const real = await post("/api/login", { login: p.login, password: "nope" }), none = await post("/api/login", { login: "nobody-1234", password: "nope" });
  assert.deepEqual([real.status, real.body], [none.status, none.body]);
  for (const b of [{}, { login: p.login }, { login: { a: 1 }, password: [] }, { login: p.login, password: "x".repeat(101) }]) assert.equal((await post("/api/login", b)).status, 400);
  assert.equal((await post("/api/login", { login: "Friend", password: "" })).status, 400);
  for (let i = 0; i < 9; i++) await post("/api/login", { login: p.login, password: "nope" }, "", `8.8.8.${i}`);
  assert.equal((await post("/api/login", p, "", "7.7.7.7")).status, 429, "changing the address does not help");
});
