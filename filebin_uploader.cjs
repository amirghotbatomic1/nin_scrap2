#!/usr/bin/env node

/**
 * Filebin temporary uploader.
 *
 * Uploads finished archive parts to filebin.net so the GitHub runner no longer
 * has to push multi-gigabyte files over the slow FTP link. The download host
 * cron later pulls the parts from filebin, stores them locally and updates the
 * main site with the final host URLs.
 *
 * Environment:
 *   FILEBIN_BASE_URL     default https://filebin.net
 *   FILEBIN_CID          optional client id header (bin ownership / delete)
 *   FILEBIN_UPLOAD_METHOD  POST (default) or PUT
 *   FILEBIN_MAX_ATTEMPTS default 3
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const BASE_URL = (process.env.FILEBIN_BASE_URL || 'https://filebin.net').replace(/\/+$/, '');
const CID = (process.env.FILEBIN_CID || '').trim();
const MAX_ATTEMPTS = Math.max(1, parseInt(process.env.FILEBIN_MAX_ATTEMPTS || '3', 10) || 3);
const UPLOAD_METHOD = (process.env.FILEBIN_UPLOAD_METHOD || 'POST').toUpperCase() === 'PUT' ? 'PUT' : 'POST';
const RETRY_DELAY_MS = 5000;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
    const numeric = Number(bytes) || 0;
    if (numeric <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(numeric) / Math.log(1024)), units.length - 1);
    return `${(numeric / Math.pow(1024, index)).toFixed(2)} ${units[index]}`;
}

/**
 * Build a safe bin name (lowercase letters, digits and dashes).
 */
