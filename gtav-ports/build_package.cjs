#!/usr/bin/env node

/**
 * Step 2 of the Grand Theft Auto V (gtav-nx) Switch port pipeline: build the port and
 * assemble the SD-card package ZIP.
 *
 * The port is built from source (LoLrD/gtav-nx, tag from ports.json) inside its own Docker
 * image (devkitPro devkitA64 + clang + ninja), like the repository's build.sh does:
 *   tools codegen shaders nro cache pack
 * The game data comes from the user's own Xbox 360 discs (Install + Play) and Title Update 27,
 * or from the folders game, update and user (a disc dump with exefs/romfs-like layout).
 *
 * Output SD layout (sdmc:/switch/gtav-nx/):
 *   switch/gtav-nx/gtav-nx.nro          the game's program
 *   switch/gtav-nx/deko3d_shaders.bin   its shader cache
 *   switch/gtav-nx/data/                the game's files, packed for the Switch
 *
 * Output: <out>/<Game>_<Platform>_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port gtav --input build/inputs/gtav --work work/gtav --out out/gtav
 *        [--jobs N] [--skip-build]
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
} = require('./gtav_ports_common.cjs');

function copyDir(src, dest) {
    fs.cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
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

function run() {
    const params = parseArgs();
    const portId = params.port || 'gtav';
    const cfg = portConfig(portId);
    const inputDir = path.resolve(params.input || path.join('build', 'inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const jobs = params.jobs ? String(params.jobs) : '4';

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

    if (!fs.existsSync(portDir)) throw new Error(`No gtav-nx source folder at ${portDir}`);
    if (!fs.existsSync(gameDir)) throw new Error(`No game files folder at ${gameDir}`);
    if (!fs.existsSync(path.join(portDir, 'build.sh')) || !fs.existsSync(path.join(portDir, 'tools', 'docker', 'Dockerfile'))) {
        throw new Error('The gtav-nx source is missing build.sh or tools/docker/Dockerfile.');
    }
    if (!whichSync('docker')) throw new Error('Docker is not available in this job (docker is required to build gtav-nx).');

    // ---------------------------------------------------------------- validate game files
    const unpacked = fs.existsSync(path.join(gameDir, 'game', 'default.xex'));
    if (unpacked) {
        for (const sub of ['game', 'update', 'user']) {
            if (!fs.existsSync(path.join(gameDir, sub))) throw new Error(`The unpacked game files are missing the "${sub}" folder.`);
        }
        console.log('    🎮 Game files: unpacked (game, update, user)');
    } else {
        const isos = fs.readdirSync(gameDir).filter((f) => /\.iso$/i.test(f));
        if (isos.length < 2) throw new Error(`Expected the 2 disc .iso images (Install + Play) in ${gameDir}, found ${isos.length}.`);
        const others = fs.readdirSync(gameDir).filter((f) => !/\.iso$/i.test(f));
        if (!others.length) throw new Error('The Title Update 27 package is missing next to the disc images.');
        console.log(`    🎮 Game files: ${isos.length} disc image(s) + Title Update: ${others.join(', ')}`);
    }

    // ---------------------------------------------------------------- build with Docker
    const repoDir = path.join(workDir, 'gtav-nx');
    const sdOut = ensureDir(path.join(workDir, 'out'));
    const cardDir = path.join(sdOut, 'sd', 'switch', cfg.folder || 'gtav-nx');

    if (params['skip-build'] === true || params['skip-build'] === 'true') {
        if (!fs.existsSync(path.join(cardDir, 'gtav-nx.nro'))) {
            throw new Error(`--skip-build was given but ${cardDir}/gtav-nx.nro does not exist.`);
        }
        console.log('    ⏭️  Build skipped (--skip-build); reusing the existing output.');
    } else {
        fs.rmSync(repoDir, { recursive: true, force: true });
        console.log('    📁 Copying the gtav-nx source into the work folder...');
        copyDir(portDir, repoDir);

        // Make the disc detection tolerant: some disc images (e.g. certain regional releases) are valid
        // Xbox 360 discs but are not recognised as the Install disc by the upstream disc_kind().
        // Treat any valid disc that is not the Play disc as the Install disc, so the build does not
        // stop with "KeyError: the Install disc (disc 1)".
        const gfPath = path.join(repoDir, 'tools', 'docker', 'game_folder.py');
        if (fs.existsSync(gfPath)) {
            let gf = fs.readFileSync(gfPath, 'utf8');
            const before = gf;
            gf = gf.replace(/        return INSTALL\n    return None/g, '        return INSTALL\n    return INSTALL');
            gf = gf.replace(/        return PLAY\n    return None/g, '        return PLAY\n    return INSTALL');
            if (gf !== before) {
                fs.writeFileSync(gfPath, gf);
                console.log('    🩹 Patched tools/docker/game_folder.py (install-disc fallback)');
            }
        }

        const image = cfg.dockerImage || 'gtav-nx-build';
        console.log('    🐳 Building the gtav-nx build image (tools/docker; first time takes 5 to 40 minutes)...');
        runCmd('docker', ['build', '-t', image, '--build-arg', 'TARGETARCH=amd64', path.join(repoDir, 'tools', 'docker')], {
            stdio: 'inherit',
        });

        // The container expects the repository at /gtav-nx, game files read-only at /data, result at /out.
        fs.rmSync(sdOut, { recursive: true, force: true });
        ensureDir(sdOut);
        console.log('    🔧 Building the game (unpack, tools, codegen, shaders, nro, cache, pack; 1 to 3 hours)...');
        const dockerArgs = [
            'run', '--rm', '--init',
            '-v', `${repoDir}:/gtav-nx`,
            '-v', `${gameDir}:/data:ro`,
            '-v', `${sdOut}:/out`,
            '-e', `JOBS=${jobs}`,
            image,
            'sd',
        ];
        let status = 0;
        try {
            runCmd('docker', dockerArgs, { stdio: 'inherit' });
        } catch (e) {
            status = 1;
            const logsDir = path.join(sdOut, 'logs');
            for (const step of ['unpack', 'tools', 'codegen', 'shaders', 'nro', 'cache', 'pack']) {
                const tail = logTail(path.join(logsDir, `${step}.log`));
                if (tail) console.error(`\n----- ${step}.log (tail) -----\n${tail}`);
            }
            throw new Error(`The gtav-nx Docker build failed (exit ${e.status ?? status}). See the step logs above.`);
        }
    }

    // ---------------------------------------------------------------- validate the build output
    for (const f of ['gtav-nx.nro', 'data']) {
        if (!fs.existsSync(path.join(cardDir, f))) {
            throw new Error(`The build did not produce ${path.relative(sdOut, path.join(cardDir, f))}.`);
        }
    }
    // deko3d_shaders.bin is built from the shader cache; build.sh copies it into the card folder.
    const builtBytes = walkFiles(cardDir).reduce((sum, f) => sum + fs.statSync(f).size, 0);
    console.log(`    ✅ Build output ready: switch/${cfg.folder || 'gtav-nx'} (${formatBytes(builtBytes)})`);

    // ---------------------------------------------------------------- zip (store, fast)
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const stageSwitch = ensureDir(path.join(stageRoot, 'switch'));
    console.log('    📁 Staging switch/' + (cfg.folder || 'gtav-nx') + '...');
    copyDir(cardDir, path.join(stageSwitch, cfg.folder || 'gtav-nx'));

    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = cfg.platformDefault === 'Homebrew' ? 'Homebrew' : (cfg.platformDefault || 'Switch').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    console.log('    🗜️  Zipping switch/' + (cfg.folder || 'gtav-nx') + ' (stored, no recompression)...');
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
        package: zipName,
        size,
        folder: `switch/${cfg.folder || 'gtav-nx'}`,
    });
}

try {
    run();
} catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
}
