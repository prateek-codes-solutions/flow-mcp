// FAKE stand-in for B's studio/cloud/signin.js, served by the mock only. Same two exports, placeholder UI.
const post = (path, body) => fetch(path, { method: "POST", credentials: "same-origin", headers: { "x-ugc": "1", "content-type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json());

export function openSignin(container, accountId, { onDone } = {}) {
  container.innerHTML = `<div style="aspect-ratio:9/16;max-height:60vh;margin:0 auto;border-radius:14px;background:#fff;border:2px solid #e4d8c6;display:grid;place-items:center;text-align:center;padding:20px;color:#6a5d4f">
      <div><b style="color:#211b15;font-size:20px">Google sign-in</b><p>(the live Chrome screen appears here)</p></div></div>
    <button type="button" class="btn primary big" style="margin-top:16px">I've signed in</button>`;
  container.querySelector("button").onclick = async () => onDone && onDone(await post(`/api/signin/${accountId}/done`));
  return () => { container.innerHTML = ""; };
}

export function openAgySignin(container, { onDone } = {}) {
  container.innerHTML = `<ol style="padding-left:22px;display:grid;gap:14px">
      <li><b>Open the sign-in page</b><br><a class="btn" href="#" target="_blank" rel="noopener" style="margin-top:8px">Open sign-in page</a></li>
      <li><label for="agyCode"><b>Paste the code it shows you</b></label><input type="text" id="agyCode" style="margin-top:8px" autocomplete="off"></li>
    </ol><button type="button" class="btn primary big" style="margin-top:16px">Finish signing in</button>`;
  container.querySelector("button").onclick = async () => onDone && onDone(await post("/api/agy/code", { code: container.querySelector("input").value }));
}
