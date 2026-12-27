# Donkey Kong Bananza — Switch port pipeline (NSP via Ounce2NX)

One GitHub Actions workflow builds an installable **NSP** of **Donkey Kong Bananza** (Switch 2)
that runs natively on a Switch 1 through [traumzip/Ounce2NX](https://github.com/traumzip/Ounce2NX),
and publishes it the same way `sync_gow_port.yml` / `sync_games.cjs` do: IGN metadata,
password-protected archive parts on the direct host, and the game page on the site.

Workflow: `../.github/workflows/sync_bananza_port.yml` → **Actions ▸ 🎮 Donkey Kong Bananza Switch Port ▸ Run workflow**

Ounce2NX runs a Switch 2 game's own code on the Switch 1 (it fills in what the Switch 1 misses and
translates the game's shaders for its GPU). Each game gets its own installable NSP. The game data
comes from the user's **own dump** of Donkey Kong Bananza update **3.2.0** (`458752`): its `exefs`
and `romfs` folders (plus `dlc/` if present), or a `.nup` file.

## How the NSP works

The NSP is Ounce2NX's **packed title** for the `bananza` profile:

```
NSP  (title ID 01001CD475D56000, v3.2.0, name "Donkey Kong Bananza")
├── ExeFS  main + main.npdm     Ounce2NX runtime (o2n-game.nso), booting straight into the game
└── RomFS  ounce2nx/
           game/                the game's folder as on the SD card: game.ini, exefs, romfs
                                (romfs.o2n-pack, movies and menu pictures inside), DLC,
                                shader pack (shaders.pack + parts + shaders.gsfold + ...)
           Ounce2NX.nro         the settings app (homebrew menu)
           packed.ini           folder, title ID, stamp
```

- Install the NSP with DBI / Goldleaf / Tinfoil on Atmosphère with sigpatches.
- The game needs **overclocking** and Switch 1 firmware **23.5.0+** (Ounce2NX marks it
  Experimental). Game settings (resolution, frame generation, texture size, ...) are changed per
  game in the **Ounce2NX** app from the homebrew menu.
- Without the shader pack the game starts but draws nothing, so the build job always builds the
  shader pack from your dump.
- The dump must be update 3.2.0 (`458752`): the profile's `module_id` (`main e25c90c1...`) is
  checked before anything is built, and another update is refused.

## Inputs (all optional except the dump link)

| Input | What it is |
|---|---|
| `game_url` | **Your own dump** link: a zip/rar/7z/tar holding `exefs` and `romfs` (e.g. `updates/458752/exefs`, `updates/458752/romfs`, optional `dlc/`), or a `.nup` file. A RAR or split RAR is extracted with `unrar`; for a split set use the `…part1.rar` link and the other parts are downloaded from the same pattern. The link is not prefilled (the pipeline ships no game data). Clear it to skip. |
| `site_url` | Optional: the existing page on the site whose download links should be replaced (e.g. `https://ninten2.ir/downloads/donkey-kong-bananza`). Without it a new game goes to the AI writer (`ready_for_ai`). |
| `prod_keys_url` | Prefilled with the site's keys link `https://ninten2.ir/emulators/switch-firmware-keys/download/22`. Only used when the `PROD_KEYS` / `PROD_KEYS_B64` secret is not set. |
| `platform` | `Nintendo Switch` (default), `Homebrew` or `Nintendo Switch 2` — decides the upload folder (`Nintendo_Switch/…`, `Homebrew/…`). |
| `force_reupload` | Upload the archive parts again instead of reusing identical files already on the cloud. |

The Ounce2NX release (source + Linux toolkit) is prefilled in `ports.json`:
`traumzip/Ounce2NX` tag `v0.1.7.1`, toolkit `ounce2nx-toolkit-linux-x86_64.zip` (runtime, settings
app, `hacbrewpack`, `npdmtool`, `nacptool`, `o2n-uam`, the shader translator, `ffmpeg` and
`o2n-astc`). The build needs no devkitPro and no .NET: the toolkit holds the prebuilt tools.

## Secrets

`SITE_URL`, `SYNC_API_TOKEN`, `HOST_UPLOAD_URL`, `HOST_UPLOAD_TOKEN`, `ZIP_PASSWORD` (same as
`sync_shank_ports.yml`).

`PROD_KEYS` (the text of your `prod.keys`) or `PROD_KEYS_B64` (its base64) is **optional**: when the
secret is empty the build job runs `../shank-ports/fetch_keys.cjs`, which downloads
`prod_keys_22.5.zip` from the site page and writes `prod.keys` from it. The keyset is only used by
`hacbrewpack` to pack the title.

## What each job does

1. **prepare** (ubuntu) — `download_game.cjs`:
   - downloads the Ounce2NX source at tag `v0.1.7.1` and its Linux toolkit, extracts both,
   - downloads your dump (Google Drive, MEGA or any direct HTTPS link), extracts the archive
     (zip/7z/tar, and RAR with `unrar`, including nested archives), and
     finds the folder with `exefs` (`main` + `main.npdm`) and its `romfs` beside it; a dump folder
     that is not `updates/458752/` is placed there; `dlc/` comes along; a `.nup` file is kept for
     the build job,
   - writes `input.json`.
2. **build** (ubuntu-22.04) — `build_nsp.cjs`:
   - unpacks the Ounce2NX checkout and copies the toolkit into `build/` and `external/`,
   - places the dump as `updates/458752/` (a `.nup` is extracted with `tools/host/o2n_nup.py`),
     checks the update with the profile's `module_id`,
   - makes the extractor's Python (`tools/shaders/requirements.txt`),
   - **shader pack**: `tools/shaders/o2n_shextract.py` + `tools/shaders/o2n_shbuild.py` with the
     `bananza` profile (custom shaders, host answers and trimmed shaders from the profile),
   - **movie pack** (optional): `tools/host/o2n_movies.py` (1280x720, 30 fps),
   - **menu pictures** (optional): `tools/host/o2n_pictures.py` with the profile's `picture_files`
     and `picture_table` (`picture_pack = on` in the `bananza` profile),
   - writes `games/bananza/local.ini` with the dump, the packs and the DLC,
   - runs `python3 -I scripts/pack-game.py pack games/bananza` with `O2N_KEYS` — the packed title
     NSP `Donkey Kong Bananza.nsp`, renamed to
     `Donkey Kong Bananza [01001CD475D56000][v3.2.0].nsp`.
3. **publish** (ubuntu) — `publish_port.cjs`:
   - scrapes IGN (`/games/donkey-kong-bananza`) for summary, developer, publisher, release date,
     genres, cover and trailer; curated values from `ports.json` are the fallback. Steam is skipped
     (`steamQuery` is empty);
   - packs the NSP into password-protected 950 MB RAR parts (`.partN.rar`),
   - uploads them to `Nintendo_Switch/Donkey_Kong_Bananza/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete`.

Port settings (Ounce2NX tag and links, dump update, title ID, metadata fallbacks, IGN slug) live in
`ports.json`. Generic helpers (downloads, archive extraction, site API) are reused from
`../shank-ports`; the publish step is the same as `../gow-ports/publish_port.cjs`.

## Notes

- **Disk and time:** the packed title holds the game's data (about 9 GB for 3.2.0 plus about 1 GB
  of DLC), so the build job needs room for the dump, the pack work folders and hacBrewPack's copies.
  The shader pack build is the long step (it compiles every shader the game uses).
- **Movie pack:** if `o2n_movies.py` finds no movie to re-encode or fails, the build continues
  without it (the game still runs).
- **Menu pictures:** if `o2n_pictures.py` fails, the build continues without `pictures.pack` (the
  menus use more memory).
- **Legal:** only use dumps of games you own, on a console you own. The NSP holds game data: do
  not share it with anyone else.

## Running steps locally

```bash
cd scripts/youtube-downloader/bananza-ports

# 1. inputs (Ounce2NX source + toolkit + your dump)
node download_game.cjs --port bananza --url "<your dump link>" --out build/inputs/bananza
#    or: --file /path/to/dump.zip   /   --file /path/to/game.nup

# 2. build the NSP (Linux; needs python3-venv, unzip/zip, 7z and prod.keys)
node build_nsp.cjs --port bananza --input build/inputs/bananza --keys prod.keys \
     --work work/bananza --out out/bananza

# 3. publish (metadata + cloud + site page)
SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=... \
node publish_port.cjs --port bananza --package "out/bananza/Donkey Kong Bananza [01001CD475D56000][v3.2.0].nsp" --out publish/bananza
```
