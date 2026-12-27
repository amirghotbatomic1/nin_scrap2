#!/usr/bin/env node

/**
 * Step 2 of the Donkey Kong Bananza (Ounce2NX) Switch pipeline: build the installable NSP.
 *
 * The NSP is Ounce2NX's packed title for the games/bananza profile: the runtime (o2n-game.nso)
 * with the game's folder in its RomFS (game.ini, exefs, romfs.o2n-pack with movies and menu
 * pictures inside, the DLC, the shader pack) and the settings app (Ounce2NX.nro).
 *
 * Steps (all headless, with the prebuilt Linux toolkit from the Ounce2NX release):
 *   1. lay down the Ounce2NX source (tag from ports.json) and copy the toolkit into it
 *   2. place the dump as updates/<version>/ (a .nup is extracted with tools/host/o2n_nup.py) and
 *      check its main against the profile's module_id
 *   3. make the extractor's Python (tools/shaders/requirements.txt)
 *   4. shader pack: o2n_shextract.py + o2n_shbuild.py with the bananza profile
 *   5. movie pack (optional, o2n_movies.py) and menu pictures (optional, o2n_pictures.py with the
 *      profile's picture_files / picture_table)
 *   6. write games/bananza/local.ini and run scripts/pack-game.py pack games/bananza (O2N_KEYS)
 *   7. copy the NSP to <out>/<Title> [<titleId>][v<version>].nsp and write built.json
 *
 * Usage:
 *   node build_nsp.cjs --port bananza --input inputs/bananza --keys prod.keys \
 *        --work work/bananza --out out/bananza [--skip-movies] [--skip-pictures] \
 *        [--shader-jobs N] [--mem-gib N] [--icon icon.jpg]
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    runCmd,
    walkFiles,
    writeResult,
} = require('./bananza_ports_common.cjs');

function copyDir(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const from = path.join(src, entry.name);
        const to = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDir(from, to);
        else fs.copyFileSync(from, to);
    }
}

function rmrf(p) {
    try {
        fs.rmSync(p, { recursive: true, force: true });
    } catch {
        /* ignore */
    }
}

function flagOn(params, name) {
    return params[name] === true || params[name] === 'true' || params[name] === '';
}

/** Runs a command with inherited stdio; returns the exit status. */
function run(cmd, args, { cwd, env, label } = {}) {
    if (label) console.log(`    ▶️  ${label}`);
    const res = spawnSync(cmd, args, {
        cwd,
        env: { ...process.env, ...(env || {}) },
        stdio: 'inherit',
    });
    if (res.error) throw new Error(`Could not start ${cmd}: ${res.error.message}`);
    return res.status === null ? 1 : res.status;
}

function readProfilePictures(profilePath) {
    let on = false;
    const files = [];
    let table = '';
    for (const raw of fs.readFileSync(profilePath, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line[0] === '#' || line[0] === ';' || !line.includes('=')) continue;
        const k = line.split('=', 1)[0].trim();
        const v = line.slice(line.indexOf('=') + 1).split(' #')[0].trim();
        if (k === 'picture_pack') on = v === 'on';
        else if (k === 'picture_files') files.push(...v.split(/\s+/).filter(Boolean));
        else if (k === 'picture_table') table = v;
    }
    return on && files.length ? { files, table } : null;
}

function mainModuleId(exefsDir) {
    const p = path.join(exefsDir, 'main');
    const fd = fs.openSync(p, 'r');
    try {
        const buf = Buffer.alloc(0x60);
        const n = fs.readSync(fd, buf, 0, 0x60, 0);
        if (n < 0x60 || buf.subarray(0, 4).toString('latin1') !== 'NSO0') return null;
        return buf.subarray(0x40, 0x50).toString('hex');
    } finally {
        fs.closeSync(fd);
    }
}

