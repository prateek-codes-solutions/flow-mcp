#!/usr/bin/env node
// UGC Ad Maker Cloud: the owner's admin CLI, run over SSH on the server. Plain text output.
//   node dist/cloud/admin.js <command>     (see usage below)
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addPerson, createInvite, createUser, disableUser, newPassword } from "./auth.js";
import { createCodes, today } from "./codes.js";
import { config } from "./config.js";
import { all, one, openDb, run, type Db, type Row } from "./db.js";

const USAGE = `Usage: node dist/cloud/admin.js <command>
  user add <name>              create a user and print a one-time invite link (valid 7 days)
  user list
  user new <name>              create someone with an ID, a password and their own brand
  user password <id>           a new password for them (signs them out)
  user admin <id>              let them use the owner's page; prints a new password
  user disable <id>
  user invite <id>             print a new invite link for an existing user
  brand add <name>
  brand assign <brand> <userId>   brand by id or name
  brand list
  code create --ads N|--days N [--count K] [--expires 30d] [--note text]
  code list
  jobs [--active]`;

class Usage extends Error {}

const date = (ms: number | null) => (ms ? new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ") : "-");
const table = (rows: Row[], cols: string[]) => {
  if (!rows.length) return "(none)";
  const cells = [cols, ...rows.map((r) => cols.map((c) => String(r[c] ?? "-")))];
  const w = cols.map((_, i) => Math.max(...cells.map((r) => r[i].length)));
  return cells.map((r) => r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd()).join("\n");
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Usage(`${name} needs a value.`);
  return v;
}

const positive = (v: string | undefined, what: string) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Usage(`${what} must be a whole number of at least 1.`);
  return n;
};

const userId = (db: Db, v: string | undefined) => {
  const id = Number(v);
  if (!Number.isInteger(id) || !one(db, "SELECT 1 FROM users WHERE id = ?", id)) throw new Usage(`No user with id ${v}.`);
  return id;
};

const invite = (db: Db, id: number) => `${config.publicUrl}/#invite=${createInvite(db, id)}`;

