#!/usr/bin/env node

/**
 * Step 2 of the God of War Collection Switch port pipeline: assemble the SD-card package.
 *
 * The port itself is prebuilt by gerisson1996/gow-collection-nx (release gow-nx.zip):
 *   gow-nx.nro (launcher), gow1.nro, gow2.nro, shaders/shaders.pak, shaders/shaders_dk.pak, lsfg/
 * The game data comes from the user's own PCSA00126 copy.
 *
 * The SD layout matches the port's README (sdmc:/switch/gow-nx/):
 *   switch/gow-nx/gow-nx.nro
 *   switch/gow-nx/gow1.nro
 *   switch/gow-nx/gow2.nro
 *   switch/gow-nx/shaders/shaders.pak
 *   switch/gow-nx/shaders/shaders_dk.pak
 *   switch/gow-nx/lsfg/...
 *   switch/gow-nx/game/PCSA00126/...
 *
 * Output: <out>/God_of_War_Collection_Homebrew_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port gow --input build/inputs/gow --work work/gow --out out/gow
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
} = require('./gow_ports_common.cjs');

function findFileCI(dir, relativeName) {
    const wanted = relativeName.toLowerCase();
    const hit = walkFiles(dir).find((f) => path.relative(dir, f).split(path.sep).join('/').toLowerCase() === wanted);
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

function run() {
    const params = parseArgs();
    const portId = params.port || 'gow';
    const cfg = portConfig(portId);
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
        'gow-nx.nro',
        'gow1.nro',
        'gow2.nro',
        'shaders/shaders.pak',
        'shaders/shaders_dk.pak',
    ];
    const portFilesFound = {};
    for (const rel of requiredPortFiles) {
        const hit = findFileCI(portDir, rel);
        if (!hit) throw new Error(`The port package is missing ${rel} (is it the gow-collection-nx release zip?).`);
        portFilesFound[rel] = hit;
    }
    const lsfgDir = walkFiles(portDir).length
        ? (() => {
              const hit = walkFiles(portDir).find((f) => path.basename(f) === 'manifest.bin');
              if (!hit) return null;
              // lsfg/<Variant>/manifest.bin -> go up two levels
              const variantDir = path.dirname(hit);
              const root = path.dirname(variantDir);
              return path.basename(root).toLowerCase() === 'lsfg' ? root : null;
          })()
        : null;

    // ---------------------------------------------------------------- validate game files
    const gameFolderName = cfg.gameFolder || 'PCSA00126';
    const eboot = findFileCI(gameDir, 'eboot.bin');
    if (!eboot) throw new Error(`The game folder (${gameDir}) has no eboot.bin.`);
    const gow1Psarc = walkFiles(gameDir).find((f) => path.basename(f).toLowerCase() === 'gow1_psp2_scea.psarc');
    const gow2Psarc = walkFiles(gameDir).find((f) => path.basename(f).toLowerCase() === 'gow2_psp2_scea.psarc');
    if (!gow1Psarc || !gow2Psarc) {
        throw new Error('The game folder is missing exec/gow1_psp2_SCEA.psarc or exec/gow2_psp2_SCEA.psarc.');
    }
    const totalGameBytes = fs
        .readdirSync(gameDir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .reduce((sum, e) => sum + fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size, 0);
    console.log(`    🎮 Game files: ${formatBytes(totalGameBytes)} (${gameFolderName})`);

    // ---------------------------------------------------------------- stage the SD tree
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const appDir = path.join(stageRoot, 'switch', cfg.folder || 'gow-nx');
    const shadersDir = ensureDir(path.join(appDir, 'shaders'));

    for (const rel of ['gow-nx.nro', 'gow1.nro', 'gow2.nro']) {
        fs.copyFileSync(portFilesFound[rel], path.join(appDir, rel));
    }
    fs.copyFileSync(portFilesFound['shaders/shaders.pak'], path.join(shadersDir, 'shaders.pak'));
    fs.copyFileSync(portFilesFound['shaders/shaders_dk.pak'], path.join(shadersDir, 'shaders_dk.pak'));
    if (lsfgDir) {
        console.log('    🎞️  Copying lsfg frame generation shaders from the release...');
        copyDir(lsfgDir, path.join(appDir, 'lsfg'));
    }
    console.log('    📁 Placing the game files under game/' + gameFolderName + '/...');
    moveDir(gameDir, path.join(appDir, 'game', gameFolderName));

    // ---------------------------------------------------------------- zip (store, fast)
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = cfg.platformDefault === 'Homebrew' ? 'Homebrew' : (cfg.platformDefault || 'Switch').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    console.log('    🗜️  Zipping switch/gow-nx (stored, no recompression)...');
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
    try {
        fs.rmSync(path.join(gameDir, '..', path.basename(gameDir)), { recursive: true, force: true });
    } catch {
        /* ignore */
    }

    const size = fs.statSync(zipPath).size;
    console.log(`    ✅ Package ready: ${zipName} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        version: cfg.version,
        titleId: cfg.gameTitleIds?.[0] || null,
        package: zipName,
        size,
        folder: `switch/${cfg.folder || 'gow-nx'}`,
    });
}

run();
