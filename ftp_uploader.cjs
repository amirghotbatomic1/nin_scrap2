#!/usr/bin/env node

/**
 * Download-Host FTP Uploader
 *
 * Uploads ROM archives straight to your own download host over FTP/FTPS and
 * builds their public URL from the same folder structure that is uploaded.
 *
 * Uses the `curl` binary that every GitHub Actions runner already ships with, so
 * no extra npm dependency is needed.
 *
 * Environment:
 *   FTP_HOST                FTP server of your download host (e.g. ftp.yourdomain.ir)
 *   FTP_USER                FTP username
 *   FTP_PASSWORD            FTP password
 *   FTP_PORT                FTP port (default 21)
 *   FTP_SECURE              true to use FTPS (default false)
 *   FTP_GAMES_REMOTE_DIR    Folder on the host that holds the ROM files, relative to the FTP root
 *                           (default public_html/downloads/games). If the FTP account is already
 *                           chrooted inside the download folder, set it to e.g. "games" or leave empty.
 *   FTP_GAMES_PUBLIC_URL    REQUIRED. Public base URL of that folder
 *                           (e.g. https://dl.yourdomain.ir/games). Without it the links would be
 *                           built from SITE_URL, which points at the blog, not the download host.
 *   FTP_MAX_ATTEMPTS        Upload attempts per file (default 3)
 *   FTP_CONCURRENCY         Files uploaded at the same time, one connection each (default 3).
 *                           Up to what the host allows; if it closes extra connections, lower it.
 *   FTP_DISABLE_EPSV        true if the host's passive mode needs extended passive turned off
 *   FTP_ACTIVE              true to force active mode (only when passive is blocked by a firewall)
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const FTP_HOST = (process.env.FTP_HOST || '').trim();
const FTP_USER = (process.env.FTP_USER || '').trim();
const FTP_PASSWORD = process.env.FTP_PASSWORD || '';
const FTP_PORT = parseInt(process.env.FTP_PORT || '21', 10) || 21;
// An explicitly empty FTP_GAMES_REMOTE_DIR means "the FTP account is already chrooted
// inside the download folder"; an unset variable keeps the classic cPanel layout.
const FTP_GAMES_REMOTE_DIR = (
    process.env.FTP_GAMES_REMOTE_DIR === undefined
        ? 'public_html/downloads/games'
        : process.env.FTP_GAMES_REMOTE_DIR
).trim().replace(/^\/+|\/+$/g, '');
const FTP_GAMES_PUBLIC_URL = (process.env.FTP_GAMES_PUBLIC_URL || '').replace(/\/+$/g, '');
const FTP_SECURE = /^(1|true|yes)$/i.test(process.env.FTP_SECURE || 'false');
const FTP_DISABLE_EPSV = /^(1|true|yes)$/i.test(process.env.FTP_DISABLE_EPSV || 'false');
const FTP_ACTIVE = /^(1|true|yes)$/i.test(process.env.FTP_ACTIVE || 'false');
const FTP_MAX_ATTEMPTS = parseInt(process.env.FTP_MAX_ATTEMPTS || '3', 10) || 3;
// How many files are uploaded at the same time, each over its own FTP connection
const FTP_CONCURRENCY = Math.max(1, parseInt(process.env.FTP_CONCURRENCY || '3', 10) || 3);

// Listing of a remote folder is cached for the run, and dropped after an upload
const remoteListingCache = new Map();

function hasFtpConfig() {
    return Boolean(FTP_HOST && FTP_USER && FTP_PASSWORD);
}

function assertFtpConfig() {
    if (!hasFtpConfig()) {
        throw new Error('Missing FTP_HOST / FTP_USER / FTP_PASSWORD environment variables.');
    }
}

function formatSize(bytes) {
    const numeric = Number(bytes) || 0;
    if (numeric <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(numeric) / Math.log(1024)), units.length - 1);
    return `${(numeric / Math.pow(1024, index)).toFixed(2)} ${units[index]}`;
}

function publicBaseUrl() {
    if (FTP_GAMES_PUBLIC_URL) return FTP_GAMES_PUBLIC_URL;

    // The download host is a different server from the blog, so the public base
    // URL must be given explicitly; building it from SITE_URL would produce links
    // that point at the blog instead of the download host.
    throw new Error(
        'Missing FTP_GAMES_PUBLIC_URL: set it to the public base URL of the download folder on your own host ' +
        '(e.g. https://dl.yourdomain.ir/games).'
    );
}

function encodePathSegments(folderPath) {
    return String(folderPath || '')
        .split('/')
        .map(segment => segment.trim())
        .filter(Boolean)
        .map(segment => encodeURIComponent(segment))
        .join('/');
}

/**
 * Make a file name safe for FTP transfers and public URLs: spaces, brackets and
 * non-ASCII characters are replaced, so no URL encoding is needed on the server.
 * The same name is produced for every part of an archive, keeping the set
 * consistent.
 */
