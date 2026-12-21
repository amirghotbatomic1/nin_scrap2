#!/usr/bin/env node

/**
 * Re-upload broken game download files to a fresh "_new" folder on AbreHamrahi
 * and update the website links through the existing sync API.
 *
 * Per affected game:
 *   1. Find the game folder under Nintendo_Switch and create/ensure "<folder>_new".
 *   2. Download every file from the old folder via the authenticated cloud API
 *      (public old links are blocked with 403 "file is unsafe").
 *   3. Upload byte-for-byte copies into "<folder>_new" preserving subfolders.
 *   4. Create + verify a new public link for every file (1-byte Range GET, expect 206).
 *   5. Send the full files array to the existing POST /api/v1/games/queue/sync-files.
 *   6. Only after upload + link verification + site update succeed, delete the old folder.
 *
 * Safe to re-run: files already present in "_new" with the same size are reused.
 *
 * Usage:
 *   node scripts/fix_broken_game_links.cjs --game-id 6 --dry-run
 *   node scripts/fix_broken_game_links.cjs --game-id 6
 *   node scripts/fix_broken_game_links.cjs --matrix
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
    request,
    getAccessToken,
    createPublicLink,
    uploadFileToHamrahi,
    deleteObjectInHamrahi,
} = require('./hamrahi_uploader.cjs');

// ------------------------------------------------------------------ args
const args = process.argv.slice(2);
const params = {};
for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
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
const CATALOG_FILE = params['catalog-file'] ? path.resolve(params['catalog-file']) : null;
const DRY_RUN = boolParam('dry-run', false);
const SKIP_DELETE = boolParam('skip-delete', false);
const KEEP_TEMP = boolParam('keep-temp', false);
const LIMIT_FILES = Math.max(0, parseInt(params['limit-files'] || '0', 10) || 0);
const UPLOAD_CONCURRENCY = Math.max(1, Math.min(parseInt(params['upload-concurrency'] || '4', 10) || 4, 16));
// One extra character added to the start of every uploaded filename (keeps .partNN.rar intact).
const TARGET_NAME_PREFIX = params['name-prefix'] !== undefined ? String(params['name-prefix']) : 'x';
const GAME_ID = params['game-id'] ? parseInt(params['game-id'], 10) : null;
const LIMIT_GAMES = Math.max(0, parseInt(params['limit-games'] || '0', 10) || 0);
const GAME_IDS = String(params['game-ids'] || '')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => Number.isFinite(n) && n > 0);

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// ---------------------------------------------------------------- helpers
const sleep = ms => new Promise(r => setTimeout(r, ms));

function log(msg) {
    console.log(msg);
}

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

if (!REFRESH_TOKEN || !SYNC_TOKEN) {
    console.error('❌ Missing ABREHAMRAHI_REFRESH_TOKEN or SYNC_API_TOKEN.');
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

async function downloadWithRetries(urlStr, destPath, expectedSize, tries = 3) {
    const part = `${destPath}.part`;
    let lastErr;
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            const token = await getToken();
            await downloadOnce(urlStr, part, token);
            const size = fs.existsSync(part) ? fs.statSync(part).size : 0;
            if (expectedSize > 0 && size !== expectedSize) {
                throw new Error(`size mismatch: downloaded ${size}, expected ${expectedSize}`);
            }
            fs.renameSync(part, destPath);
            return size;
        } catch (e) {
            lastErr = e;
            log(`      ⚠️ Download attempt ${attempt}/${tries} failed: ${e.message}`);
            if (attempt < tries) await sleep(2000 * attempt);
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

function targetNameFor(originalName) {
    return TARGET_NAME_PREFIX ? `${TARGET_NAME_PREFIX}${originalName}` : originalName;
}

/**
 * Files in "_new" are stored with TARGET_NAME_PREFIX prepended. Convert their
 * tree back to the original relative paths so mapping/reuse logic still matches
 * files from the old folder.
 */
