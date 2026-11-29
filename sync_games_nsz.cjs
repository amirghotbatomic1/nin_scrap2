#!/usr/bin/env node

/**
 * 🎮 Ninten2 Game Downloader, NSZ Compressor & AbreHamrahi Cloud Uploader
 * 
 * Flow:
 * 1. Takes Ninten2 game page URL (e.g. https://ninten2.ir/downloads/super-mario-odyssey)
 * 2. Fetches game metadata & existing file links via Ninten2 Site API (/api/v1/games/integrity/single or /game-info)
 *    OR parses the game page HTML directly if API is unavailable
 * 3. Downloads the game files (which might be multipart RAR/ZIP archives on AbreHamrahi or elsewhere)
 * 4. Extracts the archives to get raw Nintendo Switch ROM (.nsp / .xci)
 * 5. Compresses the raw .nsp into .nsz using `nsz` CLI (or leaves .nsz/.xcz/.nup intact)
 * 6. Uploads clean .nsz directly to the game's folder in AbreHamrahi Cloud (NO RAR packaging!)
 * 7. (Optional) Automatically updates the game download links on ninten2.ir via API
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { execSync, spawnSync } = require('child_process');

const {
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

let rawSiteUrl = (params['site-url'] || params['api-url'] || process.env.SITE_URL || 'https://ninten2.ir').trim();
if (!rawSiteUrl.startsWith('http://') && !rawSiteUrl.startsWith('https://')) {
    rawSiteUrl = 'https://' + rawSiteUrl;
}
const SITE_URL = rawSiteUrl.replace(/\/+$/, '');
const SYNC_TOKEN = params['api-token'] || process.env.SYNC_API_TOKEN || '';
const REFRESH_TOKEN = params['refresh-token'] || process.env.ABREHAMRAHI_REFRESH_TOKEN;
const DEST_DIR = params['dest-dir'] || path.join(process.cwd(), 'downloads');
const TARGET_PAGE_URL = params['url'] || params['page-url'] || params['game-url'] || null;
const ARCHIVE_PASSWORD = params['password'] || process.env.ARCHIVE_PASSWORD || 'ninten2.ir';
const FORCE_REUPLOAD = params['force-reupload'] === true || params['force'] === true || process.env.FORCE_REUPLOAD === 'true';
const NSZ_THREADS = parseInt(params['threads'] || '4', 10) || 4;
const UPDATE_SITE_LINKS = params['update-site'] !== false && params['update-site'] !== 'false';

if (!REFRESH_TOKEN) {
    console.error('❌ Error: ABREHAMRAHI_REFRESH_TOKEN is required.');
    process.exit(1);
}

if (!TARGET_PAGE_URL) {
    console.error('❌ Error: Game page URL on ninten2.ir is required (--url <ninten2-game-page-url>)');
    process.exit(1);
}

/**
 * Generic HTTP Request helper with retries
 */
function requestUrl(urlStr, options = {}, retries = 3) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(urlStr);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;
        const reqOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: options.method || 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/html, */*',
                ...(options.headers || {})
            },
            timeout: options.timeout || 30000,
            rejectUnauthorized: false
        };

        const req = protocol.request(reqOptions, (res) => {
            // Handle redirects (301, 302, 307, 308)
            if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
                let redirectUrl = res.headers.location;
                if (!redirectUrl.startsWith('http')) {
                    redirectUrl = new URL(redirectUrl, urlStr).toString();
                }
                return requestUrl(redirectUrl, options, retries - 1).then(resolve).catch(reject);
            }

            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try {
                        const json = JSON.parse(data);
                        resolve({ statusCode: res.statusCode, data: json, raw: data });
                    } catch {
                        resolve({ statusCode: res.statusCode, raw: data });
                    }
                } else {
                    reject(new Error(`HTTP ${res.statusCode}: ${data.substring(0, 300)}`));
                }
            });
        });

        req.on('error', (err) => {
            if (retries > 0) {
                setTimeout(() => {
                    requestUrl(urlStr, options, retries - 1).then(resolve).catch(reject);
                }, 2000);
            } else {
                reject(err);
            }
        });

        req.on('timeout', () => {
            req.destroy(new Error('Request timeout'));
        });

        if (options.body) {
            req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
        }
        req.end();
    });
}

/**
 * Fetch game details and file list from ninten2.ir API or HTML
 */
