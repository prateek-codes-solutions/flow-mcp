#!/usr/bin/env node
// UGC Ad Maker Cloud: the HTTP server on 127.0.0.1 (Caddy in front adds HTTPS). Serves the PWA (studio/cloud/), the JSON
// API of docs/cloud-plan.md, session-checked media, and B's routes from routes-ext.ts.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inside, readBody, sendFile } from "../server.js";
import { errText, levels, probe, runAgy, type Log, type Media } from "../ugc-pipeline.js";
import { Accounts, type MakeWorker } from "./accounts.js";
import { addPerson, disableUser, newPassword, signInWith, RateLimit, SESSION_MS, acceptInvite, clientIp, cookieHeader, endSession, mediaKey, ownsBrand, sessionToken, sessionUser, userBrands } from "./auth.js";
import { entitlement, redeem, today } from "./codes.js";
import { config as defaultConfig, type Config } from "./config.js";
import { withClaudeBackup } from "./claude-script.js";
import { geminiScripts, geminiWrite } from "./gemini-script.js";
import { Friends } from "./friends.js";
import { all, one, openDb, run, type Db } from "./db.js";
import { JOB_ID, Jobs, UPLOAD_ID, type CloudAgy } from "./jobs.js";
import { HttpError, type CloudExt, type Handler, type HandlerCtx, type User } from "./types.js";

const STATIC_DIR = fileURLToPath(new URL("../../studio/cloud/", import.meta.url));
const MAX_UPLOAD = 20 * 1024 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

