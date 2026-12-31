#!/usr/bin/env bash
#
# One-shot Zelda: Ocarina of Time (sthifen/Oot-GonDog, Ounce2NX) Switch port pipeline for an Ubuntu server.
# Does everything the GitHub workflow (sync_oot_port.yml) does:
#   1. installs the needed tools (devkitPro packages, .NET 10 SDK, meson/ninja/bison/flex/mako,
#      numpy, libzstd, Mesa EGL, astcenc, ffmpeg, zip/7z/rar, Node.js 20)
#   2. downloads the Oot-GonDog source (tag from ports.json) and your own Switch 2 dump of
#      Zelda: Ocarina of Time (update 131072)
#   3. builds the runtime + settings app, shader tools, hacBrewPack, the shader pack (+ prekey),
#      the RomFS image (~18 GiB), the optional movie pack, game.ini, the branded home-screen icon
#      and the title NSP (needs prod.keys), then zips the SD-card tree
#   4. publishes the SD-card package ZIP: protected archive parts (2 GB each), upload, site page
#
# Publish settings: export them in the shell (export KEY=value), or put them in oot.env
# next to this script. Exported variables win:
#   export SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=...
# Optional exported settings: GAME_URL, GAME_FILE, PORT_URL, PORT_FILE, SITE_PAGE_URL, PLATFORM,
#   PART_SIZE_MB, FORCE_REUPLOAD, WORK_ROOT, JOBS, MEM_GIB, SKIP_MOVIES, SKIP_GONDG, SKIP_SHADERS,
#   SKIP_ROMFS, FORCE_SHADERS, NO_BRANDING, KEEP_WORK,
#   PROD_KEYS, PROD_KEYS_B64, PROD_KEYS_PATH, PROD_KEYS_URL.
#
# Usage:
#   ./run_on_server.sh --url "<dump link>"           # download + build + publish
#   ./run_on_server.sh --file /path/to/dump.zip      # local dump file or folder
#   ./run_on_server.sh --file /path/to/dump --skip-publish   # download + build only
#   ./run_on_server.sh --skip-prepare --skip-build   # publish the existing out/oot
#   ./run_on_server.sh --help
#
set -euo pipefail
trap 'rc=$?; if [ $rc -ne 0 ]; then echo "❌ Script stopped (exit $rc)"; fi' EXIT

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PORT="oot"
GAME_URL="${GAME_URL:-}"
GAME_FILE="${GAME_FILE:-}"
ARCHIVE_PASSWORD="${ARCHIVE_PASSWORD:-}"
export ARCHIVE_PASSWORD
PORT_URL="${PORT_URL:-}"
PORT_FILE="${PORT_FILE:-}"
SITE_PAGE_URL="${SITE_PAGE_URL:-${TARGET_SITE_URL:-}}"
PLATFORM="${PLATFORM:-Homebrew}"
PART_SIZE_MB="${PART_SIZE_MB:-2048}"
FORCE_REUPLOAD="${FORCE_REUPLOAD:-false}"
WORK_ROOT="${WORK_ROOT:-$SCRIPT_DIR}"
KEYS_PATH="${KEY_FILE:-${PROD_KEYS_PATH:-}}"
PROD_KEYS_URL="${PROD_KEYS_URL:-https://ninten2.ir/emulators/switch-firmware-keys/download/22}"
JOBS="${JOBS:-}"
MEM_GIB="${MEM_GIB:-}"
SKIP_MOVIES="${SKIP_MOVIES:-false}"
SKIP_GONDG="${SKIP_GONDG:-false}"
SKIP_SHADERS="${SKIP_SHADERS:-false}"
SKIP_ROMFS="${SKIP_ROMFS:-false}"
FORCE_SHADERS="${FORCE_SHADERS:-false}"
NO_BRANDING="${NO_BRANDING:-false}"
KEEP_WORK="${KEEP_WORK:-false}"
DO_PREPARE=1
DO_BUILD=1
DO_PUBLISH=1
INSTALL_DEPS=1
DO_CLEAN=1
CLEAN_RESULT=0

