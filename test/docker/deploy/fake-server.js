// TEST ONLY, temporary: stands in for dist/cloud/server.js until workstream A's server lands. The Docker test copies it
// to dist/cloud/server.js. It answers /api/health and starts one headful Chrome on $DISPLAY with CDP on 9400, to prove
// that Chrome runs as user ugc, under the service's hardening, with its sandbox on.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";

const home = process.env.UGC_CLOUD_HOME ?? "/var/lib/ugc-cloud";
const log = (m) => appendFileSync(`${home}/server.log`, `${new Date().toISOString()} ${m}\n`);
const profile = `${home}/accounts/fake-test`;
mkdirSync(profile, { recursive: true });

const chrome = spawn(
  "/usr/bin/google-chrome",
  [`--user-data-dir=${profile}`, "--remote-debugging-port=9400", "--no-first-run", "--no-default-browser-check", "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] },
);
chrome.stderr.on("data", (d) => log(`chrome: ${String(d).trim()}`));
chrome.on("exit", (code, signal) => log(`chrome exited: ${code ?? signal}`));

const port = Number(process.env.UGC_CLOUD_PORT ?? 8900);
const host = process.env.UGC_CLOUD_HOST ?? "127.0.0.1";
createServer((req, res) => {
  if (req.url === "/api/health") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name: "ugc-cloud", ok: true }));
  } else {
    res.statusCode = 404;
    res.end();
  }
}).listen(port, host, () => log(`fake server on ${host}:${port}, DISPLAY=${process.env.DISPLAY} keepalive=${process.env.UGC_CLOUD_KEEPALIVE_CMD ?? "-"}`));
