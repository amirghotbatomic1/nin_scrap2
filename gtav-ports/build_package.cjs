#!/usr/bin/env node

/**
 * Step 2 of the Grand Theft Auto V (gtav-nx) Switch port pipeline: build the port from the user's
 * game data with the upstream one-command build, then assemble the SD-card package ZIP.
 *
 * What it runs (from LoLrD/gtav-nx):
 *   ./build.sh "<gtav-data>"   -> repo/out/sd/switch/gtav-nx/{gtav-nx.nro, deko3d_shaders.bin, data/}
 *   docker run ... gtav-nx-build forwarder
 *                              -> repo/out/sd/gtav-nx.nsp (HOME menu icon that starts the NRO)
 *
 * What the ZIP holds:
 *   switch/gtav-nx/gtav-nx.nro
 *   switch/gtav-nx/deko3d_shaders.bin
 *   switch/gtav-nx/data/          (game/, update/, user/ — packed with zstd by build.sh)
 *   switch/gtav-nx/dlc/           (optional, from the download)
 *   gtav-nx.nsp                   (forwarder icon, needs Atmosphère + sigpatches)
 *
 * Output: <out>/<Title>_<Platform>_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port gtav --input build/inputs/gtav --work work/gtav --out out/gtav \
 *        [--repo /path/to/gtav-nx] [--keys prod.keys] [--keys-url <link>] [--no-forwarder] [--jobs 4]
 *
 * Needs: Docker running with 16 GB RAM and ~50 GB free disk, Node, zip/7z, and prod.keys for the
 * forwarder NSP (--keys, or PROD_KEYS / PROD_KEYS_B64 env, or the site's keys link).
 */

const fs = require('fs');
const path = require('path');
const { execSync, spawnSync } = require('child_process');

const {
    parseArgs,
    portConfig,
    formatBytes,
    ensureDir,
    sanitizeFilename,
    cleanFolderName,
    whichSync,
    runCmd,
    walkFiles,
    writeResult,
    downloadToFile,
    extractArchive,
    isArchiveName,
    sanitizeProdKeys,
    copyDir,
    moveDir,
} = require('./gtav_ports_common.cjs');

function looksLikeProdKeys(text) {
    return /^\s*header_key\s*=/im.test(text) && /^\s*key_area_key_application_0\d\s*=/im.test(text);
}

async function saveProdKeys(outPath, cfg, params) {
    ensureDir(path.dirname(outPath));

    // 1. --keys <file>
    if (params.keys && typeof params.keys === 'string' && fs.existsSync(params.keys)) {
        const text = fs.readFileSync(params.keys, 'utf8');
        if (!looksLikeProdKeys(text)) throw new Error(`${params.keys} is not a prod.keys file.`);
        fs.writeFileSync(outPath, sanitizeProdKeys(text).text);
        console.log(`    🔑 prod.keys: ${path.basename(params.keys)}`);
        return outPath;
    }
    // 2. PROD_KEYS / PROD_KEYS_B64 env (CI secrets)
    const envText = process.env.PROD_KEYS_B64
        ? Buffer.from(process.env.PROD_KEYS_B64, 'base64').toString('utf8')
        : process.env.PROD_KEYS || '';
    if (envText && looksLikeProdKeys(envText)) {
        fs.writeFileSync(outPath, sanitizeProdKeys(envText).text);
        console.log('    🔑 prod.keys: from PROD_KEYS / PROD_KEYS_B64');
        return outPath;
    }
    // 3. the site's keys archive (same as fetch_keys.cjs of shank-ports)
    const url = (typeof params['keys-url'] === 'string' && params['keys-url']) || cfg.keysUrl;
    console.log(`    🔑 Fetching prod.keys: ${url}`);
    const work = ensureDir(path.join(path.dirname(outPath), '.keys-work'));
    const downloaded = path.join(work, 'keys-download');
    const dl = await downloadToFile(url, downloaded);
    let searchRoot = dl.path;
    const head = fs.readFileSync(downloaded).subarray(0, 4).toString('latin1');
    if (isArchiveName(dl.url || downloaded) || /^(PK|Rar!|7z)/i.test(head)) {
        const ex = path.join(work, 'keys-extracted');
        fs.rmSync(ex, { recursive: true, force: true });
        extractArchive(downloaded, ex);
        searchRoot = ex;
    }
    const candidates = walkFiles(searchRoot)
        .filter((f) => fs.statSync(f).size < 4 * 1024 * 1024 && /\.(keys|txt|ini)$/i.test(f))
        .filter((f) => {
            try {
                return looksLikeProdKeys(fs.readFileSync(f, 'utf8'));
            } catch {
                return false;
            }
        });
    if (!candidates.length) throw new Error('No prod.keys found in the keys download (pass --keys <file>).');
    const chosen = candidates.find((f) => /^prod\.keys$/i.test(path.basename(f))) || candidates[0];
    fs.writeFileSync(outPath, sanitizeProdKeys(fs.readFileSync(chosen, 'utf8')).text);
    fs.rmSync(work, { recursive: true, force: true });
    console.log(`    ✅ prod.keys ready (${path.basename(outPath)})`);
    return outPath;
}

