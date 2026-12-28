// Remote Google sign-in from a phone. The account's Chrome on the server opens a phone-sized sign-in tab at Flow, presses
// Flow's own sign-in button and enters the email the person gave us. From there the phone shows Google's real page:
// pictures of it go out when it changes, together with where its text fields are, and taps and typing come back.
// Emails, typed text, passwords and codes are passed on to the page only: never logged, stored or put in an error.
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";

// Start at Flow and use its own sign-in button: Google answers 400 to a sign-in link that continues to labs.google.
export const SIGNIN_URL = "https://labs.google/fx/tools/flow";
const FAST_MS = 200; // smallest gap between pictures just after a tap, typing or a new page
const SLOW_MS = 1000; // and at other times (Google's blinking caret alone repaints twice a second)
const BUSY_FOR_MS = 3000;
const GRACE_MS = 5 * 60_000; // how long a session survives with nobody watching (approving in another app, phone locked)
const OPEN_MS = 40_000;
const MAX_HEIGHT = 2600; // a long page (Google's terms) is photographed whole, so the phone scrolls it without a round trip

const BAD_EMAIL = "Google did not accept that email address. Check the spelling and try again.";
const REFUSED =
  "Google refused the sign-in: it says this browser or app may not be secure. This is Google's decision and we can't change it. Try again later, or use a different Google account.";
const NOT_OPENED = "Google's sign-in page did not open. Please try again.";

const parse = (url: string) => (URL.canParse(url) ? new URL(url) : null); // never throws: this runs in event handlers
export const onGoogle = (url: string) => parse(url)?.hostname === "accounts.google.com";
// Same test as the desktop app's looksSignedIn (src/ugc.ts): on Flow and not on its signed-out /about page (or half-way
// through signing in, at /api/auth).
export const looksSignedIn = (url: string) => /^https:\/\/(flow\.google\.com|labs\.google\/fx)/.test(url) && !/\/about|\/api\/|accounts\.google\.com/.test(url);

export interface Size {
  w: number;
  h: number;
}
const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(hi, Math.max(lo, v))) : d);
// The part of the phone's screen the page will fill, so Google lays itself out for that phone.
export const viewSize = (b: { w?: unknown; h?: unknown } | null | undefined): Size => ({ w: clamp(b?.w, 320, 560, 390), h: clamp(b?.h, 400, 1000, 640) });

// One editable field on the page, in CSS pixels. Never its value: only whether it is empty.
export interface Field {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  type: string;
  inputmode: string;
  label: string;
  font: number;
  color: string;
  bg: string;
  empty: boolean;
  focused: boolean;
}

export type Phase = "opening" | "email" | "checking" | "live" | "signedIn" | "failed";

// What the phone is told with every picture. n counts the inputs done so far, so the phone knows its tap was handled.
export interface Head {
  phase: Phase;
  error: string;
  n: number;
  w?: number;
  h?: number;
  fields?: Field[];
  help?: boolean; // Google offers "Try another way"
  approve?: boolean; // Google waits for a Yes on the person's own phone
  welcome?: boolean; // signed in, but Flow shows a message to accept first
  inner?: Box | null; // the part of the page that scrolls on its own
  options?: string[]; // a long list is open (countries): the phone shows it as its own list, with a search
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Message to the phone: header length, picture length (32-bit), JSON header, picture (WebP, may be empty).
export function pack(head: Partial<Head>, image: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(head));
  const len = Buffer.alloc(8);
  len.writeUInt32BE(json.length, 0);
  len.writeUInt32BE(image.length, 4);
  return Buffer.concat([len, json, image]);
}

export type Input =
  | { type: "email"; text: string }
  | { type: "fill"; key: string; text?: string; enter?: boolean }
  | { type: "tap"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; dy: number }
  | { type: "pick"; index: number; text: string } // index -1 closes the list
  | { type: "help" }
  | { type: "close" };

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