function logicalNewTree(tree) {
    if (!TARGET_NAME_PREFIX) {
        return { ...tree, files: tree.files.map(f => ({ ...f, storedName: f.name, storedRel: f.rel })) };
    }
    const files = [];
    for (const f of tree.files) {
        const base = path.posix.basename(f.rel);
        const dir = path.posix.dirname(f.rel);
        if (!base.startsWith(TARGET_NAME_PREFIX) || base.length <= TARGET_NAME_PREFIX.length) continue;
        const originalBase = base.slice(TARGET_NAME_PREFIX.length);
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
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `ninten2-fix-${game.id}-`));
    const results = new Map(); // rel -> { rel, oldFile, newObjId, newUrl, size, reused }
    const failures = [];

    let filesToProcess = oldTree.files;
    if (LIMIT_FILES > 0) filesToProcess = filesToProcess.slice(0, LIMIT_FILES);
    const skippedByLimit = oldTree.files.length - filesToProcess.length;

    for (let i = 0; i < filesToProcess.length; i++) {
        const oldFile = filesToProcess[i];
        log(`   [${i + 1}/${filesToProcess.length}] ${oldFile.rel} (${summarizeBytes(oldFile.size)})`);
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
                    log('      🗑️ Existing _new copy has a different size; deleting it first.');
                    await deleteObjectInHamrahi(await getToken(), existingNew.id, REFRESH_TOKEN);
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
        throw new Error(`${failures.length} file(s) failed; old folder and site links were NOT touched:\n   - ${failures.join('\n   - ')}`);
    }
    if (skippedByLimit > 0) {
        throw new Error(`--limit-files skipped ${skippedByLimit} file(s); refusing to update site/delete old folder with a partial game.`);
    }

    // Every old cloud file must now exist in _new and be verified.
    for (const oldFile of oldTree.files) {
        if (!results.has(oldFile.rel)) {
            throw new Error(`No verified result for "${oldFile.rel}"; aborting before site update/delete.`);
        }
    }

    // Build full files array for the existing sync-files endpoint.
    const filesPayload = game.files.map(row => {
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

    const changed = filesPayload.some((f, idx) => f.download_url !== game.files[idx].download_url);
    let syncResult = null;
    if (changed) {
        log(`   🚀 Updating site links via existing sync-files API (${filesPayload.length} file(s))...`);
        syncResult = await syncGameFiles(game.id, filesPayload);
        log(`   ✅ Site updated: ${syncResult.files_count} file link(s).`);
    } else {
        log('   ℹ️ Site links already point to the new URLs; sync skipped.');
    }

    // Delete the old folder(s) only after everything above succeeded.
    const oldFolderResults = [];
    let deleteError = null;
    if (SKIP_DELETE) {
        log('   ⏭️ --skip-delete is set; old folder(s) kept.');
        for (const src of sources) {
            oldFolderResults.push({ name: src.folder.name, id: src.folder.id, deleted: false });
        }
    } else {
        for (const src of sources) {
            let deleted = false;
            try {
                log(`   🗑️ Deleting old folder "${src.folder.name}" (ID: ${src.folder.id})...`);
                deleted = await deleteObjectInHamrahi(await getToken(), src.folder.id, REFRESH_TOKEN);
                if (!deleted) {
                    // Fallback: delete children bottom-up, then the folder itself.
                    log('      ↩️ Direct folder delete failed; deleting children bottom-up...');
                    for (const f of src.tree.files) {
                        await deleteObjectInHamrahi(await getToken(), f.id, REFRESH_TOKEN);
                    }
                    const foldersDeepFirst = [...src.tree.folders].sort((a, b) => b.rel.split('/').length - a.rel.split('/').length);
                    for (const folder of foldersDeepFirst) {
                        await deleteObjectInHamrahi(await getToken(), folder.id, REFRESH_TOKEN);
                    }
                    deleted = await deleteObjectInHamrahi(await getToken(), src.folder.id, REFRESH_TOKEN);
                }
                if (!deleted) throw new Error('cloud API refused to delete the old folder');
                log('   ✅ Old folder deleted.');
            } catch (err) {
                deleteError = deleteError ? `${deleteError}; ${err.message}` : err.message;
                log(`   ⚠️ Old folder "${src.folder.name}" could not be deleted: ${err.message}`);
            }
            oldFolderResults.push({ name: src.folder.name, id: src.folder.id, deleted });
        }
    }

    const summary = {
        game_id: game.id,
        title: game.title,
        dry_run: false,
        old_folders: oldFolderResults,
        new_folder: { name: newFolderName, id: newFolderId },
        files_total: oldTree.files.length,
        files_reused: [...results.values()].filter(r => r.reused).length,
        files_uploaded: [...results.values()].filter(r => !r.reused).length,
        rows_updated: syncResult ? filesPayload.length : 0,
        sync_changed: changed,
        delete_error: deleteError,
        files: [...results.values()],
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
    };

    fs.mkdirSync(OUT_DIR, { recursive: true });
    const reportPath = path.join(OUT_DIR, `game_${game.id}.json`);
    fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2), 'utf8');
    log(`   📄 Report saved: ${reportPath}`);

    if (deleteError) {
        throw new Error(`Files uploaded and site updated, but old folder deletion failed: ${deleteError}`);
    }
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

// -------------------------------------------------------------------- main
async function main() {
    const selected = loadManifest();
    if (!selected.length) {
        log('No matching games in manifest.');
        return;
    }
    log(`🚀 Broken-link fixer: ${selected.length} game(s), dry-run=${DRY_RUN}, skip-delete=${SKIP_DELETE}`);

    const catalog = await fetchCatalog();
    const cloud = await prepareCloud();
    log(`   ☁️ Cloud roots: ${cloud.nsRoots.map(r => `${r.name}(${r.id})`).join(', ')}; game folders: ${cloud.folders.length}`);

    let failed = 0;
    for (const item of selected) {
        try {
            const summary = await processGame(Number(item.game_id), catalog, cloud);
            if (!DRY_RUN) appendStepSummary(summary);
        } catch (err) {
            failed++;
            console.error(`❌ Game #${item.game_id} failed: ${err.message}`);
        }
    }
    log('============================================================');
    log(`🏁 Finished. Games: ${selected.length}, failed: ${failed}`);
    if (failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('❌ Fatal error:', err.message);
    process.exit(1);
});
