#!/usr/bin/env node
/**
 * Multi-connection chunked upload client for host-upload-api.php (zero dependencies).
 *
 * CLI (compatible with hamrahi_uploader.cjs output format):
 *   node host_uploader.cjs \
 *     --url https://yourdomain.com/api/host-upload.php \
 *     --token YOUR_SECRET \
 *     --file /path/to/video.mp4 \
 *     --folder Videos \
 *     --concurrency 8
 *
 *   # Multiple files in parallel over a shared connection pool:
 *   node host_uploader.cjs --file part1.rar --file part2.rar --file part3.rar --concurrency 12
 *   node host_uploader.cjs --manifest files.json --concurrency 12
 *
 * Environment variables:
 *   HOST_UPLOAD_URL         Full URL of host-upload-api.php
 *   HOST_UPLOAD_TOKEN       Secret token (falls back to SYNC_API_TOKEN)
 *   HOST_UPLOAD_FOLDER      Default folder (default: Videos)
 *   HOST_UPLOAD_CONCURRENCY Parallel connections (default: 8, max: 32)
 *   HOST_UPLOAD_CHUNK_SIZE  Chunk size, e.g. 4M / 8388608 (auto from server if unset)
 *   HOST_UPLOAD_METHOD      auto | put | post (default: auto; PUT falls back to POST)
 *   HOST_UPLOAD_REQUIRED    'true' -> fail the process on host upload error
 *   HOST_UPLOAD_TIMEOUT     Per-request timeout in ms (default: 120000)
 *
 * Exports:
 *   uploadFileToHost(filePath, folder, options)
 *   uploadFilesToHost(filePaths, folder, options)
 *   isHostUploadEnabled()
 *   mirrorToHost(filePath, folder, name, concurrency)
 *   mirrorAndPickUrl(hamrahiResult, filePath, folder, name, concurrency)
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_TIMEOUT = Number(process.env.HOST_UPLOAD_TIMEOUT || 120000);
const DEFAULT_CONCURRENCY = Number(process.env.HOST_UPLOAD_CONCURRENCY || 8);
const MAX_CONCURRENCY = 32;

function clampConcurrency(value) {
    const n = Number(value || DEFAULT_CONCURRENCY);
    if (!Number.isFinite(n) || n < 1) return 1;
    return Math.min(MAX_CONCURRENCY, Math.floor(n));
}

function parseSize(value) {
    if (value === undefined || value === null || value === '' || value === true) return null;
    const s = String(value).trim().toUpperCase();
    const m = /^(\d+(?:\.\d+)?)\s*(B|K|KB|M|MB|G|GB)?$/.exec(s);
    if (!m) return null;
    const num = Number(m[1]);
    const unit = m[2] || 'B';
    const mult = { B: 1, K: 1024, KB: 1024, M: 1048576, MB: 1048576, G: 1073741824, GB: 1073741824 }[unit];
    return Math.floor(num * mult);
}

// Remove invisible Unicode characters (e.g. U+2028 line separator, NBSP, zero-width)
// that can sneak into env values when copied from web pages, and which make
// fetch() fail with "Cannot convert argument to a ByteString".
function sanitizeEnvValue(value) {
    return String(value || '').replace(/[^\x21-\x7E]/g, '');
}

function getApiUrl(options = {}) {
    return sanitizeEnvValue(options.url || process.env.HOST_UPLOAD_URL || '').replace(/\/+$/, '');
}

function getToken(options = {}) {
    return sanitizeEnvValue(
        options.token ||
        process.env.HOST_UPLOAD_TOKEN ||
        process.env.SYNC_API_TOKEN ||
        ''
    );
}

function isHostUploadEnabled(options = {}) {
    return Boolean(getApiUrl(options) && getToken(options));
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiCall(apiUrl, token, action, {
    method = 'GET',
    query = {},
    json = null,
    body = null,
    timeout = DEFAULT_TIMEOUT,
} = {}) {
    apiUrl = sanitizeEnvValue(apiUrl).replace(/\/+$/, '');
    token = sanitizeEnvValue(token);
    const url = new URL(apiUrl);
    url.searchParams.set('action', action);
    for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') {
            url.searchParams.set(k, String(v));
        }
    }

    const headers = {
        'X-UPLOAD-TOKEN': token,
        Accept: 'application/json',
    };
    let payload;
    if (json !== null) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(json);
    } else if (body !== null) {
        headers['Content-Type'] = 'application/octet-stream';
        payload = body;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
        res = await fetch(url.toString(), {
            method,
            headers,
            body: payload || undefined,
            signal: controller.signal,
        });
    } catch (err) {
        clearTimeout(timer);
        throw new Error(`Host API request failed (${action}): ${err.message}`);
    }
    clearTimeout(timer);

    const text = await res.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch (_) {
        const err = new Error(`Host API returned non-JSON (${res.status}) for ${action}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
    }
    if (!res.ok || data.status === 'error') {
        const err = new Error(`Host API error (${action}, HTTP ${res.status}): ${data.message || text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
    }
    return data;
}

async function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    for await (const chunk of stream) {
        hash.update(chunk);
    }
    return hash.digest('hex');
}

async function readChunk(filePath, start, length) {
    const handle = await fsp.open(filePath, 'r');
    try {
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
            const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
            if (bytesRead === 0) {
                throw new Error(`Unexpected EOF reading ${filePath} at offset ${start + offset}`);
            }
            offset += bytesRead;
        }
        return buffer;
    } finally {
        await handle.close();
    }
}

function isMethodBlocked(err) {
    return [401, 403, 405, 501].includes(Number(err && err.status));
}

function isSessionGone(err) {
    return Number(err && err.status) === 404 && /session not found/i.test(String(err.message || ''));
}

async function uploadChunkWithRetries({
    apiUrl, token, uploadId, index, filePath, start, length, method, timeout,
}) {
    const maxAttempts = 4;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const buffer = await readChunk(filePath, start, length);
            return await apiCall(apiUrl, token, 'chunk', {
                method,
                query: { upload_id: uploadId, index },
                body: buffer,
                timeout,
            });
        } catch (err) {
            lastErr = err;
            if (isMethodBlocked(err)) {
                throw err; // do not retry a blocked HTTP verb; fall back instead
            }
            if (isSessionGone(err)) {
                throw err; // session was removed on the host; the caller restarts the upload
            }
            if (attempt < maxAttempts) {
                const backoff = Math.min(15000, 800 * Math.pow(2, attempt - 1));
                console.warn(`   ⚠️ Chunk ${index} attempt ${attempt} failed (${err.message}); retry in ${backoff}ms...`);
                await sleep(backoff);
            }
        }
    }
    throw lastErr;
}

/**
 * Upload a local file to the shared hosting API using multiple parallel connections.
 * Returns { public_url, path, filename, size, sha256, skipped }.
 */
