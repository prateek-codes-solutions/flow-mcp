// UGC Ad Maker Cloud: the phone app. Contract: docs/cloud-plan.md. Look and words: studio/ugc.html.
const TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 20 * 1024 * 1024;
const DRAFT = "ugc-cloud-draft", BRAND = "ugc-cloud-brand", IOS_TIP = "ugc-cloud-ios-tip";
const PER16 = { "720p": 48, "360p": 16 }; // Flow credits per 16 seconds on one account (same as the desktop app)
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const view = $("#view");

let me = null;          // GET /api/me
let accounts = null;    // accounts of the current brand
let installEvt = null;  // Android "Add to Home screen" prompt
let pollTimer = 0, pollId = null, lastJobHtml = "", lastPhase = "", confirmShownFor = null;
let closeSignin = null; // cleanup returned by signin.js, if any

const form = { length: 16, language: "Hinglish", resolution: "720p", productName: "", productDescription: "", speech: "", productPhoto: null, modelPhoto: null };
try { Object.assign(form, JSON.parse(localStorage.getItem(DRAFT)) || {}); } catch {}
form.length = Number(form.length) === 32 ? 32 : 16;
const saveDraft = () => localStorage.setItem(DRAFT, JSON.stringify(form));
const uploading = {}, photoErr = {};

// ---------- talking to the server ----------
async function api(path, body, method) {
  method = method || (body === undefined ? "GET" : "POST");
  const opt = { method, credentials: "same-origin", headers: { accept: "application/json" } };
  if (method !== "GET") opt.headers["x-ugc"] = "1";
  if (body instanceof Blob) { opt.headers["content-type"] = body.type || "application/octet-stream"; opt.body = body; }
  else if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(path, opt); }
  catch { offline(true); throw new Error("Couldn't reach the app. Please check your internet and try again."); }
  offline(false);
  let data = {};
  try { data = await r.json(); } catch {}
  if (r.status === 401 && path !== "/api/invite/accept") { me = null; inviteNeeded(); throw new Error(data.error || "Please open your invite link again."); }
  if (!r.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: r.status });
  return data;
}

function offline(on) {
  const b = $("#banner");
  if (on === !b.hidden) return;
  b.hidden = !on;
  b.innerHTML = on ? '<span>Can\'t reach the app right now. Check your internet.</span><button type="button" class="btn small" data-act="retry">Try again</button>' : "";
}

// ---------- small helpers ----------
const day = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const when = (ms) => day(ms) + ", " + new Date(ms).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const unlimited = () => me && me.entitlement.until > Date.now();
const brand = () => me && (me.brands.find((b) => b.id === Number(localStorage.getItem(BRAND))) || me.brands[0]);
const signedIn = () => (accounts || []).filter((a) => a.signedIn);
const listAnd = (m) => (m.length > 1 ? m.slice(0, -1).join(", ") + " and " + m[m.length - 1] : m[0]);
const errText = (e) => (typeof e === "string" ? e : (e && e.message) || "");

function entText() {
  const e = me.entitlement;
  if (unlimited()) return "Unlimited until " + day(e.until);
  if (e.adsLeft > 0) return plural(e.adsLeft, "ad") + " left";
  return "No ads left - enter a code";
}

