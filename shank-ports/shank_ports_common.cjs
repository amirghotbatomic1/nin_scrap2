#!/usr/bin/env node

/**
 * Shared helpers for the Shank 1 / Shank 2 Switch port pipeline
 * (NX Porting Kit builds + direct host upload + site API).
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const PORTS = require('./ports.json');

function parseArgs(argv = process.argv.slice(2)) {
    const params = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) {
            const key = argv[i].substring(2);
            const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
            params[key] = val;
        }
    }
    return params;
}

function portConfig(id) {
    const cfg = PORTS[id];
    if (!cfg) throw new Error(`Unknown port "${id}" (use shank1 or shank2)`);
    return cfg;
}

function formatBytes(bytes) {
    if (bytes === null || bytes === undefined || isNaN(bytes)) return 'N/A';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = Number(bytes);
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function sanitizeFilename(name) {
    return String(name || 'file').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'file';
}

function cleanFolderName(title) {
    return (title || 'Game')
        .replace(/[^a-zA-Z0-9_\- ]/g, '')
        .trim()
        .replace(/\s+/g, '_');
}

function ensureDir(dir) {
    if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function whichSync(cmd) {
    const probe = process.platform === 'win32' ? `where ${cmd}` : `which ${cmd}`;
    try {
        execSync(probe, { stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

function runCmd(cmd, args, opts = {}) {
    // A tool inside the work folders is given as a path: make it absolute, because spawnSync
    // resolves it against opts.cwd (the child's folder), not against where node was started.
    const exe = /[\\/]/.test(cmd) ? path.resolve(cmd) : cmd;
    console.log(`    $ ${exe} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
    const res = spawnSync(exe, args, { stdio: 'inherit', ...opts });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`${path.basename(exe)} exited with code ${res.status}`);
    return res;
}

// ---------------------------------------------------------------- HTTP

function requestRaw(urlStr, { method = 'GET', headers = {}, timeoutMs = 60000, redirects = 8, body = null } = {}) {
    return new Promise((resolve, reject) => {
        let target;
        try {
            target = new URL(urlStr);
        } catch (e) {
            return reject(new Error(`Invalid URL: ${urlStr}`));
        }
        const lib = target.protocol === 'https:' ? https : http;
        const req = lib.request(
            {
                hostname: target.hostname,
                port: target.port || (target.protocol === 'https:' ? 443 : 80),
                path: target.pathname + target.search,
                method,
                headers: {
                    'User-Agent':
                        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                    Accept: '*/*',
                    ...headers,
                },
                timeout: timeoutMs,
            },
            (res) => {
                const status = res.statusCode || 0;
                if ([301, 302, 303, 307, 308].includes(status) && res.headers.location && redirects > 0) {
                    res.resume();
                    const next = new URL(res.headers.location, target).toString();
                    return resolve(requestRaw(next, { method, headers, timeoutMs, redirects: redirects - 1, body }));
                }
                resolve({ status, headers: res.headers, stream: res, url: target.toString() });
            }
        );
        req.on('timeout', () => req.destroy(new Error(`Request timed out: ${target.hostname}`)));
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function httpGetBuffer(urlStr, opts = {}) {
    const res = await requestRaw(urlStr, opts);
    const chunks = [];
    for await (const chunk of res.stream) chunks.push(chunk);
    return { status: res.status, headers: res.headers, body: Buffer.concat(chunks), url: res.url };
}

async function httpGetText(urlStr, opts = {}) {
    const r = await httpGetBuffer(urlStr, opts);
    return { ...r, text: r.body.toString('utf-8') };
}

async function httpGetJson(urlStr, opts = {}) {
    const r = await httpGetText(urlStr, opts);
    try {
        return { ...r, json: JSON.parse(r.text) };
    } catch {
        throw new Error(`Invalid JSON from ${urlStr} (HTTP ${r.status})`);
    }
}

