#!/usr/bin/env node

/**
 * Step 1 of the Grand Theft Auto V (gtav-nx) Switch port pipeline: prepare the inputs.
 *
 *   1. the gtav-nx source at the tag pinned in ports.json (LoLrD/gtav-nx, built with Docker)
 *   2. the user's own Xbox 360 GTA V: the Install disc (disc 1), the Play disc (disc 2) and
 *      Title Update 27 (update.rpf + default.xexp), either as .iso files + the update package,
 *      or already unpacked as the folders game, update and user
 *
 * Usage:
 *   node download_game.cjs --port gtav --url "<game files link>" --out build/inputs/gtav
 *   node download_game.cjs --port gtav --file <folder / zip with the game files> --out build/inputs/gtav
 *   node download_game.cjs --port gtav --port-url "<source tgz>" ... --out build/inputs/gtav
 *
 * Handles: direct HTTP(S) links, Google Drive file links and MEGA links (megadl).
 * Archives (.zip/.rar/.7z/.tar) are extracted and deleted afterwards to free disk space.
 * Writes <out>/input.json with the relative paths of the gtav-nx source and the game files.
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
} = require('./gtav_ports_common.cjs');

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
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|bin|iso)$/i.test(nameHint)) {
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

function isArchive(filePath) {
    return isArchiveName(filePath) || Boolean(archiveKindByContent(filePath));
}

function isStfs(filePath) {
    try {
        if (!fs.statSync(filePath).isFile()) return false;
        const head = readHeadBytes(filePath, 4);
        return ['LIVE', 'PIRS', 'CON '].includes(head.toString('latin1'));
    } catch {
        return false;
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

/**
 * Find the folder gtav-nx's game_folder.py expects as /data:
 *   - unpacked: holds game/default.xex (+ update/ and user/ next to it), or
 *   - discs: holds the two .iso disc images and the Title Update 27 package
 * Returns { dir, layout, isos, update }
 */
function findGameFiles(searchRoot) {
    if (!fs.existsSync(searchRoot)) return null;
    if (fs.statSync(searchRoot).isFile()) return null;

    // 1. already unpacked: <root>/game/default.xex
    const dirs = [searchRoot, ...listDirs(searchRoot)];
    for (const dir of dirs) {
        const gameDir = path.join(dir, 'game');
        if (fs.existsSync(path.join(gameDir, 'default.xex'))) {
            return { dir, layout: 'unpacked' };
        }
    }

    // 2. disc images (.iso) + Title Update 27 (an STFS package, any name)
    let files = walkFiles(searchRoot);
    const isos = files.filter((f) => /\.iso$/i.test(path.basename(f)));
    if (!isos.length) return null;
    const byDir = new Map();
    for (const iso of isos) {
        const d = path.dirname(iso);
        byDir.set(d, (byDir.get(d) || 0) + 1);
    }
    let isoDir = [...byDir.entries()].sort((a, b) => b[1] - a[1])[0][0];

    // The archive.org RAR holds two multi-volume RAR sets (Install + Play disc), so the two
    // .iso images come out of separate inner archives (hr-gta5x360d1.rar.extracted and ...d2...).
    // Move them into one folder: the build needs both discs next to each other.
    if (byDir.size > 1) {
        console.log(`    📁 Moving the disc images into one folder (${path.relative(searchRoot, isoDir) || '.'})...`);
        for (const iso of isos) {
            const target = path.join(isoDir, path.basename(iso));
            if (path.resolve(iso) === path.resolve(target)) continue;
            if (fs.existsSync(target)) fs.rmSync(target, { force: true });
            try {
                fs.renameSync(iso, target);
            } catch {
                fs.copyFileSync(iso, target);
                fs.unlinkSync(iso);
            }
        }
        files = walkFiles(searchRoot);
    }

    const updatesInDir = fs
        .readdirSync(isoDir)
        .map((f) => path.join(isoDir, f))
        .filter((f) => !/\.iso$/i.test(f) && isStfs(f));
    let update = updatesInDir[0] || null;
    if (!update) {
        const elsewhere = files.find((f) => !/\.iso$/i.test(f) && isStfs(f));
        if (elsewhere) {
            // game_folder.py looks one level deep in the data folder: put the update next to the discs
            const target = path.join(isoDir, path.basename(elsewhere));
            if (path.resolve(elsewhere) !== path.resolve(target)) {
                console.log(`    📁 Moving the Title Update (${path.basename(elsewhere)}) next to the disc images...`);
                try {
                    fs.renameSync(elsewhere, target);
                } catch {
                    fs.copyFileSync(elsewhere, target);
                    fs.unlinkSync(elsewhere);
                }
            }
            update = target;
        }
    }
    return {
        dir: isoDir,
        layout: 'discs',
        isos: isos.length,
        update: update ? path.basename(update) : null,
    };
}

