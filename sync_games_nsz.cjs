#!/usr/bin/env node

/**
 * Game Sync & NSZ Compressor Pipeline for AbreHamrahi Cloud
 * 
 * Flow:
 * 1. Takes game page URL (or API / direct link)
 * 2. Scrapes game metadata & direct mirrors using nswpedia_scraper.cjs
 * 3. Downloads compressed archive(s) (RAR/ZIP/7Z) or raw ROM
 * 4. Extracts the archives to get raw .nsp / .xci
 * 5. Compresses .nsp into .nsz using `nsz` CLI (or leaves .nsz/.xcz/.nup intact)
 * 6. Uploads clean .nsz directly to AbreHamrahi without RAR packaging
 * 7. (Optional) Updates website API if configured
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const {
    scrapeGame,
    downloadFile,
    resolveDirectDownloadLink,
    cleanGameTitle,
    formatBytes,
    sanitizeFilename
} = require('./nswpedia_scraper.cjs');

const {
    getAccessToken,
    resolveFolderPath,
    findExistingFileInHamrahi,
    uploadFileToHamrahi
} = require('./hamrahi_uploader.cjs');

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
const API_BASE_URL = rawSiteUrl ? rawSiteUrl.replace(/\/$/, '') : null;
const SYNC_TOKEN = params['api-token'] || process.env.SYNC_API_TOKEN || '';
const REFRESH_TOKEN = params['refresh-token'] || process.env.ABREHAMRAHI_REFRESH_TOKEN;
const DEST_DIR = params['dest-dir'] || path.join(process.cwd(), 'downloads');
const TARGET_PAGE_URL = params['url'] || params['page-url'] || params['single-url'] || params['target-site-url'] || null;
const DIRECT_ROM_URL = params['direct-rom-url'] || params['direct-url'] || null;
const SYSTEM_PLATFORM = params['platform'] || params['system-platform'] || process.env.SYSTEM_PLATFORM || 'Nintendo Switch';
const FORCE_REUPLOAD = params['force-reupload'] === true || params['force'] === true || process.env.FORCE_REUPLOAD === 'true';
const NSZ_THREADS = parseInt(params['threads'] || '4', 10) || 4;

if (!REFRESH_TOKEN) {
    console.error('❌ Error: ABREHAMRAHI_REFRESH_TOKEN is required.');
    process.exit(1);
}

if (!TARGET_PAGE_URL && !DIRECT_ROM_URL) {
    console.error('❌ Error: Please provide game page URL (--url <url>) or direct download URL (--direct-rom-url <url>).');
    process.exit(1);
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
 * Validate downloaded ROM file
 */
function validateDownloadedRom(filePath) {
    if (!fs.existsSync(filePath)) {
        throw new Error(`File does not exist: ${filePath}`);
    }

    const stats = fs.statSync(filePath);
    if (stats.size < 512) {
        const magic = inspectFileMagicBytes(filePath);
        if (magic.type === 'HTML') {
            throw new Error(`File is an HTML error page (${formatBytes(stats.size)}), not a valid ROM. Server returned 403 Forbidden or link expired.`);
        }
        throw new Error(`Downloaded file is suspiciously small (${formatBytes(stats.size)}). Expected valid file.`);
    }
}

/**
 * High-speed ROM file downloader using Aria2 or fallback downloadFile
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
        const ariaCmd = `aria2c -x 16 -s 16 -j 1 -k 1M --min-split-size=1M --max-connection-per-server=16 --disk-cache=64M --check-certificate=false --user-agent="${userAgent}" --header="Accept: */*" --retry-wait=3 --file-allocation=none --dir="${destDir}" --out="${destFile}" "${url}"`;
        execSync(ariaCmd, { stdio: 'inherit' });

        validateDownloadedRom(destPath);
        const stats = fs.statSync(destPath);
        return {
            destPath,
            totalBytes: stats.size
        };
    } else {
        console.log(`    📥 Downloading via Stream Pipeline: ${url}`);
        const dlRes = await downloadFile(url, destPath, {
            onProgress: (p) => {
                process.stdout.write(`\r⏳ Downloading: ${p.percent}% [${formatBytes(p.downloaded)} / ${formatBytes(p.total)}] @ ${formatBytes(p.speed)}/s`);
            }
        });
        console.log('');
        validateDownloadedRom(destPath);
        return dlRes;
    }
}

/**
 * Extract downloaded archive (RAR, ZIP, 7Z) and return extracted raw ROM file path (.nsp / .xci / .nsz)
 */