function toRemoteName(fileName) {
    const cleaned = String(fileName || '')
        .replace(/[^\x20-\x7E]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .replace(/[^A-Za-z0-9._-]/g, '_')
        .replace(/_+/g, '_')
        .replace(/_+(?=\.)/g, '')
        .replace(/_+$/, '')
        .replace(/^[._]+/, '');

    return cleaned || 'file';
}

/**
 * Turn a logical game folder (Nintendo_Switch/Game_Title/Base_Game) into the
 * absolute folder path on the hosting account.
 */
function remoteDirFor(folderPath) {
    const encodedLogicalPath = encodePathSegments(folderPath);
    if (!FTP_GAMES_REMOTE_DIR) return encodedLogicalPath;
    return encodedLogicalPath ? `${FTP_GAMES_REMOTE_DIR}/${encodedLogicalPath}` : FTP_GAMES_REMOTE_DIR;
}

function ftpUrl(remoteDir, fileName) {
    const scheme = FTP_SECURE ? 'ftps' : 'ftp';
    const path = fileName
        ? `${remoteDir}/${encodeURIComponent(fileName)}`
        : `${remoteDir}/`;
    return `${scheme}://${FTP_HOST}:${FTP_PORT}/${path.replace(/^\/+/, '')}`;
}

function publicUrlFor(folderPath, fileName) {
    const encodedLogicalPath = encodePathSegments(folderPath);
    const base = publicBaseUrl();
    return encodedLogicalPath
        ? `${base}/${encodedLogicalPath}/${encodeURIComponent(fileName)}`
        : `${base}/${encodeURIComponent(fileName)}`;
}

function curlBaseArgs() {
    const args = [
        '-sS',
        '--user', `${FTP_USER}:${FTP_PASSWORD}`,
        '--connect-timeout', '30',
        '--retry', '3',
        '--retry-delay', '5'
    ];
    if (FTP_SECURE) args.push('--ssl-reqd');
    // Some hosts advertise a broken extended-passive mode; plain PASV is then the only way
    if (FTP_DISABLE_EPSV) args.push('--disable-epsv');
    // Only for hosts behind a firewall that blocks passive data connections
    if (FTP_ACTIVE) args.push('--ftp-port', '-');
    return args;
}

function runCurl(args) {
    const result = spawnSync('curl', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 32 * 1024 * 1024
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const reason = (result.stderr || '').trim() || `curl exited with code ${result.status}`;
        throw new Error(reason);
    }
    return result.stdout || '';
}

/**
 * Verify that the FTP credentials work and that the destination is fully
 * configured (fails fast before anything is downloaded).
 */
function checkFtpConnection() {
    assertFtpConfig();

    // Fail early when the public base URL is missing: links would otherwise be
    // built at upload time, after hours of downloading and packaging.
    const baseUrl = publicBaseUrl();

    const scheme = FTP_SECURE ? 'ftps' : 'ftp';
    try {
        const listing = runCurl([...curlBaseArgs(), '--list-only', `${scheme}://${FTP_HOST}:${FTP_PORT}/`]);
        const entries = listing.split(/\r?\n/).filter(Boolean).length;
        console.log(`    🖥️ Host: ${FTP_HOST}:${FTP_PORT}${FTP_SECURE ? ' (FTPS)' : ''}`);
        console.log(`    📁 Remote folder: ${FTP_GAMES_REMOTE_DIR || '(FTP root)'}`);
        console.log(`    🔗 Public base URL: ${baseUrl}`);
        return entries;
    } catch (err) {
        throw new Error(`FTP login failed for ${FTP_USER}@${FTP_HOST}:${FTP_PORT} (${err.message})`);
    }
}

/**
 * Names of the files inside a remote folder (empty set when the folder is missing).
 */
function listRemoteNames(remoteDir, { fresh = false } = {}) {
    if (!fresh && remoteListingCache.has(remoteDir)) return remoteListingCache.get(remoteDir);

    let names = new Set();
    try {
        const listing = runCurl([...curlBaseArgs(), '--list-only', ftpUrl(remoteDir)]);
        names = new Set(
            listing
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(Boolean)
                .map(line => line.split('/').filter(Boolean).pop())
        );
    } catch (err) {
        // Folder does not exist yet (first upload) or the host refuses to list it
        names = new Set();
    }

    remoteListingCache.set(remoteDir, names);
    return names;
}

/**
 * Size of a remote file in bytes (null when it cannot be read).
 */
function remoteFileSize(remoteDir, fileName) {
    try {
        const headers = runCurl([...curlBaseArgs(), '--head', ftpUrl(remoteDir, fileName)]);
        const match = headers.match(/Content-Length:\s*(\d+)/i);
        return match ? parseInt(match[1], 10) : null;
    } catch (err) {
        return null;
    }
}

/**
 * Look for an already uploaded copy of the file so a huge ROM does not have to be
 * downloaded and uploaded again.
 * Returns { name, size, public_url } or null.
 */
function findExistingFile(folderPath, candidateNames) {
    if (!hasFtpConfig()) return null;

    const remoteDir = remoteDirFor(folderPath);
    const remoteListing = listRemoteNames(remoteDir);
    if (remoteListing.size === 0) return null;

    // Accept both the raw remote name and its normalized form
    const remoteNames = new Map();
    for (const remoteName of remoteListing) {
        remoteNames.set(remoteName, remoteName);
        remoteNames.set(toRemoteName(remoteName), remoteName);
    }

    const candidates = (Array.isArray(candidateNames) ? candidateNames : [candidateNames])
        .map(name => String(name || '').trim())
        .filter(Boolean);

    for (const candidate of candidates) {
        const remoteName = remoteNames.get(candidate) || remoteNames.get(toRemoteName(candidate));
        if (!remoteName) continue;

        const size = remoteFileSize(remoteDir, remoteName);
        if (size === null) {
            console.log(`    ⚠️ Found "${remoteName}" on host but its size could not be read; it will be uploaded again.`);
            continue;
        }

        console.log(`    🔍 Found existing file on host: ${remoteName} (${formatSize(size)})`);
        return {
            name: remoteName,
            size,
            public_url: publicUrlFor(folderPath, remoteName)
        };
    }

    return null;
}

/**
 * Upload one file to the shared host (folders are created automatically by curl).
 * Returns { name, size, public_url } once the remote size matches the local file.
 */
async function uploadFile(folderPath, filePath, fileName, options = {}) {
    assertFtpConfig();

    if (!fs.existsSync(filePath)) {
        throw new Error(`Local file not found for upload: ${filePath}`);
    }

    const remoteDir = remoteDirFor(folderPath);
    const targetName = toRemoteName(fileName || path.basename(filePath));
    const localSize = fs.statSync(filePath).size;
    const maxAttempts = options.maxAttempts || FTP_MAX_ATTEMPTS;

    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) {
            console.log(`    🔄 [FTP] Retry ${attempt}/${maxAttempts} for "${targetName}"...`);
            await sleep(5000);
        }

        const startedAt = Date.now();
        try {
            await runCurlUpload(filePath, ftpUrl(remoteDir, targetName));
        } catch (uploadErr) {
            lastError = uploadErr;
            continue;
        }

        // The folder now holds a new file, so the cached listing is stale
        remoteListingCache.delete(remoteDir);

        const uploadedSize = remoteFileSize(remoteDir, targetName);
        if (uploadedSize === null) {
            lastError = new Error('Upload finished but the size on the host could not be verified (SIZE command failed).');
            continue;
        }

        if (uploadedSize !== localSize) {
            lastError = new Error(`Size mismatch after upload: host=${uploadedSize} bytes, local=${localSize} bytes.`);
            continue;
        }

        const seconds = Math.max(1, (Date.now() - startedAt) / 1000);
        console.log(`    ✅ Uploaded "${targetName}" (${formatSize(uploadedSize)}) in ${seconds.toFixed(1)}s ~ ${formatSize(uploadedSize / seconds)}/s`);

        return {
            name: targetName,
            size: uploadedSize,
            public_url: publicUrlFor(folderPath, targetName)
        };
    }

    throw lastError || new Error(`Failed to upload "${targetName}" to the shared host.`);
}

