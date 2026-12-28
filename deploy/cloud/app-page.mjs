// The one shared app page (a free static site that is always on, so opening the app wakes no container until someone is signed in).
//   node deploy/cloud/app-page.mjs <new folder> <the owner's server, https://...>
// Then publish that folder (README, "The shared app page").
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [out, home] = process.argv.slice(2);
if (!out || existsSync(out) || !/^https?:\/\/[\w.:-]+$/.test(home ?? "")) throw new Error("Usage: app-page.mjs <folder that does not exist yet> <https://owner's server>");
cpSync(fileURLToPath(new URL("../../studio/cloud/", import.meta.url)), out, { recursive: true });
const change = (f, from, to) => {
  const s = readFileSync(join(out, f), "utf8");
  if (!from.test(s)) throw new Error(`${f}: nothing to change`);
  writeFileSync(join(out, f), s.replace(from, to));
};
// Lets the Android app (deploy/android) open the page without a browser bar.
mkdirSync(join(out, ".well-known"));
cpSync(fileURLToPath(new URL("../android/assetlinks.json", import.meta.url)), join(out, ".well-known/assetlinks.json"));
change("index.html", /<meta charset="utf-8">/, `<meta charset="utf-8">\n<meta name="home" content="${home}">`);
const h = createHash("sha256");
for (const f of readdirSync(out, { recursive: true }).map(String).sort()) if (statSync(join(out, f)).isFile()) h.update(f).update(readFileSync(join(out, f)));
change("sw.js", /const VERSION = "[^"]*"/, `const VERSION = "ugc-shell-${h.digest("hex").slice(0, 12)}"`);
const box = new URL(home).hostname.endsWith(".adcproxy.io") ? "https://*.indonesiacentral.adcproxy.io" : "http://127.0.0.1:*";
writeFileSync(join(out, "staticwebapp.config.json"), JSON.stringify({
  globalHeaders: {
    "content-security-policy": `default-src 'self'; connect-src 'self' ${box}; img-src 'self' blob: data: ${box}; media-src 'self' blob: ${box}; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cache-control": "no-cache",
  },
  mimeTypes: { ".webmanifest": "application/manifest+json", ".woff2": "font/woff2" },
}, null, 2));
console.log(out);
