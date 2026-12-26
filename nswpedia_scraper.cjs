#!/usr/bin/env node

/**
 * NSWPedia Direct Download Links Scraper & Downloader
 * 
 * Features:
 *  - Search ROMs by keyword on NSWPedia
 *  - Extract complete metadata (Title, Cover, Screenshots, Description)
 *  - Extract all mirrors (Base Game, Updates, DLCs)
 *  - Follow intermediate download pages to get direct storage links (Vikingfile/Direct, 1Fichier, Datanodes)
 *  - High-speed direct file downloading with live progress bar, speed, and resume support
 *  - Modular (exportable to other scripts) and CLI executable
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * HTTP GET helper with redirect handling, custom headers and auto-retry
 */
function fetchUrl(urlStr, options = {}, retries = 4) {
    return new Promise((resolve, reject) => {
        let parsedUrl;
        try {
            parsedUrl = new URL(urlStr);
        } catch (e) {
            return reject(new Error(`Invalid URL: ${urlStr}`));
        }

        const protocol = parsedUrl.protocol === 'https:' ? https : http;

        let defaultRef = 'https://nswpedia.com/';
        if (parsedUrl.hostname.includes('switch-romz.com')) {
            defaultRef = 'https://switch-romz.com/';
        } else if (parsedUrl.hostname.includes('nintendo-roms.com')) {
            defaultRef = 'https://nintendo-roms.com/';
        } else if (parsedUrl.hostname.includes('nswvault.com')) {
            defaultRef = 'https://nswvault.com/';
        } else if (parsedUrl.hostname.includes('nxbrew.net')) {
            defaultRef = 'https://nxbrew.net/';
        } else if (parsedUrl.hostname.includes('nsvault.me') || parsedUrl.hostname.includes('dlsitex.online')) {
            defaultRef = 'https://nsvault.me/';
        }

        let cookieHeader = options.cookie || '';

        const sanitizeHeader = (val) => {
            if (!val || typeof val !== 'string') return '';
            return val.replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7E]/g, '');
        };

        const safeReferer = sanitizeHeader(options.referer || defaultRef);
        const headers = {
            'User-Agent': USER_AGENT,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9,fa;q=0.8',
            'Cache-Control': 'no-cache',
            'Pragma': 'no-cache',
            'Sec-Ch-Ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
            'Sec-Ch-Ua-Mobile': '?0',
            'Sec-Ch-Ua-Platform': '"Windows"',
            'Sec-Fetch-Dest': 'document',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'none',
            'Sec-Fetch-User': '?1',
            'Upgrade-Insecure-Requests': '1',
            'Referer': safeReferer || defaultRef,
            ...options.headers
        };

        if (cookieHeader) {
            headers['Cookie'] = cookieHeader;
        }

        const reqOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'GET',
            headers,
            rejectUnauthorized: false
        };

        const timeoutMs = options.timeout || 60000;
        let isTimedOut = false;

        const req = protocol.request(reqOptions, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                const nextUrl = new URL(res.headers.location, urlStr).href;
                return resolve(fetchUrl(nextUrl, { ...options, referer: urlStr }, retries));
            }

            let data = '';
            res.on('data', chunk => { data += chunk; });
            res.on('end', () => {
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: data,
                    finalUrl: urlStr
                });
            });
        });

        req.on('error', (err) => {
            if (retries > 0) {
                const backoffDelay = (5 - retries) * 2000;
                setTimeout(() => {
                    resolve(fetchUrl(urlStr, options, retries - 1));
                }, backoffDelay);
            } else {
                reject(err);
            }
        });

        req.setTimeout(timeoutMs, () => {
            isTimedOut = true;
            req.destroy(new Error(`Timeout fetching ${urlStr} (${timeoutMs}ms)`));
        });

        req.end();
    });
}

/**
 * Strip HTML tags and decode entities
 */
