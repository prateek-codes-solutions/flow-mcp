// TEST ONLY: opens chrome://sandbox in the Chrome on CDP port 9400 and prints what it says about the sandbox.
const cdp = "http://127.0.0.1:9400";
const target = await (await fetch(`${cdp}/json/new?chrome://sandbox`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
await new Promise((r) => setTimeout(r, 2000));
const reply = new Promise((ok) => { ws.onmessage = (e) => ok(JSON.parse(e.data)); });
ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "document.body.innerText" } }));
const text = (await reply).result?.result?.value ?? "";
console.log(text);
ws.close();
await fetch(`${cdp}/json/close/${target.id}`);
process.exit(/adequately sandboxed/i.test(text) ? 0 : 1);
