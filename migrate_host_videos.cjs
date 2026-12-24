#!/usr/bin/env node

/**
 * Move videos that still live on the current download host (e.g. ninten2dl.ir)
 * to AbreHamrahi (eshterak.cloud) and update every link in the website DB.
 *
 * Used by .github/workflows/migrate_host_videos_to_hamrahi.yml
 *
 * Required env (or CLI flags):
 *   SITE_URL, SYNC_API_TOKEN, ABREHAMRAHI_REFRESH_TOKEN
 *
 * Example:
 *   node migrate_host_videos.cjs --host ninten2dl.ir --folder Videos --limit 50 --dry-run
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
    getAccessToken,
    resolveFolderPath,
    uploadFileToHamrahi,
    findExistingFileInHamrahi
} = require('./hamrahi_uploader.cjs');
const { mirrorAndPickUrl } = require('./host_uploader.cjs');

// ------------------------------------------------------------------ config
const args = process.argv.slice(2);
const params = {};
for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;
    const key = args[i].slice(2);
    const next = args[i + 1];
    const hasValue = next !== undefined && !next.startsWith('--');
    params[key] = hasValue ? args[++i] : true;
}

function boolParam(name, defaultValue) {
    const value = params[name];
    if (value === undefined) return defaultValue;
    if (value === true || value === 'true' || value === '1' || value === 'yes') return true;
    if (value === 'false' || value === '0' || value === 'no') return false;
    return defaultValue;
}

const SITE_URL = (params['site-url'] || process.env.SITE_URL || '').replace(/\/+$/, '');
const SYNC_API_TOKEN = params['sync-token'] || process.env.SYNC_API_TOKEN || '';
const REFRESH_TOKEN = params['refresh-token'] || process.env.ABREHAMRAHI_REFRESH_TOKEN || '';
const HOST = (params.host || process.env.MIGRATE_VIDEO_HOST || 'ninten2dl.ir').trim().toLowerCase();
const FOLDER = params.folder || process.env.MIGRATE_VIDEO_FOLDER || 'Videos';
const LIMIT = Math.max(0, parseInt(params.limit || process.env.MIGRATE_VIDEO_LIMIT || '0', 10) || 0);
const TYPES = (params.types || process.env.MIGRATE_VIDEO_TYPES || '').trim();
const CONCURRENCY = Math.max(1, Math.min(parseInt(params.concurrency || '4', 10) || 4, 16));
const DRY_RUN = boolParam('dry-run', false);

if (!SITE_URL || !SYNC_API_TOKEN || !REFRESH_TOKEN) {
    console.error('❌ Missing configuration. SITE_URL, SYNC_API_TOKEN and ABREHAMRAHI_REFRESH_TOKEN are required.');
    process.exit(1);
}

// -------------------------------------------------------------- site calls
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function rawSiteRequest(endpoint, method, data) {
    return new Promise((resolve, reject) => {
        const fullUrl = new URL(endpoint.startsWith('http') ? endpoint : `${SITE_URL}${endpoint}`);
        const client = fullUrl.protocol === 'https:' ? https : http;
        let payload = null;
        const headers = {
            'User-Agent': 'HostVideoMigrator/1.0',
            'X-SYNC-TOKEN': SYNC_API_TOKEN,
            'Accept': 'application/json'
        };
        if (data !== null) {
            payload = JSON.stringify(data);
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }

        const req = client.request(fullUrl, { method, headers, timeout: 30000 }, res => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                let parsed = body;
                try { parsed = JSON.parse(body); } catch (e) { /* keep raw body */ }
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    data: parsed,
                    retryAfter: res.headers['retry-after']
                });
            });
        });
        req.on('timeout', () => req.destroy(new Error('Site request timed out')));
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

/**
 * The sync routes are throttled (30 req/min); respect 429 and 5xx instead of
 * losing a migration halfway through.
 */
async function siteRequest(endpoint, method = 'GET', data = null) {
    let lastResponse = null;
    for (let attempt = 0; attempt < 12; attempt++) {
        lastResponse = await rawSiteRequest(endpoint, method, data);
        if (lastResponse.status === 429) {
            const seconds = parseInt(lastResponse.retryAfter, 10);
            const waitMs = Number.isFinite(seconds) ? Math.max(1, seconds) * 1000 : 61000;
            console.log(`   ⏳ Site rate limit reached; waiting ${Math.round(waitMs / 1000)}s before retry (${attempt + 1}/12)...`);
            await sleep(waitMs);
            continue;
        }
        if (lastResponse.status >= 500 && attempt < 11) {
            await sleep(3000);
            continue;
        }
        return lastResponse;
    }
    return lastResponse;
}

