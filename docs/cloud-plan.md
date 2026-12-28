# UGC Ad Maker Cloud: build plan and contracts

Owner decisions (2026-12-28):
- **Server:** Ubuntu VPS. Access comes later. Until then, test Linux parts in Docker (`ubuntu:24.04`).
- **Phone app:** a PWA. The interface we already built, made mobile-first. Installed via "Add to Home Screen" on Android and iPhone. No React Native, no app store.
- **Script writing:** each friend's OWN Antigravity CLI sign-in, done from the phone with `agy login --no-browser` (open link, paste code). Never one shared account.
- **Paywall:** codes that only the owner can create (admin CLI over SSH). What a code unlocks: N ads (default) or N days.
- **Build:** everything in parallel. No separate go/no-go spike.

The desktop app (`src/ugc.ts`, `studio/ugc.html`, `UGC Ad Maker.cmd`, `scripts/ugc-install.ps1`) must keep working unchanged.

## Architecture

```
Phone (PWA, studio/cloud/) --HTTPS (Caddy)--> node dist/cloud/server.js  (127.0.0.1:8900)
                                              |- SQLite (node:sqlite, built in): users, sessions, brands, accounts, codes, jobs
                                              |- job queue -> pipeline (reuses src/ugc-plan.ts, levels(), flow_assemble)
                                              |- one flow-mcp stdio worker + one headful Chrome per Google account (DISPLAY=:99, Xvfb)
                                              |- remote sign-in: CDP screencast -> SSE frames to phone; taps/text -> CDP Input.*
                                              |- agy per friend: HOME=<home>/agy/<userId>
```

Runtime: Linux, Node 24, Google Chrome stable, ffmpeg/ffprobe, Xvfb on `:99`.

Env:
- `UGC_CLOUD_HOME`: default `/var/lib/ugc-cloud`, or `~/.ugc-cloud` when not root.
- `UGC_CLOUD_PORT`: default 8900, bound to 127.0.0.1.
- `UGC_CLOUD_PUBLIC_URL`: for example `https://ugc.example.com`.
- `UGC_CLOUD_MAX_JOBS`: default 2.
- `UGC_CLOUD_ADS_PER_DAY`: ads one person can start in a calendar day, default 2, 0 = no limit.
- `UGC_CLOUD_CDP_BASE`: default 9400. Each account gets `base + accountId`.
- `UGC_CLOUD_HTTP_BASE`: default 9600. Each account's worker uses `base + accountId`.
- `DISPLAY`: default `:99`.

Layout of `UGC_CLOUD_HOME`:
- `db.sqlite`
- `accounts/<accountId>/`: `FLOW_MCP_HOME` and the Chrome profile
- `agy/<userId>/`: the friend's agy `HOME`
- `uploads/<userId>/`
- `jobs/<jobId>/`: the clips, `final.mp4` and `log.txt`
- `server.log`

## Data model (SQLite, `src/cloud/db.ts`, owned by A)

```
users(id INTEGER PK, name TEXT, created INTEGER, disabled INTEGER DEFAULT 0)
invites(token_hash TEXT PK, user_id, expires INTEGER, used INTEGER DEFAULT 0)      -- one-time sign-up links
sessions(token_hash TEXT PK, user_id, created, expires)                            -- cookie "ugc_s", 180 days
brands(id INTEGER PK, name TEXT UNIQUE, created)
user_brands(user_id, brand_id, PRIMARY KEY(user_id, brand_id))
accounts(id INTEGER PK, brand_id, label TEXT, position INTEGER, signed_in INTEGER DEFAULT 0,
         credits INTEGER NULL, checked INTEGER NULL, last_used INTEGER NULL, message TEXT NULL)
codes(code_hash TEXT PK, kind TEXT CHECK(kind IN ('ads','days')), amount INTEGER, created, expires NULL,
      redeemed_by NULL, redeemed_at NULL, note TEXT NULL)
entitlements(user_id PK, ads_left INTEGER DEFAULT 0, until INTEGER DEFAULT 0)
jobs(id TEXT PK, user_id, brand_id, status TEXT, phase TEXT, input TEXT /*json*/, plan TEXT, script TEXT,
     accounts TEXT, credits_used INTEGER DEFAULT 0, charged INTEGER DEFAULT 0, result TEXT NULL, error TEXT NULL,
     created, updated)
```

- Times are Unix milliseconds.
- Tokens and codes are high-entropy random values (crypto). Only `sha256(hex)` is stored.
- Codes are 16 chars of Crockford base32, shown as `XXXX-XXXX-XXXX-XXXX`. Matching ignores case and dashes.

