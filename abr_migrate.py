#!/usr/bin/env python3
"""
انتقال کل فایل‌های ابر همراهی به هاست خودمان روی FTP/FTPS
=========================================================
منبع فقط خوانده می‌شود؛ مقصد به‌صورت idempotent نوشته می‌شود.

سه دستور
---------
  check  اتصال و توکن هر دو طرف را در چند ثانیه بررسی می‌کند (قبل از اجرای طولانی)
  plan   کل ابر را پیمایش می‌کند، manifest می‌سازد، تکراری‌ها را حذف می‌کند
         (در هر پوشه فایلی که جدیدتر است می‌ماند) و کار را بین shardها تقسیم می‌کند
  run    یک shard را اجرا می‌کند: دانلود → آپلود FTP → حذف فایل محلی
         چند فایل به‌صورت موازی (--workers) انتقال می‌یابند، ولی فضای دیسک
         رزرو می‌شود تا رانر پر نشود؛ بعد از هر فایل، فایل محلی پاک می‌شود

چرا اجرای مجدد بی‌خطر است
-------------------------
قبل از هر فایل، حجم فایل روی سرور از FTP پرسیده می‌شود؛ اگر برابر بود، فایل
بدون دانلود رد می‌شود. پس قطع شدن job یا کرش رانر فقط یعنی «دفعه بعد ادامه بده» —
هیچ فایل state‌ای وجود ندارد که خراب شود.

متغیرهای محیطی (مثل بقیه ورک‌فلوها: اول FTP2_* بعد نام‌های ساده)
-----------------------------------------------------------------
  ABREHAMRAHI_REFRESH_TOKEN  لازم    توکن refresh ابر همراهی
  FTP_HOST                   لازم    مثل dl.example.com
  FTP_USER                   لازم
  FTP_PASSWORD               لازم    (Secret)
  FTP_PORT                   اختیاری پیش‌فرض 21
  FTP_BASE_PATH              اختیاری پیش‌فرض /  مثل /public_html/downloads
  FTP_SECURE                 اختیاری true برای FTPS (AUTH TLS)
  DOWNLOAD_BASE_URL          اختیاری آدرس عمومی ریشه، فقط برای گزارش لینک‌ها
"""

import argparse
import ftplib
import json
import os
import posixpath
import queue
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ABR_HOST = "abrehamrahi.ir"
API_ROOT = "/api/v2"
BLOCK = 1024 * 1024          # هر بسته ۱ مگ، تا تلاش مجدد ارزان باشد
CHUNK = 1024 * 1024          # اندازه خواندن HTTP
MAX_ATTEMPTS = 4
UA = "ninten2-migrator/1.0"


def _clean(value) -> str:
    """فاصله و کوتیشن اضافه‌ای که هنگام کپی کردن می‌آید را پاک می‌کند"""
    return (value or "").strip().strip("'\"").strip()


def normalize_jwt(value: str) -> str:
    """توکن JWT را از خرابی‌های رایج کپی/پیست نجات می‌دهد.

    ۱) اگر کل پاسخ JSON حساب (شامل access و refresh) پیست شده باشد،
       مقدار refresh از داخل آن بیرون کشیده می‌شود.
    ۲) اگر توکن در چند خط پیست شده باشد، بین سه بخش آن \\n یا فاصله می‌افتد.
       JWT فقط از حروف base64url و دو نقطه تشکیل شده، پس هر فاصله یا خط
       جدیدی قطعاً اضافی است و حذف آن توکن را ترمیم می‌کند.
    """
    raw = _clean(value)
    if not raw:
        return ""

    # حالت رایج: کاربر کل JSON پاسخ لاگین را کپی کرده است
    if raw.lstrip().startswith("{"):
        try:
            data = json.loads(raw)
            for key in ("refresh", "refresh_token"):
                if isinstance(data.get(key), str):
                    return "".join(data[key].split())
        except Exception:                            # noqa: BLE001
            pass
        # JSON ناقص/شکسته: با regex آخرین رشته شبیه JWT را بردار
        import re
        found = re.findall(r"eyJ[\w-]*\.[\w-]*\.[\w-]*", raw)
        if found:
            return max(found, key=len)

    # هر فاصله، تب یا خط جدید داخل توکن حذف می‌شود
    return "".join(raw.split())


