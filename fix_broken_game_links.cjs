#!/usr/bin/env node

/**
 * Re-upload broken game download files to a fresh "_new" folder on AbreHamrahi
 * and update the website links through the existing sync API.
 *
 * Per affected game:
 *   1. Find the game folder under Nintendo_Switch and create/ensure "<folder>_new".
 *   2. Download every file from the old folder via the authenticated cloud API
 *      (public old links are blocked with 403 "file is unsafe").
 *   3. By default: upload byte-for-byte copies into "<folder>_new" preserving subfolders.
 *      With --repack: download all parts of a series, extract the archive, add an
 *      ninten2.ir intro TXT, then re-pack into header-encrypted (-hp), fast
 *      stored (-m0 by default; raise --compress-level for real compression)
 *      password-protected RAR parts and upload those instead.
 *   4. Create + verify a new public link for every file (1-byte Range GET, expect 206).
 *   5. Send the full files array to the existing POST /api/v1/games/queue/sync-files.
 *   6. Old folders are intentionally kept: AbreHamrahi refuses every delete
 *      request (files and folders), so no deletion is attempted.
 *
 * Safe to re-run: files already present in "_new" with the same size are reused
 * (byte-copy mode only; repack mode always rebuilds the archives).
 *
 * Usage:
 *   node scripts/fix_broken_game_links.cjs --game-id 6 --dry-run
 *   node scripts/fix_broken_game_links.cjs --game-id 6
 *   node scripts/fix_broken_game_links.cjs --game-id 6 --repack
 *   node scripts/fix_broken_game_links.cjs --matrix
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync, spawnSync } = require('child_process');

const {
    request,
    getAccessToken,
    createPublicLink,
    uploadFileToHamrahi,
} = require('./hamrahi_uploader.cjs');

// ------------------------------------------------------------------ args
const args = process.argv.slice(2);
const params = {};
for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
    const eq = args[i].indexOf('=');
    if (eq > 2) {
        // Support both --key=value and --key value
        params[args[i].slice(2, eq)] = args[i].slice(eq + 1);
        continue;
    }
    const key = args[i].slice(2);
    const next = args[i + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    params[key] = hasValue ? args[++i] : true;
}
function boolParam(name, defaultValue) {
    const v = params[name];
    if (v === undefined) return defaultValue;
    if (v === true || v === 'true' || v === '1' || v === 'yes') return true;
    if (v === 'false' || v === '0' || v === 'no') return false;
    return defaultValue;
}

const HAMRAHI_HOST = (process.env.ABREHAMRAHI_HOST || process.env.HAMRAHI_HOST || 'eshterak.cloud').trim();
const SITE_URL = (params['site-url'] || process.env.SITE_URL || 'https://ninten2.ir').replace(/\/+$/, '');
const SYNC_TOKEN = params['sync-token'] || process.env.SYNC_API_TOKEN || '';
const REFRESH_TOKEN = params['refresh-token'] || process.env.ABREHAMRAHI_REFRESH_TOKEN || '';
const MANIFEST_FILE = path.resolve(__dirname, params.manifest || 'broken_games_2026-12-21.json');
const OUT_DIR = path.resolve(__dirname, params['out-dir'] || 'out/fix_runs');
// Temp dir for downloads/extraction/repack. /tmp on small cloud boxes can be
// tiny or a separate tmpfs; point this at a disk with enough room (e.g. /workspace/tmp).
const TEMP_ROOT = path.resolve(params['temp-dir'] || process.env.FIX_TEMP_DIR || os.tmpdir());
const MIN_FREE_MB = Math.max(0, parseInt(params['min-free-mb'] || process.env.MIN_FREE_MB || '1024', 10) || 0);
const CATALOG_FILE = params['catalog-file'] ? path.resolve(params['catalog-file']) : null;
const DRY_RUN = boolParam('dry-run', false);
const KEEP_TEMP = boolParam('keep-temp', false);
// Before each game starts downloading, wipe leftover ninten2-fix-* temp dirs
// (from this or earlier runs) so stale gigabytes never accumulate / cause ENOSPC.
const CLEAN_TMP = boolParam('clean-tmp', true);
const LIMIT_FILES = Math.max(0, parseInt(params['limit-files'] || '0', 10) || 0);
const UPLOAD_CONCURRENCY = Math.max(1, Math.min(parseInt(params['upload-concurrency'] || '2', 10) || 2, 16));
// Multi-connection download accelerator (aria2 is installed in the workflow, same as sync_games.yml).
const DOWNLOAD_CONNECTIONS = Math.max(1, Math.min(parseInt(params['download-connections'] || process.env.DOWNLOAD_CONNECTIONS || '8', 10) || 8, 32));
// Marker added to the end of the file NAME (before any .partNN.rar /
// extension suffix), so the stored name differs from the original while the
// part/format suffix stays intact:
// Foo.part01.rar -> Foo_ninten2.part01.rar, Game.nsp -> Game_ninten2.nsp.
const TARGET_NAME_AFFIX = params['name-affix'] !== undefined ? String(params['name-affix']) : '_ninten2';
// Repack mode: extract the downloaded archive(s), drop in an intro TXT for
// ninten2.ir, then re-pack as password-protected RAR parts (like sync_games.cjs).
const REPACK = boolParam('repack', false);
const ZIP_PASSWORD = params['zip-password'] || process.env.ZIP_PASSWORD || 'ninten2.ir';
const PART_SIZE_MB = Math.max(50, parseInt(params['part-size-mb'] || process.env.PART_SIZE_MB || '950', 10) || 950);
// Compression level: 0 = store (fast, default), 1-9 = real compression.
// Note: parseInt('0') is falsy, so use Number.isFinite to preserve an explicit 0.
const parsedCompressLevel = parseInt(params['compress-level'] !== undefined ? params['compress-level'] : (process.env.COMPRESS_LEVEL !== undefined ? process.env.COMPRESS_LEVEL : '0'), 10);
const COMPRESS_LEVEL = Number.isFinite(parsedCompressLevel) ? Math.max(0, Math.min(parsedCompressLevel, 9)) : 0;
const INTRO_TXT_NAME = params['intro-txt-name'] || 'ninten2.ir.txt';
const INTRO_TXT_CONTENT = params['intro-txt'] || process.env.INTRO_TXT_CONTENT || [
    '============================================',
    '             ninten2.ir',
    '============================================',
    '',
    'مرجع دانلود بازی های نینتندو سوییچ با لینک مستقیم',
    'جدیدترین بازی ها، آپدیت و تمام DLC ها به صورت رایگان.',
    '',
    '🌐 Website : https://ninten2.ir',
    '📢 Telegram : https://t.me/ninten2blog',
    '',
    'اگر این فایل مفید بود، ما را به دوستانتان معرفی کنید.',
    '============================================',
    '',
].join('\n');
const GAME_ID = params['game-id'] ? parseInt(params['game-id'], 10) : null;
const LIMIT_GAMES = Math.max(0, parseInt(params['limit-games'] || '0', 10) || 0);
const GAME_IDS = String(params['game-ids'] || '')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n) && n > 0);

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
// eshterak.cloud caps/truncates single objects & responses around 1000 MiB.
// Use explicit <=900 MiB Range requests for large files and detect truncated sources.
const RANGE_CHUNK_BYTES = 900 * 1024 * 1024;

// ---------------------------------------------------------------- helpers
const sleep = ms => new Promise(r => setTimeout(r, ms));

function log(msg) {
    console.log(msg);
}

/** Available free bytes on the filesystem holding dirPath (null if unknown). */
function freeDiskBytes(dirPath) {
    try {
        if (typeof fs.statfsSync === 'function') {
            const s = fs.statfsSync(dirPath);
            return Number(s.bavail) * Number(s.bsize);
        }
    } catch (e) { /* fall through */ }
    return null;
}

function fmtFreeSpace(dirPath) {
    const b = freeDiskBytes(dirPath);
    return b === null ? 'unknown' : fmtSize(b);
}

/** Remove stale ninten2-fix-* temp dirs in TEMP_ROOT and os.tmpdir() (our own only). */
function cleanupOwnTempDirs() {
    const roots = [...new Set([TEMP_ROOT, os.tmpdir()])];
    let removed = 0;
    let freed = 0;
    for (const root of roots) {
        let entries;
        try { entries = fs.readdirSync(root); } catch (e) { continue; }
        for (const name of entries) {
            if (!name.startsWith('ninten2-fix-')) continue;
            const full = path.join(root, name);
            try {
                if (!fs.lstatSync(full).isDirectory()) continue;
                // Never delete the currently active temp dir of this process.
                if (activeTempDir && path.resolve(full) === path.resolve(activeTempDir)) continue;
                freed += getDirSize(full);
                fs.rmSync(full, { recursive: true, force: true });
                removed++;
            } catch (e) { /* ignore busy/vanished dirs */ }
        }
    }
    if (removed) log(`   🧹 Cleaned ${removed} leftover temp dir(s) (${fmtSize(freed)} freed).`);
}

let activeTempDir = null;

function loadManifest() {
    const data = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
    let games = Array.isArray(data.games) ? data.games : [];
    if (GAME_ID) games = games.filter(g => Number(g.game_id) === GAME_ID);
    if (GAME_IDS.length) games = games.filter(g => GAME_IDS.includes(Number(g.game_id)));
    if (LIMIT_GAMES > 0) games = games.slice(0, LIMIT_GAMES);
    return games;
}

// --matrix mode is used by the GitHub Actions prepare job (no secrets needed).
if (params.matrix) {
    const games = loadManifest();
    const matrix = { include: games.map(g => ({ game_id: Number(g.game_id), game_title: g.game_title })) };
    process.stdout.write(JSON.stringify(matrix));
    process.exit(0);
}

// --check-done only needs SYNC_API_TOKEN to read the site catalog (or no token with --catalog-file).
const CHECK_DONE = boolParam('check-done', false);
// In the main run, probe each game's current site links BEFORE downloading/repacking;
// if every link is already healthy, skip the game entirely (no download, no cloud work).
// Pass --skip-done=false to force reprocessing even healthy games.
const SKIP_DONE = boolParam('skip-done', true);
if (!CHECK_DONE && (!REFRESH_TOKEN || !SYNC_TOKEN)) {
    console.error('❌ Missing ABREHAMRAHI_REFRESH_TOKEN or SYNC_API_TOKEN.');
    process.exit(1);
}
if (CHECK_DONE && !CATALOG_FILE && !SYNC_TOKEN) {
    console.error('❌ Missing SYNC_API_TOKEN.');
    process.exit(1);
}

// ---------------------------------------------------------- token manager
let cachedToken = null;
let cachedTokenExp = 0;

