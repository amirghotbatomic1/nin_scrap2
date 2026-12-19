#!/usr/bin/env node

/**
 * Step 1 of the Shank 1 / Shank 2 Switch port pipeline: fetch the user's own game files.
 *
 * Usage:
 *   node download_game.cjs --port shank1 --url "<download link>" --out build/inputs/shank1
 *   node download_game.cjs --port shank1 --file <local package/zip> --out build/inputs/shank1
 *
 * Handles: direct HTTP(S) links, Google Drive file links (gdown when installed, otherwise the
 * uc?export=download endpoint), MEGA links (megadl). Archives (.zip/.rar/.7z) are extracted.
 * Writes <out>/input.json with the path (relative to <out>) the NX Porting Kit installer wants:
 * a content package file or an extracted folder holding default.xex.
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
    isArchiveName,
    archiveKindByContent,
    extractArchive,
    extractNested,
    stripTopLevel,
    findGameInput,
    sanitizeFilename,
    writeResult,
} = require('./shank_ports_common.cjs');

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

    // Large files: Google answers with an HTML form carrying a confirm token
    const action = (probe.text.match(/<form[^>]*action="([^"]+)"/i) || [])[1];
    const inputs = [...probe.text.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)];
    if (action && inputs.length) {
        const params = new URLSearchParams();
        for (const [, k, v] of inputs) params.append(k, v.replace(/&amp;/g, '&'));
        const dlUrl = `${action.replace(/&amp;/g, '&')}?${params.toString()}`;
        console.log(`    📥 Google Drive confirm token found, downloading...`);
        return (await downloadToFile(dlUrl, target, {
            onProgress: (p) => console.log(`    ⏳ ${p.percent}% (${formatBytes(p.downloaded)})`),
        })).path;
    }

    throw new Error('Google Drive did not return the file (is the link shared with "anyone with the link"?).');
}

async function resolveDownload(url, dir, portCfg) {
    const driveId = googleDriveId(url);
    if (driveId) {
        console.log('    🔗 Google Drive link detected');
        return downloadGoogleDrive(driveId, dir, `${portCfg.title} (${driveId}).zip`);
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

    // Any other host: plain HTTPS download (follows redirects)
    let nameHint = null;
    try {
        const u = new URL(url);
        nameHint = decodeURIComponent(path.basename(u.pathname));
    } catch {
        /* ignore */
    }
    if (!nameHint || !/\.(zip|rar|7z|tar|tgz|gz|bin|xex|nsp|dat|pak)$/i.test(nameHint)) {
        nameHint = `${sanitizeFilename(portCfg.title)}-game-files.bin`;
    }
    const target = path.join(dir, sanitizeFilename(nameHint));
    console.log(`    📥 Downloading to ${target}...`);
    return (await downloadFast(url, target, {
        onProgress: (p) =>
            console.log(`    ⏳ ${p.percent}% [${formatBytes(p.downloaded)} / ${formatBytes(p.total)}]`),
    })).path;
}

async function run() {
    const params = parseArgs();
    const portId = params.port;
    const cfg = portConfig(portId);
    const outDir = params.out || path.join('build', 'inputs', portId);
    ensureDir(outDir);

    const resultFile = path.join(outDir, 'input.json');

    // Without --url / --file the default link of ports.json is used (archive.org), so a run
    // needs no input at all. Pass --skip (or clear the workflow input) to leave a game out.
    let url = typeof params.url === 'string' ? params.url : null;
    if (!url && !params.file && !params.skip) url = cfg.downloadUrl || null;

    if (!url && !params.file) {
        console.log(`⏭️  No download link given for ${cfg.title}, skipping.`);
        writeResult(resultFile, { port: portId, title: cfg.title, skip: true });
        return;
    }
    if (!params.url && !params.file) {
        console.log(`    🔗 Using the default link of ports.json (${cfg.downloadSource || 'archive.org'})`);
    }

    console.log(`\n🎮 ${cfg.title}: preparing your game files`);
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
            const candidate = candidates[i];
            console.log(`    🔗 Source ${i + 1}/${candidates.length}: ${candidate}`);
            try {
                downloaded = await resolveDownload(candidate, outDir, cfg);
            } catch (e) {
                lastError = e;
                console.warn(`    ⚠️ Source ${i + 1} failed: ${e.message}`);
                // clean up the half downloaded file so the next source starts fresh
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

    const stat = fs.statSync(downloaded);
    console.log(`    📦 Got ${path.basename(downloaded)} (${formatBytes(stat.size)})`);
    if (stat.size < 4096) {
        const head = fs.readFileSync(downloaded).toString('utf-8', 0, 300);
        throw new Error(`Downloaded file is too small (${stat.size} bytes). It starts with: ${head.slice(0, 160)}`);
    }
    {
        const head = fs.readFileSync(downloaded).toString('utf-8', 0, 64).trimStart().toLowerCase();
        if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
            throw new Error(
                'The link returned an HTML page instead of the file (a login/quota page, or the link is not a direct download).'
            );
        }
    }

    let searchRoot = downloaded;
    const kind = stat.isFile() ? isArchiveName(downloaded) ? 'name' : archiveKindByContent(downloaded) : null;
    if (stat.isFile() && kind) {
        console.log(`    🗜️  Archive detected (${kind === 'name' ? path.extname(downloaded) : kind})`);
        const extractDir = path.join(outDir, 'extracted');
        console.log(`    🗜️  Extracting archive...`);
        fs.rmSync(extractDir, { recursive: true, force: true });
        extractArchive(downloaded, extractDir);
        stripTopLevel(extractDir);
        console.log(`    🗜️  Looking for archives inside (multi-part RAR sets, zips)...`);
        extractNested(extractDir);
        try {
            fs.unlinkSync(downloaded);
        } catch {
            /* ignore */
        }
        searchRoot = extractDir;
    }

    const gameInput = findGameInput(searchRoot, cfg.gameTitleIds);
    if (!gameInput) {
        throw new Error(
            `No Xbox 360 content package or extracted game (default.xex) was found in ${path.basename(downloaded)}. ` +
                `Shank expects the ${cfg.gameTitleIds.join('/')} content package.`
        );
    }

    const relative = path.relative(outDir, gameInput).split(path.sep).join('/');
    console.log(`    ✅ Game files ready: ${relative}`);
    writeResult(resultFile, {
        port: portId,
        title: cfg.title,
        skip: false,
        input: relative,
        size: stat.size,
        url: url || null,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
