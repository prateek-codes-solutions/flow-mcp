// Remote Google sign-in from a phone: the account's Chrome on the server shows a phone-shaped sign-in tab, its
// screen is streamed as JPEG frames (CDP Page.startScreencast) and the phone's taps and typing are replayed into it.
// The person types their own password on their own phone; we never see or store it beyond passing keystrokes through.
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";

// Start at Flow and use its own sign-in button: Google answers 400 to a sign-in link that continues to labs.google.
export const SIGNIN_URL = "https://labs.google/fx/tools/flow";
export const VIEW = { width: 430, height: 932 };
const FRAME_MS = 200; // ~5 fps to the phone
const GRACE_MS = 90_000; // how long a session survives with nobody watching (phone locked, network blip)

// Same test as the desktop app's looksSignedIn (src/ugc.ts): on Flow and not on its signed-out /about page.
export const looksSignedIn = (url: string) => /^https:\/\/(flow\.google\.com|labs\.google\/fx)/.test(url) && !/\/about|accounts\.google\.com/.test(url);

export interface FrameMeta {
  offsetTop: number;
  pageScaleFactor: number;
  deviceWidth: number;
  deviceHeight: number;
}

// A tap at (x, y) on a w x h frame, to CSS pixels of the page. The frame is the device viewport (deviceWidth x
// deviceHeight in DIP, starting offsetTop below the top) scaled to fit; pinch zoom divides by pageScaleFactor.
export function toPageCoords(tap: { x: number; y: number; w: number; h: number }, m: FrameMeta): { x: number; y: number } {
  const dipX = (tap.x / tap.w) * m.deviceWidth;
  const dipY = (tap.y / tap.h) * m.deviceHeight;
  const scale = m.pageScaleFactor || 1;
  return { x: dipX / scale, y: Math.max(0, dipY - m.offsetTop) / scale };
}