usage() {
    cat <<'EOF'
Zelda: Ocarina of Time Switch port (sthifen/Oot-GonDog, Ounce2NX) — one-shot script for Ubuntu.

Options:
  --url <link>            Your own Switch 2 dump link (zip/rar/7z/tar or folder with
                          updates/131072/exefs + romfs, or exefs + romfs side by side, or a .nup;
                          direct, Drive or MEGA).
  --file <path>           Local dump folder, archive or .nup file (instead of --url).
  --port-url <link>       Oot-GonDog source link (default: the tag from ports.json).
  --port-file <path>      Local Oot-GonDog source archive or folder (instead of --port-url).
  --keys <file>           prod.keys file for the title NSP (instead of PROD_KEYS /
                          PROD_KEYS_B64 / the site link).
  --archive-password <pw> Password for a password-protected dump archive (or set
                          ARCHIVE_PASSWORD).
  --prod-keys-url <url>   Keys link used when no keys env is set (default: the site keys page).
  --site-url <url>        Existing site page whose download links should be replaced.
  --platform <name>       Homebrew (default), "Nintendo Switch" or "Nintendo Switch 2".
  --part-size-mb <N>      Archive part size for the upload (default 2048).
  --force                 Upload the archive parts again (ignore identical files on the cloud).
  --jobs <N>              Parallel build jobs (default: every CPU thread).
  --mem-gib <N>           Memory for the shader compiles (o2n_shbuild.py --mem-gib).
  --skip-shaders          Do not build/use the shader pack.
  --force-shaders         Build the shader pack again even if shaders.pack exists.
  --skip-romfs            Do not prepare/copy the RomFS image (small test package).
  --skip-movies           Do not build the movie pack (no ffmpeg re-encode).
  --skip-gondog           Do not fetch gondog.nro from the latest upstream release.
  --no-branding           Do not draw the ninten2.ir brand bar on the home-screen icon.
  --keep-work             Keep the RomFS image and other intermediates after the zip is made.
  --clean                 Remove the old work folders before building (no resume).
  --work-root <dir>       Where build/, work/, out/, publish/, tools/ and prod.keys go
                          (default: this folder).
  --skip-prepare          Skip the download step (use the existing build/inputs/oot).
  --skip-build            Skip the build step (use the existing out/oot).
  --skip-publish          Skip the upload + site step.
  --no-install            Do not install missing packages (only check them).
  --no-clean              Do not free disk space before the run (skip the /tmp cleanup).
  -h, --help              Show this help.

Publish settings (export them, or put them in oot.env next to this script; exports win):
  SITE_URL, SYNC_API_TOKEN, HOST_UPLOAD_URL, HOST_UPLOAD_TOKEN, ZIP_PASSWORD
Keys (needed for the title NSP):
  PROD_KEYS, PROD_KEYS_B64, PROD_KEYS_PATH, PROD_KEYS_URL
Other exported settings:
  GAME_URL, GAME_FILE, PORT_URL, PORT_FILE, SITE_PAGE_URL, PLATFORM, PART_SIZE_MB,
  FORCE_REUPLOAD, WORK_ROOT, JOBS, MEM_GIB, SKIP_MOVIES, SKIP_GONDG, SKIP_SHADERS,
  SKIP_ROMFS, FORCE_SHADERS, NO_BRANDING, KEEP_WORK
EOF
}

# Load oot.env (KEY=VALUE lines). Variables already set in the environment win.
load_env_file() {
    local file="$1" line key val
    while IFS= read -r line || [ -n "$line" ]; do
        line="${line%$'\r'}"
        [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
        [[ "$line" != *=* ]] && continue
        key="${line%%=*}"
        val="${line#*=}"
        key="${key//[[:space:]]/}"
        key="${key#export}"
        key="${key//[[:space:]]/}"
        val="${val%\"}"; val="${val#\"}"
        val="${val%\'}"; val="${val#\'}"
        if [ -z "${!key:-}" ]; then
            export "$key=$val"
        fi
    done < "$file"
}

if [ -f "$SCRIPT_DIR/oot.env" ]; then
    load_env_file "$SCRIPT_DIR/oot.env"
    echo "📄 Loaded $SCRIPT_DIR/oot.env"
    PLATFORM="${PLATFORM:-Homebrew}"
    PART_SIZE_MB="${PART_SIZE_MB:-2048}"
    FORCE_REUPLOAD="${FORCE_REUPLOAD:-false}"
    WORK_ROOT="${WORK_ROOT:-$SCRIPT_DIR}"
    KEYS_PATH="${KEY_FILE:-${PROD_KEYS_PATH:-}}"
    PROD_KEYS_URL="${PROD_KEYS_URL:-https://ninten2.ir/emulators/switch-firmware-keys/download/22}"
    JOBS="${JOBS:-}"
    MEM_GIB="${MEM_GIB:-}"
    SKIP_MOVIES="${SKIP_MOVIES:-false}"
    SKIP_GONDG="${SKIP_GONDG:-false}"
    SKIP_SHADERS="${SKIP_SHADERS:-false}"
    SKIP_ROMFS="${SKIP_ROMFS:-false}"
    FORCE_SHADERS="${FORCE_SHADERS:-false}"
    NO_BRANDING="${NO_BRANDING:-false}"
    KEEP_WORK="${KEEP_WORK:-false}"
fi

while [ $# -gt 0 ]; do
    case "$1" in
        --url) GAME_URL="${2:-}"; shift 2 ;;
        --url=*) GAME_URL="${1#*=}"; shift ;;
        --file) GAME_FILE="${2:-}"; shift 2 ;;
        --file=*) GAME_FILE="${1#*=}"; shift ;;
        --archive-password) ARCHIVE_PASSWORD="${2:-}"; shift 2 ;;
        --archive-password=*) ARCHIVE_PASSWORD="${1#*=}"; shift ;;
        --password) ARCHIVE_PASSWORD="${2:-}"; shift 2 ;;
        --password=*) ARCHIVE_PASSWORD="${1#*=}"; shift ;;
        --port-url) PORT_URL="${2:-}"; shift 2 ;;
        --port-url=*) PORT_URL="${1#*=}"; shift ;;
        --port-file) PORT_FILE="${2:-}"; shift 2 ;;
        --port-file=*) PORT_FILE="${1#*=}"; shift ;;
        --keys) KEYS_PATH="${2:-}"; shift 2 ;;
        --keys=*) KEYS_PATH="${1#*=}"; shift ;;
        --prod-keys-url) PROD_KEYS_URL="${2:-}"; shift 2 ;;
        --prod-keys-url=*) PROD_KEYS_URL="${1#*=}"; shift ;;
        --site-url) SITE_PAGE_URL="${2:-}"; shift 2 ;;
        --site-url=*) SITE_PAGE_URL="${1#*=}"; shift ;;
        --platform) PLATFORM="${2:-}"; shift 2 ;;
        --platform=*) PLATFORM="${1#*=}"; shift ;;
        --part-size-mb) PART_SIZE_MB="${2:-}"; shift 2 ;;
        --part-size-mb=*) PART_SIZE_MB="${1#*=}"; shift ;;
        --jobs) JOBS="${2:-}"; shift 2 ;;
        --jobs=*) JOBS="${1#*=}"; shift ;;
        --mem-gib) MEM_GIB="${2:-}"; shift 2 ;;
        --mem-gib=*) MEM_GIB="${1#*=}"; shift ;;
        --skip-shaders) SKIP_SHADERS=true; shift ;;
        --force-shaders) FORCE_SHADERS=true; shift ;;
        --skip-romfs) SKIP_ROMFS=true; shift ;;
        --skip-movies) SKIP_MOVIES=true; shift ;;
        --skip-gondog) SKIP_GONDG=true; shift ;;
        --no-branding) NO_BRANDING=true; shift ;;
        --keep-work) KEEP_WORK=true; shift ;;
        --clean) CLEAN_RESULT=1; shift ;;
        --work-root) WORK_ROOT="${2:-}"; shift 2 ;;
        --work-root=*) WORK_ROOT="${1#*=}"; shift ;;
        --force|--force-reupload) FORCE_REUPLOAD=true; shift ;;
        --skip-prepare) DO_PREPARE=0; shift ;;
        --skip-build) DO_BUILD=0; shift ;;
        --skip-publish) DO_PUBLISH=0; shift ;;
        --no-install) INSTALL_DEPS=0; shift ;;
        --no-clean) DO_CLEAN=0; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "❌ Unknown option: $1"; usage; exit 1 ;;
    esac
