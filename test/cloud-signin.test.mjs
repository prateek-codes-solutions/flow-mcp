// Unit tests for remote sign-in (src/cloud/{screencast,agy,routes-ext}.ts). No browser, no network, no agy.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const { Session, pack, parseInput, looksSignedIn, onGoogle, viewSize } = await import("../dist/cloud/screencast.js");
const { parseLoginUrl, parseEmail, agyEnv } = await import("../dist/cloud/agy.js");
const { canUseAccount, ext } = await import("../dist/cloud/routes-ext.js");
const { chromeArgs, profileDir } = await import("../dist/cloud/chrome.js");

const unpack = (m) => {
  const n = m.readUInt32BE(0);
  assert.equal(m.length, 8 + n + m.readUInt32BE(4));
  return { head: JSON.parse(m.subarray(8, 8 + n)), image: m.subarray(8 + n) };
};

describe("messages to the phone", () => {
  test("lengths, JSON header, picture", () => {
    const { head, image } = unpack(pack({ phase: "live", error: "é", n: 2 }, Buffer.from([1, 2, 3])));
    assert.deepEqual(head, { phase: "live", error: "é", n: 2 });
    assert.deepEqual([...image], [1, 2, 3]);
    assert.equal(unpack(pack({})).image.length, 0);
  });
});

describe("viewSize", () => {
  test("follows the phone, within limits", () => {
    assert.deepEqual(viewSize({ w: 360, h: 426 }), { w: 360, h: 426 });
    assert.deepEqual(viewSize({ w: 1, h: 99999 }), { w: 320, h: 1000 });
    assert.deepEqual(viewSize({ w: "x" }), { w: 390, h: 640 });
    assert.deepEqual(viewSize(null), { w: 390, h: 640 });
  });
});

describe("parseInput", () => {
  test("accepts what the phone sends", () => {
    for (const i of [
      { type: "tap", x: 1, y: 2 },
      { type: "email", text: "me@example.com" },
      { type: "fill", key: "0:Passwd", text: "x y", enter: true },
      { type: "fill", key: "0:Passwd", text: "", enter: false },
      { type: "help" },
      { type: "close" },
    ])
      assert.deepEqual(parseInput(i), i);
    assert.deepEqual(parseInput({ type: "scroll", x: 1, y: 2, dy: 99999 }), { type: "scroll", x: 1, y: 2, dy: 3000 });
  });
  test("refuses bad input with a sentence that does not repeat it", () => {
    for (const b of [null, { type: "tap", x: "1", y: 2 }, { type: "fill", text: "sekret" }, { type: "fill", key: "a", text: "sekret".repeat(100) }, { type: "email", text: "sekret" }, { type: "scroll", dy: 5 }, { type: "eval" }]) {
      assert.equal(typeof parseInput(b), "string");
      assert.doesNotMatch(parseInput(b), /sekret/);
    }
  });
});