async function downloadToFile(urlStr, destPath, { onProgress = null } = {}) {
    ensureDir(path.dirname(destPath));
    const res = await requestRaw(urlStr, { timeoutMs: 120000 });
    if (res.status < 200 || res.status >= 300) {
        res.stream.resume();
        throw new Error(`Download failed with HTTP ${res.status}: ${urlStr}`);
    }
    const total = parseInt(res.headers['content-length'] || '0', 10);
    let downloaded = 0;
    let lastTick = Date.now();
    await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(destPath);
        res.stream.on('data', (chunk) => {
            downloaded += chunk.length;
            if (onProgress && Date.now() - lastTick > 1500) {
                lastTick = Date.now();
                onProgress({ downloaded, total, percent: total ? Math.floor((downloaded / total) * 100) : 0 });
            }
        });
        res.stream.on('error', reject);
        out.on('error', reject);
        out.on('finish', resolve);
        res.stream.pipe(out);
    });
    return { path: destPath, size: fs.statSync(destPath).size, url: res.url };
}

// ---------------------------------------------------------------- fast download

/**
 * Parallel ranged download: archive.org gives ~50 KB/s per connection, so the file is pulled in
 * several ranges at once. aria2c is used when it is installed (16 connections), otherwise the ranges
 * are fetched by this script.
 */
async function downloadFast(urlStr, destPath, { onProgress = null, connections = 8 } = {}) {
    ensureDir(path.dirname(destPath));

    if (whichSync('aria2c') && connections > 1) {
        console.log(`    ⚡ aria2c with ${connections * 2} connections`);
        const dir = path.dirname(destPath);
        const name = path.basename(destPath);
        const res = spawnSync(
            'aria2c',
            [
                `-x${connections * 2}`,
                `-s${connections * 2}`,
                '-j5',
                '-k1M',
                '--continue=true',
                '--allow-overwrite=true',
                '--auto-file-renaming=false',
                '--file-allocation=none',
                '--summary-interval=15',
                '--console-log-level=warn',
                '--retry-wait=3',
                '--max-tries=5',
                '--connect-timeout=30',
                '--timeout=60',
                '-d',
                dir,
                '-o',
                name,
                urlStr,
            ],
            { stdio: 'inherit' }
        );
        if (res.status === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
            return { path: destPath, size: fs.statSync(destPath).size, url: urlStr };
        }
        console.warn('    ⚠️ aria2c failed, falling back to the built-in parallel download...');
    }

    // Probe: total size and the final (redirected) URL
    const probe = await requestRaw(urlStr, { headers: { Range: 'bytes=0-0' }, timeoutMs: 90000 });
    probe.stream.resume();
    const finalUrl = probe.url || urlStr;
    const rangeHeader = probe.headers['content-range'];
    let total = rangeHeader ? parseInt(String(rangeHeader).split('/').pop(), 10) : parseInt(probe.headers['content-length'] || '0', 10);
    if (!Number.isFinite(total) || total < 16 * 1024 * 1024) {
        return downloadToFile(urlStr, destPath, { onProgress });
    }

    const parts = Math.max(2, Math.min(connections, 16));
    const chunk = Math.ceil(total / parts);
    fs.writeFileSync(destPath, Buffer.alloc(0));
    fs.truncateSync(destPath, total);
    const fd = fs.openSync(destPath, 'r+');
    let done = 0;
    let lastTick = Date.now();
    console.log(`    ⚡ ${parts} parallel range connections (${formatBytes(total)})`);

    const fetchRange = async (start, end) => {
        let pos = start;
        let failures = 0;
        while (pos <= end) {
            try {
                const res = await requestRaw(urlStr, { headers: { Range: `bytes=${pos}-${end}` }, timeoutMs: 180000 });
                if (res.status !== 206 && res.status !== 200) {
                    res.stream.resume();
                    throw new Error(`range HTTP ${res.status}`);
                }
                for await (const c of res.stream) {
                    if (pos + c.length - 1 > end) {
                        const slice = c.subarray(0, end - pos + 1);
                        fs.writeSync(fd, slice, 0, slice.length, pos);
                        pos += slice.length;
                        done += slice.length;
                        break;
                    }
                    fs.writeSync(fd, c, 0, c.length, pos);
                    pos += c.length;
                    done += c.length;
                    if (onProgress && Date.now() - lastTick > 2000) {
                        lastTick = Date.now();
                        onProgress({ downloaded: done, total, percent: Math.floor((done / total) * 100) });
                    }
                }
            } catch (e) {
                failures++;
                if (failures > 4) throw e;
                console.warn(`    ⚠️ range ${start}-${end} retry ${failures}: ${e.message}`);
                await new Promise((r) => setTimeout(r, 3000 * failures));
            }
        }
    };

    try {
        const jobs = [];
        for (let i = 0; i < parts; i++) {
            const start = i * chunk;
            const end = Math.min(total - 1, start + chunk - 1);
            if (start > end) break;
            jobs.push(fetchRange(start, end));
        }
        await Promise.all(jobs);
    } finally {
        fs.closeSync(fd);
    }

    const size = fs.statSync(destPath).size;
    if (size !== total) throw new Error(`Parallel download size mismatch (${size} vs ${total})`);
    return { path: destPath, size, url: finalUrl };
}

