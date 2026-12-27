// Drives the PWA against the mock (node test/cloud-mock/mock.mjs) and saves screenshots of every screen.
// Run: node test/cloud-mock/shots.mjs [outDir]   (default D:/wt/ugc-screens/cloud)
import { chromium } from "playwright-core";
import fs from "node:fs";

const BASE = "http://127.0.0.1:8880", OUT = process.argv[2] || "D:/wt/ugc-screens/cloud";
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const DL = "C:/Users/prate/Downloads/";
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({ executablePath: CHROME });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
const page = await ctx.newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));
let n = 0;
// fixed bottom tabs would land mid-page in a full-page capture: pin them to the page bottom just for the shot
const PIN = "html{position:relative}.tabs{position:absolute!important}";
const shot = async (name, full = true) => {
  await page.waitForTimeout(250);
  if (full) await page.evaluate((css) => { const st = document.createElement("style"); st.id = "pin"; st.textContent = css; document.head.append(st); }, PIN);
  const f = `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: f, fullPage: full });
  await page.evaluate(() => document.getElementById("pin")?.remove());
  console.log("saved", f);
};
const mock = (q) => page.request.get(`${BASE}/mock/set?${q}`);
const waitText = (t, timeout = 30000) => page.getByText(t).first().waitFor({ timeout });

await mock("reset=1");
await page.goto(BASE + "/");
await waitText("You need an invite link");
await shot("invite-needed");

await page.goto(BASE + "/#invite=abc123");
await waitText("Hello! Let's get you started");
await shot("welcome");
await page.click("text=Open my account");
await waitText("A few things to set up");
await shot("home-setup");

await page.click("[data-act=agy]");
await waitText("Paste the code");
await shot("agy-signin", false);
await page.fill("#agyCode", "4/0AbCdEf");
await page.click("text=Finish signing in");
await page.locator("#sheet").waitFor({ state: "hidden" });

await page.setInputFiles("#file-productPhoto", DL + "ashwagandha-product.jpg");
await page.setInputFiles("#file-modelPhoto", DL + "model-photo.jpg");
await page.fill("#productName", "Ashwagandha Powder");
await page.fill("#productDescription", "Pure ashwagandha root powder by Ancient Remedy. Helps with stress and better sleep. Mix one spoon in warm milk at night.");
await page.fill("#speech", "Talk like a friend recommending it. Mention stress relief and better sleep.");
await page.locator(".drop img").nth(1).waitFor();
await shot("home-ready-16s");

await page.setInputFiles("#file-productPhoto", { name: "IMG_0042.HEIC", mimeType: "image/heic", buffer: Buffer.from("not really a heic file") });
await waitText("couldn't be opened here");
await page.locator("[data-photo=productPhoto]").scrollIntoViewIfNeeded();
await shot("heic-error", false);
await page.setInputFiles("#file-productPhoto", DL + "ashwagandha-product.jpg");
await page.locator(".drop img").nth(1).waitFor();

await page.check("input[name=length][value='32']", { force: true });
await waitText("Sign in a second Google account");
await page.evaluate(() => scrollTo(0, 0));
await shot("home-32s-needs-2");

await page.click("[data-tab=accounts]");
await waitText("Shop account");
await shot("accounts");
await page.click("[data-signin='2']");
await waitText("I've signed in");
await shot("google-signin-sheet", false);
await page.click("text=I've signed in");
await page.locator("#sheet").waitFor({ state: "hidden" });
await page.fill("#newLabel", "Didi's Gmail");
await page.click("[data-act=addAcct]");
await waitText("Didi's Gmail");
await shot("accounts-signed-in");

await page.click("#ent");
await page.fill("#code", "bad1bad2bad3bad4");
await shot("redeem-sheet", false);
await page.click("[data-act=useCode]");
await waitText("That code doesn't work");
await shot("redeem-error", false);
await page.fill("#code", "");
await page.locator("#code").pressSequentially("k7m2q9zx4hb8r3tw");
await page.click("[data-act=useCode]");
await waitText("Done ✓");
await shot("redeem-done", false);
await page.click("[data-act=closeSheet]");

await page.click("[data-tab=home]");
await page.locator("#make:not([disabled])").waitFor();
await page.click("#make");
await waitText("Writing the script…");
await shot("writing", false);
await waitText("Here's your script", 15000);
await page.waitForTimeout(400);
await shot("confirm-sheet", false);
await page.locator("#sheet").evaluate((d) => { d.scrollTop = d.scrollHeight; });
await shot("confirm-sheet-bottom", false);
await page.click("[data-act=confirmJob]");
await waitText("Making clip 1 of 4");
await shot("progress-clip1");
await page.locator(".working", { hasText: "Switching to" }).waitFor({ timeout: 20000 });
await shot("progress-switching");
await waitText("Making clip 4 of 4", 25000);
await shot("progress-clip4");
await waitText("ad is ready ✓", 30000);
await page.waitForTimeout(800);
await shot("result");

await page.click("[data-tab=history]");
await waitText("Rose Face Serum");
await shot("history");
await page.locator(".row", { hasText: "Stopped" }).click();
await waitText("The ad was stopped");
await shot("failed");

await mock("ads=0");
await page.goto(BASE + "/#home");
await page.reload();
await waitText("No ads left - enter a code");
await shot("home-no-ads", false);
await mock("until=" + (Date.now() + 15 * 864e5));
await page.reload();
await waitText("Unlimited until");
await shot("home-unlimited", false);

await ctx.setOffline(true);
await page.click("[data-tab=history]");
await waitText("Can't reach the app right now");
await shot("offline-banner", false);
await ctx.setOffline(false);
await page.click("[data-act=retry]");
await waitText("Rose Face Serum");

// checks: service worker, manifest
const sw = await page.evaluate(() => Promise.race([navigator.serviceWorker.ready.then((r) => r.active && r.active.scriptURL), new Promise((r) => setTimeout(() => r(null), 5000))]));
const cdp = await ctx.newCDPSession(page);
const man = await cdp.send("Page.getAppManifest");
console.log("service worker:", sw);
console.log("manifest errors:", JSON.stringify(man.errors));
const cache = await page.evaluate(async () => { const keys = await caches.keys(); const out = {}; for (const k of keys) out[k] = (await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname); return out; });
console.log("caches:", JSON.stringify(cache));

// desktop width
const desk = await browser.newContext({ viewport: { width: 1280, height: 900 } });
await desk.addCookies([{ name: "ugc_s", value: "mock", url: BASE }]);
const dp = await desk.newPage();
dp.on("pageerror", (e) => errors.push(String(e)));
await dp.goto(BASE + "/#home");
await dp.getByText("Step 2").waitFor();
await dp.waitForTimeout(500);
await dp.addStyleTag({ content: PIN });
const f = `${OUT}/${String(++n).padStart(2, "0")}-desktop-1280.png`;
await dp.screenshot({ path: f, fullPage: true });
console.log("saved", f);

console.log("console errors:", errors.length ? errors : "none");
await browser.close();
