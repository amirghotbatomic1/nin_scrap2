import os
import sys
import re
import requests
import yt_dlp
import tempfile
import time

import subprocess
import json

# متغیرهای محیطی دریافتی از گیت‌هاب یا فایل .env
SITE_URL = os.environ.get("SITE_URL", "").rstrip("/")
SYNC_API_TOKEN = os.environ.get("SYNC_API_TOKEN", "")
YOUTUBE_COOKIES_DATA = os.environ.get("YOUTUBE_COOKIES", "")
ABREHAMRAHI_REFRESH_TOKEN = os.environ.get("ABREHAMRAHI_REFRESH_TOKEN", "")
FTP_HOST = os.environ.get("FTP_HOST", "").strip()

# سقف حجم ویدیو (مگابایت): بزرگ‌تر از این، قبل از دانلود رد می‌شود (0 = بدون سقف)
try:
    MAX_SIZE_MB = float(os.environ.get("MAX_SIZE_MB") or 150)
except ValueError:
    MAX_SIZE_MB = 150.0

# آپلودر: ftp (هاست دانلود) یا abrehamrahi (ابر همراهی)
UPLOAD_DRIVER = os.environ.get("UPLOAD_DRIVER", "").strip().lower()
if not UPLOAD_DRIVER:
    # اگر اطلاعات هاست دانلود تنظیم شده باشد، خودکار روی FTP آپلود می‌شود
    UPLOAD_DRIVER = "ftp" if FTP_HOST else "abrehamrahi"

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

class VideoTooLargeError(Exception):
    """ویدیو از سقف حجم تعیین‌شده بزرگ‌تر است (بدون دانلود رد می‌شود)"""


def expected_size_bytes(info_dict):
    """حجم تقریبی فایل نهایی (جمع فرمت‌های انتخابی) به بایت

    اول از filesize / filesize_approx خود یوتیوب، و اگر نبود از مدت ویدیو × بیت‌ریت
    تخمین زده می‌شود تا ویدیوهای بزرگ پیش از شروع دانلود رد شوند.
    """
    formats = info_dict.get('requested_formats') or []
    entries = formats or [info_dict]
    duration = info_dict.get('duration')

    total = 0
    for fmt in entries:
        size = fmt.get('filesize') or fmt.get('filesize_approx')
        if not size:
            bitrate = fmt.get('tbr') or fmt.get('vbr') or fmt.get('abr')
            seconds = fmt.get('duration') or duration
            if bitrate and seconds:
                size = float(bitrate) * 1000 / 8 * float(seconds)
        if not size:
            return None
        total += size

    return total or None


class YtdlLogger:
    """پیام‌های yt-dlp را چاپ می‌کند و قطع شدن دانلود به‌خاطر حجم را ثبت می‌کند"""

    def __init__(self, state):
        self.state = state

    def _write(self, message):
        if 'larger than max-filesize' in message:
            self.state['size_blocked'] = True
        print(message)

    def debug(self, message):
        self._write(message)

    def info(self, message):
        self._write(message)

    def warning(self, message):
        self._write(f"⚠️ {message}")

    def error(self, message):
        self._write(f"❌ {message}")


def probe_size_or_fail(target_url, ydl_opts, max_size_mb):
    """حجم ویدیو را از متادیتا می‌خواند؛ اگر از سقف بیشتر بود، پیش از دانلود رد می‌شود

    یوتی‌تی‌دی‌ال‌پی حجم فرمت‌های انتخابی را می‌دهد (مثل ۲۹ گیگ)، و همان اول
    کار جلوی دانلود گرفته می‌شود تا وقت و پهنای باند تلف نشود.
    """
    max_bytes = int(max_size_mb * 1024 * 1024)
    probe_opts = {
        key: value for key, value in ydl_opts.items()
        if key not in ('max_filesize', 'match_filter', 'logger')
    }
    probe_opts['quiet'] = True
    probe_opts['no_warnings'] = True

    with yt_dlp.YoutubeDL(probe_opts) as ydl:
        info = ydl.extract_info(target_url, download=False)

    size = expected_size_bytes(info or {})
    if not size:
        print("❓ حجم ویدیو از متادیتا معلوم نشد؛ هنگام دانلود بررسی می‌شود.")
        return None

    if size > max_bytes:
        raise VideoTooLargeError(
            f"حجم ویدیو {size / 1048576:.1f} مگ بیشتر از سقف {max_size_mb:g} مگ است؛ دانلود نشد."
        )

    print(f"📏 حجم تقریبی ویدیو: {size / 1048576:.1f} مگ (سقف {max_size_mb:g} مگ)")
    return size


