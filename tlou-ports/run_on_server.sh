#!/usr/bin/env bash
#
# One-shot The Last of Us Remastered (tlou-nx) Switch port pipeline for an Ubuntu server.
# Does everything the GitHub workflow does:
#   1. installs the needed tools (aria2, 7z, unrar, zip/unzip, rar, Node.js 20, Docker)
#   2. downloads the tlou-nx source (tag from ports.json) and your own PS4 dump of The Last of Us
#      Remastered (disc CUSA00557 with update 1.11, decrypted and unpacked)
#   3. builds the port with the upstream ./build.sh inside Docker (hours; a second run continues
#      from where it stopped) and, when prod.keys is available, the optional HOME-menu icon NSP
#   4. publishes the SD-card package ZIP: protected archive parts (2 GB each), upload, site page
#
# Publish settings: export them in the shell (export KEY=value), or put them in tlou.env
# next to this script. Exported variables win:
#   export SITE_URL=... SYNC_API_TOKEN=... HOST_UPLOAD_URL=... HOST_UPLOAD_TOKEN=... ZIP_PASSWORD=...
# Optional exported settings: GAME_URL, GAME_FILE, PORT_URL, PORT_FILE, SITE_PAGE_URL, PLATFORM,
#   PART_SIZE_MB, FORCE_REUPLOAD, WORK_ROOT, JOBS, FULL_MIPS, SKIP_ICON, SKIP_MOVIES,
#   PROD_KEYS, PROD_KEYS_B64, PROD_KEYS_PATH, PROD_KEYS_URL.
#
# Usage:
#   ./run_on_server.sh --url "<dump link>"           # download + build + publish
#   ./run_on_server.sh --file /path/to/dump.zip      # local dump file or folder
#   ./run_on_server.sh --file /path/to/dump --skip-publish   # download + build only
#   ./run_on_server.sh --skip-prepare --skip-build   # publish the existing out/tlou
#   ./run_on_server.sh --help
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

PORT="tlou"
GAME_URL="${GAME_URL:-}"
GAME_FILE="${GAME_FILE:-}"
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
FULL_MIPS="${FULL_MIPS:-false}"
SKIP_ICON="${SKIP_ICON:-false}"
SKIP_MOVIES="${SKIP_MOVIES:-false}"
DO_PREPARE=1
DO_BUILD=1
DO_PUBLISH=1
INSTALL_DEPS=1
DO_CLEAN=1
CLEAN_DOCKER=0

usage() {
    cat <<'EOF'
The Last of Us Remastered Switch port (tlou-nx, source build in Docker) — one-shot script for Ubuntu.

Options:
  --url <link>            Your own PS4 dump link (zip/rar/7z/tar holding eboot.bin, data.psarc,
                          patch.psarc, build/ps4/main/, sce_module/, sce_sys/; direct, Drive or MEGA).
  --file <path>           Local dump folder or archive (instead of --url).
  --port-url <link>       tlou-nx source link (default: the tag from ports.json).
  --port-file <path>      Local tlou-nx source archive or folder (instead of --port-url).
  --keys <file>           prod.keys file for the optional HOME-menu icon NSP (instead of PROD_KEYS /
                          PROD_KEYS_B64 / the site link).
  --prod-keys-url <url>   Keys link used when no keys env is set (default: the site keys page).
  --skip-icon             Do not build the HOME-menu icon NSP (no prod.keys needed).
  --site-url <url>        Existing site page whose download links should be replaced.
  --platform <name>       Homebrew (default), "Nintendo Switch" or "Nintendo Switch 2".
  --part-size-mb <N>      Archive part size for the upload (default 2048).
  --force                 Upload the archive parts again (ignore identical files on the cloud).
  --jobs <N>              Parallel build jobs (default: the upstream default, all cores).
  --full-mips             Keep the highest texture mip levels (KEEP_FULL_MIPS=1; ~29 GB on the card).
  --skip-movies           Do not re-encode the movies (MOVIE_SKIP=1).
  --clean                 Remove the old result folder before building (no resume).
  --clean-docker          Also remove unused Docker data (containers, images, build cache) before the run.
  --work-root <dir>       Where build/, work/, out/, publish/ and prod.keys go (default: this folder).
  --skip-prepare          Skip the download step (use the existing build/inputs/tlou).
  --skip-build            Skip the build step (use the existing work/tlou/result).
  --skip-publish          Skip the upload + site step.
  --no-install            Do not install missing packages (only check them).
  --no-clean              Do not free disk space before the run (skip the /tmp cleanup).
  -h, --help              Show this help.

Publish settings (export them, or put them in tlou.env next to this script; exports win):
  SITE_URL, SYNC_API_TOKEN, HOST_UPLOAD_URL, HOST_UPLOAD_TOKEN, ZIP_PASSWORD
Keys (optional — without them the icon NSP is skipped; the game runs from the Homebrew Menu):
  PROD_KEYS, PROD_KEYS_B64, PROD_KEYS_PATH, PROD_KEYS_URL
Other exported settings:
  GAME_URL, GAME_FILE, PORT_URL, PORT_FILE, SITE_PAGE_URL, PLATFORM, PART_SIZE_MB,
  FORCE_REUPLOAD, WORK_ROOT, JOBS, FULL_MIPS, SKIP_ICON, SKIP_MOVIES
EOF
}

