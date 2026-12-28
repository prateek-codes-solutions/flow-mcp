// Drives the phone app in an emulated phone against mock.mjs. Needs Chrome and ffmpeg; not part of `npm test`.
//   node test/cloud-mock/app.mjs [name ...]     all scenarios, or only those named (signin, gate32, limits, ad, ads, account, edges)
//   SHOTS=folder saves a picture of every screen; DESIGN=folder also saves them beside the design PNGs of the same name.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { account, finish, fresh, mkJob, serve } from "./mock.mjs";

const TMP = process.env.UI_TMP || fs.mkdtempSync(path.join(os.tmpdir(), "ugc-app-")), PORT = Number(process.env.PORT) || 8893, URL0 = `http://127.0.0.1:${PORT}/`;
const { SHOTS, DESIGN } = process.env;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });
const IMG = DESIGN && path.join(DESIGN, "../img");
const pic = (name, color) => { const f = path.join(TMP, name + ".jpg"); if (!fs.existsSync(f)) IMG ? fs.copyFileSync(path.join(IMG, { product: "product.jpg", model: "f12.jpg" }[name]), f) : execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=${color}:s=600x900`, "-frames:v", "1", f]); return f; };
const PRODUCT = pic("product", "teal"), MODEL = pic("model", "brown"), VIDEO = path.join(TMP, "ad.mp4");
if (!fs.existsSync(VIDEO)) execFileSync("ffmpeg", ["-v", "error", "-y", "-loop", "1", "-i", IMG ? path.join(IMG, "f4.jpg") : MODEL, "-t", "3", "-vf", "scale=360:640:force_original_aspect_ratio=increase,crop=360:640", "-pix_fmt", "yuv420p", VIDEO]);

const browser = await chromium.launch({ executablePath: process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe" });
const drawer = await browser.newPage();
const GOOGLE = {
  password: '<h1>Welcome</h1><p>name@gmail.com</p><div style="position:absolute;left:24px;right:24px;top:196px;height:56px;border:1px solid #747775;border-radius:4px;padding:17px 14px;color:#444746">Enter your password</div><div style="position:absolute;right:24px;top:310px;background:#0b57d0;color:#fff;border-radius:20px;padding:10px 24px">Next</div>',
  options: "<h1>Verify it's you</h1><p>Choose how you want to sign in:</p><p style='padding:18px 0;border-bottom:1px solid #ddd'>Tap <b>Yes</b> on your phone or tablet</p><p style='padding:18px 0'>Enter your password</p>",
  approve: "<h1>2-Step Verification</h1><p>name@gmail.com</p><h2 style='font:400 72px Arial;text-align:center;margin:24px'>47</h2><p><b>Check your phone</b><br>Google sent a notification to your phone. Tap Yes on the notification, then tap 47.</p><p style='color:#0b57d0'>Resend it</p><p style='color:#0b57d0'>Try another way</p>",
  long: "<h1>Sign in faster</h1><div style='position:absolute;left:24px;top:1030px;background:#0b57d0;color:#fff;border-radius:20px;padding:10px 24px'>Not now</div>",
  phone: "<h1>Confirm your number</h1><p>US +1</p>",
  odd: "<h1>Verify it's you</h1><p>A page nobody expected.</p>",
};
const drawn = new Map();
const render = async (name, w, h) => {
  const k = `${name}-${w}-${h}`;
  if (!drawn.has(k)) {
    await drawer.setViewportSize({ width: w, height: h });
    await drawer.setContent(`<body style="margin:0;padding:20px 24px;font:16px Arial;color:#1f1f1f;position:relative"><style>*{box-sizing:border-box}h1{font:400 28px Arial}</style>${GOOGLE[name]}`);
    drawn.set(k, await drawer.screenshot());
  }
  return drawn.get(k);
};

const box = { S: null };
const server = await serve(box, PORT);
const errors = [];
let page, ctx, size;

async function phone(S, { hash = "", w = 390, h = 844, invited = true } = {}) {
  await ctx?.close();
  box.S = Object.assign(S, { render, video: VIDEO });
  ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: true, isMobile: true, serviceWorkers: "block", userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36" });
  if (invited) await ctx.addCookies([{ name: "ugc_s", value: "mock", url: URL0 }]);
  page = await ctx.newPage();
  size = `${w}x${h}`;
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/Failed to load resource/.test(m.text()) && errors.push(m.text()));
  await page.goto(URL0 + hash);
}
const see = (t, o = {}) => page.getByText(t, o).filter({ visible: true }).first().waitFor({ timeout: 9000 });
const gone = (t) => page.getByText(t).filter({ visible: true }).first().waitFor({ state: "hidden", timeout: 9000 });
const tap = (name) => page.getByRole("button", { name }).or(page.getByRole("link", { name })).filter({ visible: true }).first().tap();
const hash = () => new URL(page.url()).hash;
const at = (h) => page.waitForFunction((x) => location.hash === x, h, { timeout: 9000 });
const pause = (ms) => page.waitForTimeout(ms);
async function shot(name, design) {
  await page.evaluate(() => document.fonts.ready);
  const wide = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert.ok(wide[0] <= wide[1], `${name}: the page is wider than the phone (${wide})`);
  const small = await page.evaluate(() => [...document.querySelectorAll("button,a,summary,input:not([type=radio],[type=file]),textarea")].filter((e) => e.checkVisibility()).map((e) => [e.getBoundingClientRect().height, e.textContent.trim() || e.id]).filter(([h]) => h > 0 && h < 43.5));
  assert.deepEqual(small, [], `${name}: too small to tap`);
  if (!SHOTS) return;
  await pause(250);
  const f = path.join(SHOTS, `${name}-${size}.png`);
  await page.screenshot({ path: f });
  if (design && DESIGN && size === "390x844") {
    const src = (x) => "data:image/png;base64," + fs.readFileSync(x).toString("base64");
    await drawer.setViewportSize({ width: 800, height: 844 });
    await drawer.setContent(`<body style="margin:0;display:flex;gap:20px;background:#f0f"><img src="${src(path.join(DESIGN, design + ".png"))}"><img src="${src(f)}">`);
    await drawer.screenshot({ path: path.join(SHOTS, `compare-${design}.png`) });
  }
}
const draft = { length: 16, language: "Hinglish", resolution: "720p", productName: "Ashwagandha Powder", productDescription: "Pure ashwagandha root powder. Helps with stress and better sleep.", speech: "Talk like a friend. Say it helps with stress and better sleep.", productPhoto: { path: "p", url: "/media/uploads/p" }, modelPhoto: { path: "m", url: "/media/uploads/m" } };
const withPhotos = (S) => { S.uploads.set("p", fs.readFileSync(PRODUCT)); S.uploads.set("m", fs.readFileSync(MODEL)); return S; };
const input = (length = 16) => ({ ...draft, length, productPhoto: "p", modelPhoto: "m" });
const setDraft = (d = {}) => page.evaluate((x) => localStorage.setItem("ugc-cloud-draft", JSON.stringify(x)), { ...draft, ...d });
const googlePassword = async () => {
  await page.locator("#gsEmail").fill("name@gmail.com");
  await tap("Continue");
  await see("How do you want to sign in?");
};

const T = {
  // First start, no account: Next asks for Google, closing it never gets past step 1; then all of H1 to H5 and the steps.
  async signin() {
    await phone(fresh(), { hash: "#invite=abc", invited: false });
    await see("Hello!"); await shot("invite");
    await tap("Start"); await see("Length and quality"); await see("48 credits");
    await shot("step1-length", "A6");
    assert.equal(await page.locator("#tabs").isVisible(), true);
    await tap("Next"); await see("What is your Gmail?"); await see("First, sign in to Google");
    assert.equal(box.S.accounts[0].label, "My Google 1");
    await shot("signin-email", "H1");
    await tap("Close"); await see("Length and quality"); await gone("What is your Gmail?"); assert.equal(hash(), "#home");
    await tap("Next"); await see("What is your Gmail?");
    await page.goBack(); await gone("What is your Gmail?"); assert.equal(hash(), "#home");
    await page.evaluate(() => (location.hash = "#step=3")); await at("#home"); // a deep link does not get past it either
    await tap("Next"); await see("What is your Gmail?");
    assert.equal(box.S.accounts.length, 1, "the unused account is used again");
    assert.deepEqual(box.S.size, { w: 354, h: 528 });
    await tap("Continue"); await see("Type your full email address");
    await page.locator("#gsEmail").fill("bad@gmail.com"); await tap("Continue"); await see("did not accept that email");
    await googlePassword(); await see("name@gmail.com"); await shot("signin-ways", "H2");
    // the password, on Google's own page
    await tap(/Type my password/); await see("Google's own page"); await see("We never save your password");
    await shot("signin-password", "H3");
    assert.equal(await page.locator(".gs-field").getAttribute("type"), "password");
    await page.goBack(); await see("How do you want to sign in?");
    // the phone
    await tap(/Tap Yes on my phone/); await see("Choose your phone"); await shot("signin-options");
    await page.locator(".gs-page img").tap({ position: { x: 100, y: 120 } });
    await see("Check your phone"); await shot("signin-phone", "H4");
    assert.doesNotMatch(await page.locator("#sheetBody").innerText(), /47/, "the number is never read out of Google's page");
    await tap("I didn't get a message"); await see("tap Resend it");
    await tap("Back"); await see("What is your Gmail?");
    await googlePassword(); await tap(/Type my password/);
    await page.locator(".gs-field").tap(); await page.keyboard.type("not-a-real-password"); await shot("signin-typing");
    await page.keyboard.press("Enter");
    await see("You're signed in"); await see("My Google 1 is ready"); await see("My Google 1 has 1,050 credits"); await shot("signin-done", "H5");
    assert.ok(!box.S.requests.some((r) => /not-a-real/.test(r)));
    await tap("Continue"); await at("#step=2"); await see("Add two photos"); await shot("step2-empty");
    assert.equal(await page.locator("#tabs").isVisible(), false);
    // the steps, with their errors, and Back all the way
    await tap("Next"); await see("Please add both photos");
    await page.locator("#file-productPhoto").setInputFiles({ name: "IMG_1.HEIC", mimeType: "image/heic", buffer: Buffer.from("x") }); await see("can't be opened here"); await shot("step2-heic");
    await page.locator("#file-productPhoto").setInputFiles(PRODUCT); await page.locator("#file-modelPhoto").setInputFiles(MODEL);
    await page.getByAltText("Your model photo").waitFor(); await shot("step2-photos", "Main");
    await tap("Next"); await see("What is the product?"); await tap("Next"); await see("Please type the product name");
    await page.locator("#productName").fill(draft.productName); await page.locator("#productDescription").fill(draft.productDescription);
    await shot("step3-product", "A5"); await tap("Next"); await see("What should they say?");
    await page.locator("#speech").fill(draft.speech); await page.locator("#speech").focus(); await shot("step4-say", "A2");
    await page.goBack(); await see("What is the product?"); await tap("Back"); await see("Add two photos"); await tap("Back"); await see("Length and quality");
    await page.reload(); await page.goto(URL0 + "#step=4"); await see("What should they say?");
    assert.equal(await page.locator("#speech").inputValue(), draft.speech, "the draft is kept");
  },

  // 32 seconds with one account; then with none; an unexpected Google page stays usable.
  // Google's long country list is shown as our own, with a search.
  async countries() {
    const S = fresh({ accounts: [] });
    await phone(S); await tap("Next"); await page.locator("#gsEmail").fill("phone@gmail.com"); await tap("Continue");
    const g = page.locator(".gs-page img"); await g.waitFor();
    await g.click({ position: { x: 60, y: 200 } }); await see("Choose your country"); await shot("signin-country");
    assert.equal(await page.locator(".gs-options button").first().innerText(), "India (+91)");
    await page.getByLabel("Search the list").fill("aland"); assert.deepEqual(await page.locator(".gs-options button").allInnerTexts(), ["\u00c5land Islands (+358)"]);
    await page.getByLabel("Search the list").fill("indi"); await page.locator(".gs-options button").first().click();
    await gone("Choose your country"); await page.waitForTimeout(600);
    assert.deepEqual([S.picked.text, S.picked.index], ["India (+91)", 93]);
    await page.waitForTimeout(500); await g.click({ position: { x: 60, y: 200 } }); await see("Choose your country");
    await page.goBack(); await gone("Choose your country"); await page.waitForTimeout(600); assert.equal(S.picked.index, -1);
  },
  // A long Google page: a finger swipe reaches its last button.
  async longpage() {
    for (const [mail, size] of [["long@gmail.com", { w: 390, h: 844 }], ["long2@gmail.com", { w: 360, h: 592 }]]) {
      const S = fresh({ accounts: [] });
      await phone(S, size); await tap("Next"); await page.locator("#gsEmail").fill(mail); await tap("Continue");
      await page.locator(".gs-page img").waitFor(); await page.waitForTimeout(500);
      const cdp = await ctx.newCDPSession(page), touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y == null ? [] : [{ x: 150, y }] });
      const at = () => page.locator(".gs-stage").evaluate((e) => ({ top: e.scrollTop, left: e.scrollHeight - e.clientHeight - e.scrollTop }));
      assert.ok((await at()).left > 300, "the page is longer than the screen");
      for (let i = 0; i < 6 && (await at()).left > 2; i++) { await touch("touchStart", 420); for (let y = 400; y >= 200; y -= 20) await touch("touchMove", y); await touch("touchEnd"); await page.waitForTimeout(350); }
      assert.ok((await at()).left <= 2, "the end is reached: " + JSON.stringify(await at()));
      const card = await page.locator(".gs-page").evaluate((e) => e.getBoundingClientRect().bottom), foot = await page.locator(".gs-foot").evaluate((e) => e.getBoundingClientRect().top);
      assert.ok(card <= foot, "the last button is above our own buttons"); await shot("signin-long-" + size.w);
    }
  },
  async gate32() {
    const S = fresh(); account(S, "My Google 1");
    await phone(S); await see("48 credits");
    await page.getByText("32 seconds").tap(); await see("It must be a different Gmail"); await shot("step1-32-needs-second");
    await tap("Next"); await see("Use a different Gmail"); await tap("Close"); await gone("Use a different Gmail");
    await tap("Add second account"); await see("Use a different Gmail");
    assert.equal(S.accounts[1].label, "My Google 2");
    await page.locator("#gsEmail").fill("odd@gmail.com"); await tap("Continue"); await see("Google's own page"); await shot("signin-odd");
    assert.equal(await page.getByText("How do you want to sign in?").isVisible(), false);
    await page.getByText("Need help?").tap(); await shot("signin-help"); await tap("I've signed in"); await see("You're signed in");
    await tap("Continue"); await gone("You're signed in"); await gone("It must be a different Gmail"); await see("48 + 48 credits"); await shot("step1-32-ready");
    await tap("Next"); await at("#step=2");
    // none signed in: one after the other, then on
    await phone(fresh({ speed: { ...fresh().speed, credits: 100 } }), { w: 360, h: 640 }); await see("48 credits");
    await page.getByText("32 seconds").tap(); await see("2 different Gmails"); await shot("step1-32-none");
    await tap("Next"); await googlePassword(); await shot("signin-ways"); await tap(/Type my password/); await shot("signin-password");
    await page.locator(".gs-field").tap(); await page.setViewportSize({ width: 360, height: 340 }); await pause(200);
    const f = await page.locator(".gs-field").boundingBox(), n = await page.getByRole("button", { name: "Next" }).last().boundingBox();
    assert.ok(f.y > 0 && f.y + f.height < n.y && n.y + n.height <= 340, "the field and Next are seen above the keyboard");
    size = "360x340"; await shot("signin-keyboard"); size = "360x640";
    await page.keyboard.type("x"); await page.setViewportSize({ width: 360, height: 640 }); await page.keyboard.press("Enter");
    await see("You're signed in"); await shot("signin-done"); await tap("Add second account"); await see("Use a different Gmail"); await googlePassword();
    await tap(/Tap Yes/); await page.locator(".gs-page img").tap({ position: { x: 100, y: 120 } }); await see("Check your phone"); await shot("signin-phone");
    await tap("Back"); await googlePassword(); await tap(/Type my password/); await page.locator(".gs-field").tap(); await page.keyboard.type("x"); await page.keyboard.press("Enter");
    await see("You're signed in"); await tap("Continue"); await at("#step=2");
  },

  // Low credits, no ads left, a code, the daily limit, the script writer's own sign-in.
  async limits() {
    const S = fresh(); const a = account(S, "My Google 1", { credits: 30 });
    await phone(S); await see("Not enough Google credits"); await see("My Google 1 has 30. This ad needs 48."); await shot("step1-low-credits");
    await tap("Next"); await see("Length and quality"); assert.doesNotMatch(hash(), /step/);
    S.checkGives = 40; await tap("Check again"); await see("My Google 1 has 40.");
    await tap("Use Quick test"); await gone("Not enough Google credits"); assert.equal(await page.locator("[value='360p']").isChecked(), true);
    await page.getByText("Best", { exact: true }).tap(); S.checkGives = 1000; await tap("Check again"); await gone("Not enough Google credits"); assert.equal(a.credits, 1000);
    await tap("Next"); await at("#step=2");

    const S2 = fresh({ adsLeft: 0 }); account(S2, "My Google 1");
    await phone(S2); await see("You have no ads left"); await shot("step1-no-ads"); await tap("Add a code"); await see("Codes give you more ads"); await shot("code-sheet");
    await page.locator("#code").pressSequentially("bad1"); await tap("Add ads"); await see("16 letters and numbers");
    await page.locator("#code").fill("badd efgh jkmn pqrs"); await tap("Add ads"); await see("not valid");
    await page.locator("#code").fill("abcd efgh jkmn pqrs"); assert.equal(await page.locator("#code").inputValue(), "ABCD-EFGH-JKMN-PQRS");
    await tap("Add ads"); await see("You now have 5 ads."); await shot("code-done"); await tap("OK"); await gone("You have no ads left"); await tap("Next"); await at("#step=2");

    const S3 = fresh({ used: 2 }); account(S3, "My Google 1");
    await phone(S3, { hash: "#step=2" }); await see("2 of 2 ads made today"); assert.equal(hash(), "#home"); await shot("step1-limit");
    assert.equal(await page.locator("#next").isDisabled(), true); await tap("My ads"); await see("No ads yet");

    const S4 = fresh({ agy: { signedIn: false, email: null, shared: false } }); account(S4, "My Google 1");
    await phone(S4); await see("One thing to set up first"); await tap("Account"); await see("Writes your scripts"); await shot("account-own-writer");
    await tap("Sign in"); await see("Get sign-in link"); await shot("agy-signin"); await page.getByPlaceholder("Paste the code here").fill("x"); await tap("Send the code"); await gone("Get sign-in link");
    await tap("New ad"); await gone("One thing to set up first");
  },

  // The whole ad: script, edit, rewrite, making with live credits, reload in the middle, ready.
  async ad() {
    const S = withPhotos(fresh()); account(S, "My Google 1");
    await phone(S); await setDraft(); await page.reload(); await see("48 credits"); await page.goto(URL0 + "#step=4"); await see("What should they say?");
    await tap("Write my script"); await see("Writing your script"); await shot("writing");
    await see("Happy with the script?"); await see("First 10 seconds"); await see("Next 6 seconds"); await see("Uses 48 credits and 1 of your 5 ads"); await shot("script", "A7");
    assert.equal(await page.locator("#tabs").isVisible(), false);
    // change the words
    await page.locator("#part1").tap(); await see("15 of 16 words"); await shot("script-edit");
    await page.locator("#line").fill("ek do teen chaar paanch chhe saat aath nau das gyarah barah terah chaudah pandrah solah satrah"); await see("take out 1 word"); assert.equal(await page.getByRole("button", { name: "Save" }).isDisabled(), true); await shot("script-edit-long");
    await page.goBack(); await gone("take out 1 word"); assert.match(hash(), /#job=/);
    await page.locator("#part1").tap(); await page.locator("#line").fill("Tum bhi try karo yaar."); await tap("Save"); await see("Tum bhi try karo yaar."); assert.equal(S.jobs[0].script.clips[1].line, "Tum bhi try karo yaar.");
    // write it again, and a rewrite that fails
    await tap("Write it again"); await see("Writing a new script"); await see("neend hi nahi aati"); S.rewriteFails = true;
    await tap("Write it again"); await see("Writing a new script"); await see("this is the one you had"); await shot("script-rewrite-failed");
    await page.goBack(); await see("What should they say?"); await page.goForward(); await see("Happy with the script?");
    // make it
    S.speed.clip = 4500;
    await tap("Make my ad"); await see("Making your ad"); await see("Now making clip 1 of 2."); await see("1,040 credits left"); await shot("making-1");
    await page.evaluate(() => { window.firstRing = document.querySelector(".ring"); scrollTo(0, 60); });
    await see("Clip 1 is done. Now making clip 2 of 2."); await see("1,010 credits left"); await shot("making", "A3");
    assert.equal(await page.evaluate(() => window.firstRing === document.querySelector(".ring")), true, "the screen is not drawn again");
    await page.reload(); await see("Now making clip 2 of 2.");
    await see("Your ad is ready"); await see("Ashwagandha Powder, 16 seconds"); await pause(600); await shot("ready", "A4");
    assert.equal(S.accounts[0].credits, 992);
    await tap("Play your ad"); assert.equal(await page.locator("video").evaluate((v) => v.controls && !v.paused), true);
    const [d] = await Promise.all([page.waitForEvent("download"), tap("Save to phone")]); assert.equal(d.suggestedFilename(), "ashwagandha-powder-ad.mp4");
    await tap("Make another ad"); await see("Length and quality");
    await tap("Account"); await see("ad left today"); await see("4 ads left in total"); assert.equal(await page.locator(".blue b").innerText(), "1"); await see("992 credits");
  },

  // An ad finished with fewer clips, one that failed and was given back, and stopping one.
  async ads() {
    const S = withPhotos(fresh({ failAt: 2, speed: { writing: 100, clip: 1500, joining: 3200, credits: 100 } })); account(S, "My Google 1");
    const start = async (S, o) => { await phone(S, o); await setDraft(o?.draft); await page.reload(); await see(/48 credits/); await page.goto(URL0 + "#step=4"); await tap("Write my script"); await see("Happy with the script?"); await tap("Make my ad"); };
    await start(S); await see("Clip 2 didn't work. We are finishing"); await shot("making-partial");
    await see("Your 10-second ad is ready"); await see("The last part didn't work"); assert.equal(await page.getByText("unusual activity").isVisible(), false); await shot("ready-partial");
    await page.getByText("What happened?").tap(); await see("unusual activity");
    const F = withPhotos(fresh({ failAt: 1, speed: { writing: 100, clip: 800, joining: 500, credits: 100 } })); account(F, "My Google 1");
    await start(F); await see("This ad didn't work"); await see("Your ad was given back. You can try again."); await shot("failed");
    // 32 seconds on two accounts, stopped while a clip is being made
    const C = withPhotos(fresh({ speed: { writing: 100, clip: 2500, joining: 500, credits: 100 } })); account(C, "My Google 1"); account(C, "Shop Gmail");
    await start(C, { draft: { length: 32 }, w: 360, h: 640 }); await see("Now making clip 1 of 4."); await shot("making-32");
    await tap("Stop this ad"); await see("Stop this ad?"); await shot("stop-sheet"); await tap("Keep making it"); await gone("Stop this ad?");
    await tap("Stop this ad"); await see("Stop this ad?"); await tap("Stop the ad"); await see("Stopping after this clip"); await see(/(30|48) credits were used/); await shot("stopped");
  },

  // My ads and Account: empty, full, live bar, names, codes, brands, remove.
  async account() {
    await phone(fresh(), { hash: "#history" }); await see("No ads yet"); await shot("myads-empty", "F2");
    await phone(fresh(), { hash: "#history", w: 360, h: 640 }); await see("No ads yet"); await shot("myads-empty");
    const S = withPhotos(fresh()); const a = account(S, "My Google 1", { credits: 1050 }); account(S, "Shop Gmail", { signedIn: false, credits: null });
    for (const d of [0, 1, 5, 5]) finish(mkJob(S, { ...input(), productName: "Ashwagandha" }, { created: Date.now() - d * 864e5 }));
    mkJob(S, input(), { status: "failed", phase: "failed", error: "Something", created: Date.now() - 9 * 864e5 });
    const run = mkJob(S, input(), { phase: "clip", progress: { clip: 2, of: 2, message: "Making clip 2 (40%)" }, created: Date.now() }); a.busy = true;
    await phone(S, { hash: "#history" }); await see("Clip 2 of 2"); await see("Yesterday, 16 sec"); await pause(800); await shot("myads", "F1");
    await page.evaluate(() => scrollTo(0, 9999)); await see("Not finished"); await shot("myads-end");
    await tap("Account"); await see("1,050 credits"); await shot("account", "G1");
    a.credits = 1002; await see("1,002 credits"); // by itself, while an ad is made
    const before = S.requests.length; Object.assign(run, { status: "done", phase: "done", result: { url: "/media/jobs/x/final.mp4", seconds: 16 } }); a.busy = false; a.credits = 1050; await pause(5500);
    const asked = S.requests.slice(before).length; await pause(5500); assert.ok(S.requests.length - before - asked <= 0, "nothing is asked when no ad is being made");
    await tap("Add a code"); await see("Codes give you more ads"); await shot("code", "G2"); await page.goBack(); await gone("Codes give you more ads");
    await page.getByRole("link", { name: /My Google 1/ }).tap(); await see("Enough for 21 ads at best quality."); await shot("account-one", "G3");
    S.checkGives = 900; await tap("Check credits again"); await see("Checking…"); await see("Enough for 18 ads");
    await tap("Change the name"); await page.locator("#acLabel").fill("Mummy's Gmail"); await shot("rename"); await tap("Save"); await page.getByRole("heading", { name: "Mummy's Gmail" }).waitFor();
    await tap("Remove this account"); await see("Your finished ads stay"); await shot("remove"); await tap("Keep it"); await gone("Your finished ads stay");
    await tap("Remove this account"); await page.getByRole("button", { name: "Remove", exact: true }).tap(); await at("#accounts"); await gone("Mummy's Gmail"); assert.equal(S.accounts.length, 1);
    await tap("Sign in"); await googlePassword(); await tap(/Type my password/); await page.locator(".gs-field").tap(); await page.keyboard.type("x"); await page.keyboard.press("Enter");
    await see("You're signed in"); await tap("Go to Account"); await gone("You're signed in"); await see("1,050 credits");
    const B = fresh({ brands: [{ id: 1, name: "Ancient Remedy" }, { id: 2, name: "Glow Naturals" }], until: Date.now() + 15 * 864e5 }); account(B, "My Google 1"); account(B, "Glow Gmail", { brandId: 2 });
    await phone(B, { hash: "#accounts", w: 360, h: 640 }); await see("Your plan ends"); await page.getByText("Glow Naturals").tap(); await see("Glow Gmail"); await shot("account-brands");
  },

  // Keyboard, offline and back, a used invite, no invite, wide screens.
  async people() {
    const S = withPhotos(fresh()); account(S, "My Google 1");
    Object.assign(S, { until: Date.UTC(9999, 0, 1), adsLeft: 0, limit: 2, used: 1, user: { id: 1, name: "Owner", login: "owner-1234", admin: true }, people: [{ id: 1, name: "Owner", login: "owner-1234", admin: true, made: 3, today: { used: 1, limit: 2 } }] });
    await phone(S, { invited: false }); await tap("Sign in"); await see("Please type your ID and password.");
    await page.getByLabel("ID", { exact: true }).fill("owner-1234"); await page.getByLabel("Password", { exact: true }).fill("bad"); await tap("Sign in"); await see("That ID or password is not right."); await shot("login-wrong");
    await tap("Show password"); await page.getByLabel("Password", { exact: true }).fill("good"); await page.keyboard.press("Enter"); await see("Length and quality");
    await tap("Account"); await see("You can make 2 ads a day"); assert.equal(await page.getByText("Add a code").count(), 0); assert.equal(await page.getByText("9999").count(), 0); await page.evaluate(() => scrollTo(0, 9999)); await shot("account-owner");
    await tap("People and passwords"); await see("1 of 2 ads today"); await shot("people");
    await tap("Add a person"); await tap("Make ID and password"); await see("Please type a name."); await page.locator("#ppName").fill("Rahul <b>"); await tap("Make ID and password"); await see("k7mq-w3xt-9hdp"); await shot("credentials");
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"]); await tap("Copy"); await see("Copied."); assert.match(await page.evaluate(() => navigator.clipboard.readText().then((x) => x.replaceAll("\r", ""))), /Open: http.+\nID: rahul-4821\nPassword: k7mq-w3xt-9hdp/);
    await tap("Close"); await gone("k7mq"); assert.equal(await page.getByText("k7mq").count(), 0); await tap("Rahul <b>"); await see("ID: rahul-4821"); await shot("person"); await tap("Turn off"); await see("Turned off"); await tap("Rahul <b>"); await tap("Turn on again"); await gone("Turned off");
    await tap("Rahul <b>"); await tap("Make a new password"); await see("The password is shown only now."); await tap("Close"); await gone("shown only now");
    await tap("Back"); await tap("Sign out"); await see("You need your ID and password to come back."); await page.locator("#sheet").getByRole("button", { name: "Sign out" }).tap(); await see("Use the ID and password you were given.");
    S.user = { id: 2, name: "Friend", login: "friend-1111" }; await page.locator("#lgId").fill("x"); await page.locator("#lgPw").fill("good"); await tap("Sign in"); await see("Length and quality");
    await tap("Account"); await see("friend-1111"); assert.equal(await page.getByText("People and passwords").count(), 0); await page.goto(URL0 + "#people"); await see("Length and quality");
  },
  async friends() {
    const S = withPhotos(fresh()); account(S, "My Google 1");
    Object.assign(S, { own: true, user: { id: 1, name: "Owner", login: "owner-1234", admin: true }, people: [{ id: 1, name: "Owner", login: "owner-1234", admin: true, made: 3, today: { used: 1, limit: 2 } }] });
    await phone(S, { hash: "#people" }); await see("1 of 2 ads today"); await tap("Add a person"); await see("They get their own small container."); await page.locator("#ppName").fill("Rahul"); await shot("own-add");
    S.failPeople = "Their container could not be made."; await tap("Make ID and password"); await see("Making their container"); await see("Their container could not be made."); S.failPeople = "";
    await tap("Make ID and password"); await see("k7mq-w3xt-9hdp"); await ctx.grantPermissions(["clipboard-read", "clipboard-write"]); await tap("Copy"); await see("Copied."); assert.match(await page.evaluate(() => navigator.clipboard.readText()), /Open: https:\/\/rahul\.box\.test\r?\nID/);
    await tap("Close"); await see("Own container, on now"); await shot("own-people"); await tap("Rahul"); await see("Counting their ads"); await see("1 of 2 ads today, 7 in total."); await shot("own-person");
    S.failPeople = "That did not work."; await tap("Turn off"); await see("That did not work."); S.failPeople = ""; await tap("Turn off"); await see("Turned off");
    await tap("Rahul"); await shot("own-off"); await tap("Delete for good"); await see("You can't undo this."); await shot("own-delete"); await tap("Keep"); await gone("You can't undo this."); await tap("Rahul"); await tap("Delete for good"); await see("You can't undo this."); await tap("Delete for good"); await gone("You can't undo this."); await gone("Rahul");
  },
  // The page friends really use: another site than the server. Every picture, video and step has to work from there too.
  async shared() {
    const out = path.join(TMP, "page-" + Date.now());
    execFileSync(process.execPath, [new URL("../../deploy/cloud/app-page.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"), out, URL0.slice(0, -1).replace("127.0.0.1", "localhost")]);
    const csp = JSON.parse(fs.readFileSync(path.join(out, "staticwebapp.config.json"))).globalHeaders["content-security-policy"].replaceAll("http://127.0.0.1:*", "http://localhost:*");
    const kind = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
    const site = http.createServer((q, r) => { const f = path.join(out, new URL(q.url, "http://x").pathname.replace(/\/$/, "/index.html")); if (!fs.existsSync(f)) return r.writeHead(404).end(); r.writeHead(200, { "content-type": kind[path.extname(f)], "content-security-policy": csp }).end(fs.readFileSync(f)); }).listen(PORT + 100);
    box.page = "http://127.0.0.1:" + (PORT + 100);
    try {
      const S = fresh({ speed: { writing: 300, clip: 5000, joining: 300, credits: 100 } }); account(S, "My Google 1");
      await phone(S, { invited: false }); await page.goto(box.page); await page.locator("#lgId").fill("x-1"); await page.locator("#lgPw").fill("good"); await tap("Sign in"); await see("48 credits"); await tap("Next");
      const loads = (sel) => page.waitForFunction((s) => { const i = document.querySelector(s); return i && (i.naturalWidth > 0 || i.readyState >= 1); }, sel, { timeout: 9000 });
      await page.setInputFiles("#file-productPhoto", PRODUCT); await loads('[data-photo="productPhoto"] img'); await page.setInputFiles("#file-modelPhoto", MODEL); await loads('[data-photo="modelPhoto"] img');
      await page.reload(); await loads('[data-photo="productPhoto"] img'); await tap("Next"); await page.locator("#productName").fill("Cream"); await page.locator("#productDescription").fill("Night cream for soft skin"); await tap("Next");
      await page.locator("#speech").fill("Soft skin in a week"); await tap("Write my script"); await see("Happy with the script?"); await tap("Make my ad"); await see("Now making clip 1 of 2."); await loads(".ring img"); await see("Now making clip 2 of 2."); await see("Your ad is ready"); await loads(".player video");
      await tap("My ads"); await loads("a.ad video");
    } finally { box.page = null; site.close(); site.closeAllConnections(); }
  },
  // A new version reaches a phone that has the old one the first time the app is opened, with no second opening.
  async update() {
    const build = (n) => { const out = path.join(TMP, "up-" + n + Date.now()); execFileSync(process.execPath, [new URL("../../deploy/cloud/app-page.mjs", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"), out, URL0.slice(0, -1).replace("127.0.0.1", "localhost")]); return out; };
    let dir = build(1); const next = build(2); // or a folder with a real older version
    if (process.env.OLD_PAGE) dir = process.env.OLD_PAGE; else fs.writeFileSync(path.join(dir, "sw.js"), fs.readFileSync(path.join(dir, "sw.js"), "utf8").replace(/VERSION = "[^"]*"/, 'VERSION = "ugc-shell-old"'));
    fs.appendFileSync(path.join(next, "app.js"), "\nwindow.isNew = true;");
    const kind = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
    const site = http.createServer((q, r) => { const f = path.join(dir, new URL(q.url, "http://x").pathname.replace(/\/$/, "/index.html")); if (!fs.existsSync(f)) return r.writeHead(404).end(); r.writeHead(200, { "content-type": kind[path.extname(f)], "cache-control": "no-cache" }).end(fs.readFileSync(f)); }).listen(PORT + 101);
    const c = await browser.newContext({ serviceWorkers: "allow" });
    try {
      const p = await c.newPage(); p.setDefaultTimeout(12000); const at = "http://127.0.0.1:" + (PORT + 101) + "/";
      await p.goto(at); await p.evaluate(() => navigator.serviceWorker.ready); await p.reload(); await p.locator("#lgId").waitFor();
      if (await p.evaluate(() => window.isNew || !navigator.serviceWorker.controller)) throw new Error("the old version is not the one running");
      let loads = 0; p.on("load", () => loads++);
      dir = next; await p.reload(); await p.waitForFunction(() => window.isNew); await p.waitForTimeout(1500);
      if (loads !== 2) throw new Error("opened " + loads + " times, expected 2"); await p.locator("#lgId").waitFor();
    } finally { await c.close(); site.close(); site.closeAllConnections(); }
  },
  async edges() {
    const S = withPhotos(fresh()); account(S, "My Google 1");
    await phone(S, { w: 360, h: 640 }); await see("48 credits"); await shot("step1-length"); await setDraft(); await page.reload();
    await tap("Next"); await see("Add two photos"); await shot("step2-photos"); await tap("Next"); await see("What is the product?"); await shot("step3-product"); await tap("Next"); await see("What should they say?"); await shot("step4-say");
    await page.locator("#speech").tap(); await page.setViewportSize({ width: 360, height: 330 }); await pause(200); size = "360x330"; await shot("step4-keyboard"); size = "360x640";
    const t = await page.locator("#speech").boundingBox(), b = await page.locator("#next").boundingBox(); assert.ok(t.y < b.y && b.y + b.height <= 330, "field and button are seen above the keyboard");
    await page.setViewportSize({ width: 360, height: 640 });
    S.speed = { writing: 100, clip: 6000, joining: 1500, credits: 100 };
    await tap("Write my script"); await see("Happy with the script?"); await shot("script"); await tap("Make my ad"); await see("Now making clip 1 of 2."); await shot("making");
    S.down = true; await see("No internet. We will keep trying."); await see("Now making clip 1 of 2."); await shot("offline"); S.down = false; await gone("No internet"); await see("Now making clip 2 of 2.");
    await see("Your ad is ready"); await pause(500); await shot("ready");
    S.down = true; await page.reload(); await see("Can't load the app"); S.down = false; await tap("Try again"); await see("Your ad is ready");
    S.accounts[0].signedIn = false; const j = mkJob(S, input(), { phase: "confirm", script: { clips: [{ line: "Ek." }, { line: "Do." }] } }); j.plan.forEach((p) => Object.assign(p, { accountId: S.accounts[0].id, accountLabel: "My Google 1" }));
    await page.goto(URL0 + "#job=" + j.id); await see("My Google 1 needs sign-in"); assert.equal(await page.getByRole("button", { name: "Make my ad" }).isDisabled(), true); await shot("script-signed-out");
    await tap("Sign in to Google"); await see("What is your Gmail?"); await tap("Close"); await gone("What is your Gmail?");
    await page.goto(URL0 + "#job=nope"); await see("We couldn't find that ad");
    await phone(fresh(), { invited: false }); await see("Use the ID and password you were given."); await shot("signed-out");
    await phone(fresh(), { invited: false, hash: "#invite=used" }); await tap("Start"); await see("not valid any more");
    const D = withPhotos(fresh()); account(D, "My Google 1"); await phone(D, { w: 1280, h: 800 }); await see("48 credits"); await shot("desktop"); await tap("Account"); await tap("Add a code"); await see("Codes give you more ads"); await shot("desktop-sheet");
  },
};

let bad = 0;
for (const name of process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(T)) {
  const t0 = Date.now();
  try { await T[name](); assert.deepEqual(errors.splice(0), []); console.log(`ok   ${name} (${Math.round((Date.now() - t0) / 1000)} s)`); }
  catch (e) { bad++; console.log(`FAIL ${name}: ${e.stack.split("\n").slice(0, 8).join("\n")}`); if (SHOTS) await page?.screenshot({ path: path.join(TMP, `fail-${name}.png`) }).catch(() => {}); }
}
await browser.close();
server.closeAllConnections(); server.close();
process.exitCode = bad ? 1 : 0;
