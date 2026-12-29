#!/usr/bin/env node

/**
 * Step 1 of the Grand Theft Auto V (gtav-nx) Switch port pipeline: fetch the user's own game files
 * and build the unpacked gtav-data folder (game/, update/, user/) that gtav-nx's build.sh expects.
 *
 * Usage:
 *   node download_game.cjs --port gtav --out build/inputs/gtav
 *   node download_game.cjs --port gtav --url "<archive.org / Drive / MEGA link>" --out build/inputs/gtav
 *   node download_game.cjs --port gtav --file <local archive/folder> --out build/inputs/gtav
 *
 * Default source: https://archive.org/details/gtav-x360 (GTA V Xbox 360 + TU27 + DLCs, XEX layout).
 * The archive holds the Play disc files (default.xex, *.rpf, sfx/), the Install disc's four STFS
 * part packages (545408A700000000..003), Title Update 27 (tu00000009_00000000) and the DLC packages.
 *
 * What it makes inside <out>/data:
 *   game/    default.xex, default.xexp, common.rpf, xbox360a.rpf, xbox360b.rpf, audio_rel.rpf, sfx/...
 *   update/  update.rpf (Title Update 27, 56,389,632 bytes)
 *   user/0000000000000000/545408A7/00000002/545408A70000000N/partN.rpf (N = 0..3)
 * and <out>/dlc with the DLC packages. Writes <out>/input.json.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    sanitizeFilename,
    whichSync,
    httpGetText,
    downloadFast,
    isArchiveName,
    archiveKindByContent,
    extractArchive,
    extractNested,
    stripTopLevel,
    walkFiles,
    writeResult,
    looksLikeStfs,
    moveDir,
} = require('./gtav_ports_common.cjs');

const SB = 1024 * 1024 * 1024;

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

async function resolveDownload(url, dir, cfg) {
    const driveId = googleDriveId(url);
    if (driveId) {
        if (whichSync('gdown')) {
            const target = path.join(dir, `${sanitizeFilename(cfg.title)} (${driveId}).zip`);
            console.log('    🔗 Google Drive link detected, downloading with gdown...');
            try {
                execSync(`gdown --id "${driveId}" -O "${target}" --fuzzy`, { stdio: 'inherit' });
                if (fs.existsSync(target) && fs.statSync(target).size > 4096) return target;
            } catch (e) {
                console.warn(`    ⚠️ gdown failed: ${e.message}`);
            }
        }
        throw new Error('Google Drive link given but gdown is not installed or failed (pip install gdown).');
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
        nameHint = decodeURIComponent(path.basename(new URL(url).pathname));
    } catch {
        /* ignore */
    }
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|iso)$/i.test(nameHint)) {
        nameHint = `${sanitizeFilename(cfg.title)}-game-files.bin`;
    }
    const target = path.join(dir, sanitizeFilename(nameHint));
    console.log(`    📥 Downloading to ${target}...`);
    return (
        await downloadFast(url, target, {
            onProgress: (p) => console.log(`    ⏳ ${p.percent}% [${formatBytes(p.downloaded)} / ${formatBytes(p.total)}]`),
        })
    ).path;
}

function summarizeBig(files) {
    const total = files.reduce((sum, f) => sum + fs.statSync(f).size, 0);
    return `${files.length} file(s), ${formatBytes(total)}`;
}

async function ensureStfsExtract(cfg, outDir) {
    const dir = ensureDir(path.join(outDir, 'tools'));
    const target = path.join(dir, 'stfs_extract.py');
    if (fs.existsSync(target) && fs.statSync(target).size > 1000) return target;
    console.log('    📥 Fetching stfs_extract.py from gtav-nx...');
    const res = await httpGetText(cfg.stfsExtractUrl, { timeoutMs: 60000 });
    if (res.status !== 200 || !res.text.includes('Stfs')) {
        throw new Error(`Could not fetch stfs_extract.py (HTTP ${res.status})`);
    }
    fs.writeFileSync(target, res.text);
    return target;
}

function pythonCmd() {
    for (const cmd of ['python3', 'python']) {
        if (whichSync(cmd)) return cmd;
    }
    throw new Error('Python 3 is needed to extract the Xbox 360 STFS packages.');
}

