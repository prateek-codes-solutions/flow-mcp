// Sign-in screens for the phone app (used by app.js):
//   openSignin(container, accountId, {onDone})  - shows the server's Chrome live; the person taps and types into it to
//                                                 sign in to their Google account for Flow.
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

export function openSignin(container, accountId, { onDone } = {}) {
  const base = `/api/signin/${encodeURIComponent(accountId)}`;
  let frame = { w: 430, h: 932 };
  let es = null;
  let closed = false;

  const status = el("p", { class: "note", "aria-live": "polite" }, "Opening the sign-in screen…");
  const err = el("p", { class: "err", role: "alert" });
  const img = el("img", {
    alt: "The Google sign-in screen. Tap it to click.",
    style: "display:block;width:100%;height:auto;min-height:200px;background:#eee;border:1px solid var(--line,#ddd);border-radius:12px;touch-action:none;user-select:none;-webkit-user-select:none",
    draggable: "false",
  });
  const text = el("input", { type: "text", autocomplete: "off", autocapitalize: "none", autocorrect: "off", spellcheck: "false", placeholder: "Your email or password", "aria-label": "Text to type into the screen", style: "flex:1;min-width:0;font-size:16px;padding:10px;border-radius:10px;border:1px solid var(--line,#ccc)" });

  const send = (input) =>
    api(`${base}/input`, input).then(
      () => (err.textContent = ""),
      (e) => (err.textContent = e.message),
    );

  // A short touch is a tap at that spot; a longer drag scrolls the page.
  let start = null;
  img.addEventListener("pointerdown", (e) => {
    start = { x: e.clientX, y: e.clientY };
    e.preventDefault();
  });
  img.addEventListener("pointerup", (e) => {
    if (!start || !img.clientWidth) return;
    const dy = e.clientY - start.y;
    const scale = frame.w / img.clientWidth;
    if (Math.hypot(e.clientX - start.x, dy) < 10) {
      const box = img.getBoundingClientRect();
      send({ type: "tap", x: (e.clientX - box.left) * scale, y: (e.clientY - box.top) * scale, w: frame.w, h: frame.h });
    } else send({ type: "scroll", dy: Math.round(-dy * scale) });
    start = null;
  });

  const typeForm = el(
    "form",
    {
      style: "display:flex;gap:8px;margin-top:12px",
      onsubmit: (e) => {
        e.preventDefault();
        if (!text.value) return;
        send({ type: "text", text: text.value });
        text.value = "";
      },
    },
    text,
    el("button", { type: "submit", class: "btn" }, "Send"),
  );
  const keys = el(
    "div",
    { style: "display:flex;gap:8px;flex-wrap:wrap;margin-top:8px" },
    el("button", { type: "button", class: "btn", onclick: () => send({ type: "key", key: "Enter" }) }, "Next (Enter)"),
    el("button", { type: "button", class: "btn", onclick: () => send({ type: "key", key: "Backspace" }) }, "Delete"),
    el("button", { type: "button", class: "btn", onclick: () => send({ type: "back" }) }, "Back"),
  );
  const doneBtn = el(
    "button",
    {
      type: "button",
      class: "btn primary big",
      style: "width:100%;margin-top:16px",
      onclick: async () => {
        doneBtn.disabled = true;
        status.textContent = "Checking your account…";
        try {
          stop();
          const { account } = await api(`${base}/done`, {});
          status.textContent = account && account.signedIn ? "Signed in ✓" : "We could not see a sign-in yet. Tap Sign in to try again.";
          onDone && onDone(account);
        } catch (e) {
          err.textContent = e.message;
          doneBtn.disabled = false;
        }
      },
    },
    "I'm signed in",
  );

  container.replaceChildren(
    el("p", { class: "lede" }, "This is a Chrome window on our server. Tap it to click, and use the box below to type. Sign in to the Google account you use for Flow."),
    status,
    img,
    typeForm,
    keys,
    doneBtn,
    err,
  );

  function stop() {
    closed = true;
    if (es) es.close();
    es = null;
  }

  api(`${base}/start`, {}).then(
    () => {
      if (closed) return;
      es = new EventSource(`${base}/frames`);
      es.addEventListener("frame", (e) => {
        const d = JSON.parse(e.data);
        frame = { w: d.w, h: d.h };
        img.src = `data:image/jpeg;base64,${d.jpeg}`;
      });
      es.addEventListener("state", (e) => {
        const d = JSON.parse(e.data);
        status.textContent = d.signedIn
          ? "It looks like you're signed in. Tap “I'm signed in” below."
          : /\/about/.test(d.url)
            ? "Tap “Create with Google Flow” on the screen below to start."
            : "Sign in on the screen below. Type your email and password with the box under it.";
      });
      es.addEventListener("closed", () => {
        stop();
        status.textContent = "The sign-in screen closed. Tap Sign in to open it again.";
      });
      es.onerror = () => {
        if (closed) return;
        if (es.readyState === EventSource.CLOSED) {
          stop();
          status.textContent = "The sign-in screen closed. Tap Sign in to open it again.";
        } else status.textContent = "Reconnecting…";
      };
    },
    (e) => {
      status.textContent = "";
      err.textContent = e.message;
    },
  );

  return { close: stop };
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
