#!/usr/bin/env node

/**
 * FTP speed test for the shared host.
 *
 * Uploads the same test file over 1, 2, 4, 8 ... connections and prints the
 * speed of each connection and the total, so you can see where the account stops
 * getting faster. Then it deletes the test file from the host.
 *
 * Uses the same environment as ftp_uploader.cjs:
 *   FTP_HOST, FTP_USER, FTP_PASSWORD, FTP_PORT, FTP_SECURE,
 *   FTP_GAMES_REMOTE_DIR, FTP_GAMES_PUBLIC_URL
 *
 * Usage:
 *   node ftp_speedtest.cjs --size-mb 32 --connections 1,2,4,8,16
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    hasFtpConfig,
    formatSize,
    uploadFile,
    remoteDirFor
} = require('./ftp_uploader.cjs');

const FTP_HOST = (process.env.FTP_HOST || '').trim();
const FTP_PORT = parseInt(process.env.FTP_PORT || '21', 10) || 21;
const FTP_SECURE = /^(1|true|yes)$/i.test(process.env.FTP_SECURE || 'false');
const FTP_USER = (process.env.FTP_USER || '').trim();
const FTP_PASSWORD = process.env.FTP_PASSWORD || '';

// Parse CLI flags
const args = process.argv.slice(2);
const params = {};

for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
        const key = args[i].substring(2);
        const next = args[i + 1];
        params[key] = next && !next.startsWith('--') ? (i++, next) : 'true';
    }
}

const SIZE_MB = Math.max(1, parseInt(params['size-mb'] || '32', 10) || 32);
const LEVELS = String(params.connections || '1,2,4,8,16')
    .split(',')
    .map(value => parseInt(value.trim(), 10))
    .filter(value => value > 0);
const KEEP = params['keep'] === 'true';
const FOLDER = '_speedtest';
const REMOTE_DIR = remoteDirFor(FOLDER);

function deleteRemoteFile(remoteDir, fileName) {
    const scheme = FTP_SECURE ? 'ftps' : 'ftp';
    const directoryUrl = `${scheme}://${FTP_HOST}:${FTP_PORT}/${remoteDir}/`;

    // DELE runs before curl changes into the folder, so it needs the path from the login folder
    spawnSync('curl', [
        '-sS',
        '--user', `${FTP_USER}:${FTP_PASSWORD}`,
        '--connect-timeout', '30',
        '--quote', `DELE ${remoteDir}/${fileName}`,
        directoryUrl
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Upload `count` copies of the test file at the same time and measure the run.
 */
async function measure(level, testFile) {
    const startedAt = Date.now();
    const names = Array.from({ length: level }, (_, index) => `speedtest-${index + 1}.bin`);

    try {
        await Promise.all(
            names.map(name => uploadFile(FOLDER, testFile, name, { maxAttempts: 2 }))
        );
    } finally {
        if (!KEEP) {
            for (const name of names) deleteRemoteFile(REMOTE_DIR, name);
        }
    }

    const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000);
    const bytes = SIZE_MB * 1024 * 1024 * level;

    return { level, seconds, total: bytes / seconds, perConnection: bytes / seconds / level };
}

async function run() {
    console.log('===============================================================');
    console.log('📶 FTP speed test');
    console.log(`📦 ${SIZE_MB} MB per connection, test folder: ${REMOTE_DIR}`);
    console.log(`🔌 Connection levels: ${LEVELS.join(', ')}`);
    console.log(`🔐 Mode: ${FTP_SECURE ? 'FTPS (encrypted)' : 'FTP (plain)'}`);
    console.log('===============================================================');

    if (!hasFtpConfig()) {
        console.error('❌ Error: configure FTP_HOST / FTP_USER / FTP_PASSWORD first.');
        process.exit(1);
    }

    const testFile = path.join(os.tmpdir(), 'ftp-speedtest.bin');

    if (!fs.existsSync(testFile) || fs.statSync(testFile).size !== SIZE_MB * 1024 * 1024) {
        const buffer = Buffer.alloc(1024 * 1024);
        for (let i = 0; i < buffer.length; i++) buffer[i] = i % 251;

        const stream = fs.createWriteStream(testFile);
        for (let i = 0; i < SIZE_MB; i++) stream.write(buffer);
        await new Promise((resolve, reject) => stream.end(err => (err ? reject(err) : resolve())));
    }

    const rows = [];

    for (const level of LEVELS) {
        console.log(`\n▶️  Testing ${level} parallel connection(s)...`);

        const row = await measure(level, testFile);
        rows.push(row);

        console.log(`    📊 ${level} connection(s): ${formatSize(row.total)}/s total, ${formatSize(row.perConnection)}/s each, ${row.seconds.toFixed(1)}s`);
    }

    if (fs.existsSync(testFile)) {
        try { fs.unlinkSync(testFile); } catch { }
    }

    const best = rows.reduce((winner, row) => (row.total > winner.total ? row : winner), rows[0]);

    console.log('\n===============================================================');
    console.log('📋 Result');
    console.log('===============================================================');

    for (const row of rows) {
        console.log(`  ${String(row.level).padStart(2)} connection(s): ${formatSize(row.total)}/s total, ${formatSize(row.perConnection)}/s each`);
    }

    console.log(`\n🏁 Fastest: ${best.level} connection(s) with ${formatSize(best.total)}/s`);

    // A 3.4 GB game uploaded over `best.level` connections needs that many parts
    const suggestedPartMb = Math.max(256, Math.round(3400 / best.level));
    console.log(`💡 To get ${best.level} streams for one big game, use part_size_mb ≈ ${suggestedPartMb} (about ${best.level} parts for a 3.4 GB game).`);

    if (rows.length > 1) {
        const slowestLevel = rows[0].level;
        const slowest = rows[0];

        if (best.level > slowestLevel && best.total > slowest.total * 1.15) {
            console.log(`💡 Going from ${slowestLevel} to ${best.level} connection(s) made the upload ${(best.total / slowest.total).toFixed(1)}x faster.`);
        } else {
            console.log('💡 More connections did not help: the account itself is capped (bandwidth, LVE or the FTP server). Ask the host about the account bandwidth limit.');
        }
    }

    if (!KEEP) {
        console.log('🧹 Test files were deleted from the host.');
    } else {
        console.log(`🧹 Test files are still in ${REMOTE_DIR}; delete that folder when you are done.`);
    }
}

run().catch(error => {
    console.error(`❌ Speed test failed: ${error.message}`);
    process.exit(1);
});
