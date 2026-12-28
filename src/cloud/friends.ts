// The owner's page, "one container per friend": makes, turns off and deletes a friend's own Azure Container Apps sandbox.
// Only the owner's server has UGC_CLOUD_FRIENDS (the friends' sandbox group) and UGC_CLOUD_FRIENDS_IMAGE (a disk image with
// the app and nobody's data). Azure gives this server a short-lived pass (managed identity) that opens that group only; no
// Azure key is stored anywhere. Inside a friend's sandbox deploy/cloud/friend.sh does the work.
import { geminiKey } from "../gemini.js";
import { all, one, run, type Db, type Row } from "./db.js";
import { HttpError } from "./types.js";

// The wake-on-visit setting of a port exists only in the newer version, creating a sandbox only in the older one.
const api = (path: string) => (path.includes("/ports") ? "2026-09-01-preview" : "2026-02-01-preview");
const APP = "/data/ugc-cloud-app/deploy/cloud/friend.sh";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FriendsConfig {
  group: string; // https://management.<region>.azuredevcompute.io/subscriptions/.../sandboxGroups/<name>
  image: string; // disk image id
}
export interface Friend {
  id: number;
  name: string;
  login: string;
  sandbox: string;
  url: string;
  off: boolean;
}
export type Usage = { made: number; today: { used: number; limit: number | null } };

const view = (r: Row): Friend => ({ id: Number(r.id), name: String(r.name), login: String(r.login), sandbox: String(r.sandbox), url: String(r.url), off: Boolean(r.off) });

export class Friends {
  private pass: { token: string; until: number } | null = null;

  constructor(
    private db: Db,
    private cfg: FriendsConfig,
    private log: (m: string) => void,
    private http: typeof fetch = fetch,
    private env: NodeJS.ProcessEnv = process.env,
    private pause = sleep,
    private appUrl: string | null = null, // the shared app page: friends are sent there, not to their container's own address
  ) {}

  private async token(): Promise<string> {
    if (this.pass && this.pass.until > Date.now() + 120_000) return this.pass.token;
    const r = await this.http(`${this.env.IDENTITY_ENDPOINT}?api-version=2019-08-01&resource=${encodeURIComponent("https://management.azuredevcompute.io")}`, {
      headers: { "X-IDENTITY-HEADER": this.env.IDENTITY_HEADER ?? "" },
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_on?: string | number };
    if (!j.access_token) throw new Error(`no Azure pass (${r.status})`);
    const until = Number(j.expires_on) * 1000;
    this.pass = { token: j.access_token, until: Number.isFinite(until) ? until : Date.now() + 300_000 };
    return j.access_token;
  }

  private async call(method: string, path: string, body?: unknown, query = ""): Promise<Row> {
    const raw = typeof body === "string";
    const r = await this.http(`${this.cfg.group}/sandboxes${path}?api-version=${api(path)}${query}`, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, "content-type": raw ? "application/octet-stream" : "application/json" },
      ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await r.text();
    if (!r.ok) throw Object.assign(new Error(`Azure ${method} ${path.replace(/[0-9a-f-]{36}/, "<id>") || "/"}: ${r.status} ${text.slice(0, 300)}`), { status: r.status });
    return text ? (JSON.parse(text) as Row) : {};
  }

  // Runs friend.sh inside the sandbox, waking it first. The answer is its last line, as JSON.
  private async inside(sandbox: string, ...args: string[]): Promise<Row> {
    if ((await this.call("GET", `/${sandbox}`)).state !== "Running") await this.call("POST", `/${sandbox}/resume`);
    // Every argument is base64, so a name can never be read as a command.
    const command = [APP, ...args.map((a) => Buffer.from(a).toString("base64"))].join(" ");
    for (let i = 0; ; i++) {
      try {
        const r = await this.call("POST", `/${sandbox}/executeShellCommand`, { command });
        if (r.exitCode !== 0) throw new Error(`friend.sh ${args[0]}: exit ${r.exitCode} ${String(r.stderr).slice(-300)}`);
        return JSON.parse(String(r.stdout).trim().split("\n").at(-1)!) as Row;
      } catch (e) {
        if ((e as { status?: number }).status !== 409 || i >= 10) throw e; // 409: still waking up
        await this.pause(1000);
      }
    }
  }

  // What went wrong goes to the log; the owner gets one plain sentence.
  private async plainly<T>(what: string, sentence: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      this.log(`friends: ${what}: ${e instanceof Error ? e.message : String(e)}`);
      throw new HttpError(502, sentence);
    }
  }

  get(id: number): Friend {
    const r = one(this.db, "SELECT * FROM friends WHERE id = ?", id);
    if (!r) throw new HttpError(404, "That person was not found.");
    return view(r);
  }