function run_() {
    const params = parseArgs();
    const portId = params.port || 'bananza';
    const cfg = portConfig(portId);
    const updateVersion = String(cfg.updateVersion);

    const inputDir = path.resolve(params.input || path.join('inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const keysPath = params.keys || process.env.PROD_KEYS_PATH || '';
    const skipShaders = flagOn(params, 'skip-shaders');
    const skipMovies = flagOn(params, 'skip-movies');
    const skipPictures = flagOn(params, 'skip-pictures');
    const shaderJobs = params['shader-jobs'] ? String(params['shader-jobs']) : null;
    const memGib = params['mem-gib'] ? String(params['mem-gib']) : null;

    console.log(`\n🎮 Building ${cfg.title} NSP (${cfg.ounceRepo} ${cfg.ounceTag}, title ${cfg.nspTitleId}, v${cfg.version})`);

    const inputFile = path.join(inputDir, 'input.json');
    if (!fs.existsSync(inputFile)) throw new Error(`input.json was not found in ${inputDir} (run download_game.cjs first).`);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (input.skip) {
        console.log(`⏭️  ${cfg.title}: input was marked skip, nothing to build.`);
        return;
    }
    if (!keysPath || !fs.existsSync(keysPath)) throw new Error('--keys (prod.keys) was not found.');
    const keysAbs = path.resolve(keysPath);

    // ---------------------------------------------------------------- 1. Ounce2NX checkout + toolkit
    const repoDir = path.join(workDir, 'ounce2nx');
    rmrf(repoDir);
    const sourceDir = path.resolve(inputDir, input.ounceDir || 'ounce');
    if (!fs.existsSync(sourceDir)) throw new Error(`Ounce2NX source folder not found: ${sourceDir}`);
    console.log('    📁 Laying down the Ounce2NX source...');
    copyDir(sourceDir, repoDir);
    for (const sub of ['build', 'external']) {
        const from = path.join(inputDir, input.toolkitDir || 'toolkit', sub);
        if (fs.existsSync(from)) copyDir(from, path.join(repoDir, sub));
    }
    if (!fs.existsSync(path.join(repoDir, 'external', 'bin'))) {
        throw new Error('The toolkit was not copied into the checkout (external/bin is missing).');
    }
    for (const binDir of ['external/bin', 'external/xlate']) {
        const dir = path.join(repoDir, binDir);
        if (!fs.existsSync(dir)) continue;
        for (const f of walkFiles(dir)) {
            if (f.endsWith('.so') || f.endsWith('.dll') || f.endsWith('.json')) continue;
            try {
                fs.chmodSync(f, fs.statSync(f).mode | 0o111);
            } catch {
                /* ignore */
            }
        }
    }
    const profileDir = path.join(repoDir, 'games', cfg.folder);
    if (!fs.existsSync(path.join(profileDir, 'profile.ini'))) {
        throw new Error(`The profile games/${cfg.folder}/profile.ini is missing in the Ounce2NX source.`);
    }

    // ---------------------------------------------------------------- 2. dump
    let dumpDir;
    if (input.nup) {
        const nupPath = path.resolve(inputDir, input.nup);
        if (!fs.existsSync(nupPath)) throw new Error(`NUP file not found: ${nupPath}`);
        dumpDir = path.join(workDir, 'dump');
        rmrf(dumpDir);
        console.log(`    📦 Extracting the NUP (update ${updateVersion})...`);
        const st = run('python3', ['-I', 'tools/host/o2n_nup.py', 'extract', nupPath, dumpDir, '--version', updateVersion], {
            cwd: repoDir,
        });
        if (st !== 0) throw new Error(`o2n_nup.py failed (exit ${st})`);
    } else {
        dumpDir = path.resolve(inputDir, input.dumpDir || 'dump');
    }
    const exefsDir = path.join(dumpDir, 'updates', updateVersion, 'exefs');
    const romfsDir = path.join(dumpDir, 'updates', updateVersion, 'romfs');
    if (!fs.existsSync(path.join(exefsDir, 'main')) || !fs.existsSync(path.join(exefsDir, 'main.npdm'))) {
        throw new Error(`No exefs (main + main.npdm) at ${exefsDir}.`);
    }
    if (!fs.existsSync(romfsDir)) throw new Error(`No romfs folder next to the exefs: ${romfsDir}`);
    const haveId = mainModuleId(exefsDir);
    if (cfg.moduleId && haveId && haveId !== String(cfg.moduleId).toLowerCase()) {
        throw new Error(
            `This dump is not update ${cfg.version} (${updateVersion}): main build ID is ${haveId}, the profile's is ${cfg.moduleId}.`
        );
    }
    const dlcDir = path.join(dumpDir, 'dlc');
    const hasDlc = fs.existsSync(dlcDir);
    console.log(`    ✅ Dump ready: ${path.relative(workDir, dumpDir)}${hasDlc ? ' (with DLC)' : ''}`);

    // ---------------------------------------------------------------- 3. extractor Python
    const venv = path.join(repoDir, 'external', 'shader-venv');
    const vpy = path.join(venv, 'bin', 'python3');
    if (!fs.existsSync(vpy)) {
        console.log('    🐍 Making the shader extractor Python (external/shader-venv)...');
        let st = run('python3', ['-m', 'venv', venv], { cwd: repoDir });
        if (st !== 0) throw new Error('python3 -m venv failed (install python3-venv).');
        st = run(vpy, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', '-r', 'tools/shaders/requirements.txt'], {
            cwd: repoDir,
        });
        if (st !== 0) throw new Error('pip install of tools/shaders/requirements.txt failed.');
        // NUP extraction and the movie/picture tools need zstd on Python < 3.14.
        st = run(vpy, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', 'backports.zstd'], {
            cwd: repoDir,
        });
        if (st !== 0) throw new Error('pip install of backports.zstd failed.');
    }

    // ---------------------------------------------------------------- 4. shader pack
    const packsDir = ensureDir(path.join(workDir, 'packs'));
    const shaderPack = path.join(packsDir, 'shaders.pack');
    if (skipShaders) {
        console.log('    ⏭️  Shader pack skipped (--skip-shaders): the game will start but draw nothing.');
    } else {
        const extractDir = path.join(workDir, 'shaders', 'extract');
        const shaderWork = path.join(workDir, 'shaders', 'build');
        rmrf(extractDir);
        console.log('    🔍 Extracting the shaders from the dump...');
        let st = run(vpy, ['-I', 'tools/shaders/o2n_shextract.py', exefsDir, romfsDir, extractDir], { cwd: repoDir });
        if (st !== 0) throw new Error(`o2n_shextract.py failed (exit ${st})`);
        const shArgs = ['-I', 'tools/shaders/o2n_shbuild.py', '--profile', `games/${cfg.folder}`, '--pack', shaderPack];
        if (shaderJobs) shArgs.push('-j', shaderJobs);
        if (memGib) shArgs.push('--mem-gib', memGib);
        shArgs.push(extractDir, shaderWork);
        console.log('    🔧 Translating and compiling the shaders (this is the long step)...');
        st = run('python3', shArgs, { cwd: repoDir });
        if (st === 3) {
            console.warn('    ⚠️  Some shaders did not build (see shaders/build/failed.txt); the pack holds the others.');
        } else if (st !== 0) {
            throw new Error(`o2n_shbuild.py failed (exit ${st})`);
        }
        if (!fs.existsSync(shaderPack)) throw new Error('The shader pack was not written.');
        console.log(`    ✅ Shader pack ready (${formatBytes(fs.statSync(shaderPack).size)})`);
    }

    // ---------------------------------------------------------------- 5. movie pack + menu pictures
    const moviePack = path.join(packsDir, 'movies.pack');
    rmrf(moviePack);
    if (skipMovies) {
        console.log('    ⏭️  Movie pack skipped (--skip-movies).');
    } else {
        console.log('    🎞️  Building the movie pack (1280x720, 30 fps)...');
        const st = run(
            vpy,
            ['-I', 'tools/host/o2n_movies.py', '--max', '1280x720', '--fps', '30', '--pack', moviePack, romfsDir, path.join(workDir, 'movies')],
            { cwd: repoDir }
        );
        if (st !== 0 || !fs.existsSync(moviePack) || fs.statSync(moviePack).size === 0) {
            console.warn('    ⚠️  Movie pack was not built; continuing without it.');
            rmrf(moviePack);
        } else {
            console.log(`    ✅ Movie pack ready (${formatBytes(fs.statSync(moviePack).size)})`);
        }
    }

    const picturesPack = path.join(packsDir, 'pictures.pack');
    rmrf(picturesPack);
    const picturesProfile = readProfilePictures(path.join(profileDir, 'profile.ini'));
    if (skipPictures) {
        console.log('    ⏭️  Menu pictures skipped (--skip-pictures).');
    } else if (!picturesProfile) {
        console.log('    ℹ️  The profile has no picture_pack; no menu pictures.');
    } else {
        console.log('    🖼️  Building the menu picture pack...');
        const pArgs = ['-I', 'tools/host/o2n_pictures.py'];
        for (const glob of picturesProfile.files) pArgs.push('--files', glob);
        if (picturesProfile.table) pArgs.push('--table', picturesProfile.table);
        pArgs.push('--pack', picturesPack, romfsDir, path.join(workDir, 'pictures'));
        const st = run(vpy, pArgs, { cwd: repoDir });
        if (st !== 0 || !fs.existsSync(picturesPack) || fs.statSync(picturesPack).size === 0) {
            console.warn('    ⚠️  Picture pack was not built; continuing without it.');
            rmrf(picturesPack);
        } else {
            console.log(`    ✅ Picture pack ready (${formatBytes(fs.statSync(picturesPack).size)})`);
        }
    }

    // ---------------------------------------------------------------- 6. local.ini + pack-game
    const localIni = [];
    localIni.push(`exefs = ${exefsDir}`);
    if (params.icon && fs.existsSync(String(params.icon))) localIni.push(`icon = ${path.resolve(String(params.icon))}`);
    if (fs.existsSync(shaderPack)) localIni.push(`shader_pack = ${shaderPack}`);
    if (fs.existsSync(moviePack)) localIni.push(`movie_pack = ${moviePack}`);
    if (fs.existsSync(picturesPack)) localIni.push(`pictures = ${picturesPack}`);
    if (hasDlc) localIni.push(`dlc = ${dlcDir}`);
    fs.writeFileSync(path.join(profileDir, 'local.ini'), localIni.join('\n') + '\n');
    console.log('    📝 games/' + cfg.folder + '/local.ini written');

    const outRoot = ensureDir(path.join(outDir, 'ounce-output'));
    console.log('    📦 Packing the NSP with pack-game.py (hacBrewPack; this takes a while)...');
    const st = run('python3', ['-I', 'scripts/pack-game.py', 'pack', `games/${cfg.folder}`], {
        cwd: repoDir,
        env: {
            O2N_KEYS: keysAbs,
            O2N_OUTPUT: outRoot,
            O2N_WORK: ensureDir(path.join(workDir, 'o2n-work')),
        },
    });
    if (st !== 0) throw new Error(`pack-game.py failed (exit ${st})`);

    const titlesDir = path.join(outRoot, 'titles');
    const made = fs.existsSync(titlesDir) ? fs.readdirSync(titlesDir).filter((f) => /\.nsp$/i.test(f)) : [];
    if (!made.length) throw new Error('pack-game.py finished but no NSP was found in ' + titlesDir);
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const finalName = `${safeTitle} [${cfg.nspTitleId}][v${cfg.version}].nsp`;
    const finalPath = path.join(outDir, finalName);
    fs.copyFileSync(path.join(titlesDir, made[0]), finalPath);
    const size = fs.statSync(finalPath).size;
    console.log(`    ✅ NSP ready: ${finalName} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        titleId: cfg.nspTitleId,
        version: cfg.version,
        ounceVersion: cfg.ounceVersion,
        nsp: finalName,
        package: finalName,
        size,
        folder: `switch/ounce2nx/games/${cfg.folder}`,
    });
}

try {
    run_();
} catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
}
