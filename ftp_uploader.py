#!/usr/bin/env python3
"""
آپلود فایل به هاست دانلود (FTP / FTPS) — جایگزین hamrahi_uploader.cjs

قرارداد خروجی مثل آپلودر ابر همراهی است تا worker.py بتواند از هر دو استفاده کند:
    python ftp_uploader.py --file /path/to/video.mp4 --folder Videos [--name custom.mp4]
در پایان خط «Public Link: <url>» چاپ می‌شود.

متغیرهای محیطی (GitHub Variables / Secrets):
    FTP_HOST            مثلا dl.example.com
    FTP_PORT            پیش‌فرض 21
    FTP_USER            نام کاربری FTP
    FTP_PASSWORD        رمز عبور FTP (بهتر است Secret باشد)
    FTP_BASE_PATH       ریشه آپلود روی هاست، مثلا /public_html/downloads یا /  (پیش‌فرض /)
    DOWNLOAD_BASE_URL   آدرس عمومی همان ریشه، مثلا https://dl.example.com/downloads
    FTP_SECURE          true برای FTPS (AUTH TLS)
"""

import argparse
import ftplib
import os
import posixpath
import sys
import time
from urllib.parse import quote

BLOCK_SIZE = 1024 * 1024  # ۱ مگابایت در هر بسته، تا هر ارسال قابل ری‌استارت باشد
MAX_ATTEMPTS = 3
CONNECT_TIMEOUT = 60

# بعضی سرورها دستور SIZE را پشتیبانی نمی‌کنند؛ آن وقت بررسی حجم و ادامه آپلود ممکن نیست
SIZE_UNSUPPORTED = False


class UploadError(Exception):
    pass


def _clean(value) -> str:
    """فاصله و کوتیشن اضافه‌ای که هنگام کپی کردن می‌آید را پاک می‌کند"""
    return (value or "").strip().strip("'\"").strip()


def load_config() -> dict:
    # مقادیر گاهی با فاصله یا کوتیشن کپی می‌شوند؛ همان‌جا تمیز می‌شوند
    host = _clean(os.environ.get("FTP_HOST"))
    if not host:
        raise UploadError("FTP_HOST تنظیم نشده است (GitHub Variables).")

    user = _clean(os.environ.get("FTP_USER"))
    if not user:
        raise UploadError("FTP_USER تنظیم نشده است (GitHub Variables).")

    password = _clean(os.environ.get("FTP_PASSWORD"))
    if not password:
        raise UploadError("FTP_PASSWORD تنظیم نشده است (GitHub Secrets).")

    public_base = _clean(os.environ.get("DOWNLOAD_BASE_URL")).rstrip("/")
    if not public_base:
        raise UploadError("DOWNLOAD_BASE_URL تنظیم نشده است؛ همان آدرس عمومی ریشه آپلود است.")

    try:
        port = int(_clean(os.environ.get("FTP_PORT")) or 21)
    except ValueError:
        raise UploadError("FTP_PORT باید عدد باشد.")

    return {
        "host": host,
        "port": port,
        "user": user,
        "password": password,
        "base_path": (os.environ.get("FTP_BASE_PATH") or "/").strip() or "/",
        "public_base": public_base,
        "secure": (os.environ.get("FTP_SECURE") or "").strip().lower() in ("1", "true", "yes", "on"),
    }


def connect(cfg: dict):
    """اتصال و ورود به هاست (FTP یا FTPS)"""
    if cfg["secure"]:
        ftp = ftplib.FTP_TLS()
        ftp.connect(cfg["host"], cfg["port"], timeout=CONNECT_TIMEOUT)
        ftp.login(cfg["user"], cfg["password"])
        ftp.prot_p()
    else:
        ftp = ftplib.FTP()
        ftp.connect(cfg["host"], cfg["port"], timeout=CONNECT_TIMEOUT)
        ftp.login(cfg["user"], cfg["password"])

    ftp.set_pasv(True)
    return ftp


def folder_parts(folder: str) -> list:
    clean = (folder or "").replace("\\", "/")
    return [part for part in clean.split("/") if part and part not in (".", "..")]


def remote_dir(cfg: dict, folder: str) -> str:
    return posixpath.join(cfg["base_path"], *folder_parts(folder))


def ensure_dir(ftp, path: str) -> None:
    """مسیر را از ریشه می‌سازد (معادل mkdir -p)"""
    ftp.cwd("/")
    for part in [p for p in path.split("/") if p]:
        try:
            ftp.cwd(part)
        except ftplib.error_perm:
            ftp.mkd(part)
            ftp.cwd(part)


def remote_size(ftp, name: str):
    global SIZE_UNSUPPORTED
    if SIZE_UNSUPPORTED:
        return None
    try:
        ftp.voidcmd("TYPE I")
        return ftp.size(name)
    except ftplib.Error as exc:
        message = str(exc).lower()
        if message.startswith("500") or "not understood" in message or "unknown command" in message:
            SIZE_UNSUPPORTED = True
            print("ℹ️ سرور FTP دستور SIZE را پشتیبانی نمی‌کند؛ بررسی حجم و ادامه آپلود انجام نمی‌شود.")
        return None


def public_url(cfg: dict, folder: str, name: str) -> str:
    encoded = "/".join(quote(part) for part in folder_parts(folder) + [name])
    return f"{cfg['public_base']}/{encoded}"