export function admin(db: Db, argv: string[]): string {
  const [what, cmd, ...rest] = argv;
  const key = `${what ?? ""} ${what === "jobs" ? "" : (cmd ?? "")}`.trim();
  switch (key) {
    case "user add": {
      const name = rest.join(" ").trim();
      if (!name) throw new Usage("Give the user a name.");
      const id = createUser(db, name);
      return `User ${id} (${name}) created. Send them this link (valid 7 days, works once):\n${invite(db, id)}`;
    }
    case "user new": {
      const name = rest.join(" ").trim();
      if (!name) throw new Usage("Give the user a name.");
      const p = addPerson(db, name);
      return `User ${p.id} (${name}) created.\nID: ${p.login}\nPassword: ${p.password}`;
    }
    // For friend.sh: the one person of a friend's own container. JSON.
    case "person new": {
      if (one(db, "SELECT 1 FROM users")) throw new Usage("This container already has its person.");
      return JSON.stringify(addPerson(db, rest.join(" ")));
    }
    case "person password":
      return JSON.stringify(newPassword(db, 1));
    case "person off":
      return JSON.stringify({ off: disableUser(db, 1) });
    case "person on":
      return JSON.stringify({ on: Number(run(db, "UPDATE users SET disabled = 0 WHERE id = 1").changes) === 1 });
    case "person show":
      return JSON.stringify({ made: Number(one(db, "SELECT COUNT(*) AS n FROM jobs WHERE status = 'done'")!.n), today: today(db, 1, config.adsPerDay) });
    case "user password":
    case "user admin": {
      const id = userId(db, rest[0]);
      if (cmd === "admin") run(db, "UPDATE users SET admin = 1 WHERE id = ?", id);
      const p = newPassword(db, id);
      return `ID: ${p.login}\nPassword: ${p.password}`;
    }
    case "user list":
      return table(
        all(db, "SELECT u.*, COALESCE(e.ads_left, 0) AS ads, e.until FROM users u LEFT JOIN entitlements e ON e.user_id = u.id ORDER BY u.id").map((u) => ({
          ...u,
          created: date(u.created),
          until: u.until && u.until > Date.now() ? date(u.until) : "-",
          disabled: u.disabled ? "yes" : "",
          brands: all(db, "SELECT b.name FROM brands b JOIN user_brands ub ON ub.brand_id = b.id WHERE ub.user_id = ?", u.id).map((b) => b.name).join(", "),
        })),
        ["id", "name", "created", "disabled", "ads", "until", "brands"],
      );
    case "user disable": {
      const id = userId(db, rest[0]);
      disableUser(db, id);
      return `User ${id} disabled and signed out.`;
    }
    case "user invite":
      return invite(db, userId(db, rest[0]));
    case "brand add": {
      const name = rest.join(" ").trim();
      if (!name) throw new Usage("Give the brand a name.");
      if (one(db, "SELECT 1 FROM brands WHERE name = ?", name)) throw new Usage(`Brand "${name}" already exists.`);
      const id = Number(run(db, "INSERT INTO brands(name, created) VALUES (?, ?)", name, Date.now()).lastInsertRowid);
      return `Brand ${id} (${name}) created.`;
    }
    case "brand assign": {
      const [b, u] = rest;
      const brand = one(db, "SELECT id, name FROM brands WHERE id = ? OR name = ?", Number.isInteger(Number(b)) ? Number(b) : -1, b ?? "");
      if (!brand) throw new Usage(`No brand "${b}".`);
      const id = userId(db, u);
      run(db, "INSERT OR IGNORE INTO user_brands(user_id, brand_id) VALUES (?, ?)", id, brand.id);
      return `Brand ${brand.id} (${brand.name}) assigned to user ${id}.`;
    }
    case "brand list":
      return table(
        all(db, "SELECT b.id, b.name, b.created, (SELECT COUNT(*) FROM accounts a WHERE a.brand_id = b.id) AS accounts FROM brands b ORDER BY b.id").map((b) => ({
          ...b,
          created: date(b.created),
          users: all(db, "SELECT user_id FROM user_brands WHERE brand_id = ?", b.id).map((x) => x.user_id).join(", "),
        })),
        ["id", "name", "created", "accounts", "users"],
      );
    case "code create": {
      const ads = flag(rest, "--ads");
      const days = flag(rest, "--days");
      if ((ads === undefined) === (days === undefined)) throw new Usage("Give exactly one of --ads N or --days N.");
      const count = rest.includes("--count") ? positive(flag(rest, "--count"), "--count") : 1;
      if (count > 500) throw new Usage("--count is at most 500.");
      const exp = flag(rest, "--expires");
      let expires: number | null = null;
      if (exp !== undefined) {
        const m = exp.match(/^(\d+)([dh])$/);
        if (!m || Number(m[1]) < 1) throw new Usage("--expires looks like 30d (days) or 12h (hours).");
        expires = Date.now() + Number(m[1]) * (m[2] === "d" ? 86_400_000 : 3_600_000);
      }
      const kind = ads !== undefined ? "ads" : "days";
      const amount = positive(ads ?? days, kind === "ads" ? "--ads" : "--days");
      const codes = createCodes(db, { kind, amount, count, expires, note: flag(rest, "--note") ?? null });
      return `${count} code${count > 1 ? "s" : ""}, each for ${amount} ${kind === "ads" ? (amount > 1 ? "ads" : "ad") : amount > 1 ? "days" : "day"}${expires ? `, expiring ${date(expires)}` : ""}:\n${codes.join("\n")}`;
    }
    case "code list":
      return table(
        all(db, "SELECT * FROM codes ORDER BY created DESC").map((c) => ({
          ...c,
          id: String(c.code_hash).slice(0, 8),
          created: date(c.created),
          expires: date(c.expires),
          redeemed: c.redeemed_by ? `user ${c.redeemed_by} ${date(c.redeemed_at)}` : "",
        })),
        ["id", "kind", "amount", "created", "expires", "redeemed", "note"],
      );
    case "jobs":
      return table(
        all(db, `SELECT j.*, u.name AS user, b.name AS brand FROM jobs j JOIN users u ON u.id = j.user_id JOIN brands b ON b.id = j.brand_id ${argv.includes("--active") ? "WHERE j.status = 'active'" : ""} ORDER BY j.created DESC LIMIT 100`).map((j) => ({
          ...j,
          created: date(j.created),
          length: `${JSON.parse(j.input).length}s`,
          error: j.error ? String(j.error).slice(0, 80) : "",
        })),
        ["id", "created", "user", "brand", "length", "status", "phase", "credits_used", "charged", "error"],
      );
    default:
      throw new Usage(USAGE);
  }
}

function main() {
  const db = openDb(join(config.home, "db.sqlite"));
  try {
    console.log(admin(db, process.argv.slice(2)));
  } catch (e) {
    console.error(e instanceof Usage ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
