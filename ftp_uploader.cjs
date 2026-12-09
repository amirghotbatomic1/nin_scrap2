#!/usr/bin/env node

/**
 * آپلودر هاست دانلود (FTP / FTPS) برای اسکریپت‌های Node
 *
 * این فایل پوسته‌ای نازک دور ftp_uploader.py است تا مسیر آپلود بازی و ویدیو یکی باشد:
 * ساخت پوشه‌های تودرتو، ادامه آپلود نیمه‌کاره، بررسی حجم فایل و ساخت لینک عمومی
 * همه در ftp_uploader.py انجام می‌شود و این‌جا فقط خروجی آن خوانده می‌شود.
 *
 * متغیرهای محیطی (GitHub Variables / Secrets):
 *     FTP_HOST            هاست مقصد
 *     FTP_PORT            پیش‌فرض 21
 *     FTP_USER            نام کاربری
 *     FTP_PASSWORD        رمز عبور (Secret)
 *     FTP_BASE_PATH       ریشه آپلود روی هاست (پیش‌فرض /)
 *     FTP_SECURE          true برای FTPS
 *     DOWNLOAD_BASE_URL   آدرس عمومی همان ریشه، مثلا https://dl.example.com/downloads
 *     PYTHON_BIN          مفسر پایتون (پیش‌فرض python3)
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const UPLOADER_SCRIPT = path.join(__dirname, 'ftp_uploader.py');
const PYTHON_BIN = (process.env.PYTHON_BIN || 'python3').trim();

/** فاصله و کوتیشن اضافه‌ای که هنگام کپی مقدارها می‌آید پاک می‌شود */
function clean(value) {
    return (value || '').trim().replace(/^['"]|['"]$/g, '').trim();
}

const FTP_HOST = clean(process.env.FTP_HOST);
const FTP_PORT = clean(process.env.FTP_PORT) || '21';
const DOWNLOAD_BASE_URL = clean(process.env.DOWNLOAD_BASE_URL).replace(/\/$/, '');

/** نام متغیرهای لازم که خالی مانده‌اند */
function missingConfig() {
    const required = {
        FTP_HOST,
        FTP_USER: clean(process.env.FTP_USER),
        FTP_PASSWORD: clean(process.env.FTP_PASSWORD),
        DOWNLOAD_BASE_URL,
    };
    return Object.keys(required).filter(key => !required[key]);
}

/** اگر تنظیمات FTP کامل نباشد، خطا می‌دهد تا اجرا با لینک خراب ادامه پیدا نکند */
function assertConfig() {
    const missing = missingConfig();
    if (missing.length > 0) {
        throw new Error(
            `تنظیمات هاست دانلود کامل نیست؛ این‌ها خالی هستند: ${missing.join(', ')} — ` +
            'حداقل FTP_HOST, FTP_USER, FTP_PASSWORD و DOWNLOAD_BASE_URL لازم است ' +
            '(Settings → Secrets and variables → Actions).'
        );
    }
}

/** خلاصه مقصد آپلود، برای گزارش آغاز اجرا */
function describeConfig() {
    const missing = missingConfig();
    if (missing.length > 0) {
        console.warn(`⚠️ تنظیمات هاست دانلود ناقص است (${missing.join(', ')}); آپلود ممکن نیست.`);
        return;
    }
    console.log(`☁️ مقصد آپلود: ${FTP_HOST}:${FTP_PORT} → ${clean(process.env.FTP_BASE_PATH) || '/'}`);
    console.log(`🌐 آدرس عمومی فایل‌ها: ${DOWNLOAD_BASE_URL}/<folder>/<file>`);
}

/** آخرین خطوط خروجی، برای پیام خطا */
function tail(output, lines = 6) {
    return output.split('\n').filter(line => line.trim()).slice(-lines).join('\n');
}

/** ftp_uploader.py را اجرا می‌کند؛ خروجی‌اش زنده چاپ می‌شود و در پایان برمی‌گردد */
function runUploader(args) {
    return new Promise((resolve, reject) => {
        const child = spawn(PYTHON_BIN, [UPLOADER_SCRIPT, ...args], { cwd: __dirname, env: process.env });
        let output = '';

        child.stdout.on('data', (chunk) => {
            output += chunk.toString();
            process.stdout.write(chunk);
        });
        child.stderr.on('data', (chunk) => {
            output += chunk.toString();
            process.stderr.write(chunk);
        });
        child.on('error', (err) => {
            reject(new Error(`اجرای آپلودر FTP ناموفق بود (${PYTHON_BIN}): ${err.message}`));
        });
        child.on('close', (code) => {
            if (code === 0) resolve(output);
            else reject(new Error(tail(output) || `آپلودر FTP با کد ${code} بسته شد.`));
        });
    });
}

/**
 * آپلود یک فایل به هاست دانلود
 *
 * پوشه‌های تودرتو (مثل Nintendo_Switch/Game/Base_Game) روی هاست ساخته می‌شوند.
 * اگر فایل با همین حجم از قبل روی هاست باشد، ftp_uploader.py دوباره آپلود نمی‌کند
 * مگر options.force برابر true باشد (آن وقت از ابتدا بازنویسی می‌شود).
 *
 * @param {string} localPath         مسیر فایل محلی
 * @param {string} folder            پوشه مقصد روی هاست
 * @param {string|null} customName    نام فایل روی هاست (پیش‌فرض نام فایل محلی)
 * @param {{ force?: boolean }} options
 * @returns {Promise<{name: string, size: number, folder: string, public_url: string}>}
 */
async function uploadFileToFtp(localPath, folder, customName = null, options = {}) {
    if (!fs.existsSync(localPath)) {
        throw new Error(`فایل محلی پیدا نشد: ${localPath}`);
    }
    if (!fs.existsSync(UPLOADER_SCRIPT)) {
        throw new Error(`اسکریپت آپلود FTP پیدا نشد: ${UPLOADER_SCRIPT}`);
    }

    assertConfig();

    const name = customName || path.basename(localPath);
    const size = fs.statSync(localPath).size;
    const args = ['--file', localPath, '--folder', folder, '--name', name];
    if (options.force) args.push('--force');

    const output = await runUploader(args);
    const match = output.match(/Public Link:\s*(https?:\/\/[^\s]+)/);
    if (!match) {
        throw new Error(`آپلود انجام شد اما لینک عمومی در خروجی آپلودر نبود: ${name}`);
    }

    return { name, size, folder, public_url: match[1].trim() };
}

module.exports = {
    uploadFileToFtp,
    assertConfig,
    describeConfig,
    missingConfig,
};
