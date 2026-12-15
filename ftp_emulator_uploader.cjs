#!/usr/bin/env node

/**
 * Emulator Download-Host FTP Uploader
 *
 * Uploads emulator builds straight to your own download host over FTP/FTPS and
 * builds their public URL from the same folder structure that is uploaded.
 * This replaces the old AbreHamrahi cloud upload for emulators.
 *
 * Layout on the host (logical path -> FTP path):
 *   Nintendo_Switch/Emulators/<Name>/<Version>/<file>
 *   => <FTP_EMULATORS_REMOTE_DIR>/Nintendo_Switch/Emulators/<Name>/<Version>/<file>
 *   => <FTP_EMULATORS_PUBLIC_URL>/Nintendo_Switch/Emulators/<Name>/<Version>/<file>
 *
 * Uses the `curl` binary that every GitHub Actions runner already ships with, so
 * no extra npm dependency is needed.
 *
 * Environment:
 *   FTP_HOST                     FTP server of your download host (e.g. ftp.yourdomain.ir)
 *   FTP_USER                     FTP username
 *   FTP_PASSWORD                 FTP password
 *   FTP_PORT                     FTP port (default 21)
 *   FTP_SECURE                   true to use FTPS (default false)
 *   FTP_EMULATORS_REMOTE_DIR     Folder on the host that holds the emulator files, relative to the
 *                                FTP root (default public_html/downloads). If the FTP account is
 *                                already chrooted inside the download folder, set it to "" (empty).
 *   FTP_EMULATORS_PUBLIC_URL     REQUIRED. Public base URL of that folder
 *                                (e.g. https://ninten2dl.ir/downloads). Without it the links would be
 *                                built from SITE_URL, which points at the blog, not the download host.
 *   FTP_MAX_ATTEMPTS             Upload attempts per file (default 3)
 *   FTP_DISABLE_EPSV             true if the host's passive mode needs extended passive turned off
 *   FTP_ACTIVE                   true to force active mode (only when passive is blocked by a firewall)
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/**
 * First non-empty environment variable among the accepted names, so the job works
 * whether the secret was named FTP_HOST or FTP_SERVER (same for user/password).
 */
function firstEnv(...names) {
    for (const name of names) {
        const value = process.env[name];
        if (value !== undefined && String(value).trim() !== '') return String(value);
    }
    return '';
}

const FTP_HOST = firstEnv('FTP_HOST', 'FTP_SERVER', 'FTP_HOSTNAME', 'FTP_ADDRESS').trim();
const FTP_USER = firstEnv('FTP_USER', 'FTP_USERNAME', 'FTP_LOGIN', 'FTP_ACCOUNT').trim();
// Never trim a password: leading/trailing spaces can be part of it
const FTP_PASSWORD = firstEnv('FTP_PASSWORD', 'FTP_PASS', 'FTP_PWD', 'FTP_SECRET');
const FTP_PORT = parseInt(firstEnv('FTP_PORT') || '21', 10) || 21;

// Same names the YouTube video worker (worker.py) already uses, so the secrets that
// are configured for videos work here without adding anything new:
//   FTP_REMOTE_DIR  e.g. public_html/downloads   (or public_html/uploads/videos)
//   FTP_PUBLIC_URL  e.g. https://ninten2dl.ir/downloads
// Emulator-only overrides (FTP_EMULATORS_*) win when they are set.
// Setting FTP_EMULATORS_REMOTE_DIR=/ means "the FTP account is already chrooted".
const REMOTE_DIR_RAW = firstEnv(
    'FTP_EMULATORS_REMOTE_DIR',
    'FTP_REMOTE_DIR',
    'public_html/downloads'
);
const FTP_EMULATORS_REMOTE_DIR = REMOTE_DIR_RAW.trim().replace(/^\/+|\/+$/g, '');
const FTP_EMULATORS_PUBLIC_URL = firstEnv(
    'FTP_EMULATORS_PUBLIC_URL',
    'FTP_PUBLIC_URL',
    'FTP_DOWNLOAD_PUBLIC_URL'
).trim().replace(/\/+$/g, '');
const FTP_SECURE = /^(1|true|yes)$/i.test(firstEnv('FTP_SECURE') || 'false');
const FTP_DISABLE_EPSV = /^(1|true|yes)$/i.test(firstEnv('FTP_DISABLE_EPSV') || 'false');
const FTP_ACTIVE = /^(1|true|yes)$/i.test(firstEnv('FTP_ACTIVE') || 'false');
const FTP_MAX_ATTEMPTS = parseInt(firstEnv('FTP_MAX_ATTEMPTS') || '3', 10) || 3;

