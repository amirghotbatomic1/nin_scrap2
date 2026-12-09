"""دانلود مجدد ویدیوهای مقالات از یوتیوب و آپلود روی FTP جدید (FTP2)

لینک‌های قبلی (video_url / local_video_path / local_trailer_url) و متن پست‌ها دست نمی‌خورند؛
فقط ستون ftp2_video_url پر می‌شود. ترتیب کار از جدیدترین به قدیمی‌تر است.
ویدیوهای بزرگ‌تر از MAX_SIZE_MB روی سایت «رد شده» علامت می‌خورند تا دیگر در لیست نیایند.

متغیرهای محیطی:
    SITE_URL            آدرس سایت
    SYNC_API_TOKEN      توکن همگام‌سازی (X-SYNC-TOKEN)
    YOUTUBE_COOKIES     محتوای فایل کوکی یوتیوب (اختیاری)
    FTP_HOST / FTP_PORT / FTP_USER / FTP_PASSWORD / FTP_BASE_PATH / FTP_SECURE / DOWNLOAD_BASE_URL
                        همان‌های ftp_uploader.py؛ در ورک‌فلو از سکرت‌های FTP2_* پر می‌شوند
    LIMIT               تعداد آیتم در این اجرا (پیش‌فرض 15)
    TYPE                all یا posts
    FOLDER              پوشه مقصد روی FTP جدید (پیش‌فرض Videos)
    MAX_SIZE_MB         سقف حجم ویدیو؛ بزرگ‌تر از این رد می‌شود و آپلود نمی‌شود (پیش‌فرض 150)
    INCLUDE_SKIPPED     true برای اینکه آیتم‌های «رد شده» هم دوباره در لیست بیایند
    DRY_RUN             true برای فقط نمایش لیست
    FORCE               true برای دانلود/آپلود مجدد بدون توجه به فایل موجود
"""

import os
import re
import sys
import tempfile
import time

import requests

# download_video و upload_to_ftp از ورکر فعلی استفاده می‌شوند تا کد تکرار نشود
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import worker as downloader  # noqa: E402

SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")
SYNC_API_TOKEN = os.environ.get("SYNC_API_TOKEN", "")
YOUTUBE_COOKIES_DATA = os.environ.get("YOUTUBE_COOKIES", "")

LIMIT = max(1, int(os.environ.get("LIMIT") or 15))
TYPE = (os.environ.get("TYPE") or "all").strip().lower()
FOLDER = (os.environ.get("FOLDER") or "Videos").strip() or "Videos"

# ویدیوهای بزرگ‌تر از این حجم آپلود نمی‌شوند و رد می‌شوند (0 یعنی بدون سقف)
try:
    MAX_SIZE_MB = float(os.environ.get("MAX_SIZE_MB") or 150)
except ValueError:
    MAX_SIZE_MB = 150.0

DRY_RUN = (os.environ.get("DRY_RUN") or "").strip().lower() in ("1", "true", "yes", "on")
FORCE = (os.environ.get("FORCE") or "").strip().lower() in ("1", "true", "yes", "on")
INCLUDE_SKIPPED = (os.environ.get("INCLUDE_SKIPPED") or "").strip().lower() in ("1", "true", "yes", "on")

SUMMARY_FILE = os.path.join(
    os.environ.get("GITHUB_WORKSPACE") or os.path.dirname(os.path.abspath(__file__)),
    "ftp2_summary.md",
)


def headers():
    return {
        "X-SYNC-TOKEN": SYNC_API_TOKEN,
        "Accept": "application/json",
    }


def get_pending():
    url = f"{SITE_URL}/api/v1/sync/pending-ftp2-videos"
    params = {
        "limit": LIMIT,
        "type": TYPE,
        "include_skipped": "1" if INCLUDE_SKIPPED else "0",
        "force": "1" if FORCE else "0",
    }
    print(f"📡 دریافت لیست از: {url} (limit={LIMIT}, type={TYPE}, force={'1' if FORCE else '0'})")

    res = requests.get(url, headers=headers(), params=params, timeout=30)
    if res.status_code != 200:
        print(f"❌ خطای سرور ({res.status_code}): {res.text}")
        return None, {}, {}, []

    data = res.json()
    return (
        data.get("data", []),
        data.get("remaining", {}) or {},
        data.get("without_youtube_source", {}) or {},
        data.get("without_youtube_source_items", []) or [],
    )