def download_video(url, output_dir, cookie_path=None, max_size_mb=None):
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

    # سقف حجم: قبل از دانلود (و اگر حجم از هدر سرور معلوم شد، همان اول) رد می‌شود
    state = {}
    if max_size_mb and max_size_mb > 0:
        max_bytes = int(max_size_mb * 1024 * 1024)

        def _size_guard(info_dict, incomplete=False):
            if incomplete:
                return None
            size = expected_size_bytes(info_dict)
            if size and size > max_bytes:
                state['too_large'] = size
                return (
                    f"حجم ویدیو {size / 1048576:.1f} مگ بیشتر از سقف "
                    f"{max_size_mb:g} مگ است؛ دانلود نشد."
                )
            return None

        ydl_opts['max_filesize'] = max_bytes
        ydl_opts['match_filter'] = _size_guard

    ydl_opts['logger'] = YtdlLogger(state)

    # در صورت وجود فایل کوکی اختصاصی
    if cookie_path and os.path.exists(cookie_path):
        print(f"🍪 استفاده از فایل کوکی: {cookie_path}")
        ydl_opts['cookiefile'] = cookie_path

    # بررسی حجم از متادیتا، پیش از شروع دانلود
    if max_size_mb and max_size_mb > 0:
        try:
            probe_size_or_fail(target_url, ydl_opts, max_size_mb)
        except VideoTooLargeError as exc:
            print(f"⏭️ {exc}")
            raise
        except Exception as exc:
            print(f"⚠️ خواندن حجم ویدیو ناموفق بود ({exc})؛ دانلود با محدودیت حجم ادامه می‌یابد.")

    def _too_large_error():
        size = state.get('too_large')
        if size:
            message = f"حجم ویدیو {size / 1048576:.1f} مگ بیشتر از سقف {max_size_mb:g} مگ است؛ دانلود نشد."
        else:
            message = f"حجم ویدیو بیشتر از سقف {max_size_mb:g} مگ است؛ دانلود نشد."
        return VideoTooLargeError(message)

    def _attempt_download(opts):
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target_url, download=True)

            # اگر به‌خاطر حجم رد شد، هیچ فایلی ساخته نمی‌شود
            if state.get('too_large') or state.get('size_blocked'):
                raise _too_large_error()

            video_id = info.get('id')
            title = info.get('title')
            requested_downloads = info.get('requested_downloads') or []
            file_path = requested_downloads[0].get('filepath') if requested_downloads else None
            if not file_path or not os.path.exists(file_path):
                mp4_path = os.path.join(output_dir, f"{video_id}.mp4")
                ext = info.get('ext', 'mp4')
                file_path = mp4_path if os.path.exists(mp4_path) else os.path.join(output_dir, f"{video_id}.{ext}")

            if not os.path.exists(file_path):
                print("⚠️ فایلی ساخته نشد (دانلود انجام نشد).")
                return None

            print(f"\n✅ دانلود با موفقیت کامل شد!")
            print(f"📌 عنوان: {title}")
            print(f"📁 مسیر ذخیره: {file_path}")
            return file_path

    try:
        return _attempt_download(ydl_opts)
    except VideoTooLargeError as e:
        print(f"⏭️ {e}")
        raise
    except Exception as e:
        print(f"❌ خطا در دانلود ویدیو: {e}")
        if state.get('too_large') or state.get('size_blocked'):
            raise _too_large_error()
        # در صورت خطای 403 یا مشکل کوکی، یک بار بدون کوکی تلاش مجدد شود
        if 'cookiefile' in ydl_opts:
            print("🔄 تلاش مجدد بدون کوکی (احتمال منقضی شدن YOUTUBE_COOKIES)...")
            fallback_opts = {k: v for k, v in ydl_opts.items() if k != 'cookiefile'}
            try:
                return _attempt_download(fallback_opts)
            except VideoTooLargeError:
                raise
            except Exception as fallback_err:
                print(f"❌ تلاش مجدد بدون کوکی نیز ناموفق بود: {fallback_err}")
                print("💡 لطفاً مقدار YOUTUBE_COOKIES را در GitHub Secrets با کوکی جدید (از پنجره Incognito) به‌روزرسانی کنید.")
        return None