function renderChrome(k) {
  const ent = $("#ent");
  ent.hidden = !me;
  if (me) {
    ent.textContent = entText();
    ent.className = "ent " + (unlimited() || me.entitlement.adsLeft > 0 ? "ok" : "none");
    ent.setAttribute("aria-label", entText() + ". Enter a code");
  }
  $("#tabs").hidden = !me;
  document.body.classList.toggle("notabs", !me);
  $("#tag").hidden = !!me;
  document.querySelectorAll("[data-tab]").forEach((a) => {
    if (a.dataset.tab === (k === "job" ? "history" : k)) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
}

function say(text) { $("#live").textContent = text; }

// ---------- routing (#home, #accounts, #history, #job=ID, #invite=TOKEN) ----------
const route = () => { const [k, v] = location.hash.slice(1).split("="); return { k: k || "home", v: v ? decodeURIComponent(v) : "" }; };

async function go() {
  clearTimeout(pollTimer); pollId = null; lastJobHtml = ""; lastPhase = "";
  const { k, v } = route();
  if (k === "invite") return welcome(v);
  if (!me) { try { await loadMe(); } catch { return; } }
  renderChrome(k);
  if (k === "accounts") return accountsView();
  if (k === "history") return historyView();
  if (k === "job" && v) return jobView(v);
  return homeView();
}

async function loadMe() {
  try { me = await api("/api/me"); }
  catch (e) { if (me === null && !$("#banner").hidden) view.innerHTML = retryCard(); throw e; }
}

const retryNote = '<p class="note">Couldn\'t load this. Check your internet, then tap Try again.</p><button type="button" class="btn" data-act="retry" style="margin-top:10px">Try again</button>';
const retryCard = () => '<section class="card"><h2>Can\'t load the app</h2><p class="lede">Check your internet, then try again.</p><button type="button" class="btn primary" data-act="retry">Try again</button></section>';

function show(html, focus) {
  view.innerHTML = html;
  if (focus) view.focus({ preventScroll: true });
}

// ---------- invite ----------
function welcome(token) {
  renderChrome("invite");
  show(`<section class="card"><div class="steplabel">Welcome</div><h2>Hello! Let's get you started</h2>
    <p class="lede">This app turns a product photo into a short video ad. Tap the button to open your account.</p>
    <button type="button" class="btn primary big" data-act="accept">Open my account</button>
    <p class="err" id="inviteErr" role="alert"></p></section>`);
  view.dataset.token = token;
}

function inviteNeeded() {
  clearTimeout(pollTimer); pollId = null;
  renderChrome("invite");
  show(`<section class="card"><h2>You need an invite link</h2>
    <p class="lede">Ask the person who sent you this app for your invite link. Open it on this phone and you're in.</p></section>`, true);
}

// ---------- home ----------
function brandBar() {
  const bs = me.brands;
  if (bs.length < 2) return `<p class="brandbar">Brand: <b>${esc(bs[0].name)}</b></p>`;
  return `<p class="brandbar"><label for="brandSel">Brand</label><select id="brandSel">${bs.map((b) => `<option value="${b.id}" ${b.id === brand().id ? "selected" : ""}>${esc(b.name)}</option>`).join("")}</select></p>`;
}

async function loadAccounts() {
  accounts = null;
  if (!brand()) return;
  try { accounts = (await api(`/api/brands/${brand().id}/accounts`)).accounts; } catch {}
}

async function homeView() {
  if (!brand()) return show('<section class="card"><h2>No brand yet</h2><p class="lede">Ask the person who sent you this app to add you to a brand. Then open the app again.</p></section>');
  show(`${brandBar()}<div id="active"></div><div id="setup"></div><div id="install"></div>
    <section class="card" aria-labelledby="h1s">
      <div class="steplabel">Step 1</div>
      <h2 id="h1s">How long should your ad be?</h2>
      <div class="choices" role="radiogroup" aria-labelledby="h1s">
        <label class="choice"><input type="radio" name="length" value="16"><span class="box"><b>16-second ad</b><small>Uses 1 Google account</small></span></label>
        <label class="choice"><input type="radio" name="length" value="32"><span class="box"><b>32-second reel</b><small>Uses 2 different Google accounts. The second half is made on the second account.</small></span></label>
      </div>
    </section>
    <section class="card" aria-labelledby="h2s">
      <div class="steplabel">Step 2</div>
      <h2 id="h2s">Your ad</h2>
      <div class="photos">
        <div data-photo="productPhoto" data-kind="product" data-name="Product photo"></div>
        <div data-photo="modelPhoto" data-kind="model" data-name="Model photo"></div>
      </div>
      <p class="photoHint">JPG, PNG or WEBP photos, up to 20 MB each.</p>
      <p class="err" id="photoErr" role="alert"></p>
      <label class="lbl" for="productName">Product name</label>
      <input type="text" id="productName" data-field="productName" autocomplete="off" required>
      <label class="lbl" for="productDescription">Product description</label>
      <textarea id="productDescription" data-field="productDescription" required placeholder="What is it, who is it for, its benefits. Only what you write here will be claimed in the ad."></textarea>
      <label class="lbl" for="speech">What should the model say, and how?</label>
      <textarea id="speech" data-field="speech" required placeholder="e.g. Talk like a friend recommending it. Mention stress relief and better sleep."></textarea>
      <span class="lbl" id="langL">Language</span>
      <div class="seg" role="radiogroup" aria-labelledby="langL">
        <label><input type="radio" name="language" value="Hinglish"><span>Hinglish</span></label>
        <label><input type="radio" name="language" value="Hindi"><span>Hindi</span></label>
        <label><input type="radio" name="language" value="English"><span>English</span></label>
      </div>
      <span class="lbl" id="resL">Quality</span>
      <div class="seg" role="radiogroup" aria-labelledby="resL">
        <label><input type="radio" name="resolution" value="720p"><span>720p<small>best</small></span></label>
        <label><input type="radio" name="resolution" value="360p"><span>360p<small>cheap draft, 1/3 the credits</small></span></label>
      </div>
      <p class="cost" id="cost"></p>
      <div class="go">
        <button type="button" class="btn primary big" id="make" aria-describedby="missing makeErr">Make my ad</button>
        <p class="missing" id="missing"></p>
        <p class="err" id="makeErr" role="alert"></p>
      </div>
    </section>`);
  document.querySelectorAll("[data-field]").forEach((el) => { el.value = form[el.dataset.field] || ""; });
  renderInstall();
  renderForm();
  await loadAccounts();
  if (route().k !== "home") return;
  renderForm();
  try {
    const { jobs } = await api("/api/jobs");
    const j = jobs.find((x) => x.status === "active");
    if (j && $("#active")) $("#active").innerHTML = `<section class="card flat"><div class="working" style="padding:0"><span class="spin"></span><span>${j.phase === "confirm" ? "Your script is ready - please check it" : "Your ad is being made"}</span></div><div class="btns" style="margin-top:12px"><a class="btn primary" href="#job=${encodeURIComponent(j.id)}">${j.phase === "confirm" ? "Check the script" : "See progress"}</a></div></section>`;
  } catch {}
}

function setupItems() {
  const items = [], need = form.length === 32 ? 2 : 1, have = signedIn().length;
  if (!me.agy.signedIn && !me.agy.shared) items.push(`<li><span class="ic" aria-hidden="true">1</span><div><b>Sign in to Antigravity</b><p>It writes the script for your ad. Use your own Google account - you only do this once.</p></div><button type="button" class="btn primary small" data-act="agy">Sign in</button></li>`);
  if (accounts && have < need) items.push(`<li><span class="ic" aria-hidden="true">${items.length + 1}</span><div><b>${have === 0 ? "Sign in a Google account" : "Sign in a second Google account"}</b><p>${have === 0 ? `Videos are made in Google Flow with a Google account for ${esc(brand().name)}.` : "A 32-second reel needs 2 different Google accounts. You have 1 signed in."}</p></div><a class="btn primary small" href="#accounts">Go to Accounts</a></li>`);
  if (!unlimited() && me.entitlement.adsLeft < 1) items.push(`<li><span class="ic" aria-hidden="true">${items.length + 1}</span><div><b>No ads left</b><p>Enter a code to make more ads. Ask the person who sent you this app for one.</p></div><button type="button" class="btn primary small" data-act="redeem">Enter a code</button></li>`);
  return items;
}

function renderForm() {
  if (!$("#make")) return;
  document.querySelectorAll("input[type=radio]").forEach((r) => { r.checked = String(form[r.name]) === r.value; });
  document.querySelectorAll("[data-photo]").forEach(renderPhoto);
  $("#photoErr").textContent = [["productPhoto", "Product photo"], ["modelPhoto", "Model photo"]].filter(([f]) => photoErr[f]).map(([f, n]) => n + ": " + photoErr[f]).join(" ");
  const items = setupItems();
  $("#setup").innerHTML = items.length ? `<section class="card" aria-labelledby="hsu"><div class="steplabel">Before you start</div><h2 id="hsu">A few things to set up</h2><ul class="todo">${items.join("")}</ul></section>` : "";
  const per = PER16[form.resolution] || 48;
  const ads = unlimited() ? `Included in your unlimited plan (until ${day(me.entitlement.until)}).` : `Uses 1 of your ads (you have ${me.entitlement.adsLeft}).`;
  $("#cost").innerHTML = (form.length === 16
    ? `This ad uses <b>${per} credits</b> from one Google account.`
    : `This reel uses <b>${per} credits from each account</b> (${per * 2} in total).`) + `<span>${ads}</span>`;
  const m = missing();
  $("#make").disabled = m.length > 0;
  $("#missing").textContent = m.length ? "Still needed: " + listAnd(m) + "." : "Everything is ready.";
}

function missing() {
  const m = [];
  if (!form.productPhoto) m.push(uploading.productPhoto ? "the product photo to finish uploading" : "a product photo");
  if (!form.modelPhoto) m.push(uploading.modelPhoto ? "the model photo to finish uploading" : "a model photo");
  if (!form.productName.trim()) m.push("the product name");
  if (!form.productDescription.trim()) m.push("the product description");
  if (!form.speech.trim()) m.push("what the model should say");
  if (!me.agy.signedIn) m.push(me.agy.shared ? "the script writer to be available (ask the person who sent you this app)" : "sign in to Antigravity");
  const need = form.length === 32 ? 2 : 1;
  if (!accounts) m.push("your Google accounts to load");
  else if (signedIn().length < need) m.push(need === 2 ? "2 signed-in Google accounts" : "a signed-in Google account");
  if (!unlimited() && me.entitlement.adsLeft < 1) m.push("an ad code");
  return m;
}

function renderPhoto(box) {
  const field = box.dataset.photo, p = form[field], name = box.dataset.name, id = "file-" + field;
  const html = `<label class="lbl" for="${id}">${name}</label>` +
    `<label class="drop ${p ? "has" : ""}">` +
      `<input type="file" id="${id}" accept="image/*">` +
      (p ? `<img src="${esc(p.url)}" alt="${name}">`
         : uploading[field] ? '<span class="spin lg"></span><b>Uploading…</b>'
         : '<span class="plus" aria-hidden="true">+</span><b>Add a photo</b><span>Take one or choose from your gallery</span>') +
    `</label>` +
    (p ? `<div class="photoBar"><span>Added ✓</span><button type="button" class="link" data-change="${id}" aria-label="Change ${name.toLowerCase()}">Change</button></div>` : "");
  if (box.dataset.html === html) return;
  box.innerHTML = html; box.dataset.html = html;
  const drop = $(".drop", box), input = $("input", box);
  input.onchange = () => { const f = input.files[0]; input.value = ""; if (f) upload(box, f); }; // reset so the same file can be picked again
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); e.dataTransfer.files[0] && upload(box, e.dataTransfer.files[0]); };
  const img = $("img", box);
  if (img) img.onerror = () => { form[field] = null; saveDraft(); box.dataset.html = ""; renderForm(); }; // upload gone on the server
  if (p) drop.onclick = (e) => { if (e.target !== input) e.preventDefault(); }; // only "Change" replaces a chosen photo
}