// Checks what the phone sent. Returns the input or a plain-English reason it was refused.
export function parseInput(b: any): Input | string {
  if (!b || typeof b !== "object") return "Nothing was sent.";
  if (b.type === "email") {
    const text = typeof b.text === "string" ? b.text.trim() : "";
    return /^[^\s@]+@[^\s@]+$/.test(text) && text.length <= 200 ? { type: "email", text } : "Type your full email address, such as name@gmail.com.";
  }
  if (b.type === "fill") {
    if (typeof b.key !== "string" || !b.key) return "The text had no field.";
    if (b.text !== undefined && (typeof b.text !== "string" || b.text.length > 500)) return "Type at most 500 characters.";
    return { type: "fill", key: b.key, text: b.text, enter: b.enter === true };
  }
  if (b.type === "tap") return num(b.x) && num(b.y) ? { type: "tap", x: b.x, y: b.y } : "The tap had no position.";
  if (b.type === "scroll")
    return num(b.x) && num(b.y) && num(b.dy) ? { type: "scroll", x: b.x, y: b.y, dy: clamp(b.dy, -3000, 3000, 0) } : "The scroll had no distance.";
  if (b.type === "pick") return Number.isInteger(b.index) && b.index >= -1 && b.index < 2000 && typeof b.text === "string" && b.text.length <= 200 ? { type: "pick", index: b.index, text: b.text } : "Nothing was chosen.";
  if (b.type === "help" || b.type === "close") return { type: b.type };
  return "That action is not supported.";
}

