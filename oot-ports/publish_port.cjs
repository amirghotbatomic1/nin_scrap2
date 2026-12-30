#!/usr/bin/env node

/**
 * Step 3 of the Zelda: Ocarina of Time (sthifen/Oot-GonDog, Ounce2NX) Switch port pipeline (same flow as shank-ports/publish_port.cjs):
 *   1. game metadata (IGN first; Steam optional; curated values from ports.json as fallback)
 *   2. the built SD package ZIP is packed into password-protected archive parts (2 GB each, .partN.rar)
 *   3. every part is uploaded to the FTP/host upload API (<Platform>/<Game>/Base_Game/)
 *   4. metadata + public links are sent to the site API (/api/v1/games/queue/complete),
 *      which creates or updates the game page
 *
 * Usage:
 *   node publish_port.cjs --port oot --package out/oot/The_Legend_of_Zelda_Ocarina_of_Time_Homebrew_Port.zip \
 *        --out publish/oot --password "<zip password>" --part-size-mb 2048 [--platform "Homebrew"] [--target-site-url <page url>]
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    sanitizeFilename,
    cleanFolderName,
    ensureDir,
    whichSync,
    httpGetText,
    httpGetJson,
    downloadToFile,
    apiRequest,
    writeResult,
} = require('./oot_ports_common.cjs');

// host_uploader.cjs sits next to sync_games.cjs: in scripts/youtube-downloader/ here, or in the
// repository root when these scripts are copied into a flat worker repository.
function loadHostUploader() {
    const candidates = [
        '../host_uploader.cjs',
        './host_uploader.cjs',
        '../../host_uploader.cjs',
        path.join(process.cwd(), 'host_uploader.cjs'),
        path.join(process.cwd(), 'scripts', 'youtube-downloader', 'host_uploader.cjs'),
    ];
    for (const candidate of candidates) {
        try {
            return require(candidate);
        } catch (e) {
            if (!/Cannot find module/.test(e.message)) throw e;
        }
    }
    return null;
}
const hostUploader = loadHostUploader();
if (!hostUploader) {
    throw new Error('host_uploader.cjs was not found next to the scripts (keep it beside sync_games.cjs).');
}
const { uploadFileToHost, isHostUploadEnabled } = hostUploader;

// ------------------------------------------------------------------ IGN

const IGN_USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ignHeaders(attempt) {
    return {
        'User-Agent': IGN_USER_AGENTS[attempt % IGN_USER_AGENTS.length],
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
    };
}

async function ignFetch(url, tries = 6) {
    let last = null;
    for (let attempt = 0; attempt < tries; attempt++) {
        last = await httpGetText(url, { headers: ignHeaders(attempt) });
        if (last.status === 200) return last;
        console.log(`       ↳ IGN HTTP ${last.status}, retrying (${attempt + 1}/${tries})...`);
        await sleep(4000 + attempt * 2000);
    }
    return last;
}

function extractNextData(html) {
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
    if (!m) return null;
    try {
        return JSON.parse(m[1]);
    } catch {
        return null;
    }
}

function firstString(...values) {
    for (const v of values) {
        if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return null;
}

function normalizeDate(value) {
    if (!value) return null;
    const d = new Date(value);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

function pickTrailer(html, data) {
    const blob = `${html}\n${data ? JSON.stringify(data) : ''}`;
    const youtube =
        (blob.match(/youtube(?:-nocookie)?\.com\/embed\/([\w-]{11})/i) || [])[1] ||
        (blob.match(/youtu\.be\/([\w-]{11})/i) || [])[1] ||
        (blob.match(/"(?:youtubeId|youtube_id)":\s*"([\w-]{11})"/i) || [])[1] ||
        null;

    const mp4s = [...new Set(blob.match(/https:\/\/[^\s"'<>]+\.mp4[^\s"'<>]*/gi) || [])];
    let best = null;
    let bestQuality = -1;
    for (const url of mp4s) {
        const m = url.match(/\/(\d{2,4})\/[^/]+\.mp4/i);
        const quality = m ? parseInt(m[1], 10) : 0;
        if (quality > bestQuality) {
            bestQuality = quality;
            best = url;
        }
    }

    return {
        youtube_id: youtube,
        trailer_url: best || (mp4s[0] || null) || (youtube ? `https://www.youtube.com/watch?v=${youtube}` : null),
    };
}