def jwt_problems(token: str):
    """بررسی ظاهری توکن قبل از تماس با سرور؛ فهرست ایرادها را برمی‌گرداند"""
    problems = []
    if not token:
        return ["توکن خالی است"]
    parts = token.split(".")
    if len(parts) != 3:
        problems.append(f"توکن باید ۳ بخش داشته باشد (با دو نقطه جدا)، ولی {len(parts)} بخش دارد")
    if any(c in token for c in " \t\r\n"):
        problems.append("داخل توکن فاصله یا خط جدید وجود دارد")
    if token.count('"') or token.count("'"):
        problems.append("توکن کوتیشن دارد")
    return problems


def abr_token() -> str:
    """توکن refresh ابر همراهی از Secret گیت‌هاب"""
    raw = normalize_jwt(os.environ.get("ABREHAMRAHI_REFRESH_TOKEN") or os.environ.get("ABR_REFRESH_TOKEN"))
    if not raw:
        raise SystemExit(
            "❌ ABREHAMRAHI_REFRESH_TOKEN تنظیم نشده است.\n"
            "   Settings → Secrets and variables → Actions → Repository secrets"
        )
    problems = jwt_problems(raw)
    if problems:
        raise SystemExit(
            "❌ مقدار ABREHAMRAHI_REFRESH_TOKEN سالم نیست:\n"
            + "".join(f"   • {p}\n" for p in problems)
            + f"   طول فعلی: {len(raw)} کاراکتر (توکن سالم حدود ۳۰۰ تا ۴۰۰ کاراکتر است)\n"
            "   دوباره کپی کن؛ مطمئن شو کامل و یک‌خطی است."
        )
    return raw


# --------------------------------------------------------------------------
# مدیریت توکن
# --------------------------------------------------------------------------
class Token:
    """Keeps a live access token. Access tokens live ~5 minutes, so the token
    is refreshed proactively (age based) and reactively (on any 401)."""

    def __init__(self, refresh_token):
        self.refresh_token = refresh_token
        self.access = None
        self.obtained = 0.0
        self.refreshes = 0

    def get(self, force=False):
        # 240s < 300s server lifetime, so we never race the expiry
        if force or not self.access or (time.time() - self.obtained) > 240:
            self._refresh()
        return self.access

    def _refresh(self):
        body = json.dumps({"refresh": self.refresh_token}).encode()
        req = urllib.request.Request(
            f"https://{ABR_HOST}{API_ROOT}/profile/auth/token-refresh/",
            data=body, method="POST",
            headers={"Content-Type": "application/json", "User-Agent": UA},
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = json.loads(r.read())
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:300]
            if exc.code == 401:
                raise SystemExit(explain_401(detail, self.refresh_token))
            raise SystemExit(f"❌ خطا در گرفتن توکن ابر همراهی (HTTP {exc.code}): {detail}")
        except Exception as exc:                      # noqa: BLE001
            raise SystemExit(f"❌ دسترسی به {ABR_HOST} ممکن نشد: {exc}")
        if not data.get("access"):
            raise SystemExit(f"❌ پاسخ رفرش توکن، access ندارد: {data}")
        self.access = data["access"]
        self.obtained = time.time()
        self.refreshes += 1


def jwt_claims(token: str):
    """payload توکن را بدون اعتبارسنجی امضا می‌خواند (فقط برای عیب‌یابی)"""
    try:
        import base64
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        return json.loads(base64.urlsafe_b64decode(part))
    except Exception:                                # noqa: BLE001
        return {}


