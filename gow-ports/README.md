# God of War Collection — Switch port pipeline (NSP)

One GitHub Actions workflow builds an installable **NSP** of the native Nintendo Switch port of
**God of War Collection** (God of War + God of War II) and publishes it the same way
`sync_shank_ports.yml` / `sync_games.cjs` do: IGN metadata, password-protected archive parts on the
direct host, and the game page on the site.

Workflow: `../.github/workflows/sync_gow_port.yml` → **Actions ▸ 🎮 God of War Collection Switch Port ▸ Run workflow**

The game code is [gerisson1996/gow-collection-nx](https://github.com/gerisson1996/gow-collection-nx)
(prebuilt NROs + shaders in its GitHub release). The game data comes from the user's own copy of
PS Vita **PCSA00126**.

## How the NSP works

The NSP wraps the NRO homebrew port the same way the Shank NSPs do:

```
NSP
├── ExeFS  main + main.npdm     our loader (loader/, based on nx-hbloader)
├── RomFS  payload/             the whole SD tree (gow-nx.nro, gow1.nro, gow2.nro,
│                               shaders/, lsfg/, game/PCSA00126/)
│          payload_files.txt    file list (used by the loader)
│          payload_version      version marker (1.4)
└── Control control.nacp + icon
```

- The loader runs as an **application** (full memory, own HOME Menu icon).
- On the **first launch** it copies `RomFS/payload/` to `sdmc:/switch/gow-nx/` on the SD card
  (black screen for a few minutes while the ~3.3 GB are copied), then starts
  `sdmc:/switch/gow-nx/gow-nx.nro` (the launcher). Later launches skip the copy.
- The launcher starts `gow1.nro` / `gow2.nro` from the same SD folder via `envSetNextLoad`.
- Saves, options and logs stay in `sdmc:/switch/gow-nx/data/` and `logs/`; reinstalling or updating
  the NSP does not touch them.

Install the NSP with DBI / Goldleaf / Tinfoil (Atmosphère + sigpatches). Needs ~3.3 GB free on the
SD card and ~3.4 GB for the installed title.

## Inputs (all optional — pressing Run workflow is enough)

| Input | What it is |
|---|---|
| `game_url` | Game files link, prefilled with `https://archive.org/download/pcsa-00126/PCSA00126.zip` (3.3 GB, decrypted PCSA00126 folder). Replace it with your own link (zip/folder, Drive, MEGA) or **clear it to skip**. |
| `port_url` | Port package link, prefilled with `https://github.com/gerisson1996/gow-collection-nx/releases/download/1.4/gow-nx.zip` (gow-nx.nro, gow1.nro, gow2.nro, shaders/, lsfg/). |
| `site_url` | Optional: the existing page on the site whose download links should be replaced (e.g. `https://ninten2.ir/downloads/god-of-war-collection`). Without it a new game goes to the AI writer (`ready_for_ai`). |
| `prod_keys_url` | Prefilled with the site's keys link `https://ninten2.ir/emulators/switch-firmware-keys/download/22`. Only used when the `PROD_KEYS` / `PROD_KEYS_B64` secret is not set. |
| `platform` | `Nintendo Switch` (default), `Homebrew` or `Nintendo Switch 2` — decides the upload folder (`Nintendo_Switch/…`, `Homebrew/…`). |
| `force_reupload` | Upload the archive parts again instead of reusing identical files already on the cloud. |

## Secrets

`SITE_URL`, `SYNC_API_TOKEN`, `HOST_UPLOAD_URL`, `HOST_UPLOAD_TOKEN`, `ZIP_PASSWORD` (same as `sync_shank_ports.yml`).

`PROD_KEYS` (the text of your `prod.keys`) or `PROD_KEYS_B64` (its base64) is **optional**: when the
secret is empty the build job runs `../shank-ports/fetch_keys.cjs`, which downloads
`prod_keys_22.5.zip` from the site page and writes `prod.keys` from it.

## What each job does

1. **prepare** (ubuntu) — `download_game.cjs` downloads the port release zip and the PCSA00126 game
   zip (aria2c parallel ranges on archive.org), extracts both and deletes the archives. Writes
   `input.json`.
2. **loader** (ubuntu, `devkitpro/devkita64` container) — builds `loader/` into
   `gow-nx-loader.nso` (→ ExeFS `main`) and `gow-nx-loader.npdm` (→ `main.npdm`).
3. **build** (windows) — `build_nsp.cjs`:
   - downloads NX Porting Kit v1.2.2 for `hacbrewpack.exe` (cached),
   - places the game files, NROs, shaders and lsfg under `RomFS/payload/`, writes
     `payload_files.txt` and `payload_version`,
   - writes `control.nacp` (from `nacp_template.bin`, title ID `0177110E474F5700`, v1.4) and the
     256×256 JPEG icon from the game cover,
   - packs the NSP with hacBrewPack using prod.keys.
4. **publish** (ubuntu) — `publish_port.cjs`:
   - scrapes IGN (`/games/god-of-war-collection`) for summary, developer, publisher, release date,
     genres, cover and trailer; curated values from `ports.json` are the fallback. Steam is skipped
     (`steamQuery` is empty);
   - packs the NSP into password-protected 950 MB RAR parts (`.partN.rar`),
   - uploads them to `Nintendo_Switch/God_of_War_Collection/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete`.

Port settings (release link, game link, NSP title ID, metadata fallbacks, IGN slug) live in `ports.json`.
Generic helpers (downloads, archive extraction, site API) are reused from `../shank-ports`.

## The SD ZIP (optional)

`build_package.cjs` is still there if you want the plain SD-card ZIP (no install, no loader):

```bash
node build_package.cjs --port gow --input build/inputs/gow --work work/gow --out out/gow
```

## Running steps locally

```bash
cd scripts/youtube-downloader/gow-ports

# 1. inputs (port release + game files)
node download_game.cjs --port gow --out build/inputs/gow

# 2. loader (needs devkitPro: DEVKITPRO=/opt/devkitpro)
make -C loader RELEASE=1 -j

# 3. NSP (Windows with NXPortingKit's hacbrewpack.exe + prod.keys)
node build_nsp.cjs --port gow --input build/inputs/gow --loader loader --keys prod.keys \
     --kit /path/to/kit --work work/gow --out out/gow

# 4. publish
SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=... \
node publish_port.cjs --port gow --package "out/gow/God of War Collection [0177110E474F5700][v1.4].nsp" --out publish/gow
```