// ---------------------------------------------------------------- download
function downloadFile(fileUrl, outputPath, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
        let urlObj;
        try { urlObj = new URL(fileUrl); } catch (e) { return reject(e); }
        const client = urlObj.protocol === 'https:' ? https : http;

        const req = client.get(urlObj, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; HostVideoMigrator/1.0)',
                'Accept': '*/*'
            }
        }, res => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
                res.resume();
                const nextUrl = new URL(res.headers.location, urlObj).toString();
                return downloadFile(nextUrl, outputPath, redirectsLeft - 1).then(resolve, reject);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return reject(new Error(`Download failed with HTTP ${res.statusCode}: ${fileUrl}`));
            }

            const file = fs.createWriteStream(outputPath);
            let received = 0;
            let lastProgress = 0;
            res.on('data', chunk => {
                received += chunk.length;
                if (received - lastProgress > 5 * 1024 * 1024) {
                    lastProgress = received;
                    process.stdout.write(`\r   ⬇️ ${(received / 1048576).toFixed(1)} MB...`);
                }
            });
            res.on('error', err => {
                file.destroy();
                fs.rmSync(outputPath, { force: true });
                reject(err);
            });
            file.on('error', err => {
                res.destroy();
                fs.rmSync(outputPath, { force: true });
                reject(err);
            });
            res.pipe(file);
            file.on('finish', () => file.close(() => {
                if (received === 0) {
                    fs.rmSync(outputPath, { force: true });
                    return reject(new Error(`Downloaded an empty file: ${fileUrl}`));
                }
                process.stdout.write('\n');
                resolve(received);
            }));
        });
        req.setTimeout(180000, () => req.destroy(new Error('Video download timed out')));
        req.on('error', reject);
    });
}

function safeFileName(url, type, id) {
    let name = 'video';
    try {
        name = decodeURIComponent(path.basename(new URL(url).pathname));
    } catch (e) { /* keep fallback */ }
    name = name.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+|_+$/g, '');
    if (!/\.(mp4|webm|mkv|mov)$/i.test(name)) {
        name = `video_${type}_${id}_${name || 'clip'}.mp4`;
    }
    return name;
}

