// UGC Ad Maker Cloud: the phone app. One question at a time. Contract: docs/cloud-plan.md.
// Screens (the part after #): home = step 1, step=2..4, job=ID (script check, making, ready), history, accounts, account=ID,
// people (the owner's page), invite=TOKEN. Sheets and the Google sign-in are one <dialog> with its own history entry, so phone Back closes them.
import { HOME, media, server, setAt, signedInAt, signInAt, where } from "./net.js";

const TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 20 * 1024 * 1024;
const DRAFT = "ugc-cloud-draft", BRAND = "ugc-cloud-brand", TIP = "ugc-cloud-ios-tip";
const PER16 = { "720p": 48, "360p": 16 }; // Google credits per 16 seconds on one account (same as the desktop app)
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const view = $("#view");

let me = null;         // GET /api/me
let accounts = null;   // accounts of the current brand, always the newest seen
let jobs = null;       // GET /api/jobs, for "My ads" and the "being made" card
let job = null;        // the ad on screen
let installEvt = null; // Android "Add to Home screen" prompt
let creditsUntil = 0;  // just after a sign-in the server reads the credits in the background: ask again until then

const form = { length: 16, language: "Hinglish", resolution: "720p", productName: "", productDescription: "", speech: "", productPhoto: null, modelPhoto: null };
try { Object.assign(form, JSON.parse(localStorage.getItem(DRAFT)) || {}); } catch {}
form.length = Number(form.length) === 32 ? 32 : 16;
if (!PER16[form.resolution]) form.resolution = "720p";
const saveDraft = () => localStorage.setItem(DRAFT, JSON.stringify(form));
const uploading = {}, fieldErr = {};

// ---------- talking to the server ----------
async function api(path, body, method) {
  method = method || (body === undefined ? "GET" : "POST");
  const opt = { method, headers: { accept: "application/json" } };
  if (method !== "GET") opt.headers["x-ugc"] = "1";
  if (body instanceof Blob) { opt.headers["content-type"] = body.type || "application/octet-stream"; opt.body = body; }
  else if (body !== undefined) { opt.headers["content-type"] = "application/json"; opt.body = JSON.stringify(body); }
  if (HOME && !signedInAt()) { signedOut(); throw Object.assign(new Error("Please sign in."), { status: 401 }); }
  let r;
  try { r = await server(path, opt); }
  catch {
    if (HOME && path === "/api/me" && navigator.onLine) await stillThere();
    offline(true); throw new Error("Couldn't reach the app. Please check your internet and try again."); }
  offline(false);
  let data = {};
  try { data = await r.json(); } catch {}
  if (r.status === 401 && path !== "/api/invite/accept") { me = null; setAt(null); signedOut(); throw Object.assign(new Error(data.error || "Please sign in again."), { status: 401 }); }
  if (!r.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: r.status });
  return data;
}

// The container did not answer at all. Asleep and turned off (or deleted) looks like no internet from here, so ask the owner's server.
async function stillThere() {
  const e = await where(signedInAt().login).then(() => null, (x) => x);
  if (!e || (e.status !== 400 && e.status !== 403)) return;
  setAt(null); signedOut(); $("#lgErr").textContent = e.message;
  throw Object.assign(e, { status: 401 });
}

function offline(on) {
  const b = $("#banner");
  if (on === !b.hidden) return;
  b.hidden = !on;
  b.innerHTML = on ? '<span>No internet. We will keep trying.</span><button type="button" class="btn small" data-act="retry">Try again</button>' : "";
}

const jobPath = (id, action = "") => `/api/jobs/${encodeURIComponent(id)}${action}`;

// Every answer about an ad also carries its brand's accounts and the ads left: use them everywhere at once.
function absorb(d) {
  if (d.entitlement && me) me.entitlement = d.entitlement;
  if (d.accounts && d.job && brand() && d.job.brandId === brand().id) accounts = d.accounts;
  if (d.job && jobs) jobs = jobs.some((j) => j.id === d.job.id) ? jobs.map((j) => (j.id === d.job.id ? d.job : j)) : [d.job, ...jobs];
}
const loadMe = async () => { me = await api("/api/me"); };
const loadJobs = async () => { jobs = (await api("/api/jobs")).jobs; };
async function loadAccounts() {
  const b = brand();
  if (!b) return;
  const list = (await api(`/api/brands/${b.id}/accounts`)).accounts;
  if (brand().id === b.id) accounts = list;
}

// ---------- small helpers ----------
const day = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const dayWord = (ms) => { const n = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 864e5); return n === 0 ? "Today" : n === 1 ? "Yesterday" : day(ms); };
const plural = (n, w) => `${n.toLocaleString("en-US")} ${w}${n === 1 ? "" : "s"}`;
const unlimited = () => me.entitlement.until > Date.now();
const noEnd = () => me.entitlement.until > Date.now() + 3650 * 864e5; // only the daily limit counts
const brand = () => me && (me.brands.find((b) => b.id === Number(localStorage.getItem(BRAND))) || me.brands[0]);
const signedIn = () => (accounts || []).filter((a) => a.signedIn);
const need = () => (form.length === 32 ? 2 : 1);
const countWords = (t) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length; // same rule as the server
const say = (text) => { $("#live").textContent = text; };

const P = { // icon paths
  back: "M15 5l-7 7 7 7", next: "M9 5l7 7-7 7", x: "M6 6l12 12M18 6L6 18", plus: "M12 5v14M5 12h14", check: "M5 12.5l4.5 4.5L19 7.5",
  pen: "M4 20l1-4L16 5l3 3L8 19z", save: "M12 4v12M6.5 11l5.5 5.5 5.5-5.5M5 20.5h14", share: "M12 15V4M7.5 8L12 3.5 16.5 8M5 12v8h14v-8",
  user: "M12 4a4 4 0 100 8 4 4 0 000-8M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7",
};
const icon = (name, size = 24, w = 2) => `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" stroke-width="${w}" aria-hidden="true"><path d="${P[name]}"/></svg>`;
const playIcon = (size) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4l13 8-13 8z"/></svg>`;
const act = (name, text, cls = "") => `<button type="button" class="btn ${cls}" data-act="${name}">${text}</button>`;

// Changes a part of the screen only when it really changed, and keeps the focus where it was.
function put(el, html) {
  if (!el || el._html === html) return;
  const f = document.activeElement, key = el.contains(f) && (f.id ? "#" + CSS.escape(f.id) : f.dataset.act ? `[data-act="${f.dataset.act}"]` : f.getAttribute("href") ? `[href="${f.getAttribute("href")}"]` : null);
  el.innerHTML = html;
  el._html = html;
  if (key) $(key, el)?.focus({ preventScroll: true });
}

function show(html) {
  view.innerHTML = html;
  scrollTo(0, 0);
}
const screen = (top, body, foot = "", cls = "") => `<div class="scr ${cls}">${top}<div class="body">${body}</div>${foot ? `<div class="foot">${foot}</div>` : ""}</div>`;
const backBtn = `<button type="button" class="iconbtn" data-act="back" aria-label="Back">${icon("back")}</button>`;
const stepTop = (n) => `<header class="steptop"><div class="bar">${n > 1 ? backBtn : "<span></span>"}<span>Step ${n} of 4</span><span></span></div><div class="prog" aria-hidden="true">${[1, 2, 3, 4].map((i) => `<i class="${i <= n ? "on" : ""}"></i>`).join("")}</div></header>`;
const title = (h, p = "") => `<div class="title"><h1>${h}</h1>${p ? `<p>${p}</p>` : ""}</div>`;
const nextBtn = (n, text = "Next") => `<p class="err" id="stepErr" role="alert"></p><button type="button" class="btn primary" id="next" data-next="${n}">${text}</button>`;
const message = (h, p, foot = "") => screen("", `<div class="center">${title(h, p)}</div>`, foot);
const retryCard = () => message("Can't load the app", "Check your internet, then try again.", act("retry", "Try again", "primary"));
const LOADING = '<p class="loading">Loading…</p>';

// ---------- moving between screens ----------
const route = () => { const [k, v] = location.hash.slice(1).split("="); return { k: k || "home", v: v ? decodeURIComponent(v) : "" }; };
let pos = null; // how many of our screens are behind this one (kept in history.state)
const swap = (hash) => { history.replaceState({ i: pos ?? 0 }, "", hash); return go(); };
function back(fallback) { if (pos > 0) history.back(); else swap(fallback); }

