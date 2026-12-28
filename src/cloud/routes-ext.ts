// B's routes, mounted by A's server: remote Google sign-in (/api/signin/*) and each friend's Antigravity sign-in
// (/api/agy/*). A calls ext.registerRoutes once at start-up; agyEnv/agyStatus/ensureChrome need it called first.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import * as agy from "./agy.js";
import * as chrome from "./chrome.js";
import { HttpError, type CloudExt, type Handler } from "./types.js";

type ExtDeps = Parameters<CloudExt["registerRoutes"]>[1];
import { pack, parseInput, sessionFor, startSession, viewSize, type Input } from "./screencast.js";

const HEARTBEAT_MS = 15_000;
let deps: ExtDeps | null = null;

const ready = () => {
  if (!deps) throw new Error("ext.registerRoutes was not called");
  return deps;
};

// Only people who use the account's brand may touch it. Everyone else gets "not found", as for any other user's things.
export function canUseAccount(d: Pick<ExtDeps, "accounts">, userId: number, accountId: number): boolean {
  if (!chrome.validAccountId(accountId)) return false;
  const brand = d.accounts.brandOf(accountId);
  return brand !== null && d.accounts.userCanUseBrand(userId, brand);
}

const NOT_FOUND = { error: "That Google account was not found." };
const NO_SESSION = { error: "The sign-in screen is closed. Tap Sign in to open it again." };
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Turns a thrown error into a plain-English JSON reply.
const safe =
  (h: Handler): Handler =>
  async (ctx) => {
    try {
      await h(ctx);
    } catch (e) {
      if (!ctx.res.headersSent) ctx.json(e instanceof HttpError ? e.status : 500, { error: errText(e) });
      else ctx.res.end();
    }
  };

// Handlers for one account: checks the id and the brand, and hands on the account id.
const forAccount =
  (h: (ctx: Parameters<Handler>[0], accountId: number) => Promise<void> | void): Handler =>
  (ctx) => {
    const id = Number(ctx.params[0]);
    if (!canUseAccount(ready(), ctx.user.id, id)) return ctx.json(404, NOT_FOUND);
    return h(ctx, id);
  };

// The open session for this account, if it belongs to this person.
const mine = (accountId: number, userId: number) => {
  const s = sessionFor(accountId);
  return s && !s.closed && s.userId === userId ? s : null;
};

// One Chrome is about 0.8 GB. On a small machine the others are closed first, unless an ad, a credit reading or a sign-in
// is using them (done: this ad is finished with those for now). Closing keeps them signed in.
export const toClose = (open: number[], id: number, done: number[], used: (id: number) => boolean) => open.filter((x) => x !== id && (done.includes(x) || !used(x)));
async function openChrome(id: number, done: number[] = []): Promise<{ cdpPort: number }> {
  const { config, accounts } = ready();
  if (config.oneChrome) for (const x of toClose(chrome.running(), id, done, (a) => accounts.inUse(a) || sessionFor(a)?.closed === false)) await chrome.stop(x);
  return chrome.ensureChrome(config, id);
}

export const ext: CloudExt = {
  registerRoutes(r, d) {
    deps = d;

    r.post(
      /^\/api\/signin\/(\d+)\/start$/,
      safe(
        forAccount(async (ctx, id) => {
          const size = viewSize(await ctx.body());
          const { cdpPort } = await openChrome(id);
          const s = await startSession(id, ctx.user.id, cdpPort, size);
          ctx.json(200, { sessionId: s.id });
        }),
      ),
    );

    r.get(
      /^\/api\/signin\/(\d+)\/frames$/,
      safe(
        forAccount((ctx, id) => {
          const s = mine(id, ctx.user.id);
          if (!s) return ctx.json(404, NO_SESSION);
          const { res } = ctx;
          // Binary messages (see pack), read with fetch on the phone. base64 in SSE would cost a third more data.
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Cache-Control": "no-store, no-transform",
            "X-Content-Type-Options": "nosniff",
            "X-Accel-Buffering": "no",
          });
          res.write(pack({}));
          const unsub = s.subscribe({ write: (msg, done) => void (res.writable && res.write(msg, (e) => e || done())), end: () => res.end() });
          const beat = setInterval(() => res.writable && res.write(pack({})), HEARTBEAT_MS);
          const end = () => {
            clearInterval(beat);
            unsub();
            if (!res.writableEnded) res.end();
          };
          res.on("close", end);
          res.on("error", end);
        }),
      ),
    );

    r.post(
      /^\/api\/signin\/(\d+)\/input$/,
      safe(
        forAccount(async (ctx, id) => {
          const s = mine(id, ctx.user.id);
          if (!s) return ctx.json(404, NO_SESSION);
          const { inputs } = await ctx.body();
          if (!Array.isArray(inputs) || !inputs.length || inputs.length > 50) return ctx.json(400, { error: "Nothing was sent." });
          const list = inputs.map(parseInput);
          const bad = list.find((i) => typeof i === "string");
          if (bad) return ctx.json(400, { error: bad });
          await s.input(list as Input[]);
          ctx.json(200, {});
        }),
      ),
    );

    r.post(
      /^\/api\/signin\/(\d+)\/done$/,
      safe(
        forAccount(async (ctx, id) => {
          await mine(id, ctx.user.id)?.close();
          ctx.json(200, { account: await d.accounts.check(id) });
        }),
      ),
    );

    const owned = () => {
      if (agy.sharedAgy()) throw new HttpError(403, "You don't need to sign in to Antigravity. The script is written for you.");
    };
    r.post(
      /^\/api\/agy\/start$/,
      safe(async (ctx) => {
        owned();
        ctx.json(200, await agy.startLogin(d.config.home, ctx.user.id));
      }),
    );

    r.post(
      /^\/api\/agy\/code$/,
      safe(async (ctx) => {
        owned();
        const code = (await ctx.body())?.code;
        if (typeof code !== "string" || !code.trim() || code.length > 2000) return ctx.json(400, { error: "Paste the code Google showed you." });
        const r = await agy.submitCode(d.config.home, ctx.user.id, code);
        appendFileSync(join(d.config.home, "server.log"), `${new Date().toISOString()} user ${ctx.user.id} antigravity code: ${r.signedIn ? "signed in" : r.reason}\n`);
        ctx.json(200, r);
      }),
    );

    r.get(
      /^\/api\/agy\/status$/,
      safe(async (ctx) => ctx.json(200, await agy.agyStatus(d.config.home, ctx.user.id))),
    );
  },

  agyEnv: (userId) => agy.agyEnv(ready().config.home, userId),
  agyStatus: (userId) => agy.agyStatus(ready().config.home, userId),
  ensureChrome: openChrome,
};
