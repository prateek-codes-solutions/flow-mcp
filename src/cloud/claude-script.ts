// The backup script writer: when Gemini fails, the owner's own Claude (claude -p) writes the script. It is switched on by
// ONE file, ~/.flow-mcp/claude-token (from `claude setup-token`). Only the owner's container has that file, so this is the
// owner's Claude plan writing the owner's scripts. A friend's container never gets the file (see friends.ts and the test),
// because one Claude plan must not serve other people's requests.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOME_DIR } from "../chrome.js";
import { Stop, errText, type Agy, type AgyResult, type Log } from "../ugc-pipeline.js";

const TOKEN_FILE = join(HOME_DIR, "claude-token");
const TIMEOUT_MS = 120_000;

export const claudeToken = (): string | undefined => {
  const t = existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, "utf8").trim() : "";
  return /^sk-ant-\S{20,}$/.test(t) ? t : undefined;
};

export function claudeWrite(args: string[], cwd: string, log: Log): Promise<AgyResult> {
  const token = claudeToken();
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  if (!token) return Promise.resolve({ code: 1, stdout: "", stderr: "no Claude token" });
  // The token goes to the child's environment only. Never an API key, never the command line, never the log.
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG", "TMPDIR", "SystemRoot"]) if (process.env[k]) env[k] = process.env[k]!;
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  const bin = process.env.UGC_CLOUD_CLAUDE_BIN ?? "claude"; // ponytail: the override is for the test's fake claude
  const claudeArgs = [
    "-p", after("-p"), "--model", "sonnet", "--effort", "low", "--output-format", "json", "--json-schema", readFileSync(after("--json-schema"), "utf8"),
    "--allowedTools", "Read", "--strict-mcp-config", "--setting-sources", "project", "--no-session-persistence", "--disable-slash-commands",
  ];
  return new Promise((done) => {
    const [cmd, argv] = /\.m?js$/.test(bin) ? [process.execPath, [bin, ...claudeArgs]] : [bin, claudeArgs];
    const t = Date.now();
    const p = spawn(cmd, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => ((timedOut = true), p.kill()), TIMEOUT_MS);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => (clearTimeout(timer), done({ code: 1, stdout: "", stderr: errText(e) })));
    p.on("close", (code) => {
      clearTimeout(timer);
      log(`claude: exit ${code} in ${Date.now() - t} ms`);
      let outer: { is_error?: boolean; result?: string; structured_output?: unknown } = {};
      try {
        outer = JSON.parse(out.trim().split(/\r?\n/).pop() ?? "");
      } catch {}
      if (code !== 0 || timedOut || outer.is_error) return done({ code: code ?? 1, stdout: "", stderr: err.slice(-300) || String(outer.result ?? "").slice(0, 300), timedOut });
      done({ code: 0, stdout: JSON.stringify({ status: "SUCCESS", ...(outer.structured_output ? { structured_output: outer.structured_output } : { response: outer.result ?? "" }) }), stderr: "" });
    });
  });
}

// primary first; if it gives up (the script writer is busy, used up, or not accepted), Claude gets one go.
export const withClaudeBackup = (primary: Agy, log: Log): Agy => async (args, cwd, ...rest) => {
  try {
    return await (primary as (...a: unknown[]) => Promise<AgyResult>)(args, cwd, ...rest);
  } catch (e) {
    if (!(e instanceof Stop) || !claudeToken()) throw e;
    log(`script writer gave up (${e.message.slice(0, 70)}); asking Claude`);
    const r = await claudeWrite(args, cwd, log);
    if (r.code !== 0) {
      log(`claude failed: ${r.timedOut ? "timed out" : r.stderr.slice(0, 200)}`);
      throw e;
    }
    return r;
  }
};
