# Shank 1 & Shank 2 — Switch port pipeline

One GitHub Actions workflow builds the native Nintendo Switch ports of **Shank** and **Shank 2**
(zhtipu's NX Porting Kit recompilations) from your own Xbox 360 game files and publishes them the
same way `sync_games.cjs` does: IGN metadata, password-protected archive parts on AbreHamrahi Cloud,
and the game page on the site.

Workflow: `../.github/workflows/sync_shank_ports.yml` → **Actions ▸ 🎮 Shank 1 & 2 Switch Ports ▸ Run workflow**

## Inputs (all optional — pressing Run workflow is enough)

The two game-file links are prefilled from `ports.json` with the archive.org copies of the Xbox 360
Xbox Live Arcade packages (the ones that hold `Content/0000000000000000/58410A62/000D0000/` and
`…/5841120C/000D0000/`):

- Shank: `https://archive.org/download/shank-xbla-xblaplus/Shank_XBLA_XBOX360-XBLAplus.rar` (1.91 GB)
- Shank 2: `https://archive.org/download/shank-2-xbla-xblaplus/Shank_2_XBLA_XBOX360-XBLAplus.tar` (1.25 GB)

| Input | What it is |
|---|---|
| `shank1_url` | Already filled with the Shank link above. Replace it with your own link (package/zip, Drive, MEGA) or **clear it to skip Shank 1**. |
| `shank2_url` | Already filled with the Shank 2 link above. Clear it to skip Shank 2. |
| `shank1_site_url` / `shank2_site_url` | Optional: the existing page on the site whose download links should be replaced (e.g. `https://ninten2.ir/downloads/shank`). Without it a new game goes to the AI writer (`ready_for_ai`). |
| `prod_keys_url` | Prefilled with the site's own keys link `https://ninten2.ir/emulators/switch-firmware-keys/download/22` (`prod_keys_22.5.zip`). Only used when the `PROD_KEYS` secret is not set. |
| `platform` | `Nintendo Switch` (default), `Homebrew` or `Nintendo Switch 2` — decides the AbreHamrahi folder (`Nintendo_Switch/…`, `Homebrew/…`). |
| `force_reupload` | Upload the archive parts again instead of reusing identical files already on the cloud. |

## Secrets

`SITE_URL`, `SYNC_API_TOKEN`, `ABREHAMRAHI_REFRESH_TOKEN`, `ZIP_PASSWORD` (same as `sync_games.yml`).

`PROD_KEYS` (the text of your `prod.keys`) or `PROD_KEYS_B64` (its base64) is **optional**: when the
secret is empty the build job runs `fetch_keys.cjs`, which downloads `prod_keys_22.5.zip` from the
site page (`prod_keys_url`, 231 keys, 14.6 KB) and writes `prod.keys` from it. Key material is never
printed in the log.

## What each job does

1. **prepare** (ubuntu) — `download_game.cjs` fetches the link (Google Drive via `gdown` or the
   `uc?export=download` endpoint, MEGA via `megadl`, anything else over HTTPS), extracts an archive
   if needed and finds what the port installer wants: a folder with `default.xex` or the STFS
   content package (it checks the `CON `/`LIVE`/`PIRS` header). Result: `input.json`.
   - **speed:** archive.org is slow per connection, so the download is split into parallel ranges —
     `aria2c` with 32 connections when it is installed, otherwise the script's own parallel ranges.
   - **nested archives:** the archive.org XBLAplus RAR is a RAR holding the scene multi-part RAR set
     (`xp-shank.rar` + `xp-shank.r00…r36`), so inner archives are extracted as well (multi-part sets,
     zip/7z/tar) and the archive files are deleted afterwards to free the runner's disk.
   - **mirrors:** `ports.json` lists two sources per game (`downloadUrls`); if one fails the next one
     is tried.
   - **archive by content:** the archive type is also read from the file's first bytes, so a `.tar`
     that arrives without its extension (`.bin`) is still extracted.
2. **build** (windows) — `build_nsp.cjs` repeats what NX Porting Kit does, without the GUI
   (`ports/shank1/port.json` of `zhtipu/nx-porting-kit`):
   - downloads the port's installer repo (`zhtipu/shankX-nx-installer`) and its NRO + `nsp-loader.zip`
     from the port's release,
   - runs `node test/package_node.mjs` (the same code the installer page runs in the browser) to make
     `game_root.nxpack`, the deko3d shaders and the port's NRO from your files,
   - gets `prod.keys` from the Secret, or from the site page when the Secret is empty,
   - writes `control.nacp` (from `resources/nacp_template.bin`, publisher as in `ports.json`) and
     the 256×256 JPEG icon: the game's own icon with a dark strip at the bottom and the centred
     `ninten2.ir` signature (`brand` in `ports.json`; pass `--no-branding` for the plain icon),
   - packs the NSP with the `hacBrewPack` bundled in `NXPortingKit.zip`.
   Title IDs: Shank `0177110EA0DF0000` (v1.0.2), Shank 2 `0177110EA0DC0000` (v1.0.1).
3. **publish** (ubuntu) — `publish_port.cjs`:
   - scrapes IGN (`/games/shank`, `/games/shank-2`) for summary, developer, publisher, release date,
     genres, cover and the trailer (best-quality MP4 from the game's first IGN video); Steam's public
     API fills in the 1920×1080 screenshots (IGN's own gallery is drawn in the browser and has no
     server-rendered list, so it cannot be scraped),
   - downloads the trailer and the screenshots and stores them on AbreHamrahi in their own folder for
     that game (`Videos/<Game>/` and `Screenshots/<Game>/`), so each game keeps its own media and
     the page plays our own trailer (`local_trailer_url`) instead of an IGN link,
   - packs the NSP into password-protected 950 MB RAR parts (`.partN.rar`),
   - uploads them to AbreHamrahi: `Nintendo_Switch/<Game>/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete` (new games → `ready_for_ai`).

## Where the game files come from

`ports.json` points at the archive.org copies of the Xbox Live Arcade packages (`58410A62` / `5841120C`)
— the only source that works without a browser or a Cloudflare check. Other sites that have the same
two XBLA packages, if archive.org is slow for you:

- Vimm's Lair (Xbox 360 Digital): `https://vimm.net/vault/?p=list&q=shank` → *Shank* (XBLA) and
  *Shank 2* (XBLA) — fast, but the page has a "Checking if you are human" step, so it is manual.
- romsfun: `https://romsfun.com/roms/xbox-360/shank.html` and `…/shank-2-2.html` — No-Intro (XBLA)
  1.78 G / 1.17 G, needs sign-in.
- retrovault.ch: `https://retrovault.ch/rom/shank-c33` and `…/shank-2-c33`.

## Running a step locally

```bash
cd scripts/youtube-downloader/shank-ports

# 1. download the game files (no --url -> the default archive.org link of ports.json)
node download_game.cjs --port shank1 --out build/inputs/shank1
#    or with your own link / to skip:  --url "<link>"  /  --skip

# 2. build the NSP (Windows; needs prod.keys and the extracted NXPortingKit folder)
node build_nsp.cjs --port shank1 --input build/inputs/shank1/<input> --keys prod.keys \
     --kit /path/to/NXPortingKit --work work/shank1 --out out/shank1

# 3. publish (metadata + cloud + site)
SITE_URL=... SYNC_API_TOKEN=... ABREHAMRAHI_REFRESH_TOKEN=... ZIP_PASSWORD=... \
node publish_port.cjs --port shank1 --nsp "out/shank1/Shank [0177110EA0DF0000][v1.0.2].nsp" --out publish/shank1
```

Port settings (repos, tags, title IDs, icon, IGN slug) live in `ports.json`.