// Runs inside the page: where the fields are and what kind of page this is. Reads no values.
function look() {
  // The phone shows its own caret; a blinking one in the picture would mean a new picture every second.
  const w = window as any;
  if (!w.__noCaret) {
    w.__noCaret = new CSSStyleSheet();
    w.__noCaret.replaceSync("*{caret-color:transparent!important}");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, w.__noCaret];
  }
  const text = (e: Element) => ((e as HTMLElement).innerText ?? "").trim();
  const shown = (e: Element) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 8 && r.height > 8 && r.right > 0 && r.bottom > 0 && s.visibility === "visible" && s.opacity !== "0" && !e.closest("[aria-hidden=true]");
  };
  const background = (from: Element) => {
    for (let e: Element | null = from; e; e = e.parentElement) {
      const c = getComputedStyle(e).backgroundColor;
      if (c !== "transparent" && !/,\s*0\)$/.test(c)) return c;
    }
    return "#fff";
  };
  const typed = "input:not([type=hidden],[type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=image],[type=file],[type=range],[type=color]),textarea";
  const inputs = [...document.querySelectorAll<HTMLInputElement>(typed)];
  // ponytail: fields inside iframes are not reported (Google's sign-in has none); add frame offsets if one ever appears.
  const fields = inputs.flatMap((e, i) => {
    if (!shown(e) || e.disabled || e.readOnly) return [];
    const r = e.getBoundingClientRect();
    // Covered by a dialog or menu: tapping there must not open the keyboard. (Google's floating label is a sibling.)
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    if (top && !e.contains(top) && !e.parentElement?.contains(top)) return [];
    const s = getComputedStyle(e);
    return [
      {
        key: `${i}:${e.name || e.id}`,
        x: r.x,
        y: r.y,
        w: r.width,
        h: r.height,
        type: e.type,
        inputmode: e.inputMode,
        label: (e.getAttribute("aria-label") || (e.labels?.[0] && text(e.labels[0])) || e.placeholder || "").slice(0, 80),
        font: parseFloat(s.fontSize) || 16,
        color: s.color,
        bg: background(e),
        empty: !e.value,
        focused: document.activeElement === e,
      },
    ];
  });
  const google = location.hostname === "accounts.google.com";
  const path = location.pathname;
  // Google's own "Try another way" on its password and passkey pages. In other languages: the only other button in the
  // row of its Next button. Not found, or only "Forgot password?" there: no help button is shown.
  let help: { x: number; y: number } | null = null;
  if (google && /\/challenge\/(pwd|pk)/.test(path)) {
    const buttons = [...document.querySelectorAll("button,[role=button],[role=link],a")].filter(shown);
    let b = buttons.find((e) => /^(try another way|more ways to verify)$/i.test(text(e)));
    if (!b && !/^en/i.test(document.documentElement.lang)) {
      const next = buttons.find((e) => e.closest("#passwordNext"));
      for (let row = next?.parentElement; row && !b; row = row.parentElement) {
        const others = buttons.filter((e) => e !== next && row!.contains(e));
        if (others.length > 1) break;
        b = others[0];
      }
    }
    const r = b?.getBoundingClientRect();
    if (r) help = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }
  const lists = [...document.querySelectorAll("[role=listbox]")].filter(shown);
  // Google asks for a phone number with a country that is not India: where its closed country button is, and India's place.
  let country: { x: number; y: number; index: number; text: string } | null = null;
  for (const list of google && !lists.length ? document.querySelectorAll("[role=listbox]") : []) {
    const all = [...list.querySelectorAll("[role=option]")];
    // By Google's country code: the name may be in another language. +91 makes sure that this is a phone list.
    const index = all.findIndex((o) => o.getAttribute("data-value") === "in" && /\+91\b/.test(o.textContent ?? ""));
    if (index < 0 || all[index].getAttribute("aria-selected") === "true") continue;
    let box: Element | null | undefined;
    for (let e = list.parentElement; e && !box; e = e.parentElement) box = e.querySelector("[aria-haspopup=listbox],[role=combobox]");
    if (!box || !shown(box)) continue;
    const r = box.getBoundingClientRect();
    country = { x: r.x + r.width / 2, y: r.y + r.height / 2, index, text: (all[index].textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 80) };
  }
  const options = [...(lists.at(-1)?.querySelectorAll("[role=option]") ?? [])].map((e) => text(e).replace(/\s+/g, " ").slice(0, 80));
  // The smallest scrolling part: an open menu lies on top of a scrolling page.
  const scrollers = [...document.querySelectorAll("body *")].filter((e) => e.scrollHeight > e.clientHeight + 20 && e.clientHeight > 120 && /auto|scroll/.test(getComputedStyle(e).overflowY) && shown(e));
  // A page that scrolls inside its own full-size box needs that box's hidden part in the picture as well.
  const hidden = Math.max(0, ...scrollers.filter((e) => e.clientHeight > window.innerHeight * 0.6).map((e) => e.scrollHeight - e.clientHeight));
  const inner = scrollers
    .map((e) => e.getBoundingClientRect())
    .sort((a, b) => a.width * a.height - b.width * b.height)[0];
  const email = inputs.find((e) => shown(e) && (e.id === "identifierId" || e.name === "identifier" || e.type === "email"));
  const dialogs = [...document.querySelectorAll("[role=dialog],[role=alertdialog],dialog[open]")].filter(shown);
  return {
    fields,
    help,
    country,
    ready: document.readyState === "complete",
    emailKey: google && email ? `${inputs.indexOf(email)}:${email.name || email.id}` : null,
    emailBad: email?.getAttribute("aria-invalid") === "true",
    refused: google && (/\/signin\/rejected/.test(path) || /browser or app may not be secure/i.test(text(document.body))),
    approve: google && /\/challenge\/(dp|az)\b/.test(path),
    dialog: dialogs.some((d) => !/what.s new/i.test(text(d))), // flow-mcp closes "What's new" itself
    height: document.documentElement.scrollHeight + hidden,
    view: window.innerHeight,
    inner: inner ? { x: inner.x, y: inner.y, w: inner.width, h: inner.height } : null,
    options: options.length > 8 && options.length < 2000 ? options : undefined,
  };
}
type Look = ReturnType<typeof look>;