async function uploadFileToHost(filePath, folder = 'Videos', options = {}) {
    const apiUrl = getApiUrl(options);
    const token = getToken(options);
    if (!apiUrl || !token) {
        throw new Error('HOST_UPLOAD_URL and HOST_UPLOAD_TOKEN (or --url / --token) are required.');
    }
    if (!filePath || !fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
    }

    const stat = await fsp.stat(filePath);
    const size = stat.size;
    if (size <= 0) {
        throw new Error(`File is empty: ${filePath}`);
    }
    const name = options.name || path.basename(filePath);
    const connections = clampConcurrency(options.connections || options.concurrency);
    const timeout = Number(options.timeout || DEFAULT_TIMEOUT);
    const methodPref = String(options.method || process.env.HOST_UPLOAD_METHOD || 'auto').toLowerCase();
    const userChunkSize = parseSize(options.chunkSize !== undefined ? options.chunkSize : process.env.HOST_UPLOAD_CHUNK_SIZE);

    const ping = await apiCall(apiUrl, token, 'ping', { timeout });
    if (size > Number(ping.max_file_size || Infinity)) {
        throw new Error(`File size ${size} exceeds host limit ${ping.max_file_size}`);
    }

    // PUT bypasses post_max_size on mod_php -> larger chunks, fewer requests.
    // If the host (or mod_security) blocks PUT, transparently fall back to POST.
    const modes = [];
    if (methodPref === 'put') {
        modes.push('PUT');
    } else if (methodPref === 'post') {
        modes.push('POST');
    } else {
        if (ping.supports_put && Number(ping.put_max_chunk_size) > 0) modes.push('PUT');
        modes.push('POST');
    }

    const digest = await sha256File(filePath);
    let lastError = null;
    const MAX_SESSION_RESTARTS = 3;

    for (let restart = 0; restart <= MAX_SESSION_RESTARTS; restart++) {
    for (let m = 0; m < modes.length; m++) {
        const method = modes[m];
        const serverChunkMax = Number((method === 'PUT' ? ping.put_max_chunk_size : ping.max_chunk_size) || 2 * 1024 * 1024);
        const preferred = userChunkSize || 4 * 1024 * 1024;
        const chunkSize = Math.max(64 * 1024, Math.min(preferred, serverChunkMax));

        if (m === 0) {
            console.log(`🏠 Host upload: ${name} (${(size / 1048576).toFixed(2)} MB) → ${folder || '/'} [${method}, chunk ${(chunkSize / 1048576).toFixed(2)} MB, ${connections} connections]`);
        }

        let init;
        try {
            init = await apiCall(apiUrl, token, 'init', {
                method: 'POST',
                json: { name, folder, size, chunk_size: chunkSize, sha256: digest, method },
                timeout,
            });
        } catch (err) {
            if (method === 'PUT' && isMethodBlocked(err) && m + 1 < modes.length) {
                console.warn(`   ⚠️ PUT init blocked by host; switching to POST...`);
                continue;
            }
            throw err;
        }
        if (init.skipped) {
            console.log(`   ⚡ Already on host, reusing: ${init.public_url}`);
            return init;
        }

        const uploadId = init.upload_id;
        const effectiveChunk = Number(init.chunk_size || chunkSize);
        const totalChunks = Number(init.total_chunks || Math.ceil(size / effectiveChunk));
        const cancelSession = async () => {
            try {
                await apiCall(apiUrl, token, 'cancel', { query: { upload_id: uploadId }, timeout });
            } catch (_) {}
        };

        let received = new Set();
        try {
            const status = await apiCall(apiUrl, token, 'status', {
                query: { upload_id: uploadId },
                timeout,
            });
            received = new Set((status.received_chunks || []).map(Number));
        } catch (_) {}

        const pending = [];
        for (let i = 0; i < totalChunks; i++) {
            if (!received.has(i)) pending.push(i);
        }
        if (pending.length < totalChunks) {
            console.log(`   🔄 Resuming: ${totalChunks - pending.length}/${totalChunks} chunks already uploaded.`);
        }

        let cursor = 0;
        let done = 0;
        let blocked = false;
        const worker = async () => {
            while (cursor < pending.length && !blocked) {
                const index = pending[cursor++];
                const start = index * effectiveChunk;
                const length = Math.min(effectiveChunk, size - start);
                try {
                    await uploadChunkWithRetries({
                        apiUrl, token, uploadId, index, filePath, start, length, method, timeout,
                    });
                } catch (err) {
                    if (isMethodBlocked(err)) {
                        blocked = true;
                        return;
                    }
                    throw err;
                }
                done++;
                if (done % 20 === 0 || done === pending.length) {
                    console.log(`   📦 Chunks: ${done}/${pending.length}`);
                }
            }
        };
        try {
            await Promise.all(Array.from({ length: Math.min(connections, Math.max(1, pending.length)) }, worker));
            if (blocked) {
                lastError = new Error(`HTTP method ${method} blocked on chunk upload`);
                await cancelSession();
                if (m + 1 < modes.length) {
                    console.warn(`   ⚠️ ${method} blocked during upload; switching to ${modes[m + 1]}...`);
                    continue;
                }
                throw lastError;
            }
            const result = await apiCall(apiUrl, token, 'complete', {
                method: 'POST',
                json: { upload_id: uploadId },
                timeout: Math.max(timeout, 300000),
            });
            console.log(`   ✅ Host upload complete: ${result.public_url}`);
            return result;
        } catch (err) {
            lastError = err;
            if (isMethodBlocked(err) && method === 'PUT' && m + 1 < modes.length) {
                await cancelSession();
                console.warn(`   ⚠️ PUT blocked; switching to ${modes[m + 1]}...`);
                continue;
            }
            if (isSessionGone(err) && restart < MAX_SESSION_RESTARTS) {
                await cancelSession();
                console.warn(`   ⚠️ Host upload session was removed; restarting upload (${restart + 1}/${MAX_SESSION_RESTARTS})...`);
                await sleep(2000);
                m = -1; // restart from the first method
                continue;
            }
            throw err;
        }
    }
    }
    throw lastError || new Error('Upload failed');
}

