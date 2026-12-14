#!/usr/bin/env node

/**
 * Switch Emulators Link Refresher & Site Sync (own download host)
 *
 * Flow:
 * 1. Fetches current Switch emulators and releases from website API (/api/v1/emulators/sync/list).
 * 2. Connects to your FTP download host and walks Nintendo_Switch/Emulators/<Name>/.
 * 3. Builds the permanent public host URL for every release file that exists there
 *    (recursively, so versioned folders such as .../<Name>/<Version>/<file> are found too).
 * 4. Updates the website database (/api/v1/emulators/sync/save-release) with those links,
 *    replacing any leftover AbreHamrahi / eshterak.cloud URL.
 *
 * Usage:
 *   node refresh_emulator_links.cjs --dry-run     # only print what would change
 *   node refresh_emulator_links.cjs               # live DB update
 */

const https = require('https');
const http = require('http');

const {
    checkFtpConnection,
    listRemoteNames,
    isRemoteFile,
    remoteFileSize,
    publicUrlFor,
    remoteDirFor,
    formatSize,
    hasFtpConfig
} = require('./ftp_emulator_uploader.cjs');

// Parse CLI flags (supports both --key value and --key=value)
const args = process.argv.slice(2);
const params = {};
for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('--')) continue;

    const raw = args[i].substring(2);
    if (raw.includes('=')) {
        const eq = raw.indexOf('=');
        params[raw.substring(0, eq)] = raw.substring(eq + 1);
    } else {
        const val = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true;
        params[raw] = val;
    }
}

const API_BASE_URL = (params['api-url'] || process.env.SITE_URL || process.env.APP_URL || '').replace(/\/$/, '');
const SYNC_TOKEN = params['api-token'] || process.env.SYNC_API_TOKEN || '';
const DRY_RUN = params['dry-run'] === true;
const MAX_DEPTH = parseInt(params['max-depth'] || '4', 10) || 4;

if (!hasFtpConfig()) {
    console.error('❌ Error: Missing FTP_HOST / FTP_USER / FTP_PASSWORD env variables.');
    process.exit(1);
}

function requestSite(endpoint, method = 'GET', data = null) {
    return new Promise((resolve, reject) => {
        const fullUrl = new URL(endpoint.startsWith('http') ? endpoint : `${API_BASE_URL}${endpoint}`);
        const isHttps = fullUrl.protocol === 'https:';
        const client = isHttps ? https : http;

        const bodyString = data ? JSON.stringify(data) : null;

        const options = {
            hostname: fullUrl.hostname,
            port: fullUrl.port || (isHttps ? 443 : 80),
            path: fullUrl.pathname + fullUrl.search,
            method: method,
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'Emulator-Host-Link-Refresh/2.0',
                'X-SYNC-TOKEN': SYNC_TOKEN,
                ...(bodyString ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(bodyString)
                } : {})
            },
            timeout: 30000
        };

        const req = client.request(options, (res) => {
            let responseData = '';
            res.on('data', chunk => responseData += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(responseData);
                    resolve({ status: res.statusCode, data: parsed });
                } catch (e) {
                    resolve({ status: res.statusCode, data: responseData });
                }
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`Request timeout: ${endpoint}`));
        });

        if (bodyString) {
            req.write(bodyString);
        }
        req.end();
    });
}

/**
 * Walk a remote folder and collect { fileName, size, public_url } for every file.
 */
function collectRemoteFiles(folderPath, depth = 0) {
    const files = [];
    if (depth > MAX_DEPTH) return files;

    const remoteDir = remoteDirFor(folderPath);
    const entries = Array.from(listRemoteNames(remoteDir, { fresh: true }));

    for (const entry of entries) {
        if (isRemoteFile(remoteDir, entry)) {
            files.push({
                fileName: entry,
                size: remoteFileSize(remoteDir, entry),
                public_url: publicUrlFor(folderPath, entry)
            });
        } else {
            files.push(...collectRemoteFiles(`${folderPath}/${entry}`, depth + 1));
        }
    }

    return files;
}