const isHeic = (f) => /image\/hei[cf]/i.test(f.type) || /\.hei[cf]$/i.test(f.name);

// iPhone photos can be HEIC. Browsers that can show them can redraw them as JPEG.
async function heicToJpeg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext("2d").drawImage(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.9));
    if (!blob) throw new Error("no blob");
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  } finally { URL.revokeObjectURL(url); }
}

async function upload(box, file) {
  const field = box.dataset.photo;
  photoErr[field] = "";
  if (isHeic(file)) {
    try { file = await heicToJpeg(file); }
    catch { photoErr[field] = "this iPhone photo (HEIC) couldn't be opened here. Take a screenshot of it and choose the screenshot instead, or set iPhone Settings > Camera > Formats to Most Compatible."; }
  }
  if (!photoErr[field] && !TYPES.includes(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) photoErr[field] = "Please choose a JPG, PNG or WEBP photo.";
  else if (!photoErr[field] && file.size > MAX_BYTES) photoErr[field] = "That photo is too big. Please choose one under 20 MB.";
  if (photoErr[field]) return renderForm();
  uploading[field] = true; form[field] = null; renderForm();
  try {
    const r = await api("/api/upload?kind=" + box.dataset.kind, file);
    form[field] = { path: r.path, url: r.url }; saveDraft();
  } catch (e) { photoErr[field] = e.message; }
  uploading[field] = false; renderForm();
}

async function makeAd(btn) {
  $("#makeErr").textContent = "";
  btn.disabled = true;
  try {
    const { job } = await api("/api/jobs", {
      brandId: brand().id, length: form.length, resolution: form.resolution, language: form.language,
      productName: form.productName.trim(), productDescription: form.productDescription.trim(), speech: form.speech.trim(),
      productPhoto: form.productPhoto.path, modelPhoto: form.modelPhoto.path,
    });
    location.hash = "#job=" + encodeURIComponent(job.id);
    window.scrollTo(0, 0);
  } catch (e) { $("#makeErr").textContent = e.message; btn.disabled = false; }
}

// ---------- install hints ----------
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone || matchMedia("(display-mode: standalone)").matches;

function renderInstall() {
  const el = $("#install");
  if (!el) return;
  if (installEvt) el.innerHTML = '<section class="card flat"><b>Put this app on your home screen</b><p class="small">It opens like a normal app.</p><div class="btns" style="margin-top:10px"><button type="button" class="btn primary" data-act="install">Install app</button></div></section>';
  else if (isIOS() && !standalone() && !localStorage.getItem(IOS_TIP)) el.innerHTML = '<section class="card flat"><b>Put this app on your home screen</b><p class="small">In Safari, tap <b>Share</b> (the square with an arrow), then <b>Add to Home Screen</b>.</p><div class="btns" style="margin-top:10px"><button type="button" class="btn" data-act="iosTip">Got it</button></div></section>';
  else el.innerHTML = "";
}

// ---------- accounts ----------
async function accountsView() {
  if (!brand()) return homeView();
  show(`${brandBar()}<section class="card" aria-labelledby="hac">
      <h2 id="hac">Google accounts</h2>
      <p class="lede">Your videos are made in Google Flow with these Google accounts. Sign in once - it stays signed in.</p>
      <p class="say">A 32-second reel needs 2 different Google accounts.</p>
      <div id="accts" style="margin-top:14px"><p class="since">Loading…</p></div>
      <h3><label for="newLabel">Add a Google account</label></h3>
      <p class="note" style="margin-bottom:8px">Give it a name you'll recognise, like "Shop Gmail".</p>
      <div class="addrow"><input type="text" id="newLabel" maxlength="40" autocomplete="off" placeholder="Name for this account"><button type="button" class="btn primary" data-act="addAcct">Add a Google account</button></div>
      <p class="err" id="addErr" role="alert"></p>
    </section>${me.agy.shared ? "" : `
    <section class="card" aria-labelledby="hag">
      <h2 id="hag">Script writing</h2>
      <p class="lede">Antigravity writes the script for your ads, using your own Google account.</p>
      <div class="acct"><div class="who"><b>Antigravity</b>${me.agy.signedIn ? '<span class="badge ok">Signed in ✓</span>' : '<span class="badge">Not signed in</span>'}</div>
      ${me.agy.email ? `<p class="note">${esc(me.agy.email)}</p>` : ""}
      <div class="btns"><button type="button" class="btn ${me.agy.signedIn ? "" : "primary"}" data-act="agy">${me.agy.signedIn ? "Sign in again" : "Sign in"}</button></div></div>
    </section>`}`);
  await loadAccounts();
  renderAccounts();
}

function renderAccounts(errFor, err) {
  const el = $("#accts");
  if (!el) return;
  if (!accounts) { el.innerHTML = retryNote; return; }
  if (!accounts.length) { el.innerHTML = '<p class="note">No Google accounts yet. Add one below.</p>'; return; }
  el.innerHTML = accounts.map((a) => {
    const badge = a.busy ? '<span class="badge busy">Making an ad now</span>' : a.signedIn ? '<span class="badge ok">Signed in ✓</span>' : '<span class="badge">Not signed in</span>';
    const credits = a.credits != null ? `${a.credits.toLocaleString("en-IN")} credits left` : "";
    const checked = a.checked ? "Checked " + when(a.checked) : "";
    return `<div class="acct"><div class="who"><b>${esc(a.label)}</b>${badge}<button type="button" class="link" data-remove="${a.id}" ${a.busy ? "disabled" : ""} aria-label="Remove ${esc(a.label)}">Remove</button></div>` +
      (credits || checked ? `<p class="note">${[credits, checked].filter(Boolean).join(" · ")}</p>` : "") +
      (a.message ? `<p class="say">${esc(a.message)}</p>` : "") +
      `<div class="btns"><button type="button" class="btn ${a.signedIn ? "" : "primary"}" data-signin="${a.id}" ${a.busy ? "disabled" : ""}>${a.signedIn ? "Sign in again" : "Sign in"}</button>` +
      `<button type="button" class="btn" data-check="${a.id}" ${a.busy ? "disabled" : ""}>Check again</button></div>` +
      `<p class="err" role="alert">${errFor === a.id ? esc(err) : ""}</p></div>`;
  }).join("");
}

// ---------- sheets ----------
const sheet = $("#sheet");
function openSheet(title, html, { full = false, locked = false } = {}) {
  $("#sheetTitle").textContent = title;
  $("#sheetBody").innerHTML = html;
  sheet.classList.toggle("full", full);
  sheet.dataset.locked = locked ? "1" : "";
  $("#sheetX").hidden = locked;
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
  return $("#sheetBody");
}
function closeSheet() {
  if (closeSignin) { try { closeSignin(); } catch {} closeSignin = null; }
  if (sheet.open) sheet.close();
  $("#sheetBody").innerHTML = "";
}
sheet.addEventListener("cancel", (e) => { if (sheet.dataset.locked) e.preventDefault(); else { e.preventDefault(); closeSheet(); } });
sheet.addEventListener("click", (e) => { if (e.target === sheet && !sheet.dataset.locked) closeSheet(); }); // tap on the dimmed area
$("#sheetX").onclick = closeSheet;

const loadSignin = () => import("./signin.js");
const keepClose = (h) => Promise.resolve(h).then((x) => { closeSignin = typeof x === "function" ? x : x && typeof x.close === "function" ? () => x.close() : null; });

async function googleSignin(id) {
  const a = (accounts || []).find((x) => x.id === id);
  const body = openSheet("Sign in: " + (a ? a.label : "Google account"),
    '<p class="lede" style="margin:0 0 12px">Sign in to the Google account you want to use for this brand. Tap and type on the screen below like normal.</p><div id="signinBox"></div>', { full: true });
  try {
    const { openSignin } = await loadSignin();
    keepClose(openSignin($("#signinBox", body), id, { onDone: async () => { closeSheet(); await loadAccounts(); renderAccounts(); say("Google account checked."); } }));
  } catch { $("#signinBox", body).innerHTML = '<p class="err">Sign-in couldn\'t start. Please close this and try again.</p>'; }
}

async function agySignin() {
  const body = openSheet("Sign in to Antigravity", '<p class="lede" style="margin:0 0 12px">Antigravity writes the script for your ads. Sign in with your own Google account.</p><div id="agyBox"></div>', { full: true });
  try {
    const { openAgySignin } = await loadSignin();
    keepClose(openAgySignin($("#agyBox", body), { onDone: async () => { closeSheet(); me = await api("/api/me").catch(() => me); say("Antigravity signed in."); go(); } }));
  } catch { $("#agyBox", body).innerHTML = '<p class="err">Sign-in couldn\'t start. Please close this and try again.</p>'; }
}

const fmtCode = (v) => v.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 16).replace(/(.{4})(?=.)/g, "$1-");