function newBinName(label) {
    const slug = String(label || 'ninten2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'ninten2';
    return `${slug}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function extractPublicUrl(decoded, bin, name) {
    if (decoded && typeof decoded === 'object') {
        const candidates = [
            decoded.file,
            decoded.url,
            decoded.download_url,
            decoded.files && decoded.files[0] && (decoded.files[0].file || decoded.files[0].url)
        ];
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) {
                return candidate;
            }
            if (candidate && typeof candidate === 'object' && typeof candidate.url === 'string' && /^https?:\/\//i.test(candidate.url)) {
                return candidate.url;
            }
        }
    }
    return `${BASE_URL}/${encodeURIComponent(bin)}/${encodeURIComponent(name)}`;
}

/**
 * Upload one file to filebin. Resolves with { name, size, public_url }.
 */
function uploadFile(bin, filePath, fileName, options = {}) {
    if (!fs.existsSync(filePath)) {
        return Promise.reject(new Error(`Local file not found for upload: ${filePath}`));
    }

    const name = fileName || path.basename(filePath);
    const size = fs.statSync(filePath).size;
    const url = new URL(`${BASE_URL}/${encodeURIComponent(bin)}/${encodeURIComponent(name)}`);
    const protocol = url.protocol === 'https:' ? https : http;
    const method = options.method || UPLOAD_METHOD;
    const maxAttempts = options.maxAttempts || MAX_ATTEMPTS;

    const attemptOnce = (attemptNumber) => new Promise((resolve, reject) => {
        const started = Date.now();
        let lastLogged = 0;
        let uploaded = 0;

        const headers = {
            'Content-Type': 'application/octet-stream',
            'Content-Length': size,
            'Accept': 'application/json',
            'User-Agent': 'ninten2-filebin-uploader/1.0',
            'filename': name
        };
        if (CID) headers['cid'] = CID;

        const req = protocol.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method,
            headers
        }, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => {
                let decoded = null;
                try { decoded = raw ? JSON.parse(raw) : null; } catch { decoded = null; }

                if (res.statusCode >= 200 && res.statusCode < 300) {
                    const reportedSize = decoded && (decoded.size || (decoded.file && decoded.file.size));
                    if (reportedSize !== undefined && Number(reportedSize) > 0 && Number(reportedSize) !== size) {
                        reject(new Error(`filebin reported size ${reportedSize} but local size is ${size}`));
                        return;
                    }
                    const elapsed = Math.max(0.001, (Date.now() - started) / 1000);
                    console.log(`    ✅ [filebin] ${name} (${formatBytes(size)}) uploaded in ${elapsed.toFixed(1)}s (${formatBytes(size / elapsed)}/s)`);
                    resolve({
                        name,
                        size,
                        public_url: extractPublicUrl(decoded, bin, name)
                    });
                    return;
                }

                const message = decoded && (decoded.message || decoded.error)
                    ? (decoded.message || decoded.error)
                    : `HTTP ${res.statusCode}: ${raw.slice(0, 200)}`;
                const err = new Error(`filebin upload failed (${message})`);
                err.statusCode = res.statusCode;
                err.retryAfter = decoded && decoded.retry_after ? Number(decoded.retry_after) : 0;
                reject(err);
            });
        });

        req.setTimeout(0); // large parts can take a long time

        req.on('error', reject);

        const stream = fs.createReadStream(filePath);
        stream.on('error', (err) => {
            req.destroy(err);
        });
        stream.on('data', (chunk) => {
            uploaded += chunk.length;
            const now = Date.now();
            if (size >= 50 * 1024 * 1024 && now - lastLogged > 15000) {
                lastLogged = now;
                const pct = ((uploaded * 100) / size).toFixed(1);
                console.log(`    📤 [filebin] ${name}: ${pct}% (${formatBytes(uploaded)} / ${formatBytes(size)})`);
            }
        });
        stream.pipe(req);
    });

    return (async () => {
        let lastError = null;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                return await attemptOnce(attempt);
            } catch (err) {
                lastError = err;
                const retryable = !err.statusCode || err.statusCode >= 500 || err.statusCode === 429 || err.statusCode === 408;
                if (attempt < maxAttempts && retryable) {
                    const delay = err.retryAfter ? Math.min(err.retryAfter, 120) * 1000 : RETRY_DELAY_MS * attempt;
                    console.warn(`    ⚠️ [filebin] Attempt ${attempt}/${maxAttempts} failed for "${name}": ${err.message}. Retrying in ${Math.round(delay / 1000)}s...`);
                    await sleep(delay);
                    continue;
                }
                break;
            }
        }
        throw lastError || new Error(`filebin upload failed for ${name}`);
    })();
}

/**
 * Upload files one after another. Returns { results, failures, bin } with results
 * in the same order as `files`. Each result has { name, size, public_url }.
 */
async function uploadFiles(bin, files, options = {}) {
    const targetBin = bin || newBinName(options.label);
    if (!files || files.length === 0) {
        return { results: [], failures: [], bin: targetBin };
    }

    console.log(`☁️ Uploading ${files.length} file(s) to filebin bin "${targetBin}"...`);

    const results = new Array(files.length).fill(null);
    const failures = [];

    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const label = file.name || path.basename(file.path);
        try {
            results[index] = await uploadFile(targetBin, file.path, file.name, options);
        } catch (err) {
            console.error(`    ❌ [filebin] Upload failed for "${label}": ${err.message}`);
            failures.push({ index, name: label, error: err });
        }
    }

    return { results, failures, bin: targetBin };
}

/**
 * Best-effort delete of a filebin bin (after the download host has pulled the files).
 */
function deleteBin(bin) {
    return new Promise((resolve) => {
        if (!bin) return resolve(false);
        const url = new URL(`${BASE_URL}/${encodeURIComponent(bin)}`);
        const protocol = url.protocol === 'https:' ? https : http;
        const headers = {
            'User-Agent': 'ninten2-filebin-uploader/1.0',
            'Accept': 'application/json'
        };
        if (CID) headers['cid'] = CID;
        const req = protocol.request({
            protocol: url.protocol,
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method: 'DELETE',
            headers
        }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
        });
        req.setTimeout(30000, () => req.destroy());
        req.on('error', () => resolve(false));
        req.end();
    });
}

module.exports = {
    newBinName,
    uploadFile,
    uploadFiles,
    deleteBin
};
