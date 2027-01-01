#!/usr/bin/env node

/**
 * Nintendo Switch Games Automated Sync & Upload Pipeline with 2GB RAR Multi-Part Splitting
 * 
 * Flow:
 * 1. Queries website API for pending NSWPedia games in queue (/api/v1/games/queue/pending)
 * 2. Scrapes metadata, cover, screenshots, and direct download mirrors using nswpedia_scraper.cjs
 * 3. Downloads Base Game, Updates, DLCs via high-speed pipeline (aria2 / stream)
 * 4. Validates downloaded file (rejects HTML/403 error pages)
 * 5. Packages & splits into 2GB password-protected parts (.part1.rar, .part2.rar) if > 2GB
 * 6. Uploads all parts to the direct download host (ninten2dl.ir) with structured folders (Nintendo_Switch/<Game_Title>/...)
 * 7. Cleans up local files to preserve runner disk space
 * 8. Sends public host links and part metadata back to website API (/api/v1/games/queue/complete)
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const {
    scrapeGame,
    downloadFile,
    resolveDirectDownloadLink,
    resolveShareZipDirectLink,
    cleanGameTitle,
    cleanDlcDisplayName,
    generateRomFilename,
    formatBytes,
    sanitizeFilename
} = require('./nswpedia_scraper.cjs');

const { uploadFileToHost, isHostUploadEnabled } = require('./host_uploader.cjs');

// Parse CLI flags
const args = process.argv.slice(2);
const params = {};
for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
        const key = args[i].substring(2);
        const val = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true;
        params[key] = val;
    }
}

let rawSiteUrl = (params['api-url'] || process.env.SITE_URL || process.env.APP_URL || '').trim();
if (rawSiteUrl && !rawSiteUrl.startsWith('http://') && !rawSiteUrl.startsWith('https://')) {
    rawSiteUrl = 'https://' + rawSiteUrl;
}
const API_BASE_URL = rawSiteUrl.replace(/\/$/, '');
const SYNC_TOKEN = params['api-token'] || process.env.SYNC_API_TOKEN || '';
const DEST_DIR = params['dest-dir'] || path.join(process.cwd(), 'downloads');
const TARGET_SITE_URL = params['target-site-url'] || params['site-game-url'] || null;
const SINGLE_URL = params['single-url'] || null;
const BATCH_FILE = params['batch-file'] || null;
const BATCH_INPUT = params['batch-games'] || params['batch'] || process.env.BATCH_GAMES || null;
const DIRECT_ROM_URL = params['direct-rom-url'] || params['direct-url'] || null;
const DIRECT_FILE_TYPE = params['file-type'] || 'Base Game';
const DIRECT_BASE_URL = params['direct-base-url'] || null;
const DIRECT_UPDATE_URL = params['direct-update-url'] || null;
const DIRECT_DLC_URL = params['direct-dlc-url'] || null;
const SYSTEM_PLATFORM = params['platform'] || params['system-platform'] || process.env.SYSTEM_PLATFORM || 'Nintendo Switch';
const ZIP_PASSWORD = params['zip-password'] || process.env.ZIP_PASSWORD || '';
const PART_SIZE_MB = parseInt(params['part-size-mb'] || '2048', 10) || 2048; // 2048MB (2 GB) upload parts
const BATCH_LIMIT = parseInt(params['limit'] || '50', 10) || 50;
const FORCE_REUPLOAD = params['force-reupload'] === true || params['force'] === true || process.env.FORCE_REUPLOAD === 'true';
const APPEND_FILES = params['append'] === true || params['append-files'] === true || params['append-files'] === 'true' || process.env.APPEND_FILES === 'true';
const MAX_RUN_MINUTES = parseInt(params['max-time-minutes'] || process.env.MAX_RUN_MINUTES || '180', 10) || 180; // Soft time limit in minutes
const RUN_START_TIME = Date.now();

/**
 * Free bytes available on the filesystem that holds `dir` (null if unknown).
 */
function getFreeBytes(dir) {
    try {
        const st = fs.statfsSync(dir);
        return Number(st.bavail) * Number(st.bsize);
    } catch {
        return null;
    }
}

/**
 * Parse labels like "1.2 GB" or "950 MB" to bytes (null if unreadable).
 */
function parseSizeLabel(label) {
    if (!label) return null;
    const m = String(label).match(/([\d.]+)\s*(TB|GB|MB|KB|B)/i);
    if (!m) return null;
    const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[m[2].toUpperCase()];
    const val = parseFloat(m[1]);
    return Number.isFinite(val) && mult ? Math.ceil(val * mult) : null;
}

/**
 * Remove old leftover temp downloads/archives from previous crashed runs.
 * Only removes files older than `minAgeMs` so active downloads are never touched.
 */
function cleanupLeftoverTempFiles(destDir, minAgeMs = 60 * 60 * 1000) {
    let removed = 0;
    try {
        for (const f of fs.readdirSync(destDir)) {
            const fp = path.join(destDir, f);
            try {
                const st = fs.statSync(fp);
                if (Date.now() - st.mtimeMs < minAgeMs) continue;
                if (st.isDirectory() && /^multipart_/.test(f)) {
                    fs.rmSync(fp, { recursive: true, force: true });
                    removed++;
                } else if (st.isFile() && (/^download_/.test(f) || /\.(rar|7z|zip)(\.\d+)?$/i.test(f) || /\.part\d+\.rar$/i.test(f) || /\.aria2$/.test(f))) {
                    fs.unlinkSync(fp);
                    removed++;
                }
            } catch { }
        }
    } catch { }
    if (removed > 0) {
        console.log(`🧹 Removed ${removed} leftover temp file(s) from previous runs in ${destDir}.`);
    }
}

/**
 * Parse multi-game batch text format into an array of game targets.
 * Supported format per block (separated by --- or ===):
 * PAGE: https://switch-romz.com/rom/...
 * BASE: https://s1.datanodes.to/d/...
 * UPDATE: https://s1.datanodes.to/d/...
 * DLC: https://s1.datanodes.to/d/...
 */
function parseBatchInput(rawText) {
    if (!rawText || typeof rawText !== 'string') return [];

    // Split by block separator (--- or ===)
    // Support separator with or without newlines (e.g. " --- " or "\n---\n")
    const blocks = rawText.split(/\s*(?:---|===)\s*/g);
    const parsedGames = [];

    for (let block of blocks) {
        block = block.trim();
        if (!block) continue;

        // If the block contains PAGE:, BASE:, UPDATE:, DLC:, TARGET_SITE: (or PART1:, BASE_PART1:, etc.) all on one line,
        // normalize them by inserting newlines before each keyword
        let normalizedBlock = block
            .replace(/\s+(PLATFORM|SYSTEM_PLATFORM|TARGET_SITE|SITE_URL|TARGET|PAGE|URL|GAME|SITE|BASE_PART\d+|BASE\d+|PART\d+|BASE|ROM|MAIN|UPDATE_PART\d+|UPDATE\d+|UPD_PART\d+|UPD\d+|UPDATE|UPD|DLC_PART\d+|DLC\d+|DLC|DLCS)\s*[:=]/gi, '\n$1:');

        const lines = normalizedBlock.split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        let pageUrl = null;
        const baseUrls = [];
        const updateUrls = [];
        const dlcUrls = [];
        let targetSiteUrl = null;
        let blockPlatform = null;

        for (const line of lines) {
            const m = line.match(/^([A-Za-z0-9_-]+)\s*[:=]\s*(.+)$/);
            if (m) {
                const key = m[1].toUpperCase();
                let val = m[2].trim();
                // Clean markdown link format e.g. [https://...](https://...)
                const mdMatch = val.match(/\[[^\]]*\]\((https?:\/\/[^\s\)]+)\)/i);
                if (mdMatch) {
                    val = mdMatch[1];
                } else {
                    const urlMatch = val.match(/(https?:\/\/[^\s]+)/i);
                    if (urlMatch) val = urlMatch[1];
                }

                if (key === 'PLATFORM' || key === 'SYSTEM_PLATFORM') {
                    const pVal = val.toLowerCase();
                    if (pVal.includes('switch 2') || pVal.includes('switch2') || pVal.includes('سوییچ ۲') || pVal.includes('سوییچ 2')) {
                        blockPlatform = 'Nintendo Switch 2';
                    } else if (pVal.includes('homebrew') || pVal.includes('هوم')) {
                        blockPlatform = 'Homebrew';
                    } else {
                        blockPlatform = 'Nintendo Switch';
                    }
                } else if (key === 'TARGET_SITE' || key === 'SITE_URL' || key === 'TARGET') {
                    targetSiteUrl = val;
                } else if (key === 'PAGE' || key === 'URL' || key === 'GAME' || key === 'SITE') {
                    pageUrl = val;
                } else if (key === 'BASE' || key === 'ROM' || key === 'MAIN' || /^BASE_?PART\d+$/.test(key) || /^BASE\d+$/.test(key) || /^PART\d+$/.test(key)) {
                    baseUrls.push(val);
                } else if (key === 'UPDATE' || key === 'UPD' || /^UPDATE_?PART\d+$/.test(key) || /^UPDATE\d+$/.test(key) || /^UPD_?PART\d+$/.test(key) || /^UPD\d+$/.test(key)) {
                    updateUrls.push(val);
                } else if (key === 'DLC' || key === 'DLCS' || /^DLC_?PART\d+$/.test(key) || /^DLC\d+$/.test(key)) {
                    dlcUrls.push(val);
                }
            } else {
                // If line contains a standalone URL
                const urlMatch = line.match(/(https?:\/\/[^\s]+)/i);
                if (urlMatch) {
                    const detectedUrl = urlMatch[1];
                    if (!pageUrl) {
                        pageUrl = detectedUrl;
                    } else if (baseUrls.length === 0) {
                        baseUrls.push(detectedUrl);
                    } else if (updateUrls.length === 0) {
                        updateUrls.push(detectedUrl);
                    } else if (dlcUrls.length === 0) {
                        dlcUrls.push(detectedUrl);
                    }
                }
            }
        }

        if (pageUrl || targetSiteUrl) {
            parsedGames.push({
                id: 0,
                nswpedia_url: pageUrl || targetSiteUrl,
                system_platform: blockPlatform || SYSTEM_PLATFORM,
                direct_base_url: baseUrls[0] || null,
                direct_base_parts: baseUrls.length > 1 ? baseUrls : null,
                direct_update_url: updateUrls[0] || null,
                direct_update_parts: updateUrls.length > 1 ? updateUrls : null,
                direct_dlc_url: dlcUrls[0] || null,
                direct_dlc_parts: dlcUrls.length > 1 ? dlcUrls : null,
                target_site_url: targetSiteUrl || TARGET_SITE_URL,
            });
        }
    }

    return parsedGames;
}