async function main() {
    console.log('===========================================================');
    console.log('🎮 Emulator Link Refresher & Sync (own download host)');
    console.log(`🌐 Site URL: ${API_BASE_URL}`);
    console.log(`🔒 Mode: ${DRY_RUN ? 'DRY-RUN (No DB updates)' : 'LIVE SYNC'}`);
    console.log('===========================================================\n');

    console.log('🔑 Checking FTP connection to the download host...');
    checkFtpConnection();
    console.log('✅ FTP connection OK!\n');

    console.log('📡 Fetching list of emulators from website...');
    const emuListRes = await requestSite('/api/v1/emulators/sync/list');

    let emulators = [];
    if (emuListRes.status === 200 && Array.isArray(emuListRes.data?.data)) {
        emulators = emuListRes.data.data;
        console.log(`✅ Loaded ${emulators.length} emulators from site.\n`);
    } else {
        console.error('❌ Failed to fetch emulators list:', emuListRes.data);
        process.exit(1);
    }

    const summaryResults = [];

    for (const emu of emulators) {
        console.log(`-----------------------------------------------------------`);
        console.log(`🕹️ Processing Emulator: ${emu.name} (${emu.slug})`);

        const folderPath = `Nintendo_Switch/Emulators/${emu.name.replace(/[^a-zA-Z0-9_\-]/g, '_')}`;
        console.log(`📂 Host folder: "${remoteDirFor(folderPath)}"`);

        const hostFiles = collectRemoteFiles(folderPath);
        if (hostFiles.length === 0) {
            console.warn(`   ⚠️ No files found on the host for "${folderPath}". Skipping.`);
            continue;
        }
        console.log(`   📦 ${hostFiles.length} file(s) found on host.`);

        const releases = emu.releases || [];
        for (const rel of releases) {
            const fileName = rel.file_name;
            const platform = rel.platform;
            const arch = rel.architecture || 'x64';
            const version = emu.latest_version || 'latest';

            console.log(`\n   📦 Release: ${fileName} [${platform} - ${arch}]`);
            console.log(`      Current URL: ${rel.download_url}`);

            // Exact name first, then the normalized remote name
            const match = hostFiles.find(f => f.fileName === fileName)
                || hostFiles.find(f => f.fileName.toLowerCase() === String(fileName).toLowerCase());

            if (!match) {
                console.warn(`   ⚠️ File "${fileName}" not found on the host. Skipping.`);
                continue;
            }

            const hostUrl = match.public_url;
            console.log(`   ✨ Host Public Link: ${hostUrl}`);

            if (rel.download_url === hostUrl) {
                console.log('   ✅ Database already points to this host link.');
                continue;
            }

            if (DRY_RUN) {
                summaryResults.push({
                    emulator: emu.name,
                    platform,
                    fileName,
                    status: 'would update',
                    url: hostUrl
                });
                continue;
            }

            console.log(`   💾 Updating release link in website database...`);
            const saveRes = await requestSite('/api/v1/emulators/sync/save-release', 'POST', {
                emulator_slug: emu.slug,
                version: version,
                platform: platform,
                architecture: arch,
                file_name: fileName,
                file_size: match.size ? formatSize(match.size) : (rel.file_size || '10 MB'),
                file_size_bytes: match.size || rel.file_size_bytes || 0,
                download_url: hostUrl
            });

            if (saveRes.status === 200) {
                console.log(`   ✅ Database updated for ${emu.name} [${platform}]!`);
                summaryResults.push({
                    emulator: emu.name,
                    platform,
                    fileName,
                    status: 'updated',
                    url: hostUrl
                });
            } else {
                console.warn(`   ⚠️ Site API response (${saveRes.status}):`, saveRes.data);
            }
        }
    }

    console.log('\n===========================================================');
    console.log(DRY_RUN ? '🧪 DRY-RUN COMPLETE (no DB updates)' : '🎉 EMULATORS HOST LINK REFRESH COMPLETED!');
    console.log('===========================================================');
    console.table(summaryResults.map(r => ({
        'شبیه‌ساز': r.emulator,
        'پلتفرم': r.platform,
        'فایل': r.fileName,
        'وضعیت': r.status,
        'لینک': r.url.length > 45 ? r.url.substring(0, 42) + '...' : r.url
    })));
}

if (require.main === module) {
    main().catch(err => {
        console.error('💥 Fatal error:', err);
        process.exit(1);
    });
}

module.exports = { main };
