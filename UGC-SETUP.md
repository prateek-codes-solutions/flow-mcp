# UGC Ad Maker: setup and how to use it

UGC Ad Maker turns a product photo and a photo of a person into a short vertical video ad, with that person holding
the product and talking about it. It runs on your Windows PC, writes the script with the Antigravity command-line
tool (agy, installed and signed in during setup), and makes the video in Google Flow with your own Flow credits.

## Setup (once)

Open **Antigravity**, start a new chat, and paste everything in the box below. Antigravity installs what is missing
and puts a **UGC Ad Maker** icon on your desktop. Say yes when Windows asks for permission to install.

```text
Please set up the "UGC Ad Maker" app on this Windows PC. Run each step in PowerShell, check it worked, and fix any
problem before moving on. Do not change any other settings on this computer.

1. Install whatever of these is missing, with winget (accept the agreements):
   - Node.js 22 or newer:  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
   - Git:                  winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements
   - Google Chrome:        winget install -e --id Google.Chrome --accept-package-agreements --accept-source-agreements
   - FFmpeg:               winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
   Check first with: node --version (must be v22 or higher), git --version, ffmpeg -version, and whether
   "C:\Program Files\Google\Chrome\Application\chrome.exe" exists. After installing anything, reload PATH in the same
   window with:
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')

2. Download the app into my home folder:
   cd $HOME
   If the folder "flow-mcp" already exists there, run: cd flow-mcp; git remote set-url origin https://github.com/prateek-codes-solutions/flow-mcp.git; git checkout main; git pull
   Otherwise run: git clone https://github.com/prateek-codes-solutions/flow-mcp.git; cd flow-mcp

3. Build it, inside the flow-mcp folder:
   npm install
   npm run build
   Both must finish without errors.

4. The app writes every ad script with the Antigravity command-line tool (agy), running in the background.
   The Antigravity app alone is not enough: agy must be installed AND signed in.
   a. Check if it is installed: agy --version
      (also try: & "$env:LOCALAPPDATA\agy\bin\agy.exe" --version)
   b. If it is missing, install it in PowerShell with:
      irm https://antigravity.google/cli/install.ps1 | iex
      Then reload PATH as in step 1 and check agy --version again. If it still fails, find out why and fix it.
   c. Sign it in: run  agy login  . It opens a browser window. Tell me: "Sign in to Antigravity in the browser
      window that just opened, with your Google account, then reply done." Wait for my reply.
   d. Prove it works in the background (this is exactly how the app uses it):
      agy -p "Reply with the single word OK" --output-format json --print-timeout 120s
      The output must contain "status":"SUCCESS". If it does not, run agy login again and repeat this check.
      Do not go on to step 5 until it passes.

5. Create the desktop icon:
   powershell -ExecutionPolicy Bypass -File scripts\ugc-shortcut.ps1

6. Start the app by opening "UGC Ad Maker.cmd" in the flow-mcp folder (or the new desktop icon). A black window and
   then a browser page at http://127.0.0.1:8850 should open. Tell me when it is running. Do not sign in to Google Flow
   for me (I do that inside the app) and do not make an ad.
```

## How to use it

**Start:** double-click **UGC Ad Maker** on your desktop. A black window opens, then the app opens in your browser.
Keep the black window open while you make ads; close it when you are done.

**Sign in (only the first time):** click **Sign in to Account 1**. A separate Chrome window opens on Google Flow: sign
in to your Google account there. The app notices by itself when you are signed in. If you have a second Google
account, sign it in as Account 2 the same way (use a different Google account). You stay signed in for next time.

**Make an ad:**

1. Upload a clear photo of the product (label facing the camera) and a photo of the person who should speak.
2. Type the product name, what the product does, and what the person should say and how (for example "excited, tells
   friends why she loves it").
3. Pick the language (Hinglish, Hindi or English), the quality (720p for the real ad, 360p for a cheaper test) and the
   length.
4. Click **Make my ad**. The app writes the script and shows it with the exact credit cost. Nothing is spent yet.
5. Read the script. Click **Go - make the video**, or cancel.

**16 seconds or 32 seconds?**

- **16 seconds** is two clips, both made on Account 1. It costs 48 credits at 720p, 16 at 360p. (If Account 1 does
  not have enough credits and Account 2 does, the app uses Account 2 instead and tells you before spending.)
- **32 seconds** is four clips: two on Account 1, then two on Account 2. Both accounts must be signed in, and each
  needs 48 credits at 720p (16 at 360p).

**While it works:** a Chrome window will appear and the app will click through Google Flow by itself. **Do not close
that window or click in it** until the ad is finished. Making an ad takes about 5 to 15 minutes; the page shows what
is happening.

**Where your ads are saved:** in your **Videos** folder, under **UGC Ads**, one folder per ad (named by date and
time). `final.mp4` is the finished ad; the single clips and the script are next to it. The finished ad also opens by
itself when it is ready.

**If it stops:** the page shows which account and which clip stopped, and Google's exact message. The app never
retries on its own, so no more credits are spent. What to do:

- "unusual activity", a CAPTCHA, or a limit message: Google has paused that account for a while. Wait a few hours
  before trying again.
- "signed out": click **Sign in again** for that account.
- "refused" or "policy": try a different photo of the person, or change what they say.
- Anything else: start a new ad and try once more. If it happens again, send the message on the page (and the
  file `log.txt` in the `.ugc-ad-maker` folder inside your user folder) to whoever set this up for you.

## Updates

When the app shows **A new version of UGC Ad Maker is ready**, click **Update now**. That's it: it takes about a
minute, the black window restarts the app by itself, and the page reloads. Updating never spends credits. You can
update when no ad is being made; to look for a new version yourself, click **Check for updates** at the bottom of the
page.