/**
 * Package and split file into 2GB password-protected parts if file exceeds 2GB (PART_SIZE_MB)
 * Returns array of part file objects: [{ path, name, partNumber, totalParts, size, format }]
 */
/**
 * Recursively compute the total size of a directory (for package payloads)
 */
function getDirSize(dirPath) {
    let total = 0;
    const walk = (dir) => {
        for (const f of fs.readdirSync(dir)) {
            const fp = path.join(dir, f);
            const st = fs.statSync(fp);
            if (st.isDirectory()) walk(fp);
            else total += st.size;
        }
    };
    walk(dirPath);
    return total;
}

function createProtectedParts(sourceFilePath, destDir, baseName, password = ZIP_PASSWORD, splitSizeMb = PART_SIZE_MB) {
    if (!fs.existsSync(sourceFilePath)) {
        throw new Error(`Source file not found: ${sourceFilePath}`);
    }

    const srcStats = fs.statSync(sourceFilePath);
    const isDirSource = srcStats.isDirectory();
    const totalSize = isDirSource ? getDirSize(sourceFilePath) : srcStats.size;
    const splitSizeBytes = splitSizeMb * 1024 * 1024;
    const cleanBaseName = sanitizeFilename(baseName.replace(/\.(rar|zip|7z|nsp|xci)$/i, ''));

    let hasRar = false;
    try { execSync('which rar', { stdio: 'ignore' }); hasRar = true; } catch { }
    if (!hasRar) {
        // RAR output is required. Do not silently upload a 7z/zip archive instead.
        throw new Error('rar tool is not installed on this machine. Install it (e.g. sudo apt-get install -y rar) so the package is compressed as RAR.');
    }

    const parts = [];

    const cleanupBaseParts = () => {
        try {
            for (const f of fs.readdirSync(destDir)) {
                if (f.startsWith(`${cleanBaseName}.`) && /\.(rar|7z|zip|\d+)$/i.test(f)) {
                    try { fs.unlinkSync(path.join(destDir, f)); } catch { }
                }
            }
        } catch { }
    };

    const runRarWithCwd = (rarArgs, label, opts = {}) => {
        const res = spawnSync('rar', rarArgs, { encoding: 'utf8', ...opts });
        if (res.error) { cleanupBaseParts(); throw new Error(`rar failed (${label}): ${res.error.message}`); }
        if (res.status !== 0) {
            const detail = [String(res.stderr || ''), String(res.stdout || '')]
                .join('\n').split('\n').map(l => l.trim()).filter(Boolean).slice(-4).join(' | ');
            cleanupBaseParts();
            throw new Error(`rar failed (${label}) with code ${res.status}${detail ? `: ${detail}` : ''}`);
        }
    };

    // Clean up any previous parts with same prefix
    const existingFiles = fs.readdirSync(destDir).filter(f => f.startsWith(`${cleanBaseName}.`));
    for (const ef of existingFiles) {
        try { fs.unlinkSync(path.join(destDir, ef)); } catch { }
    }

    // -ep1 excludes the base path, so archive root = file/folder contents
    const sourceArg = sourceFilePath;
    const rarOptions = {};
    const passArg = password ? `-p${password}` : '-p-';

    // Check if multi-part splitting is needed (> 2000MB)
    if (totalSize > splitSizeBytes) {
        console.log(`    📦 File size (${formatBytes(totalSize)}) exceeds ${splitSizeMb}MB -> Splitting into ${splitSizeMb}MB RAR parts (.part1.rar, .part2.rar)...`);

        // Standard RAR multi-volume format (.part1.rar, .part2.rar, etc.)
        // -m0 (Store mode, zero compression delay) + -p (password) + -ep1 (exclude paths) + -rr3p (3% recovery record) -y (assume yes)
        const outputBase = path.join(destDir, `${cleanBaseName}.rar`);
        runRarWithCwd(['a', `-v${splitSizeMb}m`, '-m0', '-rr3p', passArg, '-ep1', '-y', outputBase, sourceArg], 'split rar', rarOptions);

        const createdFiles = fs.readdirSync(destDir)
            .filter(f => f.startsWith(`${cleanBaseName}.part`) && f.endsWith('.rar'))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

        if (createdFiles.length > 0) {
            const totalParts = createdFiles.length;
            for (let idx = 0; idx < createdFiles.length; idx++) {
                const partFile = createdFiles[idx];
                const partPath = path.join(destDir, partFile);
                const partStats = fs.statSync(partPath);
                parts.push({
                    path: partPath,
                    name: partFile,
                    partNumber: idx + 1,
                    totalParts: totalParts,
                    size: partStats.size,
                    format: 'RAR'
                });
            }
        } else if (fs.existsSync(outputBase)) {
            const outStats = fs.statSync(outputBase);
            parts.push({
                path: outputBase,
                name: path.basename(outputBase),
                partNumber: 1,
                totalParts: 1,
                size: outStats.size,
                format: 'RAR'
            });
        } else {
            throw new Error('rar finished but no RAR part file was created.');
        }
    } else {
        // Single part archive (under 2GB) -> RAR
        const outputRar = path.join(destDir, `${cleanBaseName}.rar`);
        runRarWithCwd(['a', '-m0', '-rr3p', passArg, '-ep1', '-y', outputRar, sourceArg], 'single rar', rarOptions);
        if (!fs.existsSync(outputRar)) {
            throw new Error('rar finished but no RAR file was created.');
        }
        const outStats = fs.statSync(outputRar);
        parts.push({
            path: outputRar,
            name: path.basename(outputRar),
            partNumber: 1,
            totalParts: 1,
            size: outStats.size,
            format: 'RAR'
        });
    }

    // Verify archive integrity before returning parts
    try {
        verifyArchiveParts(parts, password);
    } catch (verifyErr) {
        console.error(`    ❌ Archive integrity verification failed: ${verifyErr.message}`);
        // Clean up broken parts
        for (const p of parts) {
            try { if (fs.existsSync(p.path)) fs.unlinkSync(p.path); } catch { }
        }
        throw verifyErr;
    }

    return parts;
}

/**
 * Test integrity of created archive parts using rar t, 7z t, or unzip -t
 */
function verifyArchiveParts(parts, password = ZIP_PASSWORD) {
    if (!parts || parts.length === 0) {
        throw new Error('No archive parts generated to verify.');
    }

    const firstPart = parts[0];
    console.log(`    🔍 Verifying archive integrity before upload (${firstPart.format} format, ${parts.length} part(s))...`);

    const format = firstPart.format;
    const firstPath = firstPart.path;

    if (format === 'RAR') {
        try {
            // Test archive from first part (RAR traverses through all subsequent parts .part2.rar, etc.)
            // -y (assume yes) and remove -idq to catch stderr if test fails
            const passArg = password ? `-p"${password}"` : '-p-';
            const cmd = `rar t ${passArg} -y "${firstPath}"`;
            execSync(cmd, { stdio: 'pipe' });
            console.log(`    ✅ RAR archive integrity test PASSED (${parts.length} part(s) verified end-to-end).`);
        } catch (err) {
            const stderrMsg = err.stderr ? err.stderr.toString('utf-8') : err.message;
            throw new Error(`RAR archive integrity check failed for ${firstPart.name}: ${stderrMsg}`);
        }
    } else if (format === '7Z') {
        try {
            const passArg = password ? `-p"${password}"` : '';
            const cmd = `7z t ${passArg} -y "${firstPath}"`.trim();
            execSync(cmd, { stdio: 'pipe' });
            console.log(`    ✅ 7Z archive integrity test PASSED (${parts.length} part(s) verified end-to-end).`);
        } catch (err) {
            const stderrMsg = err.stderr ? err.stderr.toString('utf-8') : err.message;
            throw new Error(`7Z archive integrity check failed for ${firstPart.name}: ${stderrMsg}`);
        }
    } else if (format === 'ZIP') {
        try {
            let hasUnzip = false;
            try { execSync('which unzip', { stdio: 'ignore' }); hasUnzip = true; } catch { }
            const passArg = password ? (hasUnzip ? `-P "${password}"` : `-p"${password}"`) : '';
            const testCmd = hasUnzip
                ? `unzip -t ${passArg} "${firstPath}"`.trim()
                : `7z t ${passArg} -y "${firstPath}"`.trim();
            execSync(testCmd, { stdio: 'pipe' });
            console.log(`    ✅ ZIP archive integrity test PASSED.`);
        } catch (err) {
            const stderrMsg = err.stderr ? err.stderr.toString('utf-8') : err.message;
            throw new Error(`ZIP archive integrity check failed for ${firstPart.name}: ${stderrMsg}`);
        }
    }
}

/**
 * Generic JSON HTTP Request helper
 */
function apiRequest(endpoint, method = 'GET', data = null) {
    return new Promise((resolve, reject) => {
        const urlStr = `${API_BASE_URL}${endpoint}`;
        const parsedUrl = new URL(urlStr);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;

        let payload = null;
        if (data !== null && data !== undefined) {
            if (Buffer.isBuffer(data)) {
                payload = data;
            } else if (typeof data === 'string') {
                payload = Buffer.from(data, 'utf-8');
            } else {
                payload = Buffer.from(JSON.stringify(data), 'utf-8');
            }
        }

        const headers = {
            'User-Agent': 'Games-Sync-Worker/2.0',
            'Accept': 'application/json',
            'X-SYNC-TOKEN': SYNC_TOKEN,
            'Authorization': `Bearer ${SYNC_TOKEN}`
        };

        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }

        const req = protocol.request({
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: method,
            headers: headers
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                    } else {
                        reject(new Error(`API HTTP ${res.statusCode}: ${parsed.message || body}`));
                    }
                } catch (e) {
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(body);
                    } else {
                        reject(new Error(`API HTTP ${res.statusCode}: ${body}`));
                    }
                }
            });
        });

        req.on('error', reject);
        if (payload) {
            req.write(payload);
        }
        req.end();
    });
}