function redeemSheet() {
  openSheet("Enter your code", `<p class="lede" style="margin:0 0 14px">Type the code you were given. It looks like <b>ABCD-EFGH-JKMN-PQRS</b>.</p>
    <label class="lbl" for="code" style="margin-top:0">Your code</label>
    <input type="text" id="code" class="code" inputmode="text" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" maxlength="19" placeholder="XXXX-XXXX-XXXX-XXXX">
    <div class="btns col"><button type="button" class="btn primary big" data-act="useCode" disabled>Use code</button></div>
    <p class="err" id="codeErr" role="alert" style="margin-top:12px"></p>`);
  const input = $("#code");
  input.oninput = () => { input.value = fmtCode(input.value); $("[data-act=useCode]").disabled = input.value.length !== 19; $("#codeErr").textContent = ""; };
  input.onkeydown = (e) => { if (e.key === "Enter" && input.value.length === 19) $("[data-act=useCode]").click(); };
  input.focus();
}

async function useCode(btn) {
  btn.disabled = true;
  try {
    const { entitlement } = await api("/api/codes/redeem", { code: $("#code").value });
    me.entitlement = entitlement;
    renderChrome(route().k);
    $("#sheetBody").innerHTML = `<p class="okmsg">Done ✓</p><p class="big-ok">${unlimited() ? "You can make unlimited ads until " + day(entitlement.until) + "." : "You now have " + plural(entitlement.adsLeft, "ad") + "."}</p><div class="btns col"><button type="button" class="btn primary big" data-act="closeSheet">Make an ad</button></div>`;
    say("Code accepted. " + entText());
    renderForm();
  } catch (e) { $("#codeErr").textContent = e.message; btn.disabled = false; }
}