function stripHtml(html) {
    if (!html) return '';
    return html
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&rsquo;/g, "'")
        .replace(/&lsquo;/g, "'")
        .replace(/&ldquo;/g, '"')
        .replace(/&rdquo;/g, '"')
        .replace(/&#8217;/g, "'")
        .replace(/&#8216;/g, "'")
        .replace(/&#8220;/g, '"')
        .replace(/&#8221;/g, '"')
        .replace(/&#8211;/g, '-')
        .replace(/&#8212;/g, '--')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Format bytes to human readable format
 */
function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Clean filename string for safe storage on disk
 */
function sanitizeFilename(name) {
    return (name || 'rom').replace(/[<>:"/\\|?*#]/g, '_').trim();
}

/**
 * Clean and format clean title from raw game name
 */
function cleanGameTitle(title) {
    let clean = (title || 'Nintendo_Switch_Game')
        .replace(/^Download\s+/i, '')
        .replace(/\s*(?:NSP|XCI|NSZ|Full Game|\+ Update|Update|DLC|v\d+[\.\d]*)\b/gi, '')
        .replace(/[^a-zA-Z0-9_\- ]/g, ' ')
        .trim()
        .replace(/\s+/g, '_');
    return clean || 'Nintendo_Switch_Game';
}

/**
 * Clean DLC display name, stripping generic prefixes or game titles
 */
function cleanDlcDisplayName(rawName, gameTitle = '') {
    if (!rawName) return '';
    let name = rawName.trim()
        .replace(/\.(nsp|xci|nsz|rar|zip|7z)$/i, '')
        .replace(/^Download\s+/i, '')
        .replace(/\.ns$/i, '')
        .replace(/_+/g, ' ')
        .trim();

    // Check if name is generic
    if (/^(dlc|pack|all dlc|dlc pack|expansion|bonus|extra)$/i.test(name)) {
        return '';
    }

    // Normalize game title & name to alphanumeric tokens to remove repetitive title prefix
    const getTokens = (str) => (str || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(w => w.length > 1 && !/^(plus|and|the|of|a|an)$/.test(w));
    const titleTokens = getTokens(gameTitle);
    const nameTokens = getTokens(name);

    let matchCount = 0;
    for (let i = 0; i < Math.min(titleTokens.length, nameTokens.length); i++) {
        if (titleTokens[i] === nameTokens[i]) {
            matchCount++;
        } else {
            break;
        }
    }

    if (matchCount >= 2 && matchCount >= Math.min(3, titleTokens.length)) {
        const lastToken = nameTokens[matchCount - 1];
        const lastPos = name.toLowerCase().indexOf(lastToken);
        if (lastPos !== -1) {
            name = name.substring(lastPos + lastToken.length);
        }
    }

    name = name.replace(/^[\s\-_:–+]+/, '').trim();
    name = name.replace(/^DLC\s*[-–:]*\s*/i, '').replace(/\s*[-–:]*\s*DLC$/i, '').trim();

    return name;
}

/**
 * Generate proper file name for download/ROM item
 */
function generateRomFilename(gameTitle, item, extOverride = null) {
    const base = cleanGameTitle(gameTitle);
    const raw = (item.name || '').trim();
    const isGeneric = /^(all files|full game|base game|main game|download|rom|game file|update|dlc|game)$/i.test(raw);

    const ext = extOverride || (item.format ? `.${item.format.toLowerCase()}` : '.nsp');

    let typeSuffix = '';
    if (item.type === 'Update') {
        const ver = item.version && item.version !== 'Update' ? `_${item.version}` : '_Update';
        typeSuffix = ver;
    } else if (item.type === 'DLC') {
        const dlcName = cleanDlcDisplayName(raw, gameTitle);
        if (dlcName && dlcName.length > 1) {
            const cleanDlcPart = dlcName.replace(/[^a-zA-Z0-9_\- ]/g, ' ').trim().replace(/\s+/g, '_');
            typeSuffix = `_DLC_${cleanDlcPart || 'Pack'}`.replace(/_+/g, '_');
        } else {
            typeSuffix = '_DLC';
        }
    } else if (!isGeneric) {
        // Differentiate Base Game variants, mods, or patches (e.g., "Base Game JP", "MOD Ultrawide")
        let variantPart = raw.replace(new RegExp(gameTitle.replace(/[^a-zA-Z0-9]/g, '.*'), 'gi'), '').trim();
        variantPart = variantPart.replace(/^base\s*game\s*/i, '').trim();
        variantPart = variantPart.replace(/[^a-zA-Z0-9_\- ]/g, ' ').trim().replace(/\s+/g, '_');
        if (variantPart && !/^(base_game|game|rom)$/i.test(variantPart)) {
            typeSuffix = `_${variantPart}`.replace(/_+/g, '_');
        }
    }

    return `${base}${typeSuffix}${ext}`;
}

/**
 * Parse ROM details (Type, Version, Format) from item title
 */
function parseRomItemDetails(title, formatHint = '') {
    const raw = (title || '').trim();
    let type = 'Base Game';
    let version = 'v1.0.0';
    let format = (formatHint || '').toUpperCase().trim();

    if (/\.xci/i.test(raw) || /\[XCI\]/i.test(raw) || format === 'XCI') {
        format = 'XCI';
    } else if (/\.nsz/i.test(raw) || /\[NSZ\]/i.test(raw) || format === 'NSZ') {
        format = 'NSZ';
    } else if (/\.7z/i.test(raw) || format === '7Z') {
        format = '7Z';
    } else if (/\.zip/i.test(raw) || format === 'ZIP') {
        format = 'ZIP';
    } else if (/\.rar/i.test(raw) || format === 'RAR') {
        format = 'RAR';
    } else if (!format) {
        format = 'NSP';
    }

    if (/update/i.test(raw) || /\[v?\d+\]/i.test(raw)) {
        type = 'Update';
        const vMatch = raw.match(/v?(\d+(?:\.\d+)*)/i) || raw.match(/\[v?(\d+)\]/i);
        if (vMatch && vMatch[1]) {
            version = vMatch[0].startsWith('v') || vMatch[0].startsWith('V') ? vMatch[0] : `v${vMatch[1]}`;
        } else {
            version = 'Update';
        }
    } else if (/dlc/i.test(raw) || /pack/i.test(raw) || /expansion/i.test(raw) || /unlocker/i.test(raw) || /challenge/i.test(raw) || /story/i.test(raw) || /costume/i.test(raw) || /weapon/i.test(raw) || /bonus/i.test(raw) || /adventure/i.test(raw) || /add\s+/i.test(raw) || /season\s*pass/i.test(raw)) {
        type = 'DLC';
        version = 'DLC';
    } else if (/base/i.test(raw) || /main/i.test(raw)) {
        type = 'Base Game';
        version = 'v1.0.0';
    }

    return { raw, type, version, format };
}

/**
 * Search NSWPedia or NSVault for games matching query
 */
async function searchGames(query, limit = 10, source = 'all') {
    const results = [];
    const seenUrls = new Set();

    // 1. Search NSWPedia
    if (source === 'all' || source === 'nswpedia') {
        try {
            const searchUrl = `https://nswpedia.com/?s=${encodeURIComponent(query)}`;
            const response = await fetchUrl(searchUrl);
            const html = response.body;

            const itemRegex = /<div class="archive-left subtitle">([\s\S]*?)<\/div>\s*<\/div>/gi;
            let match;

            while ((match = itemRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/href=['"](https:\/\/nswpedia\.com\/nintendo-switch-roms\/[^'"]+)['"][^>]*>([\s\S]*?)<\/a>/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const rawTitle = stripHtml(linkMatch[2]);
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const cover = imgMatch ? imgMatch[1] : null;

                const badges = [];
                const badgeRegex = /<span class="badge[^"]*">([^<]+)<\/span>/gi;
                let bMatch;
                while ((bMatch = badgeRegex.exec(block)) !== null) {
                    badges.push(stripHtml(bMatch[1]));
                }

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges,
                    source: 'NSWPedia'
                });
            }
        } catch (err) {
            // Ignore search error
        }
    }

    // 2. Search NSVault
    if ((source === 'all' || source === 'nsvault') && results.length < limit) {
        try {
            const nsvaultSearchUrl = `https://nsvault.me/?s=${encodeURIComponent(query)}`;
            const response = await fetchUrl(nsvaultSearchUrl, { referer: 'https://nsvault.me/' });
            const html = response.body;

            // Pattern for NSVault search cards / article links
            const cardRegex = /<a\b[^>]*\bhref=['"](https:\/\/nsvault\.me\/roms\/[^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
            let match;

            while ((match = cardRegex.exec(html)) !== null && results.length < limit) {
                const url = match[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const block = match[2];
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const titleMatch = block.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i) || block.match(/class=['"][^'"]*title[^'"]*['"][^>]*>([\s\S]*?)<\//i);
                
                let rawTitle = titleMatch ? stripHtml(titleMatch[1]) : '';
                if (!rawTitle) {
                    const fallbackSlug = url.split('/').filter(Boolean).pop() || '';
                    rawTitle = fallbackSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'NSVault'
                });
            }
        } catch (err) {
            // Ignore NSVault search error
        }
    }

    // 3. Search Nintendo-ROMs
    if ((source === 'all' || source === 'nintendo-roms') && results.length < limit) {
        try {
            const nrSearchUrl = `https://nintendo-roms.com/?s=${encodeURIComponent(query)}`;
            const response = await fetchUrl(nrSearchUrl, { referer: 'https://nintendo-roms.com/' });
            const html = response.body;

            const cardRegex = /<article\b[^>]*class=['"][^'"]*rom-card[^'"]*['"][^>]*>([\s\S]*?)<\/article>/gi;
            let match;

            while ((match = cardRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/<a\b[^>]*href=['"](https?:\/\/nintendo-roms\.com\/rom\/[^'"]+)['"]/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const titleMatch = block.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i) ||
                                   block.match(/class=['"][^'"]*title[^'"]*['"][^>]*>([\s\S]*?)<\//i);

                let rawTitle = titleMatch ? stripHtml(titleMatch[1]) : '';
                if (!rawTitle) {
                    const fallbackSlug = url.split('/').filter(Boolean).pop() || '';
                    rawTitle = fallbackSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: sanitizeDisplayTitle(rawTitle),
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'Nintendo-ROMs'
                });
            }
        } catch (err) {
            // Ignore Nintendo-ROMs search error
        }
    }

    // 4. Search NXBrew
    if ((source === 'all' || source === 'nxbrew') && results.length < limit) {
        try {
            const nxbrewSearchUrl = `https://nxbrew.net/?s=${encodeURIComponent(query)}`;
            const response = await fetchUrl(nxbrewSearchUrl, { referer: 'https://nxbrew.net/' });
            const html = response.body;

            // WordPress articles: <article class="... post-list ..."> ... <h2 class="post-title"><a href="...">Title</a></h2>
            const articleRegex = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
            let match;

            while ((match = articleRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/<a\b[^>]*href=['"](https:\/\/nxbrew\.net\/[a-z0-9-]+\/)['"][^>]*>([\s\S]*?)<\/a>/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const rawTitle = stripHtml(linkMatch[2]).trim();
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const cover = imgMatch ? imgMatch[1] : null;

                const badges = [];
                const catRegex = /category-([a-z0-9-]+)/gi;
                let cMatch;
                while ((cMatch = catRegex.exec(match[0])) !== null) {
                    const cat = cMatch[1].replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                    if (!badges.includes(cat)) badges.push(cat);
                }

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges,
                    source: 'NXBrew'
                });
            }
        } catch (err) {
            // Ignore NXBrew search error
        }
    }

    // 5. Search NSWVault (nswvault.com) — <article class="game-card"> cards
    if ((source === 'all' || source === 'nswvault') && results.length < limit) {
        try {
            const nswvSearchUrl = `https://nswvault.com/?s=${encodeURIComponent(query)}`;
            const response = await fetchUrl(nswvSearchUrl, { referer: 'https://nswvault.com/' });
            const html = response.body;

            const cardRegex = /<article\b[^>]*class=['"][^'"]*game-card[^'"]*['"][^>]*>([\s\S]*?)<\/article>/gi;
            let match;

            while ((match = cardRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/<a\b[^>]*\bhref=['"](https:\/\/nswvault\.com\/nintendo-switch\/roms\/[^'"]+)['"]/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const titleMatch = block.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i) ||
                                   block.match(/class=['"][^'"]*card-title[^'"]*['"][^>]*>([\s\S]*?)<\//i);

                let rawTitle = titleMatch ? stripHtml(titleMatch[1]) : '';
                if (!rawTitle) {
                    const fallbackSlug = url.split('/').filter(Boolean).pop() || '';
                    rawTitle = fallbackSlug.replace(/\.html$/i, '').replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'NSWVault'
                });
            }
        } catch (err) {
            // Ignore NSWVault search error
        }
    }

    return results;
}

/**
 * Fetch latest ROMs from category page (NSWPedia or NSVault)
 */
async function getLatestGames(page = 1, limit = 12, source = 'all') {
    const results = [];
    const seenUrls = new Set();

    if (source === 'all' || source === 'nswpedia') {
        try {
            const catUrl = page > 1 
                ? `https://nswpedia.com/category/nintendo-switch-roms/page/${page}/`
                : `https://nswpedia.com/category/nintendo-switch-roms/`;

            const response = await fetchUrl(catUrl);
            const html = response.body;

            const itemRegex = /<div class="archive-left subtitle">([\s\S]*?)<\/div>\s*<\/div>/gi;
            let match;

            while ((match = itemRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/href=['"](https:\/\/nswpedia\.com\/nintendo-switch-roms\/[^'"]+)['"][^>]*>([\s\S]*?)<\/a>/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const rawTitle = stripHtml(linkMatch[2]);
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const cover = imgMatch ? imgMatch[1] : null;

                const badges = [];
                const badgeRegex = /<span class="badge[^"]*">([^<]+)<\/span>/gi;
                let bMatch;
                while ((bMatch = badgeRegex.exec(block)) !== null) {
                    badges.push(stripHtml(bMatch[1]));
                }

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges,
                    source: 'NSWPedia'
                });
            }
        } catch (err) {
            // Ignore
        }
    }

    if ((source === 'all' || source === 'nsvault') && results.length < limit) {
        try {
            const nsvCatUrl = page > 1 
                ? `https://nsvault.me/nintendo-switch-roms/page/${page}/`
                : `https://nsvault.me/nintendo-switch-roms/`;

            const response = await fetchUrl(nsvCatUrl, { referer: 'https://nsvault.me/' });
            const html = response.body;

            const cardRegex = /<a\b[^>]*\bhref=['"](https:\/\/nsvault\.me\/roms\/[^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
            let match;

            while ((match = cardRegex.exec(html)) !== null && results.length < limit) {
                const url = match[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const block = match[2];
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const titleMatch = block.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i) || block.match(/class=['"][^'"]*title[^'"]*['"][^>]*>([\s\S]*?)<\//i);
                
                let rawTitle = titleMatch ? stripHtml(titleMatch[1]) : '';
                if (!rawTitle) {
                    const fallbackSlug = url.split('/').filter(Boolean).pop() || '';
                    rawTitle = fallbackSlug.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'NSVault'
                });
            }
        } catch (err) {
            // Ignore
        }
    }

    if ((source === 'all' || source === 'nxbrew') && results.length < limit) {
        try {
            const nxbCatUrl = page > 1
                ? `https://nxbrew.net/switch-games/page/${page}/`
                : `https://nxbrew.net/switch-games/`;

            const response = await fetchUrl(nxbCatUrl, { referer: 'https://nxbrew.net/' });
            const html = response.body;

            const articleRegex = /<article\b[^>]*>([\s\S]*?)<\/article>/gi;
            let match;

            while ((match = articleRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/<a\b[^>]*href=['"](https:\/\/nxbrew\.net\/[a-z0-9-]+\/)['"][^>]*>([\s\S]*?)<\/a>/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const rawTitle = stripHtml(linkMatch[2]).trim();
                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'NXBrew'
                });
            }
        } catch (err) {
            // Ignore NXBrew listing error
        }
    }

    if ((source === 'all' || source === 'nswvault') && results.length < limit) {
        try {
            const nswvCatUrl = page > 1
                ? `https://nswvault.com/nintendo-switch/roms/page/${page}`
                : `https://nswvault.com/nintendo-switch/roms`;

            const response = await fetchUrl(nswvCatUrl, { referer: 'https://nswvault.com/' });
            const html = response.body;

            const cardRegex = /<article\b[^>]*class=['"][^'"]*game-card[^'"]*['"][^>]*>([\s\S]*?)<\/article>/gi;
            let match;

            while ((match = cardRegex.exec(html)) !== null && results.length < limit) {
                const block = match[1];
                const linkMatch = block.match(/<a\b[^>]*\bhref=['"](https:\/\/nswvault\.com\/nintendo-switch\/roms\/[^'"]+)['"]/i);
                if (!linkMatch) continue;

                const url = linkMatch[1];
                if (seenUrls.has(url)) continue;
                seenUrls.add(url);

                const imgMatch = block.match(/<img[^>]+src=['"]([^'"]+)['"]/i);
                const titleMatch = block.match(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/i) ||
                                   block.match(/class=['"][^'"]*card-title[^'"]*['"][^>]*>([\s\S]*?)<\//i);

                let rawTitle = titleMatch ? stripHtml(titleMatch[1]) : '';
                if (!rawTitle) {
                    const fallbackSlug = url.split('/').filter(Boolean).pop() || '';
                    rawTitle = fallbackSlug.replace(/\.html$/i, '').replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
                }

                const cover = imgMatch ? imgMatch[1] : null;

                results.push({
                    title: rawTitle,
                    url,
                    cover,
                    badges: ['Switch'],
                    source: 'NSWVault'
                });
            }
        } catch (err) {
            // Ignore NSWVault listing error
        }
    }

    return results;
}

/**
 * Solve Cap challenge PoW (Proof of Work)
 */
function solveCapChallenge(token, chal) {
    function Se(D, y) {
        let n = (function(h) {
            let p = 2166136261;
            for (let g = 0; g < h.length; g++) {
                p ^= h.charCodeAt(g);
                p += (p << 1) + (p << 4) + (p << 7) + (p << 8) + (p << 24);
            }
            return p >>> 0;
        })(D);
        let s = '';
        function u() {
            n ^= n << 13;
            n ^= n >>> 17;
            n ^= n << 5;
            return n >>> 0;
        }
        for (; s.length < y; ) s += u().toString(16).padStart(8, '0');
        return s.substring(0, y);
    }

    function solveSingle(salt, targetHex) {
        const targetLen = targetHex.length * 4;
        const targetBytesLen = Math.floor(targetLen / 8);
        const remBits = targetLen % 8;
        const paddedHex = targetHex.length % 2 === 0 ? targetHex : targetHex + '0';
        const targetBytes = Buffer.from(paddedHex, 'hex');
        const mask = remBits > 0 ? (255 << (8 - remBits)) & 255 : 0;

        let nonce = 0;
        while (true) {
            const str = salt + nonce;
            const hash = crypto.createHash('sha256').update(str).digest();
            let match = true;
            for (let i = 0; i < targetBytesLen; i++) {
                if (hash[i] !== targetBytes[i]) {
                    match = false;
                    break;
                }
            }
            if (match && remBits > 0) {
                if ((hash[targetBytesLen] & mask) !== (targetBytes[targetBytesLen] & mask)) {
                    match = false;
                }
            }
            if (match) return nonce;
            nonce++;
        }
    }

    const challenges = [];
    let Ue = 0;
    for (let i = 0; i < chal.c; i++) {
        Ue++;
        challenges.push([Se(`${token}${Ue}`, chal.s), Se(`${token}${Ue}d`, chal.d)]);
    }

    return challenges.map(([salt, target]) => solveSingle(salt, target));
}

/**
 * Execute dynamic math state calculation from Cap instrumentation script
 */
function runCapInstrumentation(code) {
    const nonceMatch = code.match(/nonce:\"([a-f0-9]+)\"/);
    const nonce = nonceMatch ? nonceMatch[1] : null;

    class FakeElement {
        constructor() {
            this.children = [];
            this.parentNode = null;
            this.innerText = '';
            this.style = {};
        }
        appendChild(c) {
            this.children.push(c);
            c.parentNode = this;
            return c;
        }
        removeChild(c) {
            const idx = this.children.indexOf(c);
            if (idx !== -1) {
                this.children.splice(idx, 1);
                c.parentNode = null;
            }
            return c;
        }
        get lastElementChild() {
            return this.children.length > 0 ? this.children[this.children.length - 1] : null;
        }
    }

    const document = {
        createElement: () => new FakeElement(),
        body: new FakeElement()
    };
    const navigator = {
        userAgent: USER_AGENT
    };

    const mathBlockMatch = code.match(/(var\s+[a-z0-9]+=\d+;var\s+[a-z0-9]+=\d+;[\s\S]*?return\s+[a-z0-9]+;\s*\}\)\(\);)/);
    if (!mathBlockMatch) {
        throw new Error('Cap instrumentation math block not matched');
    }

    const mathCode = mathBlockMatch[1];
    const cleanCode = mathCode.replace(/return\s+([a-z0-9]+);\s*\}\)\(\);/, 'return $1;');
    const fn = new Function('document', 'navigator', cleanCode);
    const state = fn(document, navigator);

    return {
        i: nonce,
        state,
        ts: Date.now()
    };
}

/**
 * Automatically solve Cap captcha on share.zip and resolve direct Cloudflare R2 / S3 download link
 */
async function resolveShareZipDirectLink(shareZipUrl) {
    const m = shareZipUrl.match(/\/file\/([a-f0-9\-]+)/i);
    if (!m) return null;
    const publicId = m[1];

    function sendShareZipRequest(url, options = {}, body = null) {
        return new Promise((resolve, reject) => {
            const u = new URL(url);
            const headers = {
                'User-Agent': USER_AGENT,
                'Accept': 'application/json, text/plain, */*',
                'Origin': 'https://share.zip',
                'Referer': shareZipUrl,
                ...options.headers
            };
            if (body) headers['Content-Type'] = 'application/json';
            const req = https.request(u, {
                method: options.method || 'GET',
                headers
            }, res => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
            });
            req.on('error', reject);
            if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
            req.end();
        });
    }

    // 1. Request Cap challenge
    const chalRes = await sendShareZipRequest('https://api.share.zip/api/v1/cap/challenge', { method: 'POST' });
    if (chalRes.status !== 201 && chalRes.status !== 200) {
        throw new Error(`Failed to request Cap challenge: HTTP ${chalRes.status}`);
    }
    const chalData = JSON.parse(chalRes.body);

    // 2. Solve PoW
    const solutions = solveCapChallenge(chalData.token, chalData.challenge);

    // 3. Solve Instrumentation
    let instrResult = null;
    if (chalData.instrumentation) {
        const buf = Buffer.from(chalData.instrumentation, 'base64');
        const rawInstr = zlib.inflateRawSync(buf).toString('utf-8');
        instrResult = runCapInstrumentation(rawInstr);
    }

    // 4. Redeem Cap Token
    const redeemRes = await sendShareZipRequest('https://api.share.zip/api/v1/cap/redeem', { method: 'POST' }, {
        token: chalData.token,
        solutions,
        instr: instrResult
    });
    if (redeemRes.status !== 201 && redeemRes.status !== 200) {
        throw new Error(`Failed to redeem Cap token: HTTP ${redeemRes.status} ${redeemRes.body}`);
    }
    const redeemData = JSON.parse(redeemRes.body);
    if (!redeemData.success || !redeemData.token) {
        throw new Error(`Cap token rejected: ${redeemRes.body}`);
    }

    // 5. Request download URL using Cap Token
    const dlRes = await sendShareZipRequest(`https://api.share.zip/api/v1/public/files/${publicId}/download`, { method: 'POST' }, {
        capToken: redeemData.token
    });
    if (dlRes.status !== 201 && dlRes.status !== 200) {
        throw new Error(`Failed to generate share.zip download URL: HTTP ${dlRes.status}`);
    }
    const dlData = JSON.parse(dlRes.body);
    if (!dlData.downloadUrl) {
        throw new Error('No downloadUrl returned by share.zip API');
    }

    // 6. Follow redirect to obtain direct S3 / R2 storage download URL
    const redirectRes = await new Promise((resolve, reject) => {
        https.get(dlData.downloadUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': 'https://share.zip/'
            }
        }, res => {
            resolve({ status: res.statusCode, location: res.headers.location });
        }).on('error', reject);
    });

    return redirectRes.location || dlData.downloadUrl;
}

/**
 * Resolve nintendo-short.site countdown short link to direct destination URL
 */
async function resolveNintendoShortLink(shortUrl) {
    try {
        const parsed = new URL(shortUrl);
        const initialRes = await new Promise((resolve, reject) => {
            const client = parsed.protocol === 'https:' ? https : http;
            client.get(shortUrl, {
                headers: {
                    'User-Agent': USER_AGENT,
                    'Referer': 'https://nintendo-roms.com/'
                }
            }, res => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => resolve({ headers: res.headers, body: data }));
            }).on('error', reject);
        });

        const cookies = (initialRes.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
        const html = initialRes.body;

        const csrfMatch = html.match(/name="_csrfToken"\s+[^>]*value="([^"]+)"/i) || html.match(/value="([^"]+)"\s+[^>]*name="_csrfToken"/i);
        const adDataMatch = html.match(/name="ad_form_data"\s+[^>]*value="([^"]+)"/i) || html.match(/value="([^"]+)"\s+[^>]*name="ad_form_data"/i);
        const fieldsMatch = html.match(/name="_Token\[fields\]"\s+[^>]*value="([^"]+)"/i);
        const unlockedMatch = html.match(/name="_Token\[unlocked\]"\s+[^>]*value="([^"]+)"/i);

        if (!csrfMatch || !adDataMatch) {
            return null;
        }

        const params = new URLSearchParams();
        params.append('_method', 'POST');
        params.append('_csrfToken', csrfMatch[1]);
        params.append('ad_form_data', adDataMatch[1]);
        if (fieldsMatch) params.append('_Token[fields]', fieldsMatch[1]);
        if (unlockedMatch) params.append('_Token[unlocked]', unlockedMatch[1]);

        const postBody = params.toString();

        // Wait 5.2s for short link server countdown
        await new Promise(r => setTimeout(r, 5200));

        const postRes = await new Promise((resolve, reject) => {
            const req = http.request({
                hostname: parsed.hostname,
                port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
                path: '/links/go',
                method: 'POST',
                headers: {
                    'User-Agent': USER_AGENT,
                    'Referer': shortUrl,
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'X-Requested-With': 'XMLHttpRequest',
                    'Accept': 'application/json, text/javascript, */*; q=0.01',
                    'Cookie': cookies,
                    'Content-Length': Buffer.byteLength(postBody)
                }
            }, res => {
                let data = '';
                res.on('data', c => data += c);
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
            });
            req.on('error', reject);
            req.write(postBody);
            req.end();
        });

        if (postRes.body) {
            try {
                const parsedBody = JSON.parse(postRes.body);
                if (parsedBody && parsedBody.url) {
                    return parsedBody.url.replace(/\\/g, '');
                }
            } catch {}
        }

        return null;
    } catch (err) {
        console.warn(`    ⚠️ Failed to resolve nintendo-short link (${shortUrl}): ${err.message}`);
        return null;
    }
}

/**
 * Resolve ouo.io / ouo.press short links (used by NXBrew & similar sites) via
 * the Python helper (ouo_resolver.py) which impersonates a browser TLS fingerprint
 * and harvests a reCAPTCHA v3 token. Runs one Python process per batch of codes.
 */
const OUO_RESOLVER_PY = path.join(__dirname, 'ouo_resolver.py');
const _ouoCache = new Map();
let _ouoPythonBroken = false;

function resolveOuoLinks(codesOrUrls) {
    return new Promise((resolve) => {
        const codes = [...new Set((codesOrUrls || [])
            .filter(c => c && typeof c === 'string')
            .map(c => c.trim().split('?')[0].replace(/\/$/, '').split('/').pop())
            .filter(Boolean))];

        const out = {};
        const pending = codes.filter(c => !_ouoCache.has(c));
        codes.forEach(c => { if (_ouoCache.has(c)) out[c] = _ouoCache.get(c); });

        if (pending.length === 0) return resolve(out);
        if (_ouoPythonBroken) {
            pending.forEach(c => out[c] = null);
            return resolve(out);
        }

        const { spawn } = require('child_process');
        const py = process.env.OUO_RESOLVER_PYTHON || 'python3';
        const proc = spawn(py, [OUO_RESOLVER_PY, ...pending], { timeout: 120000 + pending.length * 30000 });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', d => { stdout += d; });
        proc.stderr.on('data', d => { stderr += d; });
        proc.on('error', (err) => {
            console.warn(`    ⚠️ ouo_resolver.py not executable (${err.message}) - ouo links will stay unresolved.`);
            _ouoPythonBroken = true;
            pending.forEach(c => { _ouoCache.set(c, null); out[c] = null; });
            resolve(out);
        });
        proc.on('close', (code) => {
            if (code !== 0 || !stdout.trim()) {
                console.warn(`    ⚠️ ouo_resolver.py failed (exit ${code})${stderr ? ': ' + stderr.split('\n')[0] : ''}`);
                _ouoPythonBroken = true;
                pending.forEach(c => { _ouoCache.set(c, null); out[c] = null; });
                return resolve(out);
            }
            try {
                const map = JSON.parse(stdout.trim().split('\n').pop());
                for (const [k, v] of Object.entries(map)) {
                    // Only cache successful resolutions so failed links can be retried later
                    if (v) _ouoCache.set(k, v);
                    out[k] = v || null;
                }
            } catch (e) {
                console.warn(`    ⚠️ Failed to parse ouo_resolver.py output: ${e.message}`);
                _ouoPythonBroken = true;
                pending.forEach(c => { _ouoCache.set(c, null); out[c] = null; });
            }
            resolve(out);
        });
    });
}

/**
 * Resolve direct download storage link from intermediate NSWPedia / NSVault / Dlsitex / Nintendo-Short download URL
 */
async function resolveDirectDownloadLink(downloadListUrl, options = {}) {
    try {
        if (/ouo\.(io|press)\//i.test(downloadListUrl)) {
            const map = await resolveOuoLinks([downloadListUrl]);
            const code = downloadListUrl.trim().split('?')[0].replace(/\/$/, '').split('/').pop();
            if (map[code]) return map[code];
        }
        if (/nintendo-short\.site/i.test(downloadListUrl)) {
            const resolved = await resolveNintendoShortLink(downloadListUrl);
            if (resolved) return resolved;
        }

        const res = await fetchUrl(downloadListUrl, options);
        const html = res.body;

        // 1. Direct storage servers and mirrors (including Dlsitex high speed storage, Vikingfile, 1Fichier, Mediafire, share.zip, etc.)
        const directMatch = html.match(/href=['"](https?:\/\/(?:s\d+\.dlsitex\.online|vikingfile|share\.zip|1fichier|datanodes|multiup|rushupload|mediafire|mega|megaup|drive\.google|send\.cm|pixeldrain)[^'"]+)['"]/i);

        // 1.5 NSWVault dl-ready container or "click here" link
        const dlReadyMatch = html.match(/<div\b[^>]*id=['"]dl-ready['"][^>]*>[\s\S]*?<a\b[^>]+href=['"](https?:\/\/[^'"]+)['"]/i) ||
                             html.match(/<a\b[^>]+href=['"](https?:\/\/[^'"]+)['"][^>]*>\s*click\s+here\s*<\/a>/i);

        // 2. Button with class btn-download or id download-link
        const btnMatch = dlReadyMatch ||
                         html.match(/<a\b[^>]*\bclass=['"][^'"]*btn-download[^'"]*['"][^>]*\bhref=['"]([^'"]+)['"]/i) ||
                         html.match(/<a\b[^>]*\bhref=['"]([^'"]+)['"][^>]*\bclass=['"][^'"]*btn-download[^'"]*['"]/i);

        const match = btnMatch ||
                      html.match(/<a[^>]+id=['"]download-link['"][^>]+href=['"]([^'"]+)['"]/i) ||
                      html.match(/id=['"]download-link['"][^>]*\s+href=['"]([^'"]+)['"]/i) ||
                      html.match(/href=['"]([^'"]+)['"][^>]*id=['"]download-link['"]/i);

        let targetUrl = null;
        if (directMatch && (!match || /nswpediax\.site/i.test(match[1]))) {
            targetUrl = directMatch[1].replace(/&amp;/g, '&');
        } else if (match) {
            const url = match[1].replace(/&amp;/g, '&');
            if (/nswpediax\.site/i.test(url) && directMatch) {
                targetUrl = directMatch[1].replace(/&amp;/g, '&');
            } else {
                targetUrl = url;
            }
        } else if (directMatch) {
            targetUrl = directMatch[1].replace(/&amp;/g, '&');
        }

        // Decode HTML entities inside URLs (e.g. 1Fichier links rendered as &#038;af=...)
        if (targetUrl) {
            targetUrl = targetUrl.replace(/&#0*38;(?!\d)|&#x0*26;/gi, '&').replace(/&amp;/g, '&');
        }

        if (targetUrl) {
            // Check if URL points to share.zip which requires solving Cap captcha
            if (targetUrl.includes('share.zip/file/')) {
                try {
                    const resolvedShareZip = await resolveShareZipDirectLink(targetUrl);
                    if (resolvedShareZip) {
                        return resolvedShareZip;
                    }
                } catch (szErr) {
                    console.warn(`    ⚠️ Failed to resolve share.zip captcha link (${targetUrl}): ${szErr.message}`);
                }
            }
            return targetUrl;
        }

        return null;
    } catch (err) {
        return null;
    }
}

/**
 * Clean and format human-readable game title
 */
function sanitizeDisplayTitle(rawTitle) {
    if (!rawTitle) return '';
    let title = stripHtml(rawTitle);

    // Remove "Download " prefix
    title = title.replace(/^\s*Download\s+/i, '');

    // Remove site brand if present (NSWpedia, NSVault, NSWVault, Nintendo-ROMs, or Switch-Romz)
    title = title.replace(/\s*[-–|]\s*(?:NSWpedia(?:\.com)?|NSVault(?:\.(?:me|com))?|NSWVault(?:\.com)?|Nintendo-?ROMs?(?:\.com)?|Switch-?Romz?(?:\.com)?)\s*$/i, '');
    title = title.replace(/^(?:NSWpedia(?:\.com)?|NSVault(?:\.(?:me|com))?|NSWVault(?:\.com)?|Nintendo-?ROMs?(?:\.com)?|Switch-?Romz?(?:\.com)?)\s*[-–|:]*\s*/i, '');
    title = title.replace(/\s*Switch\s*[-–|]\s*(?:NSWpedia|NSVault(?:\.(?:me|com))?|NSWVault(?:\.com)?|Nintendo-?ROMs?(?:\.com)?|Switch-?Romz?(?:\.com)?)\s*$/i, '');
    title = title.replace(/\s+Switch\s+(?:NSP(?:\/XCI)?|XCI)\s+(?:ROM|Rom).*/i, '');
    title = title.replace(/\s+(?:NSP|XCI)\s+Switch\s+ROM\s+Download.*/i, '');

    // Remove ROM terms, formats, versions, updates, DLC suffixes
    title = title.replace(/\s*\[(?:DLC|Update|DLC\/Update|eShop)\]/gi, '');
    title = title.replace(/\s*\(eShop\)/gi, '');
    title = title.replace(/\s*\(?(?:NSP|XCI|NSZ)(?:\/(?:NSP|XCI|NSZ))?\)?\s*(?:\+\s*Update|\+\s*DLC|Full Game|Update|DLC|v\d+[\.\d]*|\bROM\b|Base Game).*/gi, '');
    title = title.replace(/\s*\(?(?:NSP|XCI|NSZ)\)?\s*$/gi, '');
    title = title.replace(/\b(?:NSP|XCI|NSZ)\b\s*$/gi, '');
    title = title.replace(/\s*\+\s*(?:Update|DLC).*/gi, '');
    title = title.replace(/\s*v\d+[\.\d]*\s*$/gi, '');

    // Trim trailing punctuation like colons, hyphens, pluses, slashes, or whitespace
    title = title.replace(/[\s\-_:+/]+$/, '').trim();

    return title;
}

/**
 * Extract clean game title from HTML
 */
function extractGameTitle(html, fallbackSlug = '') {
    if (!html) return '';

    // 1. Check all <h1> tags in html, filtering out logo / site headers
    const h1Regex = /<h1[^>]*>([\s\S]*?)<\/h1>/gi;
    let match;
    while ((match = h1Regex.exec(html)) !== null) {
        const text = stripHtml(match[1]).trim();
        if (text && !/(?:nswpedia|nsvault|nintendo-?roms)/i.test(text)) {
            const cleaned = sanitizeDisplayTitle(text);
            if (cleaned && cleaned.length >= 2 && !/(?:nswpedia|nsvault|nintendo-?roms)/i.test(cleaned)) {
                return cleaned;
            }
        }
    }

    // 2. Check <meta property="og:title">
    const ogTitleMatch = html.match(/<meta\s+property=['"]og:title['"]\s+content=['"]([^'"]+)['"]/i) ||
                         html.match(/<meta\s+content=['"]([^'"]+)['"]\s+property=['"]og:title['"]/i);
    if (ogTitleMatch) {
        const cleaned = sanitizeDisplayTitle(ogTitleMatch[1]);
        if (cleaned && cleaned.length >= 2 && !/(?:nswpedia|nsvault|nintendo-?roms)/i.test(cleaned)) {
            return cleaned;
        }
    }

    // 3. Check <title> tag
    const titleTagMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleTagMatch) {
        const cleaned = sanitizeDisplayTitle(titleTagMatch[1]);
        if (cleaned && cleaned.length >= 2 && !/(?:nswpedia|nsvault|nintendo-?roms)/i.test(cleaned)) {
            return cleaned;
        }
    }

    // 4. Fallback: Parse from slug
    if (fallbackSlug) {
        let cleanSlug = fallbackSlug.replace(/-\d+$/, ''); // remove trailing numeric IDs
        cleanSlug = cleanSlug.replace(/(?:-switch-nsp-xci|-nsp-xci|-switch|-nsp|-xci)$/i, '');
        return cleanSlug.replace(/[-_]/g, ' ').replace(/\b\w/g, l => l.toUpperCase()).trim();
    }

    return '';
}

/**
 * Scrape complete game page from NSWPedia or NSVault, including metadata and download mirrors
 */
async function scrapeGame(gameUrl, options = { resolveMirrors: true, concurrency: 5 }) {
    const isNsVault = /nsvault\.me/i.test(gameUrl) || /dlsitex\.online/i.test(gameUrl) || /nswvault\.com/i.test(gameUrl);
    const isNintendoRoms = /nintendo-roms\.com/i.test(gameUrl);
    const isSwitchRomz = /switch-romz\.com/i.test(gameUrl);
    const isNxBrew = /nxbrew\.net/i.test(gameUrl);
    let defaultReferer = 'https://nswpedia.com/';
    if (isSwitchRomz) defaultReferer = 'https://switch-romz.com/';
    else if (isNintendoRoms) defaultReferer = 'https://nintendo-roms.com/';
    else if (/nswvault\.com/i.test(gameUrl)) defaultReferer = 'https://nswvault.com/';
    else if (isNxBrew) defaultReferer = 'https://nxbrew.net/';
    else if (isNsVault) defaultReferer = 'https://nsvault.me/';

    let initialHtml;
    if (options && options._htmlOverride) {
        initialHtml = options._htmlOverride;
    } else {
        const res = await fetchUrl(gameUrl, { referer: defaultReferer });
        initialHtml = res.body || '';
    }

    let mainHtml = initialHtml;
    let dlHtml = initialHtml;
    let canonicalGameUrl = gameUrl;
    let downloadPageUrl = null;

    // Check if initial URL is a /download/ page or a main article page
    const isDownloadUrl = gameUrl.includes('/download/') || gameUrl.includes('download.php') || /dlsitex\.online/i.test(gameUrl);

    if (isDownloadUrl) {
        downloadPageUrl = gameUrl;
        dlHtml = initialHtml;

        const canonicalMatch = initialHtml.match(/<link\s+rel=['"]canonical['"]\s+href=['"](https?:\/\/(?:nswpedia\.com|nsvault\.me)\/[^'"]+)['"]/i) ||
                               initialHtml.match(/<a\b[^>]*\bclass=['"][^'"]*back-link[^'"]*['"][^>]*\bhref=['"]([^'"]+)['"]/i);
        if (canonicalMatch) {
            canonicalGameUrl = canonicalMatch[1];
            try {
                const mainRes = await fetchUrl(canonicalGameUrl, { referer: gameUrl });
                if (mainRes && mainRes.body) {
                    mainHtml = mainRes.body;
                }
            } catch (err) {
                // Keep initialHtml as fallback
            }
        }
    } else {
        // We are on the main game article page
        const dlBtnMatch = mainHtml.match(/<a[^>]+href=['"](https?:\/\/(?:nswpedia\.com\/download\/[^'"]+|dlsitex\.online\/download\.php\?[^'"]+|nsvault\.me\/download\/[^'"]+))['"][^>]*>/i);
        if (dlBtnMatch) {
            downloadPageUrl = dlBtnMatch[1];
            try {
                const dlRes = await fetchUrl(downloadPageUrl, { referer: gameUrl });
                if (dlRes && dlRes.body) {
                    dlHtml = dlRes.body;
                }
            } catch (err) {
                // Keep initialHtml as fallback
            }
        }
    }

    // 1. Extract Clean Title
    const fallbackSlug = gameUrl.split('/').filter(Boolean).pop() || '';
    const title = extractGameTitle(mainHtml, fallbackSlug) || extractGameTitle(dlHtml, fallbackSlug) || 'Nintendo Switch Game';

    // 2. Info Block Metadata (Title ID, Firmware, Release Date, Publisher)
    let titleId = null;
    const tidMatch = mainHtml.match(/Title ID<\/span>\s*<span[^>]*>([0-9A-Fa-f]{16})<\/span>/i) ||
                     mainHtml.match(/Title ID[^<]*<\/span>[\s\S]*?<span[^>]*>([0-9A-Fa-f]{16})<\/span>/i) ||
                     mainHtml.match(/Title ID\s*<\/span>\s*<span[^>]*font-mono[^>]*>([0-9A-Fa-f]{16})<\/span>/i) ||
                     mainHtml.match(/Title ID:\s*<span[^>]*>([0-9A-Fa-f]{16})<\/span>/i) ||
                     mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*Title ID\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>\s*([0-9A-Fa-f]{16})\s*<\/span>/i) ||
                     mainHtml.match(/<span[^>]*class=['"]info-label['"][^>]*>\s*Title ID\s*<\/span>\s*<span[^>]*class=['"]info-value['"][^>]*>\s*([0-9A-Fa-f]{16})\s*<\/span>/i) ||
                     mainHtml.match(/Title ID:\s*([0-9A-Fa-f]{16})/i);
    if (tidMatch) titleId = tidMatch[1].trim();

    let releaseDate = null;
    const rdMatch = mainHtml.match(/Release Date<\/span>\s*<span[^>]*>([^<]+)<\/span>/i) ||
                    mainHtml.match(/Release Date[^<]*<\/span>[\s\S]*?<span[^>]*>([^<]+)<\/span>/i) ||
                    mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*Release(?:\s+Date)?\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                    mainHtml.match(/<span[^>]*class=['"]info-label['"][^>]*>\s*Release(?:\s+Date)?\s*<\/span>\s*<span[^>]*class=['"]info-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                    mainHtml.match(/<tr>\s*<th>\s*Released\s*<\/th>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>/i) ||
                    mainHtml.match(/Release Date:\s*([^<]+)<br/i);
    if (rdMatch) releaseDate = stripHtml(rdMatch[1]);

    let requiredFirmware = null;
    const fwMatch = mainHtml.match(/Required Firmware<\/span>\s*<span[^>]*>([^<]+)<\/span>/i) ||
                    mainHtml.match(/Required Firmware[^<]*<\/span>[\s\S]*?<span[^>]*>([^<]+)<\/span>/i) ||
                    mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*(?:Required\s+)?Firmware\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                    mainHtml.match(/<span[^>]*class=['"]info-label['"][^>]*>\s*(?:Required\s+)?Firmware\s*<\/span>\s*<span[^>]*class=['"]info-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                    mainHtml.match(/<tr>\s*<th>\s*Firmware\s*<\/th>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>/i) ||
                    mainHtml.match(/Required Firmware:([\s\S]*?)<\/strong>/i) ||
                    mainHtml.match(/Required Firmware:\s*([^<]+)<br/i);
    if (fwMatch) requiredFirmware = stripHtml(fwMatch[1]);

    let publisher = null;
    const pubMatch = mainHtml.match(/Published by<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i) ||
                     mainHtml.match(/Published by[^<]*<\/span>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/i) ||
                     mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*Publisher\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                     mainHtml.match(/<span[^>]*class=['"]info-label['"][^>]*>\s*(?:Publisher|Developer)\s*<\/span>\s*<span[^>]*class=['"]info-value['"][^>]*>([\s\S]*?)<\/span>/i) ||
                     mainHtml.match(/<tr>\s*<th>\s*Publisher\s*<\/th>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>/i) ||
                     mainHtml.match(/Publisher:\s*([^<]+)<br/i);
    if (pubMatch) publisher = stripHtml(pubMatch[1]);

    // 2.5 NXBrew info block (<strong>Title ID: </strong>01001CD475D56000<br> style)
    if (isNxBrew) {
        const nxbrewText = stripHtml(mainHtml);

        if (!titleId) {
            const nxTid = mainHtml.match(/Title\s*ID[:\s]*<\/strong>\s*([0-9A-Fa-f]{16})/i) ||
                          nxbrewText.match(/Title\s*ID:\s*([0-9A-Fa-f]{16})/i);
            if (nxTid) titleId = nxTid[1].trim();
        }

        if (!releaseDate) {
            const nxRd = mainHtml.match(/Release\s*Date[:\s]*<\/strong>\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i) ||
                         nxbrewText.match(/Release\s*Date:\s*([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
            if (nxRd) releaseDate = nxRd[1].trim();
        }

        if (!publisher) {
            const nxPub = mainHtml.match(/Publisher:<\/strong>\s*([^<\r\n]+)</i) ||
                          nxbrewText.match(/Publisher:\s*([^\r\n<]{2,60})/i);
            if (nxPub) publisher = stripHtml(nxPub[1]).trim();
        }

        if (!requiredFirmware) {
            const nxFw = mainHtml.match(/Title\s*Size[:\s]*<\/strong>\s*([^<\r\n]+)/i);
            if (nxFw) requiredFirmware = `Size: ${stripHtml(nxFw[1]).trim()}`;
        }
    }

    // 3. Cover Boxart & Banner
    let cover = null;
    let banner = null;

    // Check og:image first as both NSWPedia and NSVault provide the exact official game cover in og:image
    const ogMatch = mainHtml.match(/<meta\s+property=['"]og:image['"]\s+content=['"]([^'"]+)['"]/i) ||
                    mainHtml.match(/<meta\s+content=['"]([^'"]+)['"]\s+property=['"]og:image['"]/i) ||
                    dlHtml.match(/<meta\s+property=['"]og:image['"]\s+content=['"]([^'"]+)['"]/i);
    if (ogMatch && !/logo|default|placeholder/i.test(ogMatch[1])) {
        // If og:image is a wide banner (e.g. nswvault banner.webp), save as banner and check for portrait cover
        if (/banner/i.test(ogMatch[1])) {
            banner = ogMatch[1];
        } else {
            cover = ogMatch[1];
        }
    }

    // Check specific cover art image tag (NSVault main cover art or Ziperto cover)
    if (!cover) {
        const coverArtMatch = mainHtml.match(/<img\b[^>]*\balt=['"][^'"]*cover art[^'"]*['"][^>]*\bsrc=['"]([^'"]+)['"]/i) ||
                              mainHtml.match(/<img\b[^>]*\bsrc=['"]([^'"]+)['"][^>]*\balt=['"][^'"]*cover art[^'"]*['"]/i) ||
                              mainHtml.match(/<img\b[^>]*\bsrc=['"]([^'"]+cover[^'"]*)['"]/i) ||
                              mainHtml.match(/<img\b[^>]*\bsrc=['"]([^'"]*(?:wp-content\/uploads\/[^\/]+\/[^\/]+\/[^\/'"]+\.webp))['"][^>]*class=['"][^'"]*(?:rounded|shadow|object-cover)[^'"]*['"]/i) ||
                              mainHtml.match(/"thumbnailUrl":\s*"([^"]+)"/i);
        if (coverArtMatch) {
            cover = coverArtMatch[1].replace(/\\\//g, '/');
        }
    }

    // Check post thumbnail image (WordPress post-thumbnail / wp-post-image)
    if (!cover) {
        const postImgMatch = mainHtml.match(/<img\b[^>]*\bclass=['"][^'"]*(?:wp-post-image|attachment-post-thumbnail|post-thumb)[^'"]*['"][^>]*\bsrc=['"]([^'"]+)['"]/i) ||
                             mainHtml.match(/<img\b[^>]*\bsrc=['"]([^'"]+)['"][^>]*\bclass=['"][^'"]*(?:wp-post-image|attachment-post-thumbnail|post-thumb)[^'"]*['"]/i) ||
                             dlHtml.match(/<img\b[^>]*\bsrc=['"]([^'"]+)['"][^>]*\bclass=['"][^'"]*(?:wp-post-image|attachment-post-thumbnail|post-thumb)[^'"]*['"]/i);
        if (postImgMatch) {
            cover = postImgMatch[1];
            const fullImgTag = postImgMatch[0];
            const srcsetMatch = fullImgTag.match(/srcset=['"]([^'"]+)['"]/i);
            if (srcsetMatch) {
                const sources = srcsetMatch[1].split(',').map(s => s.trim().split(/\s+/));
                if (sources.length > 0) {
                    sources.sort((a, b) => (parseInt(b[1]) || 0) - (parseInt(a[1]) || 0));
                    if (sources[0] && sources[0][0]) {
                        cover = sources[0][0];
                    }
                }
            }
        }
    }

    // Check hero-bg banner in NSVault
    const bannerMatch = mainHtml.match(/class=['"]hero-bg['"][^>]*style=['"][^'"]*background-image:\s*url\(['"]?([^'"\)]+)['"]?\)/i) ||
                        mainHtml.match(/background-image:\s*url\(['"]?([^'"\)]+banner[^'"\)]*)['"]?\)/i);
    if (bannerMatch) {
        banner = bannerMatch[1];
    } else if (cover) {
        banner = cover;
    }

    if (!cover) {
        cover = banner;
    }

    // Clean thumbnail dimension suffix (-300x400.jpg / -300x489.png -> .ext) to get pristine full-size cover
    if (cover) {
        cover = cover.replace(/-\d+x\d+(\.[a-zA-Z0-9]+)$/, '$1');
    }
    if (banner) {
        banner = banner.replace(/-\d+x\d+(\.[a-zA-Z0-9]+)$/, '$1');
    }

    // 4. Screenshots (Extract all regardless of attribute order or tag type)
    const screenshots = [];

    // NSVault data-lightbox-src
    const lbSrcRegex = /data-lightbox-src=['"]([^'"]+)['"]/gi;
    let lbMatch;
    while ((lbMatch = lbSrcRegex.exec(mainHtml)) !== null) {
        const ssUrl = lbMatch[1];
        if (ssUrl && !screenshots.includes(ssUrl)) {
            screenshots.push(ssUrl);
        }
    }

    // Any <a> with class containing screen_shot
    const ssLinkRegex = /<a\b[^>]*\bclass=['"][^'"]*screen_shot[^'"]*['"][^>]*\bhref=['"]([^'"]+)['"]|<a\b[^>]*\bhref=['"]([^'"]+)['"][^>]*\bclass=['"][^'"]*screen_shot[^'"]*['"]/gi;
    let sMatch;
    while ((sMatch = ssLinkRegex.exec(mainHtml)) !== null) {
        const ssUrl = sMatch[1] || sMatch[2];
        if (ssUrl && !screenshots.includes(ssUrl)) {
            screenshots.push(ssUrl);
        }
    }

    // Any img tag with screenshot or shot in src or alt, or switch-romz .screenshot-item
    const ssImgRegex = /<img\b[^>]+src=['"]([^'"]+(?:screenshot|shot\d+|wp-content\/uploads\/[^'"]+-\d+-\d+x\d+)[^'"]*)['"]/gi;
    while ((sMatch = ssImgRegex.exec(mainHtml)) !== null) {
        let ssUrl = sMatch[1];
        if (ssUrl && !/logo|icon|avatar|favicon/i.test(ssUrl)) {
            // Only clean dimensions if it actually matched a screenshot keyword, not related games
            if (/screenshot|shot\d+/i.test(ssUrl)) {
                ssUrl = ssUrl.replace(/-\d+x\d+(\.[a-zA-Z0-9]+)$/, '$1');
                if (!screenshots.includes(ssUrl) && ssUrl !== cover && ssUrl !== banner) {
                    screenshots.push(ssUrl);
                }
            }
        }
    }

    // NXBrew: images inside wp-block-gallery figure.wp-block-image blocks
    if (isNxBrew) {
        const galleryRegex = /<figure[^>]*class=['"][^'"]*wp-block-image[^'"]*['"][^>]*>[\s\S]*?<img\b[^>]*\bsrc=['"]([^'"]+)['"][^>]*>/gi;
        let gMatch;
        while ((gMatch = galleryRegex.exec(mainHtml)) !== null) {
            let ssUrl = gMatch[1];
            if (ssUrl && !/logo|icon|avatar|favicon/i.test(ssUrl)) {
                ssUrl = ssUrl.replace(/-\d+x\d+(\.[a-zA-Z0-9]+)$/, '$1');
                if (!screenshots.includes(ssUrl) && ssUrl !== cover && ssUrl !== banner) {
                    screenshots.push(ssUrl);
                }
            }
        }
    }

    // 5. Game description
    let description = '';
    const descMatch = mainHtml.match(/<div[^>]*class=['"][^'"]*game-description[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i) ||
                      mainHtml.match(/<h3>Game description<\/h3>([\s\S]*?)(?:<div class="my-3"|<a [^>]*class="btn|<center>)/i) ||
                      mainHtml.match(/<h2[^>]*>(?:About The Game|About This Game|Game Overview|Overview|Description)<\/h2>([\s\S]*?)(?:<h2|<section|<\/div>\s*<\/div>\s*<div class="bg-brand-card|$)/i) ||
                      mainHtml.match(/<p style="text-align:\s*center;"><strong>([^<]+)<\/strong> is ([^<]+)<\/p>/i);
    if (descMatch) {
        description = descMatch[2] ? `${descMatch[1]} is ${descMatch[2]}` : stripHtml(descMatch[1]);
        // Remove standard boilerplate disclaimer if present
        description = description.replace(/About Nintendo-ROMs:[\s\S]*$/i, '').trim();
    }

    // NXBrew description: <strong>Description:</strong> text...
    if (!description && isNxBrew) {
        const nxDesc = mainHtml.match(/<strong>Description:<\/strong>([^<]*|[\s\S]*?<\/p>)/i);
        if (nxDesc) {
            description = stripHtml(nxDesc[1]).trim();
        }
    }

    // NSWVault description: <h2 ...>About<svg ...></svg></h2><div class="prose-game ...">paragraphs</div>
    if (!description && /nswvault\.com/i.test(gameUrl)) {
        const nswvDesc = mainHtml.match(/<h2[^>]*>\s*About[^<]*[\s\S]*?<\/h2>\s*<div[^>]*class=['"][^'"]*prose-game[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i);
        if (nswvDesc) {
            description = stripHtml(nswvDesc[1]).trim();
        }
    }

    // 5.5 Trailer / Video extraction (switch-romz .game-trailer, iframe youtube/nocookie, data-video, etc.)
    let trailerUrl = null;
    let youtubeId = null;

    // A. Look for YouTube iframe (common on switch-romz.com, nswpedia, etc.)
    const ytIframeMatch = mainHtml.match(/<iframe\b[^>]*\bsrc=['"]([^'"]*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)[^'"]*)['"]/i) ||
                          mainHtml.match(/<iframe\b[^>]*\bdata-src=['"]([^'"]*(?:youtube\.com|youtube-nocookie\.com|youtu\.be)[^'"]*)['"]/i);
    if (ytIframeMatch) {
        const rawYtSrc = ytIframeMatch[1];
        const ytIdMatch = rawYtSrc.match(/(?:embed\/|v=|vi\/|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})/i);
        if (ytIdMatch) {
            youtubeId = ytIdMatch[1];
            trailerUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
        } else {
            trailerUrl = rawYtSrc;
        }
    }

    // B. Look for trailer container or video link if not found in iframe
    if (!trailerUrl) {
        const trailerBlockMatch = mainHtml.match(/<div[^>]*class=['"][^'"]*game-trailer[^'"]*['"][^>]*>([\s\S]*?)<\/div>\s*<\/div>/i) ||
                                  mainHtml.match(/(?:official\s*trailer|game\s*trailer)[\s\S]{1,300}?(https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/)[a-zA-Z0-9_-]{11})/i);
        if (trailerBlockMatch) {
            const blockContent = trailerBlockMatch[1] || trailerBlockMatch[0];
            const ytMatch = blockContent.match(/(?:youtube\.com\/(?:embed\/|watch\?v=)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i);
            if (ytMatch) {
                youtubeId = ytMatch[1];
                trailerUrl = `https://www.youtube.com/watch?v=${youtubeId}`;
            }
        }
    }

    // 6. Parse download tables & version cards (NSWPedia format & NSVault / Dlsitex format)
    const mirrorTables = [];

    // 6.05 Check NSWVault (nswvault.com) "Available download links" section
    const nswvDlSecMatch = dlHtml.match(/Available download links[\s\S]*?<\/ul>/i) ||
                           mainHtml.match(/Available download links[\s\S]*?<\/ul>/i);
    if (nswvDlSecMatch) {
        const liRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
        let liMatch;
        while ((liMatch = liRegex.exec(nswvDlSecMatch[0])) !== null) {
            const liContent = liMatch[1];
            const nameMatch = liContent.match(/<p\b[^>]*class=['"][^'"]*font-bold[^'"]*['"][^>]*>([^<]+)<\/p>/i);
            const itemName = nameMatch ? stripHtml(nameMatch[1]).trim() : title;

            const linkRegex = /<a\b[^>]+href=['"]([^'"]+)['"][^>]*>([^<]+)<\/a>(?:[\s\S]*?<span[^>]*>\s*\(([^)]+)\)\s*<\/span>)?/gi;
            let lMatch;
            const items = [];

            while ((lMatch = linkRegex.exec(liContent)) !== null) {
                const intermediateUrl = lMatch[1].trim();
                if (!intermediateUrl.includes('/download/')) continue;

                const serverName = stripHtml(lMatch[2]).trim();
                const rawSize = lMatch[3] ? stripHtml(lMatch[3]).trim() : '';
                const size = /\b(KB|MB|GB|TB|B)\b/i.test(rawSize) ? rawSize : '';

                const details = parseRomItemDetails(itemName, '');

                items.push({
                    name: itemName,
                    serverName,
                    size,
                    format: details.format,
                    type: details.type,
                    version: details.version,
                    intermediateUrl,
                    directUrl: null
                });
            }

            if (items.length > 0) {
                mirrorTables.push({
                    serverName: itemName,
                    items
                });
            }
        }
    }

    // 6.1 Check NSVault / Dlsitex .version-card structure
    const vCardRegex = /<div class="version-card">([\s\S]*?)(?=(?:<div class="version-card">|<div class="help-block"|<\/div>\s*<\/div>\s*<div class="help-block"|$))/gi;
    let vMatch;
    const dlBaseUrl = downloadPageUrl || gameUrl;

    while ((vMatch = vCardRegex.exec(dlHtml)) !== null) {
        const cardBlock = vMatch[1];
        const hMatch = cardBlock.match(/<span class="version-name">([^<]+)<\/span>/i);
        const cardTitle = hMatch ? stripHtml(hMatch[1]).trim() : 'Base Game';

        const rowRegex = /<a[^>]+href=['"]([^'"]+)['"][^>]*class=['"]dl-row['"][\s\S]*?<span class="dl-name"[^>]*>([^<]+)<\/span>(?:[\s\S]*?<span class="dl-size">([^<]+)<\/span>)?/gi;
        let rMatch;
        const items = [];

        while ((rMatch = rowRegex.exec(cardBlock)) !== null) {
            let intermediateUrl = rMatch[1];
            if (intermediateUrl.startsWith('?')) {
                const parsedDl = new URL(dlBaseUrl);
                intermediateUrl = `${parsedDl.origin}${parsedDl.pathname}${intermediateUrl}`;
            }

            const serverName = stripHtml(rMatch[2]).trim();
            const rawSize = rMatch[3] ? stripHtml(rMatch[3]).trim() : '';
            const size = /\b(KB|MB|GB|TB|B)\b/i.test(rawSize) ? rawSize : cardTitle;

            const details = parseRomItemDetails(cardTitle, '');

            items.push({
                name: cardTitle,
                serverName,
                size,
                format: details.format,
                type: details.type,
                version: details.version,
                intermediateUrl,
                directUrl: null
            });
        }

        if (items.length > 0) {
            mirrorTables.push({
                serverName: cardTitle,
                items
            });
        }
    }

    // 6.2 Check NSWPedia table-download structure (if not already found via version-card)
    if (mirrorTables.length === 0) {
        const tableDivRegex = /<div[^>]*class=['"][^'"]*table-download[^'"]*['"][^>]*>([\s\S]*?)<\/div>/gi;
        let tMatch;
        let tableIndex = 0;

        while ((tMatch = tableDivRegex.exec(dlHtml)) !== null) {
            tableIndex++;
            const block = tMatch[1];

            // Find server heading
            const insideHMatch = block.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>/i);
            let serverName = insideHMatch ? stripHtml(insideHMatch[1]) : '';

            if (!serverName) {
                const preHtml = dlHtml.substring(0, tMatch.index);
                const outsideHMatch = preHtml.match(/<h[234][^>]*>([\s\S]*?)<\/h[234]>(?:(?!<h[234])[\s\S])*$/i);
                serverName = outsideHMatch ? stripHtml(outsideHMatch[1]) : `Mirror Group ${tableIndex}`;
            }

            serverName = serverName.replace(/^Downloads List\s*[-–:]*\s*/i, '').trim() || `Mirror Group ${tableIndex}`;

            // Parse rows
            const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
            let rMatch;
            const items = [];

            while ((rMatch = rowRegex.exec(block)) !== null) {
                const rowContent = rMatch[1];
                if (/<th>/i.test(rowContent)) continue; // Header row

                const linkMatch = rowContent.match(/href=['"](https?:\/\/(?:nswpedia\.com|nsvault\.me|dlsitex\.online)\/download\/[^'"]+)['"]/i) ||
                                  rowContent.match(/href=['"](https?:\/\/[^'"]*\/download(?:\.php)?[^'"]+)['"]/i);
                if (!linkMatch) continue;

                const intermediateUrl = linkMatch[1];

                const cols = [];
                const colRegex = /<td[^>]*>([\s\S]*?)<\/td>/gi;
                let cMatch;
                while ((cMatch = colRegex.exec(rowContent)) !== null) {
                    cols.push(stripHtml(cMatch[1]));
                }

                if (cols.length >= 2) {
                    const itemName = cols[0];
                    const col1 = cols[1] || '';
                    const col2 = cols[2] || '';

                    let size = col1;
                    let typeHint = col2;

                    // Smart detection: if col1 is a format extension and col2 is a byte size
                    if (/^(zip|nsp|xci|nsz|rar|7z)$/i.test(col1.trim()) || /\b(KB|MB|GB|TB|B)\b/i.test(col2)) {
                        size = col2;
                        typeHint = col1;
                    } else if (/\b(KB|MB|GB|TB|B)\b/i.test(col1)) {
                        size = col1;
                        typeHint = col2;
                    }

                    const details = parseRomItemDetails(itemName, typeHint);

                    items.push({
                        name: itemName,
                        size,
                        format: details.format,
                        type: details.type,
                        version: details.version,
                        intermediateUrl,
                        directUrl: null
                    });
                }
            }

            if (items.length > 0) {
                mirrorTables.push({
                    serverName,
                    items
                });
            }
        }
    }

    // 6.25 Check Switch-Romz (.dl-link-row or #tab-download)
    if (mirrorTables.length === 0 && (isSwitchRomz || /dl-link-row|tab-download/i.test(dlHtml))) {
        const rowRegex = /<div\s+class=['"][^'"]*dl-link-row[^'"]*['"]>([\s\S]*?)<\/div>\s*(?=<div\s+class=['"][^'"]*dl-link-row|<\/div>\s*<!--|id=['"]tab-install|$)/gi;
        let srm;
        const items = [];

        while ((srm = rowRegex.exec(dlHtml)) !== null) {
            const block = srm[1];
            const nameM = block.match(/<span\s+class=['"]dl-link-row__name['"][^>]*>([\s\S]*?)<\/span>/i);
            const sizeM = block.match(/<span\s+class=['"]dl-link-row__size['"][^>]*>([\s\S]*?)<\/span>/i);
            const hrefM = block.match(/href=['"]([^'"]+)['"]/i);

            if (hrefM) {
                const rawName = nameM ? stripHtml(nameM[1]).trim() : title;
                const size = sizeM ? stripHtml(sizeM[1]).trim() : '';
                const intermediateUrl = hrefM[1].trim();

                const details = parseRomItemDetails(rawName, rawName);
                let itemType = details.type;
                if (/base\s*game/i.test(rawName)) itemType = 'Base Game';
                else if (/update/i.test(rawName)) itemType = 'Update';
                else if (/dlc/i.test(rawName)) itemType = 'DLC';

                items.push({
                    name: rawName,
                    serverName: 'DataNodes',
                    size,
                    format: details.format || 'NSP',
                    type: itemType,
                    version: details.version || (itemType === 'Update' ? 'Update' : 'v1.0.0'),
                    intermediateUrl,
                    directUrl: null
                });
            }
        }

        if (items.length > 0) {
            mirrorTables.push({
                serverName: 'Switch-Romz',
                items
            });
        }
    }

    // 6.35 Check NXBrew download section:
    //   <p ...><strong>Base Game NSP (7.32 GB)</strong></p>          <- group label
    //   <p><strong>FileKeeper</strong><br><a href="https://ouo.io/xxx">Download</a></p>  <- host row
    if (mirrorTables.length === 0 && isNxBrew) {
        const dlSectionMatch = dlHtml.match(/Download\s*Links[\s\S]*$/i);
        const section = dlSectionMatch ? dlSectionMatch[0] : dlHtml;

        // Group labels (e.g. "Base Game NSP (7.32 GB)", "Update v1.0.1 NSP", "DLC Pack")
        const labels = [];
        const labelRegex = /<p[^>]*>\s*<strong>([^<]{2,150}?)<\/strong>\s*<\/p>/gi;
        let lMatch;
        while ((lMatch = labelRegex.exec(section)) !== null) {
            const text = stripHtml(lMatch[1]).trim();
            if (/Base\s*Game|Update|DLC|Pack|Port|Backport|NUP|NSP|XCI|NSZ|\(\d+(\.\d+)?\s*(KB|MB|GB|TB)\)|v\d/i.test(text)) {
                labels.push({ index: lMatch.index, text });
            }
        }

        // Host rows: <strong>HostName</strong><br><a href="...">Download</a>
        const rows = [];
        const rowRegex = /<strong>([^<]{2,60}?)<\/strong>\s*(?:<br\s*\/?>)?\s*<a[^>]+href=['"]([^'"]+)['"][^>]*>\s*(?:&#x2B07;|⬇️|Download)[^<]*<\/a>/gi;
        let rMatch;
        while ((rMatch = rowRegex.exec(section)) !== null) {
            const host = stripHtml(rMatch[1]).trim();
            const href = rMatch[2].trim();
            // Skip ad / promo buttons
            if (/ewxerd\.site|bellnewyork\.org|outlinediabase\.com|download-btn/i.test(href)) continue;
            rows.push({ index: rMatch.index, host, href });
        }

        // Assign each row to the closest preceding group label
        const items = [];
        for (const row of rows) {
            let groupLabel = title;
            let bestIdx = -1;
            for (const label of labels) {
                if (label.index < row.index && label.index > bestIdx) {
                    bestIdx = label.index;
                    groupLabel = label.text;
                }
            }

            const sizeMatch = groupLabel.match(/\(([\d.]+\s*(?:KB|MB|GB|TB))\)/i);
            const size = sizeMatch ? sizeMatch[1] : '';
            const fmtMatch = groupLabel.match(/\b(NSP|XCI|NSZ|NUP)\b/i);
            const details = parseRomItemDetails(groupLabel, fmtMatch ? fmtMatch[1] : 'NSP');

            items.push({
                name: groupLabel,
                serverName: row.host,
                size,
                format: details.format || 'NSP',
                type: details.type,
                version: details.version || 'v1.0.0',
                intermediateUrl: row.href,
                directUrl: null
            });
        }

        if (items.length > 0) {
            mirrorTables.push({
                serverName: 'NXBrew',
                items
            });
        }
    }

    // 6.3 Check Nintendo-ROMs download buttons (.game-header__downloads a.download-btn or links to nintendo-short.site)
    if (mirrorTables.length === 0) {
        // Look for Nintendo-ROMs download buttons
        const btnRegex = /<a[^>]*\bclass=['"][^'"]*download-btn[^'"]*['"][^>]*\bhref=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi;
        let bMatch;
        const items = [];

        // Check format badge if available (e.g. <span class="format-badge">NSP</span>)
        const formatMatch = mainHtml.match(/<span\s+class=['"]format-badge['"][^>]*>([^<]+)<\/span>/i);
        const pageFormat = formatMatch ? formatMatch[1].trim().toUpperCase() : 'NSP';

        // Check file size meta value if available
        const sizeMatch = mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*File\s*Size\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>([\s\S]*?)<\/span>/i);
        const pageSize = sizeMatch ? stripHtml(sizeMatch[1]).trim() : '';

        // Check version meta value if available
        const verMatch = mainHtml.match(/<span[^>]*class=['"]gh-meta-label['"][^>]*>\s*Version\s*<\/span>\s*<span[^>]*class=['"]gh-meta-value['"][^>]*>([\s\S]*?)<\/span>/i);
        const pageVersion = verMatch ? stripHtml(verMatch[1]).trim() : '';

        while ((bMatch = btnRegex.exec(dlHtml)) !== null) {
            const intermediateUrl = bMatch[1].trim();
            const btnText = stripHtml(bMatch[2]).trim();

            // Extract server name from "Download (DataNodes)" -> "DataNodes"
            const serverMatch = btnText.match(/Download\s*\(([^)]+)\)/i) || btnText.match(/Download\s*(?:from\s*)?([^\-]+)/i);
            const serverName = serverMatch ? serverMatch[1].trim() : (btnText || 'Server');

            items.push({
                name: title,
                serverName,
                size: pageSize,
                format: pageFormat,
                type: 'Base Game',
                version: pageVersion,
                intermediateUrl,
                directUrl: null
            });
        }

        // Also search for any direct nintendo-short.site links if not matched by download-btn
        if (items.length === 0) {
            const shortRegex = /href=['"](https?:\/\/nintendo-short\.site\/[^'"]+)['"]/gi;
            let sMatch;
            const seenShorts = new Set();
            while ((sMatch = shortRegex.exec(dlHtml)) !== null) {
                const intermediateUrl = sMatch[1].trim();
                if (seenShorts.has(intermediateUrl)) continue;
                seenShorts.add(intermediateUrl);

                items.push({
                    name: title,
                    serverName: 'Direct',
                    size: pageSize,
                    format: pageFormat,
                    type: 'Base Game',
                    version: pageVersion,
                    intermediateUrl,
                    directUrl: null
                });
            }
        }

        if (items.length > 0) {
            mirrorTables.push({
                serverName: title,
                items
            });
        }
    }

    // 7. Resolve Direct Download Links
    if (options.resolveMirrors) {
        const allItems = [];
        for (const table of mirrorTables) {
            for (const item of table.items) {
                allItems.push(item);
            }
        }

        // Resolve ouo.io short links in ONE sequential Python batch (avoids Cloudflare rate limits)
        const ouoItems = allItems.filter(item => item.intermediateUrl && /ouo\.(io|press)\//i.test(item.intermediateUrl));
        if (ouoItems.length > 0) {
            const map = await resolveOuoLinks(ouoItems.map(item => item.intermediateUrl));
            for (const item of ouoItems) {
                const code = item.intermediateUrl.trim().split('?')[0].replace(/\/$/, '').split('/').pop();
                item.directUrl = map[code] || null;
                if (!item.directUrl) {
                    console.warn(`    ⚠️ Could not resolve ouo link for "${item.name}" (${item.serverName})`);
                }
            }
        }

        const remainingItems = allItems.filter(item => !item.directUrl && item.intermediateUrl && !/ouo\.(io|press)\//i.test(item.intermediateUrl));
        const batchSize = options.concurrency || 5;
        for (let i = 0; i < remainingItems.length; i += batchSize) {
            const batch = remainingItems.slice(i, i + batchSize);
            await Promise.all(batch.map(async (item) => {
                if (item.intermediateUrl) {
                    item.directUrl = await resolveDirectDownloadLink(item.intermediateUrl, { referer: downloadPageUrl || gameUrl });
                }
            }));
        }
    }

    const flatDownloads = [];
    for (const table of mirrorTables) {
        for (const item of table.items) {
            flatDownloads.push({
                server: item.serverName || table.serverName,
                name: item.name,
                type: item.type,
                version: item.version,
                size: item.size,
                format: item.format,
                intermediateUrl: item.intermediateUrl,
                directUrl: item.directUrl
            });
        }
    }

    return {
        title,
        titleId,
        releaseDate,
        requiredFirmware,
        publisher,
        gameUrl: canonicalGameUrl,
        downloadPageUrl,
        cover,
        cover_image: cover,
        coverImage: cover,
        banner,
        banner_image: banner,
        screenshots,
        trailerUrl,
        trailer_url: trailerUrl,
        youtubeId,
        youtube_id: youtubeId,
        description,
        mirrors: mirrorTables,
        downloads: flatDownloads
    };
}

/**
 * Single download attempt with resume support, auto redirects, and progress callback.
 */
function downloadFileOnce(urlStr, destPath, options = {}, redirectDepth = 0) {
    return new Promise((resolve, reject) => {
        const parsedUrl = new URL(urlStr);
        const protocol = parsedUrl.protocol === 'https:' ? https : http;

        let existingBytes = 0;
        if (fs.existsSync(destPath)) {
            existingBytes = fs.statSync(destPath).size;
        }

        const headers = {
            'User-Agent': USER_AGENT,
            'Accept': '*/*',
            'Referer': options.referer || 'https://nswpedia.com/'
        };

        if (existingBytes > 0 && options.resume !== false) {
            headers['Range'] = `bytes=${existingBytes}-`;
        }

        const reqOptions = {
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'GET',
            headers,
            rejectUnauthorized: false
        };

        const startTime = Date.now();
        let lastSpeedCheck = startTime;
        let bytesSinceLastCheck = 0;
        let currentSpeed = 0;
        let settled = false;

        const req = protocol.request(reqOptions, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                if (redirectDepth >= 8) {
                    return reject(new Error('Too many redirects while downloading'));
                }
                const nextUrl = new URL(res.headers.location, urlStr).href;
                res.resume();
                return resolve(downloadFileOnce(nextUrl, destPath, { ...options, referer: urlStr }, redirectDepth + 1));
            }

            if (res.statusCode === 416) {
                res.resume();
                return resolve({
                    destPath,
                    totalBytes: existingBytes,
                    alreadyDownloaded: true
                });
            }

            if (res.statusCode !== 200 && res.statusCode !== 206) {
                res.resume();
                const httpErr = new Error(`Download failed with HTTP ${res.statusCode}: ${res.statusMessage}`);
                httpErr.statusCode = res.statusCode;
                return reject(httpErr);
            }

            let finalFilename = null;
            const disp = res.headers['content-disposition'];
            if (disp) {
                const fnMatch = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
                if (fnMatch) {
                    finalFilename = decodeURIComponent(fnMatch[1].replace(/['"]/g, '').trim());
                }
            }

            const contentLength = parseInt(res.headers['content-length'] || '0', 10);
            const totalBytes = res.statusCode === 206 ? (existingBytes + contentLength) : contentLength;

            const fileStream = fs.createWriteStream(destPath, {
                flags: res.statusCode === 206 ? 'a' : 'w'
            });

            let downloadedBytes = res.statusCode === 206 ? existingBytes : 0;

            const fail = (err) => {
                if (settled) return;
                settled = true;
                try { fileStream.destroy(); } catch { }
                reject(err);
            };

            res.on('data', chunk => {
                if (settled) return;
                downloadedBytes += chunk.length;
                bytesSinceLastCheck += chunk.length;
                if (!fileStream.write(chunk)) {
                    res.pause();
                    fileStream.once('drain', () => res.resume());
                }

                const now = Date.now();
                if (now - lastSpeedCheck >= 500) {
                    currentSpeed = bytesSinceLastCheck / ((now - lastSpeedCheck) / 1000);
                    lastSpeedCheck = now;
                    bytesSinceLastCheck = 0;
                }

                if (options.onProgress) {
                    options.onProgress({
                        downloadedBytes,
                        totalBytes,
                        speedBytesPerSec: currentSpeed,
                        percentage: totalBytes > 0 ? (downloadedBytes / totalBytes) * 100 : 0
                    });
                }
            });

            res.on('end', () => {
                if (settled) return;
                if (!res.complete) {
                    return fail(new Error('Download connection closed before completion'));
                }
                fileStream.end();
            });

            res.on('aborted', () => {
                fail(new Error('Download connection aborted before completion'));
            });

            res.on('close', () => {
                if (!res.complete) {
                    fail(new Error('Download stream closed before completion'));
                }
            });

            fileStream.on('finish', () => {
                if (settled) return;
                settled = true;
                resolve({
                    destPath,
                    finalFilename,
                    totalBytes: downloadedBytes
                });
            });

            fileStream.on('error', err => fail(err));
            res.on('error', err => fail(err));
        });

        req.setTimeout(Number(options.socketTimeoutMs || 60000), () => {
            req.destroy(new Error('Download stalled (no data received for 60s)'));
        });

        req.on('error', err => {
            if (settled) return;
            settled = true;
            reject(err);
        });
        req.end();
    });
}

/**
 * Download a file from URL with resume support, auto redirects, and progress callback.
 * Retries interrupted streams and resumes from the partial file (HTTP Range).
 */
async function downloadFile(urlStr, destPath, options = {}) {
    const maxAttempts = Math.max(1, Number(options.maxAttempts || 5));
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await downloadFileOnce(urlStr, destPath, options);
        } catch (err) {
            lastErr = err;
            // Do not retry permanent HTTP errors (403/404 etc.); retry timeouts/429/5xx and network errors.
            const code = Number(err && err.statusCode);
            if (code && ![408, 429].includes(code) && code < 500) {
                throw err;
            }
            if (attempt < maxAttempts) {
                const waitMs = Math.min(20000, 2000 * attempt);
                console.warn(`\n    ⚠️ Stream download interrupted (attempt ${attempt}/${maxAttempts}): ${err.message}. Resuming from partial file in ${waitMs / 1000}s...`);
                await new Promise(r => setTimeout(r, waitMs));
            }
        }
    }
    throw lastErr;
}

// Module Exports
module.exports = {
    fetchUrl,
    searchGames,
    getLatestGames,
    scrapeGame,
    downloadFile,
    resolveDirectDownloadLink,
    resolveOuoLinks,
    resolveShareZipDirectLink,
    parseRomItemDetails,
    cleanGameTitle,
    cleanDlcDisplayName,
    generateRomFilename,
    formatBytes,
    sanitizeFilename
};

// ==========================================
// CLI Execution
// ==========================================
if (require.main === module) {
    (async () => {
        const args = process.argv.slice(2);

        if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
            console.log(`
╔══════════════════════════════════════════════════════════════════════╗
║  NSWPedia, NSVault, Nintendo-ROMs, Switch-Romz & NXBrew Scraper & Downloader  ║
╚══════════════════════════════════════════════════════════════════════╝

Usage:
  node scripts/nswpedia_scraper.cjs <URL or Game Name> [options]

Commands & Options:
  # 1. Scrape and extract direct download links (NSWPedia / NSVault / Nintendo-ROMs / NXBrew):
  node scripts/nswpedia_scraper.cjs "https://nswpedia.com/nintendo-switch-roms/action/pokemon-lets-go-pikachu-nsp-34"
  node scripts/nswpedia_scraper.cjs "https://nintendo-roms.com/rom/super-mario-odyssey-rom-nsp-free-download/"
  node scripts/nswpedia_scraper.cjs "https://nxbrew.net/donkey-kong-bananza-switch-nsp-nintendo-switch-port/"

  # 2. Scrape AND Download files to disk:
  node scripts/nswpedia_scraper.cjs "Pokemon Let's Go Pikachu" --download all
  node scripts/nswpedia_scraper.cjs "Pokemon Let's Go Pikachu" --download update
  node scripts/nswpedia_scraper.cjs "Pokemon Let's Go Pikachu" --download base
  node scripts/nswpedia_scraper.cjs "Pokemon Let's Go Pikachu" --download dlc

  # 3. Specify custom destination folder:
  node scripts/nswpedia_scraper.cjs "Zelda Tears of the Kingdom" --download update --dest ./roms/

  # 4. Search games:
  node scripts/nswpedia_scraper.cjs --search "Mario Kart"

  # 5. List latest ROMs:
  node scripts/nswpedia_scraper.cjs --latest --limit 5

  # 6. JSON output or export:
  node scripts/nswpedia_scraper.cjs "Super Mario Odyssey" --json
  node scripts/nswpedia_scraper.cjs "Mario Kart 8" --output mk8.json

Download Filters:
  --download [all|base|update|dlc]   Download matching files
  --dest <directory>                Destination folder (default: ./downloads)
  --output <file>                   Save scraped data into a JSON file
  --no-resolve                      Do not resolve direct links
  -h, --help                        Show this help
`);
            process.exit(0);
        }

        const isJson = args.includes('--json');
        const noResolve = args.includes('--no-resolve');
        const outputIdx = args.indexOf('--output');
        const outputFile = outputIdx !== -1 ? args[outputIdx + 1] : null;

        const limitIdx = args.indexOf('--limit');
        const limit = limitIdx !== -1 ? parseInt(args[limitIdx + 1], 10) : 10;

        const downloadIdx = args.indexOf('--download');
        const isDownloading = downloadIdx !== -1;
        const downloadFilter = isDownloading ? (args[downloadIdx + 1] && !args[downloadIdx + 1].startsWith('-') ? args[downloadIdx + 1].toLowerCase() : 'all') : null;

        const destIdx = args.indexOf('--dest');
        const destDir = destIdx !== -1 ? args[destIdx + 1] : path.join(process.cwd(), 'downloads');

        try {
            if (args.includes('--latest')) {
                if (!isJson) console.log(`🔍 Fetching latest ROMs from NSWPedia...`);
                const latest = await getLatestGames(1, limit);
                if (isJson) {
                    console.log(JSON.stringify(latest, null, 2));
                } else {
                    console.log(`\nFound ${latest.length} ROMs:`);
                    latest.forEach((g, i) => {
                        console.log(`\n[${i + 1}] ${g.title}`);
                        console.log(`    URL: ${g.url}`);
                        if (g.badges.length) console.log(`    Tags: ${g.badges.join(', ')}`);
                    });
                }
                process.exit(0);
            }

            const searchIdx = args.indexOf('--search');
            if (searchIdx !== -1) {
                const query = args[searchIdx + 1];
                if (!query) {
                    console.error('Error: Please provide a search query.');
                    process.exit(1);
                }
                if (!isJson) console.log(`🔍 Searching NSWPedia for: "${query}"...`);
                const searchResults = await searchGames(query, limit);

                if (isJson) {
                    console.log(JSON.stringify(searchResults, null, 2));
                } else {
                    console.log(`\nFound ${searchResults.length} results:`);
                    searchResults.forEach((g, i) => {
                        console.log(`\n[${i + 1}] ${g.title}`);
                        console.log(`    URL: ${g.url}`);
                        if (g.badges.length) console.log(`    Tags: ${g.badges.join(', ')}`);
                    });

                    if (searchResults.length > 0) {
                        console.log(`\n💡 To scrape or download:`);
                        console.log(`node scripts/nswpedia_scraper.cjs "${searchResults[0].url}" --download all`);
                    }
                }
                process.exit(0);
            }

            // Target URL or query
            let targetUrl = args.find(a => a.startsWith('http://') || a.startsWith('https://'));

            if (!targetUrl) {
                const query = args.filter(a => !a.startsWith('-') && a !== downloadFilter && a !== outputFile && a !== destDir).join(' ');
                if (!isJson) console.log(`🔍 Searching NSWPedia for: "${query}"...`);
                const results = await searchGames(query, 1);
                if (results.length === 0) {
                    console.error(`No game found matching "${query}".`);
                    process.exit(1);
                }
                targetUrl = results[0].url;
                if (!isJson) console.log(`👉 Selected: ${results[0].title} (${targetUrl})\n`);
            }

            if (!isJson) console.log(`🚀 Scraping game from: ${targetUrl}`);
            const gameData = await scrapeGame(targetUrl, { resolveMirrors: true, concurrency: 4 });

            if (isJson && !isDownloading) {
                console.log(JSON.stringify(gameData, null, 2));
            } else {
                console.log(`\n===============================================================`);
                console.log(`🎮 Game: ${gameData.title}`);
                console.log(`🔗 Page: ${gameData.gameUrl}`);
                console.log(`📥 Download Page: ${gameData.downloadPageUrl || 'N/A'}`);
                if (gameData.cover) console.log(`🖼️  Cover: ${gameData.cover}`);
                console.log(`===============================================================\n`);

                gameData.mirrors.forEach((m, mIdx) => {
                    console.log(`\n📦 [Mirror Group ${mIdx + 1}] ${m.serverName}`);
                    console.log(`---------------------------------------------------------------`);
                    m.items.forEach(item => {
                        console.log(`  🔹 ${item.name}`);
                        console.log(`     Type: ${item.type} | Version: ${item.version} | Size: ${item.size} | Format: ${item.format}`);
                        if (item.directUrl) {
                            console.log(`     ⚡ DIRECT LINK: \x1b[32m${item.directUrl}\x1b[0m`);
                        } else {
                            console.log(`     🔗 Intermediary: ${item.intermediateUrl}`);
                        }
                    });
                });
                console.log(`\n===============================================================\n`);
            }

            if (outputFile) {
                fs.writeFileSync(outputFile, JSON.stringify(gameData, null, 2), 'utf-8');
                if (!isJson) console.log(`💾 Saved output to: ${outputFile}\n`);
            }

            // ==========================================
            // Perform File Downloads if requested
            // ==========================================
            if (isDownloading) {
                if (!fs.existsSync(destDir)) {
                    fs.mkdirSync(destDir, { recursive: true });
                }

                let candidateDownloads = gameData.downloads.filter(d => d.directUrl && (d.directUrl.includes('vikingfile.com') || d.directUrl.includes('storage') || d.directUrl.includes('http')));

                if (downloadFilter === 'base') {
                    candidateDownloads = candidateDownloads.filter(d => d.type === 'Base Game');
                } else if (downloadFilter === 'update') {
                    candidateDownloads = candidateDownloads.filter(d => d.type === 'Update');
                } else if (downloadFilter === 'dlc') {
                    candidateDownloads = candidateDownloads.filter(d => d.type === 'DLC');
                }

                const uniqueDownloads = [];
                const seenKeys = new Set();

                candidateDownloads.sort((a, b) => {
                    if (a.directUrl.includes('vikingfile.com')) return -1;
                    if (b.directUrl.includes('vikingfile.com')) return 1;
                    return 0;
                });

                for (const item of candidateDownloads) {
                    const key = `${item.type}_${item.version}_${item.name.toLowerCase()}`;
                    if (!seenKeys.has(key)) {
                        seenKeys.add(key);
                        uniqueDownloads.push(item);
                    }
                }

                if (uniqueDownloads.length === 0) {
                    console.log(`⚠️ No downloadable direct links found for filter: "${downloadFilter}".`);
                    process.exit(0);
                }

                console.log(`\n⬇️  Starting download of ${uniqueDownloads.length} file(s) into: ${destDir}\n`);

                for (let i = 0; i < uniqueDownloads.length; i++) {
                    const item = uniqueDownloads[i];
                    
                    let fileExt = item.format ? `.${item.format.toLowerCase()}` : '.nsp';
                    let safeName = sanitizeFilename(item.name);
                    if (!safeName.endsWith(fileExt)) {
                        safeName += fileExt;
                    }

                    const targetFile = path.join(destDir, safeName);

                    console.log(`\n[${i + 1}/${uniqueDownloads.length}] 📥 Downloading: ${item.name} (${item.size})`);
                    console.log(`    Save As: ${targetFile}`);
                    console.log(`    Source:  ${item.directUrl}`);

                    let lastRender = 0;
                    try {
                        const result = await downloadFile(item.directUrl, targetFile, {
                            onProgress: (prog) => {
                                const now = Date.now();
                                if (now - lastRender >= 250 || prog.percentage === 100) {
                                    lastRender = now;
                                    const pct = prog.percentage.toFixed(1);
                                    const downStr = formatBytes(prog.downloadedBytes);
                                    const totalStr = formatBytes(prog.totalBytes);
                                    const speedStr = formatBytes(prog.speedBytesPerSec) + '/s';

                                    const barWidth = 25;
                                    const filled = Math.round((barWidth * prog.percentage) / 100);
                                    const bar = '█'.repeat(filled) + '░'.repeat(barWidth - filled);

                                    process.stdout.write(`\r    [${bar}] ${pct}% | ${downStr}/${totalStr} | ⚡ ${speedStr}   `);
                                }
                            }
                        });

                        console.log(`\n    ✅ Download Complete: ${safeName} (${formatBytes(result.totalBytes)})\n`);
                    } catch (dlErr) {
                        console.error(`\n    ❌ Download failed for ${item.name}: ${dlErr.message}`);
                    }
                }

                console.log(`\n🎉 All requested downloads completed!\n`);
            }

        } catch (err) {
            console.error('❌ Error during execution:', err.message);
            process.exit(1);
        }
    })();
}