def skip_ftp2(item_type, item_id, reason):
    """آیتم را روی سایت «رد شده» علامت می‌زند تا از لیست در انتظار بیرون برود"""
    url = f"{SITE_URL}/api/v1/sync/skip-ftp2-video"
    payload = {"type": item_type, "id": item_id, "reason": reason}

    try:
        res = requests.post(url, headers={**headers(), "Content-Type": "application/json"}, json=payload, timeout=30)
    except Exception as exc:
        print(f"   ⚠️ ثبت «رد شده» ناموفق بود: {exc}")
        return False

    if res.status_code == 200:
        print("   🚫 روی سایت «رد شده» علامت خورد و از لیست بیرون رفت.")
        return True

    print(f"   ⚠️ ثبت «رد شده» ناموفق بود ({res.status_code}): {res.text}")
    return False


def save_ftp2_url(item_type, item_id, public_url):
    url = f"{SITE_URL}/api/v1/sync/save-ftp2-video-url"
    payload = {"type": item_type, "id": item_id, "public_url": public_url}

    res = requests.post(url, headers={**headers(), "Content-Type": "application/json"}, json=payload, timeout=30)
    if res.status_code == 200:
        print(f"✅ لینک در ستون ftp2_video_url ثبت شد: {public_url}")
        return True

    print(f"❌ خطای ثبت لینک ({res.status_code}): {res.text}")
    return False


def prepare_cookies():
    """کوکی یوتیوب از Secret گیت‌هاب یا فایل کنار اسکریپت"""
    if YOUTUBE_COOKIES_DATA.strip():
        cookie_file = tempfile.NamedTemporaryFile(mode="w", delete=False, suffix=".txt")
        cookie_file.write(YOUTUBE_COOKIES_DATA)
        cookie_file.close()
        print("🍪 کوکی‌های یوتیوب از Secret بارگذاری شدند.")
        return cookie_file.name, True

    for name in ("cookies.txt", "youtube_cookies.txt"):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), name)
        if os.path.exists(path):
            print(f"🍪 فایل کوکی شناسایی شد: {path}")
            return path, False

    return None, False