function extractStfs(script, pkg, dest) {
    fs.rmSync(dest, { recursive: true, force: true });
    ensureDir(dest);
    execSync(`"${pythonCmd()}" "${script}" "${pkg}" "${dest}"`, { stdio: 'inherit' });
}

function locateParts(searchRoot, cfg) {
    const files = walkFiles(searchRoot);
    const lower = files.map((f) => ({
        f,
        low: path.relative(searchRoot, f).split(path.sep).join('/').toLowerCase(),
        base: path.basename(f).toLowerCase(),
    }));

    // Play disc folder: default.xex next to common.rpf and xbox360a.rpf
    const xex = lower.find((x) => x.base === 'default.xex');
    let playDir = null;
    if (xex) {
        const d = path.dirname(xex.f);
        const inDir = new Set(fs.readdirSync(d).map((n) => n.toLowerCase()));
        if (inDir.has('common.rpf') && inDir.has('xbox360a.rpf')) playDir = d;
    }

    // Install disc packages: 545408A700000000..003
    const install = {};
    for (let i = 0; i < 4; i++) {
        const name = `${cfg.gameTitleIds[0]}0000000${i}`.toLowerCase();
        const hit = lower.find(
            (x) => (x.base === name || x.base.startsWith(`${name}.`)) && looksLikeStfs(x.f)
        );
        if (hit) install[i] = hit.f;
    }

    // Title Update 27 package (tu00000009_00000000); prefer a path that says TU27 / V27
    const tus = lower.filter((x) => x.base === cfg.updateTitleId.toLowerCase() && looksLikeStfs(x.f));
    let tu = tus.find((x) => /tu27|tu27|tuv27|v27/.test(x.low)) || (tus.length === 1 ? tus[0] : null);
    if (!tu && tus.length) tu = tus[0];

    // DLC packages: 40 hex digits + 54 (the Content/.../545408A7/00000002 files)
    const dlc = lower
        .filter((x) => /^[0-9a-f]{40}54$/.test(x.base) && looksLikeStfs(x.f))
        .map((x) => x.f);

    return { playDir, install, tu: tu ? tu.f : null, dlc, xexCount: lower.filter((x) => x.base === 'default.xex').length };
}