def upload_to_hamrahi(file_path, folder_name="Videos"):
    """Upload downloaded video to AbreHamrahi Cloud using hamrahi_uploader.cjs"""
    if not ABREHAMRAHI_REFRESH_TOKEN:
        print("❌ خطا: متغیر محیطی ABREHAMRAHI_REFRESH_TOKEN تنظیم نشده است.")
        return None

    current_dir = os.path.dirname(os.path.abspath(__file__))
    uploader_script = os.path.join(current_dir, "hamrahi_uploader.cjs")

    if not os.path.exists(uploader_script):
        print(f"❌ خطا: اسکریپت آپلودر ابر همراهی یافت نشد: {uploader_script}")
        return None

    file_size_mb = os.path.getsize(file_path) / (1024 * 1024)
    print(f"☁️ در حال آپلود ویدیو ({file_size_mb:.2f} MB) در پوشه {folder_name} ابر همراهی...")

    try:
        cmd = [
            "node",
            uploader_script,
            "--refresh-token", ABREHAMRAHI_REFRESH_TOKEN,
            "--file", file_path,
            "--folder", folder_name,
            "--concurrency", "4"
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
        output = proc.stdout

        # Find public link from uploader output
        match = re.search(r"Public Link:\s*(https?://[^\s\n]+)", output)
        if match:
            public_url = match.group(1).strip()
            print(f"🔗 لینک مستقیم ابر همراهی دریافت شد: {public_url}")
            return public_url
        else:
            print(f"⚠️ آپلود انجام شد اما لینک پابلیک استخراج نشد. خروجی:\n{output}")
            return None
    except subprocess.CalledProcessError as e:
        print(f"❌ خطای آپلود در ابر همراهی (exit {e.returncode}):\n{e.stderr or e.stdout}")
        return None
    except Exception as e:
        print(f"❌ خطای غیرمنتظره در ارتباط با آپلودر همراهی: {e}")
        return None

def upload_to_ftp(file_path, folder_name="Videos", force=False):
    """Upload downloaded video to the download host over FTP using ftp_uploader.py"""
    current_dir = os.path.dirname(os.path.abspath(__file__))
    uploader_script = os.path.join(current_dir, "ftp_uploader.py")

    if not os.path.exists(uploader_script):
        print(f"❌ خطا: اسکریپت آپلود FTP یافت نشد: {uploader_script}")
        return None

    file_size_mb = os.path.getsize(file_path) / (1024 * 1024)
    print(f"☁️ در حال آپلود ویدیو ({file_size_mb:.2f} MB) در پوشه {folder_name} هاست دانلود...")

    try:
        cmd = [
            sys.executable,
            uploader_script,
            "--file", file_path,
            "--folder", folder_name
        ]
        if force:
            cmd.append("--force")

        proc = subprocess.run(cmd, capture_output=True, text=True)

        if proc.returncode != 0:
            print(f"❌ خطای آپلود FTP (exit {proc.returncode}):\n{proc.stderr or proc.stdout}")
            return None

        # Find public link from uploader output
        match = re.search(r"Public Link:\s*(https?://[^\s\n]+)", proc.stdout)
        if match:
            public_url = match.group(1).strip()
            print(f"🔗 لینک مستقیم هاست دانلود دریافت شد: {public_url}")
            return public_url

        print(f"⚠️ آپلود انجام شد اما لینک پابلیک استخراج نشد. خروجی:\n{proc.stdout}")
        return None
    except Exception as e:
        print(f"❌ خطای غیرمنتظره در ارتباط با آپلودر FTP: {e}")
        return None

def upload_video(file_path, folder_name="Videos"):
    """آپلود ویدیو به مقصد انتخاب‌شده (هاست دانلود یا ابر همراهی)"""
    if UPLOAD_DRIVER == "ftp":
        return upload_to_ftp(file_path, folder_name)
    return upload_to_hamrahi(file_path, folder_name)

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
    print("🎮 YouTube to AbreHamrahi Sync Worker")
    print(f"☁️ مقصد آپلود: {'هاست دانلود (FTP)' if UPLOAD_DRIVER == 'ftp' else 'ابر همراهی'}")
    print(f"📏 سقف حجم ویدیو: {MAX_SIZE_MB:g} مگابایت (بزرگ‌ترها دانلود نمی‌شوند)")
    print("========================================")

    # بررسی تنظیمات مقصد آپلود
    if UPLOAD_DRIVER == "ftp":
        if not FTP_HOST:
            print("⚠️ هشدار: FTP_HOST تنظیم نشده است. آن را در متغیرهای گیت‌هاب (Variables) قرار دهید.")
    elif not ABREHAMRAHI_REFRESH_TOKEN:
        print("⚠️ هشدار: متغیر ABREHAMRAHI_REFRESH_TOKEN تنظیم نشده است. لطفاً آن را در گیت‌هاب Secrets قرار دهید.")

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
                # ۱. دانلود ویدیو با استفاده از کوکی (سقف حجم پیش از دانلود بررسی می‌شود)
                downloaded_file = download_video(
                    yt_url, temp_dir, cookie_path, max_size_mb=MAX_SIZE_MB
                )
                
                # ۲. آپلود در مقصد (هاست دانلود یا ابر همراهی) و ثبت لینک در سایت
                if downloaded_file and os.path.exists(downloaded_file):
                    public_url = upload_video(downloaded_file, folder_name="Videos")
                    if public_url:
                        save_video_link_to_site(item_type, item_id, public_url)
                    else:
                        print("⚠️ آپلود ویدیو ناموفق بود.")

                    # پاک کردن فایل موقت پس از آپلود
                    if os.path.exists(downloaded_file):
                        os.remove(downloaded_file)
                else:
                    print("⚠️ دانلود ویدیو ناموفق بود.")
            except VideoTooLargeError as e:
                print(f"⏭️ {e} — رفتن به ویدیوی بعدی.")
            except Exception as e:
                print(f"❌ خطا در پردازش ویدیو {yt_url}: {e}")

            time.sleep(2)

    # پاک کردن کوکی موقت
    if cookie_path and not cookie_path.endswith("cookies.txt") and not cookie_path.endswith("youtube_cookies.txt") and os.path.exists(cookie_path):
        os.remove(cookie_path)

    print("\n🏁 فرآیند همگام‌سازی به پایان رسید.")

if __name__ == "__main__":
    main()
