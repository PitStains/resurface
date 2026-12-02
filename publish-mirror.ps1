<#
.SYNOPSIS
  Build the read-only static mirror of your library and (with -Deploy) publish it
  to Cloudflare Pages behind Cloudflare Access.

.DESCRIPTION
  This is the maintainer tool for Phase 7a (docs/static-mirror-plan.md). It:

    1. Refuses to run if the database is missing, or if the output folder would
       land inside this git work tree -- your snips must never reach a commit.
    2. Runs `resurface export:mirror` to write precomputed JSON and content
       bundles under DATA_DIR (outside the repo).
    3. Builds the web app in static mode (VITE_TARGET=static) and copies it in
       beside the data.
    4. With -Deploy, uploads the folder straight to Cloudflare Pages with
       `wrangler pages deploy` (Direct Upload -- NOT a git connection, so there
       is no path by which a snip becomes a commit).

  Without -Deploy it builds the mirror locally, prints where it is and what would
  be uploaded, and stops. Nothing leaves the machine until you pass -Deploy.

  One-time Cloudflare setup (done by hand, once) is in INSTALL.md: `wrangler
  login`, create a Pages project and an R2 bucket with names of your own, and
  put a Cloudflare Access application over the project's *.pages.dev hostname
  allowing only your identity. The mirror is world-reachable without that
  Access app -- do not deploy before it is in place.

  Your project and bucket names are yours, not the code's: they are read from
  %LOCALAPPDATA%\Resurface\mirror-cloudflare.json, outside the repository, so
  they never reach git. Pass -Project and -Bucket once and they are saved there.

.EXAMPLE
  .\publish-mirror.ps1                                        # build locally and stop
  .\publish-mirror.ps1 -Deploy -Project <name> -Bucket <name> # first deploy; names are saved
  .\publish-mirror.ps1 -Deploy                                # later deploys
#>
param(
  [string]$Db = (Join-Path $env:LOCALAPPDATA "Resurface\resurface.db"),
  [string]$Out = (Join-Path $env:LOCALAPPDATA "Resurface\mirror"),
  [string]$Project = "",
  [string]$Bucket = "",
  [string]$Settings = (Join-Path $env:LOCALAPPDATA "Resurface\mirror-cloudflare.json"),
  [switch]$Deploy
)

$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Fail($msg) { Write-Host "REFUSED: $msg" -ForegroundColor Red; exit 1 }
function Step($msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }

# Windows PowerShell turns anything a native command writes to stderr into an
# error record, and with $ErrorActionPreference = "Stop" that kills this script
# on the first Node warning. Run native commands through here and judge them by
# their exit code, which is what they actually use to report failure.
function Native([scriptblock]$block) {
  $prior = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try { & $block } finally { $ErrorActionPreference = $prior }
}

# --- 1. refuse the unsafe cases ---------------------------------------------
Step "Checking the ground rules"

if (-not (Test-Path $Db)) {
  Fail "no database at $Db. Run Resurface and let it import your vault first."
}

