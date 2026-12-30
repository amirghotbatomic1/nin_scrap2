#!/usr/bin/env node

/**
 * Step 2 of The Last of Us Remastered (tlou-nx) Switch port pipeline: build the port from
 * source and assemble the SD-card package ZIP.
 *
 * The port is built with the repository's own Linux script (LoLrD/tlou-nx, tag from ports.json):
 *   ./build.sh "<your game>" "<result folder>"
 * It checks the dump (disc CUSA00557 with update 1.11), builds the tlou-nx-build Docker image
 * once, then runs every step inside Docker: code translation + compile, game pack, ready sounds,
 * shader translation, link, movies. It needs Docker, about 16 GB RAM and ~120 GB free disk
 * (50 GB dump + ~46 GB build + ~25 GB result) and takes hours; a second run continues where it
 * stopped (the build keeps its cache in the Docker volume tlou-nx-work and the result folder).
 *
 * If prod.keys is given, it then runs:
 *   ./build.sh --icon "<prod.keys>" "<result folder>"
 * which makes the optional HOME-menu icon NSP "The Last of Us Remastered.nsp".
 *
 * Output SD layout (sdmc:/):
 *   switch/tlou-nx/tlou-nx.nro            the program
 *   switch/tlou-nx/tlou-nx-shaders.bin    its shaders
 *   switch/tlou-nx/game/                  your game, packed for the Switch
 *   The Last of Us Remastered.nsp         optional HOME-menu icon (needs prod.keys)
 *
 * Output: <out>/The_Last_of_Us_Remastered_<Platform>_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port tlou --input build/inputs/tlou --work work/tlou --out out/tlou
 *        [--keys prod.keys] [--jobs N] [--skip-build] [--skip-icon] [--full-mips] [--clean]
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
} = require('./tlou_ports_common.cjs');

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else if (entry.isFile()) fs.copyFileSync(from, to);
    }
}

function logTail(filePath, lines = 40) {
    try {
        if (!fs.existsSync(filePath)) return '';
        const data = fs.readFileSync(filePath, 'utf8').trimEnd().split(/\r?\n/);
        return data.slice(-lines).join('\n');
    } catch {
        return '';
    }
}

function flagOn(params, name) {
    return params[name] === true || params[name] === 'true' || params[name] === '';
}

function findChildCI(dir, name) {
    if (!fs.existsSync(dir)) return null;
    const wanted = name.toLowerCase();
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.name.toLowerCase() === wanted);
    return hit ? path.join(dir, hit.name) : null;
}

function run() {
    const params = parseArgs();
    const portId = params.port || 'tlou';
    const cfg = portConfig(portId);
    const folder = cfg.folder || 'tlou-nx';
    const inputDir = path.resolve(params.input || path.join('build', 'inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const skipBuild = flagOn(params, 'skip-build');
    const skipIcon = flagOn(params, 'skip-icon');
    const fullMips = flagOn(params, 'full-mips');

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

    if (!fs.existsSync(portDir)) throw new Error(`No tlou-nx source folder at ${portDir}`);
    if (!fs.existsSync(path.join(portDir, 'build.sh')) || !fs.existsSync(path.join(portDir, 'tools', 'docker', 'Dockerfile'))) {
        throw new Error('The tlou-nx source is missing build.sh or tools/docker/Dockerfile.');
    }
    if (!fs.existsSync(gameDir)) throw new Error(`No game dump folder at ${gameDir}`);

    // ---------------------------------------------------------------- validate the dump
    for (const name of ['eboot.bin', 'data.psarc', 'patch.psarc', 'sce_module', 'sce_sys']) {
        if (!findChildCI(gameDir, name)) {
            throw new Error(`The game dump folder (${gameDir}) is missing ${name} (need disc ${cfg.disc} with update ${cfg.gameUpdate}).`);
        }
    }
    const mainDir = findChildCI(findChildCI(findChildCI(gameDir, 'build'), 'ps4'), 'main');
    if (!mainDir || !fs.statSync(mainDir).isDirectory()) {
        throw new Error(`The game dump folder (${gameDir}) is missing build/ps4/main/ (the levels, sound and movies).`);
    }
    const dumpBytes = walkFiles(gameDir).reduce((sum, f) => sum + fs.statSync(f).size, 0);
    console.log(`    🎮 Game dump: ${formatBytes(dumpBytes)} (eboot.bin, data.psarc, patch.psarc, build/ps4/main/, sce_module/, sce_sys/)`);

    const resultDir = path.join(workDir, 'result');
    const sdDir = path.join(resultDir, 'sd');
    const cardDir = path.join(sdDir, 'switch', folder);
    const nspName = `${cfg.title}.nsp`;
    const nspPath = path.join(sdDir, nspName);

    if (flagOn(params, 'clean')) {
        console.log('    🧹 Removing the old result folder (--clean)...');
        fs.rmSync(resultDir, { recursive: true, force: true });
    }
    ensureDir(resultDir);

    // prod.keys: the upstream icon step needs the file named exactly prod.keys. It is never stored in the package.
    let keysPath = null;
    if (!skipIcon) {
        const rawKeys = params.keys || process.env.PROD_KEYS_PATH || '';
        if (rawKeys && fs.existsSync(String(rawKeys)) && fs.statSync(String(rawKeys)).size > 0) {
            const keysDir = ensureDir(path.join(workDir, 'keys'));
            keysPath = path.join(keysDir, 'prod.keys');
            if (path.resolve(String(rawKeys)) !== path.resolve(keysPath)) {
                fs.copyFileSync(String(rawKeys), keysPath);
            }
        }
    }

    // ---------------------------------------------------------------- build with Docker
    if (skipBuild) {
        if (!fs.existsSync(path.join(cardDir, `${folder}.nro`))) {
            throw new Error(`--skip-build was given but ${cardDir}/${folder}.nro does not exist.`);
        }
        console.log('    ⏭️  Build skipped (--skip-build); reusing the existing result folder.');
    } else {
        if (!whichSync('docker')) throw new Error('Docker is not available in this job (docker is required to build tlou-nx).');
        const buildEnv = {};
        if (params.jobs) buildEnv.JOBS = String(params.jobs);
        if (fullMips) buildEnv.KEEP_FULL_MIPS = '1';
        for (const [flag, envName] of [
            ['movie-res', 'MOVIE_RES'],
            ['movie-fps', 'MOVIE_FPS'],
            ['movie-encoder', 'MOVIE_ENCODER'],
        ]) {
            if (params[flag]) buildEnv[envName] = String(params[flag]);
        }
        if (flagOn(params, 'skip-movies')) buildEnv.MOVIE_SKIP = '1';

        console.log('    🐳 Building the game with ./build.sh (Docker; the first run takes hours and goes on where it stopped)...');
        try {
            runCmd('bash', ['build.sh', gameDir, resultDir], {
                cwd: portDir,
                env: { ...process.env, ...buildEnv },
                stdio: 'inherit',
            });
        } catch (e) {
            const logsDir = path.join(resultDir, 'logs');
            if (fs.existsSync(logsDir)) {
                for (const name of fs.readdirSync(logsDir).filter((f) => f.endsWith('.log'))) {
                    const tail = logTail(path.join(logsDir, name));
                    if (tail) console.error(`\n----- ${name} (tail) -----\n${tail}`);
                }
            }
            throw new Error(
                `The tlou-nx build failed (exit ${e.status ?? 1}). The build keeps its cache: run again to continue from where it stopped.`
            );
        }
    }

    // ---------------------------------------------------------------- validate the build output
    for (const f of [`${folder}.nro`, `${folder}-shaders.bin`, 'game']) {
        if (!fs.existsSync(path.join(cardDir, f))) {
            throw new Error(`The build did not produce ${path.relative(resultDir, path.join(cardDir, f))}.`);
        }
    }
    const builtBytes = walkFiles(cardDir).reduce((sum, f) => sum + fs.statSync(f).size, 0);
    console.log(`    ✅ Build output ready: switch/${folder} (${formatBytes(builtBytes)})`);

    // ---------------------------------------------------------------- optional HOME-menu icon NSP
    let hasNsp = fs.existsSync(nspPath) && fs.statSync(nspPath).size > 1024;
    if (skipIcon) {
        console.log('    ⏭️  Icon NSP skipped (--skip-icon).');
    } else if (!keysPath) {
        console.log('    ℹ️  No prod.keys given: no HOME-menu icon NSP (the game still runs from the Homebrew Menu).');
    } else if (hasNsp) {
        console.log(`    ℹ️  Icon NSP already built: ${nspName}`);
    } else {
        console.log('    🖼️  Building the HOME-menu icon NSP with ./build.sh --icon...');
        try {
            runCmd('bash', ['build.sh', '--icon', keysPath, resultDir], { cwd: portDir, stdio: 'inherit' });
            hasNsp = fs.existsSync(nspPath) && fs.statSync(nspPath).size > 1024;
            if (!hasNsp) console.warn('    ⚠️  The icon step finished but the NSP was not found; continuing without it.');
            else console.log(`    ✅ Icon NSP ready: ${nspName} (${formatBytes(fs.statSync(nspPath).size)})`);
        } catch (e) {
            console.warn(`    ⚠️  The icon NSP could not be built (exit ${e.status ?? 1}); continuing without it.`);
        }
    }
    fs.rmSync(path.join(workDir, 'keys'), { recursive: true, force: true });

    // ---------------------------------------------------------------- stage the SD tree
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const stageSwitch = ensureDir(path.join(stageRoot, 'switch'));
    console.log(`    📁 Staging switch/${folder}${hasNsp ? ` and ${nspName}` : ''}...`);
    copyDir(cardDir, path.join(stageSwitch, folder));
    if (hasNsp) fs.copyFileSync(nspPath, path.join(stageRoot, nspName));

    // ---------------------------------------------------------------- zip (store, fast)
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = cfg.platformDefault === 'Homebrew' ? 'Homebrew' : (cfg.platformDefault || 'Switch').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    const zipInputs = ['switch'];
    if (hasNsp) zipInputs.push(nspName);
    console.log(`    🗜️  Zipping ${zipInputs.join(' + ')} (stored, no recompression)...`);
    if (whichSync('zip')) {
        runCmd('zip', ['-r', '-0', '-q', zipPath, ...zipInputs], { cwd: stageRoot });
    } else if (whichSync('7z')) {
        runCmd('7z', ['a', '-tzip', '-mx=0', '-mmt=on', zipPath, ...zipInputs], { cwd: stageRoot });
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
        titleId: cfg.programId || null,
        package: zipName,
        size,
        folder: `switch/${folder}`,
        nsp: hasNsp ? nspName : null,
    });
}

try {
    run();
} catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
}
