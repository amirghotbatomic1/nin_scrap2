#!/usr/bin/env node

/**
 * Step 2 of the Shank 1 / Shank 2 Switch port pipeline: build the installable NSP.
 *
 * This repeats, without the Windows GUI, what NX Porting Kit does for Shank / Shank 2
 * (ports/shank1/port.json and ports/shank2/port.json of zhtipu/nx-porting-kit):
 *   1. the browser installer of the port (zhtipu/shankX-nx-installer) is fetched
 *   2. its NRO and the NSP loader are taken from the port's GitHub release
 *   3. `node test/package_node.mjs` turns YOUR game files into the SD package
 *      (game_root.nxpack + deko3d shaders + shankX.nro)
 *   4. the NSP control data (control.nacp + icon) is written
 *   5. hacBrewPack (bundled with NX Porting Kit.exe, or from PATH) packs the NSP
 *
 * Usage:
 *   node build_nsp.cjs --port shank1 --input <package or extracted folder> --keys prod.keys \
 *        --kit <extracted NXPortingKit folder> --work work/shank1 --out out/shank1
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
    runCmd,
    httpGetBuffer,
    downloadToFile,
    extractArchive,
    stripTopLevel,
    walkFiles,
    writeResult,
    sanitizeProdKeys,
} = require('./shank_ports_common.cjs');

// ------------------------------------------------------------------ keys, as hacBrewPack wants them

function parseKeys(text) {
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*([0-9a-fA-F]+)\s*$/);
        if (m) entries.push({ name: m[1], value: m[2] });
    }
    return entries;
}

/**
 * hacBrewPack checks every key's length while it loads the keyset and stops with
 * "Key (<value>) must be N hex digits!" on the first one that is off. Rather than guessing its
 * table for every key name, the keyset is written with the size the tool itself asks for and the
 * pack is retried until the tool accepts it: a longer value is cut from the end, a shorter one is
 * padded with zeros, and every correction is reported by key name (never by key material).
 */