async function scrapeIgn(slug) {
    const pageUrl = `https://www.ign.com/games/${slug}`;
    console.log(`    🌐 IGN: ${pageUrl}`);
    const res = await ignFetch(pageUrl);
    if (res.status !== 200) throw new Error(`IGN answered HTTP ${res.status} for ${pageUrl}`);

    const next = extractNextData(res.text);
    const page = next?.props?.pageProps?.page || {};
    const descriptions = page.metadata?.descriptions || {};

    const genreNames = Array.isArray(page.genreNames) ? page.genreNames : [];
    const producers = Array.isArray(page.producers) ? page.producers : [];
    const publishers = Array.isArray(page.publishers) ? page.publishers : [];

    const info = {
        source: 'ign',
        url: pageUrl,
        title: firstString(page.name, page.title),
        description: firstString(
            typeof descriptions === 'string' ? descriptions : null,
            descriptions.long,
            descriptions.short,
            page.description
        ),
        release_date: normalizeDate(page.releaseDate),
        developer: firstString(producers[0]?.name),
        publisher: firstString(publishers[0]?.name),
        genres: genreNames.filter(Boolean),
        cover_image: firstString(page.primaryImage?.url, page.image),
        screenshots: [],
        trailer_url: null,
        youtube_id: null,
    };

    try {
        const tRes = await ignFetch(`${pageUrl}/trailers`);
        const rel = (tRes.text.match(/["'](\/videos\/[a-z0-9-]+)["']/i) || [])[1];
        const videoPath = rel
            ? `https://www.ign.com${rel}`
            : (tRes.text.match(/https:\/\/www\.ign\.com\/videos\/[a-z0-9-]+/i) || [])[0];
        if (videoPath) {
            console.log(`    🎬 IGN trailer page: ${videoPath}`);
            const vRes = await ignFetch(videoPath);
            if (vRes.status === 200) {
                const vData = extractNextData(vRes.text);
                const picked = pickTrailer(vRes.text, vData);
                info.trailer_url = picked.trailer_url;
                info.youtube_id = picked.youtube_id;
            } else {
                console.warn(`    ⚠️ IGN video page answered HTTP ${vRes.status}`);
            }
        }
    } catch (e) {
        console.warn(`    ⚠️ IGN trailer lookup failed: ${e.message}`);
    }

    return info;
}

// ------------------------------------------------------------------ Steam (screenshots + fallback data)

async function scrapeSteam(query) {
    console.log(`    🎮 Steam: ${query}`);
    const search = await httpGetJson(
        `https://store.steampowered.com/api/storesearch/?term=${encodeURIComponent(query)}&l=english&cc=US`
    );
    const items = search.json?.items || [];
    const hit =
        items.find((i) => new RegExp(`^${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(i.name)) ||
        items.find((i) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(i.name)) ||
        items[0];
    if (!hit?.id) return null;

    const details = await httpGetJson(
        `https://store.steampowered.com/api/appdetails?appids=${hit.id}&l=english&cc=US`
    );
    const data = details.json?.[String(hit.id)]?.data;
    if (!data) return null;

    return {
        source: 'steam',
        url: `https://store.steampowered.com/app/${hit.id}/`,
        title: data.name,
        description: data.short_description,
        release_date: normalizeDate(data.release_date?.date),
        developer: (data.developers || [])[0] || null,
        publisher: (data.publishers || [])[0] || null,
        genres: (data.genres || []).map((g) => g.description).filter(Boolean),
        cover_image: data.header_image || null,
        screenshots: (data.screenshots || []).map((s) => s.path_full).filter(Boolean).slice(0, 10),
        trailer_url:
            data.movies?.[0]?.mp4?.max || data.movies?.[0]?.mp4?.['480'] || data.movies?.[0]?.webm?.max || null,
        youtube_id: null,
    };
}

// ------------------------------------------------------------------ archive parts

function verifyParts(parts) {
    if (!parts.length) throw new Error('No archive parts were created.');
    for (const p of parts) {
        if (!fs.existsSync(p.path) || fs.statSync(p.path).size < 1024) {
            throw new Error(`Archive part is empty: ${p.name}`);
        }
    }
    console.log(`    ✅ ${parts.length} part(s) look good (${parts.map((p) => formatBytes(p.size)).join(', ')})`);
}

function createProtectedParts(sourceFilePath, destDir, baseName, password, splitSizeMb) {
    if (!fs.existsSync(sourceFilePath)) throw new Error(`Source file not found: ${sourceFilePath}`);
    const totalSize = fs.statSync(sourceFilePath).size;
    const splitSizeBytes = splitSizeMb * 1024 * 1024;
    const cleanBaseName = sanitizeFilename(baseName.replace(/\.(rar|zip|7z|nsp|xci)$/i, ''));

    const hasRar = whichSync('rar');
    const has7z = whichSync('7z');
    const hasZip = whichSync('zip');
    if (!hasRar && !has7z && !hasZip) throw new Error('No archiver found (rar, 7z or zip).');

    for (const f of fs.readdirSync(destDir)) {
        if (f.startsWith(`${cleanBaseName}.`)) {
            try {
                fs.unlinkSync(path.join(destDir, f));
            } catch {
                /* ignore */
            }
        }
    }

    const parts = [];
    const pushParts = (pattern, format) => {
        const files = fs
            .readdirSync(destDir)
            .filter((f) => pattern.test(f))
            .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        files.forEach((file, idx) => {
            const p = path.join(destDir, file);
            parts.push({
                path: p,
                name: file,
                partNumber: idx + 1,
                totalParts: files.length,
                size: fs.statSync(p).size,
                format,
            });
        });
    };

    if (totalSize > splitSizeBytes && (hasRar || has7z)) {
        if (hasRar) {
            const outBase = path.join(destDir, `${cleanBaseName}.rar`);
            const passArg = password ? `-p"${password}"` : '-p-';
            try {
                execSync(
                    `rar a -v${splitSizeMb}m -m0 -rr3p ${passArg} -ep1 -y "${outBase}" "${sourceFilePath}"`,
                    { stdio: 'inherit' }
                );
                pushParts(new RegExp(`^${cleanBaseName}\\.part\\d+\\.rar$`, 'i'), 'RAR');
            } catch (e) {
                console.warn(`    ⚠️ rar failed (${e.message}), trying 7z...`);
            }
        }
        if (!parts.length && has7z) {
            const outBase = path.join(destDir, `${cleanBaseName}.7z`);
            const passArg = password ? `-p"${password}"` : '';
            execSync(
                `7z a -v${splitSizeMb}m -mx=0 -mmt=on ${passArg} "${outBase}" "${sourceFilePath}"`.trim(),
                { stdio: 'inherit' }
            );
            pushParts(new RegExp(`^${cleanBaseName}\\.7z\\.\\d+$`, 'i'), '7Z');
        }
    } else if (hasRar) {
        const out = path.join(destDir, `${cleanBaseName}.rar`);
        const passArg = password ? `-p"${password}"` : '-p-';
        execSync(`rar a -m0 -rr3p ${passArg} -ep1 -idq "${out}" "${sourceFilePath}"`, { stdio: 'inherit' });
        const st = fs.statSync(out);
        parts.push({
            path: out,
            name: path.basename(out),
            partNumber: 1,
            totalParts: 1,
            size: st.size,
            format: 'RAR',
        });
    } else if (has7z) {
        const out = path.join(destDir, `${cleanBaseName}.zip`);
        const passArg = password ? `-p"${password}"` : '';
        execSync(`7z a -tzip -mx=0 -mmt=on ${passArg} "${out}" "${sourceFilePath}"`.trim(), { stdio: 'inherit' });
        const st = fs.statSync(out);
        parts.push({
            path: out,
            name: path.basename(out),
            partNumber: 1,
            totalParts: 1,
            size: st.size,
            format: 'ZIP',
        });
    } else if (hasZip) {
        const out = path.join(destDir, `${cleanBaseName}.zip`);
        const passArg = password ? `-P "${password}"` : '';
        execSync(
            `cd "${path.dirname(sourceFilePath)}" && zip -q -0 ${passArg} "${out}" "${path.basename(sourceFilePath)}"`,
            { stdio: 'inherit' }
        );
        const st = fs.statSync(out);
        parts.push({
            path: out,
            name: path.basename(out),
            partNumber: 1,
            totalParts: 1,
            size: st.size,
            format: 'ZIP',
        });
    }

    verifyParts(parts);
    return parts;
}

// ------------------------------------------------------------------ trailer + screenshots

async function storeMedia(outDir, cfg, scrapedData, { dryRun = false } = {}) {
    const mediaDir = ensureDir(path.join(outDir, 'media'));
    const slug = sanitizeFilename(cfg.title).replace(/\s+/g, '_');
    const titleFolder = cleanFolderName(cfg.title);

    if (scrapedData.trailer_url) {
        try {
            const trailerFile = path.join(mediaDir, `${slug}-trailer.mp4`);
            console.log(`    🎬 Downloading the trailer: ${scrapedData.trailer_url}`);
            const res = await downloadToFile(scrapedData.trailer_url, trailerFile);
            console.log(`       ↳ ${(res.size / 1e6).toFixed(1)} MB`);
            if (dryRun) {
                scrapedData.local_trailer_url = null;
            } else if (res.size > 250 * 1024 * 1024) {
                console.warn('       ⚠️ trailer is over 250 MB, keeping the original link');
            } else {
                const folderPath = `Videos/${titleFolder}`;
                const up = await uploadFileToHost(trailerFile, folderPath, { name: path.basename(trailerFile) });
                if (up?.public_url) {
                    scrapedData.local_trailer_url = up.public_url;
                    console.log(`       ✅ trailer stored on FTP/host: ${folderPath}`);
                }
            }
            fs.rmSync(trailerFile, { force: true });
        } catch (e) {
            console.warn(`    ⚠️ trailer could not be stored (${e.message}), keeping the original link`);
        }
    }

    const original = Array.isArray(scrapedData.screenshots) ? scrapedData.screenshots.slice(0, 8) : [];
    const stored = [];
    for (let i = 0; i < original.length; i++) {
        const url = original[i];
        try {
            const ext = path.extname(new URL(url).pathname) || '.jpg';
            const file = path.join(mediaDir, `${slug}-shot-${String(i + 1).padStart(2, '0')}${ext}`);
            await downloadToFile(url, file);
            if (dryRun) {
                stored.push(url);
            } else {
                const folderPath = `Screenshots/${titleFolder}`;
                const up = await uploadFileToHost(file, folderPath, { name: path.basename(file) });
                stored.push(up?.public_url || url);
            }
            fs.rmSync(file, { force: true });
        } catch (e) {
            console.warn(`    ⚠️ screenshot ${i + 1} could not be stored: ${e.message}`);
            stored.push(url);
        }
    }
    if (stored.length) {
        scrapedData.screenshots = stored;
        scrapedData.banner_image = stored[0];
        console.log(
            `    🖼️  ${stored.length} screenshot(s) kept for ${cfg.title} (${
                dryRun ? 'dry run' : `FTP/Screenshots/${titleFolder}`
            })`
        );
    }
    return scrapedData;
}

// ------------------------------------------------------------------ main

async function run() {
    const params = parseArgs();
    const portId = params.port || 'oot';
    const cfg = portConfig(portId);
    const outDir = ensureDir(params.out || path.join('publish', portId));
    let packagePath = (params.package || params.nsp) && path.resolve(String(params.package || params.nsp));
    const packageUrl =
        ((params['package-url'] || params['nsp-url'] || process.env.PACKAGE_ARTIFACT_URL || '').trim() || null);

    const siteUrlRaw = (params['site-url'] || process.env.SITE_URL || '').trim();
    if (!siteUrlRaw) throw new Error('SITE_URL is not set.');
    const apiBaseUrl = (siteUrlRaw.startsWith('http') ? siteUrlRaw : `https://${siteUrlRaw}`).replace(/\/$/, '');
    const syncToken = params['api-token'] || process.env.SYNC_API_TOKEN || '';
    const password = params.password || params['zip-password'] || process.env.ZIP_PASSWORD || '';
    const partSizeMb = parseInt(params['part-size-mb'] || '2048', 10) || 2048;
    const platform = params.platform || cfg.platformDefault || 'Nintendo Switch';
    const targetSiteUrl = params['target-site-url'] || null;
    const force = params.force === true || process.env.FORCE_REUPLOAD === 'true';
    if (force) console.log('    ↻ force_reupload is on');

    if (!isHostUploadEnabled()) throw new Error('HOST_UPLOAD_URL / HOST_UPLOAD_TOKEN are not set.');

    if ((!packagePath || !fs.existsSync(packagePath)) && packageUrl) {
        const local = path.join(outDir, `${sanitizeFilename(cfg.title)}.zip`);
        console.log(`    📥 Fetching the package: ${packageUrl}`);
        execSync(`curl -fL --retry 3 -o "${local}" "${packageUrl}"`, { stdio: 'inherit' });
        packagePath = local;
    }
    if (!packagePath || !fs.existsSync(packagePath)) {
        throw new Error('The built SD package was not found (--package / --package-url).');
    }
    console.log(`\n🎮 Publishing ${cfg.title} (${formatBytes(fs.statSync(packagePath).size)} package)`);

    // 1. metadata: IGN first, Steam (optional) for screenshots/fallback, curated values from ports.json
    let ign = null;
    if (cfg.ignSlug) {
        try {
            ign = await scrapeIgn(cfg.ignSlug);
        } catch (e) {
            console.warn(`    ⚠️ IGN lookup failed: ${e.message}`);
        }
    }
    let steam = null;
    if (cfg.steamQuery) {
        try {
            steam = await scrapeSteam(cfg.steamQuery);
        } catch (e) {
            console.warn(`    ⚠️ Steam lookup failed: ${e.message}`);
        }
    }
    const fallback = {
        source: 'ports.json',
        url: cfg.portSource || null,
        title: cfg.title,
        description: cfg.description || '',
        release_date: cfg.releaseDate || null,
        developer: cfg.developer || null,
        publisher: cfg.publisherDefault || null,
        genres: cfg.genres || [],
        cover_image: cfg.coverImage || null,
        screenshots: [],
        trailer_url: cfg.trailerUrl || null,
        youtube_id: null,
    };
    const primary = ign || steam || fallback;
    const title = cfg.title;
    const screenshots = [...(ign?.screenshots || []), ...(steam?.screenshots || [])]
        .filter((u, i, arr) => u && arr.indexOf(u) === i)
        .slice(0, 10);

    const description = primary.description || fallback.description || '';
    const scrapedData = {
        title,
        title_id: null,
        system_platform: platform,
        required_firmware: cfg.requiredFirmware || 'Atmosphère + Homebrew Menu',
        developer: primary.developer || steam?.developer || fallback.developer,
        publisher: primary.publisher || steam?.publisher || fallback.publisher,
        release_date: primary.release_date || steam?.release_date || fallback.release_date,
        format: cfg.format || 'ZIP',
        languages: cfg.languages || 'انگلیسی / چندزبانه (Multi-Language)',
        cover_image: ign?.cover_image || steam?.cover_image || fallback.cover_image || null,
        banner_image: screenshots[0] || steam?.cover_image || ign?.cover_image || fallback.cover_image || null,
        screenshots,
        trailer_url: ign?.trailer_url || steam?.trailer_url || fallback.trailer_url || null,
        local_trailer_url: null,
        youtube_id: ign?.youtube_id || steam?.youtube_id || null,
        summary: description.slice(0, 300),
        description,
        genres: [...new Set([...(primary.genres || []), ...((steam && steam.genres) || []), ...(cfg.genres || []), 'Action'])].filter(Boolean),
        port_source: `homebrew (${cfg.portRepo})`,
        port_repo: `https://github.com/${cfg.portRepo}`,
        version: cfg.version || null,
    };

    console.log(
        `    🖼️  Cover: ${scrapedData.cover_image ? 'ok' : 'missing'} | Screenshots: ${screenshots.length} | Trailer: ${
            scrapedData.trailer_url ? 'yes' : 'no'
        }`
    );

    await storeMedia(outDir, cfg, scrapedData, {
        dryRun: params['dry-run-media'] === true || params['dry-run-media'] === 'true',
    });

    // 2. password-protected archive parts
    console.log('    🔒 Packing the SD package into protected archive part(s)...');
    const platformFolder =
        platform === 'Homebrew' ? 'Homebrew' : platform === 'Nintendo Switch 2' ? 'Nintendo_Switch_2' : 'Nintendo_Switch';
    const isNsp = /\.nsp$/i.test(packagePath);
    const parts = createProtectedParts(
        packagePath,
        outDir,
        `${cleanFolderName(title)}_${platformFolder}_${isNsp ? 'NSP' : 'Port'}`,
        password,
        partSizeMb
    );

    // 3. upload to FTP/host
    console.log('    ☁️ Uploading to FTP/host...');
    const folderPath = `${platformFolder}/${cleanFolderName(title)}/Base_Game`;

    const uploadedFiles = [];
    for (const part of parts) {
        console.log(`    ☁️ Part ${part.partNumber}/${part.totalParts}: ${part.name} (${formatBytes(part.size)})`);
        const uploaded = await uploadFileToHost(part.path, folderPath, { name: part.name });
        if (!uploaded?.public_url || !String(uploaded.public_url).startsWith('http')) {
            throw new Error(`No public link came back for part ${part.name}`);
        }
        console.log(`       🎉 ${uploaded.public_url}`);

        uploadedFiles.push({
            file_type: 'base_game',
            title: part.name,
            file_name: part.name,
            display_title:
                part.totalParts > 1 ? `${title} (پارت ${part.partNumber} از ${part.totalParts})` : `${title}`,
            version: `v${cfg.version}`,
            file_size: formatBytes(uploaded.size || part.size),
            file_format: part.format,
            password,
            part_number: part.partNumber,
            total_parts: part.totalParts,
            server_name: 'سرور اختصاصی مستقیم (FTP)',
            download_url: uploaded.public_url,
            folder_path: folderPath,
        });
    }

    // 4. create/update the game page on the site
    console.log('    📤 Sending metadata and links to the site API...');
    const payload = {
        queue_id: 0,
        game_title: title,
        title_id: null,
        system_platform: platform,
        target_site_url: targetSiteUrl,
        scraped_data: scrapedData,
        uploaded_files: uploadedFiles,
        nswpedia_url: ign?.url || steam?.url || cfg.portSource || `https://www.ign.com/games/${cfg.ignSlug}`,
    };
    const apiRes = await apiRequest(apiBaseUrl, syncToken, '/api/v1/games/queue/complete', 'POST', payload);
    console.log(`    ✅ Site API: ${apiRes.message || 'done'}`);

    writeResult(path.join(outDir, 'publish.json'), {
        port: portId,
        title,
        site: apiRes,
        files: uploadedFiles,
        scraped_data: scrapedData,
    });
}

module.exports = { scrapeIgn, scrapeSteam, createProtectedParts, extractNextData, pickTrailer, storeMedia };

if (require.main === module) {
    run().catch((err) => {
        console.error(`\n❌ ${err.message}`);
        process.exit(1);
    });
}
