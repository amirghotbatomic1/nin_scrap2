#!/usr/bin/env node

/**
 * Step 1 of The Last of Us Remastered (tlou-nx) Switch pipeline: prepare the inputs.
 *
 *   1. the tlou-nx source at the tag pinned in ports.json (build.sh, tools/docker, games/tlou)
 *   2. the user's own PS4 dump of The Last of Us Remastered (disc CUSA00557 with update 1.11,
 *      decrypted and unpacked on the user's own console): one folder holding eboot.bin,
 *      data.psarc, patch.psarc, build/ps4/main/, sce_module/ and sce_sys/ (about 50 GB)
 *
 * Usage:
 *   node download_game.cjs --port tlou --url "<dump link>" --out build/inputs/tlou
 *   node download_game.cjs --port tlou --file <dump folder / zip / rar> --out build/inputs/tlou
 *   node download_game.cjs --port tlou --port-url "<source tgz>" --out build/inputs/tlou
 *
 * Handles: direct HTTP(S) links, Google Drive file links and MEGA links (megadl).
 * Archives (.zip/.rar/.7z/.tar) are extracted and deleted afterwards to free disk space.
 * Writes <out>/input.json with the relative paths of the tlou-nx source and the dump folder.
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
    sanitizeFilename,
    writeResult,
} = require('./tlou_ports_common.cjs');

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
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|bin)$/i.test(nameHint)) {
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

function listDirs(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = path.join(dir, entry.name);
        out.push(full);
        listDirs(full, out);
    }
    return out;
}

function findChildCI(dir, name) {
    const wanted = name.toLowerCase();
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name.toLowerCase() === wanted);
    return hit ? path.join(dir, hit.name) : null;
}

/**
 * Find the folder the tlou-nx build calls "your game" (docs/building.md):
 * it holds eboot.bin, data.psarc, patch.psarc, build/ps4/main/, sce_module/ and sce_sys/.
 */
