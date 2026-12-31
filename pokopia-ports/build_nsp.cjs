#!/usr/bin/env node

/**
 * Step 2 of the Pokemon Pokopia (Ounce2NX) Switch pipeline: build the installable NSP.
 *
 * The NSP is Ounce2NX's packed title for the games/pokopia profile: the runtime (o2n-game.nso)
 * with the game's folder in its RomFS (game.ini, exefs, romfs.o2n-pack with movies and menu
 * pictures inside, the DLC, the shader pack) and the settings app (Ounce2NX.nro).
 *
 * Steps (all headless, with the prebuilt Linux toolkit from the Ounce2NX release):
 *   1. lay down the Ounce2NX source (tag from ports.json) and copy the toolkit into it
 *   2. place the dump as updates/<version>/ (a .nup is extracted with tools/host/o2n_nup.py) and
 *      check its main against the profile's module_id
 *   3. make the extractor's Python (tools/shaders/requirements.txt)
 *   4. shader pack: o2n_shextract.py (with the DLC romfs folders) + o2n_shbuild.py with the
 *      pokopia profile
 *   5. movie pack (optional, o2n_movies.py) and menu pictures (optional, o2n_pictures.py with the
 *      profile's picture_files / picture_table)
 *   6. write games/pokopia/local.ini and run scripts/pack-game.py pack games/pokopia (O2N_KEYS)
 *   7. copy the NSP to <out>/<Title> [<titleId>][v<version>].nsp and write built.json
 *
 * Usage:
 *   node build_nsp.cjs --port pokopia --input inputs/pokopia --keys prod.keys \
 *        --work work/pokopia --out out/pokopia [--skip-movies] [--skip-pictures] \
 *        [--shader-jobs N] [--mem-gib N] [--icon icon.jpg] [--stage all]
 *
 * --stage runs one part of the build (for separate CI jobs that each have their own time limit):
 *   all              the full build (default)
 *   shaders-extract  step 4a: o2n_shextract.py -> <work>/shaders/extract
 *   shaders-build    step 4b: o2n_shbuild.py -> <work>/packs/shaders.pack
 *   movies           step 5a: o2n_movies.py -> <work>/packs/movies.pack
 *   pictures         step 5b: o2n_pictures.py -> <work>/packs/pictures.pack
 *   pack             steps 6-7: local.ini + pack-game.py + icon -> <out>/...nsp + built.json
 *                    (uses the packs already in <work>/packs and needs --keys)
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
    downloadToFile,
} = require('./pokopia_ports_common.cjs');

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

function makeIcon(src, dest, workDir, brand, python) {
    const pyFile = path.join(workDir, 'make_icon.py');
    fs.writeFileSync(pyFile, ICON_PY);
    const st = run(python, [pyFile, src, dest, brand || ''], { label: 'Building the icon' });
    if (st !== 0 || !fs.existsSync(dest) || fs.statSync(dest).size <= 1000) {
        throw new Error('Could not make the icon (needs Python with Pillow).');
    }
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

/** DLC romfs folders: returns [{label, dir}] (dlc1 for an ID ending in 001, dlc2 for 002, ...). */
function dlcRomfsArgs(dlcDir) {
    if (!dlcDir || !fs.existsSync(dlcDir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dlcDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        const m = id.match(/(\d+)$/);
        const label = m ? `dlc${parseInt(m[1], 10)}` : `dlc_${id}`;
        const idDir = path.join(dlcDir, id);
        for (const ver of fs.readdirSync(idDir, { withFileTypes: true })) {
            if (!ver.isDirectory()) continue;
            const romfs = path.join(idDir, ver.name, 'romfs');
            if (fs.existsSync(romfs)) out.push({ label, dir: romfs });
        }
    }
    return out;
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

async function run_() {
    const params = parseArgs();
    const portId = params.port || 'pokopia';
    const cfg = portConfig(portId);
    const updateVersion = String(cfg.updateVersion);

    const stage = String(params.stage || 'all').toLowerCase();
    const stages = ['all', 'shaders-extract', 'shaders-build', 'movies', 'pictures', 'pack'];
    if (!stages.includes(stage)) throw new Error(`Unknown --stage "${stage}" (use: ${stages.join(', ')})`);
    const doExtract = stage === 'all' || stage === 'shaders-extract';
    const doShaderBuild = stage === 'all' || stage === 'shaders-build';
    const doMovies = stage === 'all' || stage === 'movies';
    const doPictures = stage === 'all' || stage === 'pictures';
    const doPack = stage === 'all' || stage === 'pack';
    const needDump = stage !== 'shaders-build';

    const inputDir = path.resolve(params.input || path.join('inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const keysPath = params.keys || process.env.PROD_KEYS_PATH || '';
    const skipShaders = flagOn(params, 'skip-shaders');
    const skipMovies = flagOn(params, 'skip-movies');
    const skipPictures = flagOn(params, 'skip-pictures');
    const shaderJobs = params['shader-jobs'] ? String(params['shader-jobs']) : null;
    const memGib = params['mem-gib'] ? String(params['mem-gib']) : null;

    console.log(`\n🎮 Building ${cfg.title} NSP (${cfg.ounceRepo} ${cfg.ounceTag}, title ${cfg.nspTitleId}, v${cfg.version}) — stage: ${stage}`);

    const inputFile = path.join(inputDir, 'input.json');
    if (!fs.existsSync(inputFile)) throw new Error(`input.json was not found in ${inputDir} (run download_game.cjs first).`);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (input.skip) {
        console.log(`⏭️  ${cfg.title}: input was marked skip, nothing to build.`);
        return;
    }
    let keysAbs = '';
    if (doPack) {
        if (!keysPath || !fs.existsSync(keysPath)) throw new Error('--keys (prod.keys) was not found.');
        keysAbs = path.resolve(keysPath);
    }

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
    // Work around upstream Ounce2NX issue #241 (v0.1.8): check_swap_targets
    // rejects shader_swap replacements whose replaced shader is not in this
    // build. Only require a replacement when the shader it replaces is in
    // the pack (see PR #238).
    const sdftpPath = path.join(repoDir, 'scripts', 'sdftp.py');
    if (fs.existsSync(sdftpPath)) {
        let sdftpSrc = fs.readFileSync(sdftpPath, 'utf8');
        // Match the line whether or not it has already been patched, so the
        // fix is applied even if upstream's whitespace differs slightly.
        const re = /for m in swaps if int\(m\.group\(3\), 16\) not in have\]/;
        if (re.test(sdftpSrc)) {
            sdftpSrc = sdftpSrc.replace(re, 'for m in swaps if int(m.group(2), 16) in have and int(m.group(3), 16) not in have]');
            fs.writeFileSync(sdftpPath, sdftpSrc);
            console.log('    🩹 Patched scripts/sdftp.py (upstream issue #241)');
        } else if (sdftpSrc.includes('int(m.group(2), 16) in have and int(m.group(3), 16) not in have')) {
            console.log('    🩹 scripts/sdftp.py already patched (upstream issue #241)');
        } else {
            console.warn('    ⚠️  Could not find the check_swap_targets line to patch in scripts/sdftp.py');
        }
    }

    const profileDir = path.join(repoDir, 'games', cfg.folder);
    if (!fs.existsSync(path.join(profileDir, 'profile.ini'))) {
        throw new Error(`The profile games/${cfg.folder}/profile.ini is missing in the Ounce2NX source.`);
    }

    // ---------------------------------------------------------------- 2. extractor Python
    // Created before the dump step: the NUP extractor (and the movie/picture tools) need zstd.
    const venv = path.join(repoDir, 'external', 'shader-venv');
    let vpy = path.join(venv, 'bin', 'python3');
    const pyOk = (py, code) => spawnSync(py, ['-c', code], { cwd: repoDir, stdio: 'ignore' }).status === 0;
    const pyPip = (py, pkgs) => {
        const base = ['-m', 'pip', 'install', '--disable-pip-version-check', '-q'];
        for (const extra of [[], ['--break-system-packages'], ['--user', '--break-system-packages'], ['--user']]) {
            if (run(py, [...base, ...extra, ...pkgs], { cwd: repoDir }) === 0) return true;
        }
        return false;
    };
    if (!fs.existsSync(vpy)) {
        console.log('    🐍 Making the shader extractor Python (external/shader-venv)...');
        const st = run('python3', ['-m', 'venv', venv], { cwd: repoDir });
        if (st !== 0 || !fs.existsSync(vpy)) {
            console.log('    ⚠️  python3 -m venv is not available (install python3-venv); using the system python3 instead.');
            rmrf(venv);
            vpy = 'python3';
        }
    }
    if (vpy !== 'python3' && run(vpy, ['-c', 'import lz4, backports.zstd'], { cwd: repoDir }) !== 0) {
        console.log('    🐍 Installing the shader extractor Python packages...');
        if (!pyPip(vpy, ['-r', 'tools/shaders/requirements.txt'])) {
            throw new Error('pip install of tools/shaders/requirements.txt failed.');
        }
        if (!pyPip(vpy, ['backports.zstd', 'Pillow'])) {
            throw new Error('pip install of backports.zstd/Pillow failed.');
        }
    }
    if (vpy === 'python3' && !pyOk('python3', 'import lz4, backports.zstd, PIL')) {
        console.log('    🐍 Installing the needed Python packages on the system python3 (--user)...');
        if (!pyPip('python3', ['-r', 'tools/shaders/requirements.txt'])) {
            throw new Error('pip install of tools/shaders/requirements.txt failed.');
        }
        if (!pyPip('python3', ['backports.zstd', 'Pillow'])) {
            throw new Error('pip install of backports.zstd/Pillow failed.');
        }
    }
    if (!pyOk(vpy, 'from backports import zstd')) {
        throw new Error('Python still has no zstd module: install backports.zstd (Python 3.10-3.13) or use Python 3.14.');
    }

    // ---------------------------------------------------------------- 3. dump
    let dumpDir = '';
    let exefsDir = '';
    let romfsDir = '';
    let dlcDir = '';
    let hasDlc = false;
    if (needDump) {
        if (input.nup) {
            const nupPath = path.resolve(inputDir, input.nup);
            if (!fs.existsSync(nupPath)) throw new Error(`NUP file not found: ${nupPath}`);
            dumpDir = path.join(workDir, 'dump');
            rmrf(dumpDir);
            console.log(`    📦 Extracting the NUP (update ${updateVersion})...`);
            const st = run(vpy, ['-I', 'tools/host/o2n_nup.py', 'extract', nupPath, dumpDir, '--version', updateVersion], {
                cwd: repoDir,
            });
            if (st !== 0) throw new Error(`o2n_nup.py failed (exit ${st})`);
        } else {
            dumpDir = path.resolve(inputDir, input.dumpDir || 'dump');
        }
        exefsDir = path.join(dumpDir, 'updates', updateVersion, 'exefs');
        romfsDir = path.join(dumpDir, 'updates', updateVersion, 'romfs');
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
        dlcDir = path.join(dumpDir, 'dlc');
        hasDlc = fs.existsSync(dlcDir);
        console.log(`    ✅ Dump ready: ${path.relative(workDir, dumpDir)}${hasDlc ? ' (with DLC)' : ''}`);
    } else {
        console.log('    ⏭️  Dump not needed for this stage.');
    }

    // ---------------------------------------------------------------- 4. shader pack
    const packsDir = ensureDir(path.join(workDir, 'packs'));
    const shaderPack = path.join(packsDir, 'shaders.pack');
    const extractDir = path.join(workDir, 'shaders', 'extract');
    const shaderWork = path.join(workDir, 'shaders', 'build');
    if (skipShaders) {
        console.log('    ⏭️  Shader pack skipped (--skip-shaders): the game will start but draw nothing.');
    } else {
        if (doExtract) {
            rmrf(extractDir);
            console.log('    🔍 Extracting the shaders from the dump...');
            const extractArgs = ['-I', 'tools/shaders/o2n_shextract.py'];
            for (const d of dlcRomfsArgs(hasDlc ? dlcDir : null)) {
                extractArgs.push('--romfs', `${d.label}=${d.dir}`);
            }
            extractArgs.push(exefsDir, romfsDir, extractDir);
            const st = run(vpy, extractArgs, { cwd: repoDir });
            if (st !== 0) throw new Error(`o2n_shextract.py failed (exit ${st})`);
            if (stage === 'shaders-extract') {
                console.log('    ✅ Shader extraction done (stage: shaders-extract).');
                return;
            }
        }
        if (doShaderBuild) {
            if (!fs.existsSync(extractDir)) {
                throw new Error(`The extracted shaders were not found in ${extractDir} (run the shaders-extract stage first).`);
            }
            const shArgs = ['-I', 'tools/shaders/o2n_shbuild.py', '--profile', `games/${cfg.folder}`, '--pack', shaderPack];
            if (shaderJobs) shArgs.push('-j', shaderJobs);
            if (memGib) shArgs.push('--mem-gib', memGib);
            shArgs.push(extractDir, shaderWork);
            console.log('    🔧 Translating and compiling the shaders (this is the long step)...');
            const st = run('python3', shArgs, { cwd: repoDir });
            if (st === 3) {
                console.warn('    ⚠️  Some shaders did not build (see shaders/build/failed.txt); the pack holds the others.');
            } else if (st !== 0) {
                throw new Error(`o2n_shbuild.py failed (exit ${st})`);
            }
            if (!fs.existsSync(shaderPack)) throw new Error('The shader pack was not written.');
            console.log(`    ✅ Shader pack ready (${formatBytes(fs.statSync(shaderPack).size)})`);
        }
        if (!doExtract && !doShaderBuild) {
            console.log('    ⏭️  Shader pack step skipped for this stage.');
        }
    }

    // ---------------------------------------------------------------- 5. movie pack + menu pictures
    const moviePack = path.join(packsDir, 'movies.pack');
    if (doMovies) {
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
    } else {
        console.log('    ⏭️  Movie pack step skipped for this stage.');
    }

    const picturesPack = path.join(packsDir, 'pictures.pack');
    if (doPictures) {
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
    } else {
        console.log('    ⏭️  Menu pictures step skipped for this stage.');
    }

    if (!doPack) {
        console.log(`    ✅ Stage "${stage}" done.`);
        return;
    }

    // ---------------------------------------------------------------- 5b. home-screen icon (branded with the site name)
    let brandedIcon = null;
    if (cfg.iconUrl) {
        const ext = path.extname(new URL(cfg.iconUrl).pathname || '.png') || '.png';
        const iconSrc = path.join(workDir, 'port-icon' + ext);
        if (!fs.existsSync(iconSrc)) {
            console.log('    📥 Downloading the icon source...');
            await downloadToFile(cfg.iconUrl, iconSrc);
        }
        brandedIcon = path.join(workDir, 'icon-branded.jpg');
        const brand = params['no-branding'] === true || params['no-branding'] === 'true' ? '' : cfg.brand || '';
        makeIcon(iconSrc, brandedIcon, workDir, brand, vpy);
    }

    // ---------------------------------------------------------------- 6. local.ini + pack-game
    const localIni = [];
    localIni.push(`exefs = ${exefsDir}`);
    if (params.icon && fs.existsSync(String(params.icon))) {
        localIni.push(`icon = ${path.resolve(String(params.icon))}`);
    } else if (brandedIcon && fs.existsSync(brandedIcon)) {
        localIni.push(`icon = ${brandedIcon}`);
    }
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
    run_().catch((err) => {
        console.error(`\n❌ ${err.message}`);
        process.exit(1);
    });
} catch (err) {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
}