## HTTP API (owned by A, except the `/api/signin/*` and `/api/agy/*` routes, which belong to B)

Rules for all routes:
- JSON only.
- Session cookie `ugc_s`: HttpOnly, Secure (unless the host is 127.0.0.1), SameSite=Strict, Path=/.
- Every non-GET request must send the header `x-ugc: 1`. This is the CSRF guard: 403 without it.
- Errors are `{error: "<plain English sentence for a non-technical user>"}` with a 4xx/5xx status.
- A user only ever sees their own brands, jobs and files. Anything else is 404.

```
POST /api/invite/accept        {token}            -> sets cookie; {user:{id,name}}        (rate-limited per IP)
POST /api/logout                                  -> clears cookie
GET  /api/me                                      -> {user, brands:[{id,name}], entitlement:{adsLeft, until, today:{used, limit|null, left|null, resetsAt}}, agy:{signedIn, email|null}}
POST /api/codes/redeem         {code}             -> {entitlement}                        (rate-limited: 5/min/user, 20/day/IP)
GET  /api/brands/:id/accounts                     -> {accounts:[{id,label,position,signedIn,credits,checked,message,busy}]}
POST /api/brands/:id/accounts  {label}            -> {account}   (friend adds a Google account slot to their brand)
DELETE /api/accounts/:id                          -> {}          (refuses while a job uses it)
POST /api/accounts/:id/check                      -> {account}   (flow_status -> signed_in, credits)
POST /api/upload?kind=product|model  (raw image body, max 20 MB, JPG/PNG/WEBP sniffed from bytes) -> {path:"<opaque id>", url}
POST /api/jobs  {brandId, length:16|32, resolution:"360p"|"720p", language, productName, productDescription, speech,
                 productPhoto, modelPhoto}        -> {job}   (phase "writing"; needs entitlement + agy signed in + enough signed-in accounts)
POST /api/jobs/:id/confirm                        -> {job, accounts, entitlement}   (charges entitlement, then queues generation; every /api/jobs/:id answer has this shape)
POST /api/jobs/:id/script {lines}                 -> same    (the user's own words, before confirm)
POST /api/jobs/:id/rewrite                        -> same    (a new script, before confirm)
POST /api/accounts/:id/rename {label}             -> {account}
POST /api/jobs/:id/cancel                         -> {job}   (only before generation starts or between clips)
GET  /api/jobs                                    -> {jobs:[...]}   (newest first, last 50)
GET  /api/jobs/:id                                -> {job}   (poll every 3 s while active)
GET  /media/jobs/:id/final.mp4 | /media/uploads/<opaque>   (session-checked; Range support for video)
GET  /api/health                                  -> {name:"ugc-cloud", ok:true}

-- B --
POST /api/signin/:accountId/start  {w,h}          -> {sessionId}  (launches/attaches that account's Chrome, opens Flow and presses its sign-in button; w,h = the phone area the page will fill)
GET  /api/signin/:accountId/frames                binary stream read with fetch: [u32 header length][u32 picture length][JSON header][WebP]; header = {phase,error,n,w,h,fields,help,approve,welcome,inner}, or {} as a heartbeat
POST /api/signin/:accountId/input  {inputs:[...]}  in order: {type:"email",text} | {type:"fill",key,text?,enter?} | {type:"tap",x,y} | {type:"scroll",x,y,dy} | {type:"help"} | {type:"close"}
POST /api/signin/:accountId/done                  -> {account}   (runs check, closes the screencast; Chrome profile keeps the sign-in)
POST /api/agy/start                               -> {url}       (spawns `agy login --no-browser` with HOME=agy/<userId>, returns the sign-in URL)
POST /api/agy/code     {code}                     -> {signedIn, email}
GET  /api/agy/status                              -> {signedIn, email|null}
```

Job object:
```
{id, brandId, status:"active"|"done"|"failed"|"cancelled", phase, input, script:{clips:[{line}]}|null,
 plan:[{clip, seconds, accountId, accountLabel, credits}], creditsTotal, progress:{clip, of, message}, error, result:{url, seconds}|null,
 created, updated}
```

Phases:
- `writing`, then `confirm` (shows the script and plan, waits for confirm).
- After confirm: `queued`, then `clip` (repeated per clip, with switching between accounts), then `joining`, then `done`.
- Also `failed` or `cancelled`.

Charging:
- One ad is charged on confirm: `ads_left - 1`, unless `until > now`.
- It is refunded automatically if the job fails before any Flow credits were spent.