function findGameRoot(searchRoot) {
    if (!fs.existsSync(searchRoot) || fs.statSync(searchRoot).isFile()) return null;
    const dirs = [searchRoot, ...listDirs(searchRoot)];
    let best = null;
    let bestScore = -1;
    for (const dir of dirs) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const hasFile = (name) => entries.some((e) => e.isFile() && e.name.toLowerCase() === name);
        const hasDir = (name) => entries.some((e) => e.isDirectory() && e.name.toLowerCase() === name);
        if (!hasFile('eboot.bin')) continue;
        const eboot = findChildCI(dir, 'eboot.bin');
        // a plain ELF means eboot.bin was decrypted out of its SELF wrapper; the build needs the dump as is
        try {
            const fd = fs.openSync(eboot, 'r');
            try {
                const mark = Buffer.alloc(4);
                fs.readSync(fd, mark, 0, 4, 0);
                if (mark.toString('latin1') === '\x7fELF') {
                    console.warn(`    ⚠️  ${dir}: eboot.bin is a plain ELF file; the build needs the dump as it made it (SELF wrapper).`);
                }
            } finally {
                fs.closeSync(fd);
            }
        } catch {
            /* ignore */
        }
        const checks = {
            'data.psarc': hasFile('data.psarc'),
            'patch.psarc': hasFile('patch.psarc'),
            build: hasDir('build') && Boolean(findChildCI(findChildCI(dir, 'build'), 'ps4') && findChildCI(findChildCI(findChildCI(dir, 'build'), 'ps4'), 'main')),
            sce_module: hasDir('sce_module'),
            sce_sys: hasDir('sce_sys'),
        };
        const score = Object.values(checks).filter(Boolean).length;
        if (score === 6) return { dir, ...checks, score };
        if (score > bestScore) {
            best = { dir, ...checks, score };
            bestScore = score;
        }
    }
    return best;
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
    const portId = params.port || 'tlou';
    const cfg = portConfig(portId);
    const outDir = ensureDir(params.out || path.join('build', 'inputs', portId));
    const resultFile = path.join(outDir, 'input.json');

    // Game link: --url "" (cleared workflow input) or --skip leaves the game out.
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

    console.log(`\n🎮 ${cfg.title}: preparing tlou-nx ${cfg.releaseTag} and your PS4 dump (${cfg.disc}, update ${cfg.gameUpdate})`);

    // ---------------------------------------------------------------- 1. tlou-nx source
    let portUrl = typeof params['port-url'] === 'string' ? params['port-url'].trim() : null;
    if (!portUrl && !params['port-file']) portUrl = cfg.portUrl || null;

    const portPrepared = await prepareDownload({
        explicitUrl: portUrl,
        localFile: params['port-file'],
        defaultUrls: [cfg.portUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'port-download'),
        nameHintFallback: `tlou-nx-${cfg.releaseTag}.tar.gz`,
        label: 'tlou-nx source',
        skipWhenEmpty: false,
    });
    if (!portPrepared.downloaded) throw new Error('The tlou-nx source link is empty and no local --port-file was given.');

    let portDir = portPrepared.downloaded;
    if (fs.statSync(portDir).isFile()) {
        portDir = await extractIfArchive(portDir, path.join(outDir, 'port'), { flatten: true });
    } else if (portPrepared.directory) {
        // a local folder: use it in place
    }
    if (!fs.existsSync(path.join(portDir, 'build.sh')) || !fs.existsSync(path.join(portDir, 'tools', 'docker', 'Dockerfile'))) {
        throw new Error('The tlou-nx source is missing build.sh or tools/docker/Dockerfile (is it the LoLrD/tlou-nx tag?).');
    }
    console.log(`    ✅ tlou-nx source ready: ${path.relative(outDir, portDir)}`);

    // ---------------------------------------------------------------- 2. game dump (PS4)
    const gamePrepared = await prepareDownload({
        explicitUrl: gameUrl && params.url !== undefined ? gameUrl : null,
        localFile: params.file,
        defaultUrls: cfg.downloadUrls || [cfg.downloadUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'game-download'),
        nameHintFallback: `tlou-${cfg.disc}-dump.zip`,
        label: 'Game dump',
        skipWhenEmpty: false,
    });
    if (!gamePrepared.downloaded) throw new Error('No game dump link was given (set game_url or pass --url / --file).');

    let gameSearchRoot = gamePrepared.downloaded;
    let extracted = false;
    if (fs.statSync(gamePrepared.downloaded).isFile() && isArchive(gamePrepared.downloaded)) {
        // Do NOT flatten: the build needs the dump folder with eboot.bin, *.psarc, build/4/...
        // at one level, and the archive may hold <dump name>/...
        gameSearchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
            flatten: false,
            deleteArchive: !gamePrepared.local,
        });
        extracted = true;
    }

    let found = findGameRoot(gameSearchRoot);
    if (!found && extracted && fs.existsSync(gameSearchRoot) && fs.statSync(gameSearchRoot).isDirectory()) {
        // the archive may hold inner archives (e.g. a .rar with a .zip)
        extractNested(gameSearchRoot);
        found = findGameRoot(gameSearchRoot);
    }
    if (!found) {
        throw new Error(
            `No The Last of Us Remastered PS4 dump was found in ${path.basename(gamePrepared.downloaded)}: ` +
                'put eboot.bin, data.psarc, patch.psarc, build/ps4/main/, sce_module/ and sce_sys/ in one folder ' +
                '(decrypt and unpack the disc and update 1.11 on your own console first).'
        );
    }
    const labels = { 'data.psarc': 'data.psarc', 'patch.psarc': 'patch.psarc', build: 'build/ps4/main/', sce_module: 'sce_module/', sce_sys: 'sce_sys/' };
    const missing = Object.keys(labels).filter((k) => !found[k]);
    if (missing.length) {
        throw new Error(
            `The game dump folder (${found.dir}) is missing: ${missing.map((k) => labels[k]).join(', ')} ` +
                `(need the full decrypted disc ${cfg.disc} with update ${cfg.gameUpdate}).`
        );
    }
    console.log(`    ✅ Game dump ready: ${path.relative(outDir, found.dir)}`);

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
        url: gameUrl || null,
        portUrl: portUrl || null,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
