#!/usr/bin/env node

/**
 * Step 1 of the Donkey Kong Bananza (Ounce2NX) Switch pipeline: prepare the inputs.
 *
 *   1. the Ounce2NX source at the tag pinned in ports.json (its games/bananza profile)
 *   2. the Ounce2NX Linux toolkit of that release (runtime, settings app, hacbrewpack, npdmtool,
 *      nacptool, o2n-uam, the shader translator, ffmpeg, o2n-astc)
 *   3. the user's own dump of Donkey Kong Bananza update 3.2.0 (458752): a zip/rar/7z/tar holding
 *      exefs + romfs (+ optional dlc/), or a .nup file
 *
 * Usage:
 *   node download_game.cjs --port bananza --url "<dump link>" --out build/inputs/bananza
 *   node download_game.cjs --port bananza --file <dump zip / nup / folder> --out build/inputs/bananza
 *   node download_game.cjs --port bananza --ounce-url "<source tgz>" --toolkit-url "<zip>" ...
 *
 * Handles: direct HTTP(S) links, Google Drive file links and MEGA links (megadl).
 * Archives (.zip/.rar/.7z/.tar) are extracted and deleted afterwards to free disk space.
 * Writes <out>/input.json with the relative paths of the Ounce2NX source, the toolkit and the dump.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    whichSync,
    httpGetText,
    downloadFast,
    downloadToFile,
    isArchiveName,
    archiveKindByContent,
    extractArchive,
    extractNested,
    stripTopLevel,
    walkFiles,
    sanitizeFilename,
    writeResult,
} = require('./bananza_ports_common.cjs');

function googleDriveId(url) {
    const patterns = [
        /drive\.google\.com\/file\/d\/([\w-]{10,})/i,
        /drive\.google\.com\/open\?id=([\w-]{10,})/i,
        /drive\.google\.com\/uc\?[^#]*\bid=([\w-]{10,})/i,
        /drive\.usercontent\.google\.com\/download\?[^#]*\bid=([\w-]{10,})/i,
    ];
    for (const re of patterns) {
        const m = url.match(re);
        if (m) return m[1];
    }
    return null;
}

async function downloadGoogleDrive(id, dir, nameHint) {
    if (whichSync('gdown')) {
        const target = path.join(dir, nameHint || `${id}.bin`);
        try {
            execSync(`gdown --id "${id}" -O "${target}" --fuzzy`, { stdio: 'inherit' });
            if (fs.existsSync(target) && fs.statSync(target).size > 1024) {
                return target;
            }
        } catch (e) {
            console.warn(`    ⚠️ gdown failed (${e.message}), trying the browser download endpoint...`);
        }
    }

    const base = 'https://drive.usercontent.google.com/download';
    const uc = `${base}?id=${id}&export=download&confirm=t`;
    const probe = await httpGetText(uc, { timeoutMs: 120000 });
    const finalName = sanitizeFilename(nameHint || `${id}.bin`);
    const target = path.join(dir, finalName);

    const looksLikeHtml = /<html|<!doctype html/i.test(probe.text.slice(0, 400));
    if (probe.status === 200 && !looksLikeHtml) {
        fs.writeFileSync(target, probe.body);
        return target;
    }

    const action = (probe.text.match(/<form[^>]*action="([^"]+)"/i) || [])[1];
    const inputs = [...probe.text.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)];
    if (action && inputs.length) {
        const params = new URLSearchParams();
        for (const [, k, v] of inputs) params.append(k, v.replace(/&amp;/g, '&'));
        const dlUrl = `${action.replace(/&amp;/g, '&')}?${params.toString()}`;
        console.log(`    📥 Google Drive confirm token found, downloading...`);
        return (
            await downloadToFile(dlUrl, target, {
                onProgress: (p) => console.log(`    ⏳ ${p.percent}% (${formatBytes(p.downloaded)})`),
            })
        ).path;
    }

    throw new Error('Google Drive did not return the file (is the link shared with "anyone with the link"?).');
}

async function resolveDownload(url, dir, nameHintFallback) {
    const driveId = googleDriveId(url);
    if (driveId) {
        console.log('    🔗 Google Drive link detected');
        return downloadGoogleDrive(driveId, dir, `${driveId}.zip`);
    }

    if (/mega\.nz/i.test(url)) {
        if (!whichSync('megadl')) throw new Error('MEGA link given but megadl (megatools) is not installed.');
        console.log('    🔗 MEGA link detected, downloading with megadl...');
        execSync(`megadl --path "${dir}" "${url}"`, { stdio: 'inherit' });
        const newest = fs
            .readdirSync(dir)
            .map((f) => path.join(dir, f))
            .filter((f) => fs.statSync(f).isFile())
            .sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
        if (!newest) throw new Error('megadl finished but produced no file.');
        return newest;
    }

    let nameHint = null;
    try {
        const u = new URL(url);
        nameHint = decodeURIComponent(path.basename(u.pathname));
    } catch {
        /* ignore */
    }
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|bin|nup)$/i.test(nameHint)) {
        nameHint = nameHintFallback || 'download.bin';
    }
    const target = path.join(dir, sanitizeFilename(nameHint));
    console.log(`    📥 Downloading to ${target}...`);
    return (
        await downloadFast(url, target, {
            onProgress: (p) =>
                console.log(`    ⏳ ${p.percent}% [${formatBytes(p.downloaded)} / ${formatBytes(p.total)}]`),
        })
    ).path;
}