def explain_401(detail: str, token: str) -> str:
    """پیام ۴۰۱ سرور را به کار قابل‌انجام ترجمه می‌کند.

    سرور ابر همراهی برای هر حالت پیام متفاوتی می‌دهد و هر کدام درمان
    متفاوتی دارد؛ اینجا فقط پیام خام را ترجمه می‌کنیم.
    """
    claims = jwt_claims(token)
    kind = claims.get("token_type", "?")
    head = f"❌ توکن ابر همراهی رد شد (HTTP 401): {detail}\n"

    if "blacklisted" in detail:
        return head + (
            "   معنی: این توکن باطل شده است — معمولاً چون بعد از گرفتن آن،\n"
            "   دوباره در حساب ابر همراهی لاگین کرده‌ای.\n"
            "   درمان: توکن تازه بگیر و Secret را به‌روز کن."
        )
    if "wrong type" in detail:
        return head + (
            f"   معنی: توکنی که گذاشته‌ای از نوع «{kind}» است، ولی اینجا توکن «refresh» لازم است.\n"
            "   درمان: مقدار access را نگذار؛ مقدار refresh را در Secret بگذار."
        )
    if "expired" in detail:
        return head + (
            "   معنی: توکن منقضی شده است.\n"
            "   درمان: توکن تازه بگیر و Secret را به‌روز کن."
        )
    if "invalid" in detail:
        return head + (
            "   معنی: توکن ناقص یا دست‌کاری‌شده است (نه بلاک‌شده).\n"
            f"   طول توکنی که رسیده: {len(token)} کاراکتر — توکن سالم حدود ۳۰۰ تا ۴۰۰ است.\n"
            "   درمان: مقدار Secret را کامل و یک‌خطی دوباره کپی کن؛\n"
            "   مطمئن شو اول و آخرش بریده نشده و وسطش خط جدید نیفتاده."
        )
    return head + (
        "   درمان: توکن تازه بگیر و Secret را به‌روز کن.\n"
        "   اگر تکرار شد، با حالت mode=check و لاگ همین مرحله بررسی کن."
    )


# --------------------------------------------------------------------------
# source API
# --------------------------------------------------------------------------
def api_get(path, token, tries=MAX_ATTEMPTS):
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(
                f"https://{ABR_HOST}{path}",
                headers={"Authorization": "Bearer " + token.get(), "User-Agent": UA},
            )
            with urllib.request.urlopen(req, timeout=90) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 401:
                token.get(force=True)
                continue
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(2 * (attempt + 1))
                continue
            raise
        except Exception as e:                       # noqa: BLE001
            last = e
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"GET {path} failed after {tries} attempts: {last}")


def list_children(parent_id, token):
    items, nxt = [], f"{API_ROOT}/flat/list-objects/?limit=200"
    if parent_id:
        nxt += f"&parent={parent_id}"
    while nxt:
        page = api_get(nxt, token)
        items.extend(page.get("results") or [])
        nxt = page.get("next")
        if nxt:
            nxt = nxt.split(ABR_HOST, 1)[-1]         # keep the path only
    return items