/**
 * Upload multiple files in parallel using a shared connection pool:
 * total concurrent HTTP connections stays around `options.concurrency`.
 */
async function uploadFilesToHost(filePaths, folder = 'Videos', options = {}) {
    const files = Array.isArray(filePaths) ? filePaths : [filePaths];
    if (files.length === 0) return [];
    const concurrency = clampConcurrency(options.concurrency);
    const perFile = Math.max(1, Math.floor(concurrency / Math.min(files.length, concurrency)));
    console.log(`🚀 Multi-file upload: ${files.length} file(s), ${concurrency} total connections (${perFile} per file)`);
    return Promise.all(files.map((entry) => {
        const filePath = typeof entry === 'string' ? entry : entry.file;
        const singleOptions = {
            ...options,
            connections: perFile,
            concurrency: perFile,
            name: (typeof entry === 'object' && entry && entry.name) || options.name,
        };
        const singleFolder = (typeof entry === 'object' && entry && entry.folder) || folder;
        return uploadFileToHost(filePath, singleFolder, singleOptions);
    }));
}

/**
 * Safe optional mirror for existing sync scripts:
 * - no-op when HOST_UPLOAD_URL / HOST_UPLOAD_TOKEN are absent
 * - never breaks the primary AbreHamrahi upload unless HOST_UPLOAD_REQUIRED=true
 */