describe("Session", () => {
  // A stand-in for the browser: records what is done to the page. focus = whether a click gives the field the focus.
  const make = ({ focus = true } = {}) => {
    const did = [];
    let focused = false;
    const page = {
      on() {},
      url: () => "https://accounts.google.com/v3/signin/challenge/pwd",
      isClosed: () => false,
      close: async () => did.push("closed"),
      mouse: {
        click: async (x, y) => {
          await new Promise((r) => setTimeout(r, 5));
          focused = focus && x === 50;
          did.push(`click ${x},${y}`);
        },
      },
      keyboard: { insertText: async (t) => did.push(`type ${t}`), press: async (k) => did.push(k) },
      evaluate: async () => ({ fields: [{ key: "0:Passwd", x: 0, y: 0, w: 100, h: 20, focused }] }),
    };
    const s = new Session(1, 1, { close: async () => {} }, page, { send: async () => ({}) }, { w: 360, h: 426 }, () => did.push("ended"));
    return { s, did };
  };

  test("typed text and the taps after it stay in order, also across requests", async (t) => {
    const { s, did } = make();
    t.after(() => s.close());
    await Promise.all([s.input([{ type: "fill", key: "0:Passwd", text: "abc" }, { type: "tap", x: 300, y: 300 }]), s.input([{ type: "tap", x: 7, y: 7 }])]);
    assert.deepEqual(did, ["click 50,10", "type abc", "click 300,300", "click 7,7"]);
  });
  test("nothing is typed when the field is gone or does not take the focus, and the error keeps the text secret", async (t) => {
    for (const [opts, key] of [[{ focus: false }, "0:Passwd"], [{}, "1:other"]]) {
      const { s, did } = make(opts);
      t.after(() => s.close());
      await assert.rejects(s.input([{ type: "fill", key, text: "sekret", enter: true }, { type: "tap", x: 1, y: 1 }]), (e) => !/sekret/.test(e.message));
      assert.ok(!did.some((d) => /type|Enter|1,1/.test(d)), did.join());
    }
  });
  test("a slow phone gets the newest message next, never a queue of old ones", async () => {
    const { s } = make();
    const got = { slow: [], fast: [] };
    let release;
    s.subscribe({ write: (m, done) => (got.slow.push(unpack(m).head.phase), (release = done)), end() {} });
    s.subscribe({ write: (m, done) => (got.fast.push(unpack(m).head.phase), done()), end() {} });
    for (const p of ["email", "checking", "signedIn"]) s.set(p);
    assert.deepEqual(got.slow, ["opening"]);
    release();
    release();
    assert.deepEqual(got.slow, ["opening", "signedIn"]);
    assert.deepEqual(got.fast, ["opening", "email", "checking", "signedIn"]);
    await s.close();
  });
  test("lives 5 minutes with nobody watching, then closes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { s } = make();
    s.subscribe({ write() {}, end() {} })();
    t.mock.timers.tick(4 * 60_000);
    assert.equal(s.closed, false);
    t.mock.timers.tick(61_000);
    assert.equal(s.closed, true);
  });
});

describe("looksSignedIn", () => {
  test("Flow yes, sign-in and /about no", () => {
    assert.equal(looksSignedIn("https://labs.google/fx/tools/flow"), true);
    assert.equal(looksSignedIn("https://flow.google.com/project/x"), true);
    assert.equal(looksSignedIn("https://flow.google.com/about"), false);
    assert.equal(looksSignedIn("https://accounts.google.com/v3/signin/identifier?continue=https://labs.google/fx"), false);
    assert.equal(looksSignedIn("https://labs.google/fx/api/auth/error?error=Callback"), false);
  });
  test("an address that can't be parsed is not an error", () => {
    assert.equal(onGoogle(""), false);
    assert.equal(onGoogle("chrome-error://"), false);
    assert.equal(onGoogle("https://accounts.google.com/v3/signin"), true);
    assert.equal(onGoogle("https://accounts.google.com.evil.test/"), false);
  });
});

describe("agy output", () => {
  // Real shape of `agy login --no-browser` output (agy 1.6.4 on Linux, 2026-12-28), with a fake link.
  const sample =
    "Open this URL in a browser to sign in with Google:\n\n" +
    "  https://accounts.example.test/o/oauth2/auth?client_id=abc.apps.example&redirect_uri=https%3A%2F%2Fx.example%2Fcb&scope=openid+email&state=xyz\n\n" +
    "Paste the authorization code (or full callback URL) and press Enter:\n";
  test("finds the sign-in link", () => {
    assert.equal(
      parseLoginUrl(sample),
      "https://accounts.example.test/o/oauth2/auth?client_id=abc.apps.example&redirect_uri=https%3A%2F%2Fx.example%2Fcb&scope=openid+email&state=xyz",
    );
    assert.equal(parseLoginUrl("Starting...\n"), null);
  });
  test("reads the email from --status", () => {
    assert.equal(parseEmail("Signed in as someone@example.com (Google OAuth).\n"), "someone@example.com");
    assert.equal(parseEmail("Error: not signed in; run 'agy login' to sign in\n"), null);
  });
  test("each friend gets their own home", () => {
    const a = agyEnv("/srv/ugc", 7);
    assert.match(a.HOME, /agy[\\/]7$/);
    assert.equal(a.USERPROFILE, a.HOME);
    assert.notEqual(agyEnv("/srv/ugc", 8).HOME, a.HOME);
  });
});

