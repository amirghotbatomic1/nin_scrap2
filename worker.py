import os
import sys
import re
import requests
import yt_dlp
import tempfile
import time
import ftplib

import subprocess
import json

# متغیرهای محیطی دریافتی از گیت‌هاب یا فایل .env
SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")
SYNC_API_TOKEN = os.environ.get("SYNC_API_TOKEN", "")
YOUTUBE_COOKIES_DATA = os.environ.get("YOUTUBE_COOKIES", "")

# تنظیمات آپلود در هاست اشتراکی از طریق FTP
FTP_HOST = os.environ.get("FTP_HOST", "").strip()
FTP_USER = os.environ.get("FTP_USER", "").strip()
FTP_PASSWORD = os.environ.get("FTP_PASSWORD", "")
FTP_PORT = int(os.environ.get("FTP_PORT") or 21)
# مسیر پوشه ویدیوها روی هاست، نسبت به ریشه‌ای که با FTP وارد می‌شوید
FTP_REMOTE_DIR = (os.environ.get("FTP_REMOTE_DIR") or "public_html/uploads/videos").strip("/")
# آدرس عمومی همان پوشه؛ اگر خالی باشد از SITE_URL ساخته می‌شود
FTP_PUBLIC_URL = os.environ.get("FTP_PUBLIC_URL", "").rstrip("/")
# در صورت نیاز هاست به FTPS یا حالت فعال (Active) این دو را true کنید
FTP_SECURE = (os.environ.get("FTP_SECURE") or "false").lower() in ("1", "true", "yes")
FTP_PASSIVE = (os.environ.get("FTP_PASSIVE") or "true").lower() in ("1", "true", "yes")
FTP_TIMEOUT = int(os.environ.get("FTP_TIMEOUT") or 120)

def get_pending_videos():
    url = f"{SITE_URL}/api/v1/sync/pending-videos"
    headers = {
        "X-SYNC-TOKEN": SYNC_API_TOKEN,
        "Accept": "application/json"
    }
    try:
        print(f"📡 دریافت لیست ویدیوهای در انتظار از: {url}")
        res = requests.get(url, headers=headers, timeout=15)
        if res.status_code == 200:
            data = res.json()
            return data.get("data", [])
        else:
            print(f"❌ خطای سرور ({res.status_code}): {res.text}")
            return []
    except Exception as e:
        print(f"❌ خطا در اتصال به سایت: {e}")
        return []

def download_video(url, output_dir, cookie_path=None):
    os.makedirs(output_dir, exist_ok=True)
    
    # تبدیل لینک به فرمت استاندارد watch
    match = re.search(r"(?:v=|\/embed\/|youtu\.be\/)([a-zA-Z0-9_-]{11})", url)
    target_url = f"https://www.youtube.com/watch?v={match.group(1)}" if match else url

    print(f"🎬 در حال دانلود ویدیو از: {target_url}")
    
    ydl_opts = {
        # کیفیت بهینه تا حداکثر 1080p با کدک H.264/AAC (مناسب اینستاگرام و لود سریع در اینترنت ایران)
        'format': (
            'bestvideo[height<=1080][vcodec^=avc1]+bestaudio[ext=m4a]/'
            'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/'
            'bestvideo[height<=1080]+bestaudio/'
            'best[height<=1080]/best'
        ),
        'merge_output_format': 'mp4',
        'postprocessor_args': {
            'merger': ['-movflags', '+faststart'],
        },
        'outtmpl': os.path.join(output_dir, '%(id)s.%(ext)s'),
        'quiet': False,
        'no_warnings': False,
        'remote_components': ['ejs:github'],
        'age_limit': 99,
    }

    # در صورت وجود فایل کوکی اختصاصی
    if cookie_path and os.path.exists(cookie_path):
        print(f"🍪 استفاده از فایل کوکی: {cookie_path}")
        ydl_opts['cookiefile'] = cookie_path

    def _attempt_download(opts):
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target_url, download=True)
            video_id = info.get('id')
            title = info.get('title')
            requested_downloads = info.get('requested_downloads') or []
            file_path = requested_downloads[0].get('filepath') if requested_downloads else None
            if not file_path or not os.path.exists(file_path):
                mp4_path = os.path.join(output_dir, f"{video_id}.mp4")
                ext = info.get('ext', 'mp4')
                file_path = mp4_path if os.path.exists(mp4_path) else os.path.join(output_dir, f"{video_id}.{ext}")

            print(f"\n✅ دانلود با موفقیت کامل شد!")
            print(f"📌 عنوان: {title}")
            print(f"📁 مسیر ذخیره: {file_path}")
            return file_path

    try:
        return _attempt_download(ydl_opts)
    except Exception as e:
        print(f"❌ خطا در دانلود ویدیو: {e}")
        # در صورت خطای 403 یا مشکل کوکی، یک بار بدون کوکی تلاش مجدد شود
        if 'cookiefile' in ydl_opts:
            print("🔄 تلاش مجدد بدون کوکی (احتمال منقضی شدن YOUTUBE_COOKIES)...")
            fallback_opts = {k: v for k, v in ydl_opts.items() if k != 'cookiefile'}
            try:
                return _attempt_download(fallback_opts)
            except Exception as fallback_err:
                print(f"❌ تلاش مجدد بدون کوکی نیز ناموفق بود: {fallback_err}")
                print("💡 لطفاً مقدار YOUTUBE_COOKIES را در GitHub Secrets با کوکی جدید (از پنجره Incognito) به‌روزرسانی کنید.")
        return None