async function fetchGameDataFromNinten2(pageUrl) {
    console.log(`🌐 Fetching game data from: ${pageUrl}...`);

    let slug = '';
    try {
        const parsed = new URL(pageUrl);
        const segs = parsed.pathname.split('/').filter(Boolean);
        slug = segs[segs.length - 1];
    } catch {
        slug = pageUrl;
    }

    let gameData = null;

    // 1. Try Site Integrity API (which returns all existing file items and direct URLs)
    if (SYNC_TOKEN) {
        try {
            console.log(`📡 Querying site API for game details (slug: ${slug})...`);
            const apiUrl = `${SITE_URL}/api/v1/games/integrity/single?target=${encodeURIComponent(pageUrl)}`;
            const res = await requestUrl(apiUrl, {
                headers: {
                    'Authorization': `Bearer ${SYNC_TOKEN}`,
                    'X-Sync-Token': SYNC_TOKEN
                }
            });
            if (res && res.data && res.data.data) {
                gameData = res.data.data;
                console.log(`✅ Loaded game from API: "${gameData.title}" (ID: ${gameData.id}, ${gameData.files ? gameData.files.length : 0} files)`);
            }
        } catch (apiErr) {
            console.warn(`⚠️ Warning: Site integrity API lookup failed: ${apiErr.message}`);
        }
    }

    // 2. If API was not available or didn't return files, scrape the HTML page
    if (!gameData || !gameData.files || gameData.files.length === 0) {
        console.log(`📄 Parsing HTML page directly: ${pageUrl}...`);
        try {
            const htmlRes = await requestUrl(pageUrl);
            const html = htmlRes.raw || '';

            // Extract title
            const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/i) || html.match(/<title>([^<]+)<\/title>/i);
            const title = titleMatch ? titleMatch[1].replace(/\|.*$/i, '').replace(/دانلود بازی/gi, '').trim() : slug;

            // Extract all download links
            const fileLinks = [];
            const linkRegex = /href=["']([^"']*(?:\/downloads\/file\/[0-9]+|abrehamrahi\.ir[^"']*|\.(?:rar|zip|7z|nsp|xci|nsz)[^"']*))["']/gi;
            let match;
            while ((match = linkRegex.exec(html)) !== null) {
                let link = match[1];
                if (link.startsWith('/')) {
                    link = `${SITE_URL}${link}`;
                }
                if (!fileLinks.includes(link)) {
                    fileLinks.push(link);
                }
            }

            console.log(`🔗 Extracted ${fileLinks.length} download link(s) from page HTML.`);

            gameData = {
                id: gameData ? gameData.id : null,
                title: gameData && gameData.title ? gameData.title : title,
                slug: slug,
                system_platform: 'Nintendo Switch',
                files: fileLinks.map((link, idx) => ({
                    id: idx + 1,
                    title: `${title} Part ${idx + 1}`,
                    file_name: path.basename(new URL(link, SITE_URL).pathname) || `part_${idx + 1}.rar`,
                    file_type: idx === 0 ? 'base_game' : 'update',
                    download_url: link,
                    password: ARCHIVE_PASSWORD
                }))
            };
        } catch (htmlErr) {
            console.error(`❌ Failed to fetch HTML page: ${htmlErr.message}`);
            if (!gameData) throw htmlErr;
        }
    }

    return gameData;
}

/**
 * Group files by section (e.g. Base Game, Update, DLC)
 */
function groupFilesBySection(files) {
    const groups = {};
    files.forEach(file => {
        const type = (file.file_type || 'base_game').toLowerCase();
        const ver = file.version || 'v1.0.0';
        const key = `${type}_${ver}`;
        if (!groups[key]) {
            groups[key] = {
                key,
                file_type: type,
                version: ver,
                total_parts: file.total_parts || 1,
                files: []
            };
        }
        groups[key].files.push(file);
    });

    // Sort by part number
    Object.values(groups).forEach(g => {
        g.files.sort((a, b) => (a.part_number || 1) - (b.part_number || 1));
    });

    return Object.values(groups);
}

/**
 * High-speed downloader via aria2c or curl
 */