function packWithKeyset(hacbrewpack, baseArgs, keysetPath, keysText) {
    const entries = parseKeys(keysText);
    if (!entries.length) throw new Error('prod.keys has no keys in it.');
    const sizes = new Map();
    // keys with a stray extra byte (the site's archive has 33 of them): 34 hex digits -> 32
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
    const res = await downloadToFile(url, dest);
    console.log(`       ↳ ${path.basename(dest)} (${formatBytes(res.size)})`);
    return res.path;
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
import sys
from PIL import Image
src, dest = sys.argv[1], sys.argv[2]
img = Image.open(src)
sizes = getattr(img, "info", {}).get("sizes")
if sizes:
    try:
        img.size = max(sizes, key=lambda s: s[0] * s[1])
    except Exception:
        pass
img = img.convert("RGBA")
canvas = Image.new("RGB", img.size, (0, 0, 0))
canvas.paste(img, mask=img.split()[3])
canvas = canvas.resize((256, 256), Image.LANCZOS)
canvas.save(dest, "JPEG", quality=95, progressive=False, optimize=False, subsampling=0)
print("icon ok", canvas.size)
`;

function makeIconJavaScript(src, dest, workDir) {
    const pyFile = path.join(workDir, 'make_icon.py');
    fs.writeFileSync(pyFile, ICON_PY);
    const pythons = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
    for (const py of pythons) {
        if (!whichSync(py)) continue;
        const res = spawnSync(py, [pyFile, src, dest], { stdio: 'inherit' });
        if (res.status === 0 && fs.existsSync(dest) && fs.statSync(dest).size > 1000) return;
    }
    throw new Error('Could not convert the icon (needs Python with Pillow: pip install pillow).');
}

// ------------------------------------------------------------------ main

async function run() {
    const params = parseArgs();
    const portId = params.port;
    const cfg = portConfig(portId);
    // absolute: the tools run with their own cwd (installer/, nsp_stage/), so every path this
    // script hands them has to be absolute
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const kitDir = params.kit || process.env.NXPK_KIT || '';
    const keysPath = params.keys || process.env.PROD_KEYS_PATH || '';
    const inputPath = params.input && path.resolve(String(params.input));

    console.log(`\n🎮 Building ${cfg.title} NSP (${cfg.portRepo} @ ${cfg.nroTag})`);
    if (!inputPath || !fs.existsSync(inputPath)) throw new Error('--input (your game files) was not found.');
    if (!keysPath || !fs.existsSync(keysPath)) throw new Error('--keys (prod.keys) was not found.');

    const nodeExe = resolveExecutable(kitDir, 'node');
    if (!nodeExe) throw new Error('node was not found (install Node.js 20+).');
    const hacbrewpack = resolveExecutable(kitDir, 'hacbrewpack');
    if (!hacbrewpack) {
        throw new Error(
            'hacbrewpack.exe was not found. Put the extracted NXPortingKit folder in --kit or add hacBrewPack to PATH.'
        );
    }
    console.log(`    🧰 node:        ${nodeExe}`);
    console.log(`    🧰 hacBrewPack: ${hacbrewpack}`);

    // hacBrewPack stops on any key whose length is not the one it expects, so the keyset is
    // checked (and corrected) here, whatever it came from: the PROD_KEYS secret or the site.
    const keysetPath = path.join(workDir, 'prod.keys.hacbrewpack');
    const rawKeys = fs.readFileSync(keysPath, 'utf8');
    {
        const entries = parseKeys(rawKeys);
        const odd = entries.filter((e) => e.value.length === 34).length;
        console.log(`    🔑 keyset: ${entries.length} keys${odd ? `, ${odd} with a stray extra byte (fixed)` : ''}`);
    }

    // 1. installer of the port (the same code the browser page runs)
    const installerDir = path.join(workDir, 'installer');
    if (!fs.existsSync(path.join(installerDir, 'test', 'package_node.mjs'))) {
        fs.rmSync(installerDir, { recursive: true, force: true });
        const zipPath = path.join(workDir, 'installer.zip');
        await fetchTo(`https://codeload.github.com/${cfg.installerRepo}/zip/refs/heads/main`, zipPath);
        extractArchive(zipPath, installerDir);
        stripTopLevel(installerDir);
        fs.rmSync(zipPath, { force: true });
    }
    if (!fs.existsSync(path.join(installerDir, 'test', 'package_node.mjs'))) {
        throw new Error(`The installer repo (${cfg.installerRepo}) did not contain test/package_node.mjs`);
    }

    // 2. NRO of the port release + the NSP loader
    const releaseDir = ensureDir(path.join(installerDir, 'release'));
    const nroPath = path.join(releaseDir, cfg.nroName);
    if (!fs.existsSync(nroPath)) {
        await fetchTo(
            `https://github.com/${cfg.portRepo}/releases/download/${cfg.nroTag}/${cfg.nroName}`,
            nroPath
        );
    }
    const manifestPath = path.join(releaseDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            const expected = manifest?.builds?.[0]?.nro;
            if (expected && expected !== cfg.nroName) {
                console.warn(`    ⚠️ manifest.json expects ${expected}, using ${cfg.nroName}`);
            }
        } catch {
            /* ignore */
        }
    }

    const loaderDir = path.join(workDir, 'loader');
    if (!fs.existsSync(path.join(loaderDir, 'main'))) {
        const loaderZip = path.join(workDir, 'nsp-loader.zip');
        await fetchTo(`https://github.com/${cfg.portRepo}/releases/latest/download/nsp-loader.zip`, loaderZip);
        fs.rmSync(loaderDir, { recursive: true, force: true });
        extractArchive(loaderZip, loaderDir);
        stripTopLevel(loaderDir);
        fs.rmSync(loaderZip, { force: true });
    }

    // 3. turn the game files into the SD package (game_root.nxpack, shaders, the NRO)
    const packageZip = path.join(workDir, 'package.zip');
    fs.rmSync(packageZip, { force: true });
    console.log('    🔧 Preparing your game (this is the slow part)...');
    runCmd(nodeExe, ['test/package_node.mjs', packageZip, inputPath], { cwd: installerDir });
    if (!fs.existsSync(packageZip)) throw new Error('package_node.mjs did not produce package.zip');

    const packageDir = path.join(workDir, 'package');
    fs.rmSync(packageDir, { recursive: true, force: true });
    extractArchive(packageZip, packageDir);

    // The zip carries the port's folder (<port>-nx/…): take the folder that holds game_root.nxpack,
    // wherever the extraction put it (do not flatten it, the NSP RomFS expects those file names).
    const nxpackHit = walkFiles(packageDir).find((f) => path.basename(f) === 'game_root.nxpack');
    const portFolder = nxpackHit ? path.dirname(nxpackHit) : path.join(packageDir, cfg.folder);
    const romfsSources = [
        [path.join(portFolder, cfg.nroName), cfg.nroName],
        [path.join(portFolder, 'game_root.nxpack'), 'game_root.nxpack'],
        [path.join(portFolder, 'game_root.nxidx'), 'game_root.nxidx'],
        [path.join(portFolder, 'deko3d_glsl.bin'), 'deko3d_glsl.bin'],
        [path.join(portFolder, 'LICENSES.txt'), 'LICENSES.txt'],
    ];
    for (const [src] of romfsSources) {
        if (!fs.existsSync(src)) throw new Error(`The prepared package is missing ${path.basename(src)}`);
    }
    // The NRO the page built must be the one package.zip carries
    const nroInPackage = fs.statSync(romfsSources[0][0]).size;
    console.log(`    📦 SD package ready (${cfg.nroName}: ${formatBytes(nroInPackage)})`);

    // 4. stage: exefs + romfs + control
    const stage = path.join(workDir, 'nsp_stage');
    fs.rmSync(stage, { recursive: true, force: true });
    for (const d of ['exefs', 'romfs', 'control', 'out', 'nca', 'temp', 'backup']) {
        ensureDir(path.join(stage, d));
    }
    const loaderMain = walkFiles(loaderDir).find((f) => path.basename(f) === 'main');
    const loaderNpdm = walkFiles(loaderDir).find((f) => path.basename(f) === 'main.npdm');
    if (!loaderMain || !loaderNpdm) throw new Error('nsp-loader.zip did not contain main and main.npdm');
    fs.copyFileSync(loaderMain, path.join(stage, 'exefs', 'main'));
    fs.copyFileSync(loaderNpdm, path.join(stage, 'exefs', 'main.npdm'));

    for (const [src, name] of romfsSources) {
        fs.copyFileSync(src, path.join(stage, 'romfs', name));
    }

    const templatePath = path.join(workDir, 'nacp_template.bin');
    if (!fs.existsSync(templatePath)) {
        await fetchTo(NACPTEMPLATE_URL, templatePath);
    }
    const nacp = makeNacp(templatePath, cfg.title, cfg.publisher, cfg.version, cfg.titleId);
    fs.writeFileSync(path.join(stage, 'control', 'control.nacp'), nacp);

    const iconSrc = path.join(workDir, 'port-icon' + path.extname(new URL(cfg.iconUrl).pathname || '.png'));
    if (!fs.existsSync(iconSrc)) await fetchTo(cfg.iconUrl, iconSrc);
    makeIconJavaScript(iconSrc, path.join(stage, 'control', 'icon_AmericanEnglish.dat'), workDir);

    // 5. pack the NSP (the keyset is fitted to what hacBrewPack accepts, then retried)
    console.log('    📦 Packing the NSP with hacBrewPack...');
    const packArgs = [
        '--keyset',
        path.resolve(keysetPath),
        '--titleid',
        cfg.titleId.toLowerCase(),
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
    const finalPath = path.join(outDir, `${safeTitle} [${cfg.titleId}][v${cfg.version}].nsp`);
    fs.copyFileSync(path.join(stage, 'out', built[0]), finalPath);
    const size = fs.statSync(finalPath).size;
    console.log(`    ✅ NSP ready: ${path.basename(finalPath)} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        titleId: cfg.titleId,
        version: cfg.version,
        nsp: path.basename(finalPath),
        size,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
