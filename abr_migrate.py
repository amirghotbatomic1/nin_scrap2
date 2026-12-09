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
  run    یک shard را اجرا می‌کند: دانلود یک فایل → آپلود FTP → حذف فایل محلی → فایل بعدی
         هیچ‌وقت بیش از یک فایل روی دیسک نگه داشته نمی‌شود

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
import shutil
import sys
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


def abr_token() -> str:
    """توکن refresh ابر همراهی از Secret گیت‌هاب"""
    raw = _clean(os.environ.get("ABREHAMRAHI_REFRESH_TOKEN") or os.environ.get("ABR_REFRESH_TOKEN"))
    if not raw:
        raise SystemExit("❌ ABREHAMRAHI_REFRESH_TOKEN تنظیم نشده است (Settings → Secrets → Actions)")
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
                raise SystemExit(
                    "❌ توکن refresh ابر همراهی معتبر نیست (HTTP 401).\n"
                    f"   پاسخ سرور: {detail}\n"
                    "   یعنی مقدار Secret به نام ABREHAMRAHI_REFRESH_TOKEN قدیمی یا بلاک شده است.\n"
                    "   توکن تازه بگیر (خروجی گرفتن مجدد از حساب ابر همراهی) و مقدار Secret را "
                    "در Settings → Secrets and variables → Actions به‌روز کن."
                )
            raise SystemExit(f"❌ خطا در گرفتن توکن ابر همراهی (HTTP {exc.code}): {detail}")
        except Exception as exc:                      # noqa: BLE001
            raise SystemExit(f"❌ دسترسی به {ABR_HOST} ممکن نشد: {exc}")
        if not data.get("access"):
            raise SystemExit(f"❌ پاسخ رفرش توکن، access ندارد: {data}")
        self.access = data["access"]
        self.obtained = time.time()
        self.refreshes += 1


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

    token = Token(abr_token())
    cfg = ftp_config()

    workdir = args.workdir
    os.makedirs(workdir, exist_ok=True)
    deadline = time.time() + args.time_budget * 60

    done = skipped = failed = 0
    moved_bytes = 0
    failures = []

    print(f"shard {args.shard}: {len(files)} files, "
          f"{shard['bytes'] / 1073741824:.2f} GiB, budget {args.time_budget} min",
          flush=True)

    ftp = ftp_connect(cfg)
    try:
        for i, f in enumerate(files, 1):
            if time.time() > deadline:
                print(f"\n! time budget reached after {i - 1} files -- "
                      f"remaining work resumes on the next run", flush=True)
                break

            remote = posixpath.join(cfg["base"].rstrip("/"),
                                    f["path"].lstrip("/"))
            tag = f"[{args.shard}:{i}/{len(files)}]"
            local = os.path.join(workdir, f"{f['id']}__{os.path.basename(f['path'])}")

            # already uploaded on an earlier run?  then never download it
            try:
                if ftp_size(ftp, remote) == f["size"]:
                    skipped += 1
                    print(f"{tag} skip (already on server) {f['path']}", flush=True)
                    continue
            except Exception:                        # noqa: BLE001
                pass

            print(f"{tag} {f['size'] / 1048576:.1f} MiB  {f['path']}", flush=True)
            try:
                # keep the runner disk free: one file at a time, always cleaned up
                free = shutil.disk_usage(workdir).free
                if free < f["size"] + 512 * 1048576:
                    print(f"{tag} ! not enough disk ({free / 1073741824:.1f} GiB free), "
                          f"stopping", flush=True)
                    break

                download(f["hash"], local, f["size"], token, deadline)
                result = ftp_upload(ftp, local, remote, f["size"])
                moved_bytes += f["size"]
                if result == "skipped":
                    skipped += 1
                else:
                    done += 1
                print(f"{tag} ok ({result})", flush=True)
            except TimeoutError:
                print(f"{tag} ! time budget hit, will resume next run", flush=True)
                break
            except Exception as e:                   # noqa: BLE001
                failed += 1
                failures.append({"path": f["path"], "error": str(e)[:300]})
                print(f"{tag} FAILED: {e}", flush=True)
                try:
                    ftp.close()
                except Exception:                    # noqa: BLE001
                    pass
                try:
                    ftp = ftp_connect(cfg)           # server may have dropped us
                except Exception as e2:              # noqa: BLE001
                    print(f"{tag} reconnect failed: {e2}", flush=True)
            finally:
                # the whole point: nothing is kept between files
                for p in (local,):
                    try:
                        if os.path.exists(p):
                            os.remove(p)
                    except OSError:
                        pass
    finally:
        try:
            ftp.quit()
        except Exception:                            # noqa: BLE001
            pass

    summary = {
        "shard": args.shard,
        "uploaded": done,
        "skipped": skipped,
        "failed": failed,
        "moved_gib": round(moved_bytes / 1073741824, 2),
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
    r.set_defaults(func=cmd_run)

    c = sub.add_parser("check")
    c.set_defaults(func=cmd_check)

    args = ap.parse_args()
    sys.exit(args.func(args) or 0)


if __name__ == "__main__":
    main()
