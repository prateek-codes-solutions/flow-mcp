// Sign-in screens for the phone app (used by app.js), drawn inside its full-screen sheet:
//   openSignin(container, account, {intro, onBack, onSignedIn, onAccount, onDone})
//       H1 asks for the Gmail, H2 how to sign in, then Google's real page from the server's Chrome in a card (H3 password,
//       H4 check your phone), with real inputs over its fields; H5 "You're signed in". Google's page is never copied.
//   openAgySignin(container, {onDone}) - signs the person in to Antigravity: open a Google link, copy the code, paste it.
// Both return {close(), back()}; back() goes one screen back and says whether it did.

async function api(path, body) {
  const opts = { credentials: "same-origin", headers: { "x-ugc": "1" } };
  if (body !== undefined) Object.assign(opts, { method: "POST", body: JSON.stringify(body), headers: { "x-ugc": "1", "content-type": "application/json" } });
  const r = await fetch(path, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data;
}

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "style") e.style.cssText = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  e.append(...kids);
  return e;
}

// Reads the server's messages: header length, picture length (32-bit each), JSON header, WebP picture (may be empty).
async function readMessages(body, onMessage) {
  const reader = body.getReader();
  let buf = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const joined = new Uint8Array(buf.length + value.length);
    joined.set(buf);
    joined.set(value, buf.length);
    buf = joined;
    while (buf.length >= 8) {
      const v = new DataView(buf.buffer, buf.byteOffset);
      const head = v.getUint32(0), end = 8 + head + v.getUint32(4);
      if (buf.length < end) break;
      await onMessage(JSON.parse(new TextDecoder().decode(buf.subarray(8, 8 + head))), buf.slice(8 + head, end));
      buf = buf.slice(end);
    }
  }
}

const svg = (d, size, w = 2, more = "") => {
  const t = document.createElement("template");
  t.innerHTML = `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" stroke-width="${w}" aria-hidden="true">${more}<path d="${d}"/></svg>`;
  return t.content.firstChild;
};
const PHONE = ["M11 18.5h2", '<rect x="6" y="2.5" width="12" height="19" rx="3"/>'];
const phoneIcon = (size) => svg(PHONE[0], size, 2, PHONE[1]);