// Read only the first bytes of a file: fs.readFileSync on the whole file fails for files over 2 GiB.
function readHeadBytes(filePath, length) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.alloc(length);
        const read = fs.readSync(fd, buf, 0, length, 0);
        return buf.subarray(0, read);
    } finally {
        fs.closeSync(fd);
    }
}

function validateDownload(filePath, label) {
    const stat = fs.statSync(filePath);
    console.log(`    📦 Got ${path.basename(filePath)} (${formatBytes(stat.size)})`);
    if (stat.size < 4096) {
        const head = readHeadBytes(filePath, 300).toString('utf-8');
        throw new Error(`${label} file is too small (${stat.size} bytes). It starts with: ${head.slice(0, 160)}`);
    }
    const head = readHeadBytes(filePath, 64).toString('utf-8').trimStart().toLowerCase();
    if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
        throw new Error(
            `${label} link returned an HTML page instead of the file (a login/quota page, or the link is not a direct download).`
        );
    }
    return stat;
}

/**
 * A split RAR dump (dump.part1.rar, dump.part2.rar, ...): download the other parts of the set from
 * the same URL pattern, stopping at the first part that does not exist.
 */
async function downloadRarParts(firstPath, url) {
    const base = path.basename(firstPath);
    const m = base.match(/^(.*)\.part(\d+)\.rar$/i);
    if (!m || !url) return [firstPath];
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return [firstPath];
    }
    const stem = m[1];
    const width = m[2].length;
    const idx = parsed.pathname.toLowerCase().lastIndexOf(`.part${m[2]}.rar`);
    if (idx < 0) return [firstPath];
    const dir = path.dirname(firstPath);
    const parts = [firstPath];
    for (let n = 2; n <= 999; n++) {
        const partTag = `part${String(n).padStart(width, '0')}.rar`;
        const partFile = path.join(dir, `${stem}.${partTag}`);
        const partUrl = new URL(parsed.toString());
        partUrl.pathname = parsed.pathname.slice(0, idx) + `.${partTag}`;
        try {
            console.log(`    📥 Split RAR: downloading part ${n} (${path.basename(partFile)})...`);
            await downloadFast(partUrl.toString(), partFile, {
                onProgress: (p) => console.log(`    ⏳ part ${n}: ${p.percent}% (${formatBytes(p.downloaded)})`),
            });
            validateDownload(partFile, `Game dump part ${n}`);
            parts.push(partFile);
        } catch (e) {
            try {
                if (fs.existsSync(partFile)) fs.unlinkSync(partFile);
            } catch {
                /* ignore */
            }
            console.log(`    ℹ️  No RAR part ${n} (${String(e.message).split('\n')[0]}); the set has ${parts.length} part(s).`);
            break;
        }
    }
    return parts;
}