def upload_once(cfg: dict, local_path: str, folder: str, name: str, force: bool = False) -> int:
    """یک بار تلاش برای آپلود؛ اگر بخشی از فایل قبلا رفته باشد از همان‌جا ادامه می‌دهد"""
    size = os.path.getsize(local_path)
    ftp = connect(cfg)

    try:
        ensure_dir(ftp, remote_dir(cfg, folder))

        existing = 0 if force else (remote_size(ftp, name) or 0)
        if force:
            print(f"⚡ آپلود مجدد (force): فایل موجود روی هاست بازنویسی می‌شود: {name}")
        if existing == size:
            print(f"ℹ️ فایل با همین حجم از قبل روی هاست هست؛ آپلود لازم نیست: {name}")
            return size
        if existing > size:
            print(f"⚠️ فایل روی هاست بزرگ‌تر است ({existing} > {size})؛ از ابتدا بازنویسی می‌شود.")
            existing = 0
        if existing:
            print(f"↩️ ادامه آپلود از بایت {existing} از {size} ...")

        sent = [existing]

        def progress(block):
            sent[0] += len(block)
            percent = (sent[0] * 100 / size) if size else 100.0
            print(
                f"\r⏳ {percent:5.1f}%  ({sent[0] / 1048576:.1f} / {size / 1048576:.1f} MB)",
                end="",
                flush=True,
            )

        with open(local_path, "rb") as handle:
            if existing:
                handle.seek(existing)
            ftp.storbinary(
                f"STOR {name}",
                handle,
                blocksize=BLOCK_SIZE,
                callback=progress,
                rest=existing or None,
            )
        print()

        uploaded = remote_size(ftp, name)
        if uploaded is None and SIZE_UNSUPPORTED:
            print("⚠️ سرور حجم فایل را برنمی‌گرداند؛ آپلود بدون بررسی حجم پذیرفته شد.")
            return size
        if uploaded != size:
            raise UploadError(f"حجم فایل روی هاست با فایل محلی یکی نیست ({uploaded} != {size}).")

        return uploaded
    finally:
        try:
            ftp.quit()
        except Exception:
            try:
                ftp.close()
            except Exception:
                pass


def upload_file(local_path: str, folder: str = "Videos", custom_name: str = None, force: bool = False) -> dict:
    if not os.path.isfile(local_path):
        raise UploadError(f"فایل محلی پیدا نشد: {local_path}")

    cfg = load_config()
    name = custom_name or os.path.basename(local_path)
    size = os.path.getsize(local_path)
    last_error = None

    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            print(
                f"☁️ آپلود {name} ({size / 1048576:.2f} MB) به {cfg['host']} "
                f"در پوشه {folder} — تلاش {attempt}/{MAX_ATTEMPTS}"
            )
            upload_once(cfg, local_path, folder, name, force=force)
            link = public_url(cfg, folder, name)
            print(f"✅ آپلود کامل شد: {link}")
            return {"name": name, "size": size, "public_url": link, "folder": folder}
        except ftplib.all_errors + (UploadError,) as exc:
            last_error = exc
            print(f"❌ تلاش {attempt} ناموفق بود: {exc}")
            if attempt < MAX_ATTEMPTS:
                time.sleep(5 * attempt)

    raise UploadError(f"آپلود فایل «{name}» پس از {MAX_ATTEMPTS} تلاش ناموفق ماند: {last_error}")


def check_connection(folder: str) -> int:
    cfg = load_config()
    ftp = connect(cfg)
    try:
        target = remote_dir(cfg, folder)
        ensure_dir(ftp, target)
        print(f"✅ اتصال به {cfg['host']}:{cfg['port']} برقرار شد و مسیر «{target}» آماده است.")
        print(f"🌐 لینک عمومی فایل‌ها این شکل خواهد بود: {cfg['public_base']}/{folder}/<file>")
        return 0
    finally:
        try:
            ftp.quit()
        except Exception:
            pass


def main() -> int:
    parser = argparse.ArgumentParser(description="آپلود فایل به هاست دانلود از طریق FTP/FTPS")
    parser.add_argument("--file", "--path", dest="file", default=None, help="مسیر فایل محلی")
    parser.add_argument("--folder", default="Videos", help="پوشه مقصد روی هاست (پیش‌فرض Videos)")
    parser.add_argument("--name", default=None, help="نام فایل روی هاست (پیش‌فرض نام فایل محلی)")
    parser.add_argument("--check", action="store_true", help="فقط اتصال و مسیر مقصد را بررسی کن")
    parser.add_argument("--force", action="store_true", help="آپلود مجدد حتی اگر فایل با همین حجم روی هاست باشد")
    args = parser.parse_args()

    try:
        if args.check:
            return check_connection(args.folder)

        if not args.file:
            print("❌ خطا: مسیر فایل داده نشده است. از --file استفاده کن.")
            return 1

        result = upload_file(args.file, args.folder, args.name, force=args.force)
    except Exception as exc:
        print(f"❌ خطا: {exc}")
        return 1

    print("=============================================")
    print("🎉 UPLOAD COMPLETE!")
    print(f"📁 Target Folder: {result['folder']}")
    print(f"🎬 File:          {result['name']}")
    print(f"📦 File Size:     {result['size'] / 1048576:.2f} MB")
    print(f"🌐 Public Link:  {result['public_url']}")
    print("=============================================")

    output_file = os.environ.get("GITHUB_OUTPUT")
    if output_file:
        with open(output_file, "a", encoding="utf-8") as handle:
            handle.write(f"public_url={result['public_url']}\n")
            handle.write(f"file_name={result['name']}\n")

    return 0


if __name__ == "__main__":
    sys.exit(main())
