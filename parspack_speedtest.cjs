#!/usr/bin/env node

/**
 * ParsPack cloud storage speed test.
 *
 * Uploads the same test file over 1, 2, 4, 8 ... parallel connections and prints
 * the speed of each connection and the total, so you can see where the bucket
 * stops getting faster. Then it deletes the test objects.
 *
 * Uses the same environment as parspack_uploader.cjs:
 *   PARSPACK_ENDPOINT, PARSPACK_BUCKET, PARSPACK_ACCESS_KEY, PARSPACK_SECRET_KEY,
 *   PARSPACK_REGION, PARSPACK_PREFIX, PARSPACK_PUBLIC_BASE_URL
 *
 * Usage:
 *   node parspack_speedtest.cjs --size-mb 32 --connections 1,2,4,8,16
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    hasStorageConfig,
    checkStorageConnection,
    formatSize,
    uploadFile,
    deleteObject,
    objectKeyFor,
    remoteDirFor
} = require('./parspack_uploader.cjs');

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
            for (const name of names) {
                try { deleteObject(objectKeyFor(FOLDER, name)); } catch { }
            }
        }
    }

    const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000);
    const bytes = SIZE_MB * 1024 * 1024 * level;

    return { level, seconds, total: bytes / seconds, perConnection: bytes / seconds / level };
}

async function run() {
    console.log('===============================================================');
    console.log('📶 ParsPack cloud storage speed test');
    console.log(`📦 ${SIZE_MB} MB per connection, test prefix: ${REMOTE_DIR}`);
    console.log(`🔌 Connection levels: ${LEVELS.join(', ')}`);
    console.log('===============================================================');

    if (!hasStorageConfig()) {
        console.error('❌ Error: configure PARSPACK_ACCESS_KEY / PARSPACK_SECRET_KEY first.');
        process.exit(1);
    }

    try {
        checkStorageConnection();
    } catch (err) {
        console.error(`❌ Error: ${err.message}`);
        process.exit(1);
    }

    const testFile = path.join(os.tmpdir(), 'parspack-speedtest.bin');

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
        const slowest = rows[0];

        if (best.level > slowest.level && best.total > slowest.total * 1.15) {
            console.log(`💡 Going from ${slowest.level} to ${best.level} connection(s) made the upload ${(best.total / slowest.total).toFixed(1)}x faster.`);
        } else {
            console.log('💡 More connections did not help: the upload bandwidth of the runner (or the bucket) is the limit.');
        }
    }

    if (!KEEP) {
        console.log('🧹 Test objects were deleted from the bucket.');
    } else {
        console.log(`🧹 Test objects are still in ${REMOTE_DIR}; delete that prefix when you are done.`);
    }
}

run().catch(error => {
    console.error(`❌ Speed test failed: ${error.message}`);
    process.exit(1);
});
