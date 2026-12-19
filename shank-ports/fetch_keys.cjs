#!/usr/bin/env node

/**
 * prod.keys for hacBrewPack (the NSP signer).
 *
 * Downloads the keys archive from a URL (by default the Site's own Switch firmware & keys page:
 * https://ninten2.ir/emulators/switch-firmware-keys/download/22 -> prod_keys_22.5.zip), extracts it
 * and writes the prod.keys file out. Key material is never printed.
 *
 * Usage:
 *   node fetch_keys.cjs --out prod.keys
 *   node fetch_keys.cjs --url "<link>" --out prod.keys
 */

const fs = require('fs');
const path = require('path');

const {
    parseArgs,
    ensureDir,
    downloadToFile,
    isArchiveName,
    extractArchive,
    walkFiles,
    writeResult,
} = require('./shank_ports_common.cjs');

const DEFAULT_KEYS_URL = 'https://ninten2.ir/emulators/switch-firmware-keys/download/22';

function looksLikeProdKeys(text) {
    return /^\s*header_key\s*=/im.test(text) && /^\s*master_key_\w+\s*=/im.test(text);
}

function keyCount(text) {
    return (text.match(/^\s*[a-z0-9_]+\s*=/gim) || []).length;
}

/**
 * hacBrewPack checks every key's length. The keys archive of the site carries 33 keys with an
 * extra "00" at the end (34 hex digits instead of 32: mariko_master_kek_source_05..15,
 * master_kek_source_06..15), which makes hacBrewPack stop with
 * "Key (…) must be 32 hex digits!". Those trailing zeros are dropped; every other length
 * (32, 64, 512 for ssl_rsa_key, 1056 for eticket_rsa_keypair) is left alone.
 */
function normalizeProdKeys(text) {
    let fixed = 0;
    const lines = text.split(/\r?\n/).map((line) => {
        const m = line.match(/^(\s*)([A-Za-z0-9_]+)(\s*=\s*)([0-9a-fA-F]+)(\s*)$/);
        if (!m) return line;
        const [, pre, key, eq, value, post] = m;
        if (value.length === 34 && /00$/.test(value)) {
            fixed++;
            return `${pre}${key}${eq}${value.slice(0, 32)}${post}`;
        }
        return line;
    });
    return { text: lines.join('\n'), fixed };
}

async function run() {
    const params = parseArgs();
    const url = typeof params.url === 'string' && params.url ? params.url : DEFAULT_KEYS_URL;
    const outPath = path.resolve(params.out || 'prod.keys');
    const workDir = ensureDir(params.work || path.join(path.dirname(outPath), '.keys-work'));

    console.log(`🔑 Fetching prod.keys: ${url}`);
    const downloaded = path.join(workDir, 'keys-download');
    const dl = await downloadToFile(url, downloaded);
    console.log(`    📦 Got ${dl.size} bytes`);

    let searchRoot = dl.path;
    if (isArchiveName(dl.url || downloaded) || /^(PK|Rar!|7z)/i.test(fs.readFileSync(downloaded).subarray(0, 4).toString('latin1'))) {
        const extractDir = path.join(workDir, 'keys-extracted');
        fs.rmSync(extractDir, { recursive: true, force: true });
        console.log('    🗜️  Extracting...');
        extractArchive(downloaded, extractDir);
        searchRoot = extractDir;
    }

    const files = fs.existsSync(searchRoot) && fs.statSync(searchRoot).isFile() ? [searchRoot] : walkFiles(searchRoot);
    const candidates = files.filter((f) => {
        if (fs.statSync(f).size > 4 * 1024 * 1024) return false;
        if (!/\.(keys|txt|ini)$/i.test(f)) return false;
        try {
            return looksLikeProdKeys(fs.readFileSync(f, 'utf8'));
        } catch {
            return false;
        }
    });

    if (!candidates.length) {
        throw new Error('The download did not contain a prod.keys file (no header_key / master_key_ found).');
    }
    candidates.sort((a, b) => (/^prod\.keys$/i.test(path.basename(b)) ? 1 : 0) - (/^prod\.keys$/i.test(path.basename(a)) ? 1 : 0));

    const chosen = candidates[0];
    const rawText = fs.readFileSync(chosen, 'utf8');
    const { text, fixed } = normalizeProdKeys(rawText);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, text);
    console.log(
        `    ✅ prod.keys ready: ${path.basename(outPath)} (${keyCount(text)} keys` +
            (fixed ? `, ${fixed} keys with a trailing "00" fixed for hacBrewPack` : '') +
            ')'
    );

    // clean up the temporary download/extract folder
    try {
        fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
        /* ignore */
    }

    writeResult(null, { ok: true, keys: keyCount(text), source: url });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