## Account selection (brand-scoped)

Generalises `chooseAccounts` in `src/ugc-plan.ts`:
- **16 s:** both clips on ONE account.
- **32 s:** the first 16 s block on one account, the second 16 s block on a DIFFERENT account.
- Candidates: the brand's accounts that are signed in, not busy, and have enough credits (when known). They are taken in rotation, starting after `last_used`.
- If there aren't enough accounts, the error says exactly what's missing.

Same STOP RULE as the desktop app: on "unusual activity", a rate limit, a CAPTCHA, a policy refusal or a credit mismatch, generate nothing more. No retries, no switching accounts. When earlier clips were already made, the ad is finished with those (`job.partial`).

## Workstreams, file ownership, branches

Each workstream works ONLY in its own files, in its own worktree and branch. The base for all of them is `feat/ugc-cloud`.

### A: server core
`src/cloud/{server,db,auth,codes,jobs,pipeline,accounts,admin,config}.ts`, `test/cloud-*.test.mjs`
- A owns the small refactor that moves the pipeline helpers out of `src/ugc.ts` into a shared module. The desktop app must still behave the same and all existing tests must pass.
- Admin CLI: `node dist/cloud/admin.js <cmd>`. The commands are listed below.
- The router exposes `registerRoutes(fn)` so B can mount `/api/signin/*` and `/api/agy/*` without editing A's files. The hook is `src/cloud/routes-ext.ts`. A creates it as a stub, and B fills it in.

Admin CLI commands:
- `user add <name>`: prints a one-time invite link `PUBLIC_URL/#invite=<token>`, valid 7 days.
- `user list`
- `user disable <id>`
- `user invite <id>`
- `brand add <name>`
- `brand assign <brand> <userId>`
- `brand list`
- `code create --ads N|--days N [--count K] [--expires 30d] [--note ..]`: prints the codes.
- `code list`
- `jobs [--active]`

### B: Chrome, remote sign-in, agy
`src/cloud/{chrome,screencast,agy,routes-ext}.ts`, `test/cloud-signin.test.mjs`
- Chrome: launch and attach per account, with `--user-data-dir` under `accounts/<id>`, `--remote-debugging-port=CDP_BASE+id`, `DISPLAY`, and flags that stop occluded or background throttling.
- Screencast and input over CDP (`Page.startScreencast`, `Input.dispatchMouseEvent` / `insertText` / `dispatchKeyEvent`). Use playwright-core, which is already a dependency.
- agy: per-user HOME, the `--no-browser` flow, `--status`, and the script-run environment for A's pipeline (`agyEnv(userId)`).
- The viewer UI module `studio/cloud/signin.js` is used by C.

### C: PWA
`studio/cloud/{index.html,app.js,app.css,manifest.webmanifest,sw.js,icons/*}`. It may import B's `signin.js`.
- Mobile-first, 360–430 px wide, with the same look and words as `studio/ugc.html`.
- Screens:
  - Invite landing
  - Home: brand switcher, entitlement badge, form (photos via `<input type=file accept="image/*">`: camera or gallery)
  - Google accounts for the brand: add, sign in, status
  - Antigravity sign-in card
  - Redeem-code sheet
  - Confirm sheet: script and credits
  - Progress
  - History
  - Result: `<video>`, Download, Share via `navigator.share({files})`
- The service worker caches only the app shell. It never caches `/api` or `/media`.

### D: deploy
`deploy/cloud/{setup-ubuntu.sh,ugc-cloud.service,ugc-xvfb.service,Caddyfile.tmpl,backup.sh,update.sh,README.md}`
- `setup-ubuntu.sh` is idempotent. It installs:
  - Node 24, Chrome stable and ffmpeg
  - Xvfb, plus `fonts-noto` and `fonts-noto-color-emoji` (Hindi needs Devanagari)
  - Caddy
  - ufw, allowing 22, 80 and 443
  - unattended-upgrades
  - a system user `ugc`
  - the repo under `/opt/ugc-cloud`, then `npm ci` and the build
  - the systemd units, with `Restart=always`
  - the agy Linux install
- `backup.sh`: a nightly SQLite `.backup` plus a tar of the accounts and agy folders, keeping 7.
- `update.sh`: git pull, build, restart.

## Integration

The main session merges A, then B, C and D into `feat/ugc-cloud`. It runs everything in Docker (Ubuntu 24.04 with Xvfb and Chrome), then deploys to the VPS once access arrives. Paid tests (Flow credits) happen only with the owner's OK.
