#!/usr/bin/env node

/**
 * ParsPack Cloud Storage Uploader (S3-compatible)
 *
 * Replaces the shared-host FTP uploader: ROM archives are streamed to the
 * ParsPack object storage bucket with a signed S3 request (AWS SigV4) and the
 * public download URL is built from the object key.
 *
 * Uploads, HEAD and LIST requests are performed with the `curl` binary that every
 * GitHub Actions runner already ships with (curl >= 7.75 supports --aws-sigv4), so
 * no extra npm dependency is needed. Pre-signed URLs are computed with node:crypto.
 *
 * Credentials are handed to curl over stdin (`-K -`) so they never show up in the
 * process list.
 *
 * Environment:
 *   PARSPACK_ENDPOINT          S3 endpoint (default https://c718510.parspack.net)
 *   PARSPACK_BUCKET            Bucket name (default c718510)
 *   PARSPACK_ACCESS_KEY        Access key id
 *   PARSPACK_SECRET_KEY        Secret access key
 *   PARSPACK_REGION            Signing region (default us-east-1)
 *   PARSPACK_PREFIX            Key prefix that holds the ROM files (default downloads/games)
 *   PARSPACK_PUBLIC_BASE_URL   Public base URL of the bucket (default {ENDPOINT}/{BUCKET})
 *   PARSPACK_URL_MODE          public | presigned | auto (default auto)
 *                              auto = use a plain public URL when the bucket serves
 *                              objects anonymously, otherwise fall back to a
 *                              pre-signed URL (max 7 days).
 *   PARSPACK_PRESIGN_EXPIRES   Pre-signed link lifetime in seconds (max 604800)
 *   PARSPACK_MAX_ATTEMPTS      Upload attempts per file (default 3)
 *   PARSPACK_CONCURRENCY       Parallel chunk uploads (default 8), i.e. how many
 *                              connections one file is split across
 *   PARSPACK_CHUNK_MB          Chunk size for the parallel upload (default 5, min 5)
 */

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function readEnv(name, fallback = '') {
    const raw = process.env[name];
    if (raw === undefined || raw === null) return fallback;
    const value = String(raw).trim();
    return value === '' ? fallback : value;
}

const ENDPOINT = readEnv('PARSPACK_ENDPOINT', 'https://c718510.parspack.net').replace(/\/+$/, '');
const BUCKET = readEnv('PARSPACK_BUCKET', 'c718510');
const ACCESS_KEY = readEnv('PARSPACK_ACCESS_KEY');
const SECRET_KEY = readEnv('PARSPACK_SECRET_KEY');
const REGION = readEnv('PARSPACK_REGION', 'us-east-1');
const PREFIX = readEnv('PARSPACK_PREFIX', 'downloads/games').replace(/^\/+|\/+$/g, '');
const PUBLIC_BASE_URL = readEnv('PARSPACK_PUBLIC_BASE_URL').replace(/\/+$/g, '');
const URL_MODE = readEnv('PARSPACK_URL_MODE', 'auto').toLowerCase();
const PRESIGN_EXPIRES = Math.min(
    604800,
    Math.max(60, parseInt(readEnv('PARSPACK_PRESIGN_EXPIRES', '604800'), 10) || 604800)
);
const MAX_ATTEMPTS = Math.max(1, parseInt(readEnv('PARSPACK_MAX_ATTEMPTS', '3'), 10) || 3);
const CONCURRENCY = Math.max(1, parseInt(readEnv('PARSPACK_CONCURRENCY', '8'), 10) || 8);
// S3 requires every part except the last to be at least 5 MB
const CHUNK_SIZE = Math.max(5, parseInt(readEnv('PARSPACK_CHUNK_MB', '5'), 10) || 5) * 1024 * 1024;
const MAX_PARTS = 10000;

const endpointUrl = new URL(ENDPOINT);
const ENDPOINT_HOST = endpointUrl.host;

// Listing of a key prefix is cached for the run, and dropped after an upload
const listingCache = new Map();

// null = not detected yet, true = anonymous GET works, false = private bucket
let publicReadable = null;

function hasStorageConfig() {
    return Boolean(ACCESS_KEY && SECRET_KEY && BUCKET && ENDPOINT);
}

function assertStorageConfig() {
    if (!hasStorageConfig()) {
        throw new Error('Missing PARSPACK_ACCESS_KEY / PARSPACK_SECRET_KEY (and endpoint/bucket) environment variables.');
    }
}