function jwtExp(token) {
    try {
        const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
        return Number(payload.exp) || 0;
    } catch (e) {
        return 0;
    }
}

async function getToken(force = false) {
    const now = Math.floor(Date.now() / 1000);
    if (!force && cachedToken && now < cachedTokenExp - 90) return cachedToken;
    cachedToken = await getAccessToken(REFRESH_TOKEN);
    cachedTokenExp = jwtExp(cachedToken);
    return cachedToken;
}

// ------------------------------------------------------------- cloud API
async function cloudFetch(pathStr, method = 'GET', data = null) {
    let token = await getToken();
    const doReq = async (tok) => {
        const headers = {
            'Authorization': `Bearer ${tok}`,
            'Accept': 'application/json',
            'User-Agent': UA,
        };
        if (data !== null) headers['Content-Type'] = 'application/json';
        return request({ hostname: HAMRAHI_HOST, path: pathStr, method, headers }, data);
    };
    let res = await doReq(token);
    if (res.status === 401 || (res.body && res.body.code === 'token_not_valid')) {
        token = await getToken(true);
        res = await doReq(token);
    }
    return res;
}

function relativeUrl(u) {
    if (!u) return null;
    if (!String(u).startsWith('http')) return u;
    const x = new URL(u);
    return x.pathname + x.search;
}

async function listFolder(parentId, pageSize = 100) {
    let pathStr = parentId
        ? `/api/v2/flat/list-objects/?parent=${parentId}&limit=${pageSize}`
        : `/api/v2/flat/list-objects/?limit=${pageSize}`;
    const items = [];
    let guard = 0;
    while (pathStr && guard < 500) {
        guard++;
        const res = await cloudFetch(pathStr);
        if (res.status !== 200 || !Array.isArray(res.body?.results)) {
            throw new Error(`list-objects failed (HTTP ${res.status}): ${JSON.stringify(res.body).slice(0, 300)}`);
        }
        items.push(...res.body.results);
        pathStr = relativeUrl(res.body.next);
    }
    return items;
}

async function createFolder(name, parentId) {
    const res = await cloudFetch('/api/v2/flat/create-folder/', 'POST', { name, parent: parentId });
    if ((res.status === 200 || res.status === 201) && res.body) {
        const id = res.body.id || res.body.data?.id || res.body.folder?.id;
        if (id) return id;
    }
    throw new Error(`create-folder "${name}" failed (HTTP ${res.status}): ${JSON.stringify(res.body).slice(0, 300)}`);
}

async function listTree(rootId) {
    const files = [];
    const folders = [];
    const queue = [{ id: rootId, rel: '' }];
    let guard = 0;
    while (queue.length && guard < 5000) {
        guard++;
        const cur = queue.shift();
        const items = await listFolder(cur.id);
        for (const it of items) {
            if (!it || !it.id) continue;
            const name = String(it.name || 'unnamed');
            const rel = cur.rel ? `${cur.rel}/${name}` : name;
            if (it.type === 'folder') {
                folders.push({ id: it.id, name, rel });
                queue.push({ id: it.id, rel });
            } else {
                files.push({
                    id: it.id,
                    name,
                    rel,
                    size: Number(it.size) || 0,
                    obj_hash: it.obj_hash || null,
                    download_url: it.download_url || null,
                    upload_status: it.upload_status || 'COMPLETE',
                    etag: it.etag || null,
                });
            }
        }
    }
    files.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
    return { files, folders };
}

async function ensureFolderChain(rootId, relDir, cache) {
    if (!relDir || relDir === '.' || relDir === '/') return rootId;
    if (cache.has(relDir)) return cache.get(relDir);
    const parts = relDir.split('/').filter(Boolean);
    let parent = rootId;
    let prefix = '';
    for (const part of parts) {
        prefix = prefix ? `${prefix}/${part}` : part;
        if (cache.has(prefix)) {
            parent = cache.get(prefix);
            continue;
        }
        const children = await listFolder(parent);
        let folder = children.find(x => x.type === 'folder' && String(x.name).toLowerCase() === part.toLowerCase());
        let id;
        if (folder) {
            id = folder.id;
        } else {
            id = await createFolder(part, parent);
            log(`      📁 Created cloud folder "${prefix}" (ID: ${id})`);
        }
        cache.set(prefix, id);
        parent = id;
    }
    return parent;
}

