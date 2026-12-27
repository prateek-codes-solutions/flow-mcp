// Unit tests for remote sign-in (src/cloud/{screencast,agy,routes-ext}.ts). No browser, no network, no agy.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const { toPageCoords, jpegSize, sseEvent, parseInput, looksSignedIn } = await import("../dist/cloud/screencast.js");
const { parseLoginUrl, parseEmail, agyEnv } = await import("../dist/cloud/agy.js");
const { canUseAccount, ext } = await import("../dist/cloud/routes-ext.js");
const { chromeArgs, profileDir } = await import("../dist/cloud/chrome.js");

const meta = { offsetTop: 0, pageScaleFactor: 1, deviceWidth: 430, deviceHeight: 932 };

describe("toPageCoords", () => {
  test("a full-size frame maps 1:1", () => {
    assert.deepEqual(toPageCoords({ x: 100, y: 200, w: 430, h: 932 }, meta), { x: 100, y: 200 });
  });
  test("a half-size frame scales up", () => {
    assert.deepEqual(toPageCoords({ x: 50, y: 100, w: 215, h: 466 }, meta), { x: 100, y: 200 });
  });
  test("pinch zoom and top offset", () => {
    assert.deepEqual(toPageCoords({ x: 200, y: 300, w: 430, h: 932 }, { ...meta, pageScaleFactor: 2, offsetTop: 100 }), { x: 100, y: 100 });
  });
});

describe("jpegSize", () => {
  test("reads width and height from SOF0 after an APP0 segment", () => {
    const app0 = [0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0)];
    const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0xa4, 0x01, 0xae, ...Array(12).fill(0)]; // h 932, w 430
    assert.deepEqual(jpegSize(Buffer.from([0xff, 0xd8, ...app0, ...sof0])), { w: 430, h: 932 });
  });
  test("not a JPEG", () => assert.equal(jpegSize(Buffer.from("hello world")), null));
});

describe("sseEvent", () => {
  test("event line, one data line of JSON, blank line", () => {
    assert.equal(sseEvent("state", { url: "https://a/\nb", signedIn: false }), 'event: state\ndata: {"url":"https://a/\\nb","signedIn":false}\n\n');
  });
});

describe("parseInput", () => {
  test("accepts the five kinds", () => {
    assert.deepEqual(parseInput({ type: "tap", x: 1, y: 2, w: 430, h: 932 }), { type: "tap", x: 1, y: 2, w: 430, h: 932 });
    assert.deepEqual(parseInput({ type: "text", text: "me@example.com" }), { type: "text", text: "me@example.com" });
    assert.deepEqual(parseInput({ type: "key", key: "Enter" }), { type: "key", key: "Enter" });
    assert.deepEqual(parseInput({ type: "scroll", dy: 99999 }), { type: "scroll", dy: 3000 });
    assert.deepEqual(parseInput({ type: "back" }), { type: "back" });
  });
  test("refuses bad input with a sentence", () => {
    for (const b of [null, { type: "tap", x: "1", y: 2 }, { type: "key", key: "Escape" }, { type: "text", text: "" }, { type: "tap", x: 1, y: 1, w: 0, h: 5 }, { type: "eval" }]) {
      assert.equal(typeof parseInput(b), "string");
    }
  });
});

describe("looksSignedIn", () => {
  test("Flow yes, sign-in and /about no", () => {
    assert.equal(looksSignedIn("https://labs.google/fx/tools/flow"), true);
    assert.equal(looksSignedIn("https://flow.google.com/project/x"), true);
    assert.equal(looksSignedIn("https://flow.google.com/about"), false);
    assert.equal(looksSignedIn("https://accounts.google.com/v3/signin/identifier?continue=https://labs.google/fx"), false);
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
    assert.equal((await call("POST", "/api/signin/1/input", { body: { type: "back" } })).status, 404);
  });
  test("done without a session still runs the check", async () => {
    assert.deepEqual(await call("POST", "/api/signin/1/done"), { status: 200, obj: { account: { id: 1, signedIn: true } } });
  });
  test("agy code needs a code", async () => {
    assert.equal((await call("POST", "/api/agy/code", { body: {} })).status, 400);
  });
});