function ensureRepo(cfg, workDir, params) {
    if (typeof params.repo === 'string' && params.repo) {
        const repoDir = path.resolve(params.repo);
        if (!fs.existsSync(path.join(repoDir, 'build.sh'))) throw new Error(`No build.sh in --repo ${repoDir}`);
        return repoDir;
    }
    const repoDir = path.join(workDir, 'gtav-nx');
    if (fs.existsSync(path.join(repoDir, 'build.sh'))) {
        console.log(`    ♻️  Reusing gtav-nx checkout: ${repoDir}`);
        if (whichSync('git')) {
            try {
                execSync('git pull --ff-only --quiet', { cwd: repoDir, stdio: 'ignore' });
            } catch {
                /* offline or local changes: keep what is there */
            }
        }
        return repoDir;
    }
    ensureDir(path.dirname(repoDir));
    if (whichSync('git')) {
        console.log(`    📥 Cloning ${cfg.portRepo} (shallow)...`);
        runCmd('git', ['clone', '--depth', '1', cfg.portUrl, repoDir]);
    } else {
        // no git: download the repository tarball
        console.log(`    📥 Downloading ${cfg.portRepo} tarball...`);
        const tar = path.join(workDir, 'gtav-nx.tar.gz');
        const res = spawnSync('curl', ['-fL', '--retry', '3', '-o', tar, `${cfg.portSource}/archive/refs/heads/main.tar.gz`], {
            stdio: 'inherit',
        });
        if (res.status !== 0) throw new Error('Could not download gtav-nx (git and curl both failed).');
        const tmp = ensureDir(path.join(workDir, 'repo-extract'));
        runCmd('tar', ['-xzf', tar, '-C', tmp, '--strip-components=1']);
        moveDir(tmp, repoDir);
        fs.rmSync(tar, { force: true });
    }
    if (!fs.existsSync(path.join(repoDir, 'build.sh'))) throw new Error('The gtav-nx checkout has no build.sh.');
    return repoDir;
}

function runForwarder(cfg, repoDir, workDir, keysPath, extra) {
    const keysDir = path.dirname(keysPath);
    const nroInRepo = path.join(repoDir, 'out', 'sd', 'switch', 'gtav-nx', 'gtav-nx.nro');
    if (!fs.existsSync(nroInRepo)) throw new Error('out/sd/switch/gtav-nx/gtav-nx.nro is missing; the build did not finish.');
    console.log('    🎨 Building the HOME menu forwarder NSP (gtav-nx-build forwarder)...');
    const args = [
        'run',
        '--rm',
        '-v',
        `${repoDir}:/gtav-nx`,
        '-v',
        `${keysDir}:/keys:ro`,
        cfg.buildImage || 'gtav-nx-build',
        'forwarder',
        ...extra,
    ];
    runCmd('docker', args);
    const nsp = path.join(repoDir, 'out', 'sd', 'gtav-nx.nsp');
    if (!fs.existsSync(nsp) || fs.statSync(nsp).size < 4096) {
        throw new Error('The forwarder NSP was not created (out/sd/gtav-nx.nsp).');
    }
    return nsp;
}