describe("chrome", () => {
  const cfg = { home: "/srv/ugc", cdpBase: 9400, display: ":99" };
  test("profile is flow-mcp's <FLOW_MCP_HOME>/chrome-profile and the port is base + id", () => {
    assert.match(profileDir(cfg, 3), /accounts[\\/]3[\\/]chrome-profile$/);
    const args = chromeArgs(cfg, 3);
    assert.ok(args.includes("--remote-debugging-port=9403"));
    assert.ok(args.includes("--remote-debugging-address=127.0.0.1"));
    assert.ok(!args.some((a) => /automation|user-agent|stealth/i.test(a)));
  });
});

describe("routes and access", () => {
  // account 1 belongs to brand 10 (user 1 uses it), account 2 to brand 20 (nobody here), account 3 does not exist.
  const accounts = {
    brandOf: (id) => ({ 1: 10, 2: 20 })[id] ?? null,
    userCanUseBrand: (u, b) => u === 1 && b === 10,
    check: async (id) => ({ id, signedIn: true }),
  };
  test("canUseAccount", () => {
    assert.equal(canUseAccount({ accounts }, 1, 1), true);
    assert.equal(canUseAccount({ accounts }, 1, 2), false);
    assert.equal(canUseAccount({ accounts }, 1, 3), false);
    assert.equal(canUseAccount({ accounts }, 2, 1), false);
    assert.equal(canUseAccount({ accounts }, 1, -1), false);
  });

  const routes = [];
  ext.registerRoutes(
    { get: (re, h) => routes.push(["GET", re, h]), post: (re, h) => routes.push(["POST", re, h]) },
    { db: null, config: { home: "/nonexistent", cdpBase: 9400, display: ":99" }, accounts },
  );
  const call = async (method, path, { user = 1, body = {} } = {}) => {
    const r = routes.find(([m, re]) => m === method && re.test(path));
    assert.ok(r, `${method} ${path} is mounted`);
    let out;
    const res = { headersSent: false, end() {} };
    await r[2]({ req: {}, res, user: { id: user, name: "t" }, params: r[1].exec(path).slice(1), body: async () => body, json: (status, obj) => (out = { status, obj }), db: null });
    return out;
  };

  test("all plan routes are mounted", () => {
    assert.equal(routes.length, 7);
  });
  test("another brand's or a missing account is 404, before Chrome is touched", async () => {
    for (const p of ["/api/signin/2/start", "/api/signin/3/start", "/api/signin/2/input", "/api/signin/2/done"]) {
      assert.equal((await call("POST", p)).status, 404, p);
    }
    assert.equal((await call("GET", "/api/signin/2/frames")).status, 404);
    assert.equal((await call("POST", "/api/signin/1/start", { user: 2 })).status, 404);
  });
  test("frames and input without an open session are 404", async () => {
    assert.equal((await call("GET", "/api/signin/1/frames")).status, 404);
    assert.equal((await call("POST", "/api/signin/1/input", { body: { inputs: [{ type: "help" }] } })).status, 404);
  });
  test("done without a session still runs the check", async () => {
    assert.deepEqual(await call("POST", "/api/signin/1/done"), { status: 200, obj: { account: { id: 1, signedIn: true } } });
  });
  test("agy code needs a code", async () => {
    assert.equal((await call("POST", "/api/agy/code", { body: {} })).status, 400);
  });
});