def write_summary(lines):
    try:
        with open(SUMMARY_FILE, "w", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
    except Exception as exc:
        print(f"⚠️ نوشتن خلاصه ناموفق بود: {exc}")


def main():
    print("========================================")
    print("🎬 دانلود مجدد ویدیوها → FTP جدید (FTP2)")
    print("========================================")
    print(f"📏 سقف حجم ویدیو: {MAX_SIZE_MB:g} مگابایت")
    print(
        "🔁 حالت FORCE: جدیدترین آیتم‌ها دانلود و آپلود مجدد می‌شوند"
        if FORCE
        else "🎯 فقط آیتم‌هایی که ftp2_video_url خالی دارند"
    )

    if not SITE_URL:
        print("❌ متغیر SITE_URL تنظیم نشده است.")
        return 1

    if not FORCE and not os.environ.get("FTP_HOST"):
        print("❌ متغیر FTP_HOST (از سکرت FTP2_HOST) تنظیم نشده است.")
        return 1

    pending, remaining, without_source, without_items = get_pending()
    if pending is None:
        return 1

    remaining_text = ", ".join(f"{key}: {value}" for key, value in remaining.items() if value) or "—"
    without_source_text = ", ".join(f"{key}: {value}" for key, value in without_source.items() if value) or "—"

    summary = [
        "### 🎬 دانلود مجدد ویدیوها روی FTP جدید",
        f"- **زمان اجرا:** {time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime())} UTC",
        f"- **حالت:** {'DRY-RUN' if DRY_RUN else 'اجرای واقعی'} — پوشه `{FOLDER}`",
        f"- **سقف حجم:** {MAX_SIZE_MB:g} مگابایت (بزرگ‌ترها رد می‌شوند)",
        f"- **باقی‌مانده:** {remaining_text}",
        f"- **بدون لینک یوتیوب در همین اجرا:** {without_source_text}",
    ]

    print(f"📊 در انتظار روی سایت: {remaining_text}")
    if any(without_source.values()):
        print(f"⚠️ در همین بازه، این آیتم‌ها لینک یوتیوب قابل استخراج نداشتند: {without_source_text}")
        for row in without_items[:10]:
            print(
                f"   ↪️ {row.get('type')} #{row.get('id')} «{row.get('title')}» "
                f"— video_url: {row.get('video_url') or '—'}"
            )
        print("   💡 اگر آدرس بالا یوتیوب است، همان را بفرست تا الگوی تشخیص اضافه شود.")

    if not pending:
        print("🎉 هیچ آیتمی با ftp2_video_url خالی و منبع یوتیوب پیدا نشد.")
        summary.append("- ✅ همه ویدیوها قبلاً روی FTP جدید آپلود شده‌اند.")
        write_summary(summary)
        return 0

    print(f"📋 {len(pending)} آیتم برای پردازش (از جدیدترین).\n")

    cookie_path, temporary_cookie = prepare_cookies()

    done = 0
    failed = 0
    skipped = 0

    with tempfile.TemporaryDirectory() as temp_dir:
        for index, item in enumerate(pending, 1):
            item_type = item.get("type")
            item_id = item.get("id")
            title = item.get("title") or "بدون عنوان"
            youtube_url = item.get("youtube_url")

            print(f"[{index}/{len(pending)}] {item_type} #{item_id}: {title}")
            print(f"   🔗 منبع یوتیوب: {youtube_url}")

            if DRY_RUN:
                summary.append(f"- 🔍 ({item_type} #{item_id}) {title} — {youtube_url}")
                skipped += 1
                continue

            try:
                downloaded = downloader.download_video(
                    youtube_url, temp_dir, cookie_path, max_size_mb=MAX_SIZE_MB
                )
                if not downloaded or not os.path.exists(downloaded):
                    print("   ⚠️ دانلود ناموفق بود؛ آیتم رد شد.")
                    summary.append(f"- ❌ دانلود ناموفق: ({item_type} #{item_id}) {title}")
                    failed += 1
                    continue

                size_mb = os.path.getsize(downloaded) / (1024 * 1024)
                if MAX_SIZE_MB > 0 and size_mb > MAX_SIZE_MB:
                    print(
                        f"   ⏭️ حجم ویدیو {size_mb:.1f} مگ است "
                        f"(سقف {MAX_SIZE_MB:g} مگ)؛ آپلود نشد و رد شد."
                    )
                    os.remove(downloaded)

                    # روی سایت «رد شده» ثبت می‌شود تا دیگر در لیست در انتظار نیاید
                    marked = skip_ftp2(
                        item_type,
                        item_id,
                        f"حجم ویدیو {size_mb:.1f} مگ بیشتر از سقف {MAX_SIZE_MB:g} مگ بود",
                    )
                    summary.append(
                        f"- ⏭️ حجم بیش از {MAX_SIZE_MB:g} مگ ({size_mb:.1f} مگ): "
                        f"({item_type} #{item_id}) {title}"
                        + ("" if marked else " — ثبت «رد شده» ناموفق")
                    )
                    skipped += 1
                    continue

                public_url = downloader.upload_to_ftp(downloaded, folder_name=FOLDER, force=FORCE)
                if not public_url:
                    print("   ⚠️ آپلود روی FTP جدید ناموفق بود.")
                    summary.append(f"- ❌ آپلود ناموفق: ({item_type} #{item_id}) {title}")
                    failed += 1
                elif save_ftp2_url(item_type, item_id, public_url):
                    done += 1
                    summary.append(f"- ✅ ({item_type} #{item_id}) {title} → {public_url}")
                else:
                    failed += 1

                if os.path.exists(downloaded):
                    os.remove(downloaded)
            except downloader.VideoTooLargeError as exc:
                # حجم ویدیو از سقف بیشتر است: قبل از دانلود رد می‌شود و آیتم روی سایت «رد شده» ثبت می‌شود
                print(f"   ⏭️ {exc}")
                marked = skip_ftp2(item_type, item_id, str(exc))
                summary.append(
                    f"- ⏭️ حجم بیش از {MAX_SIZE_MB:g} مگ: ({item_type} #{item_id}) {title}"
                    + ("" if marked else " — ثبت «رد شده» ناموفق")
                )
                skipped += 1
            except Exception as exc:
                print(f"   ❌ خطا در پردازش: {exc}")
                summary.append(f"- ❌ خطا: ({item_type} #{item_id}) {title} — {exc}")
                failed += 1

            time.sleep(2)

    if temporary_cookie and cookie_path and os.path.exists(cookie_path):
        os.remove(cookie_path)

    summary.extend([
        "",
        f"- **موفق:** {done}",
        f"- **ناموفق:** {failed}",
        f"- **رد شده / فقط لیست:** {skipped}",
    ])
    write_summary(summary)

    print("\n🏁 پایان اجرا.")
    print(f"   ✅ موفق: {done} | ❌ ناموفق: {failed} | ⏭️ رد شده: {skipped}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