function isArchive(filePath) {
    return isArchiveName(filePath) || Boolean(archiveKindByContent(filePath));
}

/** A NUP container, by its extension or its "NUP" magic (a download link may end in .bin). */
function isNup(filePath) {
    if (/\.nup$/i.test(path.basename(filePath))) return true;
    try {
        if (!fs.statSync(filePath).isFile()) return false;
        const fd = fs.openSync(filePath, 'r');
        try {
            const head = Buffer.alloc(4);
            const n = fs.readSync(fd, head, 0, 4, 0);
            return n >= 3 && head.subarray(0, 3).toString('latin1') === 'NUP';
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

/** The largest NUP file in a folder tree (a .rar/.zip dump may hold one .nup inside). */
function findNupFile(searchRoot) {
    if (!searchRoot || !fs.existsSync(searchRoot)) return null;
    if (fs.statSync(searchRoot).isFile()) return isNup(searchRoot) ? searchRoot : null;
    const hits = walkFiles(searchRoot)
        .filter((f) => isNup(f))
        .map((f) => ({ file: f, size: fs.statSync(f).size }))
        .sort((a, b) => b.size - a.size);
    return hits.length ? hits[0].file : null;
}

/** Keep a NUP for the build job and return its path for input.json. */
function placeNup(filePath, outDir, local) {
    if (local) {
        const abs = path.resolve(filePath);
        console.log(`    ✅ NUP ready: ${abs} (extracted in the build job)`);
        return abs;
    }
    const nupDir = ensureDir(path.join(outDir, 'nup'));
    let name = sanitizeFilename(path.basename(filePath));
    if (!/\.nup$/i.test(name)) name += '.nup';
    const target = path.join(nupDir, name);
    if (path.resolve(target) !== path.resolve(filePath)) fs.renameSync(filePath, target);
    const rel = path.relative(outDir, target).split(path.sep).join('/');
    console.log(`    ✅ NUP ready: ${rel} (extracted in the build job)`);
    return rel;
}

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else fs.copyFileSync(from, to);
    }
}

function moveDir(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
        fs.renameSync(src, dest);
    } catch {
        copyDir(src, dest);
        fs.rmSync(src, { recursive: true, force: true });
    }
}

function listDirs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        out.push(full);
        listDirs(full, out);
    }
    return out;
}

/** An ExeFS folder: holds main and main.npdm, and has romfs next to it. */
function findExefsFolder(searchRoot) {
    if (!fs.existsSync(searchRoot) || fs.statSync(searchRoot).isFile()) return null;
    const hits = listDirs(searchRoot).filter(
        (d) =>
            path.basename(d).toLowerCase() === 'exefs' &&
            fs.existsSync(path.join(d, 'main')) &&
            fs.existsSync(path.join(d, 'main.npdm')) &&
            fs.existsSync(path.join(path.dirname(d), 'romfs'))
    );
    if (!hits.length) return null;
    // prefer a folder that already sits under updates/<version>/ or base/
    const parent = (d) => path.dirname(d);
    const score = (d) => {
        const p = parent(d);
        const gp = path.dirname(p);
        if (path.basename(gp) === 'updates' && /^\d+$/.test(path.basename(p))) return 2;
        if (path.basename(p) === 'base') return 1;
        return 0;
    };
    hits.sort((a, b) => score(b) - score(a));
    return hits[0];
}

/** A dlc folder: holds <title id>/<version>/romfs folders. */
function findDlcFolder(searchRoot) {
    if (!fs.existsSync(searchRoot) || fs.statSync(searchRoot).isFile()) return null;
    for (const d of listDirs(searchRoot)) {
        if (path.basename(d).toLowerCase() !== 'dlc') continue;
        const kids = fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory());
        if (kids.length) return d;
    }
    return null;
}