done

lower() { printf '%s' "$1" | tr 'A-Z' 'a-z'; }
is_true() { [ "$(lower "$1")" = "true" ]; }

mkdir -p "$SCRIPT_DIR/logs"
LOG_FILE="$SCRIPT_DIR/logs/run-$(date +%Y%m%d-%H%M%S).log"
exec > >(tee -a "$LOG_FILE") 2>&1
echo "📝 Log file: $LOG_FILE"

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
fi

APT_UPDATED=0
apt_install() {
    if [ "$(id -u)" -ne 0 ] && [ -z "$SUDO" ]; then
        echo "⚠️  Cannot install packages ($*): run as root or install sudo."
        return 1
    fi
    if [ "$APT_UPDATED" = 0 ]; then
        DEBIAN_FRONTEND=noninteractive $SUDO apt-get update -y
        APT_UPDATED=1
    fi
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y "$@"
}

DEVKITPRO_DIR="${DEVKITPRO:-/opt/devkitpro}"
DOTNET_DIR="$WORK_ROOT/tools/dotnet"
LOCAL_BIN="$WORK_ROOT/tools/bin"

# devkitPro (devkitA64, libnx, deko3d, uam, switch-glm, switch-tools), like the workflow.
install_devkitpro() {
    if [ -x "$DEVKITPRO_DIR/devkitA64/bin/aarch64-none-elf-gcc" ] && [ -x "$DEVKITPRO_DIR/tools/bin/npdmtool" ] &&
        [ -x "$DEVKITPRO_DIR/tools/bin/uam" ]; then
        echo "    ✅ devkitPro already installed at $DEVKITPRO_DIR"
        return 0
    fi
    echo "▶ Installing devkitPro (devkitA64, libnx, deko3d, uam, switch-glm, switch-tools)"
    if [ "$(id -u)" -ne 0 ] && [ -z "$SUDO" ]; then
        echo "❌ devkitPro is not installed and sudo is not available. Install devkitPro at $DEVKITPRO_DIR and run again."
        return 1
    fi
    command -v wget >/dev/null 2>&1 || apt_install wget ca-certificates
    # Add the devkitPro apt repository ourselves (the upstream installer is not
    # non-interactive: its apt-get calls have no -y and can hang on a prompt).
    if [ ! -f /etc/apt/sources.list.d/devkitpro.list ]; then
        $SUDO mkdir -p /usr/share/keyring
        if [ ! -f /usr/share/keyring/devkitpro-pub.gpg ]; then
            $SUDO wget -q -U "dkp apt" -O /usr/share/keyring/devkitpro-pub.gpg \
                https://apt.devkitpro.org/devkitpro-pub.gpg
        fi
        echo 'deb [signed-by=/usr/share/keyring/devkitpro-pub.gpg] https://apt.devkitpro.org stable main' \
            | $SUDO tee /etc/apt/sources.list.d/devkitpro.list >/dev/null
    fi
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get update -y
    DEBIAN_FRONTEND=noninteractive $SUDO apt-get install -y devkitpro-pacman
    # pacman needs /etc/mtab in some containers (cocoonbox, docker).
    [ -e /etc/mtab ] || $SUDO ln -s /proc/mounts /etc/mtab 2>/dev/null || true
    local dkp_pacman=""
    dkp_pacman="$(command -v dkp-pacman 2>/dev/null || true)"
    [ -n "$dkp_pacman" ] || dkp_pacman="/opt/devkitpro/pacman/bin/dkp-pacman"
    [ -x "$dkp_pacman" ] || { echo "❌ dkp-pacman was not found after the install."; return 1; }
    $SUDO "$dkp_pacman" -Sy --noconfirm --needed devkitA64 libnx deko3d uam switch-glm switch-tools
}