// Sniffed from the bytes (the desktop app's rule): phones label photos unreliably, so the browser's type is not trusted.
const IMAGE_TYPES: { ext: string; magic: (b: Buffer) => boolean }[] = [
  { ext: ".jpg", magic: (b) => b[0] === 0xff && b[1] === 0xd8 },
  { ext: ".png", magic: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  { ext: ".webp", magic: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

const json = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
};

export interface AppOptions {
  config?: Config;
  ext?: CloudExt;
  makeWorker?: MakeWorker;
  azure?: typeof fetch; // tests
  agy?: CloudAgy;
  media?: Media;
  staticDir?: string;
}

interface Route {
  method: string;
  path: RegExp;
  h: Handler;
}

export interface App {
  server: Server;
  db: Db;
  accounts: Accounts;
  jobs: Jobs;
  config: Config;
  close(): void;
}

export async function createApp(o: AppOptions = {}): Promise<App> {
  const config = o.config ?? defaultConfig;
  mkdirSync(config.home, { recursive: true });
  const serverLog = join(config.home, "server.log");
  const log: Log = (msg) => {
    try {
      appendFileSync(serverLog, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // Logging must never break a request.
    }
  };
  const ext = o.ext ?? (await import("./routes-ext.js")).ext;
  const db = openDb(join(config.home, "db.sqlite"));
  const accounts = new Accounts(db, config, ext, log, o.makeWorker);
  const jobs = new Jobs({ db, config, accounts, ext, log, agy: o.agy ?? ((args, cwd, env) => (geminiScripts() ? withClaudeBackup((a, d) => geminiWrite(a, d, log), log)(args, cwd) : runAgy(args, cwd, log, env))), media: o.media ?? { probe, levels } });
  const limits = new RateLimit();
  const STATIC = o.staticDir ?? STATIC_DIR;
  // sw.js is served with VERSION set to a hash of the whole app folder, taken at start-up: every release that changes a
  // file gets a new service worker and a fresh shell cache, with nobody bumping a number by hand.
  const shellHash = (() => {
    const h = createHash("sha256");
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const f = join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else if (e.isFile()) h.update(f.slice(resolve(STATIC).length)).update(readFileSync(f));
      }
    };
    walk(resolve(STATIC));
    return h.digest("hex").slice(0, 12);
  })();

  const routes: Route[] = [];
  const add = (method: string, path: RegExp, h: Handler) => routes.push({ method, path, h });
  const brandOf = (user: User, raw: string) => {
    const id = Number(raw);
    if (!ownsBrand(db, user.id, id)) throw new HttpError(404, "That brand was not found.");
    return id;
  };
  const accountOf = (user: User, raw: string) => {
    const a = accounts.forUser(user.id, Number(raw));
    if (!a) throw new HttpError(404, "That account was not found.");
    return a;
  };

  const rights = (user: User) => ({ ...entitlement(db, user.id), today: today(db, user.id, config.adsPerDay) });
  // Everything that changes while an ad is made, in one answer: the ad, its brand's accounts (credits), the ads left.
  const live = (user: User, job: ReturnType<Jobs["get"]>) => ({ job, accounts: accounts.list(job.brandId), entitlement: rights(user) });
  // Every script is a run of the owner's Antigravity, and scripts cost the user nothing.
  const scriptLimit = (user: User) => {
    if (!limits.hit(`script:${user.id}`, 20, 3_600_000)) throw new HttpError(429, "That is a lot of scripts in one hour. Please wait a while and try again.");
  };
  const label = (v: unknown) => {
    if (typeof v !== "string" || !v.trim()) throw new HttpError(400, "Please give the account a name.");
    if (v.trim().length > 100) throw new HttpError(400, "That name is too long (at most 100 characters).");
    return v.trim();
  };

  add("POST", /^\/api\/logout$/, ({ req, res }) => {
    endSession(db, sessionToken(req));
    res.setHeader("set-cookie", cookieHeader(req, "", 0));
    json(res, 200, {});
  });
  add("GET", /^\/api\/me$/, async ({ user, json }) => {
    let agy: { signedIn: boolean; email: string | null; shared?: boolean } = { signedIn: false, email: null };
    try {
      agy = await ext.agyStatus(user.id);
    } catch (e) {
      log(`agyStatus: ${errText(e)}`);
    }
    json(200, { user, brands: userBrands(db, user.id), entitlement: rights(user), agy });
  });
  // ---------- the owner's page: people, their IDs and passwords ----------
  const admin = (method: string, path: RegExp, h: Handler) =>
    add(method, path, (ctx) => {
      if (!ctx.user.admin) throw new HttpError(404, "Not found.");
      return h(ctx);
    });
  const personOf = (raw: string) => {
    const p = one(db, "SELECT id, name, login, admin, disabled FROM users WHERE id = ?", Number(raw));
    if (!p) throw new HttpError(404, "That person was not found.");
    return p;
  };
  const people = () =>
    all(db, "SELECT u.*, (SELECT COUNT(*) FROM jobs j WHERE j.user_id = u.id AND j.status = 'done') AS made FROM users u ORDER BY u.id").map((u) => ({
      id: Number(u.id),
      name: String(u.name),
      login: u.login ?? null,
      admin: Boolean(u.admin),
      off: Boolean(u.disabled),
      made: Number(u.made),
      today: today(db, Number(u.id), config.adsPerDay),
    }));
  // With friends set, everyone the owner adds gets a container of their own; their ids here start with "f".
  const friends = config.friends ? new Friends(db, config.friends, log, o.azure, undefined, undefined, config.appUrl) : null;
  const everyone = async () => [
    ...people().filter((p) => p.login || !friends),
    ...((await friends?.list()) ?? []).map((f) => ({ id: `f${f.id}`, name: f.name, login: f.login, admin: false, off: f.off, own: true, awake: f.awake, url: f.url })),
  ];
  const theirs = (path: string, method: string, h: (id: number, f: Friends) => Promise<object>) =>
    admin(method, new RegExp(`^/api/people/f(\\d+)${path}$`), async ({ params, json }) => {
      if (!friends) throw new HttpError(404, "That person was not found.");
      const out = await h(Number(params[0]), friends);
      json(200, method === "GET" ? out : { ...out, people: await everyone() });
    });
  theirs("", "GET", (id, f) => f.usage(id));
  theirs("/password", "POST", (id, f) => f.password(id));
  theirs("/on", "POST", async (id, f) => (await f.turn(id, true), {}));
  theirs("/off", "POST", async (id, f) => (await f.turn(id, false), {}));
  theirs("/delete", "POST", async (id, f) => (await f.remove(id), {}));
  admin("GET", /^\/api\/people$/, async ({ json }) => json(200, { people: await everyone(), own: Boolean(friends) }));
  admin("POST", /^\/api\/people$/, async ({ body, json }) => {
    const { name } = await body();
    if (typeof name !== "string" || !name.trim() || name.trim().length > 40) throw new HttpError(400, "Please type a name (at most 40 letters).");
    if (friends) return json(200, { ...(await friends.add(name.trim())), people: await everyone() });
    const made = addPerson(db, name.trim());
    log(`user ${made.id} added on the owner's page`);
    json(200, { ...made, people: people() });
  });
  admin("POST", /^\/api\/people\/(\d+)\/password$/, async ({ req, user, params, json }) => {
    const id = Number(personOf(params[0]).id);
    json(200, { ...newPassword(db, id, id === user.id ? sessionToken(req) : null), people: await everyone() });
  });
  admin("POST", /^\/api\/people\/(\d+)\/(on|off)$/, async ({ user, params, json }) => {
    const id = Number(personOf(params[0]).id);
    if (id === user.id) throw new HttpError(400, "You can't turn yourself off.");
    if (params[1] === "off") disableUser(db, id);
    else run(db, "UPDATE users SET disabled = 0 WHERE id = ?", id);
    json(200, { people: await everyone() });
  });
  add("POST", /^\/api\/codes\/redeem$/, async ({ req, user, body, json }) => {
    if (!limits.hit(`redeem-user:${user.id}`, 5, 60_000) || !limits.hit(`redeem-ip:${clientIp(req)}`, 20, 86_400_000))
      throw new HttpError(429, "Too many tries. Wait a minute and try again.");
    const { code } = await body();
    redeem(db, user.id, String(code ?? ""));
    json(200, { entitlement: rights(user) });
  });
  add("GET", /^\/api\/brands\/(\d+)\/accounts$/, ({ user, params, json }) => json(200, { accounts: accounts.list(brandOf(user, params[0])) }));
  add("POST", /^\/api\/brands\/(\d+)\/accounts$/, async ({ user, params, body, json }) => {
    const brand = brandOf(user, params[0]);
    json(200, { account: accounts.add(brand, label((await body()).label)) });
  });
  add("POST", /^\/api\/accounts\/(\d+)\/rename$/, async ({ user, params, body, json }) => json(200, { account: accounts.rename(accountOf(user, params[0]).id, label((await body()).label)) }));
  add("DELETE", /^\/api\/accounts\/(\d+)$/, ({ user, params, json }) => {
    accounts.remove(accountOf(user, params[0]).id);
    json(200, {});
  });
  add("POST", /^\/api\/accounts\/(\d+)\/check$/, async ({ user, params, json }) => {
    const { id } = accountOf(user, params[0]);
    await accounts.check(id);
    await accounts.settled(id);
    json(200, { account: accounts.get(id) });
  });
  add("POST", /^\/api\/upload$/, async ({ req, res, user }) => {
    const kind = new URL(req.url ?? "/", "http://x").searchParams.get("kind");
    if (kind !== "product" && kind !== "model") throw new HttpError(400, "Unknown photo type.");
    const tooBig = "That photo is too big (more than 20 MB). Please use a smaller one.";
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_UPLOAD) {
      // Drained first (when not absurd), so the phone gets the message instead of a reset connection mid-upload.
      res.setHeader("connection", "close");
      if (declared <= 3 * MAX_UPLOAD) await new Promise((ok) => req.on("end", ok).on("error", ok).resume());
      throw new HttpError(413, tooBig);
    }
    let body: Buffer;
    try {
      body = await readBody(req, MAX_UPLOAD);
    } catch {
      throw new HttpError(413, tooBig);
    }
    const type = IMAGE_TYPES.find((t) => body.length > 12 && t.magic(body));
    if (!type) throw new HttpError(415, "Please use a JPG, PNG or WEBP photo. (iPhone HEIC photos are not supported: take a screenshot of the photo, or save it as JPG.)");
    const id = `${kind}-${randomBytes(12).toString("hex")}${type.ext}`;
    const dir = join(config.home, "uploads", String(user.id));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id), body);
    log(`upload user ${user.id}: ${id} (${body.length} bytes)`);
    json(res, 200, { path: id, url: `/media/uploads/${id}` });
  });
  add("POST", /^\/api\/jobs$/, async ({ user, body, json }) => {
    scriptLimit(user);
    json(200, live(user, await jobs.create(user, await body())));
  });
  add("GET", /^\/api\/jobs$/, ({ user, json }) => json(200, { jobs: jobs.list(user) }));
  add("GET", /^\/api\/jobs\/([^/]+)$/, ({ user, params, json }) => json(200, live(user, jobs.get(user, params[0]))));
  add("POST", /^\/api\/jobs\/([^/]+)\/confirm$/, ({ user, params, json }) => json(200, live(user, jobs.confirm(user, params[0]))));
  add("POST", /^\/api\/jobs\/([^/]+)\/script$/, async ({ user, params, body, json }) => json(200, live(user, jobs.editScript(user, params[0], (await body()).lines))));
  add("POST", /^\/api\/jobs\/([^/]+)\/rewrite$/, ({ user, params, json }) => {
    jobs.get(user, params[0]);
    scriptLimit(user);
    json(200, live(user, jobs.rewrite(user, params[0])));
  });
  add("POST", /^\/api\/jobs\/([^/]+)\/cancel$/, ({ user, params, json }) => json(200, live(user, jobs.cancel(user, params[0]))));
  // Media: the path is only ever an id matched by a strict pattern and looked up under the session user's own folder.
  add("GET", /^\/media\/uploads\/([^/]+)$/, ({ req, res, user, params }) => {
    const file = join(config.home, "uploads", String(user.id), params[0]);
    if (!UPLOAD_ID.test(params[0]) || !existsSync(file)) throw new HttpError(404, "That file was not found.");
    res.setHeader("cache-control", "private, no-store");
    sendFile(req, res, file);
  });
  add("GET", /^\/media\/jobs\/([^/]+)\/final\.mp4$/, ({ req, res, user, params }) => {
    const id = params[0];
    const job = JOB_ID.test(id) ? jobs.get(user, id) : null; // 404 for anyone else's job
    const file = join(jobs.dir(id), "final.mp4");
    if (!job || job.status !== "done" || !existsSync(file)) throw new HttpError(404, "That video was not found.");
    // The download attribute of a link is ignored across sites; this header does the same.
    if (/[?&]save=1/.test(req.url ?? "")) res.setHeader("content-disposition", `attachment; filename="ugc-ad-${id.slice(0, 6)}.mp4"`);
    res.setHeader("cache-control", "private, no-store");
    sendFile(req, res, file);
  });

  // B's ext needs registerRoutes before agyEnv/agyStatus/ensureChrome work; nothing calls those before a request comes in.
  const extStart = routes.length;
  ext.registerRoutes({ get: (p, h) => add("GET", p, h), post: (p, h) => add("POST", p, h) }, { db, config, accounts });
  log(`${routes.length - extStart} extension routes mounted`);

  const serveStatic = (req: IncomingMessage, res: ServerResponse, path: string) => {
    let rel: string;
    try {
      rel = decodeURIComponent(path === "/" ? "/index.html" : path);
    } catch {
      return json(res, 400, { error: "Bad address." });
    }
    const file = resolve(STATIC, `.${rel}`);
    if (rel.includes("\0") || !inside(file, STATIC) || !existsSync(file) || !statSync(file).isFile()) {
      if (path === "/") {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        return res.end("The app page (studio/cloud/index.html) is missing on the server.");
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      return res.end("Not found.");
    }
    const name = file.slice(resolve(STATIC).length + 1).replace(/\\/g, "/");
    res.writeHead(200, {
      "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": name === "index.html" || name === "sw.js" ? "no-cache" : "public, max-age=300",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    });
    const body = name === "sw.js" ? readFileSync(file, "utf8").replace(/const VERSION = "[^"]*"/, `const VERSION = "ugc-shell-${shellHash}"`) : readFileSync(file);
    res.end(req.method === "HEAD" ? undefined : body);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (method === "GET" && path === "/api/health") return json(res, 200, { name: "ugc-cloud", ok: true });
    const api = path.startsWith("/api/") || path.startsWith("/media/");
    if (!api) return method === "GET" || method === "HEAD" ? serveStatic(req, res, path) : json(res, 405, { error: "Not allowed." });
    // The CSRF guard: a cross-site form or image can never send a custom header.
    if (method !== "GET" && method !== "HEAD" && req.headers["x-ugc"] !== "1") return json(res, 403, { error: "This request was blocked. Reload the page and try again." });

    if (method === "POST" && path === "/api/invite/accept") {
      if (!limits.hit(`invite:${clientIp(req)}`, 20, 15 * 60_000)) throw new HttpError(429, "Too many tries. Wait a few minutes and try again.");
      const { token } = await readJson(req);
      const ok = acceptInvite(db, String(token ?? ""));
      if (!ok) throw new HttpError(400, "This invite link is not valid any more. Ask for a new one.");
      log(`user ${ok.user.id} accepted an invite`);
      res.setHeader("set-cookie", cookieHeader(req, ok.session, SESSION_MS));
      return json(res, 200, { user: ok.user });
    }

    // The shared app page asks the owner's server which container an ID lives in. It wakes nobody.
    if (method === "POST" && path === "/api/where" && config.appUrl) {
      const { login } = await readJson(req);
      if (typeof login !== "string" || !login.trim() || login.length > 60) throw new HttpError(400, "Please type your ID and password.");
      if (!limits.hit(`where:${clientIp(req)}`, 30, 15 * 60_000)) throw new HttpError(429, "Too many tries. Wait 15 minutes and try again.");
      const id = login.trim().toLowerCase();
      const at = one(db, "SELECT disabled AS off, ? AS url FROM users WHERE login = ? UNION ALL SELECT off, url FROM friends WHERE login = ?", config.publicUrl, id, id);
      if (!at) throw new HttpError(400, "That ID or password is not right. Please check both.");
      if (at.off) throw new HttpError(403, "This ID is turned off. Ask the person who gave it to you.");
      return json(res, 200, { url: at.url });
    }

    if (method === "POST" && path === "/api/login") {
      const { login, password, token } = await readJson(req);
      if (typeof login !== "string" || typeof password !== "string" || !login.trim() || !password || login.length > 60 || password.length > 100) throw new HttpError(400, "Please type your ID and password.");
      if (!limits.hit(`login-ip:${clientIp(req)}`, 30, 15 * 60_000) || !limits.hit(`login-id:${login.trim().toLowerCase()}`, 10, 15 * 60_000)) throw new HttpError(429, "Too many tries. Wait 15 minutes and try again.");
      const ok = signInWith(db, login, password);
      if (ok === "wrong") throw new HttpError(400, "That ID or password is not right. Please check both.");
      if (ok === "off") throw new HttpError(403, "This ID is turned off. Ask the person who gave it to you.");
      log(`user ${ok.userId} signed in`);
      if (token === true) return json(res, 200, { token: ok.session, media: mediaKey(ok.session) });
      res.setHeader("set-cookie", cookieHeader(req, ok.session, SESSION_MS));
      return json(res, 200, {});
    }

    const media = method === "GET" && path.startsWith("/media/") ? url.searchParams.get("k") : null;
    const user = media ? sessionUser(db, media, "media_hash") : sessionUser(db, sessionToken(req));
    if (!user) return json(res, 401, { error: "You are signed out. Please sign in again." });
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = path.match(r.path);
      if (!m) continue;
      let read = false;
      const ctx: HandlerCtx = {
        req,
        res,
        user,
        params: m.slice(1),
        db,
        json: (status, obj) => json(res, status, obj),
        body: () => {
          if (read) throw new Error("The body was already read.");
          read = true;
          return readJson(req);
        },
      };
      return await r.h(ctx);
    }
    json(res, 404, { error: "Not found." });
  };

  const server = createServer((req, res) => {
    if (config.appUrl && req.headers.origin === config.appUrl) {
      res.setHeader("access-control-allow-origin", config.appUrl);
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": "authorization, content-type, x-ugc", "access-control-max-age": "7200" });
        return res.end();
      }
    }
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (!(e instanceof HttpError)) log(`http error ${req.method} ${req.url?.replace(/([?&]k=)[^&]+/, "$1...")}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      if (!res.headersSent) json(res, status, { error: e instanceof HttpError ? e.message : "Something went wrong on the server. Try again in a minute." });
      else res.end();
    });
  });

  // Keep-awake lease for hosts that pause idle machines: run only while a job is working.
  const keepalive = config.keepalive
    ? setInterval(() => {
        if (!jobs.working) return;
        const [cmd, ...args] = config.keepalive!;
        execFile(cmd, args, { timeout: 30_000, windowsHide: true }, (e) => e && log(`keepalive command failed: ${errText(e)}`));
      }, 60_000)
    : null;
  keepalive?.unref();

  return {
    server,
    db,
    accounts,
    jobs,
    config,
    close() {
      if (keepalive) clearInterval(keepalive);
      server.close();
      server.closeAllConnections();
      accounts.closeAll();
      db.close();
    },
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = (await readBody(req, 64 * 1024)).toString() || "{}";
  } catch {
    throw new HttpError(413, "The request was too big.");
  }
  try {
    const v = JSON.parse(raw) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, "The request was not understood. Reload the page and try again.");
}

async function main() {
  const app = await createApp();
  const { port, host, home } = app.config;
  const failed = await new Promise<Error | null>((ok) => {
    app.server.once("error", ok);
    app.server.listen(port, host, () => ok(null));
  });
  if (failed) {
    console.error(`UGC Ad Maker Cloud could not start on ${host}:${port}: ${failed.message}`);
    process.exit(1);
  }
  const note = (what: string, e: unknown) => {
    const line = `${new Date().toISOString()} ${what}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`;
    console.error(line);
    appendFileSync(join(home, "server.log"), line);
  };
  process.on("unhandledRejection", (e) => note("unhandled rejection (still running)", e));
  process.on("uncaughtException", (e) => {
    note("CRASH", e);
    process.exit(1); // the start file or systemd starts it again
  });
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    app.accounts.closeAll();
  };
  process.on("exit", shutdown);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(sig, () => {
      shutdown();
      process.exit(0);
    });
  appendFileSync(join(home, "server.log"), `${new Date().toISOString()} started on 127.0.0.1:${port}\n`);
  console.log(`UGC Ad Maker Cloud is running on http://127.0.0.1:${port} (home ${home})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