// ------------------------------------------------------------ site API
async function siteRequest(endpoint, method = 'GET', data = null) {
    const full = new URL(endpoint.startsWith('http') ? endpoint : `${SITE_URL}${endpoint}`);
    const client = full.protocol === 'https:' ? https : http;
    const payload = data !== null ? JSON.stringify(data) : null;
    const headers = {
        'User-Agent': 'Ninten2-BrokenLinkFixer/1.0',
        'X-SYNC-TOKEN': SYNC_TOKEN,
        'Accept': 'application/json',
    };
    if (payload !== null) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
    }
    return new Promise((resolve, reject) => {
        const req = client.request(full, { method, headers, timeout: 60000 }, res => {
            let body = '';
            res.on('data', c => { body += c; });
            res.on('end', () => {
                let parsed = body;
                try { parsed = JSON.parse(body); } catch (e) { /* keep raw */ }
                resolve({ status: res.statusCode, headers: res.headers, body: parsed });
            });
        });
        req.on('timeout', () => req.destroy(new Error('Site request timed out')));
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function siteRequestWithRetry(endpoint, method = 'GET', data = null) {
    let res;
    for (let attempt = 1; attempt <= 8; attempt++) {
        res = await siteRequest(endpoint, method, data);
        if (res.status === 429) {
            const sec = parseInt(res.headers['retry-after'], 10);
            const wait = Number.isFinite(sec) ? Math.max(1, sec) * 1000 : 61000;
            log(`   ⏳ Site rate limit; waiting ${Math.round(wait / 1000)}s...`);
            await sleep(wait);
            continue;
        }
        if (res.status >= 500 && attempt < 8) {
            await sleep(3000 * attempt);
            continue;
        }
        return res;
    }
    return res;
}

async function fetchCatalog() {
    if (CATALOG_FILE) {
        return JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8'));
    }
    const res = await siteRequestWithRetry('/api/v1/games/queue/all-games');
    if (res.status !== 200 || !Array.isArray(res.body?.data)) {
        throw new Error(`Could not fetch game catalog (HTTP ${res.status}): ${JSON.stringify(res.body).slice(0, 300)}`);
    }
    return res.body.data;
}

async function syncGameFiles(gameId, files) {
    const res = await siteRequestWithRetry('/api/v1/games/queue/sync-files', 'POST', { game_id: gameId, files });
    if (res.status !== 200 || res.body?.status !== 'success') {
        throw new Error(`sync-files failed for game #${gameId} (HTTP ${res.status}): ${JSON.stringify(res.body).slice(0, 400)}`);
    }
    return res.body;
}

// ------------------------------------------------------------- matching
function normalizeText(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokenFromUrl(url) {
    if (!url) return null;
    const s = String(url);
    let m = s.match(/\/o\/(?:public|obj-public)\/([A-Za-z0-9_-]+)\//);
    if (m) return m[1];
    m = s.match(/\/o\/([A-Za-z0-9_-]+)\//);
    return m ? m[1] : null;
}

function fileTypeFromRel(rel) {
    const dir = path.posix.dirname(rel).toLowerCase();
    if (dir.includes('update')) return 'update';
    if (dir.includes('dlc')) return 'dlc';
    return 'base_game';
}

function partFromName(name) {
    const m = String(name || '').match(/part[\s._-]*(\d+)/i);
    return m ? parseInt(m[1], 10) : 1;
}

function fileFormatFromName(name) {
    const ext = path.posix.extname(String(name || '')).toLowerCase();
    const map = { '.rar': 'RAR', '.zip': 'ZIP', '.7z': '7Z', '.nsp': 'NSP', '.xci': 'XCI', '.nsz': 'NSZ' };
    return map[ext] || 'RAR';
}

function scoreFolder(game, folder) {
    const targets = [game.title, game.title_fa, game.slug, game.title_id]
        .map(normalizeText)
        .filter(Boolean);
    const nf = normalizeText(folder.name);
    if (!nf) return 0;
    let score = 0;
    for (const t of targets) {
        if (nf === t) score = Math.max(score, 1000);
        else if (nf.length >= 5 && (t.includes(nf) || nf.includes(t))) {
            const ratio = Math.min(nf.length, t.length) / Math.max(nf.length, t.length);
            score = Math.max(score, 100 + Math.round(ratio * 400));
        }
    }
    return score;
}

function strongMatchedRowIds(game, files) {
    const groups = buildSeriesGroups(files);
    const names = new Set(files.map(f => f.name.toLowerCase()));
    const bases = new Set(files.map(f => f.name.toLowerCase().replace(/\.[a-z0-9]+$/i, '')));
    const matched = new Set();
    for (const row of game.files) {
        if (row.file_name) {
            const n = String(row.file_name).toLowerCase();
            const b = n.replace(/\.[a-z0-9]+$/i, '');
            if (names.has(n) || bases.has(b)) {
                matched.add(row.id);
                continue;
            }
        }
        const dbMB = parseSizeMB(row.file_size);
        const scored = files
            .map(f => ({ f, score: scoreCandidateForRow(row, f, groups) }))
            .filter(x => Number.isFinite(x.score))
            .sort((a, b) => b.score - a.score);
        if (!scored.length) continue;
        const top = scored[0];
        if (dbMB) {
            const tolerance = Math.max(1.5, dbMB * 0.02);
            if (Math.abs(top.f.size / 1048576 - dbMB) > tolerance) continue;
        }
        if (top.score >= 100) matched.add(row.id);
    }
    return matched;
}

/**
 * The account has multiple root folders (two "Nintendo_Switch" folders and a
 * "Nintendo_Switch_2" folder). Collect folders from all of them so a game can
 * be found in whichever root actually holds its files.
 */
async function prepareCloud() {
    const rootItems = await listFolder(null);
    const nsRoots = rootItems.filter(i => i.type === 'folder' && /^Nintendo_Switch/i.test(String(i.name || '')));
    const folders = [];
    for (const root of nsRoots) {
        const children = await listFolder(root.id);
        for (const c of children) {
            if (c.type === 'folder') {
                folders.push({
                    id: c.id,
                    name: c.name,
                    rootId: root.id,
                    rootName: root.name,
                });
            }
        }
    }
    return { rootItems, nsRoots, folders };
}

function buildFileIndex(files) {
    const byHash = new Map();
    const byName = new Map();
    const byBase = new Map();
    for (const f of files) {
        const hashes = [];
        if (f.obj_hash) hashes.push(String(f.obj_hash).toLowerCase());
        const tok = tokenFromUrl(f.download_url);
        if (tok) hashes.push(tok.toLowerCase());
        for (const h of hashes) if (!byHash.has(h)) byHash.set(h, f);
        const name = String(f.name || '').toLowerCase();
        if (name && !byName.has(name)) byName.set(name, f);
        const base = name.replace(/\.[a-z0-9]+$/i, '');
        if (base && !byBase.has(base)) byBase.set(base, f);
    }
    return { byHash, byName, byBase };
}

function parseSizeMB(s) {
    if (!s) return null;
    const m = String(s).trim().match(/([\d.]+)\s*(B|KB|MB|GB|TB)/i);
    if (!m) return null;
    const v = parseFloat(m[1]);
    const unit = m[2].toUpperCase();
    const mult = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024, TB: 1048576 };
    return v * (mult[unit] || 0);
}

function seriesKey(file) {
    return file.name
        .toLowerCase()
        .replace(/\.[a-z0-9]+$/i, '')
        .replace(/[._\-\s]*part[\s._-]*\d+$/i, '');
}

function buildSeriesGroups(files) {
    const groups = new Map();
    for (const f of files) {
        const key = `${fileTypeFromRel(f.rel)}|${seriesKey(f)}`;
        if (!groups.has(key)) groups.set(key, { key, files: [], maxPart: 0 });
        const g = groups.get(key);
        g.files.push(f);
        g.maxPart = Math.max(g.maxPart, partFromName(f.name));
    }
    return groups;
}

const TITLE_STOPWORDS = new Set([
    'game', 'games', 'base', 'update', 'updates', 'dlc', 'pack', 'the', 'and', 'for', 'with', 'from',
    'part', 'version', 'download', 'nintendo', 'switch', 'eshop', 'full', 'edition', 'ninten2', 'ninten',
    'replay', 'remastered', 'complete', 'collection', 'deluxe', 'definitive', 'digital', 'new', 'all', 'inc',
]);

function titleTokens(title) {
    const words = String(title || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    return [...new Set(words.filter(w => w.length >= 3 && !TITLE_STOPWORDS.has(w) && !/^\d+$/.test(w)))];
}

function scoreCandidateForRow(row, file, groups) {
    const wantType = row.file_type || 'base_game';
    if (fileTypeFromRel(file.rel) !== wantType) return -Infinity;
    const wantPart = parseInt(row.part_number || 1, 10) || 1;
    if (partFromName(file.name) !== wantPart) return -Infinity;

    const wantTotal = parseInt(row.total_parts || 1, 10) || 1;
    const group = groups.get(`${wantType}|${seriesKey(file)}`);
    const groupMax = group ? group.maxPart : 1;
    if (wantTotal > 1 && groupMax !== wantTotal) return -Infinity;
    if (wantTotal === 1 && groupMax > 1) return -Infinity;

    let score = 0;
    if (groupMax === wantTotal) score += 100;

    const dbMB = parseSizeMB(row.file_size);
    if (dbMB) {
        const cloudMB = file.size / 1048576;
        const tolerance = Math.max(1.5, dbMB * 0.02);
        if (Math.abs(cloudMB - dbMB) <= tolerance) score += 80;
        else score -= 200;
    }

    const tokens = titleTokens(row.title);
    const fname = file.name.toLowerCase();
    let hits = 0;
    for (const tk of tokens) if (fname.includes(tk)) hits++;
    score += hits * 15;

    return score;
}

function dedupeTree(tree) {
    const seen = new Map();
    const files = [];
    const duplicates = [];
    for (const f of tree.files) {
        if (seen.has(f.rel)) {
            duplicates.push(f);
            continue;
        }
        seen.set(f.rel, f);
        files.push(f);
    }
    return { ...tree, files, duplicates };
}

// ------------------------------------------------- repack (sync_games style)
function fmtSize(bytes) {
    if (!bytes) return '0 MB';
    if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
    return `${(bytes / 1048576).toFixed(2)} MB`;
}

function sanitizeFilename(name) {
    return String(name || 'archive')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
        .replace(/^\.+/, '')
        .replace(/\.+$/, '')
        .trim() || 'archive';
}

function commandExists(cmd) {
    try { execSync(`which ${cmd}`, { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

function detectArchiveType(filePath) {
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(16);
        const n = fs.readSync(fd, buf, 0, 16, 0);
        const b = buf.subarray(0, n);
        if (b.length >= 7 && b[0] === 0x52 && b[1] === 0x61 && b[2] === 0x72 && b[3] === 0x21) return 'RAR';
        if (b.length >= 6 && b[0] === 0x37 && b[1] === 0x7A && b[2] === 0xBC && b[3] === 0xAF && b[4] === 0x27 && b[5] === 0x1C) return '7Z';
        if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4B && (b[2] === 0x03 || b[2] === 0x05 || b[2] === 0x07) && (b[3] === 0x04 || b[3] === 0x06 || b[3] === 0x08)) return 'ZIP';
    } catch (e) { /* unreadable -> treat as plain file */ }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } } }
    return null;
}

/** Extract a (possibly multi-volume, possibly encrypted) archive into outDir. */
function extractArchiveToDir(archivePath, outDir, password) {
    const errors = [];
    const isZip = /\.(zip|z\d{2})$/i.test(archivePath);
    const has7z = commandExists('7z') || commandExists('7za');
    const hasUnrar = commandExists('unrar');
    const hasRar = commandExists('rar');
    const hasUnzip = commandExists('unzip');
    const sevenZ = commandExists('7z') ? '7z' : '7za';

    const attempt = (cmd) => {
        try {
            fs.rmSync(outDir, { recursive: true, force: true });
            fs.mkdirSync(outDir, { recursive: true });
            execSync(cmd, { stdio: 'pipe' });
            return true;
        } catch (e) {
            const stderr = e.stderr ? String(e.stderr).trim().split('\n').filter(Boolean).slice(-2).join(' / ') : '';
            errors.push(`${cmd.split(' ')[0]}: ${(stderr || String(e.message).split('\n')[0]).slice(0, 200)}`);
            return false;
        }
    };

    if (password) {
        if (has7z && attempt(`${sevenZ} x -y -p"${password}" -o"${outDir}" "${archivePath}"`)) return;
        if (hasUnrar && attempt(`unrar x -o+ -y -p"${password}" "${archivePath}" "${outDir}/"`)) return;
        if (hasRar && attempt(`rar x -o+ -y -p"${password}" "${archivePath}" "${outDir}/"`)) return;
        if (isZip && hasUnzip && attempt(`unzip -o -P "${password}" "${archivePath}" -d "${outDir}"`)) return;
    }
    if (has7z && attempt(`${sevenZ} x -y -o"${outDir}" "${archivePath}"`)) return;
    if (isZip && hasUnzip && attempt(`unzip -o "${archivePath}" -d "${outDir}"`)) return;
    if (hasUnrar && attempt(`unrar x -o+ -y "${archivePath}" "${outDir}/"`)) return;
    if (hasRar && attempt(`rar x -o+ -y "${archivePath}" "${outDir}/"`)) return;
    if (!has7z && !hasUnrar && !hasRar && !hasUnzip) {
        throw new Error('NO EXTRACTION TOOL INSTALLED (7z/unrar/rar/unzip all missing). '
            + 'RAR5 header-encrypted (-hp) archives require unrar or rar. '
            + 'Install on Ubuntu: sudo add-apt-repository -y multiverse && sudo apt-get update && '
            + 'sudo apt-get install -y aria2 rar unrar p7zip-full zip unzip');
    }
    throw new Error(`All extractors failed for "${path.basename(archivePath)}": ${errors.join(' | ')}`);
}

function getDirSize(dirPath) {
    let total = 0;
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir)) {
            const fp = path.join(dir, entry);
            const st = fs.statSync(fp);
            if (st.isDirectory()) walk(fp);
            else total += st.size;
        }
    };
    walk(dirPath);
    return total;
}

function verifyArchiveParts(parts, password = ZIP_PASSWORD) {
    if (!parts || !parts.length) throw new Error('No archive parts generated to verify.');
    const first = parts[0];
    const has7z = commandExists('7z') || commandExists('7za');
    const sevenZ = commandExists('7z') ? '7z' : '7za';
    const passArg = password ? `-p"${password}"` : '';
    try {
        if (first.format === 'RAR') {
            execSync(`rar t ${passArg} -y "${first.path}"`, { stdio: 'ignore' });
        } else if (has7z) {
            execSync(`${sevenZ} t ${passArg} -y "${first.path}"`, { stdio: 'ignore' });
        }
    } catch (e) {
        throw new Error(`${first.format} integrity check failed: ${String(e.message).split('\n')[0]}`);
    }
}

/** Same packaging pipeline as sync_games.cjs createProtectedParts(). */
function createProtectedParts(sourcePath, destDir, baseName, password = ZIP_PASSWORD, splitSizeMb = PART_SIZE_MB) {
    if (!fs.existsSync(sourcePath)) throw new Error(`Source not found: ${sourcePath}`);
    const st = fs.statSync(sourcePath);
    const isDirSource = st.isDirectory();
    const totalSize = isDirSource ? getDirSize(sourcePath) : st.size;
    const splitSizeBytes = splitSizeMb * 1024 * 1024;
    const cleanBase = sanitizeFilename(baseName.replace(/\.(rar|zip|7z|nsp|xci)$/i, ''));
    const hasRar = commandExists('rar');
    const has7z = commandExists('7z') || commandExists('7za');
    const hasZip = commandExists('zip');
    const sevenZ = commandExists('7z') ? '7z' : '7za';
    const rarLevel = Math.min(5, COMPRESS_LEVEL);
    const sevenLevel = COMPRESS_LEVEL >= 9 ? 9 : COMPRESS_LEVEL >= 7 ? 7 : COMPRESS_LEVEL >= 5 ? 5 : COMPRESS_LEVEL >= 3 ? 3 : COMPRESS_LEVEL >= 1 ? 1 : 0;
    const zipLevel = Math.min(9, COMPRESS_LEVEL);
    const parts = [];

    for (const ef of fs.readdirSync(destDir).filter(f => f.startsWith(`${cleanBase}.`))) {
        try { fs.unlinkSync(path.join(destDir, ef)); } catch (e) { /* ignore */ }
    }

    if (totalSize > splitSizeBytes && (hasRar || has7z || hasZip)) {
        log(`      📦 ${fmtSize(totalSize)} > ${splitSizeMb}MB -> splitting into ${splitSizeMb}MB parts...`);
        let splitDone = false;
        if (hasRar) {
            try {
                const outBase = path.join(destDir, `${cleanBase}.rar`);
                // -hp: encrypt headers + file names; -m0: fast store (no CPU-heavy compression).
                const passArg = password ? `-hp"${password}"` : '-p-';
                execSync(`rar a -v${splitSizeMb}m -m${rarLevel} -rr3p ${passArg} -ep1 -y "${outBase}" "${sourcePath}"`, { stdio: 'ignore' });
                const made = fs.readdirSync(destDir)
                    .filter(f => f.startsWith(`${cleanBase}.part`) && f.endsWith('.rar'))
                    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
                if (made.length) {
                    made.forEach((name, idx) => parts.push({
                        path: path.join(destDir, name), name, partNumber: idx + 1,
                        totalParts: made.length, size: fs.statSync(path.join(destDir, name)).size, format: 'RAR',
                    }));
                    splitDone = true;
                } else if (fs.existsSync(outBase)) {
                    parts.push({
                        path: outBase, name: path.basename(outBase), partNumber: 1, totalParts: 1,
                        size: fs.statSync(outBase).size, format: 'RAR',
                    });
                    splitDone = true;
                }
            } catch (e) {
                log(`      ⚠️ RAR split failed (${e.message}); trying 7z...`);
                for (const ff of fs.readdirSync(destDir).filter(f => f.startsWith(`${cleanBase}.`) && f.endsWith('.rar'))) {
                    try { fs.unlinkSync(path.join(destDir, ff)); } catch (e2) { /* ignore */ }
                }
            }
        }
        if (!splitDone && has7z) {
            const outBase = path.join(destDir, `${cleanBase}.7z`);
            const passArg = password ? `-p"${password}" -mhe=on` : '';
            const srcArg = isDirSource ? '.' : `"${sourcePath}"`;
            execSync(`${sevenZ} a -v${splitSizeMb}m -mx=${sevenLevel} -mmt=on ${passArg} "${outBase}" ${srcArg}`.trim(), {
                stdio: 'ignore', cwd: isDirSource ? sourcePath : undefined,
            });
            const made = fs.readdirSync(destDir)
                .filter(f => f.startsWith(`${cleanBase}.7z.`))
                .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
            made.forEach((name, idx) => parts.push({
                path: path.join(destDir, name), name, partNumber: idx + 1,
                totalParts: made.length, size: fs.statSync(path.join(destDir, name)).size, format: '7Z',
            }));
        }
    } else {
        if (hasRar) {
            const outRar = path.join(destDir, `${cleanBase}.rar`);
            const passArg = password ? `-hp"${password}"` : '-p-';
            execSync(`rar a -m${rarLevel} -rr3p ${passArg} -ep1 -idq "${outRar}" "${sourcePath}"`, { stdio: 'ignore' });
            parts.push({
                path: outRar, name: path.basename(outRar), partNumber: 1, totalParts: 1,
                size: fs.statSync(outRar).size, format: 'RAR',
            });
        } else if (has7z) {
            const outZip = path.join(destDir, `${cleanBase}.zip`);
            const passArg = password ? `-p"${password}"` : '';
            const srcArg = isDirSource ? '.' : `"${sourcePath}"`;
            execSync(`${sevenZ} a -tzip -mx=${sevenLevel} -mmt=on ${passArg} "${outZip}" ${srcArg}`.trim(), {
                stdio: 'ignore', cwd: isDirSource ? sourcePath : undefined,
            });
            parts.push({
                path: outZip, name: path.basename(outZip), partNumber: 1, totalParts: 1,
                size: fs.statSync(outZip).size, format: 'ZIP',
            });
        } else if (hasZip) {
            const outZip = path.join(destDir, `${cleanBase}.zip`);
            const passArg = password ? `-P "${password}"` : '';
            const cmd = isDirSource
                ? `cd "${sourcePath}" && zip -r -q -${zipLevel} ${passArg} "${outZip}" .`
                : `cd "${path.dirname(sourcePath)}" && zip -q -${zipLevel} ${passArg} "${outZip}" "${path.basename(sourcePath)}"`;
            execSync(cmd, { stdio: 'ignore' });
            parts.push({
                path: outZip, name: path.basename(outZip), partNumber: 1, totalParts: 1,
                size: fs.statSync(outZip).size, format: 'ZIP',
            });
        } else {
            throw new Error('No archive tool available (rar / 7z / zip) to repack files.');
        }
    }

    try {
        verifyArchiveParts(parts, password);
    } catch (e) {
        for (const p of parts) { try { fs.rmSync(p.path, { force: true }); } catch (e2) { /* ignore */ } }
        throw e;
    }
    return parts;
}

/** Group old cloud files into archives/series so multi-part RARs are handled together. */
function buildRepackPackages(files) {
    const groups = new Map();
    for (const f of files) {
        const dir = path.posix.dirname(f.rel);
        const key = `${fileTypeFromRel(f.rel)}|${dir}|${seriesKey(f)}`;
        if (!groups.has(key)) groups.set(key, { key, dir, files: [] });
        groups.get(key).files.push(f);
    }
    const packages = [];
    for (const g of groups.values()) {
        g.files.sort((a, b) => partFromName(a.name) - partFromName(b.name) || a.name.localeCompare(b.name, undefined, { numeric: true }));
        const first = g.files[0];
        const baseName = sanitizeFilename(seriesKey(first) || first.name.replace(/\.[a-z0-9]+$/i, ''));
        packages.push({
            key: g.key,
            dir: g.dir,
            files: g.files,
            baseName,
            label: `${g.dir === '.' ? '' : g.dir + '/'}${baseName} (${g.files.length} part${g.files.length > 1 ? 's' : ''})`,
        });
    }
    packages.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    return packages;
}

/** Download all parts, extract, add the intro TXT, re-pack, upload + verify. */
async function repackPackageToCloud(pkg, ctx) {
    const { tempDir, newFolderId, folderCache } = ctx;
    const pkgDir = path.join(tempDir, `pkg_${sanitizeFilename(pkg.key).slice(0, 60)}_${Date.now()}`);
    const extractedDir = path.join(pkgDir, 'extracted');
    const stagedDir = path.join(pkgDir, 'staged');
    const partsDir = path.join(pkgDir, 'parts');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.mkdirSync(partsDir, { recursive: true });

    // Always clean this package's temp files on success OR failure; otherwise a
    // failed multi-GB download leaves gigabytes behind and cascades into ENOSPC.
    try {
    const srcBytes = pkg.files.reduce((a, f) => a + (Number(f.size) || 0), 0);
    const freeBefore = freeDiskBytes(pkgDir);
    log(`      💽 Free disk: ${fmtFreeSpace(pkgDir)} (source ${fmtSize(srcBytes)}, temp root ${TEMP_ROOT})`);
    if (freeBefore !== null && MIN_FREE_MB > 0 && freeBefore < MIN_FREE_MB * 1048576) {
        throw new Error(`insufficient disk space: ${fmtSize(freeBefore)} free < ${MIN_FREE_MB}MB minimum in ${TEMP_ROOT} (use --temp-dir to point to a larger disk)`);
    }

    const downloaded = [];
    for (const f of pkg.files) {
        const localName = sanitizeFilename(f.name).replace(/[^a-zA-Z0-9._-]/g, '_');
        const localPath = path.join(pkgDir, localName);
        const downloadUrl = f.download_url || `https://${HAMRAHI_HOST}/o/${f.obj_hash}/`;
        log(`      ⬇️ Downloading ${f.name} (${fmtSize(f.size)})...`);
        const got = await downloadWithRetries(downloadUrl, localPath, f.size);
        if (f.size > 0 && got !== f.size) throw new Error(`Downloaded size ${got} != ${f.size} for ${f.name}`);
        downloaded.push({ remote: f, localPath });
    }

    // Pick a real archive header (multi-volume sets often start with .r00/.z01).
    const archiveCandidates = downloaded
        .map(d => ({ d, type: detectArchiveType(d.localPath) }))
        .filter(x => x.type);
    const preferred = archiveCandidates.find(x => /\.(rar|zip|z\d{2}|7z(\.\d+)?)$/i.test(x.d.localPath)) || archiveCandidates[0];
    const firstLocal = preferred ? preferred.d.localPath : downloaded[0].localPath;
    const archiveType = preferred ? preferred.type : null;
    let payloadPath;
    if (archiveType) {
        log(`      📦 Extracting ${archiveType} archive (${pkg.files.length} part(s))...`);
        extractArchiveToDir(firstLocal, extractedDir, ZIP_PASSWORD);
        // Flatten a single top-level wrapper folder so it does not nest in the new archive.
        let finalDir = extractedDir;
        const entries = fs.readdirSync(finalDir, { withFileTypes: true });
        if (entries.filter(e => e.isDirectory()).length === 1 && entries.filter(e => e.isFile()).length === 0) {
            finalDir = path.join(finalDir, entries.find(e => e.isDirectory()).name);
        }
        payloadPath = finalDir;
    } else {
        log('      📦 Source is not an archive; staging raw file(s) for repack...');
        fs.mkdirSync(stagedDir, { recursive: true });
        for (const d of downloaded) fs.copyFileSync(d.localPath, path.join(stagedDir, path.basename(d.localPath)));
        payloadPath = stagedDir;
    }

    // Delete the old compressed source files ONLY after extraction/staging is
    // complete, and BEFORE building the new archive — cuts peak disk usage.
    let freedSrc = 0;
    for (const d of downloaded) {
        try { freedSrc += fs.statSync(d.localPath).size; } catch (e) { /* ignore */ }
        try { fs.rmSync(d.localPath, { force: true }); } catch (e) { /* ignore */ }
        try { fs.rmSync(`${d.localPath}.part`, { force: true }); } catch (e) { /* ignore */ }
    }
    log(`      🗑️ Removed ${downloaded.length} old compressed file(s) (${fmtSize(freedSrc)} freed) before re-packing.`);

    fs.writeFileSync(path.join(payloadPath, INTRO_TXT_NAME), INTRO_TXT_CONTENT, 'utf8');
    log(`      📝 Added ${INTRO_TXT_NAME}`);

    const parts = createProtectedParts(payloadPath, partsDir, pkg.baseName, ZIP_PASSWORD, PART_SIZE_MB);
    log(`      🔒 Repacked into ${parts.length} part(s): ${parts.map(p => fmtSize(p.size)).join(', ')}`);

    const parentId = await ensureFolderChain(newFolderId, pkg.dir === '.' ? '' : pkg.dir, folderCache);
    const uploaded = [];
    for (const part of parts) {
        const newName = targetNameFor(part.name);
        log(`      ⬆️ Uploading ${newName} (${fmtSize(part.size)})...`);
        const up = await uploadFileToHamrahi(await getToken(), part.path, parentId, newName, REFRESH_TOKEN, UPLOAD_CONCURRENCY);
        const publicUrl = up.public_url;
        log(`      🔍 Verifying new link: ${publicUrl}`);
        const check = await verifyPublicLink(publicUrl);
        log(`      ✅ New link OK (HTTP ${check.status}, size ${check.totalSize || part.size})`);
        const src = downloaded[Math.min(uploaded.length, downloaded.length - 1)].remote;
        uploaded.push({
            rel: src.rel,
            oldObjId: src.id,
            newFileName: newName,
            newUrl: publicUrl,
            size: part.size,
            partNumber: part.partNumber,
            totalParts: part.totalParts,
            format: part.format,
            reused: false,
        });
        // New part is uploaded and verified; free it before the next one.
        try { fs.rmSync(part.path, { force: true }); } catch (e) { /* ignore */ }
    }

    return uploaded;
    } finally {
        if (!KEEP_TEMP) fs.rmSync(pkgDir, { recursive: true, force: true });
    }
}

function mapRowsToCloud(game, oldFiles, newFiles, brokenFileIds) {
    const oldIdx = buildFileIndex(oldFiles);
    const newIdx = buildFileIndex(newFiles);
    const oldByRel = new Map(oldFiles.map(f => [f.rel, f]));
    const newByRel = new Map(newFiles.map(f => [f.rel, f]));
    const groups = buildSeriesGroups(oldFiles);
    const rowRel = new Map();
    const alreadyNew = new Set();
    const claimed = new Map(); // rel -> row
    const issues = [];

    for (const row of game.files) {
        const tok = tokenFromUrl(row.download_url);
        let target = null;
        let isNew = false;

        if (tok) {
            const t = tok.toLowerCase();
            if (oldIdx.byHash.has(t)) {
                target = oldIdx.byHash.get(t).rel;
            } else if (newIdx.byHash.has(t)) {
                target = newIdx.byHash.get(t).rel;
                isNew = true;
            }
        }

        if (!target && row.file_name) {
            const n = String(row.file_name).toLowerCase();
            const base = n.replace(/\.[a-z0-9]+$/i, '');
            const pick = (idx, wantNew) => {
                const wantType = row.file_type || 'base_game';
                const all = [...idx.byName.values()];
                const byExactName = (list) => {
                    let hit = list.find(f => f.name.toLowerCase() === n);
                    if (!hit) hit = list.find(f => f.name.toLowerCase().replace(/\.[a-z0-9]+$/i, '') === base);
                    return hit;
                };
                // Exact filename wins even if the cloud subfolder disagrees with DB file_type.
                let hit = byExactName(all.filter(f => fileTypeFromRel(f.rel) === wantType)) || byExactName(all);
                if (hit) { target = hit.rel; isNew = wantNew; return true; }
                return false;
            };
            if (!pick(oldIdx, false)) pick(newIdx, true);
        }

        if (!target) {
            const scored = oldFiles
                .map(f => ({ f, score: scoreCandidateForRow(row, f, groups) }))
                .filter(x => Number.isFinite(x.score))
                .sort((a, b) => b.score - a.score);

            if (scored.length) {
                const top = scored[0];
                const ties = scored.filter(x => x.score === top.score);
                if (ties.length === 1) {
                    target = top.f.rel;
                } else {
                    // If all tied files are identical copies in the same folder/name, pick the first.
                    const uniqueNames = new Set(ties.map(x => x.f.name.toLowerCase()));
                    if (uniqueNames.size === 1) {
                        target = top.f.rel;
                    } else {
                        issues.push(`Row #${row.id} (${row.title}, size ${row.file_size}, part ${row.part_number}/${row.total_parts}): ambiguous match -> ${ties.map(x => `${x.f.rel} [score ${x.score}]`).join(', ')}`);
                    }
                }
            }
        }

        if (!target) {
            issues.push(`Row #${row.id} (${row.title}, ${row.file_name || 'no file_name'}, ${row.download_url}): no cloud file match`);
            continue;
        }
        if (claimed.has(target)) {
            const prev = claimed.get(target);
            const sameUrl = prev.download_url && row.download_url && prev.download_url === row.download_url;
            const sameSpec = (prev.file_type || 'base_game') === (row.file_type || 'base_game')
                && Number(prev.part_number || 1) === Number(row.part_number || 1)
                && String(prev.title || '') === String(row.title || '');
            if (sameUrl || sameSpec) {
                // Duplicate DB row pointing at the same cloud file (e.g. Hades II update parts).
                rowRel.set(row.id, target);
                if (isNew) alreadyNew.add(row.id);
                continue;
            }
            issues.push(`Row #${row.id}: cloud file "${target}" already matched to another row`);
            continue;
        }
        claimed.set(target, row);
        rowRel.set(row.id, target);
        if (isNew) alreadyNew.add(row.id);
    }

    const extraCloudFiles = oldFiles.filter(f => !claimed.has(f.rel));
    return { rowRel, alreadyNew, issues, extraCloudFiles, oldByRel, newByRel };
}

// ------------------------------------------------------------ downloading
function downloadOnce(urlStr, partPath, token, redirectsLeft = 8) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return reject(e); }
        const client = u.protocol === 'https:' ? https : http;
        const existing = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
        const sameHost = u.hostname === HAMRAHI_HOST || u.hostname.endsWith('.eshterak.cloud') || u.hostname === 'eshterak.cloud' || u.hostname === 'abrehamrahi.ir';
        const headers = { 'User-Agent': UA, 'Accept': '*/*' };
        if (sameHost && token) headers['Authorization'] = `Bearer ${token}`;
        if (existing > 0) headers['Range'] = `bytes=${existing}-`;

        const req = client.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            headers,
            timeout: 120000,
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const next = new URL(res.headers.location, u).toString();
                return downloadOnce(next, partPath, token, redirectsLeft - 1).then(resolve, reject);
            }
            if (res.statusCode === 416 && existing > 0) {
                res.resume();
                return resolve(existing);
            }
            if (res.statusCode !== 200 && res.statusCode !== 206) {
                let body = '';
                res.on('data', c => { if (body.length < 300) body += c.toString('utf8'); });
                res.on('end', () => reject(new Error(`download HTTP ${res.statusCode}: ${body.slice(0, 200)}`)));
                return;
            }
            const append = res.statusCode === 206 && existing > 0;
            const file = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
            let received = append ? existing : 0;
            let lastLog = received;
            res.on('data', chunk => {
                received += chunk.length;
                if (received - lastLog > 100 * 1024 * 1024) {
                    lastLog = received;
                    process.stdout.write(`      ⬇️  ${(received / 1048576).toFixed(1)} MB\n`);
                }
            });
            res.on('error', err => { file.destroy(); reject(err); });
            file.on('error', err => { res.destroy(); reject(err); });
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve(received)));
        });
        req.on('timeout', () => req.destroy(new Error('download idle timeout')));
        req.on('error', reject);
        req.end();
    });
}