// -------------------------------------------------------------------- main
async function main() {
    console.log('============================================================');
    console.log('🎬 Host → AbreHamrahi Video Migration');
    console.log('============================================================');
    console.log(`🌐 Site:          ${SITE_URL}`);
    console.log(`🎯 Source host:   ${HOST}`);
    console.log(`📁 Cloud folder:  ${FOLDER}`);
    console.log(`🧪 Dry run:       ${DRY_RUN ? 'YES (no upload, no DB changes)' : 'no'}`);
    console.log(`🔢 Limit:         ${LIMIT || 'all'}`);
    if (TYPES) console.log(`🏷️  Types:         ${TYPES}`);

    let accessToken = null;
    let folderId = null;
    if (!DRY_RUN) {
        console.log('\n🔑 Authenticating with AbreHamrahi...');
        accessToken = await getAccessToken(REFRESH_TOKEN);
        console.log(`📂 Resolving folder "${FOLDER}"...`);
        folderId = await resolveFolderPath(accessToken, FOLDER, REFRESH_TOKEN);
        console.log(`✅ Folder ready (ID: ${folderId || 'Root'})`);
    }

    // Ask the site for every URL still pointing at the old download host.
    const query = new URLSearchParams({ host: HOST });
    if (LIMIT > 0) query.set('limit', String(LIMIT));
    if (TYPES) query.set('types', TYPES);
    console.log(`\n📡 Fetching videos still hosted on ${HOST}...`);
    const listRes = await siteRequest(`/api/v1/sync/host-videos?${query.toString()}`);
    if (listRes.status !== 200 || !Array.isArray(listRes.data?.data)) {
        throw new Error(`Could not fetch host videos (HTTP ${listRes.status}): ${JSON.stringify(listRes.data)}`);
    }
    const videos = listRes.data.data;
    console.log(`📋 Found ${videos.length} video reference(s)${listRes.data.truncated ? ' (truncated to limit)' : ''}.\n`);
    if (videos.length === 0) {
        console.log('🎉 Nothing to migrate — all videos already point to AbreHamrahi.');
        return;
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-video-migrate-'));
    const uploadedUrls = new Map(); // old URL → new public URL (avoids re-uploading shared clips)
    const summary = { migrated: 0, reused: 0, failed: 0, skipped: 0 };
    const failures = [];

    for (let i = 0; i < videos.length; i++) {
        const item = videos[i];
        const label = `${item.type} #${item.id}`;
        console.log(`------------------------------------------------------------`);
        console.log(`▶️ [${i + 1}/${videos.length}] ${label}: ${String(item.title || '').slice(0, 80)}`);
        console.log(`   Old URL:  ${item.old_url}`);
        console.log(`   Fields:   ${(item.fields || []).join(', ')}`);

        try {
            let publicUrl = uploadedUrls.get(item.old_url) || null;

            if (DRY_RUN) {
                console.log(`   🧪 Would upload ${safeFileName(item.old_url, item.type, item.id)} and update ${label}.`);
                summary.skipped++;
                continue;
            }

            if (!publicUrl) {
                const fileName = safeFileName(item.old_url, item.type, item.id);

                // Reuse the same file if a previous run already uploaded it.
                const cached = await findExistingFileInHamrahi(accessToken, folderId, [fileName], REFRESH_TOKEN);
                if (cached) {
                    publicUrl = cached.public_url;
                    summary.reused++;
                } else {
                    const localPath = path.join(tempDir, `${i}_${fileName}`);
                    console.log(`   ⬇️ Downloading from ${HOST}...`);
                    const size = await downloadFile(item.old_url, localPath);
                    console.log(`   📦 Downloaded ${(size / 1048576).toFixed(2)} MB → ${fileName}`);
                    const result = await mirrorAndPickUrl(
                        await uploadFileToHamrahi(accessToken, localPath, folderId, fileName, REFRESH_TOKEN, CONCURRENCY),
                        localPath,
                        FOLDER,
                        fileName,
                        CONCURRENCY
                    );
                    publicUrl = result.public_url;
                    fs.rmSync(localPath, { force: true });
                }
                uploadedUrls.set(item.old_url, publicUrl);
            } else {
                console.log(`   ⚡ This video was already uploaded in this run; reusing its link.`);
            }

            console.log(`   🔗 New URL: ${publicUrl}`);
            const updateRes = await siteRequest('/api/v1/sync/save-host-video-url', 'POST', {
                type: item.type,
                id: item.id,
                old_url: item.old_url,
                public_url: publicUrl,
                fields: item.fields
            });

            if (updateRes.status === 200 && updateRes.data?.status === 'success') {
                console.log(`   ✅ Database updated (${(updateRes.data.updated_fields || []).join(', ') || 'no fields changed'}).`);
                summary.migrated++;
            } else {
                throw new Error(`DB update failed (HTTP ${updateRes.status}): ${JSON.stringify(updateRes.data)}`);
            }
        } catch (err) {
            console.error(`   ❌ ${err.message}`);
            summary.failed++;
            failures.push(`${label}: ${err.message}`);
        }
    }

    fs.rmSync(tempDir, { recursive: true, force: true });

    console.log('\n============================================================');
    console.log('🏁 MIGRATION SUMMARY');
    console.log(`   ✅ Migrated: ${summary.migrated}   ♻️  Reused cloud copies: ${summary.reused}`);
    console.log(`   ⏭️  Dry-run skipped: ${summary.skipped}   ❌ Failed: ${summary.failed}`);
    console.log('============================================================\n');
    if (failures.length) {
        console.log('Failures:');
        failures.forEach(f => console.log(`  - ${f}`));
    }

    if (process.env.GITHUB_STEP_SUMMARY) {
        const lines = [
            `### 🎬 Host → AbreHamrahi video migration (${HOST})\n`,
            `- Migrated links: **${summary.migrated}**`,
            `- Reused cloud copies: **${summary.reused}**`,
            `- Dry-run skipped: **${summary.skipped}**`,
            `- Failed: **${summary.failed}**\n`
        ];
        if (failures.length) {
            lines.push('#### Failures\n', ...failures.map(f => `- ${f}`), '\n');
        }
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
    }

    if (summary.failed > 0) process.exitCode = 1;
}

main().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
});
