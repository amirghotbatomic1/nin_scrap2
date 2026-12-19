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
2. **build** (windows) — `build_nsp.cjs` repeats what NX Porting Kit does, without the GUI
   (`ports/shank1/port.json` of `zhtipu/nx-porting-kit`):
   - downloads the port's installer repo (`zhtipu/shankX-nx-installer`) and its NRO + `nsp-loader.zip`
     from the port's release,
   - runs `node test/package_node.mjs` (the same code the installer page runs in the browser) to make
     `game_root.nxpack`, the deko3d shaders and the port's NRO from your files,
   - gets `prod.keys` from the Secret, or from the site page when the Secret is empty,
   - writes `control.nacp` (from `resources/nacp_template.bin`) and the 256×256 JPEG icon,
   - packs the NSP with the `hacBrewPack` bundled in `NXPortingKit.zip`.
   Title IDs: Shank `0177110EA0DF0000` (v1.0.2), Shank 2 `0177110EA0DC0000` (v1.0.1).
3. **publish** (ubuntu) — `publish_port.cjs`:
   - scrapes IGN (`/games/shank`, `/games/shank-2`) for summary, developer, publisher, release date,
     genres, cover and the trailer (best-quality MP4 from the game's first IGN video); Steam's public
     API fills in the 1920×1080 screenshots (IGN's own gallery is drawn in the browser and has no
     server-rendered list, so it cannot be scraped),
   - packs the NSP into password-protected 950 MB RAR parts (`.partN.rar`),
   - uploads them to AbreHamrahi: `Nintendo_Switch/<Game>/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete` (new games → `ready_for_ai`).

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