// ---------- job: writing, confirm, progress, result ----------
const label = (j, clip) => ((j.plan || []).find((p) => p.clip === clip) || {}).accountLabel || "your account";
const secs = (ms) => { const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60); return (m ? m + " min " : "") + (s % 60) + " s"; };
const elapsed = (j) => (j.status === "active" ? "Time so far: " + secs(Date.now() - j.created) : "Made in " + secs(j.updated - j.created));

function headline(j) {
  const p = j.progress || {};
  switch (j.phase) {
    case "writing": return "Writing the script…";
    case "confirm": return "Your script is ready";
    case "queued": return "Waiting to start…";
    case "switching": return "Switching to " + label(j, p.clip);
    case "clip": return `Making clip ${p.clip} of ${p.of || (j.plan || []).length} on ${label(j, p.clip)}`;
    case "joining": return "Joining clips";
  }
  return "Working…";
}

function stepRow(cls, icon, title, sub, status) {
  return `<li class="${cls}"><span class="ic" aria-hidden="true">${icon}</span><span class="t"><b>${esc(title)}</b>${sub ? `<small>${esc(sub)}</small>` : ""}</span><span class="st">${status}</span></li>`;
}
const SPIN = '<span class="spin"></span>';
function stateRow(st, icon, title, sub, nowWord) {
  return stepRow(st, st === "ok" ? "✓" : st === "now" ? SPIN : icon, title, sub, st === "ok" ? "Done ✓" : st === "now" ? nowWord : "Waiting");
}