function downloadFile(url, destPath) {
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    const referer = `${SITE_URL}/`;

    const checkAria = spawnSync('which', ['aria2c']);
    if (checkAria.status === 0) {
        const dir = path.dirname(destPath);
        const outName = path.basename(destPath);
        const res = spawnSync('aria2c', [
            '-x', '16',
            '-s', '16',
            '-j', '1',
            '-k', '1M',
            '--min-split-size=1M',
            '--max-connection-per-server=16',
            '--disk-cache=64M',
            '--check-certificate=false',
            `--user-agent=${userAgent}`,
            `--referer=${referer}`,
            '--header=Accept: */*',
            '--dir', dir,
            '--out', outName,
            url
        ], { stdio: 'inherit' });

        if (res.status === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
            return true;
        }
    }

    console.log(`🔄 Downloading via curl...`);
    const res = spawnSync('curl', [
        '-L',
        '-f',
        '-k',
        '-A', userAgent,
        '-e', referer,
        '-H', 'Accept: */*',
        '-o', destPath,
        url
    ], { stdio: 'inherit' });

    return res.status === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 0;
}

/**
 * Extract downloaded archive(s) (RAR/ZIP/7Z) to extract raw .nsp / .xci
 */
function extractArchiveSet(extractDir, firstArchiveFile, password = ARCHIVE_PASSWORD) {
    const ext = path.extname(firstArchiveFile).toLowerCase();
    const passArg = password ? `-p"${password}"` : '-p-';

    console.log(`    📦 Extracting archive set: ${path.basename(firstArchiveFile)} with password '${password}'...`);

    let extracted = false;

    // 1. Try Unrar / Rar
    const checkUnrar = spawnSync('which', ['unrar']).status === 0 ? 'unrar' : (spawnSync('which', ['rar']).status === 0 ? 'rar' : null);
    if (checkUnrar && (ext === '.rar' || firstArchiveFile.includes('.part'))) {
        try {
            const res = spawnSync(checkUnrar, ['x', '-o+', '-y', passArg, firstArchiveFile, `${extractDir}/`], { stdio: 'inherit' });
            if (res.status === 0) extracted = true;
        } catch { }
    }

    // 2. Try 7z fallback
    if (!extracted) {
        try {
            const p7Arg = password ? `-p${password}` : '-p';
            const res = spawnSync('7z', ['x', '-y', p7Arg, `-o${extractDir}`, firstArchiveFile], { stdio: 'inherit' });
            if (res.status === 0) extracted = true;
        } catch { }
    }

    if (!extracted) {
        throw new Error(`Failed to extract archive: ${path.basename(firstArchiveFile)}`);
    }

    // Find extracted ROM files (.nsp, .xci, .nsz, .nup)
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

    const candidates = findRomFiles(extractDir);
    if (candidates.length === 0) {
        throw new Error('Archive extracted successfully but no ROM file was found inside.');
    }

    const romExts = candidates.filter(f => /\.(nsp|xci|nsz|xcz|nup)$/i.test(f));
    const pool = romExts.length > 0 ? romExts : candidates;
    pool.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);

    return pool[0];
}

/**
 * Compress raw .nsp into .nsz using the `nsz` CLI tool
 */
