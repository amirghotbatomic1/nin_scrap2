# Grand Theft Auto V — Switch port pipeline (gtav-nx, SD package + forwarder NSP)

Builds an SD-card package of the native Nintendo Switch port of **Grand Theft Auto V** (Xbox 360,
Title Update 27, statically recompiled to ARM64 with ReXGlue and drawn with Renut on deko3d) from
your own game files with the upstream one-command build of
[LoLrD/gtav-nx](https://github.com/LoLrD/gtav-nx), and publishes it the same way `sync_gow_port.yml` /
`sync_games.cjs` do: IGN metadata, password-protected archive parts on the direct host, and the game
page on the site.

Workflow: `../.github/workflows/sync_gtav_port.yml` → **Actions ▸ 🎮 Grand Theft Auto V Switch Port ▸ Run workflow**

**Not a full NSP.** The game is a homebrew NRO that runs from the Homebrew Menu and reads its data
from the SD card (`switch/gtav-nx/data/`). A packed NSP that holds the game data (like Donkey Kong
Bananza via Ounce2NX) is not possible: gtav-nx is not an Ounce2NX profile, its data comes from the
Xbox 360 discs, and the upstream project forbids distributing builds/NSPs with the game inside. The
only NSP here is the small **forwarder icon** the upstream repo makes: its `ExeFS` starts the NRO
from the SD card and gives the game the fourth CPU core.

## How the package works

```
Grand_Theft_Auto_V_Nintendo_Switch_Port.zip
switch/gtav-nx/gtav-nx.nro          the game's program (built by build.sh)
switch/gtav-nx/deko3d_shaders.bin   its shader cache
switch/gtav-nx/data/                game/, update/, user/ packed with zstd (build.sh --pack)
switch/gtav-nx/dlc/                 DLC packages from the download (optional)
gtav-nx.nsp                         HOME menu icon, starts the NRO (needs Atmosphère + sigpatches)
```

Extract `switch/` to the root of the SD card, start the game from the Homebrew Menu (**hold R while
starting a game** — title takeover, not the album: the album gives a homebrew far less memory), or
install `gtav-nx.nsp` (DBI/Sphaira, needs sigpatches) to start it from its own HOME icon.
Title ID of the forwarder: `0100475441560000`.

## Where the game files come from

`ports.json` prefills the archive.org copy of GTA V Xbox 360 + TU27 + DLCs (XEX layout, no ISO):

- **Game + Install parts + TU27 + DLCs:** `https://archive.org/details/gtav-x360`
  (`GTA V + DLCs.zip`, 16.2 GB) — holds the Play disc files (`default.xex`, `common.rpf`,
  `xbox360a.rpf`, `xbox360b.rpf`, `audio_rel.rpf`, `sfx/`), the Install disc's four STFS packages
  (`545408A700000000..003`), Title Update 27 (`tu00000009_00000000`) and the DLC packages.
- **Title Update 27 alone:** `https://archive.org/details/XBOX360_GTAV_TU` →
  `GTA V TUs/TU27/tu00000009_00000000`.

The download is an unpacked XEX layout, not disc ISOs, so `download_game.cjs` assembles exactly the
`gtav-data` folder `build.sh` expects (`docs/building-gtav.md`, "The game folder by hand"):

```
data/game/     default.xex, default.xexp, common.rpf, xbox360a/b.rpf, audio_rel.rpf, sfx/...
data/update/   update.rpf (56,389,632 bytes, checked)
data/user/0000000000000000/545408A7/00000002/545408A70000000N/partN.rpf  (N = 0..3)
data/../dlc/   the DLC packages (copied to switch/gtav-nx/dlc/)
```

The four Install packages and TU27 are unpacked with `tools/stfs_extract.py` from gtav-nx (fetched
once from upstream). The other archive.org GTA V items (`gtav-update-dlc.-7z`, the G-O-D dumps) are
GOD/XEX conversions that `build.sh` refuses: it needs plain ISOs, or this XEX folder layout.

## Inputs (all optional — a plain local run needs no input at all)

| Input | What it is |
|---|---|
| `game_url` | Game files link, prefilled with `https://archive.org/download/gtav-x360/GTA%20V%20%2B%20DLCs.zip`. Replace it with your own link (zip/folder, Drive, MEGA, or two disc ISOs + TU27) or **clear it to skip**. The pipeline ships no game data. |
| `repo_url` | Optional local path/URL of a `gtav-nx` checkout (default: upstream is cloned into the work folder). |
| `keys_url` | `prod.keys` link for the forwarder NSP. Prefilled with the site's keys link `https://ninten2.ir/emulators/switch-firmware-keys/download/22`. Only used when `--keys` and the `PROD_KEYS` / `PROD_KEYS_B64` secrets are empty. |
| `site_url` | Optional: the existing page on the site whose download links should be replaced (e.g. `https://ninten2.ir/downloads/grand-theft-auto-v`). Without it a new game goes to the AI writer (`ready_for_ai`). |
| `platform` | `Nintendo Switch` (default), `Homebrew` or `Nintendo Switch 2` — decides the upload folder. |
| `force_reupload` | Upload the archive parts again instead of reusing identical files on the cloud. |

## Secrets

`SITE_URL`, `SYNC_API_TOKEN`, `HOST_UPLOAD_URL`, `HOST_UPLOAD_TOKEN`, `ZIP_PASSWORD` (same as
`sync_gow_port.yml`).

`PROD_KEYS` (the text of your `prod.keys`) or `PROD_KEYS_B64` (its base64) is **optional**: when it is
empty the build step downloads `prod_keys_22.5.zip` from `keys_url` and writes `prod.keys` from it
(the same keys link as `shank-ports/fetch_keys.cjs`). Only `header_key` and
`key_area_key_application_00` are used by the forwarder; key material is never printed.

## What each job does

1. **prepare** (ubuntu) — `download_game.cjs`:
   - downloads the game archive (aria2c parallel ranges on archive.org when installed, otherwise the
     script's own parallel ranges), extracts it and finds the Play disc files, the four Install
     packages, TU27 and the DLCs,
   - unpacks the STFS packages with `stfs_extract.py`: `partN.rpf` into `user/...`, `default.xexp`
     into `game/` and `update.rpf` into `update/` (size checked against 56,389,632 bytes),
   - verifies the full `game/update/user` file list and writes `input.json`.
2. **build** (needs Docker, 16 GB RAM, ~50 GB free disk) — `build_package.cjs`:
   - clones `LoLrD/gtav-nx` (shallow) or uses `--repo`,
   - runs `bash build.sh "<data>"` — upstream does everything: Docker image `gtav-nx-build`, unpack,
     codegen, shaders, NRO (`app/out/switch-release/renut.nro`), shader cache, zstd archive pack.
     First run takes 1 to 3 hours and resumes from where it stopped,
   - runs `docker run ... gtav-nx-build forwarder` with `prod.keys` → `out/sd/gtav-nx.nsp`,
   - stages `switch/gtav-nx/` + `gtav-nx.nsp` and stores them in
     `Grand_Theft_Auto_V_Nintendo_Switch_Port.zip` (`built.json`).
3. **publish** (ubuntu) — `publish_port.cjs` (same as `gow-ports/publish_port.cjs`):
   - scrapes IGN (`/games/grand-theft-auto-v`) for summary, developer, publisher, release date,
     genres, cover and trailer; curated values from `ports.json` are the fallback,
   - packs the ZIP into password-protected 2 GB RAR parts (`.partN.rar`),
   - uploads them to `Nintendo_Switch/Grand_Theft_Auto_V/Base_Game/`,
   - sends everything to `POST /api/v1/games/queue/complete`.

> **Disk on CI:** every job starts with `jlumbroso/free-disk-space` (same as `sync_games.yml`), which
> frees the runner to about 70 GB. prepare peaks at about 51 GB (16 GB archive + 34 GB extracted +
> 17 GB assembled data), and build needs the 17 GB input + Docker image/volume + 17 GB output.
> If the runner runs out of disk, run the steps on your own Mac/Linux machine (upstream tests on
> macOS Apple silicon) and use the local commands below.

## Running steps locally

```bash
cd gtav-ports

# 1. inputs: download from archive.org (or --url "<link>" / --file <archive> / --skip)
node download_game.cjs --port gtav --out build/inputs/gtav

# 2. build the port + forwarder NSP + ZIP (Docker needs 16 GB RAM and ~50 GB free)
node build_package.cjs --port gtav --input build/inputs/gtav --work work/gtav --out out/gtav \
     --keys prod.keys            # or leave --keys out to fetch keys_url; --no-forwarder skips the NSP

# 3. publish (metadata + cloud + site)
SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=... \
node publish_port.cjs --port gtav --package "out/gtav/Grand_Theft_Auto_V_Nintendo_Switch_Port.zip" \
     --out publish/gtav
```

Useful flags: `--jobs 2` (fewer parallel compile jobs when the machine runs out of memory),
`--repo /path/to/gtav-nx` (use an existing checkout and its cached Docker volume), `--no-forwarder`
(ZIP without the NSP).

After a new upstream version: `git -C work/gtav/gtav-nx pull` and run step 2 again; the same
commands resume and rebuild only what changed. The Docker volume `gtav-nx-work` (~8 GB, 23 GB after
unpacking) can be removed with `docker volume rm gtav-nx-work`.

## Notes

- **Edition:** upstream was made with one edition of the Play disc (`default.xex` signature
  `0cb59049…`). Another edition makes `build.sh` print a warning; it does not stop the build.
- **DLC:** DLC packages go to `switch/gtav-nx/dlc/`; the Collector's Edition content (weapons, cars,
  Blimp) shows up in Story Mode.
- **Voice/audio mods:** `.xmop` files go next to the archive they replace in
  `switch/gtav-nx/data/game/sfx/` (see gtav-nx README, "Voice and sound mods").
- **Legal:** only use dumps of games you own, on a console you own. The ZIP holds game data from your
  discs: do not share it. Never put `prod.keys`, game files or builds with game code in a repository.
- Port settings (repo, archive.org links, title ID, metadata fallbacks, IGN slug) live in `ports.json`.
Generic helpers (downloads, archive extraction, keys helpers, site API) are reused from `../shank-ports`.
