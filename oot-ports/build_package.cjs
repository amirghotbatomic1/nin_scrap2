#!/usr/bin/env node

/**
 * Step 2 of the Zelda: Ocarina of Time (sthifen/Oot-GonDog, Ounce2NX) Switch port pipeline:
 * build the port from source and assemble the SD-card package ZIP.
 *
 * It builds sthifen/Oot-GonDog (a fork of Ounce2NX with its own Zelda profile games/oot-test)
 * from source and turns the user's own Switch 2 dump (update 131072) into the SD-card tree the
 * port's guide asks for:
 *   1. bootstrap.sh: devkitPro checks, borealis, hacBrewPack (NSP packer), Ounce2NX's uam,
 *      then `make app` (build/o2n-game.nso runtime + build/Ounce2NX.nro settings app)
 *   2. build-shader-tools.sh: the shader translator (o2n_xlate) and the extractor's Python
 *   3. shader pack: o2n_shextract.py + o2n_shbuild.py --profile games/oot-test (translate,
 *      compile and pack every shader, task/mesh shaders included), plus shaders.prekey
 *   4. RomFS preparation (romfs.ini): texture diet, model LOD cut, heap sizes, resource size
 *      table, then the whole RomFS as romfs.o2n-image (parts 0, 1, ..., about 18 GiB)
 *   5. movie pack (optional: o2n_movies.py, needs ffmpeg)
 *   6. branded home-screen icon (iconUrl + ninten2.ir brand bar, like bananza-ports; Pillow),
 *      game.ini (sdftp.py write-ini) and the title NSP (pack-game.py pack games/oot-test,
 *      needs prod.keys)
 *   7. stage switch/ounce2nx/... (+ switch/gondog/gondog.nro) and zip it (stored)
 *
 * Output SD layout (sdmc:/):
 *   switch/ounce2nx/Ounce2NX.nro                              settings app
 *   switch/ounce2nx/install/<Name>.nsp                        the title (runtime, no game data)
 *   switch/ounce2nx/games/oot-test/game.ini                   the profile's game settings
 *   switch/ounce2nx/games/oot-test/updates/131072/exefs/      the game code
 *   switch/ounce2nx/games/oot-test/updates/131072/romfs.o2n-image/  game data image (0, 1, ...)
 *   switch/ounce2nx/games/oot-test/shaders.pack (+ parts, sbuf, gsfold, prekey)
 *   switch/ounce2nx/games/oot-test/movies.pack                optional
 *   switch/gondog/gondog.nro                                  GonDog app (latest release)
 *
 * Output: <out>/The_Legend_of_Zelda_Ocarina_of_Time_Homebrew_Port.zip and built.json.
 *
 * Usage:
 *   node build_package.cjs --port oot --input build/inputs/oot --work work/oot --out out/oot \
 *        --keys prod.keys [--jobs N] [--skip-app] [--skip-shaders] [--skip-romfs]
 *        [--skip-movies] [--skip-gondog] [--force-shaders] [--clean] [--keep-work]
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
    downloadToFile,
} = require('./oot_ports_common.cjs');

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

function linkOrCopy(src, dest) {
    ensureDir(path.dirname(dest));
    fs.rmSync(dest, { force: true });
    try {
        fs.linkSync(src, dest); // hard link: no second copy of the big RomFS image parts
    } catch {
        fs.copyFileSync(src, dest);
    }
}

function copyFile(src, dest) {
    ensureDir(path.dirname(dest));
    fs.copyFileSync(src, dest);
}

function listDirs(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
}

// Same icon maker as bananza-ports / pokopia-ports / shank-ports (build_nsp.cjs): a 256x256 JPEG
// with the site name in a dark bar at the bottom, ready for pack-game.py's icon check.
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
    runCmd(python, [pyFile, src, dest, brand || ''], {});
    if (!fs.existsSync(dest) || fs.statSync(dest).size <= 1000) {
        throw new Error('Could not make the icon (needs Python with Pillow).');
    }
}

async function prepareIcon(cfg, workDir, params, python) {
    if (!cfg.iconUrl) return null;
    try {
        const ext = path.extname(new URL(cfg.iconUrl).pathname || '.png') || '.png';
        const src = path.join(workDir, 'port-icon' + ext);
        if (!fs.existsSync(src) || fs.statSync(src).size < 1024) {
            console.log(`    🖼️  Fetching the icon source: ${cfg.iconUrl}`);
            await downloadToFile(cfg.iconUrl, src);
        }
        const dest = path.join(workDir, 'icon-branded.jpg');
        fs.rmSync(dest, { force: true });
        const brand = flagOn(params, 'no-branding') ? '' : cfg.brand || '';
        makeIcon(src, dest, workDir, brand, python);
        const size = fs.statSync(dest).size;
        if (size > 0x20000) {
            console.warn(`    ⚠️  icon-branded.jpg is ${formatBytes(size)} (limit 128 KiB): the NSP is built without it.`);
            return null;
        }
        console.log(`    ✅ Branded icon ready (brand: ${brand || 'none'}, ${formatBytes(size)})`);
        return dest;
    } catch (e) {
        console.warn(`    ⚠️  Icon could not be made (${e.message}); the NSP is built without it.`);
        return null;
    }
}

async function run() {
    const params = parseArgs();
    const portId = params.port || 'oot';
    const cfg = portConfig(portId);
    const profileFolder = cfg.folder || 'oot-test';
    const updateVersion = String(cfg.gameUpdate || '131072');
    const inputDir = path.resolve(params.input || path.join('build', 'inputs', portId));
    const workDir = ensureDir(path.resolve(params.work || path.join('work', portId)));
    const outDir = ensureDir(path.resolve(params.out || path.join('out', portId)));
    const skipApp = flagOn(params, 'skip-app');
    const skipShaders = flagOn(params, 'skip-shaders') || flagOn(params, 'skip-pack');
    const skipRomfs = flagOn(params, 'skip-romfs');
    const skipMovies = flagOn(params, 'skip-movies');
    const skipGondog = flagOn(params, 'skip-gondog');
    const forceShaders = flagOn(params, 'force-shaders');
    const keepWork = flagOn(params, 'keep-work');
    const jobs = String(parseInt(params.jobs || process.env.O2N_JOBS || '', 10) || Math.max(1, require('os').cpus().length));

    const inputFile = path.join(inputDir, 'input.json');
    if (!fs.existsSync(inputFile)) throw new Error(`input.json was not found in ${inputDir} (run download_game.cjs first).`);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    if (input.skip) {
        console.log(`⏭️  ${cfg.title}: input was marked skip, nothing to build.`);
        return;
    }

    const repoDir = path.resolve(inputDir, input.portDir || 'source');
    const exefsDir = path.resolve(inputDir, input.exefsDir || `game/updates/${updateVersion}/exefs`);
    const romfsDir = path.resolve(inputDir, input.romfsDir || `game/updates/${updateVersion}/romfs`);
    console.log(`\n🎮 Building ${cfg.title} SD package (${cfg.portRepo} @ ${cfg.version})`);

    if (!fs.existsSync(path.join(repoDir, 'scripts', 'bootstrap.sh'))) throw new Error(`No Oot-GonDog source folder at ${repoDir}`);
    if (!fs.existsSync(path.join(repoDir, 'games', profileFolder, 'profile.ini'))) {
        throw new Error(`The Oot-GonDog source has no profile games/${profileFolder}/profile.ini.`);
    }
    for (const [label, dir] of [['exefs', exefsDir], ['romfs', romfsDir]]) {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`No game dump ${label} folder at ${dir}`);
    }
    for (const f of ['main', 'main.npdm']) {
        if (!fs.existsSync(path.join(exefsDir, f))) throw new Error(`The dump exefs folder (${exefsDir}) is missing ${f}.`);
    }
    if (walkFiles(romfsDir).length < 10) throw new Error(`The dump romfs folder (${romfsDir}) looks empty.`);

    // Work around upstream Ounce2NX issue #241 (v0.1.8): check_swap_targets rejects
    // shader_swap replacements whose replaced shader is not in this build. Only require a
    // replacement when the shader it replaces is in the pack (see PR #238).
    const sdftpPath = path.join(repoDir, 'scripts', 'sdftp.py');
    if (fs.existsSync(sdftpPath)) {
        let sdftpSrc = fs.readFileSync(sdftpPath, 'utf8');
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

    // prod.keys: pack-game.py needs it to pack the title. It is never stored in the package.
    const rawKeys = params.keys || process.env.PROD_KEYS_PATH || '';
    if (!rawKeys || !fs.existsSync(String(rawKeys)) || fs.statSync(String(rawKeys)).size === 0) {
        throw new Error('prod.keys is missing: pass --keys prod.keys (the PROD_KEYS / PROD_KEYS_B64 secret, else the site keys link).');
    }
    const keysPath = path.resolve(String(rawKeys));

    const devkitpro = process.env.DEVKITPRO || '/opt/devkitpro';
    const env = {
        ...process.env,
        DEVKITPRO: devkitpro,
        DEVKITARM: path.join(devkitpro, 'devkitARM'),
        DEVKITA64: path.join(devkitpro, 'devkitA64'),
        PATH: `${devkitpro}/tools/bin:${devkitpro}/devkitA64/bin:${process.env.PATH || ''}`,
        O2N_KEYS: keysPath,
        O2N_HACBREWPACK: path.join(repoDir, 'external', 'bin', 'hacbrewpack'),
        O2N_OUTPUT: path.join(workDir, 'titles'),
        // Mesa's software renderer for the texture diet (BC6H/BC7 decoding).
        LIBGL_ALWAYS_SOFTWARE: process.env.LIBGL_ALWAYS_SOFTWARE || '1',
        EGL_PLATFORM: process.env.EGL_PLATFORM || 'surfaceless',
    };

    const shaderExtract = path.join(workDir, 'shader-extract');
    const shaderWork = path.join(workDir, 'shader-work');
    const packDir = ensureDir(path.join(workDir, 'pack'));
    const packFile = path.join(packDir, 'shaders.pack');
    const romfsWork = path.join(workDir, 'romfs-work');
    const imageDir = path.join(workDir, 'romfs.o2n-image');
    const movieWork = path.join(workDir, 'movie-work');
    const titlesDir = ensureDir(path.join(workDir, 'titles'));
    const gameIni = path.join(workDir, 'game.ini');

    if (flagOn(params, 'clean')) {
        console.log('    🧹 Removing the old work folders (--clean)...');
        for (const d of [shaderExtract, shaderWork, packDir, romfsWork, imageDir, movieWork, titlesDir]) {
            fs.rmSync(d, { recursive: true, force: true });
        }
        ensureDir(packDir);
        ensureDir(titlesDir);
    }

    // ---------------------------------------------------------------- 1. runtime, settings app, NSP tools
    if (skipApp) {
        console.log('    ⏭️  App bootstrap skipped (--skip-app).');
    } else {
        console.log('    🔧 bootstrapping (borealis, hacBrewPack, o2n-uam, runtime + settings app)...');
        runCmd('bash', ['scripts/bootstrap.sh'], { cwd: repoDir, env, stdio: 'inherit' });
    }
    for (const f of ['build/o2n-game.nso', 'build/Ounce2NX.nro', 'external/bin/hacbrewpack']) {
        if (!fs.existsSync(path.join(repoDir, f))) throw new Error(`The bootstrap did not produce ${f}.`);
    }
    console.log('    🔧 building the shader translator and the extractor Python...');
    runCmd('bash', ['scripts/build-shader-tools.sh'], { cwd: repoDir, env, stdio: 'inherit' });
    runCmd('make', ['romfs-tools'], { cwd: repoDir, env, stdio: 'inherit' });
    const shaderPython = path.join(repoDir, 'external', 'shader-venv', 'bin', 'python3');
    if (!fs.existsSync(shaderPython)) throw new Error('external/shader-venv/bin/python3 was not created (is python3-venv installed?).');
    console.log(`    ✅ tools ready: ${path.relative(repoDir, shaderPython)}, o2n-uam, o2n_xlate, hacbrewpack`);

    // Pillow in the extractor's Python, like bananza-ports: the icon is made with the venv's python3.
    try {
        runCmd(shaderPython, ['-c', 'import PIL'], {});
    } catch {
        console.log('    🖼️  Installing Pillow into external/shader-venv...');
        runCmd(shaderPython, ['-m', 'pip', 'install', '--disable-pip-version-check', '-q', 'Pillow'], { cwd: repoDir, env, stdio: 'inherit' });
    }

    // The dump paths and the shader pack go in the git-ignored local.ini (pack-game.py reads it).
    const iconPath = await prepareIcon(cfg, workDir, params, shaderPython);
    const localIni = path.join(repoDir, 'games', profileFolder, 'local.ini');
    const localLines = [`exefs = ${exefsDir}`];
    if (fs.existsSync(packFile)) localLines.push(`shader_pack = ${packFile}`);
    if (iconPath) localLines.push(`icon = ${iconPath}`);
    fs.writeFileSync(localIni, localLines.join('\n') + '\n');

    // ---------------------------------------------------------------- 2. shader pack
    if (skipShaders) {
        console.log('    ⏭️  Shader pack skipped (--skip-shaders).');
    } else if (!forceShaders && fs.existsSync(packFile) && fs.statSync(packFile).size > 1024 * 1024) {
        console.log(`    ℹ️  Shader pack already built: ${path.basename(packFile)} (${formatBytes(fs.statSync(packFile).size)})`);
    } else {
        if (forceShaders) fs.rmSync(packFile, { force: true });
        if (!fs.existsSync(path.join(shaderExtract, 'shaders.tsv'))) {
            console.log('    🧩 Extracting the shaders from the dump (o2n_shextract.py)...');
            runCmd(shaderPython, ['-I', 'tools/shaders/o2n_shextract.py', exefsDir, romfsDir, shaderExtract], {
                cwd: repoDir,
                env,
                stdio: 'inherit',
            });
        } else {
            console.log('    ℹ️  Shader extraction found, reusing it.');
        }
        const args = [
            '-I',
            'tools/shaders/o2n_shbuild.py',
            '--profile',
            `games/${profileFolder}`,
            '--pack',
            packFile,
            '-j',
            jobs,
        ];
        if (params['mem-gib']) args.push('--mem-gib', String(params['mem-gib']));
        args.push(shaderExtract, shaderWork);
        console.log(`    🧩 Translating, compiling and packing the shaders (${jobs} processes)...`);
        try {
            runCmd('python3', args, { cwd: repoDir, env, stdio: 'inherit' });
        } catch (e) {
            try {
                const failed = path.join(shaderWork, 'failed.txt');
                if (fs.existsSync(failed)) console.error(`\n----- failed.txt (tail) -----\n${logTail(failed, 60)}`);
            } catch {
                /* ignore */
            }
            throw new Error(`The shader pack build failed (exit ${e.status ?? 1}). A rerun continues where it stopped.`);
        }
        if (!fs.existsSync(packFile) || fs.statSync(packFile).size < 1024) {
            throw new Error('o2n_shbuild.py finished but shaders.pack was not written.');
        }
        console.log(`    ✅ Shader pack ready: ${formatBytes(fs.statSync(packFile).size)}`);
    }

    // shaders.prekey (optional): lets the runtime give back the memory of shader code the game keeps loaded.
    const prekeyFile = path.join(packDir, 'shaders.prekey');
    if (!skipShaders && !fs.existsSync(prekeyFile)) {
        try {
            console.log('    🗝️  Building shaders.prekey (o2n_shprekey.py)...');
            runCmd(shaderPython, ['-I', 'tools/shaders/o2n_shprekey.py', romfsDir, prekeyFile], {
                cwd: repoDir,
                env,
                stdio: 'inherit',
            });
        } catch (e) {
            console.warn(`    ⚠️  shaders.prekey was not built (${e.message}); the game still runs without it.`);
        }
    }

    // ---------------------------------------------------------------- 3. RomFS preparation (romfs.ini)
    if (skipRomfs) {
        console.log('    ⏭️  RomFS preparation skipped (--skip-romfs).');
    } else if (fs.existsSync(path.join(imageDir, '0'))) {
        console.log('    ℹ️  romfs.o2n-image already prepared, reusing it.');
    } else {
        console.log(`    🗜️  Preparing the RomFS (textures, models, heaps, size table, image; ${jobs} jobs; this makes about 18 GiB)...`);
        runCmd(
            'python3',
            ['-I', 'tools/romfs-prep/o2n_romfs_prep.py', 'all', '--profile', `games/${profileFolder}`, romfsDir, romfsWork, imageDir, '-j', jobs],
            { cwd: repoDir, env, stdio: 'inherit' }
        );
        if (!fs.existsSync(path.join(imageDir, '0'))) throw new Error('o2n_romfs_prep.py finished but romfs.o2n-image/0 was not written.');
    }

    // ---------------------------------------------------------------- 4. movie pack (optional)
    if (skipMovies) {
        console.log('    ⏭️  Movie pack skipped (--skip-movies).');
    } else if (!whichSync('ffmpeg')) {
        console.log('    ℹ️  ffmpeg not found: no movie pack (the game still runs).');
    } else {
        try {
            console.log('    🎞️  Building the movie pack (o2n_movies.py; movies over 1280x720 or over 30 fps)...');
            runCmd('python3', ['-I', 'tools/host/o2n_movies.py', romfsDir, movieWork], { cwd: repoDir, env, stdio: 'inherit' });
            const moviesPack = path.join(movieWork, 'movies.pack');
            if (fs.existsSync(moviesPack) && fs.statSync(moviesPack).size > 1024) {
                copyFile(moviesPack, path.join(packDir, 'movies.pack'));
                console.log(`    ✅ Movie pack ready: ${formatBytes(fs.statSync(moviesPack).size)}`);
            } else {
                console.log('    ℹ️  No movie needed re-encoding.');
            }
        } catch (e) {
            console.warn(`    ⚠️  The movie pack could not be built (exit ${e.status ?? 1}); continuing without it.`);
        }
    }

    // ---------------------------------------------------------------- 5. game.ini + title NSP
    console.log('    📝 Writing game.ini (sdftp.py write-ini)...');
    runCmd('python3', ['-I', 'scripts/sdftp.py', 'write-ini', `games/${profileFolder}`, gameIni], { cwd: repoDir, env, stdio: 'inherit' });
    if (!fs.existsSync(gameIni)) throw new Error('sdftp.py write-ini did not write game.ini.');

    let nspPath = fs.readdirSync(titlesDir).map((f) => path.join(titlesDir, f)).find((f) => /\.nsp$/i.test(f) && fs.statSync(f).size > 1024);
    if (!nspPath) {
        console.log('    🏷️  Packing the title NSP (pack-game.py pack games/oot-test)...');
        runCmd('python3', ['-I', 'scripts/pack-game.py', 'pack', `games/${profileFolder}`], { cwd: repoDir, env, stdio: 'inherit' });
        nspPath = fs.readdirSync(titlesDir).map((f) => path.join(titlesDir, f)).find((f) => /\.nsp$/i.test(f));
        if (!nspPath) throw new Error('pack-game.py finished but no NSP was found.');
    }
    const nspName = path.basename(nspPath);
    console.log(`    ✅ Title ready: ${nspName} (${formatBytes(fs.statSync(nspPath).size)})`);

    // ---------------------------------------------------------------- 6. stage the SD tree
    const stageRoot = path.join(workDir, 'stage');
    fs.rmSync(stageRoot, { recursive: true, force: true });
    const sdRoot = ensureDir(path.join(stageRoot, 'switch'));
    const o2nDir = ensureDir(path.join(sdRoot, 'ounce2nx'));
    const cardGame = ensureDir(path.join(o2nDir, 'games', profileFolder));
    const cardUpdate = ensureDir(path.join(cardGame, 'updates', updateVersion));
    const cardExefs = ensureDir(path.join(cardUpdate, 'exefs'));
    const cardImage = ensureDir(path.join(cardUpdate, 'romfs.o2n-image'));
    const cardInstall = ensureDir(path.join(o2nDir, 'install'));

    console.log(`    📁 Staging switch/ounce2nx (settings app, title, game code, RomFS image, shader pack)...`);
    copyFile(path.join(repoDir, 'build', 'Ounce2NX.nro'), path.join(o2nDir, 'Ounce2NX.nro'));
    copyFile(nspPath, path.join(cardInstall, nspName));
    copyFile(gameIni, path.join(cardGame, 'game.ini'));
    for (const name of fs.readdirSync(exefsDir)) {
        const src = path.join(exefsDir, name);
        if (fs.statSync(src).isFile()) copyFile(src, path.join(cardExefs, name));
    }
    if (!skipRomfs) {
        const parts = fs.readdirSync(imageDir).filter((f) => fs.statSync(path.join(imageDir, f)).isFile());
        if (!parts.length) throw new Error(`No parts in ${imageDir}`);
        for (const part of parts) linkOrCopy(path.join(imageDir, part), path.join(cardImage, part));
        console.log(`       RomFS image: ${parts.length} part(s), ${formatBytes(parts.reduce((s, p) => s + fs.statSync(path.join(imageDir, p)).size, 0))}`);
    }
    const packFiles = fs
        .readdirSync(packDir)
        .filter((f) => f === 'movies.pack' || (/^shaders\./.test(f) && !/\.json$/.test(f)))
        .filter((f) => fs.statSync(path.join(packDir, f)).isFile());
    for (const f of packFiles) linkOrCopy(path.join(packDir, f), path.join(cardGame, f));
    console.log(`       Shader pack files: ${packFiles.join(', ') || '(none)'}`);

    // GonDog app (GPL-3.0, latest release asset): optional, for updates and texture compression on the console.
    if (!skipGondog) {
        try {
            const gondogUrl = cfg.gondogUrl || `https://github.com/${cfg.portRepo}/releases/latest/download/gondog.nro`;
            const dest = path.join(sdRoot, 'gondog', 'gondog.nro');
            console.log(`    🐶 Fetching gondog.nro: ${gondogUrl}`);
            await downloadToFile(gondogUrl, dest);
            if (fs.statSync(dest).size < 1024) throw new Error('gondog.nro is empty');
        } catch (e) {
            console.warn(`    ⚠️  gondog.nro was not fetched (${e.message}); continuing without it.`);
        }
    }

    // ---------------------------------------------------------------- 7. zip (store, fast)
    const safeTitle = cfg.title.replace(/[<>:"/\\|?*]+/g, '').trim();
    const platformLabel = (cfg.platformDefault || 'Homebrew').replace(/\s+/g, '_');
    const zipName = `${cleanFolderName(safeTitle)}_${platformLabel}_Port.zip`;
    const zipPath = path.join(outDir, zipName);
    fs.rmSync(zipPath, { force: true });

    console.log(`    🗜️  Zipping switch/ (stored, no recompression)...`);
    if (whichSync('zip')) {
        runCmd('zip', ['-r', '-0', '-q', zipPath, 'switch'], { cwd: stageRoot });
    } else if (whichSync('7z')) {
        runCmd('7z', ['a', '-tzip', '-mx=0', '-mmt=on', zipPath, 'switch'], { cwd: stageRoot });
    } else {
        throw new Error('No zip/7z tool found. Install zip or p7zip-full.');
    }
    if (!fs.existsSync(zipPath) || fs.statSync(zipPath).size < 1024) throw new Error('The package zip was not created.');
    const size = fs.statSync(zipPath).size;
    console.log(`    ✅ Package ready: ${zipName} (${formatBytes(size)})`);

    if (!keepWork) {
        // free disk: the zip holds everything; the image and intermediates are big
        for (const d of [stageRoot, imageDir, romfsWork, shaderWork, shaderExtract, movieWork]) {
            fs.rmSync(d, { recursive: true, force: true });
        }
    }

    writeResult(path.join(outDir, 'built.json'), {
        port: portId,
        title: cfg.title,
        version: cfg.version,
        portRepo: cfg.portRepo,
        titleId: cfg.nspTitleId || null,
        package: zipName,
        size,
        folder: `switch/ounce2nx/games/${profileFolder}`,
        nsp: nspName,
    });
}

run().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    process.exit(1);
});