// ---------------------------------------------------------------- archives

/**
 * The archive type from its first bytes: a link may end without an extension (".bin"), and the
 * archive.org Shank 2 file is a plain .tar.
 */
function archiveKindByContent(filePath) {
    try {
        const fd = fs.openSync(filePath, 'r');
        const head = Buffer.alloc(512);
        const read = fs.readSync(fd, head, 0, 512, 0);
        fs.closeSync(fd);
        if (read < 4) return null;
        const magic4 = head.subarray(0, 4).toString('latin1');
        if (magic4.startsWith('PK')) return 'zip';
        if (magic4 === 'Rar!') return 'rar';
        if (magic4.startsWith('7z')) return '7z';
        if (head[0] === 0x1f && head[1] === 0x8b) return 'gz';
        if (read >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
        return null;
    } catch {
        return null;
    }
}

function isArchiveName(name) {
    return /\.(zip|rar|7z|tar|tgz|gz)$/i.test(String(name || ''));
}

function stripTopLevel(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length === 1 && entries[0].isDirectory()) {
        const inner = path.join(dir, entries[0].name);
        const tmp = `${dir}.__flat`;
        fs.renameSync(inner, tmp);
        fs.rmSync(dir, { recursive: true, force: true });
        fs.renameSync(tmp, dir);
    }
    return dir;
}

/** A .tar left inside destDir by an extractor that stops at the gzip layer (e.g. `7z x a.tar.gz`). */
function unpackInnerTar(destDir) {
    const cmd = whichSync('tar') ? 'tar' : whichSync('bsdtar') ? 'bsdtar' : null;
    if (!cmd) return;
    for (let i = 0; i < 2; i++) {
        const entries = fs.readdirSync(destDir, { withFileTypes: true });
        if (entries.length !== 1 || !entries[0].isFile() || !/\.tar$/i.test(entries[0].name)) return;
        const inner = path.join(destDir, entries[0].name);
        execSync(`${cmd} -xf "${inner}" -C "${destDir}"`, { stdio: 'ignore', shell: true });
        fs.unlinkSync(inner);
    }
}