async function mirrorToHost(filePath, folder = 'Videos', name = null, concurrency = DEFAULT_CONCURRENCY) {
    if (!isHostUploadEnabled()) {
        return null;
    }
    try {
        return await uploadFileToHost(filePath, folder, { name, connections: clampConcurrency(concurrency) });
    } catch (err) {
        console.error(`   ❌ Host upload failed: ${err.message}`);
        if (String(process.env.HOST_UPLOAD_REQUIRED || '').toLowerCase() === 'true') {
            throw err;
        }
        return null;
    }
}

function parseCliArgs(argv) {
    const params = { file: [] };
    for (let i = 0; i < argv.length; i++) {
        if (!argv[i].startsWith('--')) continue;
        const key = argv[i].slice(2);
        const next = argv[i + 1];
        const value = next && !next.startsWith('--') ? next : true;
        if (key === 'file') {
            if (value !== true) params.file.push(value);
        } else if (key === 'files') {
            if (value !== true) params.file.push(...String(value).split(',').map((s) => s.trim()).filter(Boolean));
        } else {
            params[key] = value;
        }
    }
    return params;
}

async function loadManifest(file) {
    const raw = await fsp.readFile(file, 'utf8');
    const data = JSON.parse(raw);
    const list = Array.isArray(data) ? data : (Array.isArray(data.files) ? data.files : null);
    if (!list) throw new Error('Manifest must be a JSON array or an object with a "files" array.');
    return list.map((item) => (typeof item === 'string' ? { file: item } : item));
}

async function main() {
    const params = parseCliArgs(process.argv.slice(2));
    if (params.manifest && params.manifest !== true) {
        params.file.push(...await loadManifest(params.manifest));
    }

    if (params.file.length === 0) {
        console.error('Usage: node host_uploader.cjs --file <path> [--file <path2> ...] [--folder Videos] [--concurrency 8] [--chunk-size 4M] [--method auto|put|post]');
        process.exit(1);
    }

    const folder = params.folder || process.env.HOST_UPLOAD_FOLDER || 'Videos';
    const options = {
        url: params.url,
        token: params.token,
        concurrency: Number(params.concurrency || DEFAULT_CONCURRENCY),
        chunkSize: params['chunk-size'],
        method: params.method,
    };
    if (params.file.length === 1 && typeof params.name === 'string') {
        options.name = params.name;
    }

    const results = params.file.length === 1
        ? [await uploadFileToHost(params.file[0], folder, options)]
        : await uploadFilesToHost(params.file, folder, options);

    // Same output marker used by hamrahi_uploader.cjs so existing parsers work unchanged.
    for (const result of results) {
        console.log(`Public Link: ${result.public_url}`);
        console.log(`Host Path: ${result.path}`);
    }
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `public_url=${results[0].public_url}\n`);
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `file_name=${results[0].filename || ''}\n`);
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `host_path=${results[0].path}\n`);
        results.forEach((r, idx) => {
            fs.appendFileSync(process.env.GITHUB_OUTPUT, `file_${idx + 1}_public_url=${r.public_url}\n`);
        });
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error(`❌ ${err.message}`);
        process.exit(1);
    });
}

/**
 * Whether the host copy should become the public URL saved in the site database.
 * Set HOST_UPLOAD_PRIMARY=false to keep AbreHamrahi URLs while still mirroring to host.
 */
function preferHostUrl() {
    return isHostUploadEnabled()
        && String(process.env.HOST_UPLOAD_PRIMARY || 'true').toLowerCase() !== 'false';
}

/**
 * Mirrors a just-uploaded file to the shared host and returns a result object
 * shaped like uploadFileToHamrahi()'s result, with public_url pointing to the
 * host when HOST_UPLOAD_PRIMARY is enabled (default: true).
 */
async function mirrorAndPickUrl(hamrahiResult, filePath, folder = 'Videos', name = null, concurrency = DEFAULT_CONCURRENCY) {
    if (!isHostUploadEnabled()) {
        return hamrahiResult;
    }
    const hostResult = await mirrorToHost(filePath, folder, name, concurrency);
    if (!hostResult) {
        return hamrahiResult;
    }
    if (!preferHostUrl()) {
        return { ...(hamrahiResult || {}), host_public_url: hostResult.public_url, host_path: hostResult.path };
    }
    return {
        ...(hamrahiResult || {}),
        public_url: hostResult.public_url,
        host_public_url: hostResult.public_url,
        host_path: hostResult.path,
        size: hostResult.size || (hamrahiResult && hamrahiResult.size),
        name: hostResult.filename || name || (hamrahiResult && hamrahiResult.name),
    };
}

module.exports = {
    uploadFileToHost,
    uploadFilesToHost,
    mirrorToHost,
    mirrorAndPickUrl,
    preferHostUrl,
    isHostUploadEnabled,
    apiCall,
};