function extractArchiveIfNeeded(filePath, destDir) {
    let magic = inspectFileMagicBytes(filePath);
    console.log(`    🔍 File format detection: ${magic.description} (${magic.type})`);

    if (magic.type === 'HTML') {
        throw new Error('Downloaded file is an HTML error page from storage server.');
    }

    // If it's already a raw ROM or NSZ
    if (magic.type === 'NSP' || magic.type === 'XCI' || /\.(nsp|xci|nsz|xcz|nup)$/i.test(filePath)) {
        console.log(`    ✅ File is already an unpacked ROM/Package: ${path.basename(filePath)}`);
        return filePath;
    }

    if (magic.type === 'RAR' || magic.type === '7Z' || magic.type === 'ZIP' || /\.(rar|zip|7z|part1\.rar)$/i.test(filePath)) {
        console.log(`    📦 Decompressing ${magic.type} archive to retrieve raw Switch ROM...`);
        const extractSubDir = path.join(destDir, `extract_${Date.now()}`);
        fs.mkdirSync(extractSubDir, { recursive: true });

        try {
            if (magic.type === 'RAR' || /\.rar$/i.test(filePath)) {
                let hasUnrar = false;
                try { execSync('which unrar || which rar', { stdio: 'ignore' }); hasUnrar = true; } catch { }
                if (hasUnrar) {
                    try {
                        execSync(`unrar x -o+ -y "${filePath}" "${extractSubDir}/"`, { stdio: 'pipe' });
                    } catch {
                        execSync(`rar x -o+ -y "${filePath}" "${extractSubDir}/"`, { stdio: 'pipe' });
                    }
                } else {
                    execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                }
            } else if (magic.type === '7Z' || /\.7z$/i.test(filePath)) {
                execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
            } else if (magic.type === 'ZIP' || /\.zip$/i.test(filePath)) {
                try {
                    execSync(`unzip -o "${filePath}" -d "${extractSubDir}"`, { stdio: 'pipe' });
                } catch {
                    execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
                }
            }
        } catch (extErr) {
            try {
                execSync(`7z x -y -o"${extractSubDir}" "${filePath}"`, { stdio: 'pipe' });
            } catch (fallbackErr) {
                throw new Error(`Failed to extract archive: ${extErr.message}`);
            }
        }

        // Find extracted ROM files (.nsp, .xci, .nsz, .xcz, .nup)
        const findRomFiles = (dir) => {
            let results = [];
            const list = fs.readdirSync(dir);
            for (const f of list) {
                const fullPath = path.join(dir, f);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    results = results.concat(findRomFiles(fullPath));
                } else if (/\.(nsp|xci|nsz|xcz|nup)$/i.test(f) || stat.size > 20 * 1024 * 1024) {
                    results.push(fullPath);
                }
            }
            return results;
        };

        const candidates = findRomFiles(extractSubDir);
        if (candidates.length === 0) {
            throw new Error(`Archive extracted successfully but no ROM file was found inside.`);
        }

        // Prioritize .nsp, .xci, .nsz
        const romExtCandidates = candidates.filter(f => /\.(nsp|xci|nsz|xcz|nup)$/i.test(f));
        const pool = romExtCandidates.length > 0 ? romExtCandidates : candidates;
        pool.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
        const extractedRomPath = pool[0];

        console.log(`    ✅ Extracted ROM: "${path.basename(extractedRomPath)}" (${formatBytes(fs.statSync(extractedRomPath).size)})`);

        // Clean up original downloaded archive file
        try { fs.unlinkSync(filePath); } catch { }

        return extractedRomPath;
    }

    return filePath;
}

/**
 * Compress an NSP file to NSZ using the `nsz` python tool
 */
function compressNspToNsz(romPath, destDir) {
    const ext = path.extname(romPath).toLowerCase();

    // If it's already an NSZ, XCZ or NUP, return as is
    if (ext === '.nsz') {
        console.log(`    ⚡ File is already an NSZ compressed file: ${path.basename(romPath)}`);
        return romPath;
    }
    if (ext === '.xcz' || ext === '.nup') {
        console.log(`    ℹ️ File is already ${ext.toUpperCase()}: ${path.basename(romPath)}`);
        return romPath;
    }

    if (ext === '.nsp' || ext === '.xci') {
        console.log(`    🗜️ Compressing "${path.basename(romPath)}" (${formatBytes(fs.statSync(romPath).size)}) to NSZ format...`);
        const targetNszName = path.basename(romPath, ext) + (ext === '.xci' ? '.xcz' : '.nsz');
        const expectedNszPath = path.join(destDir, targetNszName);

        // Check if nsz CLI is available
        let hasNsz = false;
        try {
            execSync('nsz --version || python3 -m nsz --version', { stdio: 'ignore' });
            hasNsz = true;
        } catch { }

        if (!hasNsz) {
            console.warn(`    ⚠️ Warning: 'nsz' CLI tool not found in PATH. Uploading uncompressed ${ext.toUpperCase()} directly.`);
            return romPath;
        }

        const cmd = `nsz -C -K -t ${NSZ_THREADS} -o "${destDir}" "${romPath}"`;
        console.log(`    Running: ${cmd}`);
        execSync(cmd, { stdio: 'inherit' });

        if (fs.existsSync(expectedNszPath)) {
            const origSize = fs.statSync(romPath).size;
            const newSize = fs.statSync(expectedNszPath).size;
            const savedPercent = ((origSize - newSize) / origSize * 100).toFixed(1);
            console.log(`    ✅ NSZ compression complete: "${targetNszName}" (${formatBytes(newSize)}) [Saved ${savedPercent}% space]`);

            // Clean up original uncompressed .nsp file
            try { fs.unlinkSync(romPath); } catch { }

            return expectedNszPath;
        } else {
            console.warn(`    ⚠️ Expected NSZ file was not found at ${expectedNszPath}. Reverting to original ROM.`);
            return romPath;
        }
    }

    return romPath;
}