def public_url_for(file_name):
    """ساخت لینک عمومی فایل آپلودشده روی هاست اشتراکی"""
    if FTP_PUBLIC_URL:
        base = FTP_PUBLIC_URL
    else:
        # public_html/uploads/videos → {SITE_URL}/uploads/videos
        relative_path = re.sub(r"^public_html", "", FTP_REMOTE_DIR)
        base = f"{SITE_URL}/{relative_path.strip('/')}" if relative_path else SITE_URL

    if not base.startswith(("http://", "https://")):
        print("⚠️ هشدار: آدرس عمومی ویدیو ساخته نشد. مقدار FTP_PUBLIC_URL یا SITE_URL را بررسی کنید.")
        return None

    return f"{base.rstrip('/')}/{file_name}"


def connect_ftp():
    """اتصال و ورود به FTP هاست اشتراکی (در صورت نیاز FTPS)"""
    ftp = ftplib.FTP_TLS() if FTP_SECURE else ftplib.FTP()
    ftp.connect(FTP_HOST, FTP_PORT, timeout=FTP_TIMEOUT)
    ftp.login(FTP_USER, FTP_PASSWORD)
    if FTP_SECURE:
        ftp.prot_p()
    ftp.set_pasv(FTP_PASSIVE)
    return ftp


def ensure_remote_dir(ftp, remote_dir):
    """ایجاد پوشه‌های مسیر مقصد در صورت نبودن (به صورت بازگشتی)"""
    current_path = ""
    for part in remote_dir.split("/"):
        if not part:
            continue
        current_path = f"{current_path}/{part}" if current_path else part
        try:
            ftp.mkd(current_path)
            print(f"📁 پوشه روی هاست ایجاد شد: {current_path}")
        except ftplib.error_perm:
            # پوشه از قبل وجود دارد
            pass


def upload_to_ftp(file_path, max_attempts=3):
    """آپلود ویدیو دانلودشده در هاست اشتراکی از طریق FTP و بازگرداندن لینک عمومی"""
    if not FTP_HOST or not FTP_USER or not FTP_PASSWORD:
        print("❌ خطا: متغیرهای FTP_HOST، FTP_USER و FTP_PASSWORD تنظیم نشده‌اند.")
        return None

    file_name = os.path.basename(file_path)
    remote_path = f"{FTP_REMOTE_DIR}/{file_name}" if FTP_REMOTE_DIR else file_name
    file_size = os.path.getsize(file_path)
    public_url = public_url_for(file_name)

    print(f"☁️ در حال آپلود ویدیو ({file_size / (1024 * 1024):.2f} MB) در هاست: {remote_path}")

    for attempt in range(1, max_attempts + 1):
        ftp = None
        try:
            ftp = connect_ftp()
            ensure_remote_dir(ftp, FTP_REMOTE_DIR)

            # اگر همین فایل با همین حجم از قبل روی هاست هست، دوباره منتقل نمی‌شود
            try:
                if ftp.size(remote_path) == file_size:
                    print("✅ فایل با همین حجم از قبل روی هاست موجود است؛ نیازی به آپلود مجدد نیست.")
                    return public_url
            except ftplib.error_perm:
                pass

            with open(file_path, "rb") as handle:
                ftp.storbinary(f"STOR {remote_path}", handle, blocksize=1024 * 1024)

            try:
                uploaded_size = ftp.size(remote_path)
            except ftplib.error_perm:
                uploaded_size = file_size

            if uploaded_size == file_size:
                print(f"🔗 لینک مستقیم ویدیو روی هاست: {public_url}")
                return public_url

            print(f"⚠️ حجم فایل روی هاست ({uploaded_size}) با فایل محلی ({file_size}) برابر نیست.")
        except Exception as e:
            print(f"❌ تلاش {attempt}/{max_attempts} آپلود FTP ناموفق بود: {e}")
        finally:
            if ftp is not None:
                try:
                    ftp.quit()
                except Exception:
                    try:
                        ftp.close()
                    except Exception:
                        pass

        if attempt < max_attempts:
            print("🔄 تلاش مجدد آپلود پس از ۵ ثانیه...")
            time.sleep(5)

    print("❌ آپلود در هاست اشتراکی ناموفق بود.")
    return None