// Runs inside the page: brings one option of the open list into view and says where to click it, if it is really there.
export function findOption({ index, text }: { index: number; text: string }) {
  const lists = [...document.querySelectorAll("[role=listbox]")].filter((e) => {
    const r = e.getBoundingClientRect();
    return r.width > 8 && r.height > 8 && getComputedStyle(e).visibility === "visible" && !e.closest("[aria-hidden=true]");
  });
  const o = lists.at(-1)?.querySelectorAll<HTMLElement>("[role=option]")[index];
  if (!o || o.innerText.trim().replace(/\s+/g, " ").slice(0, 80) !== text) return null;
  o.scrollIntoView({ block: "center", behavior: "instant" });
  const r = o.getBoundingClientRect();
  const x = r.x + r.width / 2;
  const y = r.y + r.height / 2;
  return o.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
}

// A phone watching. write calls done when the message has left for the network, so only one is ever on its way: while a
// slow phone is busy, newer pictures replace each other here instead of queueing.
export interface Viewer {
  write(msg: Buffer, done: () => void): void;
  end(): void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const samePage = (a: string, b: string) => parse(a)?.pathname === parse(b)?.pathname;

export class Session {
  readonly id = randomUUID();
  closed = false;
  private head: Head = { phase: "opening", error: "", n: 0 };
  private done = 0; // inputs handled so far; the phone hears of it with the next picture
  private image: Buffer = Buffer.alloc(0);
  private version = 0;
  private viewers = new Map<Viewer, { busy: boolean; seen: number; image: Buffer | null }>();
  private height: number;
  private grown = 0;
  private wrongSize = 0;
  private path = "";
  private india = ""; // the page where India was already chosen: whatever the person picks after that stays
  private timer: NodeJS.Timeout | null = null;
  private capturing = false;
  private again = false;
  private lastShot = 0;
  private lastBusy = Date.now();
  private idle: NodeJS.Timeout | null = null;
  private tick: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private pendingEmail: string | null = null;
  private sawGoogle = false; // Flow also opens signed out, so its address only counts after Google's sign-in page
  private steady = 0;
  private strayed = 0;
  private url = "";

  constructor(
    readonly accountId: number,
    readonly userId: number,
    private browser: Browser,
    private page: Page,
    private cdp: CDPSession,
    private size: Size,
    private onClose: () => void,
  ) {
    this.height = size.h;
    this.armIdle();
  }

