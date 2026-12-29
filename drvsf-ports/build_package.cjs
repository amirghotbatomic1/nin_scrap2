#!/usr/bin/env node

/**
 * Step 2 of the Driver: San Francisco (DRVSF-NX) Switch port pipeline: assemble the SD-card package.
 *
 * The port itself is prebuilt by YottaImoto/DRVSF-NX (release DRVSF-NX-1.0.0.zip):
 *   drvsf-nx.nro, drvsf-nx.toml, deko3d_shaders.bin, deko3d_shaders.bin.idx, pipeline_list.bin
 * The game data comes from the user's own Xbox 360 copy:
 *   Default.xex, Install/, Locale/, media/
 *
 * The SD layout matches the port's README (sdmc:/switch/drvsf-nx/):
 *   switch/drvsf-nx/drvsf-nx.nro
 *   switch/drvsf-nx/drvsf-nx.toml
 *   switch/drvsf-nx/deko3d_shaders.bin
 *   switch/drvsf-nx/deko3d_shaders.bin.idx
 *   switch/drvsf-nx/pipeline_list.bin
 *   switch/drvsf-nx/game_root/Default.xex
 *   switch/drvsf-nx/game_root/Install/...
 *   switch/drvsf-nx/game_root/Locale/...
 *   switch/drvsf-nx/game_root/media/...
 *
 * Output: <out>/Driver_San_Francisco_Homebrew_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port drvsf --input build/inputs/drvsf --work work/drvsf --out out/drvsf
 */

const fs = require('fs');
const path = require('path');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    whichSync,
    runCmd,
    walkFiles,
    cleanFolderName,
    writeResult,
} = require('./drvsf_ports_common.cjs');

function findFileCI(dir, relativeName) {
    const wanted = relativeName.toLowerCase();
    const hit = walkFiles(dir).find((f) => path.relative(dir, f).split(path.sep).join('/').toLowerCase() === wanted);
    return hit || null;
}

function findChildCI(dir, name) {
    const wanted = name.toLowerCase();
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name.toLowerCase() === wanted);
    return hit ? path.join(dir, hit.name) : null;
}

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else if (entry.isFile()) fs.copyFileSync(from, to);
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

function run() {
    const params = parseArgs();
    const portId = params.port || 'drvsf';
    const cfg = portConfig(portId);
    const folder = cfg.folder || 'drvsf-nx';
    const inputDir = path.resolve(params.input || path.join('build', 'inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));

    const inputFile = path.join(inputDir, 'input.json');
    if (!fs.existsSync(inputFile)) throw new Error(`input.json was not found in ${inputDir} (run download_game.cjs first).`);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (input.skip) {
        console.log(`⏭️  ${cfg.title}: input was marked skip, nothing to build.`);
        return;
    }

    const portDir = path.resolve(inputDir, input.portDir || 'port');
    const gameDir = path.resolve(inputDir, input.gameDir || 'game');
    console.log(`\n🎮 Building ${cfg.title} SD package (${cfg.portRepo} @ ${cfg.version})`);

    if (!fs.existsSync(portDir)) throw new Error(`Port folder not found: ${portDir}`);
    if (!fs.existsSync(gameDir)) throw new Error(`Game folder not found: ${gameDir}`);

    // ---------------------------------------------------------------- validate port package
    const requiredPortFiles = [
        'drvsf-nx.nro',
        'drvsf-nx.toml',
        'deko3d_shaders.bin',
        'deko3d_shaders.bin.idx',
        'pipeline_list.bin',
    ];
    const portFilesFound = {};
    for (const rel of requiredPortFiles) {
        const hit = findFileCI(portDir, rel);
        if (!hit) throw new Error(`The port package is missing ${rel} (is it the YottaImoto/DRVSF-NX release zip?).`);
        portFilesFound[rel] = hit;
    }

    // ---------------------------------------------------------------- validate game files
    const xex = findChildCI(gameDir, 'default.xex');
    if (!xex || !fs.statSync(xex).isFile()) throw new Error(`The game folder (${gameDir}) has no Default.xex.`);
    for (const sub of ['Install', 'Locale', 'media']) {
        const hit = findChildCI(gameDir, sub);
        if (!hit || !fs.statSync(hit).isDirectory()) {
            throw new Error(`The game folder (${gameDir}) is missing the ${sub}/ folder.`);
        }
    }
    const totalGameBytes = walkFiles(gameDir).reduce((sum, f) => sum + fs.statSync(f).size, 0);
    console.log(`    🎮 Game files: ${formatBytes(totalGameBytes)} (Default.xex + Install/ + Locale/ + media/)`);

    // ---------------------------------------------------------------- stage the SD tree
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const appDir = path.join(stageRoot, 'switch', folder);
    ensureDir(appDir);

    for (const rel of requiredPortFiles) {
        fs.copyFileSync(portFilesFound[rel], path.join(appDir, rel));
    }
    console.log('    📁 Placing the game files under game_root/...');
    const gameRoot = ensureDir(path.join(appDir, 'game_root'));
    // Keep the README's exact names even when the dump has another letter case.
    fs.copyFileSync(xex, path.join(gameRoot, 'Default.xex'));
    for (const name of ['Install', 'Locale', 'media']) {
        copyDir(findChildCI(gameDir, name), path.join(gameRoot, name));
    }

    // ---------------------------------------------------------------- zip (store, fast)
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = cfg.platformDefault === 'Homebrew' ? 'Homebrew' : (cfg.platformDefault || 'Switch').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    console.log('    🗜️  Zipping switch/' + folder + ' (stored, no recompression)...');
    if (whichSync('zip')) {
        runCmd('zip', ['-r', '-0', '-q', zipPath, 'switch'], { cwd: stageRoot });
    } else if (whichSync('7z')) {
        runCmd('7z', ['a', '-tzip', '-mx=0', '-mmt=on', zipPath, 'switch'], { cwd: stageRoot });
    } else {
        throw new Error('No zip/7z tool found. Install zip or p7zip-full.');
    }
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 1024) {
        throw new Error('The package zip was not created.');
    }

    // free the staged copy (the zip is what gets uploaded)
    fs.rmSync(stageRoot, { recursive: true, force: true });

    const size = fs.statSync(zipPath).size;
    console.log(`    ✅ Package ready: ${zipName} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        version: cfg.version,
        portRepo: cfg.portRepo,
        titleId: cfg.gameTitleId || null,
        package: zipName,
        size,
        folder: `switch/${folder}`,
    });
}

try {
    run();
} catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
}