function steps(j) {
  const cur = (j.progress && j.progress.clip) || 0, after = ["joining", "done"].includes(j.phase), plan = j.plan || [];
  const rows = [stateRow(j.phase === "writing" ? "now" : "ok", "✎", "Writing the script", "", "Writing…")];
  plan.forEach((p, i) => {
    if (i > 0 && plan[i - 1].accountId !== p.accountId) {
      const st = after || cur > p.clip || (cur === p.clip && j.phase === "clip") ? "ok" : cur === p.clip && j.phase === "switching" ? "now" : "";
      rows.push(stateRow(st, "⇄", "Switching to " + p.accountLabel, "", "Switching…"));
    }
    const st = after || cur > p.clip ? "ok" : cur === p.clip && j.phase === "clip" ? "now" : "";
    rows.push(stateRow(st, String(p.clip), `Clip ${p.clip} of ${plan.length}`, `${p.seconds} seconds · ${p.accountLabel}`, "Making…"));
  });
  rows.push(stateRow(j.phase === "joining" ? "now" : j.phase === "done" ? "ok" : "", "⧉", "Joining clips", "Putting your ad together", "Joining…"));
  return `<ol class="steps">${rows.join("")}</ol>`;
}

const canShareFiles = () => { try { return !!navigator.canShare && navigator.canShare({ files: [new File([""], "ad.mp4", { type: "video/mp4" })] }); } catch { return false; } };
const fileName = (j) => ((j.input && j.input.productName) || "ugc-ad").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-ad.mp4";
const jobError = (j) => errText(j.error) || "Something went wrong.";
const CALM = '<p class="calm">You can close the app - your video keeps being made.</p>';

function jobHtml(j) {
  const h = (t) => `<h2 tabindex="-1">${t}</h2>`;
  const cancel = '<div class="btns"><button type="button" class="btn" data-act="cancelJob">Cancel</button></div><p class="err" id="actErr" role="alert"></p>';
  if (j.status === "done" && j.result) {
    const share = canShareFiles() ? '<button type="button" class="btn" data-act="share">Share</button>' : "";
    return h(`Your ${j.result.seconds ? Math.round(j.result.seconds) + "-second " : ""}ad is ready ✓`) +
      `<div class="frame"><video controls playsinline preload="metadata" src="${esc(j.result.url)}" aria-label="Your finished ad"></video></div>` +
      `<p class="since" style="text-align:center;margin-top:8px">${esc(j.input && j.input.productName)} · ${elapsed(j)}</p>` +
      `<div class="btns col"><a class="btn primary big" href="${esc(j.result.url)}" download="${esc(fileName(j))}">Download</a>${share}<a class="btn" href="#home">Make another ad</a></div>` +
      '<p class="err" id="actErr" role="alert"></p>';
  }
  if (j.status === "failed") {
    return h("The ad was stopped") + `<div class="stop"><b>✗ ${esc(jobError(j))}</b>${j.refunded ? "<p>Your ad was given back - you can try again.</p>" : "<p>You can try again.</p>"}</div>` +
      '<div class="btns col"><a class="btn primary big" href="#home">Try again</a><a class="btn" href="#history">My ads</a></div>';
  }
  if (j.status === "cancelled") return h("Cancelled") + '<p class="big-ok">Cancelled - nothing was spent.</p><div class="btns col"><a class="btn primary big" href="#home">Make another ad</a></div>';
  if (j.phase === "writing") {
    return h("Getting ready") + `<div class="working"><span class="spin lg"></span><span>Writing the script…</span></div>` +
      `<p class="since">This takes about a minute. ${elapsed(j)}</p>` + CALM + cancel;
  }
  if (j.phase === "confirm") {
    return h("Your script is ready") + '<p class="lede">Read it through. Nothing is spent until you press Confirm.</p>' +
      '<div class="btns col"><button type="button" class="btn primary big" data-act="showConfirm">See the script</button></div>';
  }
  return h("Making your ad") + `<div class="working"><span class="spin"></span><span>${esc(headline(j))}</span></div>` +
    (j.progress && j.progress.message && j.progress.message !== headline(j) ? `<p class="since" style="margin:-6px 0 10px">${esc(j.progress.message)}</p>` : "") +
    CALM + steps(j) + `<p class="since" style="margin-top:12px">${elapsed(j)}</p>` + (j.phase === "queued" ? cancel : "");
}