function hasAria2() {
    try { execSync('which aria2c', { stdio: 'ignore' }); return true; } catch (e) { return false; }
}

/** Multi-connection resumable download via aria2c (same accelerator as sync_games.yml). */
function downloadViaAria2(urlStr, partPath, token, connections = DOWNLOAD_CONNECTIONS) {
    const u = new URL(urlStr);
    const sameHost = u.hostname === HAMRAHI_HOST || u.hostname.endsWith('.eshterak.cloud') || u.hostname === 'eshterak.cloud' || u.hostname === 'abrehamrahi.ir';
    const args = [
        '-c',                                   // resume from .part
        `-x ${connections}`,
        `-s ${connections}`,
        '-k 1M',
        '--min-split-size=1M',
        `--max-connection-per-server=${connections}`,
        '--connect-timeout=30',
        '--timeout=60',
        '--max-tries=1',                        // outer loop handles retries
        '--retry-wait=2',
        '--file-allocation=none',
        '--check-certificate=false',
        '--auto-file-renaming=false',
        '--allow-overwrite=true',
        '--console-log-level=warn',
        `--user-agent=${UA}`,
        `--header=Accept: */*`,
        `--dir=${path.dirname(partPath)}`,
        `--out=${path.basename(partPath)}`,
    ];
    if (sameHost && token) args.push(`--header=Authorization: Bearer ${token}`);
    args.push(urlStr);

    // aria2 auto-parses all_proxy/ALL_PROXY from the environment and aborts on
    // malformed values (e.g. a bare "socks5://..." or "http://..." with spaces).
    // Strip those two vars for the child process; http_proxy/https_proxy remain.
    const childEnv = { ...process.env };
    delete childEnv.all_proxy;
    delete childEnv.ALL_PROXY;

    const res = spawnSync('aria2c', args, { stdio: 'inherit', env: childEnv });
    if (res.error) throw res.error;
    if (res.status !== 0) {
        const size = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
        throw new Error(`aria2c exited with code ${res.status} (partial ${fmtSize(size)})`);
    }
    return fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
}