# The whole privacy model rests on the build folder living OUTSIDE the repo, so
# a snip can never be staged into git. Resolve both paths and refuse any overlap.
$repoRoot = (Resolve-Path $PSScriptRoot).Path.TrimEnd('\')
# Out may not exist yet; resolve its parent, then rejoin, so this works first run.
$outParent = Split-Path $Out -Parent
if (-not (Test-Path $outParent)) { New-Item -ItemType Directory -Force $outParent | Out-Null }
$outFull = (Join-Path (Resolve-Path $outParent).Path (Split-Path $Out -Leaf)).TrimEnd('\')
if ($outFull.ToLower().StartsWith($repoRoot.ToLower())) {
  Fail "output folder '$outFull' is inside the repository ('$repoRoot'). The mirror holds your real snips and must be built OUTSIDE git. Pass -Out with a path under %LOCALAPPDATA%."
}
Write-Host "  db:   $Db"
Write-Host "  out:  $outFull  (outside the repo)"

# The Cloudflare names live beside the database, never in the repository: a
# project name is its *.pages.dev hostname. Names passed on the command line
# win and are saved for next time.
$saved = $null
if (Test-Path $Settings) {
  try { $saved = Get-Content $Settings -Raw | ConvertFrom-Json } catch { Fail "could not read $Settings ($($_.Exception.Message))." }
}
if (-not $Project -and $saved) { $Project = [string]$saved.project }
if (-not $Bucket -and $saved) { $Bucket = [string]$saved.bucket }
if ($Deploy) {
  if (-not $Project -or -not $Bucket) {
    Fail "no Cloudflare project or R2 bucket name. Run once with -Deploy -Project <pages project> -Bucket <r2 bucket> (INSTALL.md, 'Remote mirror'); they are saved to $Settings for next time."
  }
  if (-not $saved -or $saved.project -ne $Project -or $saved.bucket -ne $Bucket) {
    $json = (@{ project = $Project; bucket = $Bucket } | ConvertTo-Json)
    [IO.File]::WriteAllText($Settings, $json, (New-Object Text.UTF8Encoding $false))
    Write-Host "  saved the Cloudflare names to $Settings"
  }
}

# --- 2. export the data ------------------------------------------------------
Step "Exporting the mirror data"
Native { npx tsx packages/cli/src/cli.ts export:mirror --db $Db --out $outFull }
if ($LASTEXITCODE -ne 0) { Fail "the exporter failed; see the message above." }

# --- 3. build the static web and place it beside the data --------------------
Step "Building the static web (VITE_TARGET=static)"
# Build into a throwaway dir, NOT packages/web/dist. That folder is what the
# LOCAL full app (Start Resurface.bat) serves; overwriting it with the read-only
# static build silently switches your local app into read-only mode, and because
# Start Resurface only rebuilds when dist is missing, it stays broken until a
# manual rebuild. Keep the two builds in separate folders.
$staticDist = Join-Path ([System.IO.Path]::GetTempPath()) "resurface-static-dist"
Remove-Item -Recurse -Force $staticDist -ErrorAction SilentlyContinue
$env:VITE_TARGET = "static"
try {
  Native { npm run build -w @resurface/web -- --outDir $staticDist --emptyOutDir }
  if ($LASTEXITCODE -ne 0) { Fail "the web build failed; see the message above." }
} finally {
  Remove-Item Env:\VITE_TARGET -ErrorAction SilentlyContinue
}
Copy-Item -Recurse -Force "$staticDist\*" $outFull
Write-Host "  copied index.html + assets into the mirror (from a temp build, dist left intact)"
# The SQLite-WASM search worker and the ONNX runtime wasm are emitted into
# assets/ by the build, so meaning/keyword search self-host with no extra copy.

$fileCount = (Get-ChildItem $outFull -Recurse -File).Count
$sizeMb = [math]::Round(((Get-ChildItem $outFull -Recurse -File | Measure-Object Length -Sum).Sum / 1MB), 1)
Write-Host "  mirror ready: $fileCount files, $sizeMb MB"
if ($fileCount -ge 20000) {
  Fail "the mirror has $fileCount files -- Cloudflare Pages caps a deployment at 20,000. Something is wrong with sharding."
}
# Pages also refuses any single file over 25 MiB. Check here, before anything is
# uploaded, rather than after the DB has gone to R2. The r2\ parts are exempt:
# they go to R2, never to Pages.
$r2Prefix = (Join-Path $outFull "r2") + "\"
$tooBig = @(Get-ChildItem $outFull -Recurse -File | Where-Object { $_.Length -gt 25MB -and -not $_.FullName.StartsWith($r2Prefix) })
if ($tooBig.Count -gt 0) {
  $list = ($tooBig | ForEach-Object { "$($_.FullName.Substring($outFull.Length + 1)) ($([math]::Round($_.Length / 1MB, 1)) MB)" }) -join ", "
  Fail "Cloudflare Pages refuses files over 25 MiB, and these are larger: $list. The exporter (packages/core/src/mirror.ts) needs to split them. Nothing has been uploaded."
}

# The keyword-search DB is too big for a Pages file and Pages can't range-serve
# it anyway; it goes to R2 and is served by the mirror's _worker.js. The exporter
# leaves it in r2\ as parts (wrangler refuses one object over 300 MiB), each named
# for this build, and the worker is written to read exactly those parts. None of
# r2\ may be part of the Pages upload.
$r2Dir = Join-Path $outFull "r2"
$parts = @(Get-ChildItem $r2Dir -File -ErrorAction SilentlyContinue | Sort-Object Name)
$dbMb = [math]::Round((($parts | Measure-Object Length -Sum).Sum / 1MB), 1)
# Which R2 objects the live site reads, so the next publish can delete them once
# it has replaced them. Only object names, no library content; kept beside the
# mirror folder, outside the repo.
$keysFile = Join-Path $outParent "mirror-r2-keys.txt"

# --- 4. publish, only when asked --------------------------------------------
if (-not $Deploy) {
  Write-Host "`nBuilt only. Nothing has been uploaded." -ForegroundColor Yellow
  Write-Host "The mirror is at: $outFull"
  if ($parts.Count -gt 0) { Write-Host "Search DB (-> R2 on deploy): $($parts.Count) part(s) in $r2Dir ($dbMb MB)" }
  Write-Host "Re-run with -Deploy to upload the DB to R2 and the site to Cloudflare Pages."
  Write-Host "First time? Do the one-time Cloudflare Access + R2 setup in INSTALL.md, or the URL is public."
  exit 0
}

# --- 4a. the search DB -> R2 (Pages can't host or range-serve it) ------------
$newKeys = @($parts | ForEach-Object { $_.Name })
# The very first time there is no record, so the old single-object layout goes.
$oldKeys = if (Test-Path $keysFile) { @(Get-Content $keysFile | Where-Object { $_ }) } else { @("mirror.sqlite3") }
if ($parts.Count -gt 0) {
  # Record the new parts before uploading: if anything below fails, the next
  # successful publish still finds and deletes them.
  Set-Content -Path $keysFile -Value @($oldKeys + $newKeys | Select-Object -Unique) -Encoding ascii
  Step "Uploading the search database to R2 (bucket '$Bucket', $($parts.Count) parts, $dbMb MB)"
  foreach ($part in $parts) {
    $partMb = [math]::Round($part.Length / 1MB, 1)
    Write-Host "  $($part.Name) ($partMb MB)"
    # R2 large uploads sometimes hit a transient 500 (code 10001, "please try
    # again"); retry a couple of times before giving up.
    $uploaded = $false
    for ($attempt = 1; $attempt -le 3 -and -not $uploaded; $attempt++) {
      if ($attempt -gt 1) { Write-Host "  retrying $($part.Name) (attempt $attempt of 3)..."; Start-Sleep -Seconds 5 }
      Native { npx wrangler r2 object put "$Bucket/$($part.Name)" --file $part.FullName --remote }
      if ($LASTEXITCODE -eq 0) { $uploaded = $true }
    }
    if (-not $uploaded) {
      Fail "R2 upload of $($part.Name) failed after 3 tries. The live site is untouched (it reads the previous build's parts). A '10001 internal error / please try again' is a transient Cloudflare hiccup -- just re-run. Otherwise: confirm the bucket '$Bucket' exists and MIRROR_DB is bound (INSTALL.md), and that ``npx wrangler login`` is current."
    }
  }
  # Remove before the Pages deploy so no >25 MiB file is ever sent to Pages.
  Remove-Item -Recurse -Force $r2Dir
  Write-Host "  uploaded to R2 and removed from the Pages upload set"
}

# --- 4b. the site -> Cloudflare Pages ----------------------------------------
Step "Deploying to Cloudflare Pages (Direct Upload, project '$Project')"
Write-Host "  This uploads your real snips to Cloudflare. They are protected only by the"
Write-Host "  Cloudflare Access application over the *.pages.dev hostname -- confirm it exists."
# --commit-dirty=true: this runs from the repo (with uncommitted changes), and
# without it wrangler stops to warn every time. The deploy target is OUTSIDE the
# repo, so the repo's dirty state is irrelevant to what gets published.
Native { npx wrangler pages deploy $outFull --project-name $Project --commit-dirty=true }
if ($LASTEXITCODE -ne 0) { Fail "wrangler deploy failed. Are you logged in (`npx wrangler login`)? See the message above." }

# --- 4c. delete the R2 parts the previous site read --------------------------
# Only now, with the new site live and reading the new parts. Keeps the bucket
# to one copy of the DB (R2's free tier is 10 GB).
if ($parts.Count -gt 0) {
  $stale = @($oldKeys | Where-Object { $newKeys -notcontains $_ })
  if ($stale.Count -gt 0) {
    Step "Removing the previous build's search database from R2 ($($stale.Count) object(s))"
    $left = @()
    foreach ($key in $stale) {
      Native { npx wrangler r2 object delete "$Bucket/$key" --remote }
      if ($LASTEXITCODE -ne 0) { $left += $key }
    }
    if ($left.Count -gt 0) {
      Write-Host "  could not delete: $($left -join ', ') -- harmless; the next publish tries again." -ForegroundColor Yellow
    }
    $newKeys += $left
  }
  Set-Content -Path $keysFile -Value $newKeys -Encoding ascii
}

Write-Host "`nPublished. The deployment URL is printed above." -ForegroundColor Green
Write-Host "Open it in a private window to confirm Cloudflare Access blocks it until you log in."