/**
 * Detect file format via Magic Bytes header inspection
 */
function inspectFileMagicBytes(filePath) {
    if (!fs.existsSync(filePath)) return { type: 'unknown', description: 'File does not exist' };

    try {
        const buf = Buffer.alloc(1024);
        const fd = fs.openSync(filePath, 'r');
        const bytesRead = fs.readSync(fd, buf, 0, 1024, 0);
        fs.closeSync(fd);

        if (bytesRead < 16) return { type: 'corrupt', description: 'File too small' };

        // 1. Check NSP / NSZ / NUP (PFS0 Header at 0x00: 'PFS0' -> 0x50 0x46 0x53 0x30)
        if (buf[0] === 0x50 && buf[1] === 0x46 && buf[2] === 0x53 && buf[3] === 0x30) {
            return { type: 'NSP', description: 'Nintendo Switch PFS0 Container (NSP/NSZ/NUP)' };
        }

        // 2. Check XCI (HEAD Magic at 0x100: 'HEAD' -> 0x48 0x45 0x41 0x44)
        if (bytesRead >= 0x104 && buf[0x100] === 0x48 && buf[0x101] === 0x45 && buf[0x102] === 0x41 && buf[0x103] === 0x44) {
            return { type: 'XCI', description: 'Nintendo Switch Game Card Image (XCI/XCZ)' };
        }

        // 3. Check RAR Archive ('Rar!' -> 0x52 0x61 0x72 0x21)
        if (buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) {
            return { type: 'RAR', description: 'RAR Compressed Archive' };
        }

        // 4. Check 7Z Archive ('7z¼¯' -> 0x37 0x7A 0xBC 0xAF)
        if (buf[0] === 0x37 && buf[1] === 0x7A && buf[2] === 0xBC && buf[3] === 0xAF) {
            return { type: '7Z', description: '7-Zip Compressed Archive' };
        }

        // 5. Check ZIP Archive ('PK\x03\x04' -> 0x50 0x4B 0x03 0x04)
        if (buf[0] === 0x50 && buf[1] === 0x4B && buf[2] === 0x03 && buf[3] === 0x04) {
            return { type: 'ZIP', description: 'ZIP Compressed Archive' };
        }

        // 6. Check HTML Error Page
        const headerStr = buf.toString('utf-8', 0, bytesRead).toLowerCase();
        if (headerStr.includes('<html') || headerStr.includes('<!doctype html') || headerStr.includes('403 forbidden') || headerStr.includes('access denied')) {
            return { type: 'HTML', description: 'HTML Error Page' };
        }

        return { type: 'UNKNOWN', description: `Unknown File Format (Header: ${buf.slice(0, 8).toString('hex')})` };
    } catch (e) {
        return { type: 'error', description: `Read error: ${e.message}` };
    }
}

/**
 * Ensures the downloaded file is a valid raw Switch ROM (.nsp/.xci/.nsz/.nup).
 * If the downloaded file is an archive (.rar, .7z, .zip), it automatically extracts
 * the inner ROM file and returns the path to the extracted .nsp/.xci/.nup file.
 *
 * Homebrew mode (isHomebrew = true): the downloaded archive is extracted COMPLETELY
 * (all files & folders, structure preserved, nested archives included) and the whole
 * extracted directory is returned for repacking with the user's password.
 */
