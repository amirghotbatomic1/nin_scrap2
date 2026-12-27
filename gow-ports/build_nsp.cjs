#!/usr/bin/env node

/**
 * Step 2 (NSP variant) of the God of War Collection Switch port pipeline: build the installable NSP.
 *
 * The NSP wraps the gow-collection-nx homebrew port like the Shank NSPs:
 *   - ExeFS: our small loader (loader/ folder, based on nx-hbloader) that runs as an application
 *     and starts sdmc:/switch/gow-nx/gow-nx.nro
 *   - RomFS: payload/ = the whole SD tree (gow-nx.nro, gow1.nro, gow2.nro, shaders/, lsfg/,
 *     game/PCSA00126/), plus payload_files.txt and payload_version. On the first launch the loader
 *     copies it to sdmc:/switch/gow-nx/ on the SD card; later launches skip the copy.
 *   - control: control.nacp (from nacp_template.bin) + 256x256 JPEG icon
 *   - hacBrewPack packs it with your own prod.keys (provided from the PROD_KEYS secret or the site).
 *
 * Usage:
 *   node build_nsp.cjs --port gow --input inputs/gow --loader loader --keys prod.keys \
 *        --kit kit --work work/gow --out out/gow
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    whichSync,
    httpGetText,
    downloadToFile,
    walkFiles,
    cleanFolderName,
    writeResult,
} = require('./gow_ports_common.cjs');

// ------------------------------------------------------------------ keys, as hacBrewPack wants them

function parseKeys(text) {
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*([0-9a-fA-F]+)\s*$/);
        if (m) entries.push({ name: m[1], value: m[2] });
    }
    return entries;
}

function packWithKeyset(hacbrewpack, baseArgs, keysetPath, keysText) {
    const entries = parseKeys(keysText);
    if (!entries.length) throw new Error('prod.keys has no keys in it.');
    const sizes = new Map();
    for (const e of entries) if (e.value.length === 34) sizes.set(e.name, 32);

    for (let attempt = 0; attempt < 100; attempt++) {
        const text =
            entries
                .map((e) => {
                    let v = e.value;
                    const want = sizes.get(e.name);
                    if (want && v.length !== want) v = v.length > want ? v.slice(0, want) : v.padEnd(want, '0');
                    return `${e.name} = ${v}`;
                })
                .join('\n') + '\n';
        fs.writeFileSync(keysetPath, text);

        const res = spawnSync(hacbrewpack, baseArgs, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
        const out = `${res.stdout || ''}${res.stderr || ''}`;
        const m = out.match(/Key \(([0-9a-fA-F]+)\) must be (\d+) hex digits/i);
        if (m && res.status !== 0) {
            const value = m[1].toLowerCase();
            const need = parseInt(m[2], 10);
            const hit = entries.find((e) => e.value.toLowerCase() === value);
            if (hit && sizes.get(hit.name) !== need) {
                console.log(`    🔑 hacBrewPack wants ${hit.name} at ${need} hex digits (it has ${hit.value.length})`);
                sizes.set(hit.name, need);
                continue;
            }
        }
        process.stdout.write(out);
        return res;
    }
    throw new Error('hacBrewPack kept refusing the keyset after 100 corrections.');
}

const NACPTEMPLATE_URL =
    'https://raw.githubusercontent.com/zhtipu/nx-porting-kit/main/resources/nacp_template.bin';

// ------------------------------------------------------------------ helpers

function findToolInDir(dir, exeName) {
    if (!dir || !fs.existsSync(dir)) return null;
    const hits = walkFiles(dir).filter((f) => path.basename(f).toLowerCase() === exeName.toLowerCase());
    hits.sort((a, b) => a.length - b.length);
    return hits[0] || null;
}

function resolveExecutable(kitDir, name) {
    const exeName = process.platform === 'win32' ? `${name}.exe` : name;
    const bundled = findToolInDir(kitDir, exeName);
    if (bundled) return path.resolve(bundled);
    if (whichSync(name)) return name;
    return null;
}

async function fetchTo(url, dest) {
    console.log(`    📥 ${url}`);
    let lastErr = null;
    for (let i = 0; i < 6; i++) {
        try {
            const res = await downloadToFile(url, dest);
            console.log(`       ↳ ${path.basename(dest)} (${formatBytes(res.size)})`);
            return res.path;
        } catch (err) {
            lastErr = err;
            console.log(`       ↳ retry ${i + 1}/6: ${err.message}`);
            await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
        }
    }
    throw lastErr;
}

function findFileCI(dir, relativeName) {
    const wanted = relativeName.toLowerCase();
    const hit = walkFiles(dir).find(
        (f) => path.relative(dir, f).split(path.sep).join('/').toLowerCase() === wanted
    );
    return hit || null;
}

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else fs.copyFileSync(from, to);
    }
}

function moveDir(src, dest) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
        fs.renameSync(src, dest);
    } catch {
        copyDir(src, dest);
        fs.rmSync(src, { recursive: true, force: true });
    }
}

// ------------------------------------------------------------------ control data

function makeNacp(templatePath, title, publisher, version, titleId) {
    const d = Buffer.from(fs.readFileSync(templatePath));
    if (d.length < 0x3080) throw new Error('nacp_template.bin looks wrong (too small).');

    const name = Buffer.from(title, 'utf-8').subarray(0, 0x1ff);
    const pub = Buffer.from(publisher, 'utf-8').subarray(0, 0xff);
    for (let lang = 0; lang < 12; lang++) {
        const base = lang * 0x300;
        d.fill(0, base, base + 0x300);
        name.copy(d, base);
        pub.copy(d, base + 0x200);
    }
    Buffer.from(version, 'ascii').copy(d, 0x3060, 0, 15);
    d.writeUInt32LE(1, 0x302c);
    const tid = BigInt(`0x${titleId}`);
    d.writeBigUInt64LE(tid, 0x3038);
    d.writeBigUInt64LE(tid + 0x1000n, 0x3070);
    d.writeBigUInt64LE(tid, 0x3078);
    d.writeBigUInt64LE(tid, 0x30b0);
    return d;
}

const ICON_PY = `
import os
import sys
from PIL import Image, ImageDraw, ImageFont

# args: <game icon> <out jpeg> <brand text, empty for none>
src, dest = sys.argv[1], sys.argv[2]
brand = sys.argv[3].strip() if len(sys.argv) > 3 else ""

S = 256
BAR_H = 40

icon = Image.open(src)
sizes = getattr(icon, "info", {}).get("sizes")
if sizes:
    try:
        icon.size = max(sizes, key=lambda s: s[0] * s[1])
    except Exception:
        pass
icon = icon.convert("RGBA")
canvas = Image.new("RGB", icon.size, (0, 0, 0))
canvas.paste(icon, mask=icon.split()[3])
canvas = canvas.resize((S, S), Image.LANCZOS).convert("RGBA")

if brand:
    overlay = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(overlay)
    d.rectangle([0, S - BAR_H, S, S], fill=(10, 12, 18, 225))

    font = None
    for font_path in (
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/segoeuib.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
        "/System/Library/Fonts/Supplemental/Verdana Bold.ttf",
    ):
        try:
            if os.path.isfile(font_path):
                font = ImageFont.truetype(font_path, 22)
                break
        except Exception:
            pass
    if font is None:
        try:
            font = ImageFont.load_default(size=22)
        except TypeError:
            font = ImageFont.load_default()

    bbox = d.textbbox((0, 0), brand, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = (S - tw) // 2 - bbox[0]
    ty = S - BAR_H + (BAR_H - th) // 2 - bbox[1]
    d.text((tx + 1, ty + 1), brand, font=font, fill=(0, 0, 0, 170))
    d.text((tx, ty), brand, font=font, fill=(255, 255, 255, 255))
    canvas = Image.alpha_composite(canvas, overlay)

out = canvas.convert("RGB")
out.save(dest, "JPEG", quality=95, progressive=False, optimize=False, subsampling=0)
print("icon ok", out.size, "brand:", brand or "none")
`;

function makeIconJavaScript(src, dest, workDir, brand = '') {
    const pyFile = path.join(workDir, 'make_icon.py');
    fs.writeFileSync(pyFile, ICON_PY);
    const pythons = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
    for (const py of pythons) {
        if (!whichSync(py)) continue;
        const res = spawnSync(py, [pyFile, src, dest, brand || ''], { stdio: 'inherit' });
        if (res.status === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1000) return;
    }
    throw new Error('Could not make the icon (needs Python with Pillow: pip install pillow).');
}

// ------------------------------------------------------------------ main

async function run() {
    const params = parseArgs();
    const portId = params.port || 'gow';
    const cfg = portConfig(portId);
    const titleId = String(params['title-id'] || cfg.nspTitleId || '').toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(titleId)) throw new Error(`Invalid NSP title ID: ${titleId}`);

    const inputDir = path.resolve(params.input || path.join('inputs', portId));
    const loaderDir = path.resolve(params.loader || 'loader');
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const kitDir = params.kit || process.env.NXPK_KIT || '';
    const keysPath = params.keys || process.env.PROD_KEYS_PATH || '';

    console.log(`\n🎮 Building ${cfg.title} NSP (${cfg.portRepo} @ ${cfg.version}, title ${titleId})`);
    const inputFile = path.join(inputDir, 'input.json');
    if (!fs.existsSync(inputFile)) throw new Error(`input.json was not found in ${inputDir} (run download_game.cjs first).`);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (input.skip) {
        console.log(`⏭️  ${cfg.title}: input was marked skip, nothing to build.`);
        return;
    }
    if (!keysPath || !fs.existsSync(keysPath)) throw new Error('--keys (prod.keys) was not found.');

    const hacbrewpack = resolveExecutable(kitDir, 'hacbrewpack');
    if (!hacbrewpack) {
        throw new Error('hacbrewpack.exe was not found. Put the extracted NXPortingKit folder in --kit or add hacBrewPack to PATH.');
    }
    console.log(`    🧰 hacBrewPack: ${hacbrewpack}`);

    const portDir = path.resolve(inputDir, input.portDir || 'port');
    const gameDir = path.resolve(inputDir, input.gameDir || 'game');
    if (!fs.existsSync(portDir)) throw new Error(`Port folder not found: ${portDir}`);
    if (!fs.existsSync(gameDir)) throw new Error(`Game folder not found: ${gameDir}`);

    // ---------------------------------------------------------------- validate inputs
    const requiredPortFiles = ['gow-nx.nro', 'gow1.nro', 'gow2.nro', 'shaders/shaders.pak', 'shaders/shaders_dk.pak'];
    const portFilesFound = {};
    for (const rel of requiredPortFiles) {
        const hit = findFileCI(portDir, rel);
        if (!hit) throw new Error(`The port package is missing ${rel} (is it the gow-collection-nx release zip?).`);
        portFilesFound[rel] = hit;
    }
    const eboot = findFileCI(gameDir, 'eboot.bin');
    if (!eboot) throw new Error(`The game folder (${gameDir}) has no eboot.bin.`);
    const gow1Psarc = walkFiles(gameDir).find((f) => path.basename(f).toLowerCase() === 'gow1_psp2_scea.psarc');
    const gow2Psarc = walkFiles(gameDir).find((f) => path.basename(f).toLowerCase() === 'gow2_psp2_scea.psarc');
    if (!gow1Psarc || !gow2Psarc) {
        throw new Error('The game folder is missing exec/gow1_psp2_SCEA.psarc or exec/gow2_psp2_SCEA.psarc.');
    }

    // Icon source: --icon, else the cover inside the game folder, else the Vita icon0.png
    let iconSrc = params.icon && fs.existsSync(String(params.icon)) ? path.resolve(String(params.icon)) : null;
    if (!iconSrc) {
        const coverHit = walkFiles(gameDir).find((f) => /^pcsa00126\.(jpg|jpeg|png)$/i.test(path.basename(f)));
        const iconHit = findFileCI(gameDir, 'sce_sys/icon0.png');
        iconSrc = coverHit || iconHit || null;
    }
    if (!iconSrc) throw new Error('No icon source found (pass --icon or keep PCSA00126.jpg in the game folder).');
    const iconCopy = path.join(workDir, `icon-src${path.extname(iconSrc) || '.jpg'}`);
    fs.copyFileSync(iconSrc, iconCopy);

    const lsfgHit = walkFiles(portDir).find((f) => path.basename(f) === 'manifest.bin');
    let lsfgDir = null;
    if (lsfgHit) {
        const variantDir = path.dirname(lsfgHit);
        const root = path.dirname(variantDir);
        if (path.basename(root).toLowerCase() === 'lsfg') lsfgDir = root;
    }

    // ---------------------------------------------------------------- stage: exefs + romfs + control
    const stage = path.join(workDir, 'nsp_stage');
    fs.rmSync(stage, { recursive: true, force: true });
    for (const d of ['exefs', 'romfs', 'control', 'out', 'nca', 'temp', 'backup']) {
        ensureDir(path.join(stage, d));
    }

    // loader (ExeFS main + main.npdm)
    const loaderMain = walkFiles(loaderDir).find((f) => path.basename(f).toLowerCase() === 'main');
    const loaderNpdm = walkFiles(loaderDir).find((f) => path.basename(f).toLowerCase() === 'main.npdm');
    if (!loaderMain || !loaderNpdm) throw new Error('The loader folder did not contain main and main.npdm');
    fs.copyFileSync(loaderMain, path.join(stage, 'exefs', 'main'));
    fs.copyFileSync(loaderNpdm, path.join(stage, 'exefs', 'main.npdm'));

    // RomFS payload: the whole SD tree under switch/gow-nx/
    const payloadDir = ensureDir(path.join(stage, 'romfs', 'payload'));
    for (const rel of ['gow-nx.nro', 'gow1.nro', 'gow2.nro']) {
        fs.copyFileSync(portFilesFound[rel], path.join(payloadDir, rel));
    }
    const payloadShaders = ensureDir(path.join(payloadDir, 'shaders'));
    fs.copyFileSync(portFilesFound['shaders/shaders.pak'], path.join(payloadShaders, 'shaders.pak'));
    fs.copyFileSync(portFilesFound['shaders/shaders_dk.pak'], path.join(payloadShaders, 'shaders_dk.pak'));
    if (lsfgDir) {
        console.log('    🎞️  Copying lsfg frame generation shaders from the release...');
        copyDir(lsfgDir, path.join(payloadDir, 'lsfg'));
    }
    const gameFolderName = cfg.gameFolder || 'PCSA00126';
    console.log(`    📁 Moving the game files under payload/game/${gameFolderName}/...`);
    moveDir(gameDir, path.join(payloadDir, 'game', gameFolderName));

    // manifest for the loader + version marker
    const payloadFiles = walkFiles(payloadDir)
        .map((f) => path.relative(payloadDir, f).split(path.sep).join('/'))
        .sort();
    fs.writeFileSync(path.join(stage, 'romfs', 'payload_files.txt'), payloadFiles.join('\n') + '\n');
    fs.writeFileSync(path.join(stage, 'romfs', 'payload_version'), String(cfg.version || '1'));
    console.log(`    📦 RomFS payload: ${payloadFiles.length} files`);

    // control data
    const templatePath = path.join(workDir, 'nacp_template.bin');
    if (!fs.existsSync(templatePath)) await fetchTo(NACPTEMPLATE_URL, templatePath);
    const nacp = makeNacp(
        templatePath,
        cfg.title,
        cfg.publisher || `github.com/${cfg.portRepo.split('/')[0]}`,
        cfg.version,
        titleId
    );
    fs.writeFileSync(path.join(stage, 'control', 'control.nacp'), nacp);
    const brand = params['no-branding'] === true || params['no-branding'] === 'true' ? '' : cfg.brand || '';
    makeIconJavaScript(iconCopy, path.join(stage, 'control', 'icon_AmericanEnglish.dat'), workDir, brand);

    // pack
    console.log('    📦 Packing the NSP with hacBrewPack (this takes a few minutes)...');
    const keysetPath = path.join(workDir, 'prod.keys.hacbrewpack');
    const rawKeys = fs.readFileSync(keysPath, 'utf8');
    {
        const entries = parseKeys(rawKeys);
        const odd = entries.filter((e) => e.value.length === 34).length;
        console.log(`    🔑 keyset: ${entries.length} keys${odd ? `, ${odd} with a stray extra byte (fixed)` : ''}`);
    }
    const packArgs = [
        '--keyset',
        path.resolve(keysetPath),
        '--titleid',
        titleId.toLowerCase(),
        '--exefsdir',
        'exefs',
        '--romfsdir',
        'romfs',
        '--controldir',
        'control',
        '--nologo',
        '--nspdir',
        'out',
        '--ncadir',
        'nca',
        '--tempdir',
        'temp',
        '--backupdir',
        'backup',
    ];
    const previousCwd = process.cwd();
    process.chdir(stage);
    let packRes;
    try {
        packRes = packWithKeyset(hacbrewpack, packArgs, keysetPath, rawKeys);
    } finally {
        process.chdir(previousCwd);
    }
    if (packRes.status !== 0) throw new Error(`hacBrewPack exited with code ${packRes.status}`);

    const built = fs.readdirSync(path.join(stage, 'out')).filter((f) => /\.nsp$/i.test(f));
    if (!built.length) throw new Error('hacBrewPack finished but no NSP came out (check prod.keys).');

    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const finalPath = path.join(outDir, `${safeTitle} [${titleId}][v${cfg.version}].nsp`);
    fs.copyFileSync(path.join(stage, 'out', built[0]), finalPath);
    const size = fs.statSync(finalPath).size;
    console.log(`    ✅ NSP ready: ${path.basename(finalPath)} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        titleId,
        version: cfg.version,
        nsp: path.basename(finalPath),
        package: path.basename(finalPath),
        size,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