  // Asking Azure for the list wakes nobody.
  async list(): Promise<(Friend & { awake: boolean | null })[]> {
    const mine = all(this.db, "SELECT * FROM friends ORDER BY id").map(view);
    if (!mine.length) return [];
    const states = await this.call("GET", "").then(
      (l) => new Map((l as unknown as Row[]).map((s) => [String(s.id), s.state === "Running"])),
      (e) => (this.log(`friends: list: ${e instanceof Error ? e.message : String(e)}`), null),
    );
    return mine.map((f) => ({ ...f, awake: states ? (states.get(f.sandbox) ?? false) : null }));
  }

  add(name: string): Promise<{ id: number; login: string; password: string; url: string }> {
    return this.plainly("add", "Their container could not be made. Nothing was left behind. Please try again in a minute.", async () => {
      let sandbox = "";
      try {
        const key = geminiKey();
        if (!key) throw new Error("no Gemini key on this server");
        sandbox = String(
          (
            await this.call("PUT", "", {
              // None: Azure must never open the friend's encrypted traffic (their Google password goes through it).
              egressPolicy: { defaultAction: "Allow", trafficInspection: "None" },
              entrypoint: [APP, "boot"],
              // name=vivek: reachable by `aca sandbox exec --group ugc-friends -l name=vivek`, like the owner's name=prateek.
              labels: { app: "ugc-friend", name: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "friend" },
              lifecycle: { autoSuspendPolicy: { enabled: true, interval: 180, mode: "Memory" }, autoDeletePolicy: { enabled: false } },
              resources: { cpu: "1000m", memory: "2048Mi", disk: "20480Mi" },
              sourcesRef: { diskImage: { id: this.cfg.image, isPublic: false } },
            })
          ).id,
        );
        const now = await this.call("GET", `/${sandbox}`);
        if (now.egressPolicy?.trafficInspection !== "None") throw new Error("the new sandbox inspects traffic");
        // OnDemand: opening the link wakes it.
        const url = String((await this.call("POST", `/${sandbox}/ports/add`, { port: 8900, auth: { anonymous: true }, activationMode: "OnDemand" })).ports[0].url);
        await this.call("PUT", `/${sandbox}/files`, key, `&path=${encodeURIComponent("/root/gemini-key")}&createDirs=true`);
        const c = await this.inside(sandbox, "setup", url, name, this.appUrl ?? "");
        const ok = await this.http(`${url}/api/health`, { signal: AbortSignal.timeout(20_000) });
        if (!ok.ok) throw new Error(`the new link answers ${ok.status}`);
        const id = Number(run(this.db, "INSERT INTO friends(name, login, sandbox, url, created) VALUES (?, ?, ?, ?, ?)", name, String(c.login), sandbox, url, Date.now()).lastInsertRowid);
        this.log(`friends: ${id} has their own container`);
        return { id, login: String(c.login), password: String(c.password), url: this.appUrl ?? url };
      } catch (e) {
        if (sandbox) await this.call("DELETE", `/${sandbox}`).catch((x) => this.log(`friends: LEFT BEHIND, delete it by hand: ${sandbox}: ${String(x)}`));
        throw e;
      }
    });
  }

  usage(id: number): Promise<Usage> {
    const f = this.get(id);
    return this.plainly("usage", "Their container did not answer. Please try again.", async () => (await this.inside(f.sandbox, "show")) as Usage);
  }

  password(id: number): Promise<{ login: string; password: string; url: string }> {
    const f = this.get(id);
    return this.plainly("password", "Their container did not answer. Please try again.", async () => {
      const c = await this.inside(f.sandbox, "password");
      return { login: String(c.login), password: String(c.password), url: this.appUrl ?? f.url };
    });
  }

  // Off: they are signed out and their ID stops working; then a visit no longer wakes the container, so it costs nothing.
  turn(id: number, on: boolean): Promise<void> {
    const f = this.get(id);
    return this.plainly(on ? "on" : "off", "That did not work. Please try again.", async () => {
      await this.inside(f.sandbox, on ? "on" : "off");
      await this.call("PATCH", `/${f.sandbox}/ports`, { port: 8900, activationMode: on ? "OnDemand" : "Manual" });
      run(this.db, "UPDATE friends SET off = ? WHERE id = ?", on ? 0 : 1, id);
    });
  }

  // For good: their ads and their Google sign-in go with the container.
  remove(id: number): Promise<void> {
    const f = this.get(id);
    if (!f.off) throw new HttpError(409, "Turn them off first.");
    return this.plainly("delete", "Their container could not be deleted. Please try again.", async () => {
      await this.call("DELETE", `/${f.sandbox}`).catch((e) => {
        if (e.status !== 404) throw e;
      });
      run(this.db, "DELETE FROM friends WHERE id = ?", id);
      this.log(`friends: ${id} deleted`);
    });
  }
}