# .NET 10 SDK (the shader translator is built with it) into $WORK_ROOT/tools/dotnet.
install_dotnet() {
    if [ -x "$DOTNET_DIR/dotnet" ] && "$DOTNET_DIR/dotnet" --list-sdks 2>/dev/null | grep -q '^10\.'; then
        echo "    ✅ .NET 10 SDK already installed at $DOTNET_DIR"
        return 0
    fi
    echo "▶ Installing the .NET 10 SDK into $DOTNET_DIR"
    mkdir -p "$DOTNET_DIR"
    curl -fsSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh
    bash /tmp/dotnet-install.sh --channel 10.0 --install-dir "$DOTNET_DIR" --no-path
    [ -x "$DOTNET_DIR/dotnet" ] || { echo "❌ The .NET 10 SDK installation failed."; return 1; }
    export DOTNET_ROOT="$DOTNET_DIR"
    export PATH="$DOTNET_DIR:$PATH"
    "$DOTNET_DIR/dotnet" --version
}

# astcenc (texture diet of the RomFS preparation) into $WORK_ROOT/tools/bin.
install_astcenc() {
    if command -v astcenc >/dev/null 2>&1; then
        echo "    ✅ astcenc already available: $(command -v astcenc)"
        return 0
    fi
    echo "▶ Installing astcenc into $LOCAL_BIN"
    command -v curl >/dev/null 2>&1 && command -v unzip >/dev/null 2>&1 || apt_install curl unzip
    local zip="/tmp/astcenc.zip" dir="/tmp/astcenc-install" bin=""
    mkdir -p "$LOCAL_BIN"
    curl -fsSL -o "$zip" "https://github.com/ARM-software/astc-encoder/releases/download/5.7.1/astcenc-5.7.1-linux-x64.zip"
    rm -rf "$dir" && mkdir -p "$dir"
    unzip -q "$zip" -d "$dir"
    bin="$(find "$dir" -type f -name 'astcenc*' -perm -u+x | head -n 1)"
    [ -n "$bin" ] || bin="$(find "$dir" -type f -name 'astcenc*' | head -n 1)"
    if [ -z "$bin" ]; then
        echo "❌ astcenc was not found in the downloaded archive."
        return 1
    fi
    install -m 755 "$bin" "$LOCAL_BIN/astcenc"
    echo "    ✅ $( "$LOCAL_BIN/astcenc" -version 2>&1 | head -n 1 || true )"
}