/** 1-byte Range GET returning the true remote object total size, or null. */
function probeRemoteTotal(urlStr, token, redirectsLeft = 8, timeoutMs = 30000) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return resolve(null); }
        const client = u.protocol === 'https:' ? https : http;
        const sameHost = u.hostname === HAMRAHI_HOST || u.hostname.endsWith('.eshterak.cloud') || u.hostname === 'eshterak.cloud' || u.hostname === 'abrehamrahi.ir';
        const headers = { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-0' };
        if (sameHost && token) headers['Authorization'] = `Bearer ${token}`;
        const req = client.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            headers,
            timeout: timeoutMs,
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                return probeRemoteTotal(new URL(res.headers.location, u).toString(), token, redirectsLeft - 1, timeoutMs).then(resolve);
            }
            const cr = String(res.headers['content-range'] || '');
            const m = cr.match(/\/(\d+)\s*$/);
            const total = m ? Number(m[1]) : (res.statusCode === 200 ? Number(res.headers['content-length']) || 0 : 0);
            res.destroy(); // never read the body
            resolve(total > 0 ? total : null);
        });
        req.on('timeout', () => req.destroy(new Error('probe timeout')));
        req.on('error', () => resolve(null));
        req.end();
    });
}

/** Fetch one explicit byte range [start,end] and append it to partPath. */
function downloadRangeChunk(urlStr, partPath, start, end, token, redirectsLeft = 8) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return reject(e); }
        const client = u.protocol === 'https:' ? https : http;
        const sameHost = u.hostname === HAMRAHI_HOST || u.hostname.endsWith('.eshterak.cloud') || u.hostname === 'eshterak.cloud' || u.hostname === 'abrehamrahi.ir';
        const headers = { 'User-Agent': UA, 'Accept': '*/*', 'Range': `bytes=${start}-${end}` };
        if (sameHost && token) headers['Authorization'] = `Bearer ${token}`;
        const req = client.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            headers,
            timeout: 120000,
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                return downloadRangeChunk(new URL(res.headers.location, u).toString(), partPath, start, end, token, redirectsLeft - 1)
                    .then(resolve, reject);
            }
            if (res.statusCode !== 206) {
                let body = '';
                res.on('data', c => { if (body.length < 300) body += c.toString('utf8'); });
                res.on('end', () => reject(new Error(`range ${start}-${end} returned HTTP ${res.statusCode} (expected 206): ${body.slice(0, 150)}`)));
                return;
            }
            const expected = end - start + 1;
            const file = fs.createWriteStream(partPath, { flags: 'a' });
            let received = 0;
            res.on('data', chunk => { received += chunk.length; });
            res.on('error', err => { file.destroy(); reject(err); });
            file.on('error', err => { res.destroy(); reject(err); });
            res.pipe(file);
            file.on('finish', () => file.close(() => {
                if (received !== expected) return reject(new Error(`range ${start}-${end} short read: ${received} != ${expected}`));
                resolve(received);
            }));
        });
        req.on('timeout', () => req.destroy(new Error('range request timeout')));
        req.on('error', reject);
        req.end();
    });
}