function confirmHtml(j) {
  const lines = (j.script && j.script.clips) || [], plan = j.plan || [];
  const per = {};
  plan.forEach((p) => { per[p.accountLabel] = (per[p.accountLabel] || 0) + p.credits; });
  const total = j.creditsTotal ?? plan.reduce((s, p) => s + p.credits, 0);
  const left = me.entitlement.adsLeft;
  const uses = unlimited() ? `Included in your unlimited plan (until ${day(me.entitlement.until)}).` : `Uses <b>1 of your ads</b>. You'll have ${left - 1} left.`;
  return '<p class="lede" style="margin:0 0 12px">Read it through. Nothing is spent until you press Confirm.</p>' +
    `<ol class="lines">${lines.map((l, i) => { const p = plan[i] || {}; return `<li><span class="meta">Clip ${i + 1} · ${p.seconds || 8} seconds · ${esc(p.accountLabel || "")}</span><q>${esc(l.line)}</q></li>`; }).join("")}</ol>` +
    '<h3 style="margin-top:0">What it will cost</h3>' +
    `<ul class="sum">${Object.entries(per).map(([a, c]) => `<li><span>${esc(a)}</span><span>${c} credits</span></li>`).join("")}<li><span>Total</span><span>${total} credits</span></li></ul>` +
    `<p class="uses">${uses}</p>` +
    '<div class="btns col"><button type="button" class="btn primary big" data-act="confirmJob">Confirm - make the video</button><button type="button" class="btn" data-act="cancelJob">Cancel</button></div>' +
    '<p class="err" id="confirmErr" role="alert" style="margin-top:10px"></p>';
}

function liveText(j) {
  if (j.status === "done") return "Your ad is ready.";
  if (j.status === "failed") return "The ad was stopped. " + jobError(j);
  if (j.status === "cancelled") return "Cancelled. Nothing was spent.";
  if (j.phase === "confirm") return "Your script is ready. Please check it and press Confirm.";
  return headline(j);
}

let currentJob = null;
function renderJob(j) {
  currentJob = j;
  const html = jobHtml(j);
  if (html !== lastJobHtml) {
    const err = $("#actErr") ? $("#actErr").textContent : "";
    show(`<section class="card" id="job">${html}</section>`);
    lastJobHtml = html;
    if ($("#actErr")) $("#actErr").textContent = err;
  }
  const phaseKey = j.status + j.phase;
  if (phaseKey !== lastPhase) {
    if (lastPhase) $("#job h2").focus();
    lastPhase = phaseKey;
    say(liveText(j));
  }
  if (j.phase === "confirm" && j.status === "active" && confirmShownFor !== j.id) { confirmShownFor = j.id; openSheet("Here's your script", confirmHtml(j), { locked: true }); }
  if (j.phase !== "confirm" && sheet.open && sheet.dataset.locked) closeSheet();
}

async function jobView(id) {
  pollId = id;
  show('<p class="since" style="padding:24px 0">Loading…</p>');
  pollJob(id);
}

async function pollJob(id) {
  clearTimeout(pollTimer);
  if (pollId !== id || document.hidden) return; // resumes on visibilitychange
  let j = null;
  try { j = (await api("/api/jobs/" + encodeURIComponent(id))).job; }
  catch (e) {
    if (e.status === 404) { pollId = null; return show('<section class="card"><h2>We couldn\'t find that ad</h2><div class="btns"><a class="btn primary" href="#history">My ads</a></div></section>'); }
    if (e.status === undefined && !lastJobHtml && !$("#banner").hidden) show(retryCard());
  }
  if (pollId !== id) return;
  if (j) renderJob(j);
  if (!j || j.status === "active") pollTimer = setTimeout(() => pollJob(id), 3000);
  else pollId = null;
}

document.addEventListener("visibilitychange", () => { if (!document.hidden && pollId) pollJob(pollId); });

async function jobAction(path, btn, errEl) {
  btn.disabled = true;
  try {
    const { job } = await api(path, {});
    if (path.endsWith("/confirm")) me = await api("/api/me").catch(() => me);
    closeSheet();
    renderChrome("job");
    renderJob(job);
    if (job.status === "active") { pollId = job.id; pollTimer = setTimeout(() => pollJob(job.id), 3000); }
  } catch (e) { btn.disabled = false; if (errEl) errEl.textContent = e.message; }
}

async function shareVideo(btn) {
  const j = currentJob;
  btn.disabled = true;
  try {
    const r = await fetch(j.result.url, { credentials: "same-origin" });
    if (!r.ok) throw new Error();
    const file = new File([await r.blob()], fileName(j), { type: "video/mp4" });
    await navigator.share({ files: [file], title: (j.input && j.input.productName) || "My ad" });
  } catch (e) {
    if (e && e.name !== "AbortError") $("#actErr").textContent = "Couldn't share the video. Try Download instead.";
  }
  btn.disabled = false;
}

