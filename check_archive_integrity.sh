#!/usr/bin/env bash
# =====================================================================
# 🧪 Check Game Archives Integrity (CRC / Header / Password Test)
#
# Linux equivalent of:
#   .github/workflows/check_archive_integrity.yml
#
# Usage:
#   ./check_archive_integrity.sh "https://ninten2.ir/downloads/mario-wonder" ["rar_password"]
#
#   (or via environment variables)
#   GAME_URL="https://ninten2.ir/downloads/mario-wonder" \
#   ARCHIVE_PASSWORD="ninten2.ir" ./check_archive_integrity.sh
#
# Optional env vars:
#   WORKDIR      - working directory (default: $HOME/archive_integrity_check)
#   SUDO         - privilege command (default: sudo; set to "" if running as root)
#   AUTO_INSTALL - set to 1 to auto-install missing packages (default: 1)
#
# Exit codes:
#   0 = all archives healthy
#   1 = at least one archive corrupt / CRC / header / password error
#   2 = usage / setup / download failure
# =====================================================================
set -uo pipefail

GAME_URL="${1:-${GAME_URL:-}}"
PASS="${2:-${ARCHIVE_PASSWORD:-}}"
WORKDIR="${WORKDIR:-$HOME/archive_integrity_check}"
SUDO="${SUDO-sudo}"
AUTO_INSTALL="${AUTO_INSTALL:-1}"

if [ -z "$GAME_URL" ]; then
  echo "❌ Usage: $0 \"<GAME_URL>\" [ARCHIVE_PASSWORD]"
  echo "   or:   GAME_URL=\"<GAME_URL>\" $0"
  exit 2
fi

echo "===================================================================="
echo " 🌐 Game page : $GAME_URL"
echo " 📁 Work dir  : $WORKDIR"
echo " 🔑 Password  : $([ -n "$PASS" ] && echo 'provided' || echo 'none')"
echo "===================================================================="

# ---------------------------------------------------------------------
# 1) Install tooling (aria2, unrar, node/npm, cheerio, axios)
# ---------------------------------------------------------------------
need_cmd() { command -v "$1" >/dev/null 2>&1; }

MISSING=()
for c in aria2c unrar node npm; do
  need_cmd "$c" || MISSING+=("$c")
done

if [ "${#MISSING[@]}" -gt 0 ]; then
  echo "📦 Missing tools: ${MISSING[*]}"
  if [ "$AUTO_INSTALL" != "1" ]; then
    echo "❌ Install them manually (aria2 unrar nodejs npm) or set AUTO_INSTALL=1"
    exit 2
  fi
  # shellcheck disable=SC2086
  $SUDO apt-get update
  # shellcheck disable=SC2086
  $SUDO apt-get install -y aria2 p7zip-full unrar zip unzip python3 nodejs npm
fi

NODE_DIR="$WORKDIR/node_tools"
mkdir -p "$NODE_DIR"
if [ ! -d "$NODE_DIR/node_modules/cheerio" ] || [ ! -d "$NODE_DIR/node_modules/axios" ]; then
  echo "📦 Installing cheerio + axios in $NODE_DIR ..."
  npm install --prefix "$NODE_DIR" cheerio axios
fi

# ---------------------------------------------------------------------
# 2) Create the link scraper (from the workflow's scrape_links.js)
# ---------------------------------------------------------------------
cat << 'EOF' > "$NODE_DIR/scrape_links.js"
const fs = require('fs');
const cheerio = require('cheerio');
const axios = require('axios');