function extractArchive(archivePath, destDir, password = '') {
    const originalDestDir = destDir;
    archivePath = path.resolve(archivePath);
    destDir = path.resolve(destDir);
    ensureDir(destDir);
    const pw = String(password || '').trim();
    const attempts = [];
    // RAR: unrar first (7z fails on some RAR5 and multi-volume sets).
    const isRar = /\.rar$/i.test(archivePath) || archiveKindByContent(archivePath) === 'rar';
    // tar family: tar first, because `7z x foo.tar.gz` extracts only the inner foo.tar file.
    const headKind = archiveKindByContent(archivePath);
    const isTarFamily = /\.(tar|tgz|tbz2?|txz|tar\.(gz|bz2|xz))$/i.test(archivePath) || headKind === 'tar' || headKind === 'gz';
    if (isRar && whichSync('unrar')) {
        const args = ['x', '-o+', '-y'];
        if (pw) args.push(`-p${pw}`);
        args.push(archivePath, destDir + path.sep);
        attempts.push(['unrar', args]);
    }
    if (isTarFamily) {
        if (whichSync('tar')) attempts.push(['tar', ['-xf', archivePath, '-C', destDir]]);
        if (whichSync('bsdtar')) attempts.push(['bsdtar', ['-xf', archivePath, '-C', destDir]]);
    }
    if (whichSync('7z')) {
        const args = ['x', '-y'];
        if (pw) args.push(`-p${pw}`);
        args.push(`-o${destDir}`, archivePath);
        attempts.push(['7z', args]);
    }
    if (whichSync('7za')) {
        const args = ['x', '-y'];
        if (pw) args.push(`-p${pw}`);
        args.push(`-o${destDir}`, archivePath);
        attempts.push(['7za', args]);
    }
    if (whichSync('7zz')) {
        const args = ['x', '-y'];
        if (pw) args.push(`-p${pw}`);
        args.push(`-o${destDir}`, archivePath);
        attempts.push(['7zz', args]);
    }
    if (isRar && whichSync('bsdtar')) {
        const args = ['-xf', archivePath, '-C', destDir];
        if (pw) args.push('--passphrase', pw);
        attempts.push(['bsdtar', args]);
    }
    if (!isRar && whichSync('unrar')) {
        const args = ['x', '-o+', '-y'];
        if (pw) args.push(`-p${pw}`);
        args.push(archivePath, destDir + path.sep);
        attempts.push(['unrar', args]);
    }
    if (whichSync('unzip')) {
        const args = ['-o', '-q'];
        if (pw) args.push('-P', pw);
        args.push(archivePath, '-d', destDir);
        attempts.push(['unzip', args]);
    }
    if (!isTarFamily && whichSync('tar')) attempts.push(['tar', ['-xf', archivePath, '-C', destDir]]);
    if (!isTarFamily && whichSync('bsdtar')) attempts.push(['bsdtar', ['-xf', archivePath, '-C', destDir]]);
    if (process.platform === 'win32') {
        attempts.push([
            'powershell',
            ['-NoProfile', '-Command', `Expand-Archive -LiteralPath "${archivePath}" -DestinationPath "${destDir}" -Force`],
        ]);
    }
    if (!attempts.length) throw new Error('No archive extractor found (7z, unrar, unzip or tar)');

    let lastErr = null;
    let tried = 0;
    const failures = [];
    for (const [cmd, args] of attempts) {
        // clear any partial output of a failed extractor before the next attempt
        if (tried++ > 0) {
            for (const f of fs.readdirSync(destDir)) {
                fs.rmSync(path.join(destDir, f), { recursive: true, force: true });
            }
        }
        try {
            const out = execSync([cmd, ...args].map((a) => (/[\s"()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' '), {
                stdio: 'pipe',
                shell: true,
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            });
            if (fs.readdirSync(destDir).length > 0) {
                unpackInnerTar(destDir);
                return originalDestDir;
            }
            failures.push(`${cmd}: produced no output`);
        } catch (e) {
            const msg = [e && e.stderr, e && e.stdout, e && e.message].filter(Boolean).join(' ').trim().replace(/\s+/g, ' ').slice(0, 400);
            failures.push(`${cmd}: ${msg || 'failed'}`);
            console.warn(`    ⚠️  ${cmd} failed: ${msg || 'unknown error'}`);
            lastErr = e;
        }
    }
    throw new Error(`Could not extract ${path.basename(archivePath)}: ${failures.join(' | ')}`);
}

/**
 * Inner archives: the archive.org "XBLAplus" RARs are a RAR holding a multi-volume RAR set
 * (xp-shank.rar + xp-shank.r00 ... r36), so the game package is one level deeper.
 */
function findNestedArchives(dir) {
    const files = walkFiles(dir);
    const lower = new Set(files.map((f) => path.basename(f).toLowerCase()));
    const picks = [];

    for (const f of files) {
        const base = path.basename(f);
        const low = base.toLowerCase();
        // part1.rar / .part01.rar of a multi-volume set
        if (/\.part0*1\.rar$/i.test(low)) {
            picks.push(f);
            continue;
        }
        // the classic set: xp-shank.rar with xp-shank.r00 next to it
        if (low.endsWith('.rar') && !/\.part\d+\.rar$/i.test(low)) {
            const stem = low.replace(/\.rar$/, '');
            if (lower.has(`${stem}.r00`)) {
                picks.push(f);
                continue;
            }
        }
        // single archive
        if (/\.(zip|7z|tar|tgz)$/i.test(low)) picks.push(f);
    }
    return [...new Set(picks)];
}

function deleteArchiveSet(archivePath) {
    const dir = path.dirname(archivePath);
    const base = path.basename(archivePath);
    const low = base.toLowerCase();
    const stem = low.replace(/\.(rar|zip|7z|tar|tgz)$/i, '');
    for (const f of fs.readdirSync(dir)) {
        const fl = f.toLowerCase();
        if (fl === low || fl.startsWith(`${stem}.r`) && /^(r\d{2,3}|part\d+\.rar)$/i.test(fl.slice(stem.length + 1))) {
            try {
                fs.unlinkSync(path.join(dir, f));
            } catch {
                /* ignore */
            }
        }
    }
}

/**
 * Extracts inner archives as well (and deletes the archive files afterwards to save disk space).
 */
function extractNested(dir, depth = 0, password = '') {
    if (depth > 3) return dir;
    const nested = findNestedArchives(dir);
    for (const archive of nested) {
        const out = `${archive}.extracted`;
        fs.rmSync(out, { recursive: true, force: true });
        console.log(`    🗜️  Extracting inner archive: ${path.basename(archive)}`);
        extractArchive(archive, out, password);
        deleteArchiveSet(archive);
        extractNested(out, depth + 1, password);
    }
    return dir;
}

function walkFiles(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, out);
        else out.push(full);
    }
    return out;
}