# --------------------------------------------------------------------------
# plan
# --------------------------------------------------------------------------
def cmd_plan(args):
    token = Token(abr_token())
    found = []

    # Breadth-first walk with a thread pool. 762 folders at ~1s per listing is
    # 12+ minutes sequentially; in parallel it is well under a minute.
    # Each job carries its own path so no second pass is needed.
    def list_job(job):
        parent_id, path, depth = job
        if depth > 10:
            print(f"  ! max depth reached at {path}", file=sys.stderr)
            return job, []
        return job, list_children(parent_id, token)

    print("walking cloud tree ...", file=sys.stderr)
    pending = [(None, "", 0)]
    level = 0
    with ThreadPoolExecutor(max_workers=args.concurrency) as pool:
        while pending:
            level += 1
            next_jobs = []
            for (parent_id, path, depth), items in pool.map(list_job, pending):
                for it in items:
                    child = f"{path}/{it['name']}"
                    if it.get("type") == "folder":
                        next_jobs.append((it["id"], child, depth + 1))
                    else:
                        found.append({
                            "id": it["id"],
                            "name": it["name"],
                            "path": child,
                            "size": it.get("size") or 0,
                            "hash": it.get("obj_hash"),
                            "created": it.get("created_at") or 0,
                            "modified": it.get("last_modified") or 0,
                            "status": it.get("upload_status"),
                        })
            pending = next_jobs
            print(f"  depth {level}: {len(found)} files, {len(pending)} folders queued",
                  file=sys.stderr)

    print(f"  raw objects: {len(found)}", file=sys.stderr)

    # ---- collapse duplicates: same folder + same filename -> newest wins ----
    newest = {}
    for f in found:
        folder = posixpath.dirname(f["path"])
        key = (folder.lower(), f["name"].lower())
        prev = newest.get(key)
        # "newest" = latest modified time, tie-broken by highest id
        if prev is None or (f["modified"], f["id"]) > (prev["modified"], prev["id"]):
            newest[key] = f
    files = sorted(newest.values(), key=lambda f: f["path"])

    dropped = len(found) - len(files)
    total = sum(f["size"] for f in files)
    print(f"  after dedupe: {len(files)} files, {total / 1073741824:.2f} GiB "
          f"({dropped} duplicates dropped)", file=sys.stderr)

    # ---- optional: restrict to one top-level folder (handy for a trial run) ----
    if args.only_folder:
        want = args.only_folder.strip("/").lower()
        files = [f for f in files
                 if f["path"].strip("/").split("/")[0].lower() == want]
        total = sum(f["size"] for f in files)
        print(f"  filtered to '{want}': {len(files)} files, "
              f"{total / 1073741824:.2f} GiB", file=sys.stderr)

    # ---- size-balanced deterministic shards (LPT greedy) ----
    # Deterministic on purpose: re-running plan with the same --shards yields
    # the same assignment, which is what makes repeated runs resumable.
    shards = args.shards
    buckets = [[] for _ in range(shards)]
    loads = [0] * shards
    for f in sorted(files, key=lambda f: (-f["size"], f["path"])):
        i = loads.index(min(loads))
        buckets[i].append(f)
        loads[i] += f["size"]
    for b in buckets:
        b.sort(key=lambda f: f["path"])

    manifest = {
        "generated_at": int(time.time()),
        "source": ABR_HOST,
        "total_files": len(files),
        "total_bytes": total,
        "dropped_duplicates": dropped,
        "shards": [
            {"index": i, "files": buckets[i], "bytes": loads[i]} for i in range(shards)
        ],
    }
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh)

    print("\nshard  files        GiB")
    for s in manifest["shards"]:
        print(f"{s['index']:>5}  {len(s['files']):>5}  {s['bytes'] / 1073741824:>10.2f}")
    print(f"\nmanifest -> {args.out}")


# --------------------------------------------------------------------------
# FTP
# --------------------------------------------------------------------------
def ftp_connect(cfg):
    cls = ftplib.FTP_TLS if cfg["secure"] else ftplib.FTP
    ftp = cls()
    ftp.encoding = "utf-8"
    try:
        ftp.connect(cfg["host"], cfg["port"], timeout=90)
        ftp.login(cfg["user"], cfg["password"])
    except Exception as exc:                          # noqa: BLE001
        raise SystemExit(
            f"❌ اتصال به FTP ناموفق بود ({cfg['host']}:{cfg['port']}): {exc}\n"
            f"   مقادیر FTP_HOST / FTP_PORT / FTP_USER / FTP_PASSWORD را در "
            f"Settings → Secrets and variables → Actions بررسی کنید."
        )
    if cfg["secure"]:
        ftp.prot_p()
    ftp.set_pasv(True)
    # Binary mode is mandatory: SIZE returns "550 SIZE not allowed in ASCII
    # mode" otherwise, and that silent failure makes every resume re-upload.
    ftp.voidcmd("TYPE I")
    return ftp


def ftp_makedirs(ftp, remote_dir):
    parts = [p for p in remote_dir.split("/") if p]
    cur = "/" if remote_dir.startswith("/") else ""
    for part in parts:
        cur = posixpath.join(cur, part) if cur else part
        try:
            ftp.mkd(cur)
        except ftplib.error_perm as e:
            if not str(e).startswith("550"):        # 550 = already exists
                raise