// ---------- history ----------
function statusBadge(j) {
  if (j.status === "done") return '<span class="badge ok">Ready ✓</span>';
  if (j.status === "failed") return '<span class="badge bad">Stopped</span>';
  if (j.status === "cancelled") return '<span class="badge">Cancelled</span>';
  return `<span class="badge busy">${j.phase === "confirm" ? "Check script" : "Making…"}</span>`;
}

async function historyView() {
  show('<section class="card" aria-labelledby="hh"><h2 id="hh">My ads</h2><div id="hist"><p class="since">Loading…</p></div></section>');
  let jobs;
  try { jobs = (await api("/api/jobs")).jobs; } catch { if ($("#hist")) $("#hist").innerHTML = retryNote; return; }
  if (!$("#hist")) return;
  const names = Object.fromEntries(me.brands.map((b) => [b.id, b.name]));
  $("#hist").innerHTML = jobs.length ? `<ul class="rows">${jobs.map((j) => {
    const len = j.input && j.input.length ? j.input.length + " s" : "";
    const sub = [len, when(j.created)].filter(Boolean).join(" · ");
    return `<li><a class="row" href="#job=${encodeURIComponent(j.id)}"><span class="t"><b>${esc((j.input && j.input.productName) || "Ad")}</b><small>${esc(sub)}</small>${me.brands.length > 1 ? `<small style="display:block">${esc(names[j.brandId] || "")}</small>` : ""}</span>${statusBadge(j)}<span class="chev" aria-hidden="true">›</span></a></li>`;
  }).join("")}</ul>` : '<p class="empty">No ads yet. Your ads will show up here.</p>';
}

// ---------- events ----------
document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.id === "brandSel") { localStorage.setItem(BRAND, t.value); return go(); }
  if (t.type === "radio") { form[t.name] = t.name === "length" ? Number(t.value) : t.value; saveDraft(); renderForm(); }
});
document.addEventListener("input", (e) => {
  const f = e.target.dataset && e.target.dataset.field;
  if (f) { form[f] = e.target.value; saveDraft(); renderForm(); }
});

document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.id === "ent") return redeemSheet();
  if (b.id === "make") return makeAd(b);
  if (b.dataset.change) return document.getElementById(b.dataset.change).click();
  if (b.dataset.signin) return googleSignin(Number(b.dataset.signin));
  if (b.dataset.check) {
    const id = Number(b.dataset.check);
    b.disabled = true; b.textContent = "Checking…";
    try { const { account } = await api(`/api/accounts/${id}/check`, {}); accounts = accounts.map((a) => (a.id === id ? account : a)); renderAccounts(); say("Checked " + account.label + "."); }
    catch (err) { renderAccounts(id, err.message); }
    return;
  }
  if (b.dataset.remove) {
    const id = Number(b.dataset.remove), a = accounts.find((x) => x.id === id);
    if (!confirm(`Remove "${a.label}" from ${brand().name}? You can add it again later.`)) return;
    try { await api(`/api/accounts/${id}`, undefined, "DELETE"); accounts = accounts.filter((x) => x.id !== id); renderAccounts(); say("Removed."); }
    catch (err) { renderAccounts(id, err.message); }
    return;
  }
  switch (b.dataset.act) {
    case "retry": offline(false); return go();
    case "accept": {
      b.disabled = true;
      try { await api("/api/invite/accept", { token: view.dataset.token }); me = null; history.replaceState(null, "", location.pathname + "#home"); go(); }
      catch (err) { $("#inviteErr").textContent = err.message + " If it keeps happening, ask the person who sent you this app for a new invite link."; b.disabled = false; }
      return;
    }
    case "agy": return agySignin();
    case "redeem": return redeemSheet();
    case "useCode": return useCode(b);
    case "closeSheet": closeSheet(); if (route().k !== "home") location.hash = "#home"; return;
    case "addAcct": {
      const input = $("#newLabel"), lab = input.value.trim();
      $("#addErr").textContent = lab ? "" : "Please type a name for the account first.";
      if (!lab) return input.focus();
      b.disabled = true;
      try { const { account } = await api(`/api/brands/${brand().id}/accounts`, { label: lab }); accounts = [...(accounts || []), account]; input.value = ""; renderAccounts(); say("Added " + account.label + ". Now sign in to it."); }
      catch (err) { $("#addErr").textContent = err.message; }
      b.disabled = false;
      return;
    }
    case "showConfirm": return currentJob && openSheet("Here's your script", confirmHtml(currentJob), { locked: true });
    case "confirmJob": return jobAction(`/api/jobs/${encodeURIComponent(currentJob.id)}/confirm`, b, $("#confirmErr"));
    case "cancelJob": return jobAction(`/api/jobs/${encodeURIComponent(currentJob.id)}/cancel`, b, $("#confirmErr") || $("#actErr"));
    case "share": return shareVideo(b);
    case "install": installEvt.prompt(); installEvt = null; return renderInstall();
    case "iosTip": localStorage.setItem(IOS_TIP, "1"); return renderInstall();
  }
});

addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; renderInstall(); });
addEventListener("appinstalled", () => { installEvt = null; renderInstall(); });
addEventListener("hashchange", () => { closeSheet(); go(); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
go();