// Width and height from a JPEG's SOF marker, so the phone knows the frame size before it decodes the image.
export function jpegSize(buf: Buffer): { w: number; h: number } | null {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

export const sseEvent = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export type Send = (event: string, data: unknown) => void;
export type Input =
  | { type: "tap"; x: number; y: number; w?: number; h?: number }
  | { type: "text"; text: string }
  | { type: "key"; key: "Enter" | "Backspace" | "Tab" }
  | { type: "scroll"; dy: number }
  | { type: "back" };

const num = (v: unknown) => typeof v === "number" && Number.isFinite(v);

// Checks what the phone sent. Returns the input or a plain-English reason it was refused.
export function parseInput(b: any): Input | string {
  if (!b || typeof b !== "object") return "Nothing was sent.";
  if (b.type === "tap") {
    if (!num(b.x) || !num(b.y)) return "The tap had no position.";
    if (b.w !== undefined && !(num(b.w) && b.w > 0 && num(b.h) && b.h > 0)) return "The tap had a bad screen size.";
    return { type: "tap", x: b.x, y: b.y, w: b.w, h: b.h };
  }
  if (b.type === "text") {
    if (typeof b.text !== "string" || !b.text || b.text.length > 500) return "Type between 1 and 500 characters.";
    return { type: "text", text: b.text };
  }
  if (b.type === "key") return ["Enter", "Backspace", "Tab"].includes(b.key) ? { type: "key", key: b.key } : "That key is not supported.";
  if (b.type === "scroll") return num(b.dy) ? { type: "scroll", dy: Math.max(-3000, Math.min(3000, b.dy)) } : "The scroll had no distance.";
  if (b.type === "back") return { type: "back" };
  return "That action is not supported.";
}

export class Session {
  readonly id = randomUUID();
  private subs = new Set<Send>();
  private frame: { jpeg: string; w: number; h: number } | null = null;
  private meta: FrameMeta = { offsetTop: 0, pageScaleFactor: 1, deviceWidth: VIEW.width, deviceHeight: VIEW.height };
  private lastSent = 0;
  private timer: NodeJS.Timeout | null = null;
  private idle: NodeJS.Timeout | null = null;
  closed = false;
  private sawGoogle = false; // Flow also opens signed out, so its address only counts after Google's sign-in page

  constructor(
    readonly accountId: number,
    readonly userId: number,
    private browser: Browser,
    private page: Page,
    private cdp: CDPSession,
    private onClose: () => void,
  ) {}

  get url() {
    return this.page.url();
  }
  state() {
    return { url: this.url, signedIn: this.sawGoogle && looksSignedIn(this.url) };
  }

  async begin(url: string) {
    this.cdp.on("Page.screencastFrame", (f) => {
      void this.cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      this.meta = f.metadata;
      const size = jpegSize(Buffer.from(f.data, "base64"));
      this.frame = { jpeg: f.data, w: size?.w ?? VIEW.width, h: size?.h ?? VIEW.height };
      this.schedule();
    });
    this.page.on("framenavigated", (fr) => {
      if (fr !== this.page.mainFrame()) return;
      if (new URL(fr.url()).hostname === "accounts.google.com") this.sawGoogle = true;
      this.broadcast("state", this.state());
    });
    this.page.on("close", () => void this.close());
    this.browser.on("disconnected", () => void this.close());
    // Phone-shaped viewport for this tab only (no user-agent change); the window stays desktop-sized for flow-mcp.
    await this.cdp.send("Emulation.setDeviceMetricsOverride", { ...VIEW, deviceScaleFactor: 1, mobile: false });
    await this.page.bringToFront().catch(() => {});
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 60, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: 1 });
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    this.armIdle();
  }

  // Frames arrive whenever Chrome paints; send the newest at most every FRAME_MS so the phone gets ~5 fps and
  // never misses the last paint.
  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.lastSent = Date.now();
      if (this.frame) this.broadcast("frame", this.frame);
    }, Math.max(0, FRAME_MS - (Date.now() - this.lastSent)));
  }

  private broadcast(event: string, data: unknown) {
    for (const s of this.subs) s(event, data);
  }

  private armIdle() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = this.subs.size ? null : setTimeout(() => void this.close(), GRACE_MS);
  }

  subscribe(send: Send): () => void {
    this.subs.add(send);
    this.armIdle();
    send("state", this.state());
    if (this.frame) send("frame", this.frame);
    return () => {
      this.subs.delete(send);
      this.armIdle();
    };
  }

  async input(i: Input) {
    const { mouse, keyboard } = this.page;
    if (i.type === "tap") {
      const p = toPageCoords({ x: i.x, y: i.y, w: i.w ?? this.frame?.w ?? VIEW.width, h: i.h ?? this.frame?.h ?? VIEW.height }, this.meta);
      await mouse.click(p.x, p.y);
    } else if (i.type === "text") await keyboard.insertText(i.text);
    else if (i.type === "key") await keyboard.press(i.key);
    else if (i.type === "scroll") {
      await mouse.move(this.meta.deviceWidth / 2, this.meta.deviceHeight / 2);
      await mouse.wheel(0, i.dy);
    } else await this.page.goBack({ timeout: 15_000 }).catch(() => {});
  }

  // Stops the stream and closes the sign-in tab. Chrome keeps running and its profile keeps the Google sign-in.
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const t of [this.timer, this.idle]) if (t) clearTimeout(t);
    this.broadcast("closed", {});
    this.subs.clear();
    this.onClose();
    await this.cdp.send("Page.stopScreencast").catch(() => {});
    await this.page.close().catch(() => {});
    // On a connectOverCDP browser this only disconnects; Chrome is not closed.
    await this.browser.close().catch(() => {});
  }
}

const sessions = new Map<number, Session>(); // accountId -> the one sign-in session for it
const opening = new Set<number>();

export const sessionFor = (accountId: number) => sessions.get(accountId);

// Opens (or, for the same person, reuses) the sign-in session for an account whose Chrome listens on cdpPort.
export async function startSession(accountId: number, userId: number, cdpPort: number, url = SIGNIN_URL): Promise<Session> {
  const old = sessions.get(accountId);
  if (old && !old.closed) {
    if (old.userId === userId) return old;
    throw new Error("Someone else is signing in to this account right now. Try again in a few minutes.");
  }
  if (opening.has(accountId)) throw new Error("The sign-in screen is already opening. Wait a moment.");
  opening.add(accountId);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => {});
      throw new Error("The server's Chrome for this account is not ready. Try again in a minute.");
    }
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    const s: Session = new Session(accountId, userId, browser, page, cdp, () => {
      if (sessions.get(accountId) === s) sessions.delete(accountId);
    });
    sessions.set(accountId, s);
    await s.begin(url).catch(async (e) => {
      await s.close();
      throw e;
    });
    return s;
  } finally {
    opening.delete(accountId);
  }
}
