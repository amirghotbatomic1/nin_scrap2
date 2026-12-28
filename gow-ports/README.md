# God of War Collection — Switch port pipeline (SD package ZIP)

One GitHub Actions workflow builds an SD-card package ZIP of the native Nintendo Switch port of
**God of War Collection** (God of War + God of War II) and publishes it the same way
`sync_shank_ports.yml` / `sync_games.cjs` do: IGN metadata, password-protected archive parts on the
direct host, and the game page on the site.

Workflow: `../.github/workflows/sync_gow_port.yml` → **Actions ▸ 🎮 God of War Collection Switch Port ▸ Run workflow**

The game code is [gerisson1996/gow-collection-nx](https://github.com/gerisson1996/gow-collection-nx)
(prebuilt NROs + shaders in its GitHub release). The game data comes from the user's own copy of
PS Vita **PCSA00126**.

## How the package works

The ZIP holds the SD-card tree the port's README asks for (`sdmc:/switch/gow-nx/`):

```
switch/gow-nx/gow-nx.nro
switch/gow-nx/gow1.nro
switch/gow-nx/gow2.nro
switch/gow-nx/shaders/shaders.pak
switch/gow-nx/shaders/shaders_dk.pak
switch/gow-nx/lsfg/...
switch/gow-nx/game/PCSA00126/...
```

Extract `switch/` to the root of the SD card, then start `gow-nx.nro` from the Homebrew Menu
(Atmosphère + Homebrew Menu). Saves, options and logs stay in `sdmc:/switch/gow-nx/data/` and
`logs/`.

There is no NSP build step: the NSP build failed and the game did not start, so the workflow
publishes the plain SD package instead.

## Inputs (all optional — pressing Run workflow is enough)

| Input | What it is |
|---|---|
| `game_url` | Game files link, prefilled with `https://archive.org/download/pcsa-00126/PCSA00126.zip` (3.3 GB, decrypted PCSA00126 folder). Replace it with your own link (zip/folder, Drive, MEGA) or **clear it to skip**. |
| `port_url` | Port package link, prefilled with `https://github.com/gerisson1996/gow-collection-nx/releases/download/1.4/gow-nx.zip` (gow-nx.nro, gow1.nro, gow2.nro, shaders/, lsfg/). |
| `site_url` | Optional: the existing page on the site whose download links should be replaced (e.g. `https://ninten2.ir/downloads/god-of-war-collection`). Without it a new game goes to the AI writer (`ready_for_ai`). |
| `platform` | `Nintendo Switch` (default), `Homebrew` or `Nintendo Switch 2` — decides the upload folder (`Nintendo_Switch/…`, `Homebrew/…`). |
| `force_reupload` | Upload the archive parts again instead of reusing identical files already on the cloud. |

## Secrets

`SITE_URL`, `SYNC_API_TOKEN`, `HOST_UPLOAD_URL`, `HOST_UPLOAD_TOKEN`, `ZIP_PASSWORD` (same as `sync_shank_ports.yml`).

## What each job does

1. **prepare** (ubuntu) — `download_game.cjs` downloads the port release zip and the PCSA00126 game
   zip (aria2c parallel ranges on archive.org), extracts both and deletes the archives. Writes
   `input.json`.
2. **build** (ubuntu) — `build_package.cjs` places the game files, NROs, shaders and lsfg under
   `switch/gow-nx/` and zips it into `God_of_War_Collection_<Platform>_Port.zip`.
3. **publish** (ubuntu) — `publish_port.cjs`:
   - scrapes IGN (`/games/god-of-war-collection`) for summary, developer, publisher, release date,
     genres, cover and trailer; curated values from `ports.json` are the fallback. Steam is skipped
     (`steamQuery` is empty);
   - packs the ZIP into password-protected 2 GB RAR parts (`.partN.rar`),
   - uploads them to `Nintendo_Switch/God_of_War_Collection/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete`.

Port settings (release link, game link, metadata fallbacks, IGN slug) live in `ports.json`.
Generic helpers (downloads, archive extraction, site API) are reused from `../shank-ports`.

## Running steps locally

```bash
cd scripts/youtube-downloader/gow-ports

# 1. inputs (port release + game files)
node download_game.cjs --port gow --out build/inputs/gow

# 2. SD package ZIP
node build_package.cjs --port gow --input build/inputs/gow --work work/gow --out out/gow

# 3. publish (2 GB parts)
SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=... \
node publish_port.cjs --port gow --package "out/gow/God_of_War_Collection_Nintendo_Switch_Port.zip" \
     --out publish/gow --part-size-mb 2048
```
