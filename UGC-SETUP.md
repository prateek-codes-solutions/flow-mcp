# UGC Ad Maker: setup and how to use it

UGC Ad Maker turns a product photo and a photo of a person into a short vertical video ad, with that person holding
the product and talking about it. It runs on your Windows PC, writes the script with the Antigravity command-line
tool (agy, installed and signed in during setup), and makes the video in Google Flow with your own Flow credits.

## Setup (once, about 10-15 minutes)

1. Click **Start**, type **PowerShell**, and open **Windows PowerShell**.
2. Copy this line, paste it into the blue window (right-click pastes), and press **Enter**:

   ```powershell
   irm https://raw.githubusercontent.com/prateek-codes-solutions/flow-mcp/main/scripts/ugc-install.ps1 | iex
   ```

3. Wait and watch. The setup goes through 7 steps and installs only what is missing: Node.js, Git, Google Chrome,
   FFmpeg and the Antigravity command-line tool (agy), which writes the ad scripts. You only need to:
   - click **Yes** when Windows asks for permission to install something;
   - when a browser page opens for Antigravity, sign in with your Google account and click **Allow**, then come back
     to the PowerShell window.

At the end UGC Ad Maker opens in your browser and there is a **UGC Ad Maker** icon on your desktop. If a step goes
wrong, the window says what to do; send a screenshot of it to whoever sent you this. Running the same line again
repairs and updates the install (it never touches your ads).

The app lives in the `flow-mcp` folder in your user folder. Logs are in the `.ugc-ad-maker` folder in your user
folder: `install.log` (setup), `log.txt` (making ads) and `update.log` (updates).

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
- "Antigravity could not write the script" or "not signed in": paste the setup line into PowerShell again. It signs
  Antigravity in again and checks it works.
- Anything else: start a new ad and try once more. If it happens again, send the message on the page (and the
  file `log.txt` in the `.ugc-ad-maker` folder inside your user folder) to whoever set this up for you.

## Updates

When the app shows **A new version of UGC Ad Maker is ready**, click **Update now**. That's it: it takes about a
minute, the black window restarts the app by itself, and the page reloads. Updating never spends credits. You can
update when no ad is being made; to look for a new version yourself, click **Check for updates** at the bottom of the
page.

If an update fails, the page says why (details in `update.log` in the `.ugc-ad-maker` folder). Close the black
window, then paste the setup line into PowerShell again: it repairs the install and brings it up to date.
