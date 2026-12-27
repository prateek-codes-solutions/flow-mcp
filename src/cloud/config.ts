// UGC Ad Maker Cloud: settings from the environment (docs/cloud-plan.md, "Env").
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  home: string;
  port: number;
  publicUrl: string;
  maxJobs: number;
  cdpBase: number;
  httpBase: number;
  display: string;
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const port = num(env.UGC_CLOUD_PORT, 8900);
  return {
    home: env.UGC_CLOUD_HOME ?? (root ? "/var/lib/ugc-cloud" : join(homedir(), ".ugc-cloud")),
    port,
    publicUrl: (env.UGC_CLOUD_PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, ""),
    maxJobs: Math.max(1, num(env.UGC_CLOUD_MAX_JOBS, 2)),
    cdpBase: num(env.UGC_CLOUD_CDP_BASE, 9400),
    httpBase: num(env.UGC_CLOUD_HTTP_BASE, 9600),
    display: env.DISPLAY ?? ":99",
  };
}

export const config = loadConfig();