function processAndValidateRomFile(filePath, destDir, isSwitch2 = false, isHomebrew = false) {
    let magic = inspectFileMagicBytes(filePath);
    console.log(`    🔍 File format detection: ${magic.description} (${magic.type})`);

    if (magic.type === 'HTML') {
        throw new Error('Downloaded file is an HTML error page from storage server.');
    }

    // ------------------------------------------------------------------
    // Homebrew platform: keep ALL files & folders, full structure.
    // If the download is an archive -> extract everything and return the
    // whole extracted directory so it gets repacked with the user password.
    // ------------------------------------------------------------------
    if (isHomebrew) {
        const isArchive = magic.type === 'RAR' || magic.type === '7Z' || magic.type === 'ZIP';

        if (!isArchive) {
            console.log(`    🍺 Homebrew platform: file is not an archive, passing it through as-is for repacking.`);
            return filePath;
        }

        console.log(`    🍺 Homebrew platform: extracting the FULL archive (all files & folders)...`);

        const hbExtractDir = path.join(destDir, `extract_hb_${Date.now()}`);
        fs.mkdirSync(hbExtractDir, { recursive: true });

        // Multi-extractor fallback chain. p7zip on Ubuntu (16.02) lacks support for some
        // ZIP compression methods (e.g. Deflate64 -> "ERROR: Unsupported Method"),
        // but Info-ZIP `unzip` handles them.
        const isZipFile = (p) => /\.zip$/i.test(p);

        const extractArchive = (archivePath, outDir) => {
            const errors = [];
            // 1) 7z (best general-purpose extractor)
            try {
                execSync(`7z x -y -o"${outDir}" "${archivePath}"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`7z: ${String(e.message).split('\n')[0]}`);
            }
            // 2) unzip for ZIP files (supports Deflate64 & legacy compression methods)
            if (isZipFile(archivePath)) {
                try {
                    execSync(`unzip -o "${archivePath}" -d "${outDir}"`, { stdio: 'pipe' });
                    console.log(`    🛠️ Extracted with unzip (7z reported unsupported method).`);
                    return;
                } catch (e) {
                    errors.push(`unzip: ${String(e.message).split('\n')[0]}`);
                }
            }
            // 3) rar / unrar
            try {
                execSync(`rar x -o+ -y "${archivePath}" "${outDir}/"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`rar: ${String(e.message).split('\n')[0]}`);
            }
            try {
                execSync(`unrar x -o+ -y "${archivePath}" "${outDir}/"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`unrar: ${String(e.message).split('\n')[0]}`);
            }
            throw new Error(`All extractors failed: ${errors.join(' | ')}`);
        };

        // Encrypted variant: tries password with every available extractor
        const extractEncrypted = (archivePath, outDir) => {
            const errors = [];
            if (isZipFile(archivePath)) {
                try {
                    execSync(`unzip -o -P "${ZIP_PASSWORD}" "${archivePath}" -d "${outDir}"`, { stdio: 'pipe' });
                    return;
                } catch (e) {
                    errors.push(`unzip -P: ${String(e.message).split('\n')[0]}`);
                }
            }
            try {
                execSync(`7z x -y -p"${ZIP_PASSWORD}" -o"${outDir}" "${archivePath}"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`7z -p: ${String(e.message).split('\n')[0]}`);
            }
            try {
                execSync(`rar x -p"${ZIP_PASSWORD}" -o+ -y "${archivePath}" "${outDir}/"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`rar -p: ${String(e.message).split('\n')[0]}`);
            }
            try {
                execSync(`unrar x -p"${ZIP_PASSWORD}" -o+ -y "${archivePath}" "${outDir}/"`, { stdio: 'pipe' });
                return;
            } catch (e) {
                errors.push(`unrar -p: ${String(e.message).split('\n')[0]}`);
            }
            throw new Error(`All password-protected extractors failed: ${errors.join(' | ')}`);
        };

        try {
            extractArchive(filePath, hbExtractDir);
        } catch (hbErr) {
            if (ZIP_PASSWORD) {
                console.log(`    🔐 Plain extraction failed, retrying with password '${ZIP_PASSWORD}'...`);
                extractEncrypted(filePath, hbExtractDir);
            } else {
                throw new Error(`Failed to extract Homebrew archive: ${hbErr.message}`);
            }
        }

        // NOTE: Nested archives inside folders (e.g. media/Livery.zip) are intentionally
        // LEFT COMPRESSED — only the downloaded source archive (first level) is extracted.

        // Flatten a single wrapper folder so repacking puts contents at archive root
        let finalDir = hbExtractDir;
        const topLevel = fs.readdirSync(finalDir);
        if (topLevel.length === 1 && fs.statSync(path.join(finalDir, topLevel[0])).isDirectory()) {
            finalDir = path.join(finalDir, topLevel[0]);
        }

        const hbTotalSize = getDirSize(finalDir);
        console.log(`    ✅ Homebrew package extracted: all files & folders kept (${formatBytes(hbTotalSize)} total).`);
        console.log(`    📂 Extracted to: ${finalDir}`);

        // Remove original source archive file
        try { fs.unlinkSync(filePath); } catch { }

        return finalDir;
    }

    // If it's already a valid NSP, XCI or NUP, return it directly.
    // Archives (RAR/7Z/ZIP) must fall through to extraction, also on Switch 2.
    if (magic.type === 'NSP' || magic.type === 'XCI' || (isSwitch2 && /\.(nup|nsp|xci)$/i.test(filePath))) {
        console.log(`    ✅ Verified valid Nintendo Switch ROM (${magic.type}).`);
        return filePath;
    }

    // If it's a compressed archive (RAR, 7Z, ZIP), extract the inner ROM
    if (magic.type === 'RAR' || magic.type === '7Z' || magic.type === 'ZIP') {
        console.log(`    📦 Source download is a compressed ${magic.type} archive. Extracting inner Nintendo Switch ROM...`);

        const extractSubDir = path.join(destDir, `extract_${Date.now()}`);
        fs.mkdirSync(extractSubDir, { recursive: true });

        let extracted = false;
        try {
            if (magic.type === 'RAR') {
                let hasRar = false;
                try { execSync('which rar || which unrar', { stdio: 'ignore' }); hasRar = true; } catch { }
                if (hasRar) {
                    const tryRar = (extra) => {
                        try { execSync(`rar x ${extra} -o+ -y "${filePath}" "${extractSubDir}/"`, { stdio: 'pipe' }); return true; } catch { }
                        try { execSync(`unrar x ${extra} -o+ -y "${filePath}" "${extractSubDir}/"`, { stdio: 'pipe' }); return true; } catch { }
                        return false;
                    };
                    if (tryRar('') || (ZIP_PASSWORD && tryRar(`-p"${ZIP_PASSWORD}"`))) {
                        extracted = true;
                    } else {
                        throw new Error('rar/unrar could not extract the archive (also tried the password).');
                    }
                } else {
                    execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                    extracted = true;
                }
            } else if (magic.type === '7Z') {
                execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                extracted = true;
            } else if (magic.type === 'ZIP') {
                try {
                    execSync(`unzip -o "${filePath}" -d "${extractSubDir}"`, { stdio: 'pipe' });
                    extracted = true;
                } catch {
                    execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                    extracted = true;
                }
            }
        } catch (extErr) {
            // Try fallback 7z for any archive format
            try {
                execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                extracted = true;
            } catch (fallbackErr) {
                throw new Error(`Failed to extract source ${magic.type} archive: ${extErr.message}`);
            }
        }

        // Recursively find extracted ROM files (.nsp, .xci, .nsz, .xcz, .nup)
        const findRomFiles = (dir) => {
            let results = [];
            const list = fs.readdirSync(dir);
            for (const f of list) {
                const fullPath = path.join(dir, f);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    results = results.concat(findRomFiles(fullPath));
                } else if (/\.(nsp|xci|nsz|xcz|nup)$/i.test(f) || stat.size > 30 * 1024 * 1024) {
                    results.push(fullPath);
                }
            }
            return results;
        };

        // Handle nested archives if needed (e.g. RAR inside RAR or ZIP inside RAR)
        let currentExtractDir = extractSubDir;
        let extractedRomPath = null;
        let extractedMagic = null;

        for (let depth = 0; depth < 3; depth++) {
            const candidates = findRomFiles(currentExtractDir);
            if (candidates.length === 0) {
                throw new Error(`Archive extracted successfully but no ROM or archive file was found inside.`);
            }

            // Prioritize genuine ROM extensions (.nup, .nsp, .xci, .nsz, .xcz) over arbitrary internal game assets (e.g. .blarc.zs)
            const romExtCandidates = candidates.filter(f => /\.(nsp|xci|nsz|xcz|nup)$/i.test(f));
            const candidatePool = romExtCandidates.length > 0 ? romExtCandidates : candidates;

            // Pick largest candidate file in prioritized pool
            candidatePool.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
            const candidatePath = candidatePool[0];
            const candidateMagic = inspectFileMagicBytes(candidatePath);

            if (candidateMagic.type === 'NSP' || candidateMagic.type === 'XCI') {
                extractedRomPath = candidatePath;
                extractedMagic = candidateMagic;

                // Detect multi-file PORT/BACKPORT packages (e.g. NXBrew "[Nintendo Switch PORT]" releases):
                // a tiny NSP/XCI stub (port forwarder) + several GB of companion game data files that
                // MUST ship together. In that case keep the whole extracted package for repacking
                // instead of uploading the useless NSP stub alone.
                const payloadFiles = [];
                const walkAll = (dir) => {
                    for (const f of fs.readdirSync(dir)) {
                        const fp = path.join(dir, f);
                        const st = fs.statSync(fp);
                        if (st.isDirectory()) walkAll(fp);
                        else payloadFiles.push({ path: fp, size: st.size });
                    }
                };
                walkAll(currentExtractDir);
                const totalExtractedBytes = payloadFiles.reduce((s, f) => s + f.size, 0);
                const romBytes = fs.statSync(extractedRomPath).size;
                const otherLargeFiles = payloadFiles.filter(f => f.path !== extractedRomPath && f.size > 30 * 1024 * 1024);

                if (romBytes < 50 * 1024 * 1024 && totalExtractedBytes > 100 * 1024 * 1024 && otherLargeFiles.length > 0) {
                    console.log(`    🧩 Multi-file PORT/BACKPORT package detected: NSP/XCI stub (${formatBytes(romBytes)}) + ${otherLargeFiles.length} data file(s) (${formatBytes(totalExtractedBytes)} total).`);
                    console.log(`    🧩 Keeping the WHOLE extracted package (NSP + game data) for repacking.`);
                    extractedRomPath = currentExtractDir; // directory payload
                    extractedMagic = { type: 'PACKAGE', description: `Multi-file Switch PORT/BACKPORT package (${formatBytes(totalExtractedBytes)})` };
                }
                break;
            }

            // If it's a Switch 2 platform or has .nup extension, accept it without requiring Switch 1 PFS0/HEAD magic
            if (isSwitch2 || /\.nup$/i.test(candidatePath)) {
                console.log(`    🎮 Recognized Switch 2 ROM format: "${path.basename(candidatePath)}" (${candidateMagic.description})`);
                extractedRomPath = candidatePath;
                extractedMagic = { type: 'NUP', description: 'Nintendo Switch 2 ROM Package (NUP)' };
                break;
            }

            // If the extracted candidate is itself another compressed archive (nested RAR/ZIP/7Z)
            if (candidateMagic.type === 'RAR' || candidateMagic.type === '7Z' || candidateMagic.type === 'ZIP') {
                console.log(`    📦 Found nested ${candidateMagic.type} archive: "${path.basename(candidatePath)}". Extracting next layer...`);
                const nextSubDir = path.join(destDir, `extract_nested_${Date.now()}_${depth}`);
                fs.mkdirSync(nextSubDir, { recursive: true });

                try {
                    execSync(`7z x -y -o"${nextSubDir}" "${candidatePath}"`, { stdio: 'pipe' });
                } catch {
                    try {
                        execSync(`unrar x -o+ -y "${candidatePath}" "${nextSubDir}/"`, { stdio: 'pipe' });
                    } catch (unrarErr) {
                        throw new Error(`Failed to extract nested archive: ${unrarErr.message}`);
                    }
                }

                try { fs.unlinkSync(candidatePath); } catch { }
                currentExtractDir = nextSubDir;
                continue;
            }

            throw new Error(`Extracted file (${path.basename(candidatePath)}) is not a valid Nintendo Switch ROM (${candidateMagic.description}). Signature check failed.`);
        }

        if (!extractedRomPath) {
            throw new Error(`Could not find a valid Nintendo Switch ROM after extracting archive.`);
        }

        if (extractedMagic.type === 'PACKAGE') {
            console.log(`    ✅ Extracted full PORT package ready for repacking: ${extractedMagic.description}`);
        } else {
            console.log(`    ✅ Extracted inner ROM: "${path.basename(extractedRomPath)}" (${formatBytes(fs.statSync(extractedRomPath).size)}) [${extractedMagic.type}]`);
        }

        // Remove original source archive file
        try { fs.unlinkSync(filePath); } catch { }

        return extractedRomPath;
    }

    // Switch 2 or NUP standalone fallback
    if (isSwitch2 || /\.nup$/i.test(filePath)) {
        return filePath;
    }

    throw new Error(`Downloaded file is invalid or unreadable: ${magic.description}`);
}

/**
 * Validate that downloaded file is a real game file and not an HTML error / 403 page
 */
function validateDownloadedRom(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`Downloaded file does not exist: ${filePath}`);
    }

    const stats = fs.statSync(filePath);
    if (stats.size < 100) { // Less than 100 bytes
        // Check if it is HTML
        const magic = inspectFileMagicBytes(filePath);
        if (magic.type === 'HTML') {
            throw new Error(`File is an HTML error page (${formatBytes(stats.size)}), not a valid ROM. Server returned 403 Forbidden or link expired.`);
        }
        throw new Error(`Downloaded file is suspiciously small (${formatBytes(stats.size)}). Expected valid file (> 100 B).`);
    }
}

/**
 * High-speed ROM file downloader (Aria2 preferred, fallback to stream)
 */
async function downloadRomFile(url, destPath) {
    let hasAria2 = false;
    try {
        execSync('which aria2c', { stdio: 'ignore' });
        hasAria2 = true;
    } catch { }

    if (hasAria2) {
        console.log(`    ⚡ Downloading via Aria2 Accelerator: ${url}`);
        const destDir = path.dirname(destPath);
        const destFile = path.basename(destPath);
        const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
        // Drop proxy env vars: aria2 rejects common proxy formats (e.g. all_proxy=socks5h://...)
        // and the server downloads directly without a proxy.
        const ariaEnv = { ...process.env };
        for (const key of ['all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'ftp_proxy', 'FTP_PROXY']) {
            delete ariaEnv[key];
        }
        // Capture both stdout and stderr: aria2 prints its real error to stdout.
        const runAria = (connections) => spawnSync('aria2c', [
            '-c', '-x', String(connections), '-s', String(connections), '-j', '1', '-k', '1M',
            '--min-split-size=1M', `--max-connection-per-server=${connections}`,
            '--connect-timeout=30', '--timeout=60', '--max-tries=3',
            '--disk-cache=64M', '--check-certificate=false',
            `--user-agent=${userAgent}`, '--header=Accept: */*',
            '--header=Referer: https://nswpedia.com/',
            '--retry-wait=3', '--file-allocation=none',
            '--auto-file-renaming=false', '--allow-overwrite=true',
            `--dir=${destDir}`, `--out=${destFile}`, url,
        ], { stdio: ['ignore', 'pipe', 'pipe'], env: ariaEnv, encoding: 'utf8' });

        const describeAriaFailure = (res) => {
            const lines = `${res.stdout || ''}\n${res.stderr || ''}`
                .split('\n').map(l => l.trim())
                .filter(l => l && !/^(Status Legend|\*+$|\(ERR\)|aria2 will resume|If there are any errors|[|+=-]+|gid\s*[|]|\|.*\|.*\|)/i.test(l));
            const errors = lines.filter(l => /error|exception|refused|resolve|timeout|failed|forbidden|not found|status/i.test(l));
            const tail = (errors.length ? errors : lines).slice(-3).join(' | ');
            return res.error
                ? `aria2c could not start: ${res.error.message}`
                : `aria2c exited with code ${res.status}${tail ? `: ${tail}` : ''}`;
        };

        let ariaRes = runAria(16);
        if (ariaRes.error || ariaRes.status !== 0) {
            const firstErr = describeAriaFailure(ariaRes);
            console.warn(`    ⚠️ Aria2 with 16 connections failed (${firstErr}). Retrying with 4 connections...`);
            ariaRes = runAria(4);
            if (ariaRes.error || ariaRes.status !== 0) {
                const secondErr = describeAriaFailure(ariaRes);
                console.warn(`    ⚠️ Aria2 failed (${secondErr}). Falling back to Node.js stream download (resumes partial file)...`);
                // Remove aria2 control file; keep partial data so Node stream can resume it.
                try { if (fs.existsSync(`${destPath}.aria2`)) fs.unlinkSync(`${destPath}.aria2`); } catch { }
            }
        }
        if (!ariaRes.error && ariaRes.status === 0) {
            validateDownloadedRom(destPath);
            const stats = fs.statSync(destPath);
            return {
                destPath,
                totalBytes: stats.size
            };
        }
    } else {
        console.log(`    📥 Downloading via Node.js Stream Pipeline: ${url}`);
    }

    const dlRes = await downloadFile(url, destPath, {
        maxAttempts: 8,
        onProgress: (p) => {
            process.stdout.write(`\r⏳ Downloading: ${p.percentage.toFixed(1)}% [${formatBytes(p.downloadedBytes)} / ${formatBytes(p.totalBytes)}] @ ${formatBytes(p.speedBytesPerSec)}/s`);
        }
    });
    console.log('');
    validateDownloadedRom(destPath);
    return dlRes;
}

function cleanFolderName(title) {
    return (title || 'Game')
        .replace(/[^a-zA-Z0-9_\- ]/g, '')
        .trim()
        .replace(/\s+/g, '_');
}

/**
 * Main Runner Loop
 */
async function run() {
    console.log('===============================================================');
    console.log('🚀 Nintendo Switch Games Sync & Auto-Uploader Pipeline');
    console.log(`📦 Multi-Part Splitting (RAR): ${PART_SIZE_MB} MB (2 GB) parts`);
    console.log('===============================================================');
    console.log(`🌐 Target Website API: ${API_BASE_URL}`);
    if (APPEND_FILES) {
        console.log('➕ Append mode: new file(s) will be added to the game, existing files are kept.');
    }

    if (!isHostUploadEnabled()) {
        console.error('❌ Error: Missing HOST_UPLOAD_URL or HOST_UPLOAD_TOKEN environment variable.');
        process.exit(1);
    }

    if (!fs.existsSync(DEST_DIR)) {
        fs.mkdirSync(DEST_DIR, { recursive: true });
    }

    cleanupLeftoverTempFiles(DEST_DIR);
    const initialFree = getFreeBytes(DEST_DIR);
    if (initialFree != null) {
        console.log(`💾 Free disk space in ${DEST_DIR}: ${formatBytes(initialFree)}`);
    }

    // 1. Get Pending Items from API (or use batch or single URL)
    let queueItems = [];
    if (BATCH_FILE && fs.existsSync(BATCH_FILE)) {
        try {
            const fileContent = fs.readFileSync(BATCH_FILE, 'utf8');
            queueItems = parseBatchInput(fileContent);
            console.log(`📑 Loaded ${queueItems.length} game(s) from batch file: ${BATCH_FILE}`);
        } catch (fErr) {
            console.error(`❌ Failed to read batch file: ${fErr.message}`);
        }
    } else if (BATCH_INPUT) {
        queueItems = parseBatchInput(BATCH_INPUT);
        console.log(`📑 Loaded ${queueItems.length} game(s) from batch input.`);
    }

    if (queueItems.length === 0 && (SINGLE_URL || TARGET_SITE_URL)) {
        queueItems = [{
            id: 0,
            nswpedia_url: SINGLE_URL || TARGET_SITE_URL,
            target_site_url: TARGET_SITE_URL,
            system_platform: SYSTEM_PLATFORM,
            direct_base_url: DIRECT_BASE_URL,
            direct_update_url: DIRECT_UPDATE_URL,
            direct_dlc_url: DIRECT_DLC_URL,
            direct_rom_url: DIRECT_ROM_URL,
        }];
    } else if (queueItems.length === 0) {
        console.log(`📡 Checking website API for pending games to download (up to ${BATCH_LIMIT})...`);
        try {
            const res = await apiRequest(`/api/v1/games/queue/pending?limit=${BATCH_LIMIT}`);
            queueItems = res.data || [];
        } catch (err) {
            console.error(`❌ Failed to connect to API: ${err.message}`);
            process.exit(1);
        }
    }

    if (queueItems.length === 0) {
        console.log('✅ No pending games in queue to download. Everything is up to date!');
        process.exit(0);
    }

    console.log(`✨ Found ${queueItems.length} game(s) to process.\n`);

    // 2. Upload target is the FTP/host upload API
    console.log(`☁️ Upload target: ${process.env.HOST_UPLOAD_URL}`);

    for (const item of queueItems) {
        console.log('---------------------------------------------------------------');
        console.log(`🎮 Processing Game [Queue #${item.id}]: ${item.nswpedia_url}`);

        // Notify API start
        if (item.id > 0) {
            try {
                await apiRequest('/api/v1/games/queue/start', 'POST', { queue_id: item.id });
                console.log(`📌 Marked queue item #${item.id} as processing.`);
            } catch (err) {
                console.warn(`⚠️ Warning: Could not mark start in API: ${err.message}`);
            }
        }

        try {
            let gameData = null;
            const siteUrlToCheck = item.target_site_url || (item.nswpedia_url && item.nswpedia_url.includes(new URL(API_BASE_URL).hostname) ? item.nswpedia_url : null);
            const isExternalScrapeUrl = item.nswpedia_url && !item.nswpedia_url.includes(new URL(API_BASE_URL).hostname) && (item.nswpedia_url.includes('switch-romz') || item.nswpedia_url.includes('nswpedia') || item.nswpedia_url.includes('nsvault') || item.nswpedia_url.includes('nswvault') || item.nswpedia_url.includes('nintendo-roms'));

            if (!isExternalScrapeUrl && siteUrlToCheck) {
                console.log(`🌐 Fetching existing game details from site API: ${siteUrlToCheck}...`);
                try {
                    const infoRes = await apiRequest(`/api/v1/games/queue/game-info?url=${encodeURIComponent(siteUrlToCheck)}`);
                    if (infoRes && infoRes.data) {
                        const g = infoRes.data;
                        gameData = {
                            title: g.title,
                            titleId: g.title_id || null,
                            requiredFirmware: g.required_firmware || null,
                            format: g.format || 'NSP',
                            cover_image: g.cover_image || null,
                            banner_image: g.banner_image || null,
                            developer: g.developer || null,
                            publisher: g.publisher || null,
                            releaseDate: g.release_date || null,
                            screenshots: [],
                            downloads: []
                        };
                        console.log(`    ✅ Found game in site: "${gameData.title}" (ID: ${g.id})`);
                    }
                } catch (fetchErr) {
                    console.warn(`    ⚠️ Could not fetch from /api/v1/games/queue/game-info: ${fetchErr.message}`);
                }
            }

            if (!gameData && isExternalScrapeUrl) {
                // 3. Scrape NSWPedia Game Page
                console.log(`🔍 Scraping game page and resolving direct ROM mirrors...`);
                let scrapeError = null;
                for (let attempt = 1; attempt <= 3; attempt++) {
                    try {
                        gameData = await scrapeGame(item.nswpedia_url, { resolveMirrors: true });
                        break;
                    } catch (err) {
                        scrapeError = err;
                        if (attempt < 3) {
                            console.log(`⚠️ Scrape attempt ${attempt} failed: ${err.message}. Retrying in 5s...`);
                            await new Promise(r => setTimeout(r, 5000));
                        }
                    }
                }
                if (!gameData) {
                    throw scrapeError || new Error(`Failed to scrape game page after 3 attempts.`);
                }
            }

            if (!gameData) {
                // Fallback minimal gameData derived from URL slug
                const fallbackSlug = (siteUrlToCheck || item.nswpedia_url || 'Nintendo Switch Game').split('/').filter(Boolean).pop();
                const cleanName = fallbackSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                gameData = {
                    title: cleanName,
                    titleId: null,
                    requiredFirmware: null,
                    format: 'NSP',
                    cover_image: null,
                    banner_image: null,
                    developer: 'Nintendo',
                    publisher: 'Nintendo',
                    releaseDate: null,
                    screenshots: [],
                    downloads: []
                };
            }

            console.log(`\n📋 Extracted Game Details:`);
            console.log(`    Title:     ${gameData.title}`);
            console.log(`    Title ID:  ${gameData.titleId || 'N/A'}`);
            console.log(`    Firmware:  ${gameData.requiredFirmware || 'N/A'}`);
            console.log(`    Cover:     ${gameData.cover ? 'Found' : 'None'}`);
            console.log(`    Screens:   ${gameData.screenshots.length} screenshot(s) found`);
            console.log(`    Mirrors:   ${gameData.downloads.length} mirror link(s) found\n`);

            // Check for per-item direct URLs or global flags
            const itemBaseUrl = item.direct_base_url || DIRECT_BASE_URL;
            const itemBaseParts = item.direct_base_parts || null;
            const itemUpdateUrl = item.direct_update_url || DIRECT_UPDATE_URL;
            const itemUpdateParts = item.direct_update_parts || null;
            const itemDlcUrl = item.direct_dlc_url || DIRECT_DLC_URL;
            const itemDlcParts = item.direct_dlc_parts || null;
            const itemRomUrl = item.direct_rom_url || DIRECT_ROM_URL;

            // 4. Select candidate download files & collect all available mirrors
            // If user provided direct resolved ROM links (Base, Update, DLC)
            const manualItems = [];
            if (itemBaseParts && itemBaseParts.length > 1) {
                console.log(`    ⚡ [MANUAL BASE MULTI-PART] Using ${itemBaseParts.length} provided Base Game part URLs`);
                manualItems.push({
                    name: `${gameData.title} Base Game`,
                    server: 'Manual Direct Link (Multi-Part)',
                    type: 'Base Game',
                    version: 'v1.0.0',
                    size: 'Base Game',
                    format: 'NSP',
                    directUrl: itemBaseParts[0],
                    parts: itemBaseParts,
                    mirrors: [{
                        directUrl: itemBaseParts[0],
                        parts: itemBaseParts,
                        server: 'Manual Direct Link (Multi-Part)',
                        name: `${gameData.title} Base Game`,
                        type: 'Base Game'
                    }]
                });
            } else if (itemBaseUrl) {
                console.log(`    ⚡ [MANUAL BASE LINK] Using provided Base Game direct URL: ${itemBaseUrl}`);
                manualItems.push({
                    name: `${gameData.title} Base Game`,
                    server: 'Manual Direct Link',
                    type: 'Base Game',
                    version: 'v1.0.0',
                    size: 'Base Game',
                    format: 'NSP',
                    directUrl: itemBaseUrl,
                    mirrors: [{
                        directUrl: itemBaseUrl,
                        server: 'Manual Direct Link',
                        name: `${gameData.title} Base Game`,
                        type: 'Base Game'
                    }]
                });
            }

            if (itemUpdateParts && itemUpdateParts.length > 1) {
                console.log(`    ⚡ [MANUAL UPDATE MULTI-PART] Using ${itemUpdateParts.length} provided Update part URLs`);
                manualItems.push({
                    name: `${gameData.title} Update`,
                    server: 'Manual Direct Link (Multi-Part)',
                    type: 'Update',
                    version: gameData.version || 'Update',
                    size: 'Update',
                    format: 'NSP',
                    directUrl: itemUpdateParts[0],
                    parts: itemUpdateParts,
                    mirrors: [{
                        directUrl: itemUpdateParts[0],
                        parts: itemUpdateParts,
                        server: 'Manual Direct Link (Multi-Part)',
                        name: `${gameData.title} Update`,
                        type: 'Update'
                    }]
                });
            } else if (itemUpdateUrl) {
                console.log(`    ⚡ [MANUAL UPDATE LINK] Using provided Update direct URL: ${itemUpdateUrl}`);
                manualItems.push({
                    name: `${gameData.title} Update`,
                    server: 'Manual Direct Link',
                    type: 'Update',
                    version: gameData.version || 'Update',
                    size: 'Update',
                    format: 'NSP',
                    directUrl: itemUpdateUrl,
                    mirrors: [{
                        directUrl: itemUpdateUrl,
                        server: 'Manual Direct Link',
                        name: `${gameData.title} Update`,
                        type: 'Update'
                    }]
                });
            }

            if (itemDlcParts && itemDlcParts.length > 1) {
                console.log(`    ⚡ [MANUAL DLC MULTI-PART] Using ${itemDlcParts.length} provided DLC part URLs`);
                manualItems.push({
                    name: `${gameData.title} DLC Pack`,
                    server: 'Manual Direct Link (Multi-Part)',
                    type: 'DLC',
                    version: 'DLC',
                    size: 'DLC',
                    format: 'NSP',
                    directUrl: itemDlcParts[0],
                    parts: itemDlcParts,
                    mirrors: [{
                        directUrl: itemDlcParts[0],
                        parts: itemDlcParts,
                        server: 'Manual Direct Link (Multi-Part)',
                        name: `${gameData.title} DLC Pack`,
                        type: 'DLC'
                    }]
                });
            } else if (itemDlcUrl) {
                console.log(`    ⚡ [MANUAL DLC LINK] Using provided DLC direct URL: ${itemDlcUrl}`);
                manualItems.push({
                    name: `${gameData.title} DLC Pack`,
                    server: 'Manual Direct Link',
                    type: 'DLC',
                    version: 'DLC',
                    size: 'DLC',
                    format: 'NSP',
                    directUrl: itemDlcUrl,
                    mirrors: [{
                        directUrl: itemDlcUrl,
                        server: 'Manual Direct Link',
                        name: `${gameData.title} DLC Pack`,
                        type: 'DLC'
                    }]
                });
            }

            if (itemRomUrl && manualItems.length === 0) {
                console.log(`    ⚡ [MANUAL DIRECT LINK] Using provided direct download URL: ${itemRomUrl}`);
                manualItems.push({
                    name: `${gameData.title} ${DIRECT_FILE_TYPE}`,
                    server: 'Manual Direct Link',
                    type: DIRECT_FILE_TYPE,
                    version: gameData.version || 'v1.0.0',
                    size: gameData.file_size || 'Unknown',
                    format: 'NSP',
                    directUrl: itemRomUrl,
                    mirrors: [{
                        directUrl: itemRomUrl,
                        server: 'Manual Direct Link',
                        name: `${gameData.title} ${DIRECT_FILE_TYPE}`,
                        type: DIRECT_FILE_TYPE
                    }]
                });
            }

            /**
             * Check if a direct download URL is expired or close to expiration (AWS S3 / Cloudflare R2 Presigned URL)
             */
            function isDirectUrlExpired(url, bufferSeconds = 300) {
                if (!url || typeof url !== 'string') return true;
                try {
                    const u = new URL(url);
                    const amzDate = u.searchParams.get('X-Amz-Date');
                    const amzExpires = parseInt(u.searchParams.get('X-Amz-Expires') || '0', 10);
                    if (amzDate && amzExpires > 0) {
                        // amzDate format: YYYYMMDDTHHMMSSZ (e.g. 20261001T201305Z)
                        const year = parseInt(amzDate.substring(0, 4), 10);
                        const month = parseInt(amzDate.substring(4, 6), 10) - 1;
                        const day = parseInt(amzDate.substring(6, 8), 10);
                        const hours = parseInt(amzDate.substring(9, 11), 10);
                        const mins = parseInt(amzDate.substring(11, 13), 10);
                        const secs = parseInt(amzDate.substring(13, 15), 10);
                        const signedTimeMs = Date.UTC(year, month, day, hours, mins, secs);
                        const expireTimeMs = signedTimeMs + (amzExpires * 1000);
                        const now = Date.now();
                        return now >= (expireTimeMs - bufferSeconds * 1000);
                    }
                } catch { }
                return false;
            }

            function getMirrorScore(url) {
                if (!url) return -999;
                const u = url.toLowerCase();
                if (u.includes('nswpediax.site') || u.includes('invalid') || u.includes('placeholder')) return -100;
                if (u.includes('dlsitex.online')) return 110;
                if (u.includes('share.248916b01b1deb581bfed0113d9b482d.r2.cloudflarestorage.com') || u.includes('r2.cloudflarestorage.com')) return 105;
                if (u.includes('share.zip')) return 102;
                if (u.includes('vikingfile.com')) return 100;
                if (u.includes('1fichier.com')) return 85;
                if (u.includes('send.now')) return 60; // NSWVault host - Cloudflare protected page
                if (u.includes('rapidgator')) return 55; // NSWVault host - needs free-slot countdown
                if (u.includes('mediafire.com')) return 80;
                if (u.includes('megaup.net')) return 75;
                if (u.includes('gofile.io')) return 70;
                if (u.includes('datanodes.to')) return 50; // Datanodes free web requires browser countdown
                if (u.includes('filekeeper.net')) return 45; // NXBrew host - JS driven download page
                if (u.includes('rushupload.com')) return 40;
                if (u.includes('multiup.')) return 30;
                return 10;
            }

            if (manualItems.length > 0) {
                gameData.downloads = manualItems;
            }

            const availableDownloads = gameData.downloads.filter(d => d.directUrl && !d.directUrl.includes('placeholder'));

            const groupedFiles = new Map();

            for (const mirror of availableDownloads) {
                const dlcSuffix = mirror.type === 'DLC' ? cleanDlcDisplayName(mirror.name, gameData.title) : '';
                const uniqueKey = `${mirror.type}_${mirror.version || 'v0'}_${dlcSuffix || mirror.name.toLowerCase()}`;
                if (!groupedFiles.has(uniqueKey)) {
                    groupedFiles.set(uniqueKey, {
                        ...mirror,
                        mirrors: [mirror]
                    });
                } else {
                    groupedFiles.get(uniqueKey).mirrors.push(mirror);
                }
            }

            const selectedFiles = Array.from(groupedFiles.values()).map(item => {
                // Sort mirrors: best host first, dead hosts last
                item.mirrors.sort((a, b) => getMirrorScore(b.directUrl) - getMirrorScore(a.directUrl));
                item.directUrl = item.mirrors[0].directUrl;
                return item;
            });

            if (selectedFiles.length === 0) {
                throw new Error('No downloadable direct ROM links found on the game page. Tip: If this site uses DataNodes or captcha, use --direct-rom-url with the final link after 1 click in browser.');
            }

            console.log(`📦 Selected ${selectedFiles.length} file(s) for download & host upload.`);
            for (const sf of selectedFiles) {
                console.log(`    - ${sf.name} [${sf.type}]: ${sf.mirrors.length} mirror(s) available`);
            }

            const uploadedFiles = [];
            const currentPlatform = item.system_platform || SYSTEM_PLATFORM || 'Nintendo Switch';
            let platformFolder = 'Nintendo_Switch';
            if (currentPlatform === 'Nintendo Switch 2') {
                platformFolder = 'Nintendo_Switch_2';
            } else if (currentPlatform === 'Homebrew') {
                platformFolder = 'Homebrew';
            }

            const gameFolderName = `${platformFolder}/${cleanFolderName(gameData.title)}`;

            for (let i = 0; i < selectedFiles.length; i++) {
                const fileItem = selectedFiles[i];
                console.log(`\n---------------------------------------------------------------`);
                console.log(`[${i + 1}/${selectedFiles.length}] 📥 Processing: ${fileItem.name} (${fileItem.size || 'Size N/A'})`);
                console.log(`    Type:    ${fileItem.type} | Format: ${fileItem.format || 'NSP'}`);
                console.log(`    Mirrors: ${fileItem.mirrors.length} candidate mirror(s)`);

                const baseRarName = generateRomFilename(gameData.title, fileItem, '.rar');
                const cleanBaseName = baseRarName.replace(/\.(rar|zip|7z)$/i, '');
                const subFolder = fileItem.type === 'Base Game' ? 'Base_Game' : (fileItem.type === 'Update' ? 'Updates' : 'DLC');
                const targetUploadFolder = `${gameFolderName}/${subFolder}`;

                let fileSuccess = false;
                let lastFileError = null;

                for (let fileAttempt = 1; fileAttempt <= 3; fileAttempt++) {
                    try {
                        if (fileAttempt > 1) {
                            console.log(`\n    🔄 [Retry ${fileAttempt}/3] Retrying file: ${fileItem.name}...`);
                            await new Promise(r => setTimeout(r, 4000));
                        }

                        console.log(`    ☁️ Upload folder: "${targetUploadFolder}" (FTP/host)`);

                        // The host upload API reuses an existing file when name + size match
                        const existingCloudFile = null;

                        let fileTypeKey = 'base_game';
                        if (fileItem.type === 'Update') fileTypeKey = 'update';
                        else if (fileItem.type === 'DLC') fileTypeKey = 'dlc';

                        let baseDisplayTitle = `${cleanGameTitle(gameData.title).replace(/_/g, ' ')}`;
                        if (fileItem.type === 'Base Game') {
                            baseDisplayTitle += ' - نسخه اصلی بازی';
                        } else if (fileItem.type === 'Update') {
                            const ver = fileItem.version && fileItem.version !== 'Update' ? ` ${fileItem.version}` : '';
                            baseDisplayTitle += ` - آپدیت${ver}`.trim();
                        } else if (fileItem.type === 'DLC') {
                            const dlcName = cleanDlcDisplayName(fileItem.name, gameData.title);
                            if (dlcName && dlcName.length > 1 && !/^(base game|update)$/i.test(dlcName)) {
                                baseDisplayTitle += ` - بسته الحاقی (${dlcName})`;
                            } else {
                                baseDisplayTitle += ' - بسته الحاقی (DLC)';
                            }
                        }

                        if (existingCloudFile) {
                            if (!existingCloudFile.public_url || !existingCloudFile.public_url.startsWith('http')) {
                                throw new Error(`Existing cloud file "${existingCloudFile.name}" has invalid/empty public URL!`);
                            }
                            console.log(`    ⚡ [CACHE HIT] Reusing existing cloud file without re-downloading: ${existingCloudFile.public_url}`);
                            uploadedFiles.push({
                                file_type: fileTypeKey,
                                title: existingCloudFile.name,
                                display_title: baseDisplayTitle,
                                version: fileItem.version || 'v1.0.0',
                                file_size: formatBytes(existingCloudFile.size),
                                file_format: existingCloudFile.name.endsWith('.rar') ? 'RAR' : (existingCloudFile.name.endsWith('.7z') ? '7Z' : 'ZIP'),
                                password: ZIP_PASSWORD,
                                part_number: 1,
                                total_parts: 1,
                                server_name: 'سرور اختصاصی مستقیم (FTP)',
                                download_url: existingCloudFile.public_url,
                                folder_path: targetUploadFolder,
                            });
                            fileSuccess = true;
                            break;
                        } else {
                            // Step A: Download file from candidate mirrors (with automatic fallback)
                            let dlResult = null;
                            let lastDlError = null;
                            let downloadedFilePath = null;
                            let multiPartTempDir = null;

                            const tempExt = fileItem.format ? `.${fileItem.format.toLowerCase()}` : '.nsp';
                            const tempDownloadName = `download_${Date.now()}_${cleanFolderName(gameData.title)}${tempExt}`;
                            const tempLocalFilePath = path.join(DEST_DIR, tempDownloadName);

                            // Disk preflight: the download plus the RAR parts must fit at the same time.
                            {
                                const expectedBytes = parseSizeLabel(fileItem.size);
                                const free = getFreeBytes(DEST_DIR);
                                if (expectedBytes && free != null) {
                                    const needed = Math.ceil(expectedBytes * 2.15);
                                    if (free < needed) {
                                        throw new Error(`Not enough free disk space in ${DEST_DIR}: need about ${formatBytes(needed)} (download + RAR parts), only ${formatBytes(free)} free. Free space in ${DEST_DIR} and run again.`);
                                    }
                                }
                            }

                            for (let mIdx = 0; mIdx < fileItem.mirrors.length; mIdx++) {
                                const currentMirror = fileItem.mirrors[mIdx];

                                // Multi-part download handling
                                if (currentMirror.parts && currentMirror.parts.length > 1) {
                                    const partsTempDir = path.join(DEST_DIR, `multipart_${Date.now()}`);
                                    fs.mkdirSync(partsTempDir, { recursive: true });
                                    const downloadedPartPaths = [];
                                    let totalMultiBytes = 0;

                                    console.log(`    📦 [Mirror ${mIdx + 1}/${fileItem.mirrors.length}] Downloading ${currentMirror.parts.length} parts into ${partsTempDir}...`);
                                    try {
                                        for (let pIdx = 0; pIdx < currentMirror.parts.length; pIdx++) {
                                            let partUrl = currentMirror.parts[pIdx];
                                            if (partUrl && partUrl.includes('share.zip/file/')) {
                                                try {
                                                    console.log(`    🔐 Resolving share.zip Captcha for part ${pIdx + 1}/${currentMirror.parts.length}...`);
                                                    const resolved = await resolveShareZipDirectLink(partUrl);
                                                    if (resolved) partUrl = resolved;
                                                } catch (szErr) {
                                                    console.warn(`    ⚠️ Failed to solve share.zip captcha for part ${pIdx + 1}: ${szErr.message}`);
                                                }
                                            }

                                            let partFileName = '';
                                            try {
                                                partFileName = decodeURIComponent(new URL(partUrl).pathname.split('/').pop() || '');
                                            } catch { }
                                            if (!partFileName || !/\.(rar|zip|7z|r\d{2}|\d{3})$/i.test(partFileName)) {
                                                partFileName = `archive.part${pIdx + 1}.rar`;
                                            }
                                            if (pIdx > 0) {
                                                console.log(`    ⏳ Waiting 5s before downloading next part to avoid rate-limit (429)...`);
                                                await new Promise(r => setTimeout(r, 5000));
                                            }
                                            const partLocalPath = path.join(partsTempDir, partFileName);
                                            console.log(`    📥 Downloading Part ${pIdx + 1}/${currentMirror.parts.length}: ${partFileName}`);
                                            let partRes = null;
                                            let partErr = null;
                                            for (let partAttempt = 1; partAttempt <= 3; partAttempt++) {
                                                try {
                                                    partRes = await downloadRomFile(partUrl, partLocalPath);
                                                    partErr = null;
                                                    break;
                                                } catch (e) {
                                                    partErr = e;
                                                    if (partAttempt < 3) {
                                                        const waitSec = partAttempt * 15;
                                                        console.warn(`    ⚠️ Part ${pIdx + 1} failed (attempt ${partAttempt}/3): ${e.message}. Retrying in ${waitSec}s...`);
                                                        await new Promise(r => setTimeout(r, waitSec * 1000));
                                                    }
                                                }
                                            }
                                            if (partErr) throw partErr;
                                            totalMultiBytes += partRes.totalBytes;
                                            downloadedPartPaths.push(partLocalPath);
                                            console.log(`\n    ✅ Part ${pIdx + 1}/${currentMirror.parts.length} downloaded (${formatBytes(partRes.totalBytes)})`);
                                        }
                                        dlResult = { totalBytes: totalMultiBytes };
                                        downloadedFilePath = downloadedPartPaths[0];
                                        multiPartTempDir = partsTempDir;
                                        break;
                                    } catch (multiErr) {
                                        lastDlError = multiErr;
                                        console.warn(`\n    ⚠️ Multi-part download failed on mirror ${mIdx + 1}: ${multiErr.message}`);
                                        try { fs.rmSync(partsTempDir, { recursive: true, force: true }); } catch { }
                                        continue;
                                    }
                                }

                                let sourceUrl = currentMirror.directUrl;

                                // Check if the direct presigned URL has expired while previous parts were uploading
                                const expired = isDirectUrlExpired(sourceUrl, 180);
                                if (expired && currentMirror.intermediateUrl) {
                                    console.log(`    ⏳ Direct URL for mirror ${mIdx + 1} has expired or will expire shortly. Resolving fresh direct download link...`);
                                    try {
                                        const freshDirect = await resolveDirectDownloadLink(currentMirror.intermediateUrl, {
                                            referer: gameData.downloadPageUrl || item.nswpedia_url
                                        });
                                        if (freshDirect) {
                                            sourceUrl = freshDirect;
                                            currentMirror.directUrl = freshDirect;
                                            console.log(`    ✨ Successfully refreshed direct mirror link.`);
                                        }
                                    } catch (freshErr) {
                                        console.warn(`    ⚠️ Failed to refresh direct link from intermediate URL: ${freshErr.message}`);
                                    }
                                }

                                // If sourceUrl is a share.zip page link, automatically resolve captcha to direct storage URL
                                if (sourceUrl && sourceUrl.includes('share.zip/file/')) {
                                    try {
                                        console.log(`    🔐 Resolving share.zip Captcha for mirror ${mIdx + 1}...`);
                                        const resolved = await resolveShareZipDirectLink(sourceUrl);
                                        if (resolved) {
                                            sourceUrl = resolved;
                                        }
                                    } catch (szErr) {
                                        console.warn(`    ⚠️ Failed to solve share.zip captcha for mirror ${mIdx + 1}: ${szErr.message}`);
                                    }
                                }

                                console.log(`    📥 [Mirror ${mIdx + 1}/${fileItem.mirrors.length}] Trying source: ${sourceUrl} (${currentMirror.server || 'Direct'})`);
                                console.log(`    Saving temporary download to: ${tempLocalFilePath}`);

                                try {
                                    dlResult = await downloadRomFile(sourceUrl, tempLocalFilePath);
                                    console.log(`\n    ✅ Downloaded successfully from Mirror ${mIdx + 1}: ${formatBytes(dlResult.totalBytes)}`);

                                    // Validate downloaded file header & magic bytes immediately
                                    console.log(`    🔍 Inspecting file header & magic bytes...`);
                                    const isSwitch2Game = currentPlatform === 'Nintendo Switch 2';
                                    const isHomebrewGame = currentPlatform === 'Homebrew';
                                    const validRomPath = processAndValidateRomFile(tempLocalFilePath, DEST_DIR, isSwitch2Game, isHomebrewGame);
                                    downloadedFilePath = validRomPath;
                                    break;
                                } catch (dlErr) {
                                    lastDlError = dlErr;
                                    console.warn(`\n    ⚠️ Mirror ${mIdx + 1} failed: ${dlErr.message}`);
                                    if (fs.existsSync(tempLocalFilePath)) {
                                        try { fs.unlinkSync(tempLocalFilePath); } catch { }
                                    }

                                    // If failed with 403 or abort, try to re-resolve intermediate URL once more
                                    if (currentMirror.intermediateUrl && !expired) {
                                        console.log(`    🔄 Attempting to re-resolve fresh direct link after download failure...`);
                                        try {
                                            const freshDirect = await resolveDirectDownloadLink(currentMirror.intermediateUrl, {
                                                referer: gameData.downloadPageUrl || item.nswpedia_url
                                            });
                                            if (freshDirect && freshDirect !== sourceUrl) {
                                                sourceUrl = freshDirect;
                                                currentMirror.directUrl = freshDirect;
                                                console.log(`    📥 Retrying mirror ${mIdx + 1} with freshly resolved direct URL...`);
                                                dlResult = await downloadRomFile(sourceUrl, tempLocalFilePath);
                                                console.log(`\n    ✅ Downloaded successfully on retry from Mirror ${mIdx + 1}: ${formatBytes(dlResult.totalBytes)}`);

                                                // Validate on retry as well
                                                console.log(`    🔍 Inspecting file header & magic bytes...`);
                                                const isSwitch2Game = currentPlatform === 'Nintendo Switch 2';
                                                const isHomebrewGame = currentPlatform === 'Homebrew';
                                                const validRomPath = processAndValidateRomFile(tempLocalFilePath, DEST_DIR, isSwitch2Game, isHomebrewGame);
                                                downloadedFilePath = validRomPath;
                                                break;
                                            }
                                        } catch (retryErr) {
                                            console.warn(`    ⚠️ Re-resolve retry failed: ${retryErr.message}`);
                                            if (fs.existsSync(tempLocalFilePath)) {
                                                try { fs.unlinkSync(tempLocalFilePath); } catch { }
                                            }
                                        }
                                    }

                                    if (mIdx < fileItem.mirrors.length - 1) {
                                        console.log(`    🔄 Falling back to mirror ${mIdx + 2}/${fileItem.mirrors.length}...`);
                                    }
                                }
                            }

                            if (!dlResult || !downloadedFilePath) {
                                throw lastDlError || new Error(`All ${fileItem.mirrors.length} mirror(s) failed for file: ${fileItem.name}`);
                            }

                            let validRomPath = downloadedFilePath;
                            let multiPartDirToClean = null;
                            if (multiPartTempDir && fs.existsSync(multiPartTempDir)) {
                                const isSwitch2Game = currentPlatform === 'Nintendo Switch 2';
                                const isHomebrewGame = currentPlatform === 'Homebrew';
                                validRomPath = processAndValidateRomFile(downloadedFilePath, DEST_DIR, isSwitch2Game, isHomebrewGame);
                                // Clean the multi-part folder only after packaging (see finally below),
                                // because the parts may still be the source when no extraction happened.
                                multiPartDirToClean = multiPartTempDir;
                            }

                            // Step C: Package & split into RAR parts (.part1.rar, .part2.rar)
                            console.log(`    🔒 Packaging clean ROM into RAR format with password '${ZIP_PASSWORD}'...`);
                            let generatedParts;
                            try {
                                generatedParts = createProtectedParts(validRomPath, DEST_DIR, baseRarName, ZIP_PASSWORD, PART_SIZE_MB);
                            } finally {
                                // Always remove the downloaded/extracted source, also when RAR fails, to keep disk space free.
                                if (fs.existsSync(validRomPath)) {
                                    try { fs.rmSync(validRomPath, { recursive: true, force: true }); } catch { }
                                }
                                if (multiPartDirToClean && fs.existsSync(multiPartDirToClean)) {
                                    try { fs.rmSync(multiPartDirToClean, { recursive: true, force: true }); } catch { }
                                }
                            }
                            console.log(`    📦 Generated ${generatedParts.length} part(s).`);

                            // Step C: Upload all parts to the FTP/host upload API
                            for (let pIdx = 0; pIdx < generatedParts.length; pIdx++) {
                                const part = generatedParts[pIdx];
                                console.log(`    ☁️ Uploading Part ${part.partNumber}/${part.totalParts}: "${part.name}" (${formatBytes(part.size)})...`);

                                const partUploadResult = await uploadFileToHost(part.path, targetUploadFolder, {
                                    name: part.name,
                                });

                                if (!partUploadResult || !partUploadResult.public_url || !partUploadResult.public_url.startsWith('http')) {
                                    throw new Error(`Failed to obtain a valid public download link for part: ${part.name}`);
                                }

                                console.log(`    🎉 Part ${part.partNumber} Uploaded! Public Link: ${partUploadResult.public_url}`);

                                let partTitle = baseDisplayTitle;
                                if (part.totalParts > 1) {
                                    partTitle += ` (پارت ${part.partNumber} از ${part.totalParts})`;
                                }

                                uploadedFiles.push({
                                    file_type: fileTypeKey,
                                    title: part.name,
                                    file_name: part.name,
                                    display_title: partTitle,
                                    version: fileItem.version || 'v1.0.0',
                                    file_size: formatBytes(partUploadResult.size),
                                    file_format: part.format || 'RAR',
                                    password: ZIP_PASSWORD,
                                    part_number: part.partNumber,
                                    total_parts: part.totalParts,
                                    server_name: 'سرور اختصاصی مستقیم (FTP)',
                                    download_url: partUploadResult.public_url,
                                    folder_path: targetUploadFolder,
                                });

                                // Clean up local part file
                                if (fs.existsSync(part.path)) {
                                    fs.unlinkSync(part.path);
                                }
                            }
                            console.log(`    🧹 Cleaned up temporary local part files.`);
                            fileSuccess = true;
                            break;
                        }

                    } catch (fileErr) {
                        lastFileError = fileErr;
                        console.error(`\n    ⚠️ Attempt ${fileAttempt} failed for file ${fileItem.name}: ${fileErr.message}`);
                        // Clean this attempt's temp download, archive parts and extraction dirs so disk space is freed.
                        try {
                            for (const f of fs.readdirSync(DEST_DIR)) {
                                const fp = path.join(DEST_DIR, f);
                                try {
                                    if (f.startsWith(cleanBaseName + '.')) {
                                        fs.rmSync(fp, { recursive: true, force: true });
                                    } else if (fs.statSync(fp).isDirectory() && f.startsWith('multipart_')) {
                                        fs.rmSync(fp, { recursive: true, force: true });
                                    } else if (f.startsWith('download_')) {
                                        fs.unlinkSync(fp);
                                    }
                                } catch { }
                            }
                        } catch { }
                    }
                }

                if (!fileSuccess) {
                    console.error(`\n    ❌ Failed processing file ${fileItem.name} after 3 attempts: ${lastFileError?.message}`);
                }
            }

            if (uploadedFiles.length === 0) {
                throw new Error('No files were successfully processed or uploaded for this game.');
            }

            // 5. Complete task in Website API
            console.log(`\n📤 Sending ${uploadedFiles.length} download links and metadata back to website API...`);
            const completePayload = {
                queue_id: item.id,
                game_title: gameData.title,
                title_id: gameData.titleId || null,
                system_platform: item.system_platform || SYSTEM_PLATFORM || 'Nintendo Switch',
                target_site_url: item.target_site_url || TARGET_SITE_URL || null,
                scraped_data: {
                    title: gameData.title,
                    title_id: gameData.titleId || null,
                    system_platform: item.system_platform || SYSTEM_PLATFORM || 'Nintendo Switch',
                    required_firmware: gameData.requiredFirmware || null,
                    developer: gameData.developer || gameData.publisher || 'Nintendo',
                    publisher: gameData.publisher || 'Nintendo',
                    release_date: gameData.releaseDate || null,
                    format: gameData.format || 'NSP',
                    cover_image: gameData.cover_image || gameData.cover || null,
                    banner_image: gameData.banner_image || gameData.banner || null,
                    screenshots: gameData.screenshots || [],
                    trailer_url: gameData.trailer_url || gameData.trailerUrl || null,
                    youtube_id: gameData.youtube_id || gameData.youtubeId || null,
                    summary: gameData.description ? gameData.description.substring(0, 300) : '',
                    description: gameData.description || '',
                    genres: gameData.genres || ['Arcade', 'Action'],
                },
                uploaded_files: uploadedFiles,
                append_files: APPEND_FILES,
                nswpedia_url: item.nswpedia_url,
            };

            const completeRes = await apiRequest('/api/v1/games/queue/complete', 'POST', completePayload);
            console.log(`✅ API response: ${completeRes.message || 'Complete!'}`);

            console.log(`\n🎉 Queue Item #${item.id} (${gameData.title}) completed successfully with ${uploadedFiles.length} file(s)!`);

        } catch (taskErr) {
            console.error(`\n❌ Error processing game ${item.nswpedia_url}: ${taskErr.message}`);

            if (item.id > 0) {
                try {
                    await apiRequest('/api/v1/games/queue/fail', 'POST', {
                        queue_id: item.id,
                        error_message: taskErr.message
                    });
                    console.log(`⚠️ Logged error in website API.`);
                } catch (failApiErr) {
                    console.error(`Failed to report error to API: ${failApiErr.message}`);
                }
            }
        } finally {
            // Clean up any remaining temp files/dirs in DEST_DIR after game completes or fails
            try {
                const lingering = fs.readdirSync(DEST_DIR);
                for (const lf of lingering) {
                    try {
                        const fullPath = path.join(DEST_DIR, lf);
                        const st = fs.statSync(fullPath);
                        if (st.isFile()) {
                            fs.unlinkSync(fullPath);
                        } else if (st.isDirectory() && lf.startsWith('multipart_')) {
                            fs.rmSync(fullPath, { recursive: true, force: true });
                        }
                    } catch { }
                }
            } catch { }
        }

        // Soft time limit check: Allow current game to completely finish, but don't start a new game if time exceeded
        const elapsedMinutes = (Date.now() - RUN_START_TIME) / 60000;
        if (elapsedMinutes >= MAX_RUN_MINUTES) {
            console.log(`\n⏱️ Time limit reached (${elapsedMinutes.toFixed(1)}m >= ${MAX_RUN_MINUTES}m limit).`);
            console.log(`🛑 Current game finished cleanly. Gracefully stopping worker until next scheduled cron run.`);
            break;
        }
    }

    console.log('\n===============================================================');
    console.log('🏁 All requested tasks in this run completed!');
    console.log('===============================================================\n');
}

run().catch(err => {
    console.error('Fatal execution error:', err);
    process.exit(1);
});