  async begin(url: string) {
    this.url = url;
    this.page.on("framenavigated", (fr) => {
      if (fr !== this.page.mainFrame()) return;
      if (onGoogle(fr.url())) this.sawGoogle = true;
      const path = parse(fr.url())?.pathname ?? "";
      if (path !== this.path) {
        this.path = path;
        this.grown = 0;
        if (this.height !== this.size.h) void this.resize(this.size.h).catch(() => {});
      }
      this.dirty(true);
    });
    this.page.on("close", () => void this.close());
    this.browser.on("disconnected", () => void this.close());
    // A tiny, worst-quality screencast only tells us that something was painted; the sharp picture is taken in shoot().
    this.cdp.on("Page.screencastFrame", (f) => {
      void this.cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
      this.dirty();
    });
    await this.resize(this.size.h);
    await this.page.bringToFront().catch(() => {});
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 64, maxHeight: 128, everyNthFrame: 1 });
    this.tick = setInterval(() => void this.watch().catch(() => {}), 1000);
    void this.open(url).catch(() => this.fail(NOT_OPENED));
  }

  // Phone-sized viewport for this tab only (no user-agent change); the window stays desktop-sized for flow-mcp.
  private async resize(h: number) {
    this.height = h;
    await this.cdp.send("Emulation.setDeviceMetricsOverride", { width: this.size.w, height: h, deviceScaleFactor: 1, mobile: false });
  }

  private look = (): Promise<Look | null> => this.page.evaluate(look).catch(() => null); // null while a page is loading

  // From Flow's front page to Google's email page.
  private async open(url: string) {
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    const end = Date.now() + OPEN_MS;
    let pressed = 0;
    let other = 0;
    let flow = 0;
    while (!this.closed && Date.now() < end) {
      const at = this.page.url();
      if (onGoogle(at)) {
        const l = await this.look();
        if (l?.refused) return this.fail(REFUSED);
        if (l?.ready && l.emailKey && this.strayed) return this.set("live"); // the phone is past its own email screen
        if (l?.ready && l.emailKey) {
          this.set("email");
          const email = this.pendingEmail;
          this.pendingEmail = null;
          if (email) await this.submitEmail(email);
          return;
        }
        if (l?.ready && ++other > 12) return this.set("live"); // for example "Choose an account"
      } else if (/\/about/.test(at)) {
        flow = 0;
        if (Date.now() - pressed > 5000) {
          const button = this.page.getByText(/create with (google )?flow/i).filter({ visible: true }).first();
          if (await button.click({ timeout: 2000 }).then(() => true, () => false)) pressed = Date.now();
        }
      } else if (looksSignedIn(at) && ++flow > 24) return this.set("signedIn"); // already signed in to Flow, for 6 s
      await sleep(250);
    }
    if (this.closed) return;
    // A page we did not expect, or Flow's button was not found: let the person see it and press.
    if (onGoogle(this.page.url()) || /\/about/.test(this.page.url())) this.set("live");
    else this.fail(NOT_OPENED);
  }

  private async submitEmail(text: string) {
    this.set("checking");
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await this.look();
      if (!before?.emailKey) break;
      const at = this.page.url();
      await this.fill(before.emailKey, text, true);
      await sleep(400);
      for (let i = 0; i < 32 && !this.closed; i++) {
        const l = await this.look();
        if (l?.refused) return this.fail(REFUSED);
        if (l && !samePage(at, this.page.url())) {
          await sleep(500); // Google slides the next page in
          return this.set("live");
        }
        if (l && l.fields.length > 1) return this.set("live"); // Google asks for the letters in a picture first
        if (l?.emailBad && i > (before.emailBad ? 12 : 1)) return this.set("email", BAD_EMAIL);
        await sleep(250);
      }
    }
    this.set("live");
  }

  get failed() {
    return this.head.phase === "failed";
  }
  private fail(error: string) {
    this.set("failed", error);
  }
  private set(phase: Phase, error = "") {
    if (this.closed) return;
    this.head = { phase, error, n: this.done };
    this.version++;
    this.publish();
    this.dirty(true);
  }

  // Once a second: is the person through to Flow? Its address must hold for 3 s, because Flow shows it for a moment to
  // signed-out visitors too, and a message Flow wants accepted (new accounts) keeps the page open.
  private async watch() {
    if (this.head.phase !== "live") return;
    // After an account recovery Google ends on its own account pages: signed in, but Flow is not. Go there from here.
    if (this.sawGoogle && this.strayed < 2 && parse(this.page.url())?.hostname === "myaccount.google.com") {
      this.strayed++;
      this.set("opening");
      return void this.open(this.url).catch(() => this.fail(NOT_OPENED));
    }
    if (!this.sawGoogle || !looksSignedIn(this.page.url())) return void (this.steady = 0);
    const l = await this.look();
    if (!l || this.head.phase !== "live") return;
    if (l.dialog) this.steady = 0;
    else if (l.ready && ++this.steady >= 3) this.set("signedIn");
  }

  // Something changed (or may have): take a picture soon. busy = the person did something, so be quick for a while.
  private dirty(busy = false) {
    if (busy) this.lastBusy = Date.now();
    if (this.closed || this.head.phase !== "live" || !this.viewers.size) return;
    if (this.capturing) return void (this.again = true);
    if (this.timer && !busy) return;
    if (this.timer) clearTimeout(this.timer);
    const gap = Date.now() - this.lastBusy < BUSY_FOR_MS ? FAST_MS : SLOW_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.capturing = true;
      this.chain = this.chain.then(() => this.shoot()); // never while a tap or typing is under way
    }, Math.max(busy ? 60 : 0, this.lastShot + gap - Date.now()));
  }

  private async shoot() {
    this.again = false;
    this.lastShot = Date.now();
    try {
      const l = await this.look();
      if (!l) return void (this.again = true);
      if (l.refused) return this.fail(REFUSED);
      if (l.country && l.ready && this.india !== this.path) {
        this.india = this.path;
        await this.chooseIndia(l.country).catch(() => {}); // not chosen: the person picks it from the list
        return void (this.again = true);
      }
      // Just after a resize the page may still be laid out for the old size. A resize sent while Chrome changes pages can
      // also be lost (2026-12-28: a page stayed cut off at 400 px), so it is sent again until both agree.
      if (l.view !== this.height && ++this.wrongSize < 10) {
        if (this.wrongSize > 1) await this.resize(this.height);
        return void (this.again = true);
      }
      this.wrongSize = 0;
      if (l.height > this.height && this.grown < 3 && this.height < MAX_HEIGHT) {
        this.grown++;
        await this.resize(Math.min(MAX_HEIGHT, l.height));
        return void (this.again = true);
      }
      const n = this.done;
      const h = this.height;
      // 2x WebP: about 30 KB for a Google page, sharp text. A 2x JPEG at quality 60 is 50% bigger and has smudges.
      // The 2x comes from the clip: with deviceScaleFactor 2 Chrome sometimes delivers clicks at half their position.
      const { data } = await this.cdp.send("Page.captureScreenshot", { format: "webp", quality: 70, clip: { x: 0, y: 0, width: this.size.w, height: h, scale: 2 } });
      if (this.head.phase !== "live" || h !== this.height) return;
      const head: Head = {
        phase: "live",
        error: "",
        n,
        w: this.size.w,
        h,
        fields: l.fields,
        help: Boolean(l.help),
        approve: l.approve,
        welcome: l.dialog && this.sawGoogle && looksSignedIn(this.page.url()),
        inner: l.inner,
        options: l.options,
      };
      const image = Buffer.from(data, "base64");
      const newImage = !image.equals(this.image);
      if (newImage) this.image = image;
      if (!newImage && JSON.stringify(head) === JSON.stringify(this.head)) return;
      this.head = head;
      this.version++;
      this.publish();
    } catch {
      this.again = !this.page.isClosed(); // the page was changing
    } finally {
      this.capturing = false;
      if (this.again) this.dirty();
    }
  }

  private publish() {
    for (const v of this.viewers.keys()) this.push(v);
  }
  private push(v: Viewer) {
    const s = this.viewers.get(v);
    if (!s || s.busy || s.seen === this.version) return;
    const image = this.head.phase === "live" && this.head.w && s.image !== this.image ? this.image : undefined;
    s.busy = true;
    s.seen = this.version;
    if (image) s.image = image;
    v.write(pack(this.head, image), () => {
      s.busy = false;
      this.push(v);
    });
  }

  private armIdle() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = this.viewers.size || this.closed ? null : setTimeout(() => void this.close(), GRACE_MS);
  }

  subscribe(v: Viewer): () => void {
    this.viewers.set(v, { busy: false, seen: -1, image: null });
    this.armIdle();
    this.push(v);
    this.dirty(true);
    return () => {
      if (this.viewers.delete(v)) this.armIdle();
    };
  }

  // One batch at a time, in the order they came: typed text always lands before the tap that follows it.
  input(list: Input[]): Promise<void> {
    const p = this.chain.then(async () => {
      try {
        for (const i of list) if (!this.closed) await this.run(i);
      } catch {
        throw new Error("That didn't work. Please try again."); // Playwright's own message could repeat what was typed
      } finally {
        this.done++;
        this.dirty(true);
      }
    });
    this.chain = p.catch(() => {});
    return p;
  }

  private async run(i: Input) {
    const { mouse } = this.page;
    if (i.type === "tap") await mouse.click(i.x, i.y);
    else if (i.type === "fill") await this.fill(i.key, i.text, i.enter);
    else if (i.type === "scroll") {
      await mouse.move(i.x, i.y);
      await mouse.wheel(0, i.dy);
    } else if (i.type === "pick") {
      if (i.index < 0) return this.page.keyboard.press("Escape");
      const at = await this.page.evaluate(findOption, { index: i.index, text: i.text });
      if (!at) throw new Error("the option is not there any more");
      await mouse.click(at.x, at.y);
      await sleep(250); // the menu fades out
    } else if (i.type === "help") {
      const l = await this.look();
      if (l?.help) await mouse.click(l.help.x, l.help.y);
    } else if (i.type === "close") await this.close();
    else if (this.head.phase === "opening") this.pendingEmail = i.text;
    else if (this.head.phase === "email") void this.submitEmail(i.text).catch(() => this.fail(NOT_OPENED));
  }

  // The people using this app have Indian numbers (owner, 2026-12-28); Google starts on the United States.
  private async chooseIndia(c: { x: number; y: number; index: number; text: string }) {
    await this.page.mouse.click(c.x, c.y);
    for (let i = 0; i < 8; i++) {
      await sleep(200); // the list opens
      const at = await this.page.evaluate(findOption, { index: c.index, text: c.text });
      if (!at) continue;
      await this.page.mouse.click(at.x, at.y);
      return void (await sleep(300));
    }
    await this.page.keyboard.press("Escape");
  }

  // Types only once the wanted field really has the focus, so a password can't land in whatever took its place.
  private async fill(key: string, text?: string, enter?: boolean) {
    const { mouse, keyboard } = this.page;
    for (let i = 0; ; i++) {
      const f = (await this.look())?.fields.find((x) => x.key === key);
      if (f?.focused && i) break;
      if (i > 5) throw new Error("the field did not take the focus");
      if (f) await mouse.click(f.x + f.w / 2, f.y + f.h / 2);
      else await sleep(150);
    }
    if (text !== undefined) {
      await this.page.evaluate(() => (document.activeElement as HTMLInputElement).select()); // replaces what is there
      if (text) await keyboard.insertText(text);
      else await keyboard.press("Delete");
    }
    if (enter) await keyboard.press("Enter");
  }

  // Stops the stream and closes the sign-in tab. Chrome keeps running and its profile keeps the Google sign-in.
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingEmail = null;
    this.image = Buffer.alloc(0);
    for (const t of [this.timer, this.idle, this.tick]) if (t) clearTimeout(t);
    for (const v of this.viewers.keys()) v.end();
    this.viewers.clear();
    this.onClose();
    await this.page.close().catch(() => {});
    // On a connectOverCDP browser this only disconnects; Chrome is not closed.
    await this.browser.close().catch(() => {});
  }
}