async function main() {
  const pageUrl = process.env.GAME_URL;
  console.log('🌐 Fetching game page:', pageUrl);

  let html = '';
  try {
    const res = await axios.get(pageUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    html = res.data;
  } catch (err) {
    console.error('❌ Failed to load URL:', err.message);
    process.exit(1);
  }

  const $ = cheerio.load(html);
  const downloadLinks = [];

  $('a[href]').each((i, el) => {
    const href = $(el).attr('href');
    if (href && (
      href.includes('/downloads/file/') ||
      href.match(/\.(zip|rar|7z|part\d+\.rar|001|nsp|xci|nsz)(\?.*)?$/i) ||
      href.includes('dl.') ||
      href.includes('ninten2dl.ir') ||
      href.includes('abrehamrahi.ir')
    )) {
      let absoluteUrl = href;
      if (href.startsWith('/')) {
        const parsed = new URL(pageUrl);
        absoluteUrl = parsed.origin + href;
      }
      if (!downloadLinks.includes(absoluteUrl)) {
        downloadLinks.push(absoluteUrl);
      }
    }
  });

  console.log('🔗 Found ' + downloadLinks.length + ' raw download link(s):');
  downloadLinks.forEach(l => console.log(' - ' + l));

  if (downloadLinks.length === 0) {
    console.error('❌ No download links found on the specified page!');
    process.exit(1);
  }

  console.log('⚡ Resolving direct download URLs in parallel...');
  const resolveUrl = async (link) => {
    try {
      const headRes = await axios.head(link, {
        maxRedirects: 5,
        timeout: 6000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });
      const resolvedUrl = headRes.request.res.responseUrl || link;
      console.log(`  ✅ Resolved: ${link} -> ${resolvedUrl}`);
      return resolvedUrl;
    } catch (e) {
      if (e.response && e.response.request && e.response.request.res && e.response.request.res.responseUrl) {
        return e.response.request.res.responseUrl;
      }
      return link;
    }
  };

  const finalUrls = await Promise.all(downloadLinks.map(l => resolveUrl(l)));

  fs.mkdirSync('./downloads', { recursive: true });
  fs.writeFileSync('./download_urls.txt', finalUrls.join('\n'));
  console.log('✅ All URLs resolved successfully.');
}

main();
EOF

DL_DIR="$WORKDIR/downloads"
mkdir -p "$DL_DIR"
cd "$WORKDIR" || exit 2
rm -f "$DL_DIR"/* "$WORKDIR/download_urls.txt" "$WORKDIR/archive_report.txt"

echo "🌐 Scraping download links from page ..."
GAME_URL="$GAME_URL" NODE_PATH="$NODE_DIR/node_modules" node "$NODE_DIR/scrape_links.js" || exit 2

# ---------------------------------------------------------------------
# 3) Download files with aria2c
# ---------------------------------------------------------------------
echo "⚡ Downloading files with aria2c ..."
(
  cd "$DL_DIR" || exit 1
  aria2c -i ../download_urls.txt \
    -j 2 -s 4 -x 4 \
    --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36" \
    --check-certificate=false \
    --auto-file-renaming=false \
    --retry-wait=3 \
    --max-tries=5 \
    --allow-overwrite=true || true
  echo "📂 Downloaded files list & sizes:"
  ls -lh
)

# ---------------------------------------------------------------------
# 4) Test archive integrity & extraction
# ---------------------------------------------------------------------
SUMMARY_FILE="$WORKDIR/archive_report.txt"
{
  echo "## 📊 گزارش تست سلامت فایل‌های آرشیو"
  echo "- **صفحه بازی:** $GAME_URL"
  echo "- **تاریخ تست:** $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo ""
} > "$SUMMARY_FILE"

HAS_ERROR=0

test_archive_set() {
  FILE="$1"
  echo "--------------------------------------------------------"
  echo "🔍 Testing integrity for archive set starting with: $FILE"

  TEST_OUTPUT=""
  STATUS=0

  if [ -n "$PASS" ]; then
    TEST_OUTPUT=$(unrar t -p"$PASS" "$FILE" 2>&1) || STATUS=$?
  else
    TEST_OUTPUT=$(unrar t "$FILE" 2>&1) || STATUS=$?
  fi

  echo "$TEST_OUTPUT"

  if [ "$STATUS" -eq 0 ]; then
    echo "✅ $FILE: سلامت کامل مجموعه آرشیو تایید شد."
    {
      echo "### ✅ \`$FILE\`"
      echo "- **وضعیت:** سالم (Healthy)"
      echo "- **نتیجه:** استخراج کل پارت‌ها موفقیت‌آمیز بود."
      echo ""
    } >> "$SUMMARY_FILE"
  else
    echo "❌ $FILE: مجموعه پارت‌ها دارای خطای CRC یا قطع انتهای آرشیو است!"
    HAS_ERROR=1
    {
      echo "### ❌ \`$FILE\`"
      echo "- **وضعیت:** ⚠️ دارای خطا (Corrupt / CRC / Header / Password Error)"
      echo '```'
      echo "$TEST_OUTPUT" | tail -n 25
      echo '```'
      echo ""
    } >> "$SUMMARY_FILE"
  fi
}

cd "$DL_DIR" || exit 2
shopt -s nullglob
for f in *; do
  [ -f "$f" ] || continue
  case "$f" in
    *.txt|*.json) continue ;;
  esac
  # Skip sub-parts; only test .part01.rar / .part1.rar (unrar t checks the whole set)
  if [[ "$f" =~ \.part[0-9]+\.rar$ ]] && [[ ! "$f" =~ \.part0*1\.rar$ ]]; then
    echo "⏭️ Skipping sub-part volume: $f (Tested automatically via part01)"
    continue
  fi
  test_archive_set "$f"
done

echo "===================================================================="
echo "📋 Report: $SUMMARY_FILE"
cat "$SUMMARY_FILE"

if [ "$HAS_ERROR" -eq 1 ]; then
  echo "❌ حداقل یکی از فایل‌های دانلود شده خراب است یا دارای خطای CRC / Header است!"
  exit 1
fi
echo "✅ All archives passed integrity check."
exit 0