/** Append [startOffset,totalSize) to partPath in <=900 MiB Range chunks. */
async function downloadViaRanges(urlStr, partPath, startOffset, totalSize, token) {
    let start = startOffset;
    while (start < totalSize) {
        const end = Math.min(start + RANGE_CHUNK_BYTES - 1, totalSize - 1);
        await downloadRangeChunk(urlStr, partPath, start, end, token);
        start = end + 1;
        log(`      ⬇️  ${(start / 1048576).toFixed(1)} MB / ${(totalSize / 1048576).toFixed(1)} MB (ranged)`);
    }
    return fs.statSync(partPath).size;
}

async function downloadWithRetries(urlStr, destPath, expectedSize, tries = 6) {
    const part = `${destPath}.part`;
    const useAria2 = hasAria2();
    let lastErr;
    let probed = false;
    let remoteTotal = null;
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            const token = await getToken();
            // Probe the true remote size once. Cloud objects >~1 GB are sometimes
            // truncated at upload time (metadata says 2000 MiB, object is 1000 MiB).
            // Detect that up front instead of retrying 6x on a hopeless size mismatch.
            if (!probed && expectedSize > 0) {
                probed = true;
                remoteTotal = await probeRemoteTotal(urlStr, token);
                if (remoteTotal && remoteTotal < expectedSize) {
                    const err = new Error(`source object truncated on cloud: remote ${fmtSize(remoteTotal)} (${remoteTotal} B) < metadata ${fmtSize(expectedSize)} (${expectedSize} B); cannot repair from this source`);
                    err.truncatedSource = true;
                    throw err;
                }
            }
            if (useAria2) {
                log(`      ⚡ Downloading via aria2 (${DOWNLOAD_CONNECTIONS} connections, resume enabled)...`);
                await downloadViaAria2(urlStr, part, token);
            } else {
                await downloadOnce(urlStr, part, token);
            }
            const size = fs.existsSync(part) ? fs.statSync(part).size : 0;
            if (expectedSize > 0 && size !== expectedSize) {
                // Response may be capped (~1000 MiB) while the remote object is whole:
                // fetch the remaining bytes with explicit Range requests.
                if (size > 0 && size < expectedSize && (!remoteTotal || remoteTotal >= expectedSize)) {
                    log(`      ⚠️ Stream stopped at ${fmtSize(size)} of ${fmtSize(expectedSize)}; resuming tail via ranged requests...`);
                    const finalSize = await downloadViaRanges(urlStr, part, size, expectedSize, token);
                    if (finalSize === expectedSize) {
                        fs.renameSync(part, destPath);
                        return finalSize;
                    }
                }
                throw new Error(`size mismatch: downloaded ${size}, expected ${expectedSize}`);
            }
            fs.renameSync(part, destPath);
            return size;
        } catch (e) {
            if (e.truncatedSource) throw e; // fail fast, no retries
            lastErr = e;
            log(`      ⚠️ Download attempt ${attempt}/${tries} failed: ${e.message}`);
            if (attempt < tries) await sleep(2000 * Math.min(attempt, 5));
        }
    }
    throw lastErr;
}

// --------------------------------------------------------- public link check
function probeOnce(urlStr, redirectsLeft = 6, timeoutMs = 30000) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(urlStr); } catch (e) { return resolve({ ok: false, error: e.message }); }
        const client = u.protocol === 'https:' ? https : http;
        const req = client.request({
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            method: 'GET',
            headers: { 'User-Agent': UA, 'Accept': '*/*', 'Range': 'bytes=0-0' },
            timeout: timeoutMs,
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                return probeOnce(new URL(res.headers.location, u).toString(), redirectsLeft - 1, timeoutMs).then(resolve);
            }
            const ct = String(res.headers['content-type'] || '').toLowerCase();
            const cr = res.headers['content-range'] || '';
            const status = res.statusCode;
            const totalSizeMatch = String(cr).match(/\/(\d+)$/);
            const totalSize = totalSizeMatch ? Number(totalSizeMatch[1]) : null;

            // For a successful probe never read the body (a server ignoring Range
            // would otherwise stream the whole 1GB file).
            if (status === 200 || status === 206) {
                let ok = !ct.includes('text/html');
                let reason = ok ? 'ok' : `HTTP ${status} ${ct}`;
                if (ok && status === 206 && (!totalSize || totalSize <= 0)) {
                    ok = false;
                    reason = 'zero or unknown content-range size';
                }
                res.destroy();
                return resolve({ ok, status, contentType: ct, contentRange: cr, totalSize, finalUrl: u.toString(), reason });
            }

            let body = '';
            res.on('data', c => { if (body.length < 300) body += c.toString('utf8'); });
            res.on('end', () => {
                resolve({
                    ok: false,
                    status,
                    contentType: ct,
                    contentRange: cr,
                    totalSize,
                    finalUrl: u.toString(),
                    reason: `HTTP ${status} ${ct} ${body.slice(0, 120)}`.trim(),
                });
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', err => resolve({ ok: false, error: err.message }));
        req.end();
    });
}

async function verifyPublicLink(url, tries = 4) {
    let last = { ok: false, reason: 'not checked' };
    for (let attempt = 1; attempt <= tries; attempt++) {
        last = await probeOnce(url);
        if (last.ok) return last;
        log(`      ⚠️ New link check attempt ${attempt}/${tries} failed: ${last.reason || last.error}`);
        if (attempt < tries) await sleep(8000);
    }
    throw new Error(`New public link is not healthy: ${url} (${last.reason || last.error})`);
}

// --------------------------------------------------------------- per game
function summarizeBytes(bytes) {
    if (!bytes) return '0 MB';
    return `${(bytes / 1048576).toFixed(2)} MB`;
}

/**
 * Split a file name into the game/file name and its trailing ".partNN.ext"
 * (or just ".ext") suffix. The affix is added to the name part so RAR volume
 * detection keeps working: Foo.part01.rar -> Foox.part01.rar.
 */
function splitNameSuffix(name) {
    const volume = name.match(/^(.*?)(\.part\d+\.[A-Za-z0-9]+)$/i);
    if (volume) return { stem: volume[1], suffix: volume[2] };
    const ext = path.extname(name);
    if (ext) return { stem: name.slice(0, -ext.length), suffix: ext };
    return { stem: name, suffix: '' };
}

function targetNameFor(originalName) {
    if (!TARGET_NAME_AFFIX) return originalName;
    const { stem, suffix } = splitNameSuffix(originalName);
    return `${stem}${TARGET_NAME_AFFIX}${suffix}`;
}

/**
 * Files in "_new" are stored with TARGET_NAME_AFFIX added to the name part.
 * Convert their tree back to the original relative paths so mapping/reuse
 * logic still matches files from the old folder.
 */
function logicalNewTree(tree) {
    if (!TARGET_NAME_AFFIX) {
        return { ...tree, files: tree.files.map(f => ({ ...f, storedName: f.name, storedRel: f.rel })) };
    }
    const files = [];
    for (const f of tree.files) {
        const base = path.posix.basename(f.rel);
        const dir = path.posix.dirname(f.rel);
        const { stem, suffix } = splitNameSuffix(base);
        if (!stem.endsWith(TARGET_NAME_AFFIX) || stem.length <= TARGET_NAME_AFFIX.length) continue;
        const originalBase = `${stem.slice(0, -TARGET_NAME_AFFIX.length)}${suffix}`;
        const originalRel = dir === '.' ? originalBase : `${dir}/${originalBase}`;
        files.push({ ...f, rel: originalRel, name: originalBase, storedName: f.name, storedRel: f.rel });
    }
    return { ...tree, files };
}

