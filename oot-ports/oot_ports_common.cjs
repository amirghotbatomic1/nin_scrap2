#!/usr/bin/env node

/**
 * Shared helpers for the Zelda: Ocarina of Time (sthifen/Oot-GonDog, Ounce2NX) Switch port pipeline.
 *
 * It reuses the generic helpers of the Shank pipeline (downloads, archive extraction,
 * keys helpers, site API, ...) and only provides its own ports.json / portConfig.
 * Keep this folder next to ../shank-ports (the same layout as the repository).
 */

const base = require('../shank-ports/shank_ports_common.cjs');
const PORTS = require('./ports.json');

function portConfig(id) {
    const cfg = PORTS[id];
    if (!cfg) throw new Error(`Unknown port "${id}" (use oot)`);
    return cfg;
}

module.exports = {
    ...base,
    PORTS,
    portConfig,
};
