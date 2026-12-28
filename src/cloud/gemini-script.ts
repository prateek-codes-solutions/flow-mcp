// Scripts written through the Gemini API instead of the Antigravity CLI (UGC_CLOUD_SCRIPTS=gemini): no program to
// install or sign in to on the server. Takes the same arguments as agy and answers in the same form, so the prompt, the
// schema and every check stay the ones in ugc-plan.ts.
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { geminiKey, saveGeminiKey } from "../gemini.js";
import { Stop, errText, type AgyResult, type Log } from "../ugc-pipeline.js";

const URL_ = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
// Google takes 20 MB a request, and base64 adds a third.
const MAX_PHOTOS = 14 * 1024 * 1024;

// Quickest first (the owner's choice), the bigger ones as backup. A busy model (503, common on the free tier), one whose free limit is used up (limits are per model) and one
// Google has retired all mean: ask the next. The same model can answer in 5 seconds or in 50, so one that is silent for
// WAIT_MS gets company: the next is asked as well and the first answer wins.
const WAIT_MS = Number(process.env.UGC_CLOUD_GEMINI_WAIT_MS ?? 8000);
// When a model last failed or was too slow. For the next 10 minutes it is asked last.
export const slow = new Map<string, number>();
const isSlow = (m: string) => Date.now() - (slow.get(m) ?? 0) < 10 * 60_000;
const models = () => (process.env.UGC_CLOUD_GEMINI_MODELS ?? "gemini-3.5-flash-lite,gemini-3.6-flash,gemini-3.8-flash").split(",").map((m) => m.trim());

export const geminiScripts = () => process.env.UGC_CLOUD_SCRIPTS === "gemini";

// The shared script code names Antigravity in its messages; here nobody has heard of it.
export const plainWriter = (s: string) =>
  geminiScripts() ? s.replace(/(^|[.!?;] )Antigravity/g, "$1The script writer").replace(/Antigravity/g, "the script writer") : s;

const photo = (dir: string, name: string) => {
  const file = readdirSync(dir).find((f) => f.startsWith(`${name}.`) && MIME[extname(f).toLowerCase()]);
  if (!file) throw new Error(`no ${name} photo in the ad's folder`);
  return { type: "image", data: readFileSync(join(dir, file)), mime_type: MIME[extname(file).toLowerCase()] };
};

type Answer = {
  status?: string;
  steps?: { type?: string; content?: { type?: string; text?: string }[] }[];
  usage?: Record<string, unknown>;
  error?: { message?: string; details?: unknown[] };
};

export async function geminiWrite(args: string[], cwd: string, log: Log): Promise<AgyResult> {
  const key = geminiKey();
  if (!key) throw new Stop("The script writer isn't set up yet. Ask the person who sent you this app to check it. Nothing was spent.");
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  // agy is told to open the two photos from disk; here they travel with the request, and no path of this machine does.
  const prompt = after("-p").replace(/^Do not run any shell commands[^\n]*\nOpen these two images[^\n]*\n/, "Two images are attached.\n");
  const photos = [photo(cwd, "product"), photo(cwd, "model")];
  if (photos.reduce((n, p) => n + p.data.length, 0) > MAX_PHOTOS) throw new Stop("The two photos are too big together. Use smaller ones (under 7 MB each). Nothing was spent.");
  const ask = {
    store: false,
    input: [{ type: "text", text: prompt }, ...photos.map((p) => ({ ...p, data: p.data.toString("base64") }))],
    response_format: { type: "text", mime_type: "application/json", schema: JSON.parse(readFileSync(after("--json-schema"), "utf8")) },
  };
  const won = new AbortController();
  const askOne = async (model: string): Promise<{ status: number; text: string }> => {
    const t = Date.now();
    let status = 0;
    let a: Answer = {};
    try {
      const res = await fetch(URL_, {
        method: "POST",
        headers: { "x-goog-api-key": key, "content-type": "application/json", "api-revision": "2026-05-20" },
        body: JSON.stringify({ model, ...ask }),
        signal: AbortSignal.any([won.signal, AbortSignal.timeout(60_000)]),
      });
      status = res.status;
      a = (await res.json()) as Answer;
    } catch (e) {
      if (!won.signal.aborted) log(`gemini: ${errText(e)}`);
    }
    const ms = Date.now() - t;
    log(`gemini ${model}: ${won.signal.aborted ? "not needed any more" : `${status} ${a.status ?? ""}`} in ${ms} ms ${JSON.stringify(a.usage ?? a.error?.message ?? "").slice(0, 400)}`);
    const said = (a.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).map((c) => c.text ?? "").join("");
    const text = status === 200 && a.status === "completed" ? said : "";
    if (text) slow.delete(model);
    else if (!won.signal.aborted || ms >= WAIT_MS) slow.set(model, Date.now());
    return { status, text };
  };
  const all = models();
  const once = [...all.filter((m) => !isSlow(m)), ...all.filter(isSlow)];
  const order = [...once, ...once]; // "busy" often lasts seconds: everyone gets a second chance
  return new Promise<AgyResult>((resolve_, reject) => {
    let next = 0;
    let waiting = 0;
    let limited = 0;
    let timer: NodeJS.Timeout | undefined;
    const end = (finish: () => void) => {
      clearTimeout(timer);
      won.abort();
      finish();
    };
    const start = () => {
      clearTimeout(timer);
      if (next === order.length) {
        if (waiting) return;
        return end(() =>
          reject(
            new Stop(
              limited === order.length
                ? "The free scripts are used up for now. Try again in a minute; if it still says this, try tomorrow. Nothing was spent."
                : "The script writer is busy right now. Try again in a few minutes. Nothing was spent.",
            ),
          ),
        );
      }
      const model = order[next++];
      waiting++;
      if (next < order.length) timer = setTimeout(start, WAIT_MS);
      void askOne(model).then(({ status, text }) => {
        waiting--;
        if (won.signal.aborted) return;
        if (text) return end(() => resolve_({ code: 0, stdout: JSON.stringify({ status: "SUCCESS", response: text }), stderr: "" }));
        if (status === 400 || status === 401 || status === 403) {
          return end(() => reject(new Stop("The script writer didn't accept the request. Ask the person who sent you this app to check it. Nothing was spent.")));
        }
        if (status === 429) limited++;
        if (next < all.length || next === order.length) return start();
        clearTimeout(timer);
        timer = setTimeout(start, WAIT_MS);
      });
    };
    start();
  });
}

// "Save Gemini Key.cmd": asks for the key here, checks it with Google and keeps it in a file only this user can read.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const key = await rl.question("Paste your Gemini key here and press Enter: ");
  rl.close();
  await saveGeminiKey(key).then(
    (r) => console.log(`\nSaved. The key ending in ${r.ending} works.`),
    (e) => ((process.exitCode = 1), console.log(`\nNot saved. ${errText(e)}`)),
  );
}