def ftp_size(ftp, remote_path):
    """None when the server cannot answer SIZE or the file is absent."""
    try:
        return ftp.size(remote_path)
    except Exception:                                # noqa: BLE001
        return None


def ftp_upload(ftp, local_path, remote_path, local_size):
    ftp_makedirs(ftp, posixpath.dirname(remote_path))
    existing = ftp_size(ftp, remote_path)
    if existing == local_size:
        return "skipped"                              # already there, exact size
    if existing is not None:
        try:
            ftp.delete(remote_path)                   # partial/corrupt -> redo
        except Exception:                             # noqa: BLE001
            pass
    with open(local_path, "rb") as fh:
        ftp.storbinary(f"STOR {remote_path}", fh, blocksize=BLOCK)
    after = ftp_size(ftp, remote_path)
    if after is not None and after != local_size:
        raise RuntimeError(f"size mismatch after upload: remote={after} local={local_size}")
    return "uploaded"


# --------------------------------------------------------------------------
# download
# --------------------------------------------------------------------------
def download(obj_hash, dest, expected, token, budget_deadline):
    """Resumable download. Returns True when the file is complete."""
    have = os.path.getsize(dest) if os.path.exists(dest) else 0
    if have == expected:
        return True
    if have > expected:                               # stale/corrupt partial
        os.remove(dest)
        have = 0

    for attempt in range(MAX_ATTEMPTS):
        if time.time() > budget_deadline:
            raise TimeoutError("time budget exhausted mid-download")
        headers = {"Authorization": "Bearer " + token.get(), "User-Agent": UA}
        if have:
            headers["Range"] = f"bytes={have}-"
        req = urllib.request.Request(f"https://{ABR_HOST}/o/{obj_hash}/", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                if have and r.status != 206:          # server ignored Range
                    have = 0
                mode = "ab" if have else "wb"
                with open(dest, mode) as fh:
                    while True:
                        buf = r.read(CHUNK)
                        if not buf:
                            break
                        fh.write(buf)
                        have += len(buf)
                        if time.time() > budget_deadline:
                            raise TimeoutError("time budget exhausted mid-download")
            if have == expected:
                return True
            if have < expected:
                continue                              # short read -> resume
        except urllib.error.HTTPError as e:
            if e.code == 401:
                token.get(force=True)
                have = os.path.getsize(dest) if os.path.exists(dest) else 0
                continue
            if e.code in (429, 500, 502, 503, 504):
                time.sleep(3 * (attempt + 1))
                have = os.path.getsize(dest) if os.path.exists(dest) else 0
                continue
            raise
        except TimeoutError:
            raise
        except Exception:                             # noqa: BLE001
            time.sleep(3 * (attempt + 1))
            have = os.path.getsize(dest) if os.path.exists(dest) else 0
    raise RuntimeError(f"download incomplete: {have}/{expected} bytes")


# --------------------------------------------------------------------------
# diag -- توکن را بدون افشای مقدارش بررسی می‌کند
# --------------------------------------------------------------------------
def cmd_diag(args):
    raw_env = os.environ.get("ABREHAMRAHI_REFRESH_TOKEN") or os.environ.get("ABR_REFRESH_TOKEN") or ""
    token = normalize_jwt(raw_env)

    print("🔍 بررسی توکن ابر همراهی (مقدار توکن چاپ نمی‌شود)")
    print(f"   خام از Secret : {len(raw_env)} کاراکتر")
    print(f"   بعد از پاک‌سازی: {len(token)} کاراکتر")

    if raw_env.strip().lstrip().startswith("{"):
        print("   ℹ️ به‌جای توکن، کل پاسخ JSON گذاشته شده بود؛ مقدار refresh خودکار استخراج شد.")
    elif raw_env != token:
        fixed = []
        if raw_env.strip() != raw_env:
            fixed.append("فاصله/خط جدید در ابتدا یا انتها")
        if raw_env.strip().strip("'\"").strip() != raw_env.strip():
            fixed.append("کوتیشن")
        if any(c in raw_env.strip() for c in " \t\r\n"):
            fixed.append("فاصله یا خط جدید در وسط توکن")
        print(f"   ⚠️ توکن تمیزکاری شد: {'، '.join(fixed) or 'قالب نامرتب'}")

    problems = jwt_problems(token)
    if problems:
        print("\n❌ توکن سالم نیست:")
        for p in problems:
            print(f"   • {p}")
        print(f"\n   هر بخش توکن با «.» جدا می‌شود. توکن سالم سه بخش دارد.")
        print(f"   طول فعلی {len(token)} است؛ توکن سالم حدود ۳۰۰ تا ۴۰۰ کاراکتر است.")
        return 1

    claims = jwt_claims(token)
    print("\n✅ ساختار توکن درست است (۳ بخش، بدون فاصله)")
    print(f"   نوع توکن : {claims.get('token_type', '?')}  "
          f"{'(درست)' if claims.get('token_type') == 'refresh' else '(باید refresh باشد!)'}")
    print(f"   کاربر    : {claims.get('user_id', '?')}")
    print(f"   jti      : {claims.get('jti', '?')}")

    exp = claims.get("exp")
    if exp:
        left = exp - int(time.time())
        days = left // 86400
        stamp = time.strftime("%Y-%m-%d", time.gmtime(exp))
        if left <= 0:
            print(f"   انقضا    : {stamp} — ❌ منقضی شده")
        else:
            print(f"   انقضا    : {stamp} ({days} روز دیگر)")

    print("\n📡 تست واقعی با سرور ...")
    tok = Token(token)
    try:
        tok.get()
        print("   ✅ سرور توکن را پذیرفت؛ آمادهٔ انتقال هستی.")
        return 0
    except SystemExit as exc:
        print(str(exc))
        return 1


# --------------------------------------------------------------------------
# check -- قبل از ساعت‌ها اجرا، اعتبار هر دو طرف را در چند ثانیه بررسی می‌کند
# --------------------------------------------------------------------------
def ftp_config():
    host = _clean(os.environ.get("FTP_HOST"))
    user = _clean(os.environ.get("FTP_USER"))
    password = _clean(os.environ.get("FTP_PASSWORD"))
    if not host:
        raise SystemExit("❌ FTP_HOST تنظیم نشده است (Settings → Secrets and variables → Actions)")
    if not user:
        raise SystemExit("❌ FTP_USER تنظیم نشده است")
    if not password:
        raise SystemExit("❌ FTP_PASSWORD تنظیم نشده است")
    try:
        port = int(_clean(os.environ.get("FTP_PORT")) or 21)
    except ValueError:
        raise SystemExit("❌ FTP_PORT باید عدد باشد")
    return {
        "host": host,
        "user": user,
        "password": password,
        "port": port,
        "base": _clean(os.environ.get("FTP_BASE_PATH")) or "/",
        "secure": _clean(os.environ.get("FTP_SECURE")).lower() in ("1", "true", "yes", "on"),
    }


def cmd_check(args):
    token = Token(abr_token())
    token.get()
    print(f"✅ منبع (ابر همراهی): توکن refresh کار می‌کند")

    cfg = ftp_config()
    print(f"   مقصد: {cfg['host']}:{cfg['port']} "
          f"{'FTPS' if cfg['secure'] else 'FTP'}  مسیر پایه: {cfg['base']}")
    ftp = ftp_connect(cfg)
    try:
        try:
            ftp.cwd(cfg["base"])
            print("✅ مقصد: ورود و مسیر پایه درست است")
        except ftplib.error_perm:
            # مسیر پایه هنوز ساخته نشده؛ خود انتقال‌دهنده هم می‌سازد
            ftp_makedirs(ftp, cfg["base"])
            ftp.cwd(cfg["base"])
            print(f"✅ مقصد: مسیر پایه '{cfg['base']}' نبود و ساخته شد")
        # نوشتن واقعی تست می‌شود و بلافاصله پاک می‌شود
        probe = posixpath.join(cfg["base"].rstrip("/"), ".abr_write_probe")
        ftp.storbinary(f"STOR {probe}", __import__("io").BytesIO(b"ok"))
        ftp.delete(probe)
        print("✅ مقصد: نوشتن و حذف فایل ممکن است")
        try:
            ftp.size("__nope__")
            size_ok = True
        except ftplib.error_perm:
            size_ok = True                            # 550 یعنی SIZE پشتیبانی می‌شود
        except Exception:                            # noqa: BLE001
            size_ok = False
        if size_ok:
            print("ℹ️ سرور SIZE را پشتیبانی می‌کند: فایل‌های آپلودشده در اجرای بعدی "
                  "بدون دانلود رد می‌شوند (ادامه‌پذیری کامل).")
        else:
            print("⚠️ سرور SIZE را پشتیبانی نمی‌کند: در اجرای بعدی فایل‌ها دوباره "
                  "دانلود می‌شوند. بهتر است یک بار کل کار در یک اجرا تمام شود.")
        if _clean(os.environ.get("DOWNLOAD_BASE_URL")):
            print(f"ℹ️ آدرس عمومی: {_clean(os.environ.get('DOWNLOAD_BASE_URL')).rstrip('/')}")
    finally:
        try:
            ftp.quit()
        except Exception:                            # noqa: BLE001
            pass
    return 0


# --------------------------------------------------------------------------
# run
# --------------------------------------------------------------------------
def cmd_run(args):
    with open(args.manifest, encoding="utf-8") as fh:
        manifest = json.load(fh)
    shard = manifest["shards"][args.shard]
    files = shard["files"]
    workers = max(1, min(args.workers, len(files) or 1))

    raw_token = Token(abr_token())
    token_lock = threading.Lock()

    class SharedToken:
        """یک توکن مشترک؛ رفرش آن قفل می‌شود تا همزمان دوتا نشود."""
        def get(self, force=False):
            with token_lock:
                return raw_token.get(force=force)

    token = SharedToken()
    cfg = ftp_config()

    workdir = args.workdir
    os.makedirs(workdir, exist_ok=True)
    deadline = time.time() + args.time_budget * 60
    started_at = time.time()

    stats_lock = threading.Lock()
    disk_cond = threading.Condition()
    inflight = 0                                    # مجموع بایت رزروشده روی دیسک
    inbox = queue.Queue()
    for i, f in enumerate(files, 1):
        inbox.put((i, f))

    counters = {"done": 0, "skipped": 0, "failed": 0, "moved": 0}
    failures = []
    local_ftp = threading.local()

    print(f"shard {args.shard}: {len(files)} files, "
          f"{shard['bytes'] / 1073741824:.2f} GiB, budget {args.time_budget} min, "
          f"workers {workers}", flush=True)

    def worker():
        nonlocal inflight
        try:
            ftp = ftp_connect(cfg)
        except SystemExit as exc:
            print(f"! worker connect failed: {exc}", flush=True)
            return
        local_ftp.ftp = ftp
        try:
            while True:
                if time.time() > deadline:
                    return
                try:
                    i, f = inbox.get_nowait()
                except queue.Empty:
                    return

                tag = f"[{args.shard}:{i}/{len(files)}]"
                remote = posixpath.join(cfg["base"].rstrip("/"),
                                        f["path"].lstrip("/"))
                local = os.path.join(workdir, f"{f['id']}__{os.path.basename(f['path'])}")

                # already uploaded on an earlier run?  then never download it
                try:
                    if ftp_size(ftp, remote) == f["size"]:
                        with stats_lock:
                            counters["skipped"] += 1
                        print(f"{tag} skip (already on server) {f['path']}", flush=True)
                        continue
                except Exception:                    # noqa: BLE001
                    pass

                # رزرو فضا قبل از دانلود: باworkers موازی دیسک پر نمی‌شود
                reserved = False
                with disk_cond:
                    while True:
                        free = shutil.disk_usage(workdir).free
                        if free - inflight >= f["size"] + 512 * 1048576:
                            inflight += f["size"]
                            reserved = True
                            break
                        if time.time() > deadline:
                            break
                        disk_cond.wait(timeout=10)
                if not reserved:
                    print(f"{tag} ! not enough disk, will resume next run", flush=True)
                    return

                print(f"{tag} {f['size'] / 1048576:.1f} MiB  {f['path']}", flush=True)
                try:
                    download(f["hash"], local, f["size"], token, deadline)
                    result = ftp_upload(ftp, local, remote, f["size"])
                    with stats_lock:
                        counters["moved"] += f["size"]
                        if result == "skipped":
                            counters["skipped"] += 1
                        else:
                            counters["done"] += 1
                    print(f"{tag} ok ({result})", flush=True)
                except TimeoutError:
                    print(f"{tag} ! time budget hit, will resume next run", flush=True)
                    return
                except Exception as e:               # noqa: BLE001
                    with stats_lock:
                        counters["failed"] += 1
                        failures.append({"path": f["path"], "error": str(e)[:300]})
                    print(f"{tag} FAILED: {e}", flush=True)
                    try:
                        ftp.close()
                    except Exception:                # noqa: BLE001
                        pass
                    try:
                        ftp = ftp_connect(cfg)       # server may have dropped us
                        local_ftp.ftp = ftp
                    except Exception as e2:          # noqa: BLE001
                        print(f"{tag} reconnect failed: {e2}", flush=True)
                        return
                finally:
                    # the whole point: nothing is kept between files
                    try:
                        if os.path.exists(local):
                            os.remove(local)
                    except OSError:
                        pass
                    with disk_cond:
                        inflight -= f["size"]
                        disk_cond.notify_all()
        finally:
            try:
                ftp.quit()
            except Exception:                        # noqa: BLE001
                pass

    threads = [threading.Thread(target=worker, name=f"abr-w{n}", daemon=True)
               for n in range(workers)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    done = counters["done"]
    skipped = counters["skipped"]
    failed = counters["failed"]
    moved_bytes = counters["moved"]
    elapsed = max(time.time() - started_at, 0.001)

    rate = moved_bytes / elapsed / 1048576
    summary = {
        "shard": args.shard,
        "uploaded": done,
        "skipped": skipped,
        "failed": failed,
        "moved_gib": round(moved_bytes / 1073741824, 2),
        "minutes": round(elapsed / 60, 1),
        "mib_per_s": round(rate, 2),
        "workers": workers,
        "failures": failures[:50],
    }
    print("\nSHARD SUMMARY " + json.dumps(summary), flush=True)

    step = os.environ.get("GITHUB_STEP_SUMMARY")
    if step:
        with open(step, "a", encoding="utf-8") as fh:
            fh.write(f"\n### Shard {args.shard}\n\n"
                     f"| uploaded | skipped | failed | moved |\n"
                     f"|---|---|---|---|\n"
                     f"| {done} | {skipped} | {failed} | {summary['moved_gib']} GiB |\n")

    # a shard that failed some files must not fail the whole matrix:
    # the next run picks them up automatically
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("plan")
    p.add_argument("--out", default="manifest.json")
    p.add_argument("--shards", type=int, default=8)
    p.add_argument("--concurrency", type=int, default=10,
                   help="parallel folder listings while walking the tree")
    p.add_argument("--only-folder", default="",
                   help="restrict to one top-level folder, e.g. Videos")
    p.set_defaults(func=cmd_plan)

    r = sub.add_parser("run")
    r.add_argument("--manifest", default="manifest.json")
    r.add_argument("--shard", type=int, required=True)
    r.add_argument("--workdir", default=os.environ.get("RUNNER_TEMP", "/tmp"))
    r.add_argument("--time-budget", type=int, default=320,
                   help="minutes before the shard stops gracefully")
    r.add_argument("--workers", type=int, default=4,
                   help="parallel file transfers per runner (default 4)")
    r.set_defaults(func=cmd_run)

    c = sub.add_parser("check")
    c.set_defaults(func=cmd_check)

    d = sub.add_parser("diag")
    d.set_defaults(func=cmd_diag)

    args = ap.parse_args()
    sys.exit(args.func(args) or 0)


if __name__ == "__main__":
    main()