async function run() {
    const params = parseArgs();
    const portId = params.port || 'gtav';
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

    const dataDir = path.resolve(inputDir, input.dataDir || 'data');
    const dlcDir = input.dlcDir ? path.resolve(inputDir, input.dlcDir) : null;
    if (!fs.existsSync(path.join(dataDir, 'game', 'default.xex'))) {
        throw new Error(`The game data folder is not ready: ${dataDir} (run download_game.cjs first).`);
    }
    if (!fs.existsSync(path.join(dataDir, 'update', 'update.rpf')) || !fs.existsSync(path.join(dataDir, 'user'))) {
        throw new Error(`The game data folder has no update/ or user/: ${dataDir}`);
    }

    console.log(`\n🎮 Building ${cfg.title} SD package (${cfg.portRepo})`);
    console.log(`    📁 Game data: ${dataDir}`);

    // ---------------------------------------------------------------- prerequisites
    const docker = spawnSync('docker', ['info'], { stdio: 'ignore' });
    if (docker.status !== 0) {
        throw new Error('Docker is not installed or not running. Start Docker Desktop / Docker Engine and run again.');
    }
    const repoDir = ensureRepo(cfg, workDir, params);

    // ---------------------------------------------------------------- upstream build
    console.log('    🔧 Running gtav-nx build.sh (1-3 hours on the first run; it resumes if stopped)...');
    const buildEnv = { ...process.env };
    if (params.jobs) buildEnv.JOBS = String(params.jobs);
    runCmd('bash', [path.join(repoDir, 'build.sh'), dataDir], { cwd: repoDir, env: buildEnv });

    const builtRoot = path.join(repoDir, 'out', 'sd');
    const appDir = path.join(builtRoot, 'switch', 'gtav-nx');
    for (const rel of ['gtav-nx.nro', 'deko3d_shaders.bin']) {
        if (!fs.existsSync(path.join(appDir, rel))) throw new Error(`build.sh finished but ${rel} is missing in ${appDir}`);
    }
    if (!fs.existsSync(path.join(appDir, 'data', 'game', 'default.xex'))) {
        // build.sh packs data/ as gtav-data-zstd; if it kept another name, place it where the port reads it
        const alt = fs.existsSync(path.join(appDir, 'data')) ? fs.readdirSync(path.join(appDir, 'data')) : [];
        throw new Error(`The packed game data was not found in ${path.join(appDir, 'data')} (found: ${alt.join(', ') || 'nothing'}).`);
    }

    // ---------------------------------------------------------------- forwarder NSP (optional)
    let nspPath = null;
    if (params['no-forwarder'] !== true) {
        try {
            const keysPath = await saveProdKeys(path.join(workDir, 'keys', 'prod.keys'), cfg, params);
            const extra = [];
            if (params['title-id']) extra.push('--title-id', String(params['title-id']));
            if (params.name) extra.push('--name', String(params.name));
            if (params.icon) extra.push('--icon', String(params.icon));
            nspPath = runForwarder(cfg, repoDir, workDir, keysPath, extra);
        } catch (e) {
            console.warn(`    ⚠️ Forwarder NSP skipped: ${e.message}`);
            console.warn('       The NRO + data package still works from the Homebrew Menu.');
        }
    }

    // ---------------------------------------------------------------- stage the SD tree
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const stagedApp = path.join(stageRoot, 'switch', cfg.folder || 'gtav-nx');
    console.log(`    📁 Staging switch/${cfg.folder || 'gtav-nx'}/ ...`);
    moveDir(appDir, stagedApp);
    if (dlcDir && fs.existsSync(dlcDir)) {
        moveDir(dlcDir, path.join(stagedApp, 'dlc'));
    }
    if (nspPath && fs.existsSync(nspPath)) {
        fs.copyFileSync(nspPath, path.join(stageRoot, 'gtav-nx.nsp'));
    }

    // ---------------------------------------------------------------- zip (store, fast)
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = (cfg.platformDefault || 'Nintendo Switch').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    const zipInputs = ['switch'];
    if (fs.existsSync(path.join(stageRoot, 'gtav-nx.nsp'))) zipInputs.push('gtav-nx.nsp');
    console.log('    🗜️  Zipping (stored, no recompression)...');
    if (whichSync('zip')) {
        runCmd('zip', ['-r', '-0', '-q', zipPath, ...zipInputs], { cwd: stageRoot });
    } else if (whichSync('7z')) {
        runCmd('7z', ['a', '-tzip', '-mx=0', '-mmt=on', zipPath, ...zipInputs], { cwd: stageRoot });
    } else {
        throw new Error('No zip/7z tool found. Install zip or p7zip-full.');
    }
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 1024) throw new Error('The package zip was not created.');

    // free the staged copy (the zip is what gets uploaded); the NRO/data stay in the repo's out/sd
    fs.rmSync(stageRoot, { recursive: true, force: true });

    const size = fs.statSync(zipPath).size;
    console.log(`    ✅ Package ready: ${zipName} (${formatBytes(size)})`);

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        version: cfg.version,
        titleId: cfg.titleId,
        package: zipName,
        size,
        folder: `switch/${cfg.folder || 'gtav-nx'}`,
        hasForwarder: Boolean(nspPath),
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