export function openSignin(container, account, { intro, onBack, onSignedIn, onAccount, onDone }) {
  const base = `/api/signin/${encodeURIComponent(account.id)}`;
  const dialog = container.closest("dialog");
  const vv = window.visualViewport;
  let closed = false, finished = false;
  let started = null; // the promise of the server's sign-in tab
  let stream = null; // AbortController of the open connection
  let tries = 0, alive = 0, hiddenAt = 0, retry = 0;
  let head = {}; // the newest message shown
  let emailSent = false;

  let chose = false; // the person picked a way to sign in (H2), or is already working on Google's page
  let viaPhone = false; // and it was "Tap Yes on my phone"

  const heading = (text, note) => [el("h2", { tabindex: "-1" }, text), el("p", { class: "gs-sub" }, note)];

  // ---------- H1: the email ----------
  const email = el("input", { type: "email", id: "gsEmail", name: "email", inputmode: "email", autocomplete: "email", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "go", placeholder: "name@gmail.com" });
  const formErr = el("p", { class: "err", role: "alert" });
  const form = el("form", { class: "gs-screen", novalidate: "", onsubmit: sendEmail },
    el("div", { class: "gs-title" }, ...heading("What is your Gmail?", intro)),
    el("div", { class: "field" }, el("label", { class: "lbl", for: "gsEmail" }, "Gmail address"), email, formErr),
    el("button", { type: "submit", class: "btn primary" }, "Continue"),
    el("p", { class: "gs-safe" }, svg("M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z", 24), el("span", {}, "This account stays signed in on the app owner's computer. A separate Gmail just for ads is safest.")));

  // ---------- H2: how to sign in ----------
  const who = el("p", { class: "gs-sub" });
  const way = (cls, ic, text, note, go) => el("button", { type: "button", class: `gs-way ${cls}`, onclick: go }, el("span", { class: "gs-wayic" }, ic), el("span", { class: "t" }, el("b", {}, text), el("small", {}, note)), svg("M9 5l7 7-7 7", 20));
  const ways = el("div", { class: "gs-screen" },
    el("div", { class: "gs-title" }, el("h2", { tabindex: "-1" }, "How do you want to sign in?"), who),
    el("div", { class: "gs-ways" },
      way("primary", phoneIcon(28), "Tap Yes on my phone", "No password needed", usePhone),
      way("", svg("M11.5 11.5L20 3M16 7l3 3", 28, 2, '<circle cx="8" cy="15" r="4.5"/>'), "Type my password", "On Google's own page", () => { chose = true; show(live); })),
    el("p", { class: "small" }, "Google may sometimes ask for a different check. We will show you what to do."));
  function usePhone() {
    chose = viaPhone = true;
    send({ type: "help" });
    words();
    show(live);
  }

  // ---------- a long list on Google's page (countries): our own list with a search, instead of a tiny one to scroll ----------
  const pickHead = el("h2", { tabindex: "-1" });
  const pickFind = el("input", { type: "search", "aria-label": "Search the list", placeholder: "Search", autocomplete: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "search", oninput: () => fillPick() });
  const pickList = el("div", { class: "gs-options" });
  const pick = el("div", { class: "gs-screen gs-pick" }, el("div", { class: "gs-picktop gs-title" }, pickHead, pickFind), pickList);
  let options = null, optionsKey = "", pickedAt = -1;
  function fillPick() {
    const plain = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(), want = plain(pickFind.value.trim());
    let rows = options.map((text, index) => ({ text, index })).filter((o) => o.text && plain(o.text).includes(want));
    if (!want && /Calcutta|Kolkata/.test(Intl.DateTimeFormat().resolvedOptions().timeZone)) rows = [...rows.filter((o) => /^India \(/.test(o.text)).slice(0, 1), ...rows];
    pickList.replaceChildren(...rows.map((o) => el("button", { type: "button", onclick: () => choose(o) }, o.text)), ...(rows.length ? [] : [el("p", { class: "small" }, "Nothing found. Try fewer letters.")]));
  }
  function choose(o) {
    pickFind.blur();
    chose = true;
    send({ type: "pick", ...o });
    pickedAt = handled();
    show(live);
  }
  function showPick(list) {
    const key = list.join("|");
    if (key !== optionsKey || pick.hidden) {
      optionsKey = key;
      options = list;
      pickHead.textContent = list.filter((t) => /\(\+\d+\)/.test(t)).length > 5 ? "Choose your country" : "Choose one";
      pickFind.value = "";
      fillPick();
      show(pick);
      dialog && (dialog.scrollTop = 0);
    }
  }

  // ---------- in between: a spinner, a success or an error ----------
  const waitIcon = el("span", { class: "spin lg", "aria-hidden": "true" });
  const waitText = el("p", { role: "status" });
  const waitBtn = el("button", { type: "button", class: "btn primary", onclick: () => waitAct() }, "Try again");
  const wait = el("div", { class: "gs-screen gs-wait" }, waitIcon, waitText, waitBtn);
  let waitAct = restart;

  // ---------- step 2: Google's real page ----------
  const img = el("img", { alt: "Google's sign-in page. Tap it as usual.", draggable: "false" });
  const page = el("div", { class: "gs-page" }, img);
  const bar = el("div", { class: "gs-bar", "aria-hidden": "true" });
  const card = el("div", { class: "gs-card" }, el("div", { class: "gs-label" }, svg("M8 10V7a4 4 0 0 1 8 0v3", 16, 2.2, '<rect x="5" y="10" width="14" height="10" rx="2"/>'), "Google's own page", bar), page);
  const tipHead = el("h2", { tabindex: "-1" });
  const tipText = el("p", { class: "gs-sub" });
  const tip = el("div", { class: "gs-title", role: "status" }, tipHead, tipText);
  const list = el("ol", { class: "gs-list" }, ...["Swipe down from the top of your phone", "Tap the message from Google", "Tap Yes, then the number if you see one", "Come back here"].map((t) => el("li", {}, t)));
  const stage = el("div", { class: "gs-stage" }, tip, card, list);
  const toast = el("p", { class: "gs-toast", role: "status" });
  const hint = el("p", { class: "gs-hint", role: "status" });
  const welcomeBtn = el("button", { type: "button", class: "btn primary", onclick: () => finish(true) }, "Finish");
  const helpBtn = el("button", { type: "button", class: "btn line", onclick: usePhone }, phoneIcon(22), "Forgot it? Use my phone");
  const noMsgBtn = el("button", { type: "button", class: "btn line", onclick: () => { hint.textContent = "On Google's page above, tap Resend it, or tap Try another way."; stage.scrollTop = 0; } }, "I didn't get a message");
  const keepFocus = (e) => e.preventDefault(); // or the keyboard closes and the screen moves under the finger
  const next = el("button", { type: "button", class: "btn primary gs-next", onmousedown: keepFocus, onclick: () => current && submit(current) }, "Next");
  const doneBtn = el("button", { type: "button", class: "btn small", onclick: () => finish(true) }, "I've signed in");
  const stuck = el("details", { class: "gs-stuck" }, el("summary", {}, "Need help?"),
    el("div", { class: "btns" }, el("button", { type: "button", class: "btn small", onclick: restart }, "Start again"), doneBtn));
  const live = el("div", { class: "gs-live" }, stage, toast, el("div", { class: "gs-foot" }, hint, welcomeBtn, helpBtn, noMsgBtn, next, stuck));

  // ---------- H5: signed in ----------
  const doneText = el("p", { role: "status" });
  const goBtn = el("button", { type: "button", class: "btn white", onclick: () => onDone(false) });
  const otherBtn = el("button", { type: "button", class: "btn bare", onclick: () => onDone(true) });
  const ready = el("div", { class: "gs-done" }, el("div", { class: "gs-ok" }, el("span", {}, svg("M5 12.5l4.5 4.5L19 7.5", 66, 2.6)), el("h2", { tabindex: "-1" }, "You're signed in"), doneText), el("div", { class: "gs-doneBtns" }, goBtn, otherBtn));

  const steps = el("div", { class: "prog", role: "img" }, el("i"), el("i"), el("i"));
  const screens = [form, ways, pick, wait, live, ready];
  function show(which) {
    const n = which === form ? 1 : which === ready ? 3 : 2, changed = which.hidden || !which.isConnected;
    for (const s of screens) s.hidden = s !== which;
    [...steps.children].forEach((i, k) => i.classList.toggle("on", k < n));
    steps.setAttribute("aria-label", `Step ${n} of 3`);
    dialog?.classList.toggle("gs-on", which === live);
    dialog?.classList.toggle("gs-end", which === ready);
    onBack(which !== form);
    if (changed) which.querySelector("h2")?.focus({ preventScroll: true });
  }
  // What we say around Google's page. Google decides what comes next, so the words follow the page, never the plan.
  function words() {
    const phoneList = viaPhone && !head.approve && !head.help && !head.welcome;
    const [h, p] = head.approve ? ["Check your phone", "Open the message from Google. Tap Yes, then the number here if you see one."]
      : head.welcome ? ["Almost done", "If you see a message here, accept it. Then tap Finish."]
      : phoneList ? ["Choose your phone", "Tap the line about tapping Yes on your phone or tablet."] : ["", ""];
    tip.hidden = !h;
    if (tipHead.textContent !== h) { tipHead.textContent = h; tipText.textContent = p; stage.scrollTop = 0; hint.textContent = ""; }
    list.hidden = noMsgBtn.hidden = !head.approve;
    helpBtn.hidden = !head.help;
    welcomeBtn.hidden = !head.welcome;
    const say = head.approve ? hint.textContent || "Waiting for you to tap Yes…" : head.help ? "We never save your password." : "";
    if (hint.textContent !== say) hint.textContent = say; // writing the same words again would read them out again
  }
  function waiting(text, act, label = "Try again") {
    waitText.textContent = text;
    waitText.className = act ? "err" : "";
    waitIcon.hidden = !!act;
    waitBtn.hidden = !act;
    waitBtn.textContent = label;
    waitAct = act;
    show(wait);
  }

  function sendEmail(e) {
    e.preventDefault();
    const text = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(text)) {
      formErr.textContent = "Type your full email address, such as name@gmail.com.";
      return email.focus();
    }
    formErr.textContent = "";
    emailSent = true;
    email.blur();
    waiting("Opening Google…");
    who.textContent = text;
    started.then(() => api(`${base}/input`, { inputs: [{ type: "email", text }] })).catch((err) => {
      if (closed || !emailSent || wait.hidden) return;
      emailSent = false;
      formErr.textContent = err.message;
      show(form);
    });
  }

  // ---------- sending ----------
  // One request at a time; what happens meanwhile goes out together in the next one. So text and taps keep their order.
  const queue = [];
  let sending = false, workTimer = 0, workFrom = -1;
  const handled = () => (head.n ?? 0) + (sending ? 1 : 0); // a message with a higher n shows the result of what is sent now
  function send(...inputs) {
    queue.push(...inputs);
    workFrom = handled();
    bar.classList.add("on");
    clearTimeout(workTimer);
    workTimer = setTimeout(rest, 10_000);
    setTimeout(flush, 30); // leaving a field and tapping Google's button are one touch: send both together
  }
  function rest() {
    workFrom = -1;
    bar.classList.remove("on");
    page.style.transform = "";
  }
  async function flush() {
    if (sending || closed || !queue.length) return;
    sending = true;
    const inputs = queue.splice(0);
    try {
      await api(`${base}/input`, { inputs });
      toast.textContent = "";
    } catch (e) {
      for (const i of inputs) if (i.type === "fill" && fields.has(i.key)) fields.get(i.key).dirty = true; // the text is still in its box
      queue.length = 0; // whatever was tapped after it would now hit the wrong thing
      rest();
      toast.textContent = e instanceof TypeError ? "No connection. Please try that again." : e.message;
    }
    sending = false;
    flush();
  }

  // ---------- the fields: real inputs on top of Google's ----------
  const fields = new Map(); // key -> {input, dirty, sentAt, empty}
  let current = null;

  function commit(f, enter) {
    if (!f.dirty && !enter) return;
    send({ type: "fill", key: f.key, ...(f.dirty ? { text: f.input.value } : {}), ...(enter ? { enter: true } : {}) });
    f.dirty = false;
    f.sentAt = handled();
  }
  function submit(f) {
    commit(f, true);
    f.input.blur(); // closes the keyboard, so the answer can be seen
  }
  function layFields(list) {
    const seen = new Set(list.map((d) => d.key));
    for (const [key, f] of fields) if (!seen.has(key)) { f.input.remove(); fields.delete(key); if (current === f) setCurrent(null); }
    for (const d of list) {
      let f = fields.get(d.key);
      if (!f) {
        f = { key: d.key, dirty: false, sentAt: -1 };
        const own = f;
        f.input = el(d.type === "textarea" ? "textarea" : "input", {
          class: "gs-field", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "go",
          oninput: () => { own.dirty = true; own.input.classList.add("has"); },
          onkeydown: (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(own); } },
          onfocus: () => { chose = true; setCurrent(own); },
          onblur: () => { commit(own); if (current === own) setCurrent(null); },
        });
        page.append(f.input);
        fields.set(d.key, f);
      }
      const i = f.input;
      if (i.tagName === "INPUT") {
        const type = d.type === "password" ? "password" : "text"; // masked here exactly when Google masks it
        if (i.type !== type) i.type = type;
      }
      i.inputMode = d.inputmode || { email: "email", tel: "tel", number: "numeric", url: "url" }[d.type] || "text";
      i.setAttribute("aria-label", d.label || "Text field");
      const pct = (a, b) => `${(a / b) * 100}%`;
      Object.assign(i.style, { left: pct(d.x, head.w), top: pct(d.y, head.h), width: pct(d.w, head.w), height: pct(d.h, head.h), fontSize: `${Math.max(16, d.font)}px` });
      i.style.setProperty("--fg", d.color);
      i.style.setProperty("--bg", d.bg);
      if (!f.dirty && head.n > f.sentAt) { // Google's picture now shows this text itself
        i.classList.remove("has");
        if (d.empty && current !== f) i.value = "";
      }
    }
  }
  function setCurrent(f) {
    current = f;
    fit();
  }

  // ---------- touch: a tap taps, a drag scrolls ----------
  img.addEventListener("click", (e) => {
    if (dragged || !head.w) return;
    chose = true;
    const box = img.getBoundingClientRect();
    const x = e.clientX - box.left, y = e.clientY - box.top;
    const dot = el("span", { class: "gs-ripple", style: `left:${x}px;top:${y}px`, onanimationend: () => dot.remove() });
    page.append(dot);
    if (current) commit(current);
    send({ type: "tap", x: (x / box.width) * head.w, y: (y / box.height) * head.h });
    current?.input.blur();
  });
  img.addEventListener("mousedown", keepFocus);
  // A long page is one long picture that the phone scrolls itself. When a part of Google's page scrolls on its own, our
  // scrolling is used up first and the rest of the drag moves that part, on the server.
  let drag = null, dragged = false;
  img.addEventListener("pointerdown", (e) => {
    dragged = false;
    drag = null;
    if (!head.inner) return;
    const box = img.getBoundingClientRect(), k = head.w / box.width, at = { x: (e.clientX - box.left) * k, y: (e.clientY - box.top) * k }, r = head.inner;
    drag = { y: e.clientY, top: stage.scrollTop, left: 0, k, at, inside: at.x >= r.x && at.x <= r.x + r.w && at.y >= r.y && at.y <= r.y + r.h };
    img.setPointerCapture(e.pointerId);
  });
  img.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dy = drag.y - e.clientY;
    if (Math.abs(dy) < 8 && !dragged) return;
    dragged = true;
    stage.scrollTop = drag.top + dy;
    drag.left = drag.inside ? dy - (stage.scrollTop - drag.top) : 0;
  });
  img.addEventListener("pointerup", () => {
    if (drag && dragged && Math.abs(drag.left) > 4) send({ type: "scroll", ...drag.at, dy: drag.left * drag.k * 2 }); // twice as far: there is no glide after the finger lifts
    drag = null;
  });

  // ---------- receiving ----------
  async function onMessage(h, bytes) {
    alive = Date.now();
    tries = 0;
    if (!h.phase || closed || finished) return; // {} only says "still here"
    toast.textContent = "";
    if (bytes.length) {
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/webp" }));
      const ready = new Image();
      ready.src = url;
      await ready.decode().catch(() => {});
      const old = img.src;
      img.src = url;
      if (old) URL.revokeObjectURL(old);
      page.style.transform = "";
    }
    if (h.phase === "signedIn") return void finish();
    if (h.phase === "failed") return waiting(h.error, restart);
    if (h.phase === "email" && (h.error || !emailSent)) {
      emailSent = false;
      formErr.textContent = h.error;
      if (form.hidden) show(form);
      return;
    }
    if (h.phase === "checking") return waiting("Asking Google…");
    if (h.phase === "opening" && emailSent) return waiting(live.hidden ? "Opening Google…" : "Almost done…");
    if (h.phase !== "live" || !h.w) return void (h.phase === "live" && waiting("Opening Google…"));
    head = h;
    page.style.aspectRatio = `${h.w} / ${h.h}`;
    img.style.touchAction = h.inner ? "none" : "";
    layFields(h.fields);
    if (workFrom >= 0 && h.n > workFrom) rest();
    words();
    if (h.options && h.n > pickedAt) return showPick(h.options);
    const which = h.help && !chose ? ways : live; // H2 is asked once, and never when Google wants something else
    if (which.hidden) show(which);
  }

  async function connect() {
    clearTimeout(retry);
    stream?.abort();
    if (closed || finished) return;
    const mine = (stream = new AbortController());
    alive = Date.now();
    try {
      const r = await fetch(`${base}/frames`, { credentials: "same-origin", cache: "no-store", signal: mine.signal });
      if (stream !== mine) return;
      if (r.status === 404) return waiting("The sign-in took too long and was closed. Please start again.", restart, "Start again");
      if (r.ok) await readMessages(r.body, onMessage);
    } catch {}
    if (stream !== mine || closed || finished) return;
    if (tries++) toast.textContent = "Reconnecting…";
    retry = setTimeout(connect, Math.min(5000, 500 * tries));
  }
  const back = () => {
    if (document.hidden) return void (hiddenAt = Date.now());
    if (stream && Date.now() - hiddenAt > 2000) { tries = 0; connect(); } // the phone may have cut the connection while away
  };
  const watch = setInterval(() => { if (stream && Date.now() - alive > 35_000) connect(); }, 5000);
  document.addEventListener("visibilitychange", back);
  window.addEventListener("online", back);

  // ---------- size: the sheet is always exactly the part of the screen that can be seen, keyboard or not ----------
  function fit() {
    if (!dialog || !vv || vv.scale > 1.01) return; // zoomed in with two fingers: leave it
    dialog.style.top = `${vv.offsetTop}px`;
    dialog.style.height = `${vv.height}px`;
    dialog.classList.toggle("gs-kb", !!current);
    current?.input.scrollIntoView({ block: "center" });
  }
  vv?.addEventListener("resize", fit);
  vv?.addEventListener("scroll", fit);

  // ---------- start, finish, close ----------
  // Google lays its page out for the card: the screen minus 16 px and a border on each side, and minus our header, the
  // card's label and the buttons. Measured once, before any keyboard is open.
  const size = { w: Math.min(innerWidth, 480) - 36, h: innerHeight - 316 };
  function start(after = Promise.resolve()) {
    const mine = (started = after.then(() => api(`${base}/start`, size)));
    mine.then(() => started === mine && connect(), (e) => { if (!closed && started === mine) waiting(e.message, restart); });
  }
  const closeRemote = () => started.catch(() => {}).then(() => api(`${base}/input`, { inputs: [{ type: "close" }] })).catch(() => {});
  function restart() {
    stream?.abort();
    stream = null;
    finished = emailSent = chose = viaPhone = false;
    head = {};
    queue.length = 0;
    pickedAt = -1;
    layFields([]);
    rest();
    formErr.textContent = "";
    stuck.open = false;
    show(form);
    start(closeRemote());
  }
  async function finish(byHand) {
    if (finished) return;
    finished = true;
    stream?.abort();
    waiting("Checking your account…");
    try {
      const { account: a } = await api(`${base}/done`, {});
      if (closed) return;
      if (!a?.signedIn) return waiting("We could not see a sign-in yet. Please start again.", restart, "Start again");
      const [go, other] = onSignedIn(a);
      goBtn.textContent = go;
      otherBtn.textContent = other || "";
      otherBtn.hidden = !other;
      credits(a);
      show(ready);
    } catch (e) {
      finished = false;
      if (!closed) waiting(e instanceof TypeError ? "No connection. Check your internet, then try again." : e.message, () => finish(true));
    }
  }
  // The server reads the credits after the sign-in (5 to 10 s). They are filled in when they come; nobody waits for them.
  async function credits(a) {
    for (const end = Date.now() + 20_000; ; ) {
      doneText.textContent = `${a.label} ${a.credits != null ? `has ${a.credits.toLocaleString("en-US")} credits` : "is ready"}. You won't need to do this every time.`;
      if (a.credits != null || Date.now() > end) return;
      await new Promise((ok) => setTimeout(ok, 2000));
      if (closed) return;
      const list = await api(`/api/brands/${a.brandId}/accounts`).then((r) => r.accounts, () => []);
      if (closed) return;
      a = list.find((x) => x.id === a.id) || a;
      onAccount(a);
    }
  }
  function goBack() {
    if (finished || form.hidden === false) return false;
    if (!pick.hidden) choose({ index: -1, text: "" });
    else if (!live.hidden && head.help) { chose = viaPhone = false; current?.input.blur(); show(ways); }
    else restart();
    return true;
  }
  function close() {
    if (closed) return;
    closed = true;
    if (!finished) closeRemote();
    stream?.abort();
    clearInterval(watch);
    clearTimeout(retry);
    clearTimeout(workTimer);
    document.removeEventListener("visibilitychange", back);
    window.removeEventListener("online", back);
    vv?.removeEventListener("resize", fit);
    vv?.removeEventListener("scroll", fit);
    if (img.src) URL.revokeObjectURL(img.src);
    if (dialog) { dialog.style.top = dialog.style.height = ""; dialog.classList.remove("gs-on", "gs-kb", "gs-end"); }
  }

  container.replaceChildren(steps, ...screens);
  show(form);
  start();
  return { close, back: goBack };
}