install_deps() {
    if [ "$INSTALL_DEPS" != 1 ]; then
        echo "ℹ️  Package installation skipped (--no-install)."
        return 0
    fi
    echo
    echo "▶ Checking and installing the needed tools (apt packages, devkitPro, .NET 10 SDK, astcenc, Node.js 20)"
    if command -v apt-get >/dev/null 2>&1; then
        local need=()
        for pair in "curl:curl" "git:git" "aria2c:aria2" "7z:p7zip-full" "bsdtar:libarchive-tools" "zip:zip" "unzip:unzip" "python3:python3" \
            "make:build-essential" "cmake:cmake" "ninja:ninja-build" "pkg-config:pkg-config" "meson:meson" \
            "bison:bison" "flex:flex" "ffmpeg:ffmpeg"; do
            command -v "${pair%%:*}" >/dev/null 2>&1 || need+=("${pair#*:}")
        done
        # Python modules and libraries the Oot-GonDog build needs (see sync_oot_port.yml).
        python3 -c 'import mako' >/dev/null 2>&1 || need+=(python3-mako)
        python3 -c 'import numpy' >/dev/null 2>&1 || need+=(python3-numpy)
        dpkg -s python3-venv >/dev/null 2>&1 || need+=(python3-venv)
        dpkg -s python3-pip >/dev/null 2>&1 || need+=(python3-pip)
        ldconfig -p 2>/dev/null | grep -q 'libzstd\.so\.1' || need+=(libzstd1)
        ldconfig -p 2>/dev/null | grep -q 'libEGL\.so\.1' || need+=(libegl1)
        dpkg -s libgl1-mesa-dri >/dev/null 2>&1 || need+=(libgl1-mesa-dri)
        dpkg -s libicu-dev >/dev/null 2>&1 || need+=(libicu-dev)
        dpkg -s ca-certificates >/dev/null 2>&1 || need+=(ca-certificates)
        if [ ${#need[@]} -gt 0 ]; then
            apt_install "${need[@]}" || echo "⚠️  Some tools could not be installed: ${need[*]}"
        fi
        if ! command -v unrar >/dev/null 2>&1; then
            # unrar lives in the multiverse component; enable it first.
            if command -v add-apt-repository >/dev/null 2>&1; then
                $SUDO add-apt-repository -y multiverse >/dev/null 2>&1 || true
            fi
            apt_install unrar >/dev/null 2>&1 || apt_install unrar-free >/dev/null 2>&1 ||
                echo "⚠️  No unrar tool could be installed; RAR dump archives may not extract."
        fi
        command -v unrar >/dev/null 2>&1 && echo "    ✅ unrar: $(unrar 2>&1 | head -n 1)" || true
        command -v bsdtar >/dev/null 2>&1 && echo "    ✅ bsdtar: $(bsdtar --version 2>&1 | head -n 1)" || true
        if ! command -v rar >/dev/null 2>&1; then
            apt_install rar >/dev/null 2>&1 || echo "ℹ️  'rar' is not available; publish will use 7z instead."
        fi
        if ! command -v megadl >/dev/null 2>&1; then
            apt_install megatools >/dev/null 2>&1 || echo "ℹ️  megatools is not available; MEGA links will not work."
        fi
        if ! command -v gdown >/dev/null 2>&1; then
            (python3 -m pip install --break-system-packages -q gdown ||
                python3 -m pip install -q gdown ||
                $SUDO pip3 install -q gdown) >/dev/null 2>&1 || true
        fi
        # Python modules needed by tools/host/o2n_nup.py (zstd / LZ4B containers).
        python3 -c 'import zstd' >/dev/null 2>&1 || \
            (python3 -m pip install --break-system-packages -q backports.zstd ||
                python3 -m pip install -q backports.zstd ||
                $SUDO pip3 install -q backports.zstd) >/dev/null 2>&1 || true
        python3 -c 'import lz4' >/dev/null 2>&1 || \
            (python3 -m pip install --break-system-packages -q lz4 ||
                python3 -m pip install -q lz4 ||
                $SUDO pip3 install -q lz4) >/dev/null 2>&1 || true
    else
        echo "⚠️  apt-get was not found: install the build tools yourself (see sync_oot_port.yml)."
    fi

    local major=0
    if command -v node >/dev/null 2>&1; then
        major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    fi
    if [ "${major:-0}" -lt 18 ]; then
        echo "▶ Installing Node.js 20 (Node.js 18 or newer is required)"
        if command -v apt-get >/dev/null 2>&1 && command -v curl >/dev/null 2>&1 && { [ "$(id -u)" -eq 0 ] || [ -n "$SUDO" ]; }; then
            curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO -E bash -
            $SUDO apt-get install -y nodejs
        else
            echo "❌ Node.js 18+ is missing. Install Node.js 20, then run this script again."
            exit 1
        fi
    fi
    if ! command -v node >/dev/null 2>&1; then
        echo "❌ Node.js was not found after the installation step. Install Node.js 20 and run again."
        exit 1
    fi
    echo "    Node $(node -v)"

    mkdir -p "$LOCAL_BIN"
    install_devkitpro
    install_dotnet
    install_astcenc

    export DEVKITPRO="$DEVKITPRO_DIR"
    export DEVKITARM="$DEVKITPRO/devkitARM"
    export DEVKITA64="$DEVKITPRO/devkitA64"
    export DOTNET_ROOT="$DOTNET_DIR"
    export PATH="$LOCAL_BIN:$DOTNET_DIR:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"
}

disk_free_gb() {
    df -Pk "$WORK_ROOT" 2>/dev/null | awk 'NR==2 { printf "%.1f", $4/1048576 }'
}

# Free disk space before the run: /tmp (old files), apt cache, journal, pip cache.
free_space() {
    if [ "$DO_CLEAN" != 1 ]; then
        echo "ℹ️  Disk cleanup skipped (--no-clean)."
        return 0
    fi
    local before after
    before="$(disk_free_gb)"
    echo
    echo "▶ Freeing disk space"

    if [ -d /tmp ]; then
        echo "    🧹 /tmp: files older than 1 hour (system sockets and private dirs are kept)"
        find /tmp -mindepth 1 -maxdepth 1 \
            ! -name 'systemd-private-*' ! -name 'snap-private-tmp' \
            ! -name '.X11-unix' ! -name '.ICE-unix' ! -name '.XIM-unix' ! -name '.font-unix' \
            ! -name '.s.PGSQL.*' ! -name 'ssh-*' ! -name 'astcenc*' ! -name 'install-devkitpro-pacman' \
            -mmin +60 -exec $SUDO rm -rf {} + 2>/dev/null || true
    fi
    if command -v apt-get >/dev/null 2>&1; then
        echo "    🧹 apt package cache"
        $SUDO apt-get clean >/dev/null 2>&1 || true
    fi
    if command -v journalctl >/dev/null 2>&1; then
        echo "    🧹 systemd journal (keeps the last 200 MB)"
        $SUDO journalctl --vacuum-size=200M >/dev/null 2>&1 || true
    fi
    rm -rf "$HOME/.cache/pip" 2>/dev/null || true

    after="$(disk_free_gb)"
    echo "    💾 Free disk: ${before:-(?)} GB -> ${after:-(?)} GB"
}

# Check every setting before the long work starts: missing or invalid values stop the script.
validate_settings() {
    local errors=() warnings=() v shown

    masked() {
        if [ -n "${!1:-}" ]; then echo "set (hidden)"; else echo "NOT SET"; fi
    }

    echo
    echo "▶ Checking the settings"
    echo "    SITE_URL          = ${SITE_URL:-(not set)}"
    echo "    SYNC_API_TOKEN    = $(masked SYNC_API_TOKEN)"
    echo "    HOST_UPLOAD_URL   = ${HOST_UPLOAD_URL:-(not set)}"
    echo "    HOST_UPLOAD_TOKEN = $(masked HOST_UPLOAD_TOKEN)"
    echo "    ZIP_PASSWORD      = $(masked ZIP_PASSWORD)"
    echo "    PROD_KEYS         = $(masked PROD_KEYS)"
    echo "    PROD_KEYS_B64     = $(masked PROD_KEYS_B64)"
    echo "    prod.keys file    = ${KEYS_PATH:-(not set)}"
    echo "    PROD_KEYS_URL     = $PROD_KEYS_URL"
    echo "    PLATFORM          = $PLATFORM"
    echo "    PART_SIZE_MB      = $PART_SIZE_MB"
    echo "    FORCE_REUPLOAD    = $FORCE_REUPLOAD"
    echo "    JOBS              = ${JOBS:-(default)}"
    echo "    MEM_GIB           = ${MEM_GIB:-(default)}"
    echo "    SKIP_SHADERS      = $SKIP_SHADERS"
    echo "    FORCE_SHADERS     = $FORCE_SHADERS"
    echo "    SKIP_ROMFS        = $SKIP_ROMFS"
    echo "    SKIP_MOVIES       = $SKIP_MOVIES"
    echo "    SKIP_GONDG        = $SKIP_GONDG"
    echo "    NO_BRANDING       = $NO_BRANDING"
    echo "    KEEP_WORK         = $KEEP_WORK"
    echo "    WORK_ROOT         = $WORK_ROOT"
    echo "    GAME_URL          = ${GAME_URL:-(not set)}"
    echo "    GAME_FILE         = ${GAME_FILE:-(not set)}"
    echo "    PORT_URL          = ${PORT_URL:-(default from ports.json)}"
    echo "    PORT_FILE         = ${PORT_FILE:-(not set)}"
    echo "    SITE_PAGE_URL     = ${SITE_PAGE_URL:-(not set)}"

    if [ "$DO_PUBLISH" = 1 ]; then
        for v in SITE_URL SYNC_API_TOKEN HOST_UPLOAD_URL HOST_UPLOAD_TOKEN; do
            [ -z "${!v:-}" ] && errors+=("$v is not set (needed for publish; use --skip-publish to skip it)")
        done
        if [ -n "${SITE_URL:-}" ] && ! [[ "$SITE_URL" =~ ^(https?://)?[A-Za-z0-9.-]+([:/][^[:space:]]*)?$ ]]; then
            errors+=("SITE_URL is not a valid URL: $SITE_URL")
        fi
        if [ -n "${HOST_UPLOAD_URL:-}" ] && ! [[ "$HOST_UPLOAD_URL" =~ ^https?://[^[:space:]]+$ ]]; then
            errors+=("HOST_UPLOAD_URL is not a valid http(s) URL: $HOST_UPLOAD_URL")
        fi
        if [ -z "${ZIP_PASSWORD:-}" ]; then
            warnings+=("ZIP_PASSWORD is empty: the archive parts will have no password")
        fi
    fi

    case "$PLATFORM" in
        Homebrew|"Nintendo Switch"|"Nintendo Switch 2") ;;
        *) errors+=("PLATFORM must be Homebrew, \"Nintendo Switch\" or \"Nintendo Switch 2\" (got: $PLATFORM)") ;;
    esac
    [[ "$PART_SIZE_MB" =~ ^[1-9][0-9]*$ ]] || errors+=("PART_SIZE_MB must be a positive number (got: $PART_SIZE_MB)")
    for v in FORCE_REUPLOAD SKIP_MOVIES SKIP_GONDG SKIP_SHADERS SKIP_ROMFS FORCE_SHADERS NO_BRANDING KEEP_WORK; do
        case "$(lower "${!v}")" in
            true|false) ;;
            *) errors+=("$v must be true or false (got: ${!v})") ;;
        esac
    done
    [ -z "$JOBS" ] || [[ "$JOBS" =~ ^[1-9][0-9]*$ ]] || errors+=("JOBS must be a positive number (got: $JOBS)")
    [ -z "$MEM_GIB" ] || [[ "$MEM_GIB" =~ ^[1-9][0-9]*$ ]] || errors+=("MEM_GIB must be a positive number (got: $MEM_GIB)")
    if [ "$DO_PREPARE" = 1 ]; then
        if [ -z "$GAME_URL" ] && [ -z "$GAME_FILE" ]; then
            errors+=("Give your own Switch 2 dump of Zelda: Ocarina of Time: --url \"<link>\" or --file <dump.zip|folder|.nup> (or export GAME_URL / GAME_FILE)")
        fi
    fi
    if [ -n "$GAME_FILE" ] && [ ! -e "$GAME_FILE" ]; then
        errors+=("GAME_FILE does not exist: $GAME_FILE")
    fi
    if [ -n "$GAME_URL" ] && ! [[ "$GAME_URL" =~ ^https?://[^[:space:]]+$ ]]; then
        errors+=("GAME_URL is not a valid http(s) URL: $GAME_URL")
    fi
    if [ -n "$GAME_URL" ] && [ -n "$GAME_FILE" ]; then
        warnings+=("GAME_URL and GAME_FILE are both set: GAME_FILE is used")
    fi
    if [ -n "$PORT_FILE" ] && [ ! -e "$PORT_FILE" ]; then
        errors+=("PORT_FILE does not exist: $PORT_FILE")
    fi
    if [ -n "$PORT_URL" ] && ! [[ "$PORT_URL" =~ ^https?://[^[:space:]]+$ ]]; then
        errors+=("PORT_URL is not a valid http(s) URL: $PORT_URL")
    fi
    if [ -n "$SITE_PAGE_URL" ] && ! [[ "$SITE_PAGE_URL" =~ ^https?://[^[:space:]]+$ ]]; then
        errors+=("SITE_PAGE_URL is not a valid http(s) URL: $SITE_PAGE_URL")
    fi
    if [ -n "$KEYS_PATH" ] && [ ! -s "$KEYS_PATH" ]; then
        errors+=("The prod.keys file does not exist or is empty: $KEYS_PATH")
    fi
    if ! mkdir -p "$WORK_ROOT" 2>/dev/null || [ ! -w "$WORK_ROOT" ]; then
        errors+=("WORK_ROOT is not writable: $WORK_ROOT")
    fi

    for shown in ${warnings[@]+"${warnings[@]}"}; do
        [ -n "$shown" ] && echo "⚠️  $shown"
    done
    if [ ${#errors[@]} -gt 0 ]; then
        for shown in "${errors[@]}"; do
            echo "❌ $shown"
        done
        echo "   Fix the ❌ items above (export them or put them in $SCRIPT_DIR/oot.env), then run again."
        exit 1
    fi
    echo "✅ Settings look good"
}

check_resources() {
    local free_gb ram_gb
    free_gb="$(df -Pk "$WORK_ROOT" | awk 'NR==2 { printf "%.0f", $4/1048576 }')"
    ram_gb="$(awk '/MemTotal/ { printf "%.0f", $2/1048576 }' /proc/meminfo 2>/dev/null || echo 0)"
    echo "💾 Free disk at $WORK_ROOT: ${free_gb} GB | RAM: ${ram_gb} GB"
    if [ "$DO_BUILD" = 1 ]; then
        if [ "${free_gb:-0}" -lt 60 ]; then
            echo "⚠️  The Zelda build needs about 60 GB free: the dump (10-20 GB), the RomFS image (about 18 GiB) and the stored zip (about 18 GiB). Free some space or use another --work-root."
        fi
        if [ "${ram_gb:-0}" -lt 8 ]; then
            echo "⚠️  The shader compiles need several GB of RAM (8 GB or more is safer; use --jobs / --mem-gib to lower it)."
        fi
    fi
}

# Quick reachability check for the services the steps use (a warning only, no stop).
check_network() {
    command -v curl >/dev/null 2>&1 || return 0
    echo
    echo "▶ Checking network access"
    local code url
    probe() {
        local label="$1" target="$2"
        code="$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 20 "$target" 2>/dev/null || true)"
        if [ -z "$code" ] || [ "$code" = "000" ]; then
            echo "    ⚠️  $label is not reachable from this server: $target"
        else
            echo "    ✅ $label: HTTP $code ($target)"
        fi
    }
    if [ "$DO_PUBLISH" = 1 ] && [ -n "${SITE_URL:-}" ]; then
        url="$SITE_URL"; [[ "$url" =~ ^https?:// ]] || url="https://$url"
        probe "site" "$url"
    fi
    if [ "$DO_PUBLISH" = 1 ] && [ -n "${HOST_UPLOAD_URL:-}" ]; then
        probe "upload host" "$HOST_UPLOAD_URL"
    fi
    if [ "$DO_PREPARE" = 1 ] || [ "$DO_BUILD" = 1 ]; then
        probe "github.com" "https://github.com"
    fi
    if [ "$DO_BUILD" = 1 ]; then
        probe "dot.net" "https://dot.net/v1/dotnet-install.sh"
        probe "devkitPro" "https://apt.devkitpro.org/install-devkitpro-pacman"
        probe "NuGet" "https://api.nuget.org/v3/index.json"
    fi
}

# Prepare prod.keys (needed by pack-game.py for the title NSP):
# PROD_KEYS_B64 / PROD_KEYS / --keys file, else the site link.
KEYS_FILE=""
resolve_keys() {
    echo
    echo "▶ Preparing prod.keys (needed for the title NSP)"
    if [ -n "$KEYS_PATH" ]; then
        KEYS_FILE="$KEYS_PATH"
        echo "    🔑 Using the given keys file: $KEYS_FILE"
    else
        local target="$WORK_ROOT/prod.keys"
        KEYS_FILE="$target"
        if [ -n "${PROD_KEYS_B64:-}" ]; then
            printf '%s' "$PROD_KEYS_B64" | base64 -d > "$KEYS_FILE"
            echo "    🔑 prod.keys written from PROD_KEYS_B64"
        elif [ -n "${PROD_KEYS:-}" ]; then
            printf '%s' "$PROD_KEYS" > "$KEYS_FILE"
            echo "    🔑 prod.keys written from PROD_KEYS"
        else
            echo "    🔑 No keys setting given; fetching from the site link..."
            if ! node "$SCRIPT_DIR/../shank-ports/fetch_keys.cjs" --url "$PROD_KEYS_URL" --out "$KEYS_FILE"; then
                echo "❌ Could not fetch prod.keys. Give --keys <file>, PROD_KEYS or PROD_KEYS_B64."
                exit 1
            fi
        fi
    fi
    if [ ! -s "$KEYS_FILE" ]; then
        echo "❌ prod.keys is missing or empty: $KEYS_FILE"
        exit 1
    fi
    if ! grep -qE '^[[:space:]]*header_key[[:space:]]*=' "$KEYS_FILE"; then
        echo "❌ $KEYS_FILE does not look like a prod.keys file (header_key is missing)."
        exit 1
    fi
    echo "    ✅ prod.keys ready"
}

# ------------------------------------------------------------------ checks before the long work

mkdir -p "$WORK_ROOT"

validate_settings
free_space
install_deps
export DEVKITPRO="$DEVKITPRO_DIR"
export DEVKITARM="$DEVKITPRO/devkitARM"
export DEVKITA64="$DEVKITPRO/devkitA64"
export DOTNET_ROOT="$DOTNET_DIR"
export PATH="$LOCAL_BIN:$DOTNET_DIR:$DEVKITPRO/tools/bin:$DEVKITPRO/devkitA64/bin:$PATH"
check_resources
check_network
echo
echo "▶ Checks passed — starting the pipeline"

export HOST_UPLOAD_CONCURRENCY="${HOST_UPLOAD_CONCURRENCY:-8}"
export HOST_UPLOAD_PRIMARY="${HOST_UPLOAD_PRIMARY:-true}"
export FORCE_REUPLOAD

INPUT_DIR="$WORK_ROOT/build/inputs/$PORT"
BUILD_WORK="$WORK_ROOT/work/$PORT"
OUT_DIR="$WORK_ROOT/out/$PORT"
PUBLISH_DIR="$WORK_ROOT/publish/$PORT"

# ------------------------------------------------------------------ 1. download

if [ "$DO_PREPARE" = 1 ]; then
    echo
    echo "▶ 1/4 Downloading the Oot-GonDog source and your Switch 2 dump"
    dl_args=(--port "$PORT" --out "$INPUT_DIR")
    if [ -n "$GAME_FILE" ]; then
        dl_args+=(--file "$GAME_FILE")
    else
        dl_args+=(--url "$GAME_URL")
    fi
    [ -n "$PORT_URL" ] && dl_args+=(--port-url "$PORT_URL")
    [ -n "$PORT_FILE" ] && dl_args+=(--port-file "$PORT_FILE")
    [ -n "$ARCHIVE_PASSWORD" ] && dl_args+=(--archive-password "$ARCHIVE_PASSWORD")
    node "$SCRIPT_DIR/download_game.cjs" "${dl_args[@]}"
    if node -e 'process.exit(require(process.argv[1]).skip ? 0 : 1)' "$INPUT_DIR/input.json"; then
        echo "❌ The dump link was empty (input.json is marked skip). Give --url or --file."
        exit 1
    fi
else
    echo
    echo "▶ 1/4 Skipping the download step (--skip-prepare)"
    if [ ! -f "$INPUT_DIR/input.json" ]; then
        echo "❌ $INPUT_DIR/input.json was not found; run the download step first."
        exit 1
    fi
fi

# ------------------------------------------------------------------ 2. keys

if [ "$DO_BUILD" = 1 ]; then
    resolve_keys
else
    echo
    echo "▶ 2/4 Skipping prod.keys (the build step is skipped)"
fi

# ------------------------------------------------------------------ 3. build

if [ "$DO_BUILD" = 1 ]; then
    echo
    echo "▶ 3/4 Building the SD package (runtime + shader pack + RomFS image + NSP + zip; long step)"
    build_args=(--port "$PORT" --input "$INPUT_DIR" --work "$BUILD_WORK" --out "$OUT_DIR" --keys "$KEYS_FILE")
    [ -n "$JOBS" ] && build_args+=(--jobs "$JOBS")
    [ -n "$MEM_GIB" ] && build_args+=(--mem-gib "$MEM_GIB")
    is_true "$SKIP_SHADERS" && build_args+=(--skip-shaders)
    is_true "$FORCE_SHADERS" && build_args+=(--force-shaders)
    is_true "$SKIP_ROMFS" && build_args+=(--skip-romfs)
    is_true "$SKIP_MOVIES" && build_args+=(--skip-movies)
    is_true "$SKIP_GONDG" && build_args+=(--skip-gondog)
    is_true "$NO_BRANDING" && build_args+=(--no-branding)
    is_true "$KEEP_WORK" && build_args+=(--keep-work)
    [ "$CLEAN_RESULT" = 1 ] && build_args+=(--clean)
    node "$SCRIPT_DIR/build_package.cjs" "${build_args[@]}"
else
    echo
    echo "▶ 3/4 Skipping the build step (--skip-build)"
fi

# ------------------------------------------------------------------ 4. publish

PKG_NAME=""
if [ "$DO_PUBLISH" = 1 ]; then
    if [ ! -f "$OUT_DIR/built.json" ]; then
        echo "❌ $OUT_DIR/built.json was not found; run the build step first."
        exit 1
    fi
    PKG_NAME="$(node -e 'console.log(require(process.argv[1]).package)' "$OUT_DIR/built.json")"
    PKG_PATH="$OUT_DIR/$PKG_NAME"
    if [ ! -f "$PKG_PATH" ]; then
        echo "❌ The built package was not found: $PKG_PATH"
        exit 1
    fi
    echo
    echo "▶ 4/4 Publishing $PKG_NAME (protected parts, upload, site page)"
    pub_args=(--port "$PORT" --package "$PKG_PATH" --out "$PUBLISH_DIR"
        --part-size-mb "$PART_SIZE_MB" --platform "$PLATFORM")
    if [ -n "$SITE_PAGE_URL" ]; then
        pub_args+=(--target-site-url "$SITE_PAGE_URL")
    fi
    node "$SCRIPT_DIR/publish_port.cjs" "${pub_args[@]}"
else
    echo
    echo "▶ 4/4 Skipping the publish step (--skip-publish)"
fi

# ------------------------------------------------------------------ summary

echo
echo "✅ Done"
echo "   Log:     $LOG_FILE"
if [ -n "$PKG_NAME" ]; then
    echo "   Package: $OUT_DIR/$PKG_NAME"
fi
if [ -f "$OUT_DIR/built.json" ] || [ -f "$PUBLISH_DIR/publish.json" ]; then
    [ -f "$OUT_DIR/built.json" ] && echo "   Build:   $OUT_DIR/built.json"
    [ -f "$PUBLISH_DIR/publish.json" ] && echo "   Publish: $PUBLISH_DIR/publish.json"
fi