function cleanFolderName(title) {
    return (title || 'Game')
        .replace(/[^a-zA-Z0-9_\- ]/g, '')
        .trim()
        .replace(/\s+/g, '_');
}

async function run() {
    console.log('===============================================================');
    console.log('🎮 Nintendo Switch Game Downloader & NSZ Cloud Uploader');
    console.log('⚡ Direct upload to AbreHamrahi without RAR packaging');
    console.log('===============================================================');

    fs.mkdirSync(DEST_DIR, { recursive: true });

    // 1. Authenticate with AbreHamrahi
    console.log('🔑 Authenticating with AbreHamrahi Cloud Storage...');
    const accessToken = await getAccessToken(REFRESH_TOKEN);
    console.log('✅ AbreHamrahi authentication successful!\n');

    let gameData = null;
    let selectedFiles = [];

    if (TARGET_PAGE_URL) {
        console.log(`🔍 Scraping game page: ${TARGET_PAGE_URL}`);
        try {
            gameData = await scrapeGame(TARGET_PAGE_URL, { resolveMirrors: true });
        } catch (err) {
            console.error(`❌ Failed to scrape game page: ${err.message}`);
            // Fallback gameData
            const fallbackSlug = TARGET_PAGE_URL.split('/').filter(Boolean).pop();
            const cleanName = fallbackSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
            gameData = {
                title: cleanName,
                downloads: []
            };
        }
    } else {
        gameData = {
            title: 'Nintendo Switch Game',
            downloads: []
        };
    }

    console.log(`📋 Game Title: "${gameData.title}"`);

    // Prepare files to process
    if (DIRECT_ROM_URL) {
        console.log(`⚡ Using manual direct ROM URL: ${DIRECT_ROM_URL}`);
        selectedFiles.push({
            name: `${gameData.title} Base Game`,
            server: 'Manual Direct Link',
            type: 'Base Game',
            version: 'v1.0.0',
            directUrl: DIRECT_ROM_URL,
            mirrors: [{
                directUrl: DIRECT_ROM_URL,
                server: 'Manual Direct Link',
                name: `${gameData.title} Base Game`,
                type: 'Base Game'
            }]
        });
    } else if (gameData.downloads && gameData.downloads.length > 0) {
        // Collect all download items from gameData
        selectedFiles = gameData.downloads;
    }

    if (selectedFiles.length === 0) {
        console.error('❌ No download links found for this game.');
        process.exit(1);
    }

    console.log(`📦 Found ${selectedFiles.length} file item(s) to process.\n`);

    const platformFolder = SYSTEM_PLATFORM === 'Nintendo Switch 2' ? 'Nintendo_Switch_2' : (SYSTEM_PLATFORM === 'Homebrew' ? 'Homebrew' : 'Nintendo_Switch');
    const gameFolderName = `${platformFolder}/${cleanFolderName(gameData.title)}`;

    const uploadedFiles = [];

    for (let i = 0; i < selectedFiles.length; i++) {
        const fileItem = selectedFiles[i];
        console.log(`---------------------------------------------------------------`);
        console.log(`[${i + 1}/${selectedFiles.length}] 🚀 Processing: ${fileItem.name} (${fileItem.type || 'Game File'})`);

        const subFolder = fileItem.type === 'Base Game' ? 'Base_Game' : (fileItem.type === 'Update' ? 'Updates' : 'DLC');
        const targetHamrahiFolder = `${gameFolderName}/${subFolder}`;

        console.log(`📁 Target AbreHamrahi Folder: "${targetHamrahiFolder}"`);
        const folderId = await resolveFolderPath(accessToken, targetHamrahiFolder, REFRESH_TOKEN);

        const mirrors = fileItem.mirrors && fileItem.mirrors.length > 0 ? fileItem.mirrors : [{ directUrl: fileItem.directUrl || fileItem.url }];

        let downloadedPath = null;
        let lastDlError = null;

        for (let mIdx = 0; mIdx < mirrors.length; mIdx++) {
            const mirror = mirrors[mIdx];
            let sourceUrl = mirror.directUrl || mirror.url;

            if (!sourceUrl && mirror.intermediateUrl) {
                try {
                    sourceUrl = await resolveDirectDownloadLink(mirror.intermediateUrl, { referer: TARGET_PAGE_URL });
                } catch (resErr) {
                    console.warn(`    ⚠️ Failed to resolve mirror ${mIdx + 1}: ${resErr.message}`);
                    continue;
                }
            }

            if (!sourceUrl) continue;

            const tempName = `download_${Date.now()}_temp_${mIdx}.tmp`;
            const tempLocalPath = path.join(DEST_DIR, tempName);

            try {
                console.log(`    📥 [Mirror ${mIdx + 1}/${mirrors.length}] Downloading from: ${sourceUrl}`);
                await downloadRomFile(sourceUrl, tempLocalPath);
                downloadedPath = tempLocalPath;
                break;
            } catch (dlErr) {
                lastDlError = dlErr;
                console.warn(`    ⚠️ Mirror ${mIdx + 1} failed: ${dlErr.message}`);
                if (fs.existsSync(tempLocalPath)) {
                    try { fs.unlinkSync(tempLocalPath); } catch { }
                }
            }
        }

        if (!downloadedPath) {
            console.error(`❌ Failed to download file "${fileItem.name}" from all mirrors: ${lastDlError?.message}`);
            continue;
        }

        // Step 1: Decompress archive (RAR/ZIP/7Z) to extract raw .nsp / .xci
        let rawRomPath = null;
        try {
            rawRomPath = extractArchiveIfNeeded(downloadedPath, DEST_DIR);
        } catch (extErr) {
            console.error(`❌ Failed extraction: ${extErr.message}`);
            if (fs.existsSync(downloadedPath)) {
                try { fs.unlinkSync(downloadedPath); } catch { }
            }
            continue;
        }

        // Step 2: Compress .nsp to .nsz
        let finalRomPath = rawRomPath;
        try {
            finalRomPath = compressNspToNsz(rawRomPath, DEST_DIR);
        } catch (compErr) {
            console.warn(`⚠️ Compression error (${compErr.message}). Using raw ROM instead.`);
            finalRomPath = rawRomPath;
        }

        const finalFileName = path.basename(finalRomPath);
        const finalFileSize = fs.statSync(finalRomPath).size;

        console.log(`\n☁️ Uploading "${finalFileName}" (${formatBytes(finalFileSize)}) directly to AbreHamrahi without RAR...`);

        // Step 3: Check if already exists in Hamrahi
        let uploadResult = null;
        if (!FORCE_REUPLOAD) {
            const existing = await findExistingFileInHamrahi(accessToken, folderId, [finalFileName], REFRESH_TOKEN);
            if (existing && existing.size === finalFileSize) {
                uploadResult = existing;
                console.log(`    ⚡ Reusing existing verified file on cloud: ${finalFileName}`);
            }
        }

        // Step 4: Upload file to AbreHamrahi
        if (!uploadResult) {
            uploadResult = await uploadFileToHamrahi(accessToken, finalRomPath, folderId, finalFileName, REFRESH_TOKEN);
        }

        if (!uploadResult || !uploadResult.public_url) {
            console.error(`❌ Failed to get public link for: ${finalFileName}`);
        } else {
            console.log(`🎉 Successfully Uploaded!`);
            console.log(`🔗 Public Download Link: ${uploadResult.public_url}\n`);

            uploadedFiles.push({
                file_name: finalFileName,
                file_type: fileItem.type || 'Base Game',
                file_size: formatBytes(finalFileSize),
                download_url: uploadResult.public_url,
                folder_path: targetHamrahiFolder
            });
        }

        // Clean up final local file
        if (fs.existsSync(finalRomPath)) {
            try { fs.unlinkSync(finalRomPath); } catch { }
        }
    }

    console.log('===============================================================');
    console.log(`🏁 All done! Processed and uploaded ${uploadedFiles.length} file(s) as NSZ.`);
    console.log('===============================================================');
    for (const uf of uploadedFiles) {
        console.log(`• ${uf.file_name} (${uf.file_size}): ${uf.download_url}`);
    }
}

run().catch((err) => {
    console.error('Fatal error in pipeline:', err);
    process.exit(1);
});