async function run() {
    const params = parseArgs();
    const portId = params.port || 'gtav';
    const cfg = portConfig(portId);
    const outDir = path.resolve(params.out || path.join('build', 'inputs', portId));
    ensureDir(outDir);
    const resultFile = path.join(outDir, 'input.json');

    let url = typeof params.url === 'string' ? params.url : null;
    if (!url && !params.file && !params.skip) url = cfg.gameArchiveUrl || cfg.downloadUrl || null;
    if (!url && !params.file) {
        console.log(`⏭️  No download link given for ${cfg.title}, skipping.`);
        writeResult(resultFile, { port: portId, title: cfg.title, skip: true });
        return;
    }

    console.log(`\n🎮 ${cfg.title}: preparing your game files`);

    // Keep a previously assembled data folder when the raw download/extract is still there
    // (the archive is 16+ GB and the build can be run again without downloading it a second time).
    const dataDir = path.join(outDir, 'data');
    const alreadyOk = fs.existsSync(path.join(dataDir, 'game', 'default.xex')) &&
        fs.existsSync(path.join(dataDir, 'update', 'update.rpf')) &&
        fs.existsSync(path.join(dataDir, 'user')) && !params.file && !params.url;
    if (alreadyOk) {
        console.log('    ♻️  data/ is already assembled from a previous run, keeping it.');
        const dlcDirRel = fs.existsSync(path.join(outDir, 'dlc')) ? 'dlc' : null;
        writeResult(resultFile, {
            port: portId,
            title: cfg.title,
            skip: false,
            dataDir: 'data',
            dlcDir: dlcDirRel,
            reused: true,
        });
        return;
    }

    let downloaded = null;
    if (params.file) {
        downloaded = path.resolve(String(params.file));
        if (!fs.existsSync(downloaded)) throw new Error(`Local file not found: ${downloaded}`);
    } else {
        const candidates = [];
        if (typeof params.url === 'string' && params.url) candidates.push(params.url);
        else candidates.push(...(cfg.downloadUrls || [cfg.downloadUrl]).filter(Boolean));
        let lastError = null;
        for (let i = 0; i < candidates.length && !downloaded; i++) {
            console.log(`    🔗 Source ${i + 1}/${candidates.length}: ${candidates[i]}`);
            try {
                downloaded = await resolveDownload(candidates[i], outDir, cfg);
            } catch (e) {
                lastError = e;
                console.warn(`    ⚠️ Source ${i + 1} failed: ${e.message}`);
                for (const f of fs.existsSync(outDir) ? fs.readdirSync(outDir) : []) {
                    const fp = path.join(outDir, f);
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
        if (!downloaded) throw lastError || new Error('No download source worked.');
    }

    // ---------------------------------------------------------------- extract the download
    let searchRoot = downloaded;
    if (fs.statSync(downloaded).isFile()) {
        const size = fs.statSync(downloaded).size;
        const head = fs.readFileSync(downloaded).toString('utf-8', 0, 64).trimStart().toLowerCase();
        if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
            throw new Error('The link returned an HTML page instead of the file (login/quota page or not a direct link).');
        }
        const kind = isArchiveName(downloaded) ? 'name' : archiveKindByContent(downloaded);
        if (kind) {
            console.log(`    📦 Got ${path.basename(downloaded)} (${formatBytes(size)}), extracting...`);
            const extractDir = path.join(outDir, 'extracted');
            fs.rmSync(extractDir, { recursive: true, force: true });
            extractArchive(downloaded, extractDir);
            stripTopLevel(extractDir);
            extractNested(extractDir);
            try {
                fs.unlinkSync(downloaded);
            } catch {
                /* ignore */
            }
            searchRoot = extractDir;
        } else if (size > 20 * SB) {
            throw new Error(`The download is ${formatBytes(size)} but has no archive extension. Pass the archive as .zip/.rar/.7z/.tar.`);
        }
    }

    // ---------------------------------------------------------------- locate the GTA V pieces
    console.log('    🔎 Looking for the Play disc files, Install disc packages, Title Update 27 and DLCs...');
    const parts = locateParts(searchRoot, cfg);
    const missing = [];
    if (!parts.playDir) missing.push('Play disc files (default.xex next to common.rpf and xbox360a.rpf)');
    for (let i = 0; i < 4; i++) if (!parts.install[i]) missing.push(`${cfg.gameTitleIds[0]}0000000${i} (Install disc part ${i})`);
    if (!parts.tu) missing.push(`${cfg.updateTitleId} (Title Update 27)`);
    if (missing.length) {
        throw new Error(
            'The download does not hold the files gtav-nx needs:\n  ' + missing.join('\n  ') +
                '\nUse the archive.org copy of GTA V Xbox 360 + TU27 (https://archive.org/details/gtav-x360) or the two disc ISOs + Title Update 27.'
        );
    }
    console.log(`    ✅ Play disc: ${path.relative(searchRoot, parts.playDir) || '.'}`);
    for (let i = 0; i < 4; i++) console.log(`    ✅ Install part ${i}: ${path.relative(searchRoot, parts.install[i])}`);
    console.log(`    ✅ Title Update 27: ${path.relative(searchRoot, parts.tu)}`);
    if (parts.dlc.length) console.log(`    ✅ DLC packages: ${parts.dlc.length}`);

    // ---------------------------------------------------------------- assemble gtav-data
    fs.rmSync(dataDir, { recursive: true, force: true });
    ensureDir(dataDir);

    console.log('    📁 Placing the Play disc files in data/game/...');
    moveDir(parts.playDir, path.join(dataDir, 'game'));

    const stfs = await ensureStfsExtract(cfg, outDir);
    const workTu = path.join(outDir, '.tu-work');
    console.log('    📁 Extracting Title Update 27 (default.xexp + update.rpf)...');
    extractStfs(stfs, parts.tu, workTu);
    const tuFiles = walkFiles(workTu);
    const xexpHit =
        tuFiles.find((f) => path.basename(f).toLowerCase() === 'default.xexp' && /disc002/i.test(f)) ||
        tuFiles.find((f) => path.basename(f).toLowerCase() === 'default.xexp');
    const rpfHit =
        tuFiles.find((f) => path.basename(f).toLowerCase() === 'update.rpf' && /disc002/i.test(f)) ||
        tuFiles.find((f) => path.basename(f).toLowerCase() === 'update.rpf');
    if (!xexpHit || !rpfHit) {
        throw new Error('Title Update 27 has no default.xexp / update.rpf (is the download the Play disc update?)');
    }
    fs.copyFileSync(xexpHit, path.join(dataDir, 'game', 'default.xexp'));
    ensureDir(path.join(dataDir, 'update'));
    fs.copyFileSync(rpfHit, path.join(dataDir, 'update', 'update.rpf'));
    const rpfSize = fs.statSync(path.join(dataDir, 'update', 'update.rpf')).size;
    if (cfg.updateRpfSize && rpfSize !== cfg.updateRpfSize) {
        throw new Error(`update/update.rpf is ${rpfSize} bytes, Title Update 27's is ${cfg.updateRpfSize}.`);
    }
    fs.rmSync(workTu, { recursive: true, force: true });

    const installed = path.join(dataDir, 'user', '0000000000000000', cfg.gameTitleIds[0], '00000002');
    for (let i = 0; i < 4; i++) {
        const number = `${cfg.gameTitleIds[0]}0000000${i}`;
        console.log(`    📁 Extracting Install part ${i} (${number}/part${i}.rpf)...`);
        const tmp = path.join(outDir, `.part${i}-work`);
        extractStfs(stfs, parts.install[i], tmp);
        const rpf = walkFiles(tmp).find((f) => path.basename(f).toLowerCase() === `part${i}.rpf`);
        if (!rpf) throw new Error(`${number} has no part${i}.rpf inside.`);
        const destDir = ensureDir(path.join(installed, number));
        moveDir(rpf, path.join(destDir, `part${i}.rpf`));
        fs.rmSync(tmp, { recursive: true, force: true });
    }

    // ---------------------------------------------------------------- DLC (optional, raw packages)
    const dlcOut = path.join(outDir, 'dlc');
    fs.rmSync(dlcOut, { recursive: true, force: true });
    let dlcCount = 0;
    if (parts.dlc.length) {
        ensureDir(dlcOut);
        for (const f of parts.dlc) {
            fs.copyFileSync(f, path.join(dlcOut, path.basename(f)));
            dlcCount++;
        }
        console.log(`    📁 Copied ${dlcCount} DLC package(s) to dlc/ (goes to switch/gtav-nx/dlc/).`);
    }

    // ---------------------------------------------------------------- verify
    const required = [
        'game/default.xex',
        'game/default.xexp',
        'game/common.rpf',
        'game/xbox360a.rpf',
        'game/xbox360b.rpf',
        'game/audio_rel.rpf',
        'game/sfx/audio_cs.rpf',
        'game/sfx/audio_misc.rpf',
        'game/sfx/audio_music.rpf',
        'game/sfx/audio_radio.rpf',
        'update/update.rpf',
        ...Array.from({ length: 4 }, (_, i) => `user/0000000000000000/${cfg.gameTitleIds[0]}/00000002/${cfg.gameTitleIds[0]}0000000${i}/part${i}.rpf`),
    ];
    const absent = required.filter((rel) => !fs.existsSync(path.join(dataDir, rel)));
    if (absent.length) throw new Error(`The assembled data folder is incomplete:\n  ${absent.join('\n  ')}`);

    // remove the raw extracted tree to free disk (the assembled data/ is what the build needs)
    if (searchRoot !== downloaded && fs.existsSync(searchRoot)) {
        try {
            fs.rmSync(searchRoot, { recursive: true, force: true });
        } catch {
            /* ignore */
        }
    }

    console.log(`    ✅ Game files ready in data/ (${summarizeBig(walkFiles(dataDir))})`);
    writeResult(resultFile, {
        port: portId,
        title: cfg.title,
        skip: false,
        dataDir: 'data',
        dlcDir: dlcCount ? 'dlc' : null,
        dlcCount,
        url: url || null,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