// Listing of a remote folder is cached for the run, and dropped after an upload/delete
const remoteListingCache = new Map();
// Same, but with type + size parsed from LIST (used by cleanup)
const remoteDetailCache = new Map();

function hasFtpConfig() {
    return Boolean(FTP_HOST && FTP_USER && FTP_PASSWORD);
}

/**
 * Names of the FTP-related environment variables that the process can actually see.
 * Used in error messages so a missing secret is obvious from the log.
 */
function visibleFtpEnvNames() {
    return Object.keys(process.env)
        .filter(name => /^FTP/i.test(name))
        .sort();
}

function assertFtpConfig() {
    if (hasFtpConfig()) return;

    const missing = [];
    if (!FTP_HOST) missing.push('FTP_HOST (or FTP_SERVER)');
    if (!FTP_USER) missing.push('FTP_USER (or FTP_USERNAME)');
    if (!FTP_PASSWORD) missing.push('FTP_PASSWORD (or FTP_PASS)');

    const visible = visibleFtpEnvNames();
    throw new Error(
        `Missing FTP credentials: ${missing.join(', ')}.\n` +
        `   FTP_* variables this process can see: ${visible.length ? visible.join(', ') : '(none)'}.\n` +
        `   In GitHub Actions this means the secret was not passed to the step's env: block, ` +
        `or it lives in an Environment that the job does not declare.`
    );
}

function formatSize(bytes) {
    const numeric = Number(bytes) || 0;
    if (numeric <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(numeric) / Math.log(1024)), units.length - 1);
    return `${(numeric / Math.pow(1024, index)).toFixed(2)} ${units[index]}`;
}

