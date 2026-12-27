#!/usr/bin/env node

/**
 * Step 1 of the God of War Collection Switch port pipeline: prepare the two inputs.
 *
 *   1. the port package from gerisson1996/gow-collection-nx (release gow-nx.zip:
 *      gow-nx.nro, gow1.nro, gow2.nro, shaders/ and lsfg/)
 *   2. the game files (PS Vita God of War Collection PCSA00126, e.g. the archive.org zip)
 *
 * Usage:
 *   node download_game.cjs --port gow --out build/inputs/gow
 *   node download_game.cjs --port gow --url "<game link>" --port-url "<port zip>" --out build/inputs/gow
 *   node download_game.cjs --port gow --file <local game zip> --port-file <local port zip> --out build/inputs/gow
 *
 * Handles: direct HTTP(S) links, Google Drive file links and MEGA links (megadl).
 * Archives (.zip/.rar/.7z/.tar) are extracted and deleted afterwards to free disk space.
 * Writes <out>/input.json with the relative paths of the port folder and the PCSA00126 folder.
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
    stripTopLevel,
    walkFiles,
    sanitizeFilename,
    writeResult,
} = require('./gow_ports_common.cjs');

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

function findGameFolder(searchRoot) {
    if (!fs.existsSync(searchRoot)) return null;
    if (fs.statSync(searchRoot).isFile()) return null;
    const files = walkFiles(searchRoot);
    const low = files.map((f) => path.basename(f).toLowerCase());
    if (!low.includes('eboot.bin')) return null;
    // The folder that holds eboot.bin and the two game PSARC files (exec/gow1_psp2_SCEA.psarc, ...).
    const ebootDirs = [...new Set(files.filter((f) => path.basename(f).toLowerCase() === 'eboot.bin').map((f) => path.dirname(f)))];
    for (const dir of ebootDirs) {
        const inside = files.filter((f) => f.startsWith(dir + path.sep)).map((f) => path.basename(f).toLowerCase());
        const hasGow1 = inside.includes('gow1_psp2_scea.psarc');
        const hasGow2 = inside.includes('gow2_psp2_scea.psarc');
        if (hasGow1 && hasGow2) return dir;
    }
    // fallback: the eboot.bin folder (maybe the psarc names changed in another dump)
    return ebootDirs[0] || null;
}

async function prepareDownload({ explicitUrl, localFile, defaultUrls, outSubdir, nameHintFallback, label, skipWhenEmpty }) {
    const dir = ensureDir(outSubdir);

    if (localFile) {
        const local = path.resolve(String(localFile));
        if (!fs.existsSync(local)) throw new Error(`Local file not found: ${local}`);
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
    const portId = params.port || 'gow';
    const cfg = portConfig(portId);
    const outDir = ensureDir(params.out || path.join('build', 'inputs', portId));

    const resultFile = path.join(outDir, 'input.json');

    // Game link: --url "" (cleared workflow input) or --skip leaves the game out.
    // No --url at all -> use the default link of ports.json.
    const urlArgProvided = Object.prototype.hasOwnProperty.call(params, 'url');
    let gameUrl = typeof params.url === 'string' ? params.url.trim() : urlArgProvided ? '' : null;
    if (!urlArgProvided && !params.file && !params.skip) gameUrl = cfg.downloadUrl || null;
    const skip = !gameUrl && !params.file;

    if (skip) {
        console.log(`⏭️  No game download link given for ${cfg.title}, skipping.`);
        writeResult(resultFile, { port: portId, title: cfg.title, skip: true });
        return;
    }

    console.log(`\n🎮 ${cfg.title}: preparing the port package and your game files`);

    // ---------------------------------------------------------------- 1. port package (release)
    let portUrl = typeof params['port-url'] === 'string' ? params['port-url'].trim() : null;
    if (!portUrl && !params['port-file']) portUrl = cfg.portUrl || null;

    const portPrepared = await prepareDownload({
        explicitUrl: portUrl,
        localFile: params['port-file'],
        defaultUrls: [cfg.portUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'port-download'),
        nameHintFallback: cfg.releaseAsset || 'gow-nx.zip',
        label: 'Port package',
        skipWhenEmpty: false,
    });
    if (!portPrepared.downloaded) throw new Error('The port package link is empty and no local --port-file was given.');

    let portDir;
    if (portPrepared.local) {
        const stat = fs.statSync(portPrepared.downloaded);
        if (stat.isFile() && isArchive(portPrepared.downloaded)) {
            portDir = await extractIfArchive(portPrepared.downloaded, path.join(outDir, 'port'), { flatten: true });
        } else if (stat.isDirectory()) {
            portDir = portPrepared.downloaded;
        } else {
            throw new Error('--port-file must be the port zip (gow-nx.zip) or an extracted folder.');
        }
    } else {
        portDir = await extractIfArchive(portPrepared.downloaded, path.join(outDir, 'port'), { flatten: true });
    }
    // if the zip did not carry gow-nx.nro at its root, look for it one level down
    if (fs.existsSync(portDir) && fs.statSync(portDir).isDirectory()) {
        const nroHit = walkFiles(portDir).find((f) => path.basename(f) === 'gow-nx.nro');
        if (nroHit) portDir = path.dirname(nroHit);
        else throw new Error('The port package did not contain gow-nx.nro (is it the gow-collection-nx release?).');
    }
    console.log(`    ✅ Port package ready: ${path.relative(outDir, portDir)}`);

    // ---------------------------------------------------------------- 2. game files (PCSA00126)
    const gamePrepared = await prepareDownload({
        explicitUrl: gameUrl && params.url !== undefined ? gameUrl : null,
        localFile: params.file,
        defaultUrls: cfg.downloadUrls || [cfg.downloadUrl].filter(Boolean),
        outSubdir: path.join(outDir, 'game-download'),
        nameHintFallback: `${cfg.gameFolder || 'PCSA00126'}.zip`,
        label: 'Game files',
        skipWhenEmpty: false,
    });
    if (!gamePrepared.downloaded) throw new Error('No game files link was given (set game_url or pass --url).');

    const gameStat = fs.statSync(gamePrepared.downloaded);
    let gameSearchRoot = gamePrepared.downloaded;
    if (gameStat.isFile() && isArchive(gamePrepared.downloaded)) {
        // Do NOT flatten: the port expects the folder name PCSA00126 under game/.
        gameSearchRoot = await extractIfArchive(gamePrepared.downloaded, path.join(outDir, 'game'), {
            flatten: false,
            deleteArchive: !gamePrepared.local,
        });
    }

    const gameFolder = findGameFolder(gameSearchRoot);
    if (!gameFolder) {
        throw new Error(
            `No PCSA00126 game folder (eboot.bin + exec/gow1_psp2_SCEA.psarc + exec/gow2_psp2_SCEA.psarc) was found in ${path.basename(gamePrepared.downloaded)}.`
        );
    }
    console.log(`    ✅ Game files ready: ${path.relative(outDir, gameFolder)}`);

    // Clean up leftover download folder so the artifact only has the extracted content.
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
        gameDir: path.relative(outDir, gameFolder).split(path.sep).join('/'),
        gameSize: gameStat.size,
        url: gameUrl || null,
        portUrl: portUrl || null,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