# Load tlou.env (KEY=VALUE lines). Variables already set in the environment win.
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

if [ -f "$SCRIPT_DIR/tlou.env" ]; then
    load_env_file "$SCRIPT_DIR/tlou.env"
    echo "📄 Loaded $SCRIPT_DIR/tlou.env"
    PLATFORM="${PLATFORM:-Homebrew}"
    PART_SIZE_MB="${PART_SIZE_MB:-2048}"
    FORCE_REUPLOAD="${FORCE_REUPLOAD:-false}"
    WORK_ROOT="${WORK_ROOT:-$SCRIPT_DIR}"
    KEYS_PATH="${KEY_FILE:-${PROD_KEYS_PATH:-}}"
    PROD_KEYS_URL="${PROD_KEYS_URL:-https://ninten2.ir/emulators/switch-firmware-keys/download/22}"
    JOBS="${JOBS:-}"
    FULL_MIPS="${FULL_MIPS:-false}"
    SKIP_ICON="${SKIP_ICON:-false}"
    SKIP_MOVIES="${SKIP_MOVIES:-false}"
fi

while [ $# -gt 0 ]; do
    case "$1" in
        --url) GAME_URL="${2:-}"; shift 2 ;;
        --url=*) GAME_URL="${1#*=}"; shift ;;
        --file) GAME_FILE="${2:-}"; shift 2 ;;
        --file=*) GAME_FILE="${1#*=}"; shift ;;
        --port-url) PORT_URL="${2:-}"; shift 2 ;;
        --port-url=*) PORT_URL="${1#*=}"; shift ;;
        --port-file) PORT_FILE="${2:-}"; shift 2 ;;
        --port-file=*) PORT_FILE="${1#*=}"; shift ;;
        --keys) KEYS_PATH="${2:-}"; shift 2 ;;
        --keys=*) KEYS_PATH="${1#*=}"; shift ;;
        --prod-keys-url) PROD_KEYS_URL="${2:-}"; shift 2 ;;
        --prod-keys-url=*) PROD_KEYS_URL="${1#*=}"; shift ;;
        --skip-icon) SKIP_ICON=true; shift ;;
        --site-url) SITE_PAGE_URL="${2:-}"; shift 2 ;;
        --site-url=*) SITE_PAGE_URL="${1#*=}"; shift ;;
        --platform) PLATFORM="${2:-}"; shift 2 ;;
        --platform=*) PLATFORM="${1#*=}"; shift ;;
        --part-size-mb) PART_SIZE_MB="${2:-}"; shift 2 ;;
        --part-size-mb=*) PART_SIZE_MB="${1#*=}"; shift ;;
        --jobs) JOBS="${2:-}"; shift 2 ;;
        --jobs=*) JOBS="${1#*=}"; shift ;;
        --full-mips) FULL_MIPS=true; shift ;;
        --skip-movies) SKIP_MOVIES=true; shift ;;
        --clean) CLEAN_RESULT=true; shift ;;
        --clean-docker) CLEAN_DOCKER=1; shift ;;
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
CLEAN_RESULT="${CLEAN_RESULT:-false}"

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

start_docker() {
    if docker info >/dev/null 2>&1; then
        return 0
    fi
    if command -v systemctl >/dev/null 2>&1; then
        echo "    ▶ Starting the Docker service"
        $SUDO systemctl start docker >/dev/null 2>&1 || true
    elif command -v service >/dev/null 2>&1; then
        echo "    ▶ Starting the Docker service"
        $SUDO service docker start >/dev/null 2>&1 || true
    fi
    sleep 3
    docker info >/dev/null 2>&1
}

