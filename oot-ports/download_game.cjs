#!/usr/bin/env node

/**
 * Step 1 of the Zelda: Ocarina of Time (sthifen/Oot-GonDog, Ounce2NX) Switch port pipeline:
 * prepare the inputs.
 *
 *   1. the Oot-GonDog source at the tag pinned in ports.json (Ounce2NX fork with its own
 *      profile games/oot-test: runtime, settings app, shader tools, RomFS prep tools, pack-game)
 *   2. the user's own Switch 2 dump of Zelda: Ocarina of Time (update 131072): a folder with
 *      updates/131072/exefs (main, main.npdm, rtld, sdk, subsdk*) and updates/131072/romfs,
 *      or exefs + romfs side by side, or a .nup file (extracted with tools/host/o2n_nup.py)
 *
 * Usage:
 *   node download_game.cjs --port oot --url "<dump link>" --out build/inputs/oot
 *   node download_game.cjs --port oot --file <dump folder / zip / rar / .nup> --out build/inputs/oot
 *   node download_game.cjs --port oot --port-url "<source tgz>" --out build/inputs/oot
 *
 * Handles: direct HTTP(S) links, Google Drive file links and MEGA links (megadl).
 * Archives (.zip/.rar/.7z/.tar) are extracted and deleted afterwards to free disk space.
 * Writes <out>/input.json with the relative paths of the Oot-GonDog source, the dump's exefs
 * and the dump's romfs.
 */

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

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
    walkFiles,
    writeResult,
} = require('./oot_ports_common.cjs');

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
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|bin|nup|nsp|xci|nsz|xcz)$/i.test(nameHint)) {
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
 * Final URL after redirects (null when the URL does not exist). Uses a 1-byte range request
 * with curl -f, so a 404 stops the split archive loop.
 */
function resolveFinalUrl(url) {
    const r = spawnSync(
        'curl',
        ['-fsSL', '-o', '/dev/null', '-w', '%{url_effective}', '-r', '0-0', '--max-time', '60', url],
        { encoding: 'utf8' }
    );
    const out = (r.stdout || '').trim();
    return r.status === 0 && /^https?:\/\//i.test(out) ? out : null;
}

/**
 * A split RAR dump (dump.part01.rar, dump.part02.rar, ...): download the other parts of the set
 * from the same URL pattern, stopping at the first part that does not exist.
 * The pattern is taken from the final (redirected) URL: ninten2.ir /downloads/file/<id>/... links
 * always redirect to part01, while the direct host keeps part01, part02, ... side by side.
 */
async function downloadRarParts(firstPath, url) {
    const base = path.basename(firstPath);
    const m = base.match(/^(.*)\.part(\d+)\.rar$/i);
    if (!m || !url) return [firstPath];
    const firstFinal = resolveFinalUrl(url) || url;
    let parsed;
    try {
        parsed = new URL(firstFinal);
    } catch {
        return [firstPath];
    }
    const width = m[2].length;
    const idx = parsed.pathname.toLowerCase().lastIndexOf(`.part${m[2]}.rar`);
    if (idx < 0) return [firstPath];
    // Keep the on-disk names aligned with the first part actually downloaded (m[1]),
    // so unrar/7z can find every sibling part. The URL pattern still comes from the
    // redirected (final) link.
    const fileStem = m[1];
    const dir = path.dirname(firstPath);
    const parts = [firstPath];
    for (let n = 2; n <= 999; n++) {
        const partTag = `part${String(n).padStart(width, '0')}.rar`;
        const partFile = path.join(dir, `${fileStem}.${partTag}`);
        const partUrl = new URL(parsed.toString());
        partUrl.pathname = parsed.pathname.slice(0, idx) + `.${partTag}`;
        try {
            const finalUrl = resolveFinalUrl(partUrl.toString());
            if (!finalUrl) throw new Error('HTTP 404 (no such part)');
            if (finalUrl === firstFinal) throw new Error('the server redirects every part to part01');
            console.log(`    📥 Split RAR: downloading part ${n} (${path.basename(partFile)})...`);
            await downloadFast(finalUrl, partFile, {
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

/**
 * A Switch 2 dump container that tools/host/o2n_nup.py can read: a .nup file, or an .nsp/.xci/.nsz/.xcz
 * (these are PFS0 containers and ninten2.ir ships NUP dumps under a .nsp name), or any file whose
 * first 4 bytes are the PFS0 magic (0x50 0x46 0x53 0x30).
 */
function isContainerFile(filePath) {
    if (!filePath) return false;
    if (/\.(nup|nsp|xci|nsz|xcz)$/i.test(String(filePath))) return true;
    try {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(4);
        const n = fs.readSync(fd, buf, 0, 4, 0);
        fs.closeSync(fd);
        return n === 4 && buf[0] === 0x50 && buf[1] === 0x46 && buf[2] === 0x53 && buf[3] === 0x30;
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

function findChildCI(dir, name) {
    const wanted = name.toLowerCase();
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name.toLowerCase() === wanted);
    return hit ? path.join(dir, hit.name) : null;
}

/**
 * Find the dump the Oot-GonDog build needs: an ExeFS folder (main + main.npdm) and its romfs.
 * The dump may be <dump>/updates/<version>/exefs + romfs (exefs = <version>/exefs) or an update
 * folder with exefs and romfs side by side. Returns { dir, exefs, romfs, version }.
 */
function exefsOk(exefsDir) {
    if (!fs.existsSync(exefsDir) || !fs.statSync(exefsDir).isDirectory()) return false;
    const names = fs.readdirSync(exefsDir).map((f) => f.toLowerCase());
    return names.includes('main') && names.includes('main.npdm');
}

function findGameRoot(searchRoot) {
    if (!fs.existsSync(searchRoot) || fs.statSync(searchRoot).isFile()) return null;
    const dirs = [searchRoot, ...listDirs(searchRoot)];
    let sibling = null;
    for (const dir of dirs) {
        const updates = findChildCI(dir, 'updates');
        if (updates && fs.statSync(updates).isDirectory()) {
            for (const upd of listDirs(updates)) {
                if (path.dirname(upd) !== updates) continue;
                const exefs = findChildCI(upd, 'exefs');
                const romfs = findChildCI(upd, 'romfs');
                if (exefs && romfs && exefsOk(exefs) && fs.statSync(romfs).isDirectory()) {
                    return { dir, exefs, romfs, version: path.basename(upd) };
                }
            }
        }
        const exefs = findChildCI(dir, 'exefs');
        const romfs = findChildCI(dir, 'romfs');
        if (exefs && romfs && exefsOk(exefs) && fs.statSync(romfs).isDirectory() && !sibling) {
            sibling = { dir, exefs, romfs, version: path.basename(dir) };
        }
    }
    return sibling;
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

async function extractIfArchive(filePath, destDir, { flatten = false, deleteArchive = true, password = '' } = {}) {
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return filePath;
    if (!isArchive(filePath)) return filePath;
    console.log(`    🗜️  Archive detected (${path.extname(filePath) || archiveKindByContent(filePath)})`);
    fs.rmSync(destDir, { recursive: true, force: true });
    console.log(`    🗜️  Extracting archive...`);
    extractArchive(filePath, destDir, password);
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
    const portId = params.port || 'oot';
    const archivePassword = params.password || params['archive-password'] || params['archive_password'] || process.env.ARCHIVE_PASSWORD || '';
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

    console.log(`\n🎮 ${cfg.title}: preparing Oot-GonDog ${cfg.releaseTag} and your Switch 2 dump (update ${cfg.gameUpdate})`);

    // ---------------------------------------------------------------- 1. Oot-GonDog source
    let portUrl = typeof params['port-url'] === 'string' ? params['port-url'].trim() : null;
    if (!portUrl && !params['port-file']) portUrl = cfg.portUrl || null;

    const portPrepared = await prepareDownload({
        explicitUrl: portUrl,
        localFile: params['port-file'],
        defaultUrls: [cfg.portUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'port-download'),
        nameHintFallback: `Oot-GonDog-${cfg.releaseTag}.tar.gz`,
        label: 'Oot-GonDog source',
        skipWhenEmpty: false,
    });
    if (!portPrepared.downloaded) throw new Error('The Oot-GonDog source link is empty and no local --port-file was given.');

    let portDir = portPrepared.downloaded;
    if (fs.statSync(portDir).isFile()) {
        portDir = await extractIfArchive(portDir, path.join(outDir, 'port'), { flatten: true });
    } else if (portPrepared.directory) {
        // a local folder: use it in place
    }
    if (
        !fs.existsSync(path.join(portDir, 'scripts', 'bootstrap.sh')) ||
        !fs.existsSync(path.join(portDir, 'tools', 'shaders', 'o2n_shbuild.py')) ||
        !fs.existsSync(path.join(portDir, 'games', cfg.folder || 'oot-test', 'profile.ini'))
    ) {
        throw new Error('The Oot-GonDog source is missing scripts/bootstrap.sh, tools/shaders/o2n_shbuild.py or games/oot-test/profile.ini (is it the sthifen/Oot-GonDog tag?).');
    }
    console.log(`    ✅ Oot-GonDog source ready: ${path.relative(outDir, portDir)}`);

    // ---------------------------------------------------------------- 2. game dump (Switch 2)
    const gamePrepared = await prepareDownload({
        explicitUrl: gameUrl && params.url !== undefined ? gameUrl : null,
        localFile: params.file,
        defaultUrls: cfg.downloadUrls || [cfg.downloadUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'game-download'),
        nameHintFallback: `oot-${cfg.gameUpdate}-dump.zip`,
        label: 'Game dump',
        skipWhenEmpty: false,
    });
    if (!gamePrepared.downloaded) throw new Error('No game dump link was given (set game_url or pass --url / --file).');

    // A split RAR dump link (…part01.rar) comes with its sibling parts from the same place.
    const rarParts = gamePrepared.local
        ? [gamePrepared.downloaded]
        : await downloadRarParts(gamePrepared.downloaded, gamePrepared.url || gameUrl || '');

    let gameSearchRoot = gamePrepared.downloaded;
    let extracted = false;
    let nupFile = null;
    // A Switch 2 dump container: a .nup (NUP, SPEC v1), or an .nsp/.xci that is really a
    // NUP container (ninten2.ir ships these as "…NUP_ROM_Download.nsp"). Such files are read
    // by tools/host/o2n_nup.py, which writes updates/<version>/exefs + romfs.
    const isContainer = (f) => isContainerFile(f);
    if (fs.statSync(gamePrepared.downloaded).isFile()) {
        if (isContainer(gamePrepared.downloaded)) {
            nupFile = gamePrepared.downloaded;
            console.log(`    📄 Dump container given directly: ${path.basename(gamePrepared.downloaded)}`);
        } else if (isArchive(gamePrepared.downloaded)) {
            gameSearchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
                flatten: false,
                deleteArchive: !gamePrepared.local,
                password: archivePassword,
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
    }

    let found = !nupFile && findGameRoot(gameSearchRoot);
    if (!found && extracted && fs.existsSync(gameSearchRoot) && fs.statSync(gameSearchRoot).isDirectory()) {
        // the archive may hold inner archives (e.g. a .rar with a .zip) or a .nup file
        extractNested(gameSearchRoot, 0, archivePassword);
        found = findGameRoot(gameSearchRoot);
        if (!found) {
            const nup = walkFiles(gameSearchRoot).find(isContainer);
            if (nup) {
                nupFile = nup;
                console.log(`    📄 Container found in extracted archive: ${path.basename(nup)}`);
            }
        }
        if (!found && !nupFile) {
            const listed = walkFiles(gameSearchRoot).map((f) => path.relative(gameSearchRoot, f)).slice(0, 20);
            console.warn(`    ⚠️  Extracted tree (first ${listed.length} file(s)): ${listed.join(', ') || '(empty)'}`);
        }
    }
    if (!found && nupFile) {
        // Extract the NUP into <out>/game: tools/host/o2n_nup.py writes updates/<version>/ and dlc/.
        const nupOut = ensureDir(path.join(outDir, 'game'));
        console.log(`    🗜️  Switch 2 dump container detected: ${path.basename(nupFile)}; extracting with tools/host/o2n_nup.py...`);
        execSync(`python3 -I "${path.join(portDir, 'tools', 'host', 'o2n_nup.py')}" extract "${nupFile}" "${nupOut}" --version ${cfg.gameUpdate}`, { stdio: 'inherit' });
        gameSearchRoot = nupOut;
        found = findGameRoot(gameSearchRoot);
        if (!gamePrepared.local) {
            try {
                if (fs.existsSync(nupFile) && fs.statSync(nupFile).isFile()) fs.unlinkSync(nupFile);
            } catch {
                /* ignore */
            }
        }
    }
    if (!found) {
        throw new Error(
            `No Zelda: Ocarina of Time (update ${cfg.gameUpdate}) dump was found in ${path.basename(gamePrepared.downloaded)}: ` +
                `put updates/${cfg.gameUpdate}/exefs (with main and main.npdm) and updates/${cfg.gameUpdate}/romfs in one folder, ` +
                'or exefs and romfs side by side, or give a .nup/.nsp container (dump the game update from your own console first).'
        );
    }
    if (found.version && found.version !== String(cfg.gameUpdate)) {
        console.warn(`    ⚠️  The dump folder names update ${found.version}; the profile is made for ${cfg.gameUpdate}. The build checks the module IDs.`);
    }
    console.log(`    ✅ Game dump ready: exefs=${path.relative(outDir, found.exefs)}, romfs=${path.relative(outDir, found.romfs)}`);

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
        exefsDir: path.relative(outDir, found.exefs).split(path.sep).join('/'),
        romfsDir: path.relative(outDir, found.romfs).split(path.sep).join('/'),
        gameDir: path.relative(outDir, found.dir).split(path.sep).join('/') || '.',
        url: gameUrl || null,
        portUrl: portUrl || null,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
