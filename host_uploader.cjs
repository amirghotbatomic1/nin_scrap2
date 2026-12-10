#!/usr/bin/env node

/**
 * Chunked uploader for the PHP upload API on the shared host.
 *
 * One file is split into chunks and sent over several parallel HTTP connections,
 * so a single big archive part is no longer limited to one FTP stream. The PHP
 * endpoint appends the chunks in order and moves the finished file into the
 * public download folder.
 *
 * Environment:
 *   HOST_UPLOAD_URL          e.g. https://ninten2.ir/upload-api/upload.php
 *   HOST_UPLOAD_TOKEN        the same token as config.php on the host
 *   HOST_UPLOAD_CHUNK_MB     size of a chunk (default 16)
 *   HOST_UPLOAD_CONCURRENCY   parallel connections per file (default 4)
 *   HOST_UPLOAD_RETRIES       attempts per chunk (default 3)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const { toRemoteName, formatSize } = require('./ftp_uploader.cjs');

const API_URL = (process.env.HOST_UPLOAD_URL || '').trim();
const API_TOKEN = (process.env.HOST_UPLOAD_TOKEN || '').trim();
const CHUNK_MB = Math.max(1, parseInt(process.env.HOST_UPLOAD_CHUNK_MB || '16', 10) || 16);
const CONCURRENCY = Math.max(1, parseInt(process.env.HOST_UPLOAD_CONCURRENCY || '4', 10) || 4);
const RETRIES = Math.max(1, parseInt(process.env.HOST_UPLOAD_RETRIES || '3', 10) || 3);
const REQUEST_TIMEOUT_MS = 120000;

// One agent per concurrency level: an agent with fewer sockets would queue the
// chunk requests instead of sending them at the same time.
const agents = new Map();

function agentFor(concurrency) {
    const sockets = Math.max(1, concurrency) + 1;

    if (!agents.has(sockets)) {
        const Agent = API_URL.startsWith('https:') ? https.Agent : http.Agent;
        agents.set(sockets, new Agent({ keepAlive: true, maxSockets: sockets }));
    }

    return agents.get(sockets);
}

/**
 * True when the API URL and its token are both configured.
 */
function isEnabled() {
    return Boolean(API_URL && API_TOKEN);
}

function actionUrl(action, query = {}) {
    const url = new URL(API_URL);
    url.searchParams.set('action', action);

    for (const [key, value] of Object.entries(query)) {
        url.searchParams.set(key, String(value));
    }

    return url;
}

function requestOptions(url, method, concurrency = CONCURRENCY) {
    return {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method,
        agent: agentFor(concurrency),
        headers: {
            'X-Upload-Token': API_TOKEN,
            'Accept': 'application/json',
            'Connection': 'keep-alive'
        }
    };
}

/**
 * Send a JSON request to the API and resolve with the decoded answer.
 */
function requestJson(action, body = null, { method = 'POST', query = {}, retries = RETRIES, concurrency = CONCURRENCY } = {}) {
    const url = actionUrl(action, query);

    const attempt = (attemptNumber) => new Promise((resolve, reject) => {
        const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
        const options = requestOptions(url, method, concurrency);

        if (payload) {
            options.headers['Content-Type'] = 'application/json';
            options.headers['Content-Length'] = payload.length;
        }

        const client = url.protocol === 'https:' ? https : http;
        const req = client.request(options, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
                let decoded = null;

                try {
                    decoded = raw ? JSON.parse(raw) : {};
                } catch {
                    decoded = null;
                }

                if (res.statusCode >= 200 && res.statusCode < 300 && decoded && decoded.status === 'ok') {
                    resolve(decoded);
                    return;
                }

                const message = decoded && decoded.message ? decoded.message : `HTTP ${res.statusCode}: ${raw.slice(0, 200)}`;
                const error = new Error(`${action} failed: ${message}`);
                error.statusCode = res.statusCode;

                reject(error);
            });
        });

        req.setTimeout(REQUEST_TIMEOUT_MS, () => {
            req.destroy(new Error(`${action} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
        });

        req.on('error', reject);

        if (payload) {
            req.write(payload);
        }

        req.end();
    }).catch(async (error) => {
        // 4xx answers are real answers from the API: retrying them makes no sense
        const retryable = !error.statusCode || error.statusCode >= 500 || error.statusCode === 429;

        if (!retryable || attemptNumber >= retries) {
            if (error.statusCode === 401) {
                error.message += ' (HOST_UPLOAD_TOKEN does not match the token in config.php on the host)';
            } else if (error.statusCode === 503) {
                error.message += ` (open ${API_URL}?action=config with the same token to see what the host resolved)`;
            }

            throw error;
        }

        await sleep(2000 * attemptNumber);

        return attempt(attemptNumber + 1);
    });

    return attempt(1);
}

/**
 * Send one chunk (a byte range of the file) over its own connection.
 */
function sendChunk(uploadId, index, filePath, start, length, { retries = RETRIES, concurrency = CONCURRENCY } = {}) {
    const url = actionUrl('chunk', { id: uploadId, index });

    const attempt = (attemptNumber) => new Promise((resolve, reject) => {
        const options = requestOptions(url, 'PUT', concurrency);
        options.headers['Content-Type'] = 'application/octet-stream';
        options.headers['Content-Length'] = length;

        const client = url.protocol === 'https:' ? https : http;
        const req = client.request(options, (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { raw += chunk; });
            res.on('end', () => {
                let decoded = null;

                try {
                    decoded = raw ? JSON.parse(raw) : {};
                } catch {
                    decoded = null;
                }

                if (res.statusCode >= 200 && res.statusCode < 300 && decoded && decoded.status === 'ok') {
                    resolve(decoded);
                    return;
                }

                const message = decoded && decoded.message ? decoded.message : `HTTP ${res.statusCode}: ${raw.slice(0, 200)}`;
                const error = new Error(`chunk ${index} failed: ${message}`);
                error.statusCode = res.statusCode;
                reject(error);
            });
        });

        req.setTimeout(REQUEST_TIMEOUT_MS, () => {
            req.destroy(new Error(`chunk ${index} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
        });

        req.on('error', reject);

        const stream = fs.createReadStream(filePath, { start, end: start + length - 1 });

        stream.on('error', (streamError) => {
            req.destroy(streamError);
        });

        stream.pipe(req);
    }).catch(async (error) => {
        const retryable = !error.statusCode || error.statusCode >= 500 || error.statusCode === 429;

        if (!retryable || attemptNumber >= retries) {
            throw error;
        }

        await sleep(2000 * attemptNumber);

        return attempt(attemptNumber + 1);
    });

    return attempt(1);
}

