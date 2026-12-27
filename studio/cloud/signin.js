// Sign-in screens for the phone app (used by app.js):
//   openSignin(container, accountId, {onDone})  - asks for the Google email, then shows Google's real page from the
//                                                 server's Chrome, with real inputs over its fields; closes by itself.
//   openAgySignin(container, {onDone})          - signs the person in to Antigravity (writes the scripts): open a
//                                                 Google link, copy the code, paste it here.
// Both return {close()}. Plain HTML + fetch, no framework. Class names match studio/ugc.html (btn, primary, big, note, err).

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

export function openSignin(container, accountId, { onDone } = {}) {
  const base = `/api/signin/${encodeURIComponent(accountId)}`;
  const dialog = container.closest("dialog");
  const vv = window.visualViewport;
  let closed = false, finished = false;
  let started = null; // the promise of the server's sign-in tab
  let stream = null; // AbortController of the open connection
  let tries = 0, alive = 0, hiddenAt = 0, retry = 0;
  let head = {}; // the newest message shown
  let emailSent = false;

  // ---------- step 1: our own screen ----------
  const email = el("input", { type: "email", id: "gsEmail", name: "email", inputmode: "email", autocomplete: "email", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "go", placeholder: "name@gmail.com" });
  const formErr = el("p", { class: "err", role: "alert" });
  const form = el("form", { class: "gs-form", novalidate: "", onsubmit: sendEmail },
    el("p", {}, "Which Google account should make your videos? Type its email. Next, you sign in on Google's own page."),
    el("label", { class: "lbl", for: "gsEmail" }, "Google account email"),
    email,
    formErr,
    el("button", { type: "submit", class: "btn primary big" }, "Continue"),
    el("p", { class: "note" }, "This signs the account in on the app owner's computer, so that it can make videos there. A separate Google account just for ads is a better choice than your main one."));

  // ---------- in between: a spinner, a success or an error ----------
  const waitIcon = el("span", { class: "spin lg", "aria-hidden": "true" });
  const waitText = el("p", { role: "status" });
  const waitBtn = el("button", { type: "button", class: "btn primary", onclick: () => waitAct() }, "Try again");
  const wait = el("div", { class: "gs-wait" }, waitIcon, waitText, waitBtn);
  let waitAct = restart;

  // ---------- step 2: Google's real page ----------
  const img = el("img", { alt: "Google's sign-in page. Tap it as usual.", draggable: "false" });
  const page = el("div", { class: "gs-page" }, img);
  const stage = el("div", { class: "gs-stage" }, page);
  const bar = el("div", { class: "gs-bar", "aria-hidden": "true" });
  const toast = el("p", { class: "gs-toast", role: "status" });
  const hint = el("p", { class: "gs-hint", role: "status" });
  const welcomeBtn = el("button", { type: "button", class: "btn primary", onclick: () => finish(true) }, "Finish");
  const helpBtn = el("button", { type: "button", class: "btn", onclick: () => send({ type: "help" }) }, "No password? Use your phone");
  const keepFocus = (e) => e.preventDefault(); // or the keyboard closes and the screen moves under the finger
  const next = el("button", { type: "button", class: "btn primary gs-next", onmousedown: keepFocus, onclick: () => current && submit(current) }, "Next");
  const doneBtn = el("button", { type: "button", class: "btn small", onclick: () => finish(true) }, "I've signed in");
  const stuck = el("details", { class: "gs-stuck" }, el("summary", {}, "Need help?"),
    el("div", { class: "btns" }, doneBtn, el("button", { type: "button", class: "btn small", onclick: restart }, "Start again")));
  const live = el("div", { class: "gs-live" }, bar, stage, toast, el("div", { class: "gs-foot" }, hint, welcomeBtn, helpBtn, next, stuck));

  function show(which) {
    for (const s of [form, wait, live]) s.hidden = s !== which;
    dialog?.classList.toggle("gs-on", which === live);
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
          onfocus: () => setCurrent(own),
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
    const box = img.getBoundingClientRect();
    const x = e.clientX - box.left, y = e.clientY - box.top;
    const dot = el("span", { class: "gs-ripple", style: `left:${x}px;top:${y}px`, onanimationend: () => dot.remove() });
    page.append(dot);
    if (current) commit(current);
    send({ type: "tap", x: (x / box.width) * head.w, y: (y / box.height) * head.h });
    current?.input.blur();
  });
  img.addEventListener("mousedown", keepFocus);
  // A long page is one long picture that the phone scrolls itself. Only when a part of Google's page scrolls on its own
  // does the drag go to the server: first our own scrolling is used up, the rest moves the page there.
  let drag = null, dragged = false;
  img.addEventListener("pointerdown", (e) => {
    dragged = false;
    drag = null;
    if (!head.inner) return;
    const box = img.getBoundingClientRect(), k = head.w / box.width;
    drag = { y: e.clientY, top: stage.scrollTop, left: 0, k, at: { x: (e.clientX - box.left) * k, y: (e.clientY - box.top) * k } };
    img.setPointerCapture(e.pointerId);
  });
  img.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dy = drag.y - e.clientY;
    if (Math.abs(dy) < 8 && !dragged) return;
    dragged = true;
    stage.scrollTop = drag.top + dy;
    drag.left = dy - (stage.scrollTop - drag.top);
    page.style.transform = `translateY(${-drag.left}px)`;
  });
  img.addEventListener("pointerup", () => {
    if (drag && dragged && Math.abs(drag.left) > 4) send({ type: "scroll", ...drag.at, dy: drag.left * drag.k });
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
    if (h.phase !== "live" || !h.w) return void (h.phase === "live" && waiting("Opening Google…"));
    head = h;
    if (live.hidden) { stage.scrollTop = 0; show(live); }
    page.style.aspectRatio = `${h.w} / ${h.h}`;
    img.style.touchAction = h.inner ? "none" : "";
    layFields(h.fields);
    if (workFrom >= 0 && h.n > workFrom) rest();
    helpBtn.hidden = !h.help;
    hint.hidden = !(h.approve || h.welcome);
    hint.textContent = h.welcome
      ? "You're signed in. If Flow asks you to accept something, do it above, then tap Finish."
      : "Check your phone. Open the message from Google and tap Yes, or choose the number shown above. Then come back here.";
    welcomeBtn.hidden = !h.welcome;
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
  function start(after = Promise.resolve()) {
    const w = Math.min(dialog?.clientWidth || innerWidth, 560);
    const h = (dialog?.clientHeight || innerHeight) - 164; // minus our header, one button and "Need help?"
    const mine = (started = after.then(() => api(`${base}/start`, { w, h })));
    mine.then(() => started === mine && connect(), (e) => { if (!closed && started === mine) waiting(e.message, restart); });
  }
  const closeRemote = () => started.catch(() => {}).then(() => api(`${base}/input`, { inputs: [{ type: "close" }] })).catch(() => {});
  function restart() {
    stream?.abort();
    stream = null;
    finished = emailSent = false;
    head = {};
    queue.length = 0;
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
    waiting(byHand ? "Checking your account…" : "Signed in. Checking your account…");
    try {
      const { account } = await api(`${base}/done`, {});
      if (closed) return;
      if (!account?.signedIn) return waiting("We could not see a sign-in yet. Please start again.", restart, "Start again");
      waiting("You're signed in.");
      waitIcon.hidden = true;
      wait.classList.add("ok");
      setTimeout(() => !closed && onDone && onDone(account), 1200);
    } catch (e) {
      finished = false;
      if (!closed) waiting(e instanceof TypeError ? "No connection. Check your internet, then try again." : e.message, () => finish(true));
    }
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
    if (dialog) { dialog.style.top = dialog.style.height = ""; dialog.classList.remove("gs-on", "gs-kb"); }
  }

  container.replaceChildren(form, wait, live);
  show(form);
  start();
  return { close };
}

export function openAgySignin(container, { onDone } = {}) {
  const status = el("p", { class: "note", "aria-live": "polite" }, "Checking…");
  const err = el("p", { class: "err", role: "alert" });
  const link = el("a", { target: "_blank", rel: "noopener", style: "display:none;word-break:break-all" }, "Open the Google sign-in page");
  const code = el("input", { type: "text", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", placeholder: "Paste the code here", "aria-label": "Code from Google", style: "flex:1;min-width:0;font-size:16px;padding:10px;border-radius:10px;border:1px solid var(--line,#ccc)" });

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
          link.style.display = "";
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

  const submit = el("button", { type: "submit", class: "btn" }, "Submit");
  const form = el(
    "form",
    {
      style: "display:flex;gap:8px;margin-top:12px",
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
      ? `Antigravity is signed in${s.email ? ` as ${s.email}` : ""} ✓`
      : "Antigravity writes the words for your ads. Sign in once with your own Google account.");

  container.replaceChildren(status, el("div", { class: "btns" }, getLink), link, form, err);
  api("/api/agy/status").then(show, (e) => {
    status.textContent = "";
    err.textContent = e.message;
  });
  return { close() {} };
}