function compressNspToNsz(romPath, outputDir) {
    const ext = path.extname(romPath).toLowerCase();

    if (ext === '.nsz') {
        console.log(`    ⚡ File is already an NSZ package: ${path.basename(romPath)}`);
        return romPath;
    }
    if (ext === '.xcz' || ext === '.nup') {
        console.log(`    ℹ️ File is already ${ext.toUpperCase()}: ${path.basename(romPath)}`);
        return romPath;
    }

    if (ext === '.nsp' || ext === '.xci') {
        console.log(`    🗜️ Compressing "${path.basename(romPath)}" (${formatBytes(fs.statSync(romPath).size)}) to NSZ format...`);
        const targetNszName = path.basename(romPath, ext) + (ext === '.xci' ? '.xcz' : '.nsz');
        const expectedNszPath = path.join(outputDir, targetNszName);

        let hasNsz = false;
        try {
            execSync('nsz --version || python3 -m nsz --version', { stdio: 'ignore' });
            hasNsz = true;
        } catch { }

        if (!hasNsz) {
            console.warn(`    ⚠️ Warning: 'nsz' tool not found in PATH. Uploading raw ${ext.toUpperCase()} directly.`);
            return romPath;
        }

        const cmd = `nsz -C -K -t ${NSZ_THREADS} -o "${outputDir}" "${romPath}"`;
        console.log(`    Running: ${cmd}`);
        execSync(cmd, { stdio: 'inherit' });

        if (fs.existsSync(expectedNszPath)) {
            const origSize = fs.statSync(romPath).size;
            const newSize = fs.statSync(expectedNszPath).size;
            const saved = ((origSize - newSize) / origSize * 100).toFixed(1);
            console.log(`    ✅ NSZ compression complete: "${targetNszName}" (${formatBytes(newSize)}) [Saved ${saved}% space]`);

            try { fs.unlinkSync(romPath); } catch { }
            return expectedNszPath;
        } else {
            console.warn(`    ⚠️ NSZ output file not found at ${expectedNszPath}. Keeping original file.`);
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
    console.log('🎮 Ninten2 Game Downloader, NSZ Compressor & AbreHamrahi Uploader');
    console.log('⚡ Direct Cloud Upload without RAR packaging');
    console.log('===============================================================');

    fs.mkdirSync(DEST_DIR, { recursive: true });

    // 1. Authenticate with AbreHamrahi Cloud
    console.log('🔑 Authenticating with AbreHamrahi Cloud Storage...');
    const accessToken = await getAccessToken(REFRESH_TOKEN);
    console.log('✅ AbreHamrahi authentication successful!\n');

    // 2. Fetch game details & existing file links from ninten2.ir
    const game = await fetchGameDataFromNinten2(TARGET_PAGE_URL);
    console.log(`\n📋 Target Game: "${game.title}" (Platform: ${game.system_platform || 'Nintendo Switch'})`);

    const sectionGroups = groupFilesBySection(game.files || []);
    console.log(`📦 Found ${sectionGroups.length} package section(s) to process.\n`);

    const platformFolder = (game.system_platform || 'Nintendo Switch') === 'Nintendo Switch 2' ? 'Nintendo_Switch_2' : 'Nintendo_Switch';
    const gameFolderName = `${platformFolder}/${cleanFolderName(game.title)}`;

    const finalUploadedFiles = [];

    // 3. Process each section (e.g. Base Game, Update, DLC)
    for (let sIdx = 0; sIdx < sectionGroups.length; sIdx++) {
        const group = sectionGroups[sIdx];
        console.log(`===============================================================`);
        console.log(`📂 [Section ${sIdx + 1}/${sectionGroups.length}] Processing ${group.file_type.toUpperCase()} (${group.files.length} part(s))`);
        console.log(`===============================================================`);

        const subFolder = group.file_type === 'base_game' ? 'Base_Game' : (group.file_type === 'update' ? 'Updates' : 'DLC');
        const targetHamrahiFolder = `${gameFolderName}/${subFolder}`;

        console.log(`📁 Target Cloud Folder: "${targetHamrahiFolder}"`);
        const folderId = await resolveFolderPath(accessToken, targetHamrahiFolder, REFRESH_TOKEN);

        const sectionDir = path.join(DEST_DIR, `section_${Date.now()}_${sIdx}`);
        fs.mkdirSync(sectionDir, { recursive: true });

        // Download all parts for this section
        const downloadedPartPaths = [];
        let downloadFailed = false;

        for (let pIdx = 0; pIdx < group.files.length; pIdx++) {
            const fileItem = group.files[pIdx];
            console.log(`\n⬇️ Downloading Part ${pIdx + 1}/${group.files.length}: ${fileItem.title || fileItem.file_name}`);

            let fileName = fileItem.file_name;
            if (!fileName) {
                try {
                    fileName = path.basename(new URL(fileItem.download_url).pathname);
                } catch {
                    fileName = `part_${pIdx + 1}.rar`;
                }
            }
            if (!fileName.includes('.')) fileName += '.rar';

            // Ensure distinct file names for multipart
            if (group.files.length > 1 && !fileName.toLowerCase().includes('.part') && !fileName.match(/\.r\d{2}$/i)) {
                fileName = `archive_${group.file_type}_part${pIdx + 1}.rar`;
            }

            const localFilePath = path.join(sectionDir, fileName);
            const ok = downloadFile(fileItem.download_url, localFilePath);

            if (!ok || !fs.existsSync(localFilePath) || fs.statSync(localFilePath).size === 0) {
                console.error(`❌ Failed to download file: ${fileItem.title || fileItem.download_url}`);
                downloadFailed = true;
                break;
            }

            downloadedPartPaths.push(localFilePath);
        }

        if (downloadFailed || downloadedPartPaths.length === 0) {
            console.error(`❌ Skipping section ${group.file_type} due to download failure.`);
            try { fs.rmSync(sectionDir, { recursive: true, force: true }); } catch { }
            continue;
        }

        // Step 4: Extract archives to get clean ROM
        let rawRomPath = null;
        const firstPart = downloadedPartPaths[0];
        const isArchive = /\.(rar|zip|7z|part1\.rar|001)$/i.test(firstPart);

        if (isArchive) {
            try {
                rawRomPath = extractArchiveSet(sectionDir, firstPart, ARCHIVE_PASSWORD);
            } catch (extErr) {
                console.error(`❌ Extraction error: ${extErr.message}`);
                try { fs.rmSync(sectionDir, { recursive: true, force: true }); } catch { }
                continue;
            }
        } else {
            rawRomPath = firstPart;
        }

        // Step 5: Compress raw NSP to NSZ
        let finalRomPath = rawRomPath;
        try {
            finalRomPath = compressNspToNsz(rawRomPath, sectionDir);
        } catch (compErr) {
            console.warn(`⚠️ Compression failed (${compErr.message}). Using raw ROM.`);
            finalRomPath = rawRomPath;
        }

        const finalFileName = path.basename(finalRomPath);
        const finalFileSize = fs.statSync(finalRomPath).size;

        console.log(`\n☁️ Uploading "${finalFileName}" (${formatBytes(finalFileSize)}) directly to AbreHamrahi without RAR...`);

        // Step 6: Upload directly to AbreHamrahi
        let uploadResult = null;
        if (!FORCE_REUPLOAD) {
            const existing = await findExistingFileInHamrahi(accessToken, folderId, [finalFileName], REFRESH_TOKEN);
            if (existing && existing.size === finalFileSize) {
                uploadResult = existing;
                console.log(`    ⚡ Reusing existing verified file on cloud: ${finalFileName}`);
            }
        }

        if (!uploadResult) {
            uploadResult = await uploadFileToHamrahi(accessToken, finalRomPath, folderId, finalFileName, REFRESH_TOKEN);
        }

        if (!uploadResult || !uploadResult.public_url) {
            console.error(`❌ Upload failed for: ${finalFileName}`);
        } else {
            console.log(`🎉 Successfully Uploaded!`);
            console.log(`🔗 Public Download Link: ${uploadResult.public_url}\n`);

            finalUploadedFiles.push({
                file_type: group.file_type,
                title: `${cleanGameTitle(game.title)} ${group.file_type.toUpperCase()} (NSZ)`,
                file_name: finalFileName,
                file_size: formatBytes(finalFileSize),
                file_format: 'NSZ',
                download_url: uploadResult.public_url,
                password: '',
                part_number: 1,
                total_parts: 1,
                server_name: 'سرور اختصاصی مستقیم ابر همراهی (نیم‌بها)',
                folder_path: targetHamrahiFolder
            });
        }

        // Cleanup section directory
        try { fs.rmSync(sectionDir, { recursive: true, force: true }); } catch { }
    }

    console.log('===============================================================');
    console.log(`🏁 Complete! Uploaded ${finalUploadedFiles.length} NSZ file(s).`);
    console.log('===============================================================');
    for (const f of finalUploadedFiles) {
        console.log(`• [${f.file_type.toUpperCase()}] ${f.file_name} (${f.file_size}): ${f.download_url}`);
    }

    // Step 7: Update game download links on ninten2.ir if API is enabled
    if (UPDATE_SITE_LINKS && SYNC_TOKEN && game.id && finalUploadedFiles.length > 0) {
        console.log(`\n🔄 Updating download links on ninten2.ir for game #${game.id}...`);
        try {
            const updateRes = await requestUrl(`${SITE_URL}/api/v1/games/queue/sync-files`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${SYNC_TOKEN}`,
                    'X-Sync-Token': SYNC_TOKEN
                },
                body: {
                    game_id: game.id,
                    files: finalUploadedFiles
                }
            });
            console.log(`✅ Site updated: ${updateRes.data?.message || 'Download links updated successfully!'}`);
        } catch (updErr) {
            console.warn(`⚠️ Warning: Could not update links on site API: ${updErr.message}`);
        }
    }
}

run().catch((err) => {
    console.error('Fatal error in pipeline:', err);
    process.exit(1);
});
