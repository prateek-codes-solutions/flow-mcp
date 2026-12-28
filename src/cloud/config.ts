// UGC Ad Maker Cloud: settings from the environment (docs/cloud-plan.md, "Env").
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  home: string;
  port: number;
  // UGC_CLOUD_HOST: 127.0.0.1 behind Caddy or ngrok on the same machine; 0.0.0.0 where the proxy is outside the machine.
  host: string;
  publicUrl: string;
  // UGC_CLOUD_APP_URL: the one shared app page (deploy/cloud/app-page.mjs). Only that site may call this server from a browser.
  appUrl: string | null;
  maxJobs: number;
  // UGC_CLOUD_ADS_PER_DAY: ads one person can make in a calendar day (the server's clock). 0 = no limit.
  adsPerDay: number;
  cdpBase: number;
  httpBase: number;
  display: string;
  // UGC_CLOUD_KEEPALIVE_CMD: a program and its arguments (split on spaces, no shell), run every 60 s while a job works.
  keepalive: string[] | null;
  // UGC_CLOUD_ONE_CHROME=1 (small machines): opening one Google account's Chrome closes the others that are not in use.
  oneChrome: boolean;
  // UGC_CLOUD_FRIENDS, UGC_CLOUD_FRIENDS_IMAGE: only on the owner's server (see friends.ts). null: friends share this server.
  friends: { group: string; image: string } | null;
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const port = num(env.UGC_CLOUD_PORT, 8900);
  return {
    home: env.UGC_CLOUD_HOME ?? (root ? "/var/lib/ugc-cloud" : join(homedir(), ".ugc-cloud")),
    port,
    host: env.UGC_CLOUD_HOST?.trim() || "127.0.0.1",
    publicUrl: (env.UGC_CLOUD_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    appUrl: env.UGC_CLOUD_APP_URL?.trim().replace(/\/+$/, "") || null,
    maxJobs: Math.max(1, num(env.UGC_CLOUD_MAX_JOBS, 2)),
    adsPerDay: Math.max(0, Math.floor(num(env.UGC_CLOUD_ADS_PER_DAY, 2))),
    cdpBase: num(env.UGC_CLOUD_CDP_BASE, 9400),
    httpBase: num(env.UGC_CLOUD_HTTP_BASE, 9600),
    display: env.DISPLAY ?? ":99",
    keepalive: env.UGC_CLOUD_KEEPALIVE_CMD?.trim() ? env.UGC_CLOUD_KEEPALIVE_CMD.trim().split(/\s+/) : null,
    oneChrome: env.UGC_CLOUD_ONE_CHROME === "1",
    friends: env.UGC_CLOUD_FRIENDS && env.UGC_CLOUD_FRIENDS_IMAGE ? { group: env.UGC_CLOUD_FRIENDS.replace(/\/+$/, ""), image: env.UGC_CLOUD_FRIENDS_IMAGE } : null,
  };
}

export const config = loadConfig();