/**
 * Upload one file in parallel chunks and return its public URL.
 */
async function uploadFile(folderPath, filePath, fileName, options = {}) {
    if (!isEnabled()) {
        throw new Error('HOST_UPLOAD_URL / HOST_UPLOAD_TOKEN are not set');
    }

    if (!fs.existsSync(filePath)) {
        throw new Error(`Local file not found for upload: ${filePath}`);
    }

    const size = fs.statSync(filePath).size;

    if (size < 1) {
        throw new Error(`Refusing to upload an empty file: ${filePath}`);
    }

    const name = toRemoteName(fileName || path.basename(filePath));
    const chunkBytes = Math.min(CHUNK_MB * 1024 * 1024, size);
    const totalChunks = Math.ceil(size / chunkBytes);
    const concurrency = Math.max(1, Math.min(options.concurrency || CONCURRENCY, totalChunks));
    const startTime = Date.now();

    console.log(`    🚀 Uploading "${name}" (${formatSize(size)}) over ${concurrency} parallel connection(s), ${totalChunks} chunk(s)...`);

    const init = await requestJson('init', {
        name,
        folder: folderPath,
        size,
        chunk_size: chunkBytes
    });

    const uploadId = init.id;

    // The host tells which chunks it is still missing (a new upload: all of them)
    const queue = Array.isArray(init.missing) && init.missing.length > 0
        ? init.missing.slice()
        : Array.from({ length: totalChunks }, (_, index) => index);
    const done0 = totalChunks - queue.length;

    let done = done0;
    let lastReport = done;
    let inFlight = 0;
    let peakInFlight = 0;
    let chunkMillis = 0;

    const worker = async () => {
        while (queue.length > 0) {
            const index = queue.shift();

            const start = index * chunkBytes;
            const length = Math.min(chunkBytes, size - start);

            const chunkStartedAt = Date.now();
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);

            try {
                await sendChunk(uploadId, index, filePath, start, length, {
                    retries: options.retries || RETRIES,
                    concurrency
                });
            } finally {
                inFlight -= 1;
                chunkMillis += Date.now() - chunkStartedAt;
            }

            done += 1;

            if (done - lastReport >= 10 || done === totalChunks) {
                lastReport = done;
                const sentBytes = Math.min(done * chunkBytes, size);
                const seconds = Math.max(1, (Date.now() - startTime) / 1000);
                const perChunk = (chunkMillis / done / 1000).toFixed(1);
                console.log(`    📤 ${name}: ${done}/${totalChunks} chunk(s), ${formatSize(sentBytes)} sent, ~ ${formatSize(sentBytes / seconds)}/s, ${inFlight} in flight, ${perChunk}s per chunk`);
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        const completed = await requestJson('complete', { id: uploadId });

        if (!completed.url || !String(completed.url).startsWith('http')) {
            throw new Error('the API did not return a public URL');
        }

        const seconds = Math.max(1, (Date.now() - startTime) / 1000);
        const perChunk = (chunkMillis / Math.max(done, 1) / 1000).toFixed(1);
        console.log(`    ✅ Uploaded "${completed.name}" (${formatSize(completed.size)}) in ${seconds.toFixed(1)}s ~ ${formatSize(size / seconds)}/s`);
        console.log(`    📈 ${totalChunks} chunk(s) of ${formatSize(chunkBytes)}, up to ${peakInFlight} at the same time, ${perChunk}s per chunk`);

        return {
            name: completed.name,
            size: completed.size,
            public_url: completed.url
        };
    } catch (error) {
        // Do not leave half uploaded chunks on the host
        try {
            await requestJson('abort', { id: uploadId }, { retries: 1 });
        } catch { }

        throw error;
    }
}

/**
 * Upload several files the same way the FTP uploader does, but every file uses
 * the parallel chunk API internally, so files go one after another.
 * Returns { results, failures } with results in the same order as `files`.
 */
async function uploadFiles(folderPath, files, options = {}) {
    if (!files || files.length === 0) {
        return { results: [], failures: [] };
    }

    const results = new Array(files.length).fill(null);
    const failures = [];

    for (let index = 0; index < files.length; index++) {
        const file = files[index];
        const label = file.name || path.basename(file.path);

        try {
            results[index] = await uploadFile(folderPath, file.path, file.name, options);
        } catch (error) {
            console.error(`    ❌ Upload failed for "${label}": ${error.message}`);
            failures.push({ index, name: label, error });
        }
    }

    return { results, failures };
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
    isEnabled,
    uploadFile,
    uploadFiles
};
