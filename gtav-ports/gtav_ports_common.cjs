#!/usr/bin/env node

/**
 * Shared helpers for the Grand Theft Auto V (gtav-nx) Switch port pipeline.
 *
 * It reuses the generic helpers of the Shank pipeline (downloads, archive extraction,
 * keys helpers, site API, ...) and only provides its own ports.json / portConfig.
 * Keep this folder next to ../shank-ports (the same layout as the repository).
 */

const fs = require('fs');
const path = require('path');
const base = require('../shank-ports/shank_ports_common.cjs');
const PORTS = require('./ports.json');

function portConfig(id) {
    const cfg = PORTS[id];
    if (!cfg) throw new Error(`Unknown port "${id}" (use gtav)`);
    return cfg;
}

function findFileCI(dir, relativeName) {
    const wanted = String(relativeName).toLowerCase();
    const hit = base
        .walkFiles(dir)
        .find((f) => path.relative(dir, f).split(path.sep).join('/').toLowerCase() === wanted);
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

function looksLikeStfs(filePath) {
    try {
        if (fs.statSync(filePath).size < 1024 * 1024) return false;
        const fd = fs.openSync(filePath, 'r');
        try {
            const head = Buffer.alloc(4);
            fs.readSync(fd, head, 0, 4, 0);
            const magic = head.toString('latin1');
            return magic === 'CON ' || magic === 'LIVE' || magic === 'PIRS';
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return false;
    }
}

module.exports = {
    ...base,
    PORTS,
    portConfig,
    findFileCI,
    copyDir,
    moveDir,
    looksLikeStfs,
};