install_deps() {
    if [ "$INSTALL_DEPS" != 1 ]; then
        echo "ℹ️  Package installation skipped (--no-install)."
        return 0
    fi
    echo
    echo "▶ Checking and installing the needed tools (apt packages, Node.js 20, Docker)"
    if command -v apt-get >/dev/null 2>&1; then
        local need=()
        command -v curl >/dev/null 2>&1 || need+=(curl)
        command -v git >/dev/null 2>&1 || need+=(git)
        command -v aria2c >/dev/null 2>&1 || need+=(aria2)
        command -v 7z >/dev/null 2>&1 || need+=(p7zip-full)
        command -v zip >/dev/null 2>&1 || need+=(zip)
        command -v unzip >/dev/null 2>&1 || need+=(unzip)
        command -v python3 >/dev/null 2>&1 || need+=(python3)
        if [ ${#need[@]} -gt 0 ]; then
            apt_install "${need[@]}" || echo "⚠️  Some tools could not be installed: ${need[*]}"
        fi
        if ! command -v unrar >/dev/null 2>&1 && ! command -v unrar-free >/dev/null 2>&1; then
            apt_install unrar >/dev/null 2>&1 || apt_install unrar-free >/dev/null 2>&1 ||
                echo "⚠️  No unrar tool could be installed; RAR dump archives may not extract."
        fi
        if ! command -v rar >/dev/null 2>&1; then
            apt_install rar >/dev/null 2>&1 || echo "ℹ️  'rar' is not available; publish will use 7z instead."
        fi
        if ! command -v megadl >/dev/null 2>&1; then
            apt_install megatools >/dev/null 2>&1 || echo "ℹ️  megatools is not available; MEGA links will not work."
        fi
        if ! command -v docker >/dev/null 2>&1; then
            apt_install docker.io >/dev/null 2>&1 ||
                apt_install docker-ce >/dev/null 2>&1 ||
                echo "⚠️  Docker could not be installed; install it yourself (https://docs.docker.com/engine/install/)."
        fi
        if ! command -v gdown >/dev/null 2>&1; then
            (python3 -m pip install --break-system-packages -q gdown ||
                python3 -m pip install -q gdown ||
                $SUDO pip3 install -q gdown) >/dev/null 2>&1 || true
        fi
    else
        echo "⚠️  apt-get was not found: install aria2 p7zip-full unrar zip unzip curl, Node.js 20 and Docker yourself."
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

    if command -v docker >/dev/null 2>&1; then
        if ! start_docker; then
            echo "⚠️  Docker is installed but not running. Start it (systemctl start docker) and run again."
        fi
    fi
}

disk_free_gb() {
    df -Pk "$WORK_ROOT" 2>/dev/null | awk 'NR==2 { printf "%.1f", $4/1048576 }'
}

# Free disk space before the run: /tmp (old files), apt cache, journal, pip cache, old Docker data.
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
            ! -name '.s.PGSQL.*' ! -name 'ssh-*' \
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
    if [ "$CLEAN_DOCKER" = 1 ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
        echo "    🧹 unused Docker data (--clean-docker)"
        $SUDO docker system prune -af >/dev/null 2>&1 || true
    fi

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
    echo "    FULL_MIPS         = $FULL_MIPS"
    echo "    SKIP_ICON         = $SKIP_ICON"
    echo "    SKIP_MOVIES       = $SKIP_MOVIES"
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
    for v in FORCE_REUPLOAD FULL_MIPS SKIP_ICON SKIP_MOVIES; do
        case "$(printf '%s' "${!v}" | tr 'A-Z' 'a-z')" in
            true|false) ;;
            *) errors+=("$v must be true or false (got: ${!v})") ;;
        esac
    done
    [ -z "$JOBS" ] || [[ "$JOBS" =~ ^[1-9][0-9]*$ ]] || errors+=("JOBS must be a positive number (got: $JOBS)")
    if [ "$DO_PREPARE" = 1 ]; then
        if [ -z "$GAME_URL" ] && [ -z "$GAME_FILE" ]; then
            errors+=("Give your own PS4 dump of The Last of Us Remastered: --url \"<link>\" or --file <dump.zip|folder> (or export GAME_URL / GAME_FILE)")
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
    if [ ! -w "$WORK_ROOT" ]; then
        errors+=("WORK_ROOT is not writable: $WORK_ROOT")
    fi

    for shown in "${warnings[@]:-}"; do
        [ -n "$shown" ] && echo "⚠️  $shown"
    done
    if [ ${#errors[@]} -gt 0 ]; then
        for shown in "${errors[@]}"; do
            echo "❌ $shown"
        done
        echo "   Fix the ❌ items above (export them or put them in $SCRIPT_DIR/tlou.env), then run again."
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
        if [ "${free_gb:-0}" -lt 100 ]; then
            echo "⚠️  The tlou-nx build needs about 50 GB for the dump, 46 GB for the build and 25 GB for the result (about 120 GB free is safe; Docker storage counts too). Free some space or use --full-mips-aware work root."
        fi
        if [ "${ram_gb:-0}" -lt 16 ]; then
            echo "⚠️  The tlou-nx build needs about 16 GB RAM (use --jobs to lower the parallel jobs)."
        fi
        if ! command -v docker >/dev/null 2>&1; then
            echo "⚠️  Docker is not installed; the build step will stop."
        elif ! docker info >/dev/null 2>&1; then
            echo "⚠️  Docker is not running; the build step will stop. Start it and run again."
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
        probe "Docker Hub" "https://registry-1.docker.io/v2/"
    fi
}

# Prepare prod.keys (optional): PROD_KEYS_B64 / PROD_KEYS / --keys file, else the site link.
# Without keys the build skips the optional HOME-menu icon NSP; the game still runs.
KEYS_FILE=""
resolve_keys() {
    echo
    echo "▶ Preparing prod.keys (optional; for the HOME-menu icon NSP)"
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
                echo "    ⚠️  Could not fetch prod.keys; the icon NSP will be skipped."
                KEYS_FILE=""
                return 0
            fi
        fi
    fi
    if [ ! -s "$KEYS_FILE" ]; then
        echo "    ⚠️  prod.keys is missing or empty; the icon NSP will be skipped."
        KEYS_FILE=""
        return 0
    fi
    if ! grep -qE '^[[:space:]]*header_key[[:space:]]*=' "$KEYS_FILE"; then
        echo "    ⚠️  $KEYS_FILE does not look like a prod.keys file (header_key is missing); the icon NSP will be skipped."
        KEYS_FILE=""
        return 0
    fi
    echo "    ✅ prod.keys ready"
}

# ------------------------------------------------------------------ checks before the long work

mkdir -p "$WORK_ROOT"

validate_settings
free_space
install_deps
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
    echo "▶ 1/4 Downloading the tlou-nx source and your PS4 dump"
    dl_args=(--port "$PORT" --out "$INPUT_DIR")
    if [ -n "$GAME_FILE" ]; then
        dl_args+=(--file "$GAME_FILE")
    else
        dl_args+=(--url "$GAME_URL")
    fi
    [ -n "$PORT_URL" ] && dl_args+=(--port-url "$PORT_URL")
    [ -n "$PORT_FILE" ] && dl_args+=(--port-file "$PORT_FILE")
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
    if [ "$(printf '%s' "$SKIP_ICON" | tr 'A-Z' 'a-z')" = "true" ]; then
        echo
        echo "▶ 2/4 Skipping prod.keys (--skip-icon)"
    else
        resolve_keys
    fi
else
    echo
    echo "▶ 2/4 Skipping prod.keys (the build step is skipped)"
fi

# ------------------------------------------------------------------ 3. build

if [ "$DO_BUILD" = 1 ]; then
    echo
    echo "▶ 3/4 Building the port with ./build.sh in Docker (hours; a second run continues from where it stopped)"
    build_args=(--port "$PORT" --input "$INPUT_DIR" --work "$BUILD_WORK" --out "$OUT_DIR")
    [ -n "$KEYS_FILE" ] && build_args+=(--keys "$KEYS_FILE")
    [ -n "$JOBS" ] && build_args+=(--jobs "$JOBS")
    case "$(printf '%s' "$FULL_MIPS" | tr 'A-Z' 'a-z')" in true) build_args+=(--full-mips) ;; esac
    case "$(printf '%s' "$SKIP_ICON" | tr 'A-Z' 'a-z')" in true) build_args+=(--skip-icon) ;; esac
    case "$(printf '%s' "$SKIP_MOVIES" | tr 'A-Z' 'a-z')" in true) build_args+=(--skip-movies) ;; esac
    case "$(printf '%s' "$CLEAN_RESULT" | tr 'A-Z' 'a-z')" in true) build_args+=(--clean) ;; esac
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