/**
 * Upload several files at the same time, each over its own FTP connection.
 * Plain FTP uploads a single file over a single TCP stream, so the extra speed
 * comes from sending different parts (or games) in parallel.
 * Returns { results, failures } with results in the same order as `files`.
 */
async function uploadFiles(folderPath, files, options = {}) {
    assertFtpConfig();

    if (!files || files.length === 0) {
        return { results: [], failures: [] };
    }

    const requested = options.concurrency || FTP_CONCURRENCY;
    const concurrency = Math.max(1, Math.min(requested, files.length));

    // FTP sends one file over one connection, so parallel connections need several files
    const note = concurrency < requested ? ` (limited to ${concurrency} by the number of files to upload)` : '';

    console.log(`🚚 Uploading ${files.length} file(s) over ${concurrency} parallel FTP connection(s)${note}...`);

    if (files.length === 1 && requested > 1) {
        console.log('    ℹ️ FTP cannot split a single file over several connections; only a chunked upload API can do that.');
    }

    const results = new Array(files.length).fill(null);
    const failures = [];
    let cursor = 0;

    const worker = async () => {
        while (true) {
            const index = cursor++;
            if (index >= files.length) return;

            const file = files[index];
            const label = file.name || path.basename(file.path);

            try {
                results[index] = await uploadFile(folderPath, file.path, file.name, options);
            } catch (err) {
                console.error(`    ❌ Upload failed for "${label}": ${err.message}`);
                failures.push({ index, name: label, error: err });
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    return { results, failures };
}

function runCurlUpload(filePath, targetUrl) {
    return new Promise((resolve, reject) => {
        const args = [
            ...curlBaseArgs(),
            '--ftp-create-dirs',
            '--speed-limit', '4096',
            '--speed-time', '300',
            '-T', filePath,
            targetUrl
        ];

        const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';

        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('close', code => {
            if (code === 0) return resolve();
            reject(new Error(stderr.trim() || `curl exited with code ${code}`));
        });
    });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
    hasFtpConfig,
    assertFtpConfig,
    formatSize,
    toRemoteName,
    publicBaseUrl,
    remoteDirFor,
    publicUrlFor,
    checkFtpConnection,
    listRemoteNames,
    remoteFileSize,
    findExistingFile,
    uploadFile,
    uploadFiles
};