function formatSize(bytes) {
    const numeric = Number(bytes) || 0;
    if (numeric <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(numeric) / Math.log(1024)), units.length - 1);
    return `${(numeric / Math.pow(1024, index)).toFixed(2)} ${units[index]}`;
}

/**
 * RFC 3986 encoding, the only form S3 accepts inside a canonical request.
 */
function uriEncode(value) {
    return encodeURIComponent(String(value)).replace(/[!'()*]/g, c =>
        '%' + c.charCodeAt(0).toString(16).toUpperCase()
    );
}

function encodeKey(key) {
    return String(key)
        .split('/')
        .map(segment => uriEncode(segment))
        .join('/');
}

/**
 * Make a name safe for object keys and public URLs: spaces, brackets and
 * non-ASCII characters are replaced, so no URL encoding is needed on download.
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
 * object-key prefix inside the bucket.
 */
function remoteDirFor(folderPath) {
    const segments = String(folderPath || '')
        .split('/')
        .map(segment => segment.trim())
        .filter(Boolean)
        .map(segment => toRemoteName(segment));

    const logical = segments.join('/');
    if (!PREFIX) return logical;
    return logical ? `${PREFIX}/${logical}` : PREFIX;
}

function objectKeyFor(folderPath, fileName) {
    const dir = remoteDirFor(folderPath);
    return dir ? `${dir}/${toRemoteName(fileName)}` : toRemoteName(fileName);
}

function objectUrl(key) {
    return `${ENDPOINT}/${BUCKET}/${encodeKey(key)}`;
}

function bucketUrl(query = '') {
    const base = `${ENDPOINT}/${BUCKET}`;
    return query ? `${base}?${query}` : base;
}

function publicBaseUrl() {
    if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
    return `${ENDPOINT}/${BUCKET}`;
}

/* ------------------------------------------------------------------ */
/* Signing helpers (pre-signed GET only; transfers are signed by curl) */
/* ------------------------------------------------------------------ */

function hmac(key, data) {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
    return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
}

function amzDateNow() {
    return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/**
 * Pre-signed GET URL (query-string authentication). Needed when the bucket is
 * private: the link works without credentials until it expires.
 */
function presignGet(key, expires = PRESIGN_EXPIRES) {
    assertStorageConfig();

    const amzDate = amzDateNow();
    const dateStamp = amzDate.slice(0, 8);
    const scope = `${dateStamp}/${REGION}/s3/aws4_request`;
    const canonicalUri = `/${BUCKET}/${encodeKey(key)}`;

    const query = {
        'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
        'X-Amz-Credential': `${ACCESS_KEY}/${scope}`,
        'X-Amz-Date': amzDate,
        'X-Amz-Expires': String(expires),
        'X-Amz-SignedHeaders': 'host'
    };

    const canonicalQuery = Object.keys(query)
        .sort()
        .map(name => `${uriEncode(name)}=${uriEncode(query[name])}`)
        .join('&');

    const canonicalRequest = [
        'GET',
        canonicalUri,
        canonicalQuery,
        `host:${ENDPOINT_HOST}\n`,
        'host',
        'UNSIGNED-PAYLOAD'
    ].join('\n');

    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

    let signingKey = hmac(`AWS4${SECRET_KEY}`, dateStamp);
    signingKey = hmac(signingKey, REGION);
    signingKey = hmac(signingKey, 's3');
    signingKey = hmac(signingKey, 'aws4_request');

    const signature = crypto.createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

    return `${ENDPOINT}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function publicUrlFor(folderPath, fileName) {
    const key = objectKeyFor(folderPath, fileName);
    return publicUrlForKey(key);
}

function publicUrlForKey(key) {
    if (URL_MODE === 'presigned' || (URL_MODE === 'auto' && publicReadable === false)) {
        return presignGet(key);
    }
    return `${publicBaseUrl()}/${encodeKey(key)}`;
}

/* ------------------------------------------------------------------ */
/* curl plumbing                                                       */
/* ------------------------------------------------------------------ */

function escapeConfigValue(value) {
    return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * curl reads credentials and the SigV4 setup from stdin, so the secret key is
 * never part of the command line.
 */
function curlConfigText() {
    return [
        `user = "${escapeConfigValue(`${ACCESS_KEY}:${SECRET_KEY}`)}"`,
        `aws-sigv4 = "aws:amz:${REGION}:s3"`,
        'silent',
        'show-error'
    ].join('\n') + '\n';
}

function baseCurlArgs() {
    return [
        '-K', '-',
        '--connect-timeout', '30',
        '--retry', '3',
        '--retry-delay', '5',
        '--retry-all-errors'
    ];
}

function runCurl(args) {
    const result = spawnSync('curl', [...baseCurlArgs(), '--max-time', '300', ...args], {
        encoding: 'utf8',
        input: curlConfigText(),
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        const reason = (result.stderr || '').trim() || `curl exited with code ${result.status}`;
        throw new Error(reason);
    }
    return result.stdout || '';
}

function spawnCurl(args) {
    return new Promise((resolve, reject) => {
        const child = spawn('curl', [...baseCurlArgs(), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.stderr.on('data', chunk => { stderr += chunk.toString(); });
        child.on('error', reject);

        child.stdin.on('error', () => { /* curl may close stdin early */ });
        child.stdin.end(curlConfigText());

        child.on('close', code => {
            if (code === 0) return resolve({ stdout, stderr });
            reject(new Error(stderr.trim() || `curl exited with code ${code}`));
        });
    });
}

/* ------------------------------------------------------------------ */
/* Bucket operations                                                   */
/* ------------------------------------------------------------------ */

/**
 * Verify the credentials work (and fail fast before downloading anything).
 */
function checkStorageConnection() {
    assertStorageConfig();
    try {
        const count = listObjects(PREFIX).size;
        return count;
    } catch (err) {
        throw new Error(`ParsPack S3 login failed for bucket "${BUCKET}" at ${ENDPOINT}: ${err.message}`);
    }
}

function parseListResponse(xml) {
    const entries = new Map();
    const blockRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
    let match;
    while ((match = blockRegex.exec(xml)) !== null) {
        const block = match[1];
        const keyMatch = block.match(/<Key>([\s\S]*?)<\/Key>/);
        const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
        if (!keyMatch) continue;
        const key = decodeXml(keyMatch[1]);
        entries.set(key, sizeMatch ? parseInt(sizeMatch[1], 10) : null);
    }
    return entries;
}

function decodeXml(value) {
    return String(value)
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#34;/g, '"')
        .replace(/&apos;/g, "'");
}

/**
 * Every object under a key prefix: Map<key, size>. Cached per run.
 */
function listObjects(prefix, { fresh = false } = {}) {
    if (!fresh && listingCache.has(prefix)) return listingCache.get(prefix);

    const all = new Map();
    let token = null;

    do {
        const query = [
            'list-type=2',
            `prefix=${uriEncode(prefix ? `${prefix.replace(/\/+$/, '')}/` : '')}`,
            'max-keys=1000'
        ];
        if (token) query.push(`continuation-token=${uriEncode(token)}`);

        const xml = runCurl([bucketUrl(query.join('&'))]);
        for (const [key, size] of parseListResponse(xml)) all.set(key, size);

        const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
        const nextMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
        token = truncated && nextMatch ? decodeXml(nextMatch[1]) : null;
    } while (token);

    listingCache.set(prefix, all);
    return all;
}

/**
 * Size of an object in bytes, or null when it does not exist.
 * The status code is read explicitly: a missing key answers with 404 and an
 * empty body, so Content-Length alone would look like a 0-byte object.
 */
function objectSize(key) {
    try {
        const out = runCurl(['-I', '-w', '%{http_code}', objectUrl(key)]);
        const statusMatch = out.match(/(\d{3})\s*$/);
        const status = statusMatch ? parseInt(statusMatch[1], 10) : 0;
        if (status < 200 || status >= 300) return null;

        const lengthMatch = out.match(/^Content-Length:\s*(\d+)/im);
        return lengthMatch ? parseInt(lengthMatch[1], 10) : null;
    } catch (err) {
        return null;
    }
}

/**
 * Look for an already uploaded copy of the file so a huge ROM does not have to be
 * downloaded and uploaded again.
 * Returns { name, key, size, public_url } or null.
 */
function findExistingFile(folderPath, candidateNames) {
    if (!hasStorageConfig()) return null;

    const listing = listObjects(remoteDirFor(folderPath));
    if (listing.size === 0) return null;

    const prefix = `${remoteDirFor(folderPath)}/`;
    const byName = new Map();
    for (const key of listing.keys()) {
        const name = key.slice(prefix.length);
        if (!name) continue;
        byName.set(name, key);
        byName.set(toRemoteName(name), key);
    }

    const candidates = (Array.isArray(candidateNames) ? candidateNames : [candidateNames])
        .map(name => String(name || '').trim())
        .filter(Boolean);

    for (const candidate of candidates) {
        const key = byName.get(candidate) || byName.get(toRemoteName(candidate));
        if (!key) continue;

        const size = listing.get(key);
        if (size === null || size === undefined) {
            console.log(`    ⚠️ Found "${path.basename(key)}" in the bucket but its size could not be read; it will be uploaded again.`);
            continue;
        }

        console.log(`    🔍 Found existing file in the bucket: ${path.basename(key)} (${formatSize(size)})`);
        return {
            name: path.basename(key),
            key,
            size,
            public_url: publicUrlForKey(key)
        };
    }

    return null;
}

/**
 * Detect once per run whether the bucket serves objects anonymously, so
 * `PARSPACK_URL_MODE=auto` knows whether it may hand out plain URLs.
 * The check is made without credentials on purpose.
 */
async function detectPublicRead(key) {
    if (URL_MODE !== 'auto' || publicReadable !== null) return publicReadable;

    const probe = spawnSync('curl', [
        '-s', '-o', '/dev/null', '-w', '%{http_code}',
        '--head', '--max-time', '30',
        objectUrl(key)
    ], { encoding: 'utf8' });

    const status = parseInt(String(probe.stdout || '').trim(), 10) || 0;
    publicReadable = status >= 200 && status < 300;

    if (!publicReadable) {
        console.log('    🔐 Bucket is private: download links are pre-signed and expire in ' +
            `${Math.round(PRESIGN_EXPIRES / 86400)} day(s). Make the bucket public in the ParsPack panel for permanent links.`);
    } else {
        console.log('    🌍 Bucket serves objects publicly: using permanent direct links.');
    }

    return publicReadable;
}

/* ------------------------------------------------------------------ */
/* Parallel chunked upload (S3 multipart)                              */
/* ------------------------------------------------------------------ */

/**
 * Caps how many chunk requests run at the same time across the whole process,
 * so several files uploading at once still share the same connection budget.
 */
class Semaphore {
    constructor(limit) {
        this.limit = Math.max(1, limit);
        this.active = 0;
        this.queue = [];
    }

    async run(task) {
        if (this.active >= this.limit) {
            await new Promise(resolve => this.queue.push(resolve));
        }
        this.active++;
        try {
            return await task();
        } finally {
            this.active--;
            const next = this.queue.shift();
            if (next) next();
        }
    }
}

const uploadSemaphore = new Semaphore(CONCURRENCY);

/**
 * Change how many chunk connections are used at the same time (used by the speed test).
 */
function setConcurrency(limit) {
    uploadSemaphore.limit = Math.max(1, parseInt(limit, 10) || 1);
}

/**
 * Send one part of a multipart upload and return its ETag, which the completion
 * request needs to stitch the object together.
 */
async function uploadPart(key, uploadId, partNumber, chunkPath) {
    const out = await spawnCurl([
        '-X', 'PUT',
        '-T', chunkPath,
        '-H', 'Content-Type: application/octet-stream',
        '--speed-limit', '4096',
        '--speed-time', '300',
        '-D', '-',
        '-o', '/dev/null',
        '-w', '\nHTTPSTATUS:%{http_code}',
        `${objectUrl(key)}?partNumber=${partNumber}&uploadId=${uriEncode(uploadId)}`
    ]);

    const statusMatch = out.stdout.match(/HTTPSTATUS:(\d{3})/);
    const status = statusMatch ? parseInt(statusMatch[1], 10) : 0;
    if (status < 200 || status >= 300) {
        throw new Error(`Chunk ${partNumber} rejected with HTTP ${status || 'unknown'}`);
    }

    // The last ETag header in the dump belongs to the PUT response
    const etagMatches = out.stdout.match(/^ETag:\s*"?([^"\r\n]+)"?/gim);
    const etag = etagMatches
        ? etagMatches[etagMatches.length - 1].replace(/^ETag:\s*/i, '').replace(/"/g, '').trim()
        : '';

    if (!etag) {
        throw new Error(`Chunk ${partNumber} uploaded but the server returned no ETag.`);
    }

    return etag;
}

/**
 * Split a file into CHUNK_SIZE chunks and upload them in parallel, exactly like
 * the AbreHamrahi uploader did: a worker pool, one connection per chunk, then a
 * single completion request that carries every part ETag.
 */
async function uploadInParallelChunks(key, filePath, localSize, label) {
    const totalParts = Math.ceil(localSize / CHUNK_SIZE);

    if (totalParts > MAX_PARTS) {
        throw new Error(
            `"${label}" needs ${totalParts} chunks, above the ${MAX_PARTS} part limit. ` +
            `Raise PARSPACK_CHUNK_MB (currently ${CHUNK_SIZE / 1024 / 1024} MB) or split the file into smaller parts.`
        );
    }

    const initXml = runCurl(['-X', 'POST', `${objectUrl(key)}?uploads`]);
    const uploadIdMatch = initXml.match(/<UploadId>([\s\S]*?)<\/UploadId>/);
    if (!uploadIdMatch) {
        throw new Error(`Could not start a multipart upload for "${label}".`);
    }
    const uploadId = decodeXml(uploadIdMatch[1]);

    const workers = Math.max(1, Math.min(uploadSemaphore.limit, totalParts));
    console.log(`    📦 Split into ${totalParts} chunk(s) of ${formatSize(CHUNK_SIZE)} — uploading with ${workers} parallel connection(s)...`);

    const fd = fs.openSync(filePath, 'r');
    // Each worker needs its own chunk file: curl streams the file while another
    // worker would otherwise overwrite it, which corrupts the part and stalls curl.
    const chunkPaths = [];
    const completedParts = new Array(totalParts);
    let nextIndex = 0;
    let completedCount = 0;
    let failure = null;

    const worker = async (workerId) => {
        const chunkPath = path.join(os.tmpdir(), `parspack-chunk-${process.pid}-${Date.now()}-${workerId}.bin`);
        chunkPaths.push(chunkPath);

        while (true) {
            if (failure) return;
            const index = nextIndex++;
            if (index >= totalParts) return;

            const partNumber = index + 1;
            const offset = index * CHUNK_SIZE;
            const bytesToRead = Math.min(CHUNK_SIZE, localSize - offset);

            try {
                const buffer = Buffer.allocUnsafe(bytesToRead);
                fs.readSync(fd, buffer, 0, bytesToRead, offset);
                fs.writeFileSync(chunkPath, buffer);

                const etag = await uploadSemaphore.run(() => uploadPart(key, uploadId, partNumber, chunkPath));

                completedParts[index] = { PartNumber: partNumber, ETag: `"${etag}"` };
                completedCount++;

                const percent = ((completedCount / totalParts) * 100).toFixed(1);
                process.stdout.write(`\r    ⏳ ${label}: ${completedCount}/${totalParts} chunks [${percent}%] (${workers} parallel)   `);
            } catch (err) {
                failure = err;
                return;
            }
        }
    };

    try {
        await Promise.all(Array.from({ length: workers }, (_, index) => worker(index)));
    } finally {
        fs.closeSync(fd);
        for (const chunkPath of chunkPaths) {
            try { fs.unlinkSync(chunkPath); } catch { }
        }
    }

    if (failure) {
        try {
            runCurl(['-X', 'DELETE', `${objectUrl(key)}?uploadId=${uriEncode(uploadId)}`]);
        } catch { }
        throw failure;
    }

    process.stdout.write('\n');
    console.log(`    ✅ All ${totalParts} chunk(s) uploaded in parallel. Finalizing...`);

    const partsXml = completedParts
        .map(part => `<Part><PartNumber>${part.PartNumber}</PartNumber><ETag>${part.ETag}</ETag></Part>`)
        .join('');

    const body = `<CompleteMultipartUpload>${partsXml}</CompleteMultipartUpload>`;

    const completeXml = runCurl([
        '-X', 'POST',
        '--data-binary', body,
        '-H', 'Content-Type: application/xml',
        `${objectUrl(key)}?uploadId=${uriEncode(uploadId)}`
    ]);

    if (!/<CompleteMultipartUploadResult/.test(completeXml)) {
        try {
            runCurl(['-X', 'DELETE', `${objectUrl(key)}?uploadId=${uriEncode(uploadId)}`]);
        } catch { }
        throw new Error(`Could not finalize the upload: ${completeXml.slice(0, 300)}`);
    }
}

/* ------------------------------------------------------------------ */
/* Upload                                                              */
/* ------------------------------------------------------------------ */

/**
 * Upload one file to the bucket and verify the stored size.
 * Returns { name, key, size, public_url }.
 */
async function uploadFile(folderPath, filePath, fileName, options = {}) {
    assertStorageConfig();

    if (!fs.existsSync(filePath)) {
        throw new Error(`Local file not found for upload: ${filePath}`);
    }

    const remoteName = toRemoteName(fileName || path.basename(filePath));
    const key = objectKeyFor(folderPath, remoteName);
    const localSize = fs.statSync(filePath).size;
    const maxAttempts = options.maxAttempts || MAX_ATTEMPTS;

    console.log(`    ☁️ Sending "${remoteName}" (${formatSize(localSize)}) to ${BUCKET}/${key} ...`);

    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (attempt > 1) {
            console.log(`    🔄 [S3] Retry ${attempt}/${maxAttempts} for "${remoteName}"...`);
            await sleep(5000);
        }

        const startedAt = Date.now();
        try {
            if (localSize > CHUNK_SIZE) {
                await uploadInParallelChunks(key, filePath, localSize, remoteName);
            } else {
                const out = await spawnCurl([
                    '-X', 'PUT',
                    '-T', filePath,
                    '-H', 'Content-Type: application/octet-stream',
                    '--speed-limit', '4096',
                    '--speed-time', '300',
                    '-w', '%{http_code} %{speed_upload}',
                    objectUrl(key)
                ]);
                const [status] = String(out.stdout).trim().split(/\s+/);
                if (!String(status).startsWith('2')) {
                    throw new Error(`Upload rejected with HTTP ${status}.`);
                }
            }
        } catch (uploadErr) {
            lastError = uploadErr;
            continue;
        }

        // The folder now holds a new object, so the cached listing is stale
        listingCache.delete(remoteDirFor(folderPath));

        const storedSize = objectSize(key);
        if (storedSize === null) {
            lastError = new Error('Upload finished but the stored size could not be verified (HEAD failed).');
            continue;
        }

        if (storedSize !== localSize) {
            lastError = new Error(`Size mismatch after upload: bucket=${storedSize} bytes, local=${localSize} bytes.`);
            continue;
        }

        await detectPublicRead(key);

        const seconds = Math.max(1, (Date.now() - startedAt) / 1000);
        console.log(`    ✅ Stored "${remoteName}" (${formatSize(storedSize)}) in ${seconds.toFixed(1)}s ~ ${formatSize(storedSize / seconds)}/s`);

        return {
            name: remoteName,
            key,
            size: storedSize,
            public_url: publicUrlForKey(key)
        };
    }

    throw lastError || new Error(`Failed to upload "${remoteName}" to the bucket.`);
}

/**
 * Upload several files at the same time. Each file uses its own connection, so
 * the extra speed comes from sending different parts (or games) in parallel.
 * Returns { results, failures } with results in the same order as `files`.
 */
async function uploadFiles(folderPath, files, options = {}) {
    assertStorageConfig();

    if (!files || files.length === 0) {
        return { results: [], failures: [] };
    }

    const requested = options.concurrency || 1;
    const concurrency = Math.max(1, Math.min(requested, files.length));
    const note = concurrency < requested ? ` (limited to ${concurrency} by the number of files to upload)` : '';

    console.log(`🚚 Uploading ${files.length} file(s), ${uploadSemaphore.limit} connection(s) per file${note}...`);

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

function deleteObject(key) {
    runCurl(['-X', 'DELETE', objectUrl(key)]);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = {
    // Storage API
    hasStorageConfig,
    assertStorageConfig,
    checkStorageConnection,
    formatSize,
    toRemoteName,
    publicBaseUrl,
    remoteDirFor,
    objectKeyFor,
    publicUrlFor,
    presignGet,
    listObjects,
    objectSize,
    findExistingFile,
    uploadFile,
    uploadFiles,
    setConcurrency,
    deleteObject,
    getUrlMode: () => URL_MODE,
    getPublicReadable: () => publicReadable,
    getPresignExpires: () => PRESIGN_EXPIRES,

    // Backwards-compatible aliases (same names the FTP uploader exported)
    hasFtpConfig: hasStorageConfig,
    assertFtpConfig: assertStorageConfig,
    checkFtpConnection: checkStorageConnection
};