async function prepareDownload({ explicitUrl, localFile, defaultUrls, outSubdir, nameHintFallback, label, skipWhenEmpty }) {
    const dir = ensureDir(outSubdir);

    if (localFile) {
        const local = path.resolve(String(localFile));
        if (!fs.existsSync(local)) throw new Error(`Local file not found: ${local}`);
        if (fs.statSync(local).isDirectory()) return { downloaded: local, local: true, url: null };
        validateDownload(local, label);
        return { downloaded: local, local: true, url: null };
    }

    if (skipWhenEmpty && !explicitUrl) {
        return { downloaded: null, local: false, url: null };
    }

    const candidates = explicitUrl ? [explicitUrl] : defaultUrls.filter(Boolean);
    if (!candidates.length) return { downloaded: null, local: false, url: null };

    let downloaded = null;
    let lastError = null;
    for (let i = 0; i < candidates.length && !downloaded; i++) {
        const candidate = candidates[i];
        console.log(`    🔗 ${label} source ${i + 1}/${candidates.length}: ${candidate}`);
        try {
            const file = await resolveDownload(candidate, dir, nameHintFallback);
            validateDownload(file, label);
            downloaded = file;
        } catch (e) {
            lastError = e;
            console.warn(`    ⚠️ Source ${i + 1} failed: ${e.message}`);
            for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
                const fp = path.join(dir, f);
                if (fs.statSync(fp).isFile()) {
                    try {
                        fs.unlinkSync(fp);
                    } catch {
                        /* ignore */
                    }
                }
            }
        }
    }
    if (!downloaded) throw lastError || new Error(`No ${label} download source worked.`);
    return { downloaded, local: false, url: candidates.find((c) => c) };
}

async function extractIfArchive(filePath, destDir, { flatten = false, deleteArchive = true } = {}) {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return filePath;
    if (!isArchive(filePath)) return filePath;
    console.log(`    🗜️  Archive detected (${path.extname(filePath) || archiveKindByContent(filePath)})`);
    fs.rmSync(destDir, { recursive: true, force: true });
    console.log(`    🗜️  Extracting archive...`);
    extractArchive(filePath, destDir);
    if (flatten) stripTopLevel(destDir);
    if (deleteArchive) {
        try {
            fs.unlinkSync(filePath);
        } catch {
            /* ignore */
        }
    }
    return destDir;
}