async function processGame(gameId, catalog, cloud) {
    const startedAt = new Date();
    const game = catalog.find(g => Number(g.id) === Number(gameId));
    if (!game) throw new Error(`Game #${gameId} not found in site catalog`);

    log('============================================================');
    log(`🎮 Game #${game.id}: ${String(game.title || '').slice(0, 90)}`);
    log(`   Files in site DB: ${game.files.length}`);

    const candidates = cloud.folders.filter(f => !String(f.name).toLowerCase().endsWith('_new'));
    const scored = candidates
        .map(f => ({ ...f, score: scoreFolder(game, f) }))
        .filter(x => x.score >= 100)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

    const sources = []; // [{ folder, tree, matched }]
    let coveredRows = new Set();
    let primary = null;

    for (const cand of scored) {
        if (primary && cand.score < scored[0].score * 0.5) break;
        const rawTree = await listTree(cand.id);
        const deduped = dedupeTree(rawTree);
        if (deduped.duplicates.length) {
            log(`   ⚠️ [${cand.name}] ignoring ${deduped.duplicates.length} duplicate-name cloud file(s): ${deduped.duplicates.map(f => f.rel).join(', ')}`);
        }
        if (!deduped.files.length) continue;
        const matched = strongMatchedRowIds(game, deduped.files);
        const newRows = [...matched].filter(id => !coveredRows.has(id));
        if (!primary && matched.size === 0) continue; // empty shell or unrelated variant
        if (primary && newRows.length === 0) continue; // nothing new to contribute
        sources.push({ folder: cand, tree: deduped, matched });
        if (!primary) primary = cand;
        for (const id of matched) coveredRows.add(id);
        if (coveredRows.size === game.files.length) break;
    }

    if (!sources.length) {
        // Fallback 1: folder containing a broken row's token.
        const tokens = game.files.map(f => tokenFromUrl(f.download_url)).filter(Boolean).map(t => t.toLowerCase());
        for (const f of candidates) {
            const tree = dedupeTree(await listTree(f.id));
            if (tree.files.some(cf => {
                const h = [cf.obj_hash, tokenFromUrl(cf.download_url)].filter(Boolean).map(x => String(x).toLowerCase());
                return h.some(x => tokens.includes(x));
            })) {
                sources.push({ folder: f, tree, matched: new Set() });
                primary = f;
                break;
            }
        }
    }
    if (!sources.length) {
        // Fallback 2: first non-empty folder matched by name (mapping will report details).
        for (const f of scored) {
            const tree = dedupeTree(await listTree(f.id));
            if (tree.files.length) {
                sources.push({ folder: f, tree, matched: new Set() });
                primary = f;
                break;
            }
        }
    }
    if (!sources.length) throw new Error(`No cloud folder found under Nintendo_Switch* for game #${game.id}`);

    log(`   📂 Old folder(s): ${sources.map(s => `"${s.folder.name}" (ID: ${s.folder.id}, root: "${s.folder.rootName}")`).join(' + ')}`);
    const mergedFiles = [];
    const seenRel = new Map();
    for (const src of sources) {
        for (const f of src.tree.files) {
            if (seenRel.has(f.rel)) {
                const prev = seenRel.get(f.rel);
                if (prev.size !== f.size) {
                    log(`   ⚠️ Path "${f.rel}" exists in multiple source folders with different sizes; keeping ID ${prev.id}`);
                }
                continue;
            }
            seenRel.set(f.rel, f);
            mergedFiles.push(f);
        }
    }
    mergedFiles.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
    const oldTree = { files: mergedFiles, folders: sources.flatMap(s => s.tree.folders) };

    const rootChildren = (await listFolder(primary.rootId)).filter(i => i.type === 'folder');
    const newFolderName = `${primary.name}_new`;
    let newFolder = rootChildren.find(f => f.name.toLowerCase() === newFolderName.toLowerCase());
    let newFolderId;
    if (newFolder) {
        newFolderId = newFolder.id;
        log(`   📂 New folder: "${newFolderName}" (ID: ${newFolderId}) [exists]`);
    } else if (DRY_RUN) {
        newFolderId = null;
        log(`   📂 New folder: "${newFolderName}" [would be created]`);
    } else {
        newFolderId = await createFolder(newFolderName, primary.rootId);
        log(`   📂 New folder: "${newFolderName}" (ID: ${newFolderId}) [created]`);
    }

    const rawNewTree = newFolderId ? await listTree(newFolderId) : { files: [], folders: [] };
    const newTree = logicalNewTree(dedupeTree(rawNewTree));
    log(`   ☁️ Old folder files: ${oldTree.files.length} (${summarizeBytes(oldTree.files.reduce((a, f) => a + f.size, 0))})`);
    log(`   ☁️ New folder files: ${newTree.files.length}`);

    const mapping = mapRowsToCloud(game, oldTree.files, newTree.files);
    if (mapping.issues.length) {
        throw new Error(`Cannot map every DB row to a cloud file:\n   - ${mapping.issues.join('\n   - ')}`);
    }
    log(`   🔗 Matched ${mapping.rowRel.size}/${game.files.length} DB rows; extra cloud files: ${mapping.extraCloudFiles.length}`);

    const results = new Map(); // rel -> { rel, newFileName, newObjId, newUrl, size, reused }
    // Idempotency: if every DB row already points to a healthy file in _new,
    // skip download/repack/upload entirely (still attempt old-folder cleanup).
    let skippedCompleted = false;
    if (!DRY_RUN && game.files.length > 0 && game.files.every(r => mapping.alreadyNew.has(r.id))) {
        const urls = [...new Set(game.files.map(r => r.download_url).filter(Boolean))];
        let healthy = urls.length > 0;
        for (const u of urls) {
            const p = await probeOnce(u);
            if (!p.ok) {
                healthy = false;
                log(`   ⚠️ Existing _new link unhealthy: ${u} (${p.reason || p.error})`);
                break;
            }
        }
        if (healthy) {
            skippedCompleted = true;
            log('   ♻️ All DB rows already point to healthy _new files; skipping download/repack/upload.');
            for (const row of game.files) {
                const rel = mapping.rowRel.get(row.id);
                const nf = mapping.newByRel.get(rel);
                results.set(rel, {
                    rel,
                    newFileName: nf?.storedName || targetNameFor(path.posix.basename(rel)),
                    oldObjId: mapping.oldByRel.get(rel)?.id,
                    newObjId: nf?.id,
                    newUrl: row.download_url,
                    size: nf?.size || mapping.oldByRel.get(rel)?.size || 0,
                    reused: true,
                });
            }
        } else {
            log('   ↩️ Some _new links are unhealthy; re-processing this game.');
        }
    }

    if (DRY_RUN) {
        const rows = [];
        for (const row of game.files) {
            const rel = mapping.rowRel.get(row.id);
            const oldFile = mapping.oldByRel.get(rel);
            const newFile = mapping.newByRel.get(rel);
            rows.push({
                file_id: row.id,
                title: row.title,
                rel,
                new_name: newFile?.storedName || targetNameFor(path.posix.basename(rel)),
                size: oldFile?.size || 0,
                action: newFile && Number(newFile.size) === Number(oldFile?.size) ? 'reuse-existing-new' : 'download+upload',
            });
        }
        for (const f of oldTree.files) {
            if (!rows.some(r => r.rel === f.rel)) {
                rows.push({ file_id: null, title: '(extra cloud file)', rel: f.rel, new_name: targetNameFor(path.posix.basename(f.rel)), size: f.size, action: 'copy-extra' });
            }
        }
        log('   🧪 [DRY-RUN] Planned operations:');
        for (const r of rows) {
            log(`      - ${r.action.padEnd(20)} ${r.rel} → ${r.new_name} (${summarizeBytes(r.size)})${r.file_id ? ` [file #${r.file_id}]` : ''}`);
        }
        return {
            game_id: game.id,
            title: game.title,
            dry_run: true,
            old_folders: sources.map(s => ({ name: s.folder.name, id: s.folder.id, root: s.folder.rootName })),
            new_folder: newFolderName,
            old_files: oldTree.files.length,
            planned: rows,
            started_at: startedAt.toISOString(),
            finished_at: new Date().toISOString(),
        };
    }

    // Ensure subfolder cache for the new folder.
    const folderCache = new Map([['', newFolderId]]);
    fs.mkdirSync(TEMP_ROOT, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(TEMP_ROOT, `ninten2-fix-${game.id}-`));
    activeTempDir = tempDir;
    const failures = [];
    const repackPackages = [];

    let filesToProcess = oldTree.files;
    if (LIMIT_FILES > 0 && REPACK) {
        throw new Error('--limit-files is not supported together with --repack.');
    }
    if (LIMIT_FILES > 0) filesToProcess = filesToProcess.slice(0, LIMIT_FILES);
    const skippedByLimit = oldTree.files.length - filesToProcess.length;

    // In repack mode a "unit" is a whole archive series (all its parts together).
    const units = REPACK
        ? buildRepackPackages(filesToProcess)
        : filesToProcess.map(f => ({ key: f.rel, files: [f], label: f.rel }));

    for (let i = 0; i < units.length; i++) {
        if (skippedCompleted) break;
        const unit = units[i];
        log(`   [${i + 1}/${units.length}] ${unit.label}`);
        if (REPACK) {
            try {
                const uploaded = await repackPackageToCloud(unit, { tempDir, newFolderId, folderCache });
                repackPackages.push({ unit, uploaded });
                for (const u of uploaded) results.set(u.rel, u);
            } catch (err) {
                log(`      ❌ Failed: ${err.message}`);
                failures.push(`${unit.label}: ${err.message}`);
            }
            continue;
        }
        const oldFile = unit.files[0];
        try {
            if (oldFile.upload_status && oldFile.upload_status !== 'COMPLETE') {
                throw new Error(`remote upload_status is ${oldFile.upload_status}`);
            }
            const existingNew = mapping.newByRel.get(oldFile.rel);
            const newFileName = existingNew?.storedName || targetNameFor(oldFile.name);
            let publicUrl = null;
            let newObjId = null;
            let reused = false;

            if (existingNew && Number(existingNew.size) === Number(oldFile.size)) {
                log('      ♻️ Already exists in _new with same size; reusing.');
                newObjId = existingNew.id;
                publicUrl = await createPublicLink(newObjId, await getToken(), REFRESH_TOKEN);
                reused = true;
            } else {
                if (existingNew) {
                    // AbreHamrahi refuses all deletions; complete-upload uses
                    // force_overwrite, so just upload over the old copy instead.
                    log('      ♻️ Existing _new copy has a different size; overwriting it via force_overwrite.');
                }
                const safeName = `${i}_${oldFile.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
                const localPath = path.join(tempDir, safeName);
                const downloadUrl = oldFile.download_url || `https://${HAMRAHI_HOST}/o/${oldFile.obj_hash}/`;
                log('      ⬇️ Downloading from cloud (authenticated)...');
                const gotSize = await downloadWithRetries(downloadUrl, localPath, oldFile.size);
                if (oldFile.size > 0 && gotSize !== oldFile.size) {
                    throw new Error(`Downloaded size ${gotSize} != remote size ${oldFile.size}`);
                }
                const relDir = path.posix.dirname(oldFile.rel);
                const parentId = await ensureFolderChain(newFolderId, relDir === '.' ? '' : relDir, folderCache);
                log('      ⬆️ Uploading to _new...');
                log(`      📝 Upload filename: ${newFileName}`);
                const up = await uploadFileToHamrahi(
                    await getToken(),
                    localPath,
                    parentId,
                    newFileName,
                    REFRESH_TOKEN,
                    UPLOAD_CONCURRENCY
                );
                if (oldFile.size > 0 && Number(up.size) !== Number(oldFile.size)) {
                    throw new Error(`Uploaded size ${up.size} != original size ${oldFile.size}`);
                }
                newObjId = up.id;
                publicUrl = up.public_url;
                if (!KEEP_TEMP) fs.rmSync(localPath, { force: true });
                fs.rmSync(`${localPath}.part`, { force: true });
            }

            log(`      🔍 Verifying new link: ${publicUrl}`);
            const check = await verifyPublicLink(publicUrl);
            log(`      ✅ New link OK (HTTP ${check.status}, size ${check.totalSize || oldFile.size})`);
            results.set(oldFile.rel, {
                rel: oldFile.rel,
                newFileName,
                oldObjId: oldFile.id,
                newObjId,
                newUrl: publicUrl,
                size: oldFile.size,
                reused,
            });
        } catch (err) {
            log(`      ❌ Failed: ${err.message}`);
            failures.push(`${oldFile.rel}: ${err.message}`);
        }
    }

    if (!KEEP_TEMP) fs.rmSync(tempDir, { recursive: true, force: true });

    if (failures.length) {
        throw new Error(`${failures.length} file(s) failed; site links were NOT touched:\n   - ${failures.join('\n   - ')}`);
    }
    if (skippedByLimit > 0) {
        throw new Error(`--limit-files skipped ${skippedByLimit} file(s); refusing to update site with a partial game.`);
    }

    // Every old cloud file must now exist in _new and be verified.
    if (!skippedCompleted) {
        for (const oldFile of oldTree.files) {
            if (!results.has(oldFile.rel)) {
                throw new Error(`No verified result for "${oldFile.rel}"; aborting before site update.`);
            }
        }
    }

    // Build full files array for the existing sync-files endpoint.
    let filesPayload;
    if (REPACK) {
        filesPayload = [];
        const relToPackage = new Map();
        for (const rp of repackPackages) for (const f of rp.unit.files) relToPackage.set(f.rel, rp);
        const emitted = new Set();
        for (const row of game.files) {
            const rel = mapping.rowRel.get(row.id);
            const rp = relToPackage.get(rel);
            if (!rp) throw new Error(`No repack result for row #${row.id} (${rel})`);
            if (emitted.has(rp)) continue; // all parts of a series are emitted at once
            emitted.add(rp);
            for (const u of rp.uploaded) {
                filesPayload.push({
                    file_type: row.file_type || 'base_game',
                    title: row.title,
                    file_name: u.newFileName,
                    version: row.version || 'v1.0.0',
                    file_size: fmtSize(u.size),
                    file_format: u.format,
                    part_number: u.partNumber,
                    total_parts: u.totalParts,
                    password: ZIP_PASSWORD,
                    server_name: row.server_name || 'سرور اختصاصی مستقیم  (نیم\u200bبها)',
                    download_url: u.newUrl,
                });
            }
        }
        log(`   📦 Repack payload: ${filesPayload.length} file(s) across ${repackPackages.length} archive(s).`);
    } else {
        filesPayload = game.files.map(row => {
            const rel = mapping.rowRel.get(row.id);
            const res = results.get(rel);
            if (!res) throw new Error(`Missing result for row #${row.id} (${rel})`);
            return {
                file_type: row.file_type || 'base_game',
                title: row.title,
                file_name: res.newFileName || targetNameFor(path.posix.basename(rel)),
                version: row.version || 'v1.0.0',
                file_size: row.file_size || '1.0 GB',
                file_format: fileFormatFromName(row.file_name || rel),
                part_number: parseInt(row.part_number || 1, 10) || 1,
                total_parts: parseInt(row.total_parts || 1, 10) || 1,
                password: 'ninten2.ir',
                server_name: 'سرور اختصاصی مستقیم  (نیم‌بها)',
                download_url: res.newUrl,
            };
        });
    }

    const changed = filesPayload.length !== game.files.length
        || filesPayload.some((f, idx) => !game.files[idx] || f.download_url !== game.files[idx].download_url);
    let syncResult = null;
    if (changed) {
        log(`   🚀 Updating site links via existing sync-files API (${filesPayload.length} file(s))...`);
        syncResult = await syncGameFiles(game.id, filesPayload);
        log(`   ✅ Site updated: ${syncResult.files_count} file link(s).`);
    } else {
        log('   ℹ️ Site links already point to the new URLs; sync skipped.');
    }

    // AbreHamrahi never allows deleting objects (files or folders), so the old
    // folders are intentionally kept. The site already points to the new files.
    const oldFolderResults = sources.map(src => ({
        name: src.folder.name, id: src.folder.id, deleted: false, kept_reason: 'cloud API does not allow deletion',
    }));
    log('   ⏭️ Old folder(s) kept (AbreHamrahi refuses every delete request).');

    const summary = {
        game_id: game.id,
        title: game.title,
        dry_run: false,
        repack: REPACK,
        repack_packages: repackPackages.length,
        intro_txt: REPACK ? { name: INTRO_TXT_NAME, password: ZIP_PASSWORD, part_size_mb: PART_SIZE_MB } : null,
        old_folders: oldFolderResults,
        new_folder: { name: newFolderName, id: newFolderId },
        files_total: oldTree.files.length,
        files_reused: [...results.values()].filter(r => r.reused).length,
        files_uploaded: [...results.values()].filter(r => !r.reused).length,
        rows_updated: syncResult ? filesPayload.length : 0,
        sync_changed: changed,
        files: [...results.values()],
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
    };

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const reportPath = path.join(OUT_DIR, `game_${game.id}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2), 'utf8');
    log(`   📄 Report saved: ${reportPath}`);
    return summary;
}

function appendStepSummary(summary) {
    if (!process.env.GITHUB_STEP_SUMMARY) return;
    const oldFolders = summary.old_folders || [];
    const lines = [
        `### 🎮 Game #${summary.game_id}`,
        `- Old folder(s): ${oldFolders.map(f => `\`${f.name}\` → ${f.deleted ? 'deleted ✅' : 'kept'}`).join(', ')}`,
        `- New folder: \`${summary.new_folder.name}\``,
        `- Files: ${summary.files_total} (uploaded ${summary.files_uploaded || 0}, reused ${summary.files_reused || 0})`,
        `- Site links updated: ${summary.rows_updated || 0}`,
        '',
    ];
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
}