async function prepareDownload({ explicitUrl, localFile, defaultUrls, outSubdir, nameHintFallback, label, skipWhenEmpty }) {
    const dir = ensureDir(outSubdir);

    if (localFile) {
        const local = path.resolve(String(localFile));
        if (!fs.existsSync(local)) throw new Error(`Local file not found: ${local}`);
        if (fs.statSync(local).isDirectory()) return { downloaded: local, local: true, directory: true, url: null };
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
    const portId = params.port || 'gtav';
    const cfg = portConfig(portId);
    const outDir = ensureDir(params.out || path.join('build', 'inputs', portId));
    const resultFile = path.join(outDir, 'input.json');

    // Game link: --url "" (cleared workflow input) or --skip leaves the game out.
    // No --url at all -> the default link of ports.json (empty: the user's own discs).
    // Multiple links can be given separated by spaces, commas or newlines (one per disc).
    const urlArgProvided = Object.prototype.hasOwnProperty.call(params, 'url');
    let gameUrl = typeof params.url === 'string' ? params.url.trim() : urlArgProvided ? '' : null;
    if (!urlArgProvided && !params.file && !params.skip) gameUrl = cfg.downloadUrl || null;
    const skip = !gameUrl && !params.file;

    if (skip) {
        console.log(`⏭️  No GTA V game files link given for ${cfg.title}, skipping.`);
        writeResult(resultFile, { port: portId, title: cfg.title, skip: true });
        return;
    }

    console.log(`\n🎮 ${cfg.title}: preparing gtav-nx ${cfg.releaseTag} and your Xbox 360 game files`);

    // ---------------------------------------------------------------- 1. gtav-nx source
    let portUrl = typeof params['port-url'] === 'string' ? params['port-url'].trim() : null;
    if (!portUrl && !params['port-file']) portUrl = cfg.portUrl || null;

    const portPrepared = await prepareDownload({
        explicitUrl: portUrl,
        localFile: params['port-file'],
        defaultUrls: [cfg.portUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'port-download'),
        nameHintFallback: `gtav-nx-${cfg.releaseTag}.tar.gz`,
        label: 'gtav-nx source',
        skipWhenEmpty: false,
    });
    if (!portPrepared.downloaded) throw new Error('The gtav-nx source link is empty and no local --port-file was given.');

    let portDir = portPrepared.downloaded;
    if (fs.statSync(portDir).isFile()) {
        portDir = await extractIfArchive(portDir, path.join(outDir, 'port'), { flatten: true });
    } else if (portPrepared.directory) {
        // a local folder: use it in place
    }
    if (!fs.existsSync(path.join(portDir, 'build.sh')) || !fs.existsSync(path.join(portDir, 'tools', 'docker', 'Dockerfile'))) {
        throw new Error('The gtav-nx source is missing build.sh or tools/docker/Dockerfile (is it the LoLrD/gtav-nx tag?).');
    }
    console.log(`    ✅ gtav-nx source ready: ${path.relative(outDir, portDir)}`);

    // ---------------------------------------------------------------- 2. game files (Xbox 360 discs + TU27)
    // Multiple URLs (space/comma/newline separated) are supported: one per disc. Each archive is
    // downloaded into game-download/ and extracted into its own subdir; findGameFiles then merges them.
    const gameUrls = (gameUrl || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
    const gameDownloadDir = ensureDir(path.join(outDir, 'game-download'));

    let gamePrepared = null;
    let gameSearchRoot = null;
    let extracted = false;

    if (params.file) {
        gamePrepared = await prepareDownload({
            explicitUrl: null,
            localFile: params.file,
            defaultUrls: [],
            outSubdir: gameDownloadDir,
            nameHintFallback: 'gtav-xbox360-dump.zip',
            label: 'Game files',
            skipWhenEmpty: false,
        });
        if (!gamePrepared.downloaded) throw new Error('No game files link was given (set game_url or pass --url / --file).');
        gameSearchRoot = gamePrepared.downloaded;
        if (fs.statSync(gamePrepared.downloaded).isFile() && isArchive(gamePrepared.downloaded)) {
            gameSearchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
                flatten: false,
                deleteArchive: !gamePrepared.local,
            });
            extracted = true;
        }
    } else if (gameUrls.length > 1) {
        console.log(`    🔗 ${gameUrls.length} game file links given (one per disc)`);
        const downloadedFiles = [];
        for (let i = 0; i < gameUrls.length; i++) {
            const url = gameUrls[i];
            console.log(`    🔗 Game file ${i + 1}/${gameUrls.length}: ${url}`);
            const file = await resolveDownload(url, gameDownloadDir, `gtav-disc-${i + 1}.bin`);
            validateDownload(file, `Game file ${i + 1}`);
            downloadedFiles.push(file);
        }
        gameSearchRoot = gameDownloadDir;
        for (let i = 0; i < downloadedFiles.length; i++) {
            const file = downloadedFiles[i];
            if (fs.statSync(file).isFile() && isArchive(file)) {
                const destDir = path.join(gameDownloadDir, `extracted-${i}`);
                await extractIfArchive(file, destDir, { flatten: false, deleteArchive: true });
                extracted = true;
            }
        }
        gamePrepared = { downloaded: gameDownloadDir, local: false, url: gameUrls[0] };
    } else {
        gamePrepared = await prepareDownload({
            explicitUrl: gameUrl && params.url !== undefined ? gameUrl : null,
            localFile: null,
            defaultUrls: cfg.downloadUrls || [cfg.downloadUrl].filter(Boolean),
            outSubdir: gameDownloadDir,
            nameHintFallback: 'gtav-xbox360-dump.zip',
            label: 'Game files',
            skipWhenEmpty: false,
        });
        if (!gamePrepared.downloaded) throw new Error('No game files link was given (set game_url or pass --url / --file).');
        gameSearchRoot = gamePrepared.downloaded;
        if (fs.statSync(gamePrepared.downloaded).isFile() && isArchive(gamePrepared.downloaded)) {
            gameSearchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
                flatten: false,
                deleteArchive: !gamePrepared.local,
            });
            extracted = true;
        }
    }

    let found = findGameFiles(gameSearchRoot);
    if (!found && extracted && fs.existsSync(gameSearchRoot) && fs.statSync(gameSearchRoot).isDirectory()) {
        // the archive may hold inner archives (e.g. a .rar with a .zip)
        extractNested(gameSearchRoot);
        found = findGameFiles(gameSearchRoot);
    }
    if (found && found.layout === 'discs' && (found.isos || 0) < 2 && extracted && fs.existsSync(gameSearchRoot) && fs.statSync(gameSearchRoot).isDirectory()) {
        // only one disc image was found: extract any remaining inner archives and look again
        extractNested(gameSearchRoot);
        found = findGameFiles(gameSearchRoot) || found;
    }
    if (!found) {
        throw new Error(
            `No GTA V Xbox 360 game files were found (searched ${path.basename(gameSearchRoot)}): put the two .iso disc images ` +
                'and the Title Update 27 package in one folder, or the unpacked folders game, update and user.'
        );
    }

    // The disc image alone has no Title Update 27: fetch it from the archive.org item in ports.json.
    if (found.layout === 'discs' && !found.update && cfg.titleUpdateUrl) {
        const tuName = cfg.titleUpdateName || 'tu00000009_00000000';
        const tuTarget = path.join(found.dir, tuName);
        console.log(`    📥 Downloading Title Update 27 (${tuName}) from archive.org...`);
        await downloadFast(cfg.titleUpdateUrl, tuTarget, {
            onProgress: (p) => console.log(`    ⏳ TU27: ${p.percent}% (${formatBytes(p.downloaded)})`),
        });
        validateDownload(tuTarget, 'Title Update 27');
        if (!isStfs(tuTarget)) throw new Error(`Title Update 27 (${tuName}) does not look like an Xbox 360 package.`);
        found = findGameFiles(gameSearchRoot) || found;
    }

    if (found.layout === 'discs' && (!found.isos || found.isos < 2 || !found.update)) {
        console.warn(
            `    ⚠️ Expected 2 disc .iso images and the Title Update 27 package: found ${found.isos || 0} disc image(s)` +
                `${found.update ? ' and the Title Update' : ' and NO Title Update'}. The build check will stop if they are missing.`
        );
    }
    console.log(
        `    ✅ Game files ready (${found.layout}${found.layout === 'discs' ? `, ${found.isos} disc image(s)` : ''}): ` +
            path.relative(outDir, found.dir)
    );

    // Clean up leftover download folders so the artifact only has the extracted content.
    for (const d of ['port-download', 'game-download']) {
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
        portDir: path.relative(outDir, portDir).split(path.sep).join('/') || '.',
        gameDir: path.relative(outDir, found.dir).split(path.sep).join('/') || '.',
        gameLayout: found.layout,
        url: gameUrl || null,
        portUrl: portUrl || cfg.portUrl,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