def save_video_link_to_site(item_type, item_id, public_url):
    """Send public URL to website API to update database"""
    url = f"{SITE_URL}/api/v1/sync/save-video-url"
    headers = {
        "X-SYNC-TOKEN": SYNC_API_TOKEN,
        "Content-Type": "application/json",
        "Accept": "application/json"
    }
    data = {
        "type": item_type,
        "id": item_id,
        "public_url": public_url
    }

    print(f"📡 ارسال لینک ویدیو به سایت: {url}")
    try:
        res = requests.post(url, headers=headers, json=data, timeout=30)
        if res.status_code == 200:
            print(f"✅ لینک ویدیو با موفقیت در دیتابیس سایت ثبت شد: {public_url}")
            return True
        else:
            print(f"❌ خطای ثبت در سایت ({res.status_code}): {res.text}")
            return False
    except Exception as e:
        print(f"❌ خطا در اتصال به سرور سایت: {e}")
        return False

def main():
    print("========================================")
    print("🎮 YouTube to Shared Host (FTP) Sync Worker")
    print("========================================")

    # بررسی تنظیمات FTP هاست اشتراکی
    if not FTP_HOST or not FTP_USER or not FTP_PASSWORD:
        print("⚠️ هشدار: متغیرهای FTP_HOST، FTP_USER و FTP_PASSWORD تنظیم نشده‌اند. لطفاً آن‌ها را در گیت‌هاب Secrets قرار دهید.")
    else:
        print(f"🖥️ مقصد آپلود: {FTP_HOST}:{FTP_PORT} → {FTP_REMOTE_DIR}")

    # تعیین مسیر کوکی
    cookie_path = None
    if YOUTUBE_COOKIES_DATA.strip():
        cookie_file = tempfile.NamedTemporaryFile(mode='w', delete=False, suffix='.txt')
        cookie_file.write(YOUTUBE_COOKIES_DATA)
        cookie_file.close()
        cookie_path = cookie_file.name
        print("🍪 کوکی‌های یوتیوب از Secret گیت‌هاب بارگذاری شدند.")
    else:
        # جستجوی فایل کوکی در مسیرهای مختلف پروژه
        possible_cookie_paths = [
            os.path.join(os.getcwd(), "cookies.txt"),
            os.path.join(os.getcwd(), "youtube_cookies.txt"),
            os.path.join(os.path.dirname(__file__), "..", "..", "cookies.txt"),
            os.path.join(os.path.dirname(__file__), "..", "..", "youtube_cookies.txt"),
            os.path.join(os.path.dirname(__file__), "cookies.txt"),
            os.path.join(os.path.dirname(__file__), "youtube_cookies.txt"),
        ]
        for p in possible_cookie_paths:
            if os.path.exists(p):
                cookie_path = os.path.abspath(p)
                print(f"🍪 فایل کوکی شناسایی شد: {cookie_path}")
                break

    pending_list = get_pending_videos()
    if not pending_list:
        print("🎉 هیچ ویدیوی جدیدی برای دانلود وجود ندارد.")
        return

    print(f"📋 تعداد {len(pending_list)} ویدیو برای پردازش یافت شد.\n")

    with tempfile.TemporaryDirectory() as temp_dir:
        for idx, item in enumerate(pending_list, 1):
            item_type = item.get("type")
            item_id = item.get("id")
            title = item.get("title", "بدون عنوان")
            yt_url = item.get("youtube_url")

            print(f"\n[{idx}/{len(pending_list)}] پردازش: {title} (ID: {item_id}, Type: {item_type})")
            
            try:
                # ۱. دانلود ویدیو با استفاده از کوکی
                downloaded_file = download_video(yt_url, temp_dir, cookie_path)
                
                # ۲. آپلود در هاست اشتراکی از طریق FTP و ثبت لینک در سایت
                if downloaded_file and os.path.exists(downloaded_file):
                    public_url = upload_to_ftp(downloaded_file)
                    if public_url:
                        save_video_link_to_site(item_type, item_id, public_url)
                    else:
                        print("⚠️ آپلود در هاست اشتراکی ناموفق بود.")

                    # پاک کردن فایل موقت پس از آپلود
                    if os.path.exists(downloaded_file):
                        os.remove(downloaded_file)
                else:
                    print("⚠️ دانلود ویدیو ناموفق بود.")
            except Exception as e:
                print(f"❌ خطا در پردازش ویدیو {yt_url}: {e}")

            time.sleep(2)

    # پاک کردن کوکی موقت
    if cookie_path and not cookie_path.endswith("cookies.txt") and not cookie_path.endswith("youtube_cookies.txt") and os.path.exists(cookie_path):
        os.remove(cookie_path)

    print("\n🏁 فرآیند همگام‌سازی به پایان رسید.")

if __name__ == "__main__":
    main()