/** Probe all unique site download URLs for a game; returns { done, bad, total }. */
async function probeGameLinks(game, logBroken = true) {
    const urls = [...new Set((game.files || []).map(f => f.download_url).filter(u => /^https?:\/\//i.test(u || '')))];
    let bad = 0;
    const batchSize = 8;
    for (let i = 0; i < urls.length; i += batchSize) {
        const batch = urls.slice(i, i + batchSize);
        const results = await Promise.all(batch.map(u => probeOnce(u, 6, 20000)));
        for (let j = 0; j < batch.length; j++) {
            if (!results[j].ok) {
                bad++;
                if (logBroken) log(`   ❌ Broken: ${batch[j]} (${results[j].reason || results[j].error || 'unknown'})`);
            }
        }
    }
    return { done: bad === 0 && urls.length > 0, bad, total: urls.length };
}

/** Fast pre-check: are all site download links for this game already healthy (updated)? */
async function checkGameDone() {
    const id = GAME_ID;
    if (!id) throw new Error('--check-done requires --game-id');
    const catalog = await fetchCatalog();
    const game = catalog.find(g => Number(g.id) === Number(id));
    if (!game || !game.files || !game.files.length) {
        log(`🔎 Game #${id}: no files in site catalog -> not done`);
        if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'already_done=false\n');
        return;
    }
    log(`🔎 Game #${id}: checking ${new Set(game.files.map(f => f.download_url).filter(u => /^https?:\/\//i.test(u || ''))).size} existing site link(s)...`);
    const { done, bad, total } = await probeGameLinks(game);
    log(done
        ? `✅ Game #${id}: all ${total} link(s) healthy -> already updated, skipping.`
        : `⏳ Game #${id}: ${bad}/${total} link(s) broken -> needs fixing.`);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `already_done=${done ? 'true' : 'false'}\n`);
}

// -------------------------------------------------------------------- main
async function main() {
    if (boolParam('check-done', false)) {
        await checkGameDone();
        return;
    }
    const selected = loadManifest();
    if (!selected.length) {
        log('No matching games in manifest.');
        return;
    }
    log(`🚀 Broken-link fixer: ${selected.length} game(s), dry-run=${DRY_RUN} (old folders are kept; cloud deletion is disabled)`);

    // Fail fast & clearly if --repack is requested but the archive tools are missing.
    if (REPACK) {
        const need = ['aria2c', 'rar', 'unrar', '7z', 'zip', 'unzip'];
        const have = need.filter(c => commandExists(c));
        const missing = need.filter(c => !have.includes(c));
        log(`   🛠️  Archive tools: ${have.join(', ') || '(none)'}${missing.length ? ` | missing: ${missing.join(', ')}` : ''}`);
        if (!commandExists('unrar') && !commandExists('rar') && !commandExists('7z') && !commandExists('7za')) {
            throw new Error('No extraction tool found (need unrar/rar/7z for --repack). Install on Ubuntu:\n'
                + '  sudo add-apt-repository -y multiverse && sudo apt-get update && \\\n'
                + '  sudo apt-get install -y aria2 rar unrar p7zip-full zip unzip');
        }
        if (!commandExists('unrar') && !commandExists('rar')) {
            log('   ⚠️  unrar/rar not found: RAR5 header-encrypted (-hp) archives may fail to extract with 7z alone.');
        }
    }

    const catalog = await fetchCatalog();
    const cloud = await prepareCloud();
    log(`   ☁️ Cloud roots: ${cloud.nsRoots.map(r => `${r.name}(${r.id})`).join(', ')}; game folders: ${cloud.folders.length}`);

    let failed = 0;
    let skippedDone = 0;
    for (const item of selected) {
        const gameId = Number(item.game_id);
        try {
            // Fast pre-check BEFORE any download/repack/upload: if every site link
            // for this game is already healthy, skip it entirely.
            if (SKIP_DONE) {
                const game = catalog.find(g => Number(g.id) === gameId);
                if (game && game.files && game.files.length) {
                    const { done, bad, total } = await probeGameLinks(game);
                    if (done) {
                        skippedDone++;
                        log(`⏭️ Game #${gameId}: all ${total} link(s) healthy -> already fixed, skipping (no download/repack/upload).`);
                        continue;
                    }
                    log(`   ⏳ Game #${gameId}: ${bad}/${total} link(s) broken -> proceeding.`);
                }
            }
            // Wipe stale temp dirs BEFORE this game's download begins (not needed
            // for games we just skipped above). Guarantees a clean disk each game.
            if (CLEAN_TMP) cleanupOwnTempDirs();
            const summary = await processGame(gameId, catalog, cloud);
            if (!DRY_RUN) appendStepSummary(summary);
        } catch (err) {
            failed++;
            console.error(`❌ Game #${gameId} failed: ${err.message}`);
        }
    }
    log('============================================================');
    log(`🏁 Finished. Games: ${selected.length}, already-fixed skipped: ${skippedDone}, failed: ${failed}`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('❌ Fatal error:', err.message);
    process.exit(1);
});