async function run() {
    const params = parseArgs();
    const portId = params.port || 'bananza';
    const cfg = portConfig(portId);
    const updateVersion = String(cfg.updateVersion);
    const outDir = ensureDir(params.out || path.join('build', 'inputs', portId));
    const resultFile = path.join(outDir, 'input.json');

    // Game link: --url "" (cleared workflow input) or --skip leaves the dump out.
    // No --url at all -> the default link of ports.json (empty: the user's own dump).
    const urlArgProvided = Object.prototype.hasOwnProperty.call(params, 'url');
    let gameUrl = typeof params.url === 'string' ? params.url.trim() : urlArgProvided ? '' : null;
    if (!urlArgProvided && !params.file && !params.skip) gameUrl = cfg.downloadUrl || null;
    const skip = !gameUrl && !params.file;

    if (skip) {
        console.log(`⏭️  No game dump link given for ${cfg.title}, skipping.`);
        writeResult(resultFile, { port: portId, title: cfg.title, skip: true });
        return;
    }

    console.log(`\n🎮 ${cfg.title}: preparing Ounce2NX ${cfg.ounceTag} and your game dump (update ${cfg.version})`);

    // ---------------------------------------------------------------- 1. Ounce2NX source
    const ounceUrl = typeof params['ounce-url'] === 'string' ? params['ounce-url'].trim() : null;
    const ouncePrepared = await prepareDownload({
        explicitUrl: ounceUrl,
        localFile: params['ounce-file'],
        defaultUrls: [cfg.ounceSourceUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'ounce-download'),
        nameHintFallback: `ounce2nx-${cfg.ounceTag}.tar.gz`,
        label: 'Ounce2NX source',
        skipWhenEmpty: false,
    });
    if (!ouncePrepared.downloaded) throw new Error('No Ounce2NX source link (ounceSourceUrl in ports.json or --ounce-url).');
    let ounceDir = ouncePrepared.downloaded;
    if (fs.statSync(ounceDir).isFile()) {
        ounceDir = await extractIfArchive(ounceDir, path.join(outDir, 'ounce'), { flatten: true });
    }
    if (!fs.existsSync(path.join(ounceDir, 'scripts', 'pack-game.py')) || !fs.existsSync(path.join(ounceDir, 'games', cfg.folder, 'profile.ini'))) {
        throw new Error('The Ounce2NX source is missing scripts/pack-game.py or games/' + cfg.folder + '/profile.ini (is it the release tag?)');
    }
    console.log(`    ✅ Ounce2NX source ready: ${path.relative(outDir, ounceDir)}`);

    // ---------------------------------------------------------------- 2. Ounce2NX toolkit
    const toolkitUrl = typeof params['toolkit-url'] === 'string' ? params['toolkit-url'].trim() : null;
    const toolkitPrepared = await prepareDownload({
        explicitUrl: toolkitUrl,
        localFile: params['toolkit-file'],
        defaultUrls: [cfg.toolkitUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'toolkit-download'),
        nameHintFallback: 'ounce2nx-toolkit-linux-x86_64.zip',
        label: 'Ounce2NX toolkit',
        skipWhenEmpty: false,
    });
    if (!toolkitPrepared.downloaded) throw new Error('No Ounce2NX toolkit link (toolkitUrl in ports.json or --toolkit-url).');
    let toolkitDir = toolkitPrepared.downloaded;
    if (fs.statSync(toolkitDir).isFile()) {
        toolkitDir = await extractIfArchive(toolkitDir, path.join(outDir, 'toolkit'), { flatten: true });
    }
    const toolkitFlat = walkFiles(toolkitDir).map((f) => path.relative(toolkitDir, f).split(path.sep).join('/'));
    if (!toolkitFlat.includes('build/o2n-game.nso') || !toolkitFlat.some((f) => f.endsWith('/hacbrewpack') || f === 'hacbrewpack')) {
        throw new Error('The toolkit is missing build/o2n-game.nso or hacbrewpack (is it ounce2nx-toolkit-linux-x86_64.zip?).');
    }
    console.log(`    ✅ Toolkit ready: ${path.relative(outDir, toolkitDir)} (${toolkitFlat.length} files)`);

    // ---------------------------------------------------------------- 3. game dump
    const gamePrepared = await prepareDownload({
        explicitUrl: gameUrl,
        localFile: params.file,
        defaultUrls: cfg.downloadUrls || [cfg.downloadUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'game-download'),
        nameHintFallback: 'bananza-dump.zip',
        label: 'Game dump',
        skipWhenEmpty: false,
    });
    if (!gamePrepared.downloaded) throw new Error('No game dump link was given (set game_url / pass --url or --file).');

    // A split RAR link (…part1.rar) comes with its sibling parts from the same place.
    const rarParts = gamePrepared.local
        ? [gamePrepared.downloaded]
        : await downloadRarParts(gamePrepared.downloaded, gamePrepared.url || gameUrl || '');

    let nupRel = null;
    let dumpRel = null;

    if (fs.statSync(gamePrepared.downloaded).isDirectory()) {
        // local dump folder: use it in place; it must already be <dump>/updates/<version>/exefs (+ romfs)
        const exefs = findExefsFolder(gamePrepared.downloaded);
        if (!exefs) throw new Error(`No dump folder (exefs with main + main.npdm and romfs beside it) was found in ${gamePrepared.downloaded}.`);
        const up = path.dirname(exefs);
        if (path.basename(up) === updateVersion && path.basename(path.dirname(up)) === 'updates') {
            dumpRel = path.relative(outDir, path.dirname(path.dirname(up))).split(path.sep).join('/') || '.';
        } else {
            throw new Error(`A local dump folder must be laid out as <dump>/updates/${updateVersion}/exefs and romfs (got ${exefs}).`);
        }
    } else if (isNup(gamePrepared.downloaded)) {
        nupRel = placeNup(gamePrepared.downloaded, outDir, gamePrepared.local);
    } else {
        // Extract to game/ (kept as is if it already holds updates/<version>/exefs)
        let searchRoot = gamePrepared.downloaded;
        let extracted = false;
        if (isArchive(gamePrepared.downloaded)) {
            searchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
                flatten: false,
                deleteArchive: !gamePrepared.local,
            });
            extracted = true;
            if (!gamePrepared.local) {
                for (const part of rarParts) {
                    try {
                        if (fs.existsSync(part)) fs.unlinkSync(part);
                    } catch {
                        /* ignore */
                    }
                }
            }
        }
        let exefs = findExefsFolder(searchRoot);
        if (!exefs && extracted && fs.existsSync(searchRoot) && fs.statSync(searchRoot).isDirectory()) {
            // the dump archive may hold inner archives (e.g. a .rar with a .zip or a split .rar set)
            extractNested(searchRoot);
            exefs = findExefsFolder(searchRoot);
        }
        if (!exefs) {
            // a Switch 2 dump archive (e.g. a .rar) holds a .nup: keep it for the build job
            const nupFile = findNupFile(searchRoot);
            if (!nupFile) {
                throw new Error(
                    `No Donkey Kong Bananza dump (exefs with main + main.npdm, romfs beside it, or a .nup) was found in ${path.basename(gamePrepared.downloaded)}.`
                );
            }
            nupRel = placeNup(nupFile, outDir, gamePrepared.local);
        } else {
        const up = path.dirname(exefs); // .../updates/<n> or .../base
        const updatesDir = path.dirname(up);
        if (path.basename(up) === updateVersion && path.basename(updatesDir) === 'updates') {
            dumpRel = path.relative(outDir, path.dirname(updatesDir)).split(path.sep).join('/') || '.';
        } else {
            console.log(`    📁 Placing the dump as updates/${updateVersion}/ (it was ${path.basename(exefs)} under ${path.basename(up)})...`);
            const dumpDir = path.join(outDir, extracted ? 'game' : 'dump');
            const target = path.join(dumpDir, 'updates', updateVersion);
            fs.rmSync(target, { recursive: true, force: true });
            ensureDir(target);
            moveDir(exefs, path.join(target, 'exefs'));
            moveDir(path.join(path.dirname(exefs), 'romfs'), path.join(target, 'romfs'));
            const dlcFound = findDlcFolder(searchRoot) || findDlcFolder(path.dirname(exefs));
            if (dlcFound) {
                console.log('    📁 Moving the DLC folder next to the dump...');
                moveDir(dlcFound, path.join(dumpDir, 'dlc'));
            }
            dumpRel = path.relative(outDir, dumpDir).split(path.sep).join('/') || '.';
        }
        const finalDump = path.resolve(outDir, dumpRel);
        if (!fs.existsSync(path.join(finalDump, 'dlc'))) {
            const dlcFound = findDlcFolder(searchRoot);
            if (dlcFound) {
                console.log('    📁 Moving the DLC folder next to the dump...');
                moveDir(dlcFound, path.join(finalDump, 'dlc'));
            }
        }
        console.log(`    ✅ Game dump ready: ${path.relative(outDir, finalDump)}`);
        }
    }

    // Clean up leftover download folders so the artifact only has the extracted content.
    for (const d of ['ounce-download', 'toolkit-download', 'game-download']) {
        const p = path.join(outDir, d);
        try {
            if (fs.existsSync(p) && fs.readdirSync(p).length === 0) fs.rmdirSync(p);
        } catch {
            /* ignore */
        }
    }

    writeResult(resultFile, {
        port: portId,
        title: cfg.title,
        skip: false,
        updateVersion,
        ounceDir: path.relative(outDir, ounceDir).split(path.sep).join('/') || '.',
        toolkitDir: path.relative(outDir, toolkitDir).split(path.sep).join('/') || '.',
        dumpDir: dumpRel,
        nup: nupRel,
        url: gameUrl || null,
        ounceUrl: ounceUrl || cfg.ounceSourceUrl,
        toolkitUrl: toolkitUrl || cfg.toolkitUrl,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