function isStfsPackage(filePath) {
    try {
        const size = fs.statSync(filePath).size;
        if (size < 1024 * 1024) return false;
        const fd = fs.openSync(filePath, 'r');
        try {
            const head = Buffer.alloc(4);
            fs.readSync(fd, head, 0, 4, 0);
            const magic = head.toString('latin1');
            return magic === 'CON ' || magic === 'LIVE' || magic === 'PIRS';
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

/**
 * Locate what the NX Porting Kit installer page calls "your game":
 * a folder holding default.xex, or the Xbox Live Arcade content package file.
 */
function findGameInput(searchRoot, titleIds = []) {
    if (!fs.existsSync(searchRoot)) return null;
    const stat = fs.statSync(searchRoot);
    if (stat.isFile()) return searchRoot;

    // 1. extracted game folder (default.xex)
    const xexHit = walkFiles(searchRoot).find((f) => path.basename(f).toLowerCase() === 'default.xex');
    if (xexHit) return path.dirname(xexHit);

    // 2. content package named after the title ID (58410A62 / 5841120C)
    const all = walkFiles(searchRoot);
    for (const id of titleIds) {
        const named = all.find((f) => new RegExp(`^${id}(\\.[a-z0-9]+)?$`, 'i').test(path.basename(f)));
        if (named && isStfsPackage(named)) return named;
    }

    // 3. any STFS package (largest one first)
    const stfs = all.filter(isStfsPackage).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    if (stfs.length) return stfs[0];

    return null;
}

// ---------------------------------------------------------------- prod.keys

/**
 * The size hacBrewPack expects for each key, in hex digits (its Keys.cs table: 16 byte keys, and the
 * few larger ones). hacBrewPack stops with "Key (…) must be 32 hex digits!" as soon as one key is off.
 */
function expectedKeyHexLength(name) {
    const n = String(name || '').toLowerCase();
    if (n === 'ssl_rsa_key') return 512;
    if (n === 'eticket_rsa_keypair') return 1056;
    if (n === 'header_key' || n === 'header_key_source') return 64;
    if (/^bis_key(_source)?_\d+$/.test(n)) return 64;
    return 32;
}

/**
 * Makes any prod.keys acceptable to hacBrewPack, whatever its source (the keys archive of the site
 * carries 33 keys with an extra "00" at the end): a longer value is cut to the size of its key, a
 * short one is padded, and a key that cannot be fixed is dropped (except the ones a pack needs).
 * Every correction is reported by name, never by key material.
 */
function sanitizeProdKeys(text) {
    const report = { total: 0, cut: 0, dropped: 0, droppedNames: [], padded: 0 };
    const essential = /^(header_key|aes_kek_generation_source|aes_key_generation_source|key_area_key_application_0\d|titlekek_0\d|master_key_0\d|bis_key_0\d)$/i;
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^(\s*)([A-Za-z0-9_]+)(\s*=\s*)([0-9a-fA-F]+)(\s*)$/);
        if (!m) {
            out.push(line);
            continue;
        }
        const [, pre, key, eq, value, post] = m;
        report.total++;
        const want = expectedKeyHexLength(key);
        let v = value;
        if (v.length > want) {
            v = v.slice(0, want);
            report.cut++;
            console.log(`    ✂️  ${key}: ${value.length} -> ${want} hex digits`);
        } else if (v.length < want) {
            if (!essential.test(key)) {
                report.dropped++;
                report.droppedNames.push(`${key} (${value.length} hex)`);
                continue;
            }
            v = v.padEnd(want, '0');
            report.padded++;
            console.log(`    ➕ ${key}: ${value.length} -> ${want} hex digits`);
        }
        out.push(`${pre}${key}${eq}${v}${post}`);
    }
    return { text: out.join('\n'), report };
}

// ---------------------------------------------------------------- site API

function apiRequest(baseUrl, token, endpoint, method = 'GET', data = null) {
    return new Promise((resolve, reject) => {
        const urlStr = `${baseUrl}${endpoint}`;
        const parsed = new URL(urlStr);
        const lib = parsed.protocol === 'https:' ? https : http;
        const payload = data === null || data === undefined ? null : Buffer.from(JSON.stringify(data), 'utf-8');
        const headers = {
            'User-Agent': 'Shank-Ports-Worker/1.0',
            Accept: 'application/json',
            'X-SYNC-TOKEN': token,
            Authorization: `Bearer ${token}`,
        };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }
        const req = lib.request(
            {
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: parsed.pathname + parsed.search,
                method,
                headers,
            },
            (res) => {
                let body = '';
                res.on('data', (c) => (body += c));
                res.on('end', () => {
                    let parsedBody = body;
                    try {
                        parsedBody = JSON.parse(body);
                    } catch {
                        /* keep text */
                    }
                    if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsedBody);
                    else
                        reject(
                            new Error(
                                `API HTTP ${res.statusCode}: ${
                                    typeof parsedBody === 'object' ? JSON.stringify(parsedBody) : body
                                }`
                            )
                        );
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function writeResult(file, data) {
    if (file) {
        ensureDir(path.dirname(file));
        fs.writeFileSync(file, JSON.stringify(data, null, 2));
    }
    console.log(`::RESULT::${JSON.stringify(data)}`);
}

module.exports = {
    PORTS,
    parseArgs,
    portConfig,
    formatBytes,
    sanitizeFilename,
    cleanFolderName,
    ensureDir,
    whichSync,
    runCmd,
    requestRaw,
    httpGetBuffer,
    httpGetText,
    httpGetJson,
    downloadToFile,
    downloadFast,
    isArchiveName,
    archiveKindByContent,
    extractArchive,
    extractNested,
    stripTopLevel,
    walkFiles,
    findGameInput,
    apiRequest,
    writeResult,
    expectedKeyHexLength,
    sanitizeProdKeys,
};
