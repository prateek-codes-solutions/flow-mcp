# UGC Ad Maker Cloud: running the server

One server runs the app for you and your friends. They use it from their phones; you manage it over SSH.
There are two ways to host it: an **Instabox** Linux machine (the current plan), or your own **VPS**.

## Option A: Instabox machine

1. Create a Linux machine from the default `agent-browser` template (4 vCPU / 8 GiB is the free plan's size and is enough).
2. Publish port 8900 to get its public HTTPS address. Inside the machine, run `instabox-port publish 8900`. It prints a URL like `https://8900-xxxx.<domain>/`.
3. Open a shell in the machine and run (put your URL in):

   ```bash
   curl -fsSL https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/deploy/cloud/setup-ubuntu.sh | sudo bash -s -- --instabox --public-url https://8900-xxxx.example
   ```

Where things go: the app's code is in `/data/ugc-cloud-app`, the data in `/data/ugc-cloud` and backups in `/data/backups/ugc-cloud`. All of them are on the persistent `/data` disk. Instabox's proxy gives the app HTTPS, so there is no Caddy, no firewall change and no SSH change. The app listens on `0.0.0.0:8900` there, because the proxy cannot reach a server that only listens on 127.0.0.1.

How Instabox behaves (free plan):
- **Pauses after 30 idle minutes.** The next visit to the URL wakes the machine with everything still running. The first request after a pause can take a few seconds, and may briefly show "Sandbox is waking up".
- **Maximum run time of 2 to 8 hours, then a 5 to 20 minute cooldown.** An ad that is being made while the machine hits its limit carries on when the machine wakes. Expect the odd break during long sessions.
- **Uploads are limited to 32 MiB**, which is more than the app's own 20 MB photo limit.
- **After a full stop and start,** systemd starts the app again by itself.
- **Staying awake during a job:** while an ad is being made, the app requests its own public URL every 60 s (`UGC_CLOUD_KEEPALIVE_CMD` in `/etc/ugc-cloud.env`), which Instabox counts as activity. Instabox's proper "activity lease" needs your account's API key, and we never store that key on the machine. A friend who keeps the app open also keeps the machine awake, because the app checks progress every 3 s.

## Option B: your own VPS

**What to buy:** an Ubuntu 24.04 VPS, x86_64 (Intel/AMD, not ARM), with 4 vCPU, 8 GB RAM and 80 GB disk. That is enough for 2 friends. RAM is what runs out first: every Google account has its own Chrome, at about 400-600 MB each.

1. Buy a domain (or use a subdomain of one you own). Add an **A record** that points `ugc.yourdomain.com` at the server's IP address.
2. SSH in and run:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/deploy/cloud/setup-ubuntu.sh | sudo bash -s -- --domain ugc.yourdomain.com
   ```

   No domain? Use `--sslip` instead of `--domain ...`. The address then becomes `<server-ip>.sslip.io`. It works, but looks less trustworthy to friends.

What the setup does on a VPS: it installs Caddy, which gets the HTTPS certificate automatically. It also turns on the firewall, leaving only SSH, 80 and 443 open, and turns on automatic security updates. The code is in `/opt/ugc-cloud` and the data in `/var/lib/ugc-cloud`.

## Both options

The setup takes 5-10 minutes and ends with a summary: the address, which services are running, and anything that needs fixing. It is safe to run again at any time to repair or update the server. Settings you changed in `/etc/ugc-cloud.env` are kept. Its log is `/var/log/ugc-cloud-setup.log`.

### First steps

```bash
sudo ugc-admin user add Priya                       # prints Priya's one-time invite link (valid 7 days)
sudo ugc-admin brand add "Ancient Remedy"
sudo ugc-admin brand assign "Ancient Remedy" 1      # 1 = Priya's user id (see: sudo ugc-admin user list)
sudo ugc-admin code create --ads 5                  # prints a code worth 5 ads; or --days 30
```

Send Priya her invite link and a code.

### How friends install the app

1. Open the invite link on the phone (Chrome on Android, Safari on iPhone).
2. **Add to Home Screen.** On Android: menu ⋮, then *Add to Home screen* or *Install app*. On iPhone: the Share button, then *Add to Home Screen*.
3. Open the app from the home screen. Then sign in to the brand's Google accounts, sign in to Antigravity (a link and a code) and redeem the code.

### Day to day

- **Update the app:** `sudo /opt/ugc-cloud/deploy/cloud/update.sh` (on Instabox: `sudo /data/ugc-cloud-app/deploy/cloud/update.sh`). It gets the newest code, rebuilds, updates the Antigravity CLI (`/usr/local/bin/agy`) and restarts the app, then checks that the app answers. To update Chrome, Node and the services too, run the setup command again.
- **Logs:** `journalctl -u ugc-cloud -f` and `server.log` in the data folder.
- **Status:** `systemctl status ugc-cloud ugc-xvfb`.

### Backups and restore

Every night `backup.sh` saves the database together with the `accounts/` and `agy/` folders into one `.tar.gz` file. It keeps the newest 7, in `/var/backups/ugc-cloud` (on Instabox: `/data/backups/ugc-cloud`). To make one now, run `sudo <code folder>/deploy/cloud/backup.sh`.

**Backups contain your friends' Google sign-ins and Antigravity sign-ins.** Anyone who has a backup file can use those accounts. The files are root-only (0600). If you copy one off the server, keep it encrypted, and never put it in a shared folder or in git.

**On Instabox, the backups are on the same machine.** They protect against mistakes, such as a broken update or a deleted account, but not against losing the machine: deleting the machine deletes its `/data` disk too. To keep a copy elsewhere, save an Instabox snapshot (`instabox snapshot save <machine>`), or copy the newest backup to your own computer with `instabox cp` and keep it encrypted.

Restore (paths for a VPS; on Instabox use `/data/ugc-cloud` and `/data/backups/ugc-cloud`):

```bash
sudo systemctl stop ugc-cloud
sudo rm -f /var/lib/ugc-cloud/db.sqlite-wal /var/lib/ugc-cloud/db.sqlite-shm
sudo tar -xzf /var/backups/ugc-cloud/ugc-cloud-YYYYMMDD-HHMMSS.tar.gz -C /var/lib/ugc-cloud
sudo chown -R ugc:ugc /var/lib/ugc-cloud
sudo systemctl start ugc-cloud
```

Uploaded photos and finished videos (`uploads/`, `jobs/`) are not in the backup. Friends download their ads.

### Security notes

- **This server holds your friends' Google sign-ins** (one Chrome profile per account) and their Antigravity sign-ins. Treat it like a password manager.
- The app runs as its own user, `ugc`. It cannot change its own code or the Antigravity CLI (`/usr/local/bin/agy`, one copy shared by every friend's sign-in, updated by `update.sh`), and only `ugc` can read the sign-in folders.
- Chrome runs **with its sandbox on**. On Ubuntu 24.04, AppArmor only allows the sandbox for Chrome's own path, so the setup checks that permission and adds it if it is missing. It never uses `--no-sandbox`.
- VPS: make SSH key-only (`PasswordAuthentication no` in `/etc/ssh/sshd_config`) and do not share the root login.
- **Whoever has sudo on the server can create codes** and read every sign-in. Only you should have it.

### Known risk

Google may challenge or block sign-ins or video generation that come from data-center IP addresses, which is what a VPS or Instabox machine has. We do not try to work around that. If it happens, the job stops with Google's message, as in the desktop app.

### Without systemd

On a machine whose first process is not systemd, the setup starts `supervise.sh` instead. It restarts Xvfb and the app when they stop, and makes a backup every 24 h. Control it with `sudo <code folder>/deploy/cloud/supervise.sh start|stop|status`.

## One container per friend (Azure Container Apps Sandboxes)

The owner's own sandbox has `UGC_CLOUD_FRIENDS` (the friends' sandbox group, as a management URL) and
`UGC_CLOUD_FRIENDS_IMAGE` (a disk image id) in `/etc/ugc-cloud.env`. "Add a person" on the owner's page then makes a
sandbox from that image (`src/cloud/friends.ts`) and `friend.sh` sets it up inside.

- The owner's group has a system-assigned identity with "Container Apps SandboxGroup Data Owner" on the friends' group only.
  The friends' group has no identity.
- The image comes from the sandbox `builder` in the friends' group: `setup-ubuntu.sh --sandbox --gemini --public-url
  https://example.invalid`, no database, no Gemini key, no `/etc/ugc-cloud.ready`; then `aca sandbox commit`. Azure sets
  a new image to delete itself after 30 days: turn that off (POST `.../diskimages/<id>/lifecycle`).
- A new image only changes friends added later. Containers that exist are updated one by one (`aca sandbox exec`).

### The shared app page

One link for everyone: a free Azure Static Web App (`ugc-ad-maker`) with the files of `studio/cloud`. It wakes no container
until someone signs in or opens the app signed in. `UGC_CLOUD_APP_URL` in every container's `/etc/ugc-cloud.env` names it.
After changing `studio/cloud`, publish again:

    node deploy/cloud/app-page.mjs <new folder> <the owner's server, https://...>
    SWA_CLI_DEPLOYMENT_TOKEN=... npx @azure/static-web-apps-cli deploy <that folder> --env production

### The Android app

`deploy/android` is a small app file (APK) that opens the shared page full screen in Chrome. `assetlinks.json` there is published
with the page and names the app's signing key. The key is outside the repo (`~/.flow-mcp/ugc-android`): without it no update can be
installed over the old app. Build: `UGC_KEYSTORE=... UGC_KEYSTORE_PASS=... gradle assembleRelease` (Gradle 8.11).