export function openAgySignin(container, { onDone } = {}) {
  const status = el("p", { class: "lead", "aria-live": "polite" }, "Checking…");
  const err = el("p", { class: "err", role: "alert" });
  const link = el("a", { target: "_blank", rel: "noopener", hidden: "", class: "agy-link" }, "Open the Google sign-in page");
  const code = el("input", { type: "text", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", placeholder: "Paste the code here", "aria-label": "Code from Google" });

  const getLink = el(
    "button",
    {
      type: "button",
      class: "btn primary",
      onclick: async () => {
        err.textContent = "";
        // Open the tab now, while the tap still counts, or the phone may block it as a pop-up.
        const tab = window.open("", "_blank");
        getLink.disabled = true;
        try {
          const { url } = await api("/api/agy/start", {});
          link.href = url;
          link.hidden = false;
          if (tab) tab.location = url;
          status.textContent = "A Google page opened. Choose your Google account and allow access. Then copy the code it shows, come back here and paste it below.";
        } catch (e) {
          if (tab) tab.close();
          err.textContent = e.message;
        } finally {
          getLink.disabled = false;
        }
      },
    },
    "Get sign-in link",
  );

  const submit = el("button", { type: "submit", class: "btn line" }, "Send the code");
  const form = el(
    "form",
    {
      class: "stack",
      onsubmit: async (e) => {
        e.preventDefault();
        if (submit.disabled) return;
        if (!code.value.trim()) return (err.textContent = "Paste the code Google showed you.");
        submit.disabled = true;
        err.textContent = "";
        status.textContent = "Signing you in…";
        try {
          const r = await api("/api/agy/code", { code: code.value.trim() });
          code.value = "";
          if (r.signedIn) {
            show(r);
            onDone && onDone(r);
          } else {
            status.textContent = "";
            err.textContent = r.reason === "expired"
              ? "That sign-in link has expired. Tap Get sign-in link to get a new one, then paste the new code."
              : "That code didn't work. Each code works only once, and only for the newest link. Tap Get sign-in link and paste the new code.";
          }
        } catch (e2) {
          status.textContent = "";
          err.textContent = e2.message;
        } finally {
          submit.disabled = false;
        }
      },
    },
    code,
    submit,
  );

  const show = (s) =>
    (status.textContent = s.signedIn
      ? `Signed in${s.email ? ` as ${s.email}` : ""} ✓`
      : "Google's Antigravity writes the words for your ads. Sign in once with your own Google account.");

  container.replaceChildren(el("div", { class: "stack agy" }, status, getLink, link, form, err));
  api("/api/agy/status").then(show, (e) => {
    status.textContent = "";
    err.textContent = e.message;
  });
  return { close() {} };
}