function publicBaseUrl() {
    if (FTP_EMULATORS_PUBLIC_URL) return FTP_EMULATORS_PUBLIC_URL;

    // Same fallback as worker.py: drop the leading public_html from the remote dir
    // and append the rest to SITE_URL (public_html/downloads -> {SITE_URL}/downloads).
    const siteUrl = firstEnv('SITE_URL', 'APP_URL').trim().replace(/\/+$/g, '');
    if (siteUrl) {
        const relative = FTP_EMULATORS_REMOTE_DIR
            .replace(/^public_html\/?/i, '')
            .replace(/^\/+|\/+$/g, '');
        const encoded = encodePathSegments(relative);
        return encoded ? `${siteUrl}/${encoded}` : siteUrl;
    }

    throw new Error(
        'Missing FTP_PUBLIC_URL (or FTP_EMULATORS_PUBLIC_URL / SITE_URL): set it to the public base URL ' +
        'of the download folder on your host (e.g. https://ninten2dl.ir/downloads).'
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
 * Turn a logical emulator folder (Nintendo_Switch/Emulators/Lichii/v1.0.0) into
 * the folder path on the hosting account.
 */
function remoteDirFor(folderPath) {
    const encodedLogicalPath = encodePathSegments(folderPath);
    if (!FTP_EMULATORS_REMOTE_DIR) return encodedLogicalPath;
    return encodedLogicalPath ? `${FTP_EMULATORS_REMOTE_DIR}/${encodedLogicalPath}` : FTP_EMULATORS_REMOTE_DIR;
}

function ftpUrl(remoteDir, fileName) {
    const scheme = FTP_SECURE ? 'ftps' : 'ftp';
    const suffix = fileName ? `${remoteDir}/${encodeURIComponent(fileName)}` : `${remoteDir}/`;
    return `${scheme}://${FTP_HOST}:${FTP_PORT}/${suffix.replace(/^\/+/, '')}`;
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
        // Small control commands (CWD/MKD/SIZE) should not wait on Nagle + delayed ACK
        '--tcp-nodelay',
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
    // built at upload time, after the download already happened.
    const baseUrl = publicBaseUrl();

    const scheme = FTP_SECURE ? 'ftps' : 'ftp';
    try {
        const listing = runCurl([...curlBaseArgs(), '--list-only', `${scheme}://${FTP_HOST}:${FTP_PORT}/`]);
        const entries = listing.split(/\r?\n/).filter(Boolean).length;
        console.log(`    🖥️ Host: ${FTP_HOST}:${FTP_PORT}${FTP_SECURE ? ' (FTPS)' : ''}`);
        console.log(`    👤 User: ${FTP_USER}`);
        console.log(`    📁 Remote folder: ${FTP_EMULATORS_REMOTE_DIR || '(FTP root)'}`);
        console.log(`    🔗 Public base URL: ${baseUrl}`);
        return entries;
    } catch (err) {
        throw new Error(`FTP login failed for ${FTP_USER}@${FTP_HOST}:${FTP_PORT} (${err.message})`);
    }
}

/**
 * Names of the files/folders inside a remote folder (empty set when the folder is missing).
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
 * Parse a UNIX-style `ls -l` FTP LIST response into { name, type, size } entries.
 * Returns [] when the server uses a different listing format.
 */
function parseListOutput(text) {
    const entries = [];
    const lineRe = /^([d-])[rwxsStT-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(?:[A-Za-z]{3}\s+\d+\s+[\d:]+|\d{4}-\d{2}-\d{2}\s+[\d:]+)\s+(.+)$/;

    for (const raw of String(text || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        const m = line.match(lineRe);
        if (!m) continue;
        entries.push({
            name: m[3].trim(),
            type: m[1] === 'd' ? 'folder' : 'file',
            size: parseInt(m[2], 10)
        });
    }

    return entries;
}

/**
 * Folder content with types and sizes in ONE connection (LIST). Falls back to
 * name-only listing + SIZE calls when the server's LIST format is unknown.
 */
function listRemoteEntries(remoteDir, { fresh = false } = {}) {
    const cacheKey = `detail::${remoteDir}`;
    if (!fresh && remoteDetailCache.has(cacheKey)) return remoteDetailCache.get(cacheKey);

    let entries = [];
    try {
        entries = parseListOutput(runCurl([...curlBaseArgs(), ftpUrl(remoteDir)]));
    } catch (err) {
        entries = [];
    }

    if (entries.length === 0) {
        const names = listRemoteNames(remoteDir, { fresh: true });
        for (const name of names) {
            const size = remoteFileSize(remoteDir, name);
            entries.push({ name, type: size === null ? 'folder' : 'file', size: size || 0 });
        }
    }

    remoteDetailCache.set(cacheKey, entries);
    return entries;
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
 * True when the remote entry is a file (SIZE succeeds) rather than a folder.
 */
function isRemoteFile(remoteDir, name) {
    return remoteFileSize(remoteDir, name) !== null;
}

/**
 * Look for an already uploaded copy of the file so an emulator build does not
 * have to be downloaded and uploaded again.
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
 * Upload one file to the download host (folders are created automatically by curl).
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

        // On a retry, continue from the bytes already on the host instead of
        // restarting a multi-hundred-MB upload from zero (curl -C - -> APPE).
        let resume = false;
        if (attempt > 1) {
            const remoteSoFar = remoteFileSize(remoteDir, targetName);
            if (remoteSoFar !== null && remoteSoFar > 0 && remoteSoFar < localSize) {
                resume = true;
                console.log(`    ⏯️ Resuming from ${formatSize(remoteSoFar)} (${Math.round((remoteSoFar / localSize) * 100)}% already on host)`);
            }
        }

        const startedAt = Date.now();
        let stats = null;
        try {
            stats = await runCurlUpload(filePath, ftpUrl(remoteDir, targetName), { resume });
        } catch (uploadErr) {
            lastError = uploadErr;
            continue;
        }

        // The folder now holds a new file: keep the cached listing in sync
        const cachedNames = remoteListingCache.get(remoteDir);
        if (cachedNames) cachedNames.add(targetName);
        else remoteListingCache.delete(remoteDir);
        remoteDetailCache.delete(`detail::${remoteDir}`);

        const verifyStartedAt = Date.now();
        const uploadedSize = remoteFileSize(remoteDir, targetName);
        const verifySeconds = (Date.now() - verifyStartedAt) / 1000;
        if (uploadedSize === null) {
            lastError = new Error('Upload finished but the size on the host could not be verified (SIZE command failed).');
            continue;
        }

        if (uploadedSize !== localSize) {
            lastError = new Error(`Size mismatch after upload: host=${uploadedSize} bytes, local=${localSize} bytes.`);
            continue;
        }

        const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000);
        const parts = [];
        if (stats) {
            parts.push(`connect ${stats.timeConnect.toFixed(1)}s`);
            parts.push(`transfer ${stats.timeTotal.toFixed(1)}s ~ ${formatSize(stats.speedUpload)}/s`);
        }
        parts.push(`verify ${verifySeconds.toFixed(1)}s`);
        console.log(
            `    ✅ Uploaded "${targetName}" (${formatSize(uploadedSize)}) in ${seconds.toFixed(1)}s ` +
            `(${parts.join(', ')}) ~ ${formatSize(uploadedSize / seconds)}/s`
        );

        return {
            name: targetName,
            size: uploadedSize,
            public_url: publicUrlFor(folderPath, targetName)
        };
    }

    throw lastError || new Error(`Failed to upload "${targetName}" to the download host.`);
}

/**
 * Upload files one after another, each over a single FTP connection.
 * Returns { results, failures } with results in the same order as `files`.
 */
async function uploadFiles(folderPath, files, options = {}) {
    assertFtpConfig();

    if (!files || files.length === 0) {
        return { results: [], failures: [] };
    }

    console.log(`🚚 Uploading ${files.length} file(s) over FTP...`);

    const results = new Array(files.length).fill(null);
    const failures = [];

    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const label = file.name || path.basename(file.path);

        try {
            results[index] = await uploadFile(folderPath, file.path, file.name, options);
        } catch (err) {
            console.error(`    ❌ Upload failed for "${label}": ${err.message}`);
            failures.push({ index, name: label, error: err });
        }
    }

    return { results, failures };
}

function runCurlUpload(filePath, targetUrl, options = {}) {
    return new Promise((resolve, reject) => {
        const args = [
            ...curlBaseArgs(),
            '--ftp-create-dirs',
            '--speed-limit', '4096',
            '--speed-time', '300'
        ];

        // -C - on FTP upload sends SIZE then APPE, continuing an interrupted transfer
        if (options.resume) args.push('-C', '-');

        args.push(
            '-T', filePath,
            // Machine-readable timing so the log shows where the time actually goes
            '-w', '\n__FTP_STATS__ %{time_connect} %{time_appconnect} %{time_total} %{size_upload} %{speed_upload}',
            targetUrl
        );

        const child = spawn('curl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        let stdout = '';

        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.on('error', reject);
        child.on('close', code => {
            if (code !== 0) {
                return reject(new Error(stderr.trim() || `curl exited with code ${code}`));
            }
            const m = stdout.match(/__FTP_STATS__\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+([\d.]+)/);
            resolve(m ? {
                timeConnect: parseFloat(m[1]),
                timeAppConnect: parseFloat(m[2]),
                timeTotal: parseFloat(m[3]),
                sizeUpload: parseInt(m[4], 10),
                speedUpload: parseFloat(m[5])
            } : null);
        });
    });
}

/**
 * Run raw FTP commands (-Q) against the server. Some hosts only accept absolute
 * paths, others only paths relative to the working directory, so both are tried.
 */
function runQuoteCommand(remoteDir, command, targetName) {
    const absolutePath = `/${remoteDir}/${targetName}`.replace(/\/+/g, '/');
    try {
        runCurl([...curlBaseArgs(), '--list-only', '-Q', `${command} ${absolutePath}`, ftpUrl(remoteDir)]);
        return true;
    } catch (absoluteErr) {
        try {
            runCurl([...curlBaseArgs(), '--list-only', '-Q', `${command} ${targetName}`, ftpUrl(remoteDir)]);
            return true;
        } catch (relativeErr) {
            throw new Error(relativeErr.message || absoluteErr.message);
        }
    }
}

/**
 * Delete a single remote file. Returns true on success.
 */
function deleteRemoteFile(remoteDir, fileName) {
    try {
        runQuoteCommand(remoteDir, 'DELE', fileName);
        remoteListingCache.delete(remoteDir);
        remoteDetailCache.delete(`detail::${remoteDir}`);
        return true;
    } catch (err) {
        console.warn(`    ⚠️ Could not delete "${fileName}" on host: ${err.message}`);
        return false;
    }
}

/**
 * Delete many files of one folder in a SINGLE connection using repeated -Q DELE
 * commands (one login + one round trip per command instead of one login each).
 * Falls back to per-file deletion when the batch call fails.
 */
function deleteRemoteFiles(remoteDir, names) {
    const list = (names || []).filter(Boolean);
    if (list.length === 0) return { deleted: 0, failed: [] };

    const absolute = list.map(name => `DELE /${remoteDir}/${name}`.replace(/\/+/g, '/'));
    try {
        const args = [...curlBaseArgs(), '--list-only'];
        for (const cmd of absolute) args.push('-Q', cmd);
        args.push(ftpUrl(remoteDir));
        runCurl(args);
        remoteListingCache.delete(remoteDir);
        remoteDetailCache.delete(`detail::${remoteDir}`);
        return { deleted: list.length, failed: [] };
    } catch (batchErr) {
        // One bad entry aborts the whole quote chain: retry one by one to keep the rest
        const failed = [];
        for (const name of list) {
            if (!deleteRemoteFile(remoteDir, name)) failed.push(name);
        }
        return { deleted: list.length - failed.length, failed };
    }
}

/**
 * Remove a remote folder with everything inside it (best effort, max 6 levels).
 * Uses one LIST + one batched DELE + one RMD per folder instead of 2 connections per file.
 */
function deleteRemoteFolder(remoteDir, depth = 0) {
    if (depth > 6) return false;

    const entries = listRemoteEntries(remoteDir, { fresh: true });
    const files = entries.filter(e => e.type === 'file').map(e => e.name);
    const folders = entries.filter(e => e.type === 'folder').map(e => e.name);

    if (files.length > 0) {
        deleteRemoteFiles(remoteDir, files);
    }

    for (const folder of folders) {
        deleteRemoteFolder(`${remoteDir}/${folder}`, depth + 1);
    }

    // RMD works on every server; RM is the Pure-FTPd recursive shortcut
    for (const command of ['RMD', 'RM']) {
        try {
            const absolutePath = `/${remoteDir}`.replace(/\/+/g, '/');
            runCurl([...curlBaseArgs(), '--list-only', '-Q', `${command} ${absolutePath}`, ftpUrl('')]);
            remoteListingCache.delete(remoteDir);
            remoteDetailCache.delete(`detail::${remoteDir}`);
            return true;
        } catch (err) {
            if (command === 'RM') {
                console.warn(`    ⚠️ Could not remove folder "${remoteDir}": ${err.message}`);
            }
        }
    }

    return false;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
    hasFtpConfig,
    assertFtpConfig,
    visibleFtpEnvNames,
    formatSize,
    toRemoteName,
    publicBaseUrl,
    remoteDirFor,
    publicUrlFor,
    checkFtpConnection,
    listRemoteNames,
    listRemoteEntries,
    remoteFileSize,
    isRemoteFile,
    findExistingFile,
    uploadFile,
    uploadFiles,
    deleteRemoteFile,
    deleteRemoteFiles,
    deleteRemoteFolder
};
