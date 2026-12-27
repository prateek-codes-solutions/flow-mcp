// STUB owned by workstream B (Chrome, remote sign-in, agy). B replaces this body; A only relies on the CloudExt shape.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { config } from "./config.js";
import type { CloudExt } from "./types.js";

const agyEnv = (userId: number): Record<string, string> => {
  const home = join(config.home, "agy", String(userId));
  return { HOME: home, USERPROFILE: home };
};

export const ext: CloudExt = {
  registerRoutes() {},
  agyEnv,
  agyStatus(userId) {
    return new Promise((ok) => {
      let out = "";
      const child = spawn("agy", ["login", "--status"], { env: { ...process.env, ...agyEnv(userId) }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill(), 15_000);
      child.stdout.on("data", (b: Buffer) => (out += b.toString()));
      child.stderr.on("data", (b: Buffer) => (out += b.toString()));
      child.on("error", () => {
        clearTimeout(timer);
        ok({ signedIn: false, email: null });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const signedIn = code === 0 && !/not (signed|logged) in|signed out|logged out/i.test(out);
        ok({ signedIn, email: signedIn ? (out.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0] ?? null) : null });
      });
    });
  },
  async ensureChrome() {
    throw new Error("Chrome start not implemented yet");
  },
};