const sessions = new Map<number, Session>(); // accountId -> the one sign-in session for it
const opening = new Map<number, { userId: number; session: Promise<Session> }>();

export const sessionFor = (accountId: number) => sessions.get(accountId);

// Opens (or, for the same person, reuses) the sign-in session for an account whose Chrome listens on cdpPort.
export async function startSession(accountId: number, userId: number, cdpPort: number, size: Size, url = SIGNIN_URL): Promise<Session> {
  const old = opening.get(accountId) ?? sessions.get(accountId);
  if (old) {
    if (old.userId !== userId) throw new Error("Someone else is signing in to this account right now. Try again in a few minutes.");
    if (!(old instanceof Session)) return old.session;
    if (!old.failed) return old;
    await old.close();
  }
  const session = connect(accountId, userId, cdpPort, size, url).finally(() => opening.delete(accountId));
  opening.set(accountId, { userId, session });
  return session;
}

async function connect(accountId: number, userId: number, cdpPort: number, size: Size, url: string): Promise<Session> {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close().catch(() => {});
    throw new Error("The server's Chrome for this account is not ready. Try again in a minute.");
  }
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const s: Session = new Session(accountId, userId, browser, page, cdp, size, () => {
    if (sessions.get(accountId) === s) sessions.delete(accountId);
  });
  sessions.set(accountId, s);
  await s.begin(url).catch(async (e) => {
    await s.close();
    throw e;
  });
  return s;
}
