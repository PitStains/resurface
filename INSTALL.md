# Installing, running, and keeping Resurface alive

Everything here is local. Nothing is published, nothing phones home, and no account is involved.

## Requirements

- **Your snips already syncing to Obsidian.** This is the one thing Resurface cannot do for you. It reads
  the Markdown the official Snipd plugin writes; if that sync isn't running, there is nothing to read.
  Set it up first — [Sync Your Snips to Obsidian](https://support.snipd.com/en/articles/12750692-sync-your-snips-to-obsidian):
  install the **Snipd official** plugin from Obsidian's community plugins, click **Connect** to sign in
  with your Snipd account, then **Start syncing**. Let it finish once before running Resurface.
- **Node.js 22 or newer** (developed on 25). `node --version` to check.
- **Windows, macOS or Linux.** The `.bat` shortcuts are Windows; elsewhere use the npm scripts.
- About **1.5 GB** free: the database grows with your library, and backups keep three snapshots by default.

## First run

1. Clone or download the repository.
2. Double-click **`Start Resurface.bat`** (Windows), or run:

```bash
npm ci && npm run build:web && npm run serve
```

The app opens at <http://127.0.0.1:7433>. On first start it looks for your Snipd export — the folder your
Obsidian plugin writes to, usually `…\Obsidian Vault\Snipd\Snipd\Data`. If it finds exactly one, it adopts
it; otherwise it asks. Your vault is only ever **read**.

Then, on the dashboard, press **Build index** under *Meaning index*. It downloads a ~25 MB model once and
embeds your snips locally — roughly 45 minutes for 30,000 snips on the default "Gentle" setting, which
deliberately leaves your machine usable. Search, Ask, Topics, Map and Review all need it.

You only press it once. From then on, snips brought in by a sync are embedded automatically, and the app
catches up on anything that arrived while it was closed.

## Updating

Double-click **`Update Resurface.bat`**, or:

```bash
git pull && npm ci && npm run build:web && npm run serve
```

`npm ci` matters: plain `npm install` has been observed leaving the embedding library half-installed, which
makes the meaning index look empty and rebuild itself from scratch.

## Starting automatically at login (Windows)

Resurface is a local server, so it has to be running for the app to open. To start it with Windows:

1. Press `Win + R`, type `shell:startup`, press Enter. A folder opens.
2. Right-click `Start Resurface.bat` → **Copy**, then right-click inside the startup folder →
   **Paste shortcut**.
3. To start it quietly, right-click the shortcut → **Properties** → **Run: Minimized**.

To stop it starting automatically, delete the shortcut from that folder. This runs it as you, at login —
no service, no admin rights, no scheduled task.

If you'd rather not autostart, just double-click `Start Resurface.bat` when you want it.

## Where your data lives

| What | Where |
|---|---|
| Database | `%LOCALAPPDATA%\Resurface\resurface.db` |
| Backups | `%LOCALAPPDATA%\Resurface\backups\` |
| Settings | `%LOCALAPPDATA%\Resurface\config.json` |
| Model cache | `%LOCALAPPDATA%\Resurface\models\` |
| Import reports | `%LOCALAPPDATA%\Resurface\reports\` |
| Server log | `%LOCALAPPDATA%\Resurface\logs\server.log` (previous run: `server-previous.log`) |
| NotebookLM packs | `%LOCALAPPDATA%\Resurface\exports\notebooklm-<timestamp>\` (one folder per export; delete freely) |

None of this is in the repository, and none of it leaves your machine.

## Remote mirror (optional, read-only)

You can publish a **read-only copy** of your library that stays reachable from your phone or a
laptop **even when the PC is off** — stats, Wrapped, the map, browsing with full transcripts, and
**search** (keyword, meaning, and smart, all running in your browser). It is a snapshot of the last
publish, not live: the banner says "Mirror · as of &lt;date&gt;". Ask, review, bookmarking and sync
stay on the home app; the mirror hides them. Everything used here is free — Cloudflare Pages,
Cloudflare Access (up to 50 users), and Wrangler are all free/OSS.

Search needs no server: keyword search runs SQLite (with the FTS5 index) compiled to WebAssembly,
fetching only the database pages a query touches over HTTP range requests, and meaning/smart search
run the same embedding model and vectors locally in the browser. The first meaning/smart search of a
session downloads the model and vectors once (~60 MiB, then cached); browsing and keyword search stay
light. The search database is served from **Cloudflare R2** (also free) rather than Pages, because
Pages static files can't answer range requests — a small Pages Function reads byte ranges out of R2
behind the same Access login (see the one-time R2 step below).

This is the one place the "nothing leaves your machine" promise is relaxed: your snips are hosted on
Cloudflare and protected by your Access login. Read the boundary in [SECURITY.md](SECURITY.md) before
you decide to use it.

### One-time Cloudflare setup (done once, by hand — not automated)

Account security is yours to configure, deliberately, so the tooling does not touch it:

1. **Log in to Cloudflare from this machine:**

   ```bash
   npx wrangler login
   ```

2. **Create the Pages project.** Pick a name of your own. It becomes your `<name>.pages.dev` hostname,
   so something not easily guessed is better. The first deploy creates the project for you, or make an
   empty one in the Cloudflare dashboard (Workers &amp; Pages → Create → Pages → Direct Upload).
3. **Put Cloudflare Access in front of it — this is mandatory.** A `*.pages.dev` URL is otherwise
   reachable by anyone. In the Cloudflare **Zero Trust** dashboard → **Access → Applications → Add an
   application → Self-hosted**, set the application domain to your project's `<name>.pages.dev`
   hostname, then add a policy: **Action = Allow**, **Include = Emails →** your own address (Cloudflare
   emails a one-time PIN), or a Google/GitHub login if you prefer.
4. **Confirm it is locked.** Open the `*.pages.dev` URL in a private window — you must be stopped at a
   Cloudflare login before you ever see a snip. If you are not, the Access application is not attached
   correctly; fix it before publishing anything real.
5. **Create an R2 bucket for the search database and bind it.** Search reads a SQLite file over HTTP
   range requests, which **Cloudflare Pages static files do not support** (they return the whole file);
   R2 does, so the database lives there and a Pages Function range-serves it. In the Cloudflare
   dashboard: **R2 → Create bucket**, with a name of your own (enabling R2 is free for this usage,
   though Cloudflare may ask for a card on file). Then bind it to the Pages project: **Workers &amp; Pages
   → your project → Settings → Functions → R2 bindings → Add binding**, with
   **Variable name `MIRROR_DB`** pointing at that bucket. Without this, browse still works but search
   returns nothing.

### Publishing (after each sync, whenever you like)

The first upload needs your project and bucket names, once, from a terminal:

```bash
.\publish-mirror.ps1 -Deploy -Project <your pages project> -Bucket <your r2 bucket>
```

They are saved to `%LOCALAPPDATA%\Resurface\mirror-cloudflare.json`, outside the repo, so your
hostname never ends up in git. After that, double-click **`Publish Mirror.bat`** and answer the upload
prompt, or:

```bash
.\publish-mirror.ps1            # build the mirror locally and stop
.\publish-mirror.ps1 -Deploy    # build and upload to Cloudflare Pages
```

It builds the mirror under `%LOCALAPPDATA%\Resurface\mirror` (outside the repo — your snips can never
reach a commit). On `-Deploy` it uploads the search database to your R2 bucket (`wrangler r2 object
put`, in 128 MiB parts because wrangler caps one object at 300 MiB), removes it from the folder, then
uploads the rest with `wrangler pages deploy` (**Direct Upload, never a git connection**). Once the new
site is up it deletes the previous publish's database parts from R2, so the bucket holds one copy. The
script refuses to run if the database is missing or if the output folder would land inside the git work
tree. Without `-Deploy` it builds and stops so you can inspect the folder first. Passing `-Project` or
`-Bucket` again replaces the saved names.

The mirror trails the library, so publish again after a sync when you want the phone copy current. You
can automate that with a Windows Scheduled Task that runs `publish-mirror.ps1 -Deploy`, once the
one-time setup above is in place.

## Settings worth knowing

`config.json` accepts:

| Key | Default | What it does |
|---|---|---|
| `backupKeep` | `3` | Full snapshots kept (~320 MB each) |
| `backupEveryHours` | `24` | How often a snapshot is taken |
| `reviewSize` | `5` | Cards in the daily review |
| `reviewManualQuota` | `3` | How many of those are snips you made by hand |
| `embedSpeed` | `gentle` | `gentle`, `balanced` or `fast` |

## If something goes wrong

**"Resurface is already running (process N)."** Only one copy may open the database. Close the other window,
or end that process. This is deliberate — two processes writing one SQLite file is how databases get damaged.

**Every page went blank, and a red bar says Resurface isn't responding.** The app is running but the server
stopped answering. The usual cause is the console window it started in: **clicking inside a Windows console
puts it into "Select" mode** — the title bar changes to `Select …` — and that freezes whatever process owns
the window the next time it prints anything. Press **Esc** in that window and everything resumes, nothing is
lost. Since v0.12.2 the `.bat` files send the server's output to a log file instead, so a stray click can no
longer reach it; if you start the server by hand with `npm run serve`, the old exposure is still there.

**"database disk image is malformed" on startup.** Since v0.12.6 the app handles the common case itself: if
the database is sound and only its write-ahead log is not, the log is moved into a `quarantined-wal-…`
folder beside the database (kept, never deleted), the app starts, and it prints what it did. Anything
written in the final moments before the previous shutdown may not have survived; everything else is intact.
If it still refuses to start, the database itself is damaged — restore a snapshot from *Backups*.

**The dashboard warns that the database has a problem.** Open *Backups* and restore the most recent
snapshot; it is verified before it is offered. The database being replaced is moved aside, never deleted, and
your Snipd vault is untouched regardless.

**The meaning index says 0 after an update.** The embedding library probably didn't install. Run
`npm ci`, confirm `node_modules/@huggingface/transformers` exists, and restart. Recent versions of both
`.bat` files check this for you.

**Antivirus and this database.** Real-time scanners inspect files as they are written, and a few hundred
megabytes of SQLite under heavy write load is exactly the shape of thing that trips them up. If you see
repeated database problems, consider excluding `%LOCALAPPDATA%\Resurface\` in Windows Security →
Virus & threat protection → Manage settings → Exclusions. That is a change to your machine's security
posture, so make it deliberately — and only for this folder.