function chrome(k) {
  const tab = k === "account" || k === "people" ? "accounts" : k, on = !!me && ["home", "history", "accounts"].includes(tab);
  $("#tabs").hidden = !on;
  document.body.classList.toggle("notabs", !on);
  document.querySelectorAll("[data-tab]").forEach((a) => { if (a.dataset.tab === tab) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
}

let visit = 0; // a newer screen makes everything an older one still waits for worthless
async function go() {
  const mine = ++visit, { k, v } = route(), first = pos === null;
  clearTimeout(timer);
  if (history.state?.i == null) history.replaceState({ i: first ? 0 : pos + 1 }, "");
  pos = history.state.i;
  jobKind = "";
  if (k === "invite") return welcome(v);
  try {
    if (!me) { show(LOADING); await loadMe(); }
    if (mine !== visit) return;
    if (!brand()) { chrome(""); return show(message("Almost there", "Ask the person who sent you this app to finish setting you up. Then open the app again.", act("retry", "Try again", "primary"))); }
    if (k === "step") {
      // Nobody gets past step 1 without enough signed-in accounts, ads and credits; nor past a step that is not filled in.
      if (!accounts) { show(LOADING); await loadAccounts(); }
      if (mine !== visit) return;
      const n = Math.min(4, Math.max(2, Number(v) || 2)), bad = [2, 3].find((s) => s < n && stepMissing(s));
      if (stop()) return swap("#home");
      if (bad) return swap("#step=" + bad);
      chrome(k);
      stepView(n);
    } else {
      chrome(k);
      if (k === "job" && v) { job = null; show(LOADING); }
      else if (k === "history") historyView();
      else if (k === "accounts") accountsView();
      else if (k === "account") accountView();
      else if (k === "people" && me.user.admin) peopleView();
      else homeView();
    }
    if (!first) view.focus({ preventScroll: true });
    if (k !== "step") refresh();
  } catch (e) {
    if (mine === visit && !(e.status === 401)) show(retryCard());
  }
}

const paint = () => ({ home: paintHome, history: paintHistory, accounts: paintAccounts, account: paintAccount, people: paintPeople }[route().k] || (() => {}))();

// ---------- live numbers ----------
// While an ad is being made: ask every 3 s (5 s on Account). Its answer carries the credits and the ads left.
let timer = 0;
const working = (j) => j.status === "active" && j.phase !== "confirm";

async function refresh() { // a screen was opened, or the phone came back to the app
  const mine = visit, { k } = route();
  if (k === "job") return tick();
  await Promise.allSettled([loadMe(), loadAccounts(), loadJobs(), ...(k === "people" ? [loadPeople()] : [])]);
  if (mine !== visit || !me) return;
  paint();
  timer = setTimeout(tick, 3000);
}

let asked = 0; // only the newest answer counts: a slow one must not undo what a button just did
async function tick() {
  clearTimeout(timer);
  const mine = visit, turn = ++asked, { k, v } = route();
  if (document.hidden || !me || k === "step" || k === "invite") return;
  let again = 0;
  try {
    if (k === "job") {
      const d = await api(jobPath(v));
      if (mine !== visit || turn !== asked) return;
      absorb(d);
      renderJob(d.job);
      if (d.job.status === "active") again = 3000;
    } else {
      const list = (jobs || []).filter(working), gap = k === "accounts" || k === "account" ? 5000 : 3000;
      const answers = await Promise.all(list.map((j) => api(jobPath(j.id))));
      const reading = Date.now() < creditsUntil && signedIn().some((a) => a.credits == null);
      if (reading) await loadAccounts();
      if (mine !== visit || turn !== asked) return;
      answers.forEach(absorb);
      paint();
      if (list.length) again = gap;
      else if (reading) again = 2000;
    }
  } catch (e) {
    if (mine !== visit || turn !== asked) return;
    if (k === "job" && e.status === 404) return show(message("We couldn't find that ad", "", '<a class="btn primary" href="#history">My ads</a>'));
    if (k === "job" && !job) show(retryCard());
    if (e.status !== 401) again = 5000;
  }
  if (again) timer = setTimeout(tick, again);
}
document.addEventListener("visibilitychange", () => { clearTimeout(timer); if (!document.hidden && me && route().k !== "step") refresh(); });

// ---------- invite ----------
function welcome(token) {
  chrome("");
  show(screen("", `<div class="center"><span class="logo" aria-hidden="true">${playIcon(40)}</span>${title("Hello!", "This app turns a photo of your product into a short video ad.")}</div>`,
    '<p class="err" id="inviteErr" role="alert"></p>' + act("accept", "Start", "primary")));
  view.dataset.token = token;
}
function signedOut() {
  clearTimeout(timer);
  visit++; // whatever the old screen still waits for must not draw over this one
  chrome("");
  if (up) endSheet();
  if ($("#login")) return;
  show(`<form id="login">${screen("", `<div class="center"><span class="logo" aria-hidden="true">${playIcon(40)}</span>${title("Sign in", "Use the ID and password you were given.")}</div>
    <div class="field"><label class="lbl" for="lgId">ID</label><input type="text" id="lgId" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="60"></div>
    <div class="field"><label class="lbl" for="lgPw">Password</label><input type="password" id="lgPw" autocomplete="current-password" maxlength="100"><button type="button" class="link" data-act="showPw">Show password</button></div>`,
    '<p class="err" id="lgErr" role="alert"></p><button class="btn primary">Sign in</button>')}</form>`);
  $("#login").onsubmit = async (e) => {
    e.preventDefault();
    const login = $("#lgId").value.trim(), password = $("#lgPw").value, btn = $("#login .btn.primary");
    if (!login || !password) { $("#lgErr").textContent = "Please type your ID and password."; return $(login ? "#lgPw" : "#lgId").focus(); }
    btn.disabled = true;
    btn.textContent = "Signing in…";
    try { await (HOME ? signInAt(login, password) : api("/api/login", { login, password })); offline(false); me = accounts = jobs = people = null; swap("#home"); }
    catch (err) { $("#lgErr").textContent = err.message; btn.disabled = false; btn.textContent = "Sign in"; }
  };
}

// ---------- step 1: length and quality, and everything an ad needs before the questions start ----------
// The reason an ad can't be started now, or null.
function stop() {
  const e = me.entitlement, t = e.today;
  if (t && t.left === 0) return { why: "today", h: `${t.used} of ${t.limit} ads made today`, p: "You can make more tomorrow." };
  if (!unlimited() && e.adsLeft < 1) return { why: "ads", h: "You have no ads left", p: "Ask the person who sent you this app for a code.", btns: act("redeem", "Add a code", "small primary") };
  if (!me.agy.signedIn) return me.agy.shared
    ? { why: "agy", h: "The script writer isn't working now", p: "Ask the person who sent you this app to check it." }
    : { why: "agy", h: "One thing to set up first", p: "Sign in once, so the app can write your scripts.", btns: act("agy", "Sign in", "small primary") };
  const all = signedIn(), per = PER16[form.resolution];
  if (all.length < need()) return { why: "accounts" };
  if (all.filter((a) => a.credits == null || a.credits >= per).length < need()) {
    const low = all.filter((a) => a.credits != null && a.credits < per);
    const quick = form.resolution === "720p" && all.filter((a) => a.credits == null || a.credits >= PER16["360p"]).length >= need();
    return {
      why: "credits", h: "Not enough Google credits",
      p: low.map((a) => `${esc(a.label)} has ${a.credits}.`).join(" ") + ` This ad needs ${per}${need() > 1 ? " on each account" : ""}.`,
      btns: (quick ? act("quick", "Use Quick test", "small primary") : "") + act("addNow", "Add another account", "small") + act("recheck", "Check again", "small"),
    };
  }
  return null;
}
const noteHtml = (s) => `<div class="note ${s.why === "today" ? "calm" : ""}" tabindex="-1"><b>${s.h}</b><p>${s.p}</p>${s.btns ? `<div class="btns">${s.btns}</div>` : ""}<p class="err" id="noteErr" role="alert"></p></div>`;

const choice = (name, value, h, small, right = "") =>
  `<div class="choice"><label><input type="radio" name="${name}" value="${value}" ${String(form[name]) === value ? "checked" : ""}><span class="t"><b>${h}</b><small>${small}</small></span><span class="r" data-r="${value}">${right}</span></label></div>`;

function homeView() {
  show(screen(stepTop(1), `<h1>Length and quality</h1><div id="top" role="status"></div>
    <div class="group" role="radiogroup" aria-labelledby="lenL"><span class="lbl" id="lenL">How long?</span>
      ${choice("length", "16", "16 seconds", "Best for most ads")}
      ${choice("length", "32", "32 seconds", "Needs 2 Google accounts").replace(/<\/div>$/, '<div id="second" role="status"></div></div>')}</div>
    <div class="group" role="radiogroup" aria-labelledby="resL"><span class="lbl" id="resL">How sharp?</span>
      ${choice("resolution", "720p", "Best", "720p, to post online")}
      ${choice("resolution", "360p", "Quick test", "360p, to try an idea")}</div>`, nextBtn(1), "home"));
  paintHome();
}

function paintHome() {
  if (!$("#second")) return;
  document.querySelectorAll("input[type=radio]").forEach((r) => { r.checked = String(form[r.name]) === r.value; });
  for (const q of ["720p", "360p"]) $(`[data-r="${q}"]`).textContent = need() > 1 ? `${PER16[q]} + ${PER16[q]} credits` : `${PER16[q]} credits`;
  const s = accounts || !["accounts", "credits"].includes(stop()?.why) ? stop() : null, have = signedIn().length;
  const active = (jobs || []).find((j) => j.status === "active");
  put($("#top"), (active ? activeCard(active) : "") + (s && s.why !== "accounts" ? noteHtml(s) : ""));
  put($("#second"), accounts && need() > 1 && have < 2
    ? `<div class="more"><p>${have ? "You need a second Google account. It must be a different Gmail." : "Sign in to 2 Google accounts. They must be 2 different Gmails."}</p>${act("addNow", have ? "Add second account" : "Sign in to Google", "small primary")}</div>` : "");
  $("#next").disabled = s?.why === "today";
}

async function startAd() { // "Next" on step 1
  if (!accounts) await loadAccounts();
  const s = stop();
  if (!s) return void (location.hash = "#step=2");
  paintHome();
  if (s.why === "accounts") return signIn("steps");
  const n = $(".note");
  n?.scrollIntoView({ block: "center", behavior: "smooth" });
  n?.focus({ preventScroll: true });
}

// ---------- steps 2 to 4 ----------
const PHOTOS = { productPhoto: ["product", "Product"], modelPhoto: ["model", "Model"] };

function stepMissing(n) {
  if (n === 2) return uploading.productPhoto || uploading.modelPhoto ? "Please wait until the photo is ready." : !form.productPhoto && !form.modelPhoto ? "Please add both photos." : !form.productPhoto ? "Please add a photo of your product." : !form.modelPhoto ? "Please add a photo of the person." : "";
  if (n === 3) return !form.productName.trim() ? ["productName", "Please type the product name."] : !form.productDescription.trim() ? ["productDescription", "Please write what the product does."] : "";
  return form.speech.trim() ? "" : ["speech", "Please write what they should say."];
}

const field = (tag, name, label, max, attrs = "") => `<div class="field"><label class="lbl" for="${name}">${label}</label>` +
  (tag === "input" ? `<input type="text" id="${name}" data-field="${name}" maxlength="${max}" value="${esc(form[name])}" ${attrs}>` : `<textarea id="${name}" data-field="${name}" maxlength="${max}" ${attrs}>${esc(form[name])}</textarea>`) + "</div>";

function stepView(n) {
  if (n === 2) {
    show(screen(stepTop(2), title("Add two photos", "One of your product and one of the person who will talk about it.") +
      `<div class="photos">${Object.keys(PHOTOS).map((f) => `<div data-photo="${f}"></div>`).join("")}</div><p class="err" id="photoErr" role="alert"></p><p class="tip">Clear photos in good light make the best ads.</p>`, nextBtn(2)));
    paintPhotos();
  } else if (n === 3) {
    show(screen(stepTop(3), title("What is the product?", "The name, and what is good about it.") +
      field("input", "productName", "Product name", 100, 'autocomplete="off" enterkeyhint="next"') + field("textarea", "productDescription", "What does it do?", 2000) +
      '<p class="small">Only write things that are true. They will be said in the ad.</p>', nextBtn(3)));
  } else {
    show(screen(stepTop(4), title("What should they say?", "Write it in your own words. We turn it into a script.") +
      field("textarea", "speech", "Your message", 1000, 'placeholder="Talk like a friend. Say it helps with stress and better sleep."') +
      `<div class="field" role="radiogroup" aria-labelledby="langL"><span class="lbl" id="langL">Language</span><div class="langs">${["Hinglish", "Hindi", "English"].map((l) => `<label><input type="radio" name="language" value="${l}" ${form.language === l ? "checked" : ""}><span>${l}</span></label>`).join("")}</div></div>`, nextBtn(4, "Write my script")));
  }
}

async function next(n, btn) {
  if (n === 1) { btn.disabled = true; try { await startAd(); } catch (e) { $("#stepErr").textContent = e.message; } finally { btn.disabled = stop()?.why === "today"; } return; }
  const bad = stepMissing(n);
  if (bad) {
    $("#stepErr").textContent = Array.isArray(bad) ? bad[1] : bad;
    if (Array.isArray(bad)) { const el = $("#" + bad[0]); el.setAttribute("aria-invalid", "true"); el.focus(); }
    return;
  }
  if (n < 4) return void (location.hash = "#step=" + (n + 1));
  btn.disabled = true;
  try {
    const d = await api("/api/jobs", {
      brandId: brand().id, length: form.length, resolution: form.resolution, language: form.language,
      productName: form.productName.trim(), productDescription: form.productDescription.trim(), speech: form.speech.trim(),
      productPhoto: form.productPhoto.path, modelPhoto: form.modelPhoto.path,
    });
    absorb(d);
    location.hash = "#job=" + encodeURIComponent(d.job.id);
  } catch (e) { if ($("#stepErr")) $("#stepErr").textContent = e.message; btn.disabled = false; }
}

// ---------- photos ----------
const preview = {}; // the photo as it is on this phone, until the app is opened again
function paintPhotos() {
  for (const [f, [, name]] of Object.entries(PHOTOS)) {
    const p = form[f], id = "file-" + f;
    put($(`[data-photo="${f}"]`), `<label class="drop ${p ? "has" : ""}"><input type="file" id="${id}" data-file="${f}" accept="image/*" aria-label="${name} photo">` +
      (p ? `<img src="${esc(preview[f] || photoOf(p.path))}" alt="Your ${name.toLowerCase()} photo"><span class="tick">${icon("check", 18, 3)}</span>` : uploading[f] ? '<span class="spin"></span><span>Adding…</span>' : `<span class="plus">${icon("plus", 26, 2.6)}</span><span>Add a photo</span>`) +
      `</label><div class="under"><b>${name}</b>${p ? `<button type="button" class="link" data-pick="${id}" aria-label="Change ${name.toLowerCase()} photo">Change</button>` : ""}</div>`);
  }
  const err = $("#photoErr");
  if (err) err.textContent = Object.entries(PHOTOS).filter(([f]) => fieldErr[f]).map(([f, [, n]]) => `${n} photo: ${fieldErr[f]}`).join(" ");
}
// The upload is gone on the server: ask for the photo again.
document.addEventListener("error", (e) => {
  const f = e.target.closest?.("[data-photo]")?.dataset.photo;
  const p = form[f];
  if (!p || e.target.tagName !== "IMG") return;
  if (preview[f]) { preview[f] = ""; return paintPhotos(); } // this phone can't show the file itself: use the server's copy
  server("/media/uploads/" + encodeURIComponent(p.path)).then((r) => { // a slow or lost connection is no reason to drop it
    if (r.status === 404 && form[f] === p) { form[f] = null; saveDraft(); if ($("[data-photo]")) paintPhotos(); }
  }).catch(() => {});
}, true);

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

async function upload(f, file) {
  fieldErr[f] = "";
  $("#stepErr").textContent = "";
  if (isHeic(file)) {
    try { file = await heicToJpeg(file); }
    catch { fieldErr[f] = "this iPhone photo (HEIC) can't be opened here. Take a screenshot of it, then choose the screenshot."; }
  }
  if (!fieldErr[f] && !TYPES.includes(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) fieldErr[f] = "please choose a JPG, PNG or WEBP photo.";
  else if (!fieldErr[f] && file.size > MAX_BYTES) fieldErr[f] = "that photo is too big. Please choose one under 20 MB.";
  if (fieldErr[f]) return paintPhotos();
  uploading[f] = true; form[f] = null; paintPhotos();
  try {
    const r = await api("/api/upload?kind=" + PHOTOS[f][0], file);
    form[f] = { path: r.path }; saveDraft();
    if (preview[f]) URL.revokeObjectURL(preview[f]);
    preview[f] = URL.createObjectURL(file);
    say(PHOTOS[f][1] + " photo added.");
  } catch (e) { fieldErr[f] = e.message; }
  uploading[f] = false; paintPhotos();
}

// ---------- an ad: writing, script check, making, ready ----------
let jobKind = "", jobPhase = "", editedId = null;
const photoOf = (id) => media(`/media/uploads/${encodeURIComponent(id || "")}`);
const result = (j) => Math.round(j.result.seconds || j.input.length);
const partName = (plan, i) => `${i === 0 ? "First" : plan.length > 2 && i === plan.length - 1 ? "Last" : "Next"} ${plan[i].seconds} seconds`;
const failedClip = (j) => Number(/^Clip (\d+) did not work/.exec(j.progress?.message)?.[1]) || 0; // the server is finishing with fewer clips

// How far along, 0 to 1: the script, each clip and the joining count the same.
function done01(j) {
  const n = (j.plan || []).length || 2, clip = j.progress?.clip || 1, pct = Number(/\((\d+)%\)/.exec(j.progress?.message)?.[1]) || 0;
  if (j.phase === "writing" || j.phase === "confirm") return 0.05;
  if (j.phase === "joining") return (n + 1.3) / (n + 2);
  return (1 + (j.phase === "queued" ? 0 : clip - 1 + (j.phase === "clip" ? pct / 100 : 0))) / (n + 2);
}
function nowText(j) {
  const n = (j.plan || []).length, c = j.progress?.clip, before = c > 1 ? `Clip ${c - 1} is done. ` : "";
  if (j.cancelling) return "Stopping after this clip.";
  switch (j.phase) {
    case "writing": return "This takes about a minute.";
    case "queued": return "Your ad starts in a moment.";
    case "switching": return `${before}Now changing to ${j.plan.find((p) => p.clip === c)?.accountLabel || "your other account"}.`;
    case "clip": return `${before}Now making clip ${c} of ${n}.`;
    case "joining": return failedClip(j) ? `Clip ${failedClip(j)} didn't work. We are finishing your ad with the part that did.` : "All clips are done. Now joining them.";
  }
  return "Working…";
}

function rowsHtml(j) {
  const c = j.progress?.clip || 0, bad = failedClip(j), joining = j.phase === "joining";
  const row = (st, text) => `<li class="${st}"><span class="dot">${st === "ok" ? icon("check", 16, 3) : st === "bad" ? icon("x", 14, 3) : ""}</span>${text}${st === "ok" ? '<span class="sr">, done</span>' : st === "now" ? '<span class="sr">, now</span>' : ""}</li>`;
  return row("ok", "Script written") + j.plan.map((p) => bad && p.clip >= bad ? row("bad", `Clip ${p.clip} didn't work`) : row(joining || c > p.clip ? "ok" : c === p.clip ? "now" : "", `Clip ${p.clip}`)).join("") + row(joining ? "now" : "", "Joining the clips");
}
const ownAccounts = (j) => [...new Set((j.plan || []).map((p) => p.accountId))].map((id) => (accounts || []).find((a) => a.id === id)).filter(Boolean);
const creditsHtml = (j) => ownAccounts(j).filter((a) => a.credits != null).map((a) => `<span>${esc(a.label)}: <b>${a.credits.toLocaleString("en-US")}</b> credits left</span>`).join("");

function whatHappened(text) { return text ? `<details class="what"><summary>What happened?</summary><p>${esc(text)}</p></details>` : ""; }

const canShareFiles = () => { try { return !!navigator.canShare && navigator.canShare({ files: [new File([""], "ad.mp4", { type: "video/mp4" })] }); } catch { return false; } };
const fileName = (j) => (j.input.productName || "ugc-ad").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-ad.mp4";
const ERR = '<p class="err" id="actErr" role="alert"></p>';

const JOB = {
  working: (j) => screen("", `<div class="making ${j.plan?.length > 2 ? "tight" : ""}">
      <div class="ring"><svg viewBox="0 0 216 216" aria-hidden="true"><circle cx="108" cy="108" r="100"/><circle id="arc" cx="108" cy="108" r="100" pathLength="100" transform="rotate(-90 108 108)"/></svg><img src="${esc(photoOf(j.input.modelPhoto))}" alt=""></div>
      ${title(j.phase === "writing" ? (j.script ? "Writing a new script" : "Writing your script") : "Making your ad", '<span id="now"></span>')}
      <p class="credits" id="credits"></p><ol class="rows" id="rows"></ol></div>
      <p class="calmline">You can close the app. Your ad keeps going.</p>`,
    ERR + '<a class="btn soft" href="#history">Go to My ads</a><div id="stopBox"></div>'),
  confirm: (j) => screen(`<header class="plaintop">${backBtn}</header>`, title("Happy with the script?", "Tap a part to change the words.") + '<div id="noteBox" role="status"></div><div id="gate" role="status"></div><div class="parts" id="parts"></div>' + act("cancelJob", "Don't make this ad", "bare"),
    ERR + '<p class="cost" id="cost"></p><div id="goBox"></div>' + act("rewrite", "Write it again", "line")),
  done: (j) => screen("", title(j.partial ? `Your ${result(j)}-second ad is ready` : "Your ad is ready",
      j.partial ? "The last part didn't work, so we finished it with the part that did. Only the finished part used credits." : `${esc(j.input.productName)}, ${result(j)} seconds`) + (j.partial ? whatHappened(j.partial.reason) : "") +
      `<div class="player"><video playsinline preload="metadata" src="${esc(media(j.result.url))}#t=0.1" aria-label="Your finished ad"></video><button type="button" data-act="play" aria-label="Play your ad"><span>${playIcon(32)}</span></button></div>`,
    ERR + `<div class="saves"><a class="btn primary" href="${esc(media(j.result.url, true))}" download="${esc(fileName(j))}">${icon("save")}Save to phone</a>${canShareFiles() ? `<button type="button" class="btn line" data-act="share" aria-label="Share">${icon("share")}</button>` : ""}</div>
      <div class="links"><a href="#home">Make another ad</a><a href="#history">My ads</a></div>`),
  failed: (j) => screen("", `<div class="center"><span class="badge-big bad">${icon("x", 44, 2.6)}</span>${title("This ad didn't work", j.refunded ? "Your ad was given back. You can try again." : j.creditsUsed ? "We stopped, so no more credits are used. You can try again." : "Nothing was spent. You can try again.")}</div>` +
      whatHappened((typeof j.error === "string" ? j.error : j.error?.message || "Something went wrong.").replace(/ Your ad was given back, so it does not count\.$/, "")),
    '<a class="btn primary" href="#home">Try again</a><a class="btn line" href="#history">My ads</a>'),
  cancelled: (j) => screen("", `<div class="center"><span class="badge-big">${icon("check", 44, 2.6)}</span>${title("Ad stopped", (j.creditsUsed ? `${plural(j.creditsUsed, "credit")} were used for the clips already made.` : "Nothing was spent.") + (j.refunded ? " Your ad was given back." : ""))}</div>`,
    '<a class="btn primary" href="#home">Make another ad</a><a class="btn line" href="#history">My ads</a>'),
};

const kindOf = (j) => (j.status !== "active" ? j.status : j.phase === "confirm" ? "confirm" : j.phase === "writing" ? "writing" : "working");

// Draws a screen once per kind; after that only the parts that changed. So nothing jumps while the numbers move.
function renderJob(j) {
  job = j;
  const kind = j.id + kindOf(j);
  if (kind !== jobKind) {
    show((JOB[kindOf(j)] || JOB.working)(j));
    if (jobKind) view.focus({ preventScroll: true });
    jobKind = kind;
  }
  if (j.status === "active" && j.phase === "confirm") paintConfirm(j);
  else if (j.status === "active") {
    $("#arc").style.strokeDasharray = `${Math.round(done01(j) * 100)} 100`;
    put($("#now"), esc(nowText(j)));
    put($("#rows"), j.phase === "writing" ? "" : rowsHtml(j));
    put($("#credits"), j.phase === "writing" ? "" : creditsHtml(j));
    put($("#stopBox"), j.cancelling || j.phase === "joining" ? "" : j.phase === "writing" ? act("cancelJob", "Stop", "bare") : act("askStop", "Stop this ad", "bare"));
  }
  const phase = j.id + j.phase + j.progress?.clip + (j.cancelling ? "x" : "");
  if (phase !== jobPhase) {
    jobPhase = phase;
    say(j.status === "active" ? (j.phase === "confirm" ? "Your script is ready. Please check it." : j.phase === "writing" ? "Writing your script." : nowText(j)) : $("h1", view).textContent);
  }
}

// What stands between the script and "Make my ad": the same rules as step 1, for the accounts this ad was planned on.
function gate(j) {
  const e = me.entitlement, out = ownAccounts(j).find((a) => !a.signedIn);
  if (e.today?.left === 0) return { why: "today", h: `${e.today.used} of ${e.today.limit} ads made today`, p: "You can make this ad tomorrow. The script is saved in My ads." };
  if (!unlimited() && e.adsLeft < 1) return { why: "ads", h: "You have no ads left", p: "Ask the person who sent you this app for a code.", btns: act("redeem", "Add a code", "small primary") };
  if (out) return { why: "accounts", h: `${esc(out.label)} needs sign-in`, p: "Your video is made with it.", btns: `<button type="button" class="btn small primary" data-signin="${out.id}">Sign in to Google</button>` };
  return null;
}

function paintConfirm(j) {
  const plan = j.plan || [], s = gate(j), per = [...new Set(plan.map((p) => p.accountId))].map((id) => plan.filter((p) => p.accountId === id).reduce((n, p) => n + p.credits, 0));
  const failedAgain = editedId !== j.id && /could not/.test(j.progress?.message || "") ? j.progress.message : "";
  put($("#noteBox"), failedAgain ? `<p class="tip">${esc(failedAgain)}</p>` : "");
  put($("#parts"), (j.script?.clips || []).map((c, i) => `<button type="button" id="part${i}" data-part="${i}"><span class="ph">${partName(plan, i)}<span class="sr">, change the words</span>${icon("pen", 20)}</span><span>${esc(c.line)}</span></button>`).join(""));
  put($("#cost"), `Uses ${per.join(" + ")} credits${unlimited() ? "" : ` and 1 of your ${plural(me.entitlement.adsLeft, "ad")}`}`);
  put($("#gate"), s ? noteHtml(s) : "");
  put($("#goBox"), `<button type="button" class="btn primary" data-act="confirmJob" ${s ? "disabled" : ""}>Make my ad</button>`);
}

async function jobAction(action, btn, body = {}) {
  if (btn) btn.disabled = true;
  $("#actErr").textContent = "";
  const id = job.id;
  try {
    const d = await api(jobPath(id, action), body);
    asked++; // an older poll must not undo this
    absorb(d);
    if (route().v !== id) return;
    renderJob(d.job);
    clearTimeout(timer);
    if (d.job.status === "active") timer = setTimeout(tick, 3000);
  } catch (e) {
    if ($("#actErr")) $("#actErr").textContent = e.message;
    if (e.status === 409 || e.status === 402 || e.status === 429) refreshSoon(); // something changed on the server
  } finally { if (btn) btn.disabled = false; }
}
const refreshSoon = () => { loadMe().catch(() => {}).then(tick); };

function editPart(i) {
  const j = job, sec = j.plan[i].seconds, max = Math.floor(sec * 2.7);
  const body = openSheet(partName(j.plan, i), `<label class="sr" for="line">The words for this part</label><textarea id="line" maxlength="400" aria-describedby="words">${esc(j.script.clips[i].line)}</textarea>
    <p class="small" id="words" role="status"></p><p class="err" id="lineErr" role="alert"></p>${act("saveLine", "Save", "primary")}`);
  const t = $("#line", body), count = () => {
    const n = countWords(t.value), over = n - max;
    $("#words").textContent = over > 0 ? `${n} words. Too long for ${sec} seconds: take out ${plural(over, "word")}.` : `${n} of ${max} words`;
    $("#words").classList.toggle("over", over > 0);
    $("[data-act=saveLine]").disabled = over > 0 || !n;
  };
  t.oninput = count; count();
  t.focus();
  body.save = async (btn) => {
    btn.disabled = true;
    try {
      const d = await api(jobPath(j.id, "/script"), { lines: job.script.clips.map((c, k) => (k === i ? t.value.trim() : c.line)) });
      asked++; editedId = j.id; absorb(d); renderJob(d.job); closeSheet(); say("Saved.");
      timer = setTimeout(tick, 3000);
    } catch (e) { $("#lineErr").textContent = e.message; btn.disabled = false; }
  };
}

async function shareVideo(btn) {
  const j = job;
  btn.disabled = true;
  try {
    const r = await server(j.result.url);
    if (!r.ok) throw new Error();
    await navigator.share({ files: [new File([await r.blob()], fileName(j), { type: "video/mp4" })], title: j.input.productName || "My ad" });
  } catch (e) {
    if (e.name !== "AbortError") $("#actErr").textContent = "Couldn't share the video. Try Save to phone instead.";
  }
  btn.disabled = false;
}

// ---------- my ads ----------
function activeCard(j) {
  const c = j.progress?.clip, n = (j.plan || []).length;
  const [h, p] = j.phase === "confirm" ? ["Your script is ready", "Tap to check it"] : j.phase === "writing" ? ["Writing your script", "About a minute"] : ["Making your ad", j.phase === "joining" ? "Joining the clips" : c ? `Clip ${c} of ${n}` : "Starting soon"];
  const pct = Math.round(done01(j) * 100);
  return `<a class="active" href="#job=${encodeURIComponent(j.id)}"><img src="${esc(photoOf(j.input.productPhoto))}" alt=""><span class="t"><b>${h}</b><small>${p}</small>${j.phase === "confirm" ? "" : `<span class="pbar" role="img" aria-label="About ${pct} percent done"><i style="width:${pct}%"></i></span>`}</span>${icon("next", 20)}</a>`;
}

function historyView() {
  show(screen("<header class=\"bigtop\"><h1>My ads</h1></header>", '<div id="active"></div><div class="grid" id="grid"></div><div id="other"></div><div id="install"></div>', "", "tabbed"));
  if (jobs) paintHistory(); else $("#grid").innerHTML = LOADING;
}

const lazy = new IntersectionObserver((list) => list.forEach((e) => { if (e.isIntersecting) { e.target.src = e.target.dataset.src; lazy.unobserve(e.target); } }), { rootMargin: "300px" });

function paintHistory() {
  const grid = $("#grid");
  if (!grid) return;
  if (!jobs) return put(grid, `<div class="wide"><p>Couldn't load your ads.</p>${act("retry", "Try again", "line")}</div>`);
  const link = (j) => `#job=${encodeURIComponent(j.id)}`, name = (j) => esc(j.input.productName || "Ad"), many = me.brands.length > 1;
  const brandName = (j) => (many ? ", " + esc(me.brands.find((b) => b.id === j.brandId)?.name || "") : "");
  put($("#active"), jobs.filter((j) => j.status === "active").map(activeCard).join(""));
  put(grid, !jobs.length ? `<div class="empty"><div class="cards" aria-hidden="true"><i></i><i></i><i><span>${playIcon(24)}</span></i></div><h2>No ads yet</h2><p>Your finished ads will be here, ready to save or share.</p><a class="btn primary" href="#home">${icon("plus", 22, 2.6)}Make my first ad</a></div>`
    : jobs.filter((j) => j.status === "done" && j.result).map((j) => `<a class="ad" href="${link(j)}"><span class="pic"><video muted playsinline preload="metadata" tabindex="-1" aria-hidden="true" data-src="${esc(media(j.result.url))}#t=1"></video><span class="play">${playIcon(18)}</span></span><b>${name(j)}</b><small>${dayWord(j.created)}, ${result(j)} sec${brandName(j)}</small></a>`).join(""));
  const other = jobs.filter((j) => j.status === "failed" || j.status === "cancelled");
  put($("#other"), other.length ? `<h2>Not finished</h2><div class="box">${other.map((j) => `<a class="line" href="${link(j)}"><span class="t"><b>${name(j)}</b><small>${dayWord(j.created)}${brandName(j)}</small></span><span class="st">${j.status === "failed" ? "Didn't work" : "Stopped"}</span>${icon("next", 18)}</a>`).join("")}</div>` : "");
  grid.querySelectorAll("video[data-src]:not([src])").forEach((v) => lazy.observe(v));
  paintInstall();
}

// ---------- put the app on the home screen (asked once, on My ads) ----------
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone || matchMedia("(display-mode: standalone)").matches;
function paintInstall() {
  const ask = !standalone() && !localStorage.getItem(TIP) && (installEvt || isIOS());
  put($("#install"), ask ? `<div class="hint"><p><b>Put this app on your phone's home screen</b>${installEvt ? "" : "<br>In Safari, tap Share, then Add to Home Screen."}</p><div class="btns">${installEvt ? act("install", "Add it", "small primary") : ""}${act("noTip", installEvt ? "Not now" : "OK", "small")}</div></div>` : "");
}

// ---------- account ----------
const SIGNED = `<span class="signed">${icon("check", 17, 2.8)}Signed in</span>`;
const creditText = (a) => (a.credits != null ? plural(a.credits, "credit") : Date.now() < creditsUntil ? "Reading credits…" : "");

function accountsView() {
  show(screen("<header class=\"bigtop\"><h1>Account</h1></header>", '<div id="ads"></div><section><h2>Google accounts</h2><div class="box" id="accts"></div><p class="err" id="acctErr" role="alert"></p><p class="small">Your videos are made with these. A 32-second ad needs two.</p></section><div id="writer"></div><div id="brands"></div><div id="mine"></div>', "", "tabbed"));
  paintAccounts();
}

function paintAccounts() {
  if (!$("#ads")) return;
  const e = me.entitlement, t = e.today;
  // One big number: what can be made today. The total left comes under it, in words, so the two never look like a conflict.
  const total = unlimited() ? null : e.adsLeft, daily = t && t.limit != null && total !== 0;
  const big = daily ? Math.min(t.left, total ?? t.left) : total, ads = big === 1 ? "ad" : "ads";
  const under = !daily ? "" : (t.left ? "" : "You can make more tomorrow.<br>") + (total == null ? (noEnd() ? (t.left ? `You can make ${plural(t.limit, "ad")} a day` : "") : "Your plan ends " + day(e.until)) : plural(total, "ad") + " left in total");
  put($("#ads"), `<div class="blue"><span><b class="${big == null ? "word" : ""}">${big ?? "Unlimited"}</b><span>${big == null ? (noEnd() ? "ads" : "ads until " + day(e.until)) : ads + (daily ? " left today" : " left")}</span>${under ? `<small>${under}</small>` : ""}</span>${noEnd() ? "" : act("redeem", "Add a code")}</div>`);
  put($("#mine"), !me.user.login ? "" : `<section><h2>This app</h2><div class="box">${me.user.admin ? `<a class="line" href="#people"><span class="t">People and passwords</span>${icon("next", 18)}</a>` : ""}<button type="button" class="line" data-act="askOut"><span class="t">Sign out<small>${esc(me.user.login)}</small></span></button></div></section>`);
  put($("#accts"), !accounts ? `<p class="small pad">Loading…</p>` : accounts.map((a) => `<div class="line acct"><a class="who" href="#account=${a.id}"><span class="face">${icon("user")}</span><span class="t"><b>${esc(a.label)}</b><small>${a.busy ? "Making an ad now" : a.signedIn ? SIGNED : '<span class="warn">Needs sign-in</span>'}${a.signedIn && creditText(a) ? `<span>${creditText(a)}</span>` : ""}</small></span>${a.signedIn ? icon("next", 20) : ""}</a>${a.signedIn ? "" : `<button type="button" class="btn small primary" data-signin="${a.id}" id="si${a.id}">Sign in</button>`}</div>`).join("") +
    `<button type="button" class="line add" data-act="addAcct"><span class="face none">${icon("plus", 24, 2.6)}</span>Add another account</button>`);
  put($("#writer"), me.agy.shared ? "" : `<section><h2>Script writer</h2><div class="box"><div class="line acct"><span class="who"><span class="t"><b>Writes your scripts</b><small>${me.agy.signedIn ? SIGNED : '<span class="warn">Needs sign-in</span>'}</small></span></span>${act("agy", me.agy.signedIn ? "Sign in again" : "Sign in", me.agy.signedIn ? "small" : "small primary")}</div></div></section>`);
  put($("#brands"), me.brands.length < 2 ? "" : `<section role="radiogroup" aria-labelledby="brL"><h2 id="brL">Brand</h2><div class="box">${me.brands.map((b) => `<label class="line brand"><input type="radio" name="brand" value="${b.id}" ${b.id === brand().id ? "checked" : ""}><span class="t">${esc(b.name)}</span>${icon("check", 22, 2.6)}</label>`).join("")}</div></section>`);
}

// ---------- the owner's page: people, their IDs and passwords ----------
let people = null, ownBox = false; // ownBox: everyone added gets a container of their own
const loadPeople = async () => { const d = await api("/api/people"); people = d.people; ownBox = d.own; };
function peopleView() {
  show(screen(`<header class="plaintop">${backBtn}<h1>People</h1></header>`, '<p class="small">Everyone signs in with the ID and password you make here.</p><div class="box" id="people"></div>', act("addPerson", "Add a person", "primary"), "tabbed home"));
  paintPeople();
}
function paintPeople() {
  put($("#people"), !people ? '<p class="small pad">Loading…</p>' : people.map((p) => `<button type="button" class="line" data-person="${p.id}"><span class="t"><b>${esc(p.name)}${p.admin ? " (you)" : ""}</b><small>${p.off ? '<span class="warn">Turned off</span>' : p.own ? (p.awake == null ? "Own container" : p.awake ? "Own container, on now" : "Own container, asleep") : p.today.limit == null ? plural(p.today.used, "ad") + " today" : `${p.today.used} of ${p.today.limit} ads today`}</small></span>${icon("next", 18)}</button>`).join(""));
}
function personSheet(id) {
  const p = people.find((x) => String(x.id) === id);
  const body = openSheet(p.name, `<p class="lead">${p.login ? "ID: " + esc(p.login) : "No ID yet."}<br><span id="ppUse">${p.own ? (p.off ? "" : "Counting their ads…") : plural(p.made, "ad") + " made in total."}</span></p><p class="err" id="ppErr" role="alert"></p><div class="stack">${act("newPw", p.login ? "Make a new password" : "Make an ID and password", "primary")}${p.admin ? "" : act("onOff", p.off ? "Turn on again" : "Turn off", p.off ? "line" : "danger")}</div><p class="small">${p.login ? "A new password stops the old one and signs them out." : ""}${p.admin || p.off ? "" : " Turning off signs them out. Their ads are kept."}</p>${p.own && p.off ? act("askDelete", "Delete for good", "danger") : ""}`);
  if (p.own && !p.off) api(`/api/people/${id}`).then((u) => `${u.today.used} of ${u.today.limit} ads today, ${u.made} in total.`, (e) => e.message).then((t) => { if (body.person === id) $("#ppUse").textContent = t; });
  body.person = id;
  const send = async (b, what, then) => { b.disabled = true; if (p.own) b.textContent = "One moment…"; try { const d = await api(`/api/people/${id}/${what}`, {}); people = d.people; then(d); } catch (e) { if ($("#ppErr")) personSheet(id); if ($("#ppErr")) $("#ppErr").textContent = e.message; } };
  body.askDelete = () => { openSheet(`Delete ${p.name}?`, `<p class="lead">Their container, their ads and their Google sign-in are gone for good. You can't undo this.</p><p class="err" id="ppErr" role="alert"></p><div class="stack">${act("deletePerson", "Delete for good", "danger")}${act("closeSheet", "Keep", "primary")}</div>`); };
  body.deletePerson = (b) => send(b, "delete", () => { closeSheet(paint); say("Deleted."); });
  body.newPw = (b) => send(b, "password", (d) => credentials(p.name, d));
  body.onOff = (b) => send(b, p.off ? "on" : "off", () => { closeSheet(paint); say(p.off ? "Turned on." : "Turned off."); });
}
function addPersonSheet() {
  const body = openSheet("Add a person", `<form class="stack"><label for="ppName">What is their name?</label><input type="text" id="ppName" maxlength="40" autocomplete="off"><p class="err" id="ppErr" role="alert"></p>${ownBox ? '<p class="small" id="ppWait" role="status">They get their own small container. It is ready in a few seconds.</p>' : ""}<button class="btn primary">Make ID and password</button></form>`);
  $("form", body).onsubmit = async (e) => {
    e.preventDefault();
    const name = $("#ppName").value.trim(), btn = $("form .btn", body);
    if (!name) return void ($("#ppErr").textContent = "Please type a name.");
    btn.disabled = true;
    if (ownBox) $("#ppWait").textContent = "Making their container… please keep this open.";
    try { const d = await api("/api/people", { name }); people = d.people; credentials(name, d); }
    catch (err) { if (!$("#ppName")) return; $("#ppErr").textContent = err.message; if (ownBox) $("#ppWait").textContent = ""; btn.disabled = false; }
  };
  $("#ppName").focus();
}
// The only time the password can be seen: the server keeps a scrambled copy.
function credentials(name, { login, password, url }) {
  const body = openSheet("Send this to " + name, `<dl class="creds"><div><dt>ID</dt><dd>${esc(login)}</dd></div><div><dt>Password</dt><dd>${esc(password)}</dd></div></dl><p class="small">The password is shown only now. You can always make a new one.</p><p class="small" id="crMsg" role="status"></p><div class="stack">${navigator.share ? act("sendCreds", "Send", "primary") : ""}${act("copyCreds", "Copy", navigator.share ? "line" : "primary")}</div>`);
  body.text = `UGC Ad Maker\nOpen: ${url || location.origin}\nID: ${login}\nPassword: ${password}`;
}

const thisAccount = () => (accounts || []).find((a) => a.id === Number(route().v));
let checking = false;

function accountView() {
  show(screen(`<header class="plaintop">${backBtn}<h1 id="acName"></h1></header>`, '<div id="ac"></div>', "", "tabbed"));
  paintAccount();
}
function paintAccount() {
  if (!$("#ac")) return;
  if (!accounts) return put($("#ac"), LOADING);
  const a = thisAccount();
  if (!a) return swap("#accounts");
  put($("#acName"), esc(a.label));
  const row = (name, text, off) => `<button type="button" class="line" data-act="${name}" ${off ? "disabled" : ""}><span class="t">${text}</span>${icon("next", 18)}</button>`;
  const ads = Math.floor((a.credits || 0) / 48);
  put($("#ac"), `<div class="box big">${a.signedIn ? SIGNED : '<span class="warn">Needs sign-in</span>'}` +
    (a.signedIn && a.credits != null ? `<b class="num">${a.credits.toLocaleString("en-US")}</b><p>Google credits left. Enough for ${plural(ads, "ad")} at best quality.</p>` : a.signedIn ? `<p>${creditText(a) || "We don't know the credits yet."}</p>` : "<p>Sign in once. It stays signed in.</p>") +
    (a.busy ? '<p><b>Making an ad now</b></p>' : a.message ? `<p class="warn">${esc(a.message)}</p>` : "") +
    (a.signedIn ? "" : `<button type="button" class="btn primary" data-signin="${a.id}">Sign in</button>`) + `</div>
    <div class="box">${a.signedIn ? row("check", checking ? "Checking… this can take 20 seconds" : "Check credits again", a.busy || checking) + `<button type="button" class="line" data-signin="${a.id}" id="again" ${a.busy ? "disabled" : ""}><span class="t">Sign in again</span>${icon("next", 18)}</button>` : ""}${row("rename", "Change the name")}</div>
    <p class="err" id="acErr" role="alert"></p><button type="button" class="btn danger" data-act="askRemove" ${a.busy ? "disabled" : ""}>Remove this account</button>`);
}

const keepAccount = (a) => { accounts = (accounts || []).some((x) => x.id === a.id) ? accounts.map((x) => (x.id === a.id ? a : x)) : [...(accounts || []), a]; };
const checkOne = async (a) => keepAccount((await api(`/api/accounts/${a.id}/check`, {})).account);

// ---------- sheets: one <dialog>, with its own history entry ----------
const sheet = $("#sheet");
let up = false, signin = null, after = null, leaving = false;

function openSheet(name, html, full = false) {
  $("#sheetTitle").textContent = name;
  $("#sheetBody").innerHTML = html;
  sheet.classList.toggle("full", full);
  sheetIcon("x", "Close");
  if (!up) { up = true; history.pushState({ i: pos, sheet: true }, ""); sheet.showModal(); }
  sheet.scrollTop = 0;
  $("#sheetTitle").focus();
  return $("#sheetBody");
}
function sheetIcon(name, label) { $("#sheetX").innerHTML = icon(name, name === "x" && !sheet.classList.contains("full") ? 20 : 25, 2.3); $("#sheetX").setAttribute("aria-label", label); }
function endSheet() {
  const then = after;
  up = leaving = false; after = null;
  signin?.close(); signin = null;
  if (sheet.open) sheet.close();
  $("#sheetBody").replaceChildren();
  sheet.className = "sheet";
  if (then) then();
  else if (me) { paint(); refresh(); } // a sign-in closed half-way may still have changed something
}
// Closing goes through history, so the extra entry never stays behind.
function closeSheet(then) {
  if (!up) return then?.();
  after = then; leaving = true;
  if (history.state?.sheet) history.back(); else endSheet();
}
const sheetBack = () => signin?.back?.() || closeSheet(); // inside the sign-in, back goes one screen back first
addEventListener("popstate", () => {
  if (!up || history.state?.sheet) return;
  if (!leaving && signin?.back?.()) history.pushState({ i: pos, sheet: true }, "");
  else endSheet();
});
sheet.addEventListener("cancel", (e) => { e.preventDefault(); sheetBack(); }); // Esc, and Back on newer Android phones
sheet.addEventListener("close", () => up && closeSheet());
sheet.addEventListener("click", (e) => { if (e.target === sheet && !sheet.classList.contains("full")) closeSheet(); }); // the dimmed area
$("#sheetX").onclick = sheetBack;

// ---------- signing in to Google ----------
// why: "steps" (Next on step 1), "add" (the button inside 32 seconds or the low-credits note), "job" (script check), "account".
let opening = false;
async function signIn(why, id) {
  if (opening) return;
  opening = true;
  try {
    if (!accounts) await loadAccounts();
    let a = id ? accounts.find((x) => x.id === id) : accounts.find((x) => !x.signedIn && !x.busy); // an unused one first
    if (!a) {
      let n = 1;
      while (accounts.some((x) => x.label === "My Google " + n)) n++;
      a = (await api(`/api/brands/${brand().id}/accounts`, { label: "My Google " + n })).account;
      keepAccount(a);
      paint();
    }
    const others = signedIn().filter((x) => x.id !== a.id).length;
    const { openSignin } = await import("./signin.js");
    const more = () => (why === "steps" || why === "add") && signedIn().length < need();
    openSheet("Sign in to Google", '<div id="signinBox"></div>', true);
    signin = openSignin($("#signinBox"), a, {
      intro: !others && why !== "account" ? "First, sign in to Google. Your videos are made with it." : others && !a.signedIn ? "Use a different Gmail from your other account." : "Use the account that will make your videos.",
      onBack: (can) => sheetIcon(can ? "back" : "x", can ? "Back" : "Close"),
      onSignedIn(x) {
        keepAccount(x);
        creditsUntil = Date.now() + 25_000;
        return why === "account" ? ["Make an ad", "Go to Account"] : [more() ? "Add second account" : "Continue"];
      },
      onAccount: keepAccount,
      onDone: (second) => closeSheet(() => {
        if (more()) return signIn(why);
        if (why === "account") location.hash = second ? "#accounts" : "#home";
        else if (why === "steps" && !stop()) location.hash = "#step=2";
        paint(); tick(); // when the screen stays the same
      }),
    });
  } finally { opening = false; }
}
const signInOr = (el, ...a) => signIn(...a).catch((e) => { if (el) el.textContent = e.message; });

async function agySignin() {
  openSheet("Sign in for scripts", '<div id="agyBox"></div>', true);
  const { openAgySignin } = await import("./signin.js");
  signin = openAgySignin($("#agyBox"), { onDone: async () => { await loadMe().catch(() => {}); closeSheet(paint); say("Signed in."); } });
}

// ---------- codes ----------
const fmtCode = (v) => v.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 16).replace(/(.{4})(?=.)/g, "$1-");
function redeemSheet() {
  const body = openSheet("Add a code", `<form class="stack"><label for="code">Codes give you more ads. Ask the person who sent you this app.</label>
    <input type="text" id="code" autocapitalize="characters" autocomplete="off" autocorrect="off" spellcheck="false" maxlength="24" placeholder="Type or paste your code">
    <p class="err" id="codeErr" role="alert"></p><button class="btn primary">Add ads</button></form>`);
  const input = $("#code"), btn = $("form .btn", body);
  input.oninput = () => { input.value = fmtCode(input.value); $("#codeErr").textContent = ""; };
  $("form", body).onsubmit = async (e) => {
    e.preventDefault();
    if (input.value.length !== 19) { $("#codeErr").textContent = "A code has 16 letters and numbers. Please check it."; return input.focus(); }
    btn.disabled = true;
    try {
      me.entitlement = (await api("/api/codes/redeem", { code: input.value })).entitlement;
      paint();
      if (job && route().k === "job") renderJob(job);
      put(body, `<p class="lead" role="status">${unlimited() ? "You can make ads until " + day(me.entitlement.until) + "." : "You now have " + plural(me.entitlement.adsLeft, "ad") + "."}</p>` + act("closeSheet", "OK", "primary"));
      $("#sheetTitle").textContent = "Code added";
      $(".btn", body).focus();
    } catch (err) { $("#codeErr").textContent = err.message; btn.disabled = false; }
  };
  input.focus();
}

function renameSheet() {
  const a = thisAccount();
  const body = openSheet("Change the name", `<form class="stack"><label for="acLabel">Pick a name you will know, like Shop Gmail.</label><input type="text" id="acLabel" maxlength="40" autocomplete="off" value="${esc(a.label)}"><p class="err" id="nameErr" role="alert"></p><button class="btn primary">Save</button></form>`);
  $("#acLabel").select();
  $("form", body).onsubmit = async (e) => {
    e.preventDefault();
    const label = $("#acLabel").value.trim();
    if (!label) return void ($("#nameErr").textContent = "Please type a name.");
    try { keepAccount((await api(`/api/accounts/${a.id}/rename`, { label })).account); closeSheet(paint); say("Name changed."); }
    catch (err) { $("#nameErr").textContent = err.message; }
  };
}

// ---------- events ----------
const ACTS = {
  back: () => back(route().k === "step" && Number(route().v) > 2 ? "#step=" + (Number(route().v) - 1) : ["account", "people"].includes(route().k) ? "#accounts" : route().k === "job" ? "#history" : "#home"),
  retry: () => { offline(false); return go(); },
  async accept(b) {
    b.disabled = true;
    try { await api("/api/invite/accept", { token: view.dataset.token }); me = accounts = jobs = null; swap("#home"); }
    catch (e) {
      // A link works once. Opened again on a phone that is still signed in, it just opens the app.
      if (e.status === 400 && (await fetch("/api/me", { credentials: "same-origin" }).catch(() => null))?.ok) { me = accounts = jobs = null; return swap("#home"); }
      $("#inviteErr").textContent = e.message; b.disabled = false;
    }
  },
  showPw(b) { const i = $("#lgPw"), on = i.type === "password"; i.type = on ? "text" : "password"; b.textContent = on ? "Hide password" : "Show password"; },
  askOut: () => openSheet("Sign out?", `<p class="lead">You need your ID and password to come back.</p><p class="err" id="outErr" role="alert"></p><div class="stack">${act("signOut", "Sign out", "danger")}${act("closeSheet", "Stay signed in", "primary")}</div>`),
  async signOut(b) {
    b.disabled = true;
    try { await api("/api/logout", {}); setAt(null); closeSheet(() => { me = accounts = jobs = people = null; swap("#home"); }); }
    catch (e) { $("#outErr").textContent = e.message; b.disabled = false; }
  },
  addPerson: addPersonSheet,
  newPw: (b) => $("#sheetBody").newPw(b),
  onOff: (b) => $("#sheetBody").onOff(b),
  askDelete: () => $("#sheetBody").askDelete(),
  deletePerson: (b) => $("#sheetBody").deletePerson(b),
  sendCreds: () => navigator.share({ text: $("#sheetBody").text }).catch(() => {}),
  copyCreds: () => navigator.clipboard.writeText($("#sheetBody").text).then(() => ($("#crMsg").textContent = "Copied."), () => ($("#crMsg").textContent = "Couldn't copy. Press and hold the text instead.")),
  redeem: redeemSheet,
  agy: agySignin,
  closeSheet: () => closeSheet(),
  // step 1
  quick() { form.resolution = "360p"; saveDraft(); paintHome(); },
  addNow: () => signInOr($("#stepErr"), "add"),
  async recheck(b) {
    b.disabled = true; b.textContent = "Checking…";
    try { for (const a of signedIn().filter((x) => x.credits != null && x.credits < PER16[form.resolution] && !x.busy)) await checkOne(a); $("#top")._html = null; paint(); }
    catch (e) { if ($("#noteErr")) $("#noteErr").textContent = e.message; b.disabled = false; b.textContent = "Check again"; }
  },
  // an ad
  play(b) { const v = $("video", b.parentElement); v.controls = true; b.remove(); v.currentTime = 0; v.play().catch(() => {}); },
  share: shareVideo,
  saveLine: (b) => $("#sheetBody").save(b),
  rewrite: (b) => { editedId = null; return jobAction("/rewrite", b); },
  confirmJob: (b) => jobAction("/confirm", b),
  cancelJob: (b) => jobAction("/cancel", b),
  askStop: () => openSheet("Stop this ad?", `<p class="lead">${job.phase === "queued" ? "Nothing has been spent yet." : "The clip being made now is finished first. Credits already used do not come back."}</p><div class="stack">${act("stopJob", "Stop the ad", "danger")}${act("closeSheet", "Keep making it", "primary")}</div>`),
  stopJob: () => closeSheet(() => jobAction("/cancel")),
  // account
  addAcct: () => signInOr($("#acctErr"), "account"),
  async check() {
    const a = thisAccount();
    checking = true; paintAccount();
    let err = "";
    try { await checkOne(a); say("Credits checked."); } catch (e) { err = e.message; }
    checking = false; paint();
    if ($("#acErr")) $("#acErr").textContent = err;
  },
  rename: renameSheet,
  askRemove: () => openSheet(`Remove ${thisAccount().label}?`, `<p class="lead">The app signs out of it. Your finished ads stay. You can add it again later.</p><p class="err" id="rmErr" role="alert"></p><div class="stack">${act("remove", "Remove", "danger")}${act("closeSheet", "Keep it", "primary")}</div>`),
  async remove(b) {
    const { id } = thisAccount();
    b.disabled = true;
    try { await api(`/api/accounts/${id}`, undefined, "DELETE"); accounts = accounts.filter((a) => a.id !== id); closeSheet(() => back("#accounts")); say("Removed."); }
    catch (e) { $("#rmErr").textContent = e.message; b.disabled = false; }
  },
  install() { installEvt.prompt(); installEvt = null; localStorage.setItem(TIP, "1"); paintInstall(); },
  noTip() { localStorage.setItem(TIP, "1"); paintInstall(); },
};

document.addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b || b.disabled) return;
  const d = b.dataset;
  if (d.act) return ACTS[d.act](b);
  if (d.next) return next(Number(d.next), b);
  if (d.pick) return document.getElementById(d.pick).click();
  if (d.part) return editPart(Number(d.part));
  if (d.person) return personSheet(d.person);
  if (d.signin) return signInOr($("#acctErr") || $("#acErr") || $("#actErr"), route().k === "job" ? "job" : "account", Number(d.signin));
});
document.addEventListener("change", (e) => {
  const t = e.target;
  if (t.dataset.file) { const f = t.files[0]; t.value = ""; return f && upload(t.dataset.file, f); } // reset, so the same file can be picked again
  if (t.type !== "radio") return;
  if (t.name === "brand") { localStorage.setItem(BRAND, t.value); accounts = null; paint(); return refresh(); }
  form[t.name] = t.name === "length" ? Number(t.value) : t.value;
  saveDraft();
  if (t.name !== "language") paintHome();
});
document.addEventListener("input", (e) => {
  const f = e.target.dataset.field;
  if (!f) return;
  form[f] = e.target.value;
  e.target.removeAttribute("aria-invalid");
  $("#stepErr").textContent = "";
  saveDraft();
});
// The keyboard opened: bring the field being typed in back into view (the sign-in does this itself).
addEventListener("resize", () => { const f = document.activeElement; if (!sheet.classList.contains("full") && f?.matches("input[type=text],input[type=password],textarea")) f.scrollIntoView({ block: "center" }); });
document.addEventListener("dragover", (e) => { if (e.target.closest(".drop")) e.preventDefault(); });
document.addEventListener("drop", (e) => {
  const box = e.target.closest("[data-photo]");
  if (box) { e.preventDefault(); if (e.dataTransfer.files[0]) upload(box.dataset.photo, e.dataTransfer.files[0]); }
});

addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; paintInstall(); });
addEventListener("appinstalled", () => { installEvt = null; localStorage.setItem(TIP, "1"); paintInstall(); });
addEventListener("online", () => { if (me) refresh(); else go(); });
addEventListener("hashchange", go);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
if (history.state?.sheet) { history.replaceState({ i: history.state.i }, ""); } // reloaded with a sheet open
go();
