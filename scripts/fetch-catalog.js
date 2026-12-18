#!/usr/bin/env node
/*
 * Build a same-origin catalog from Rebrickable's official daily CSV downloads.
 * No API key, CORS proxy, or external server is needed by the published app.
 * Run: node scripts/fetch-catalog.js [--cached]
 * --cached is useful for reproducible/offline regeneration after a download.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const zlib = require('zlib');
const crypto = require('crypto');
const { TextDecoder } = require('util');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(ROOT, '.catalog-cache');
const OUTPUT = path.join(ROOT, 'public', 'data', 'catalog');
const CDN = 'https://cdn.rebrickable.com/media/downloads/';
const PART_IMAGE_BASE = 'https://cdn.rebrickable.com/media/parts/';
const SHARDS = 128;
const FILES = ['sets', 'themes', 'parts', 'colors', 'part_categories',
  'inventories', 'inventory_parts', 'inventory_minifigs', 'minifigs', 'elements'];

function shardFor(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i++) hash = ((hash * 31) + value.charCodeAt(i)) >>> 0;
  return String(hash % SHARDS).padStart(3, '0');
}

const MAX_COMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 512 * 1024 * 1024;

class CatalogSourceError extends Error {
  constructor(errorCode, message, retryAfterSeconds = 0) { super(message); this.errorCode = errorCode; this.retryAfterSeconds = retryAfterSeconds; }
}
function retryAfter(value) {
  if (typeof value !== 'string' || value.length > 128) return 0;
  const milliseconds = /^\d+$/.test(value.trim()) ? Number(value.trim()) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.ceil(milliseconds / 1000) : 0;
}
function decodeCsv(buffer) {
  return new TextDecoder('utf-8', { fatal: true }).decode(zlib.gunzipSync(buffer, { maxOutputLength: MAX_EXPANDED_BYTES }));
}

function download(name, { cacheDir = CACHE, request = https.get, timeoutMs = 120000,
  maxBytes = MAX_COMPRESSED_BYTES } = {}) {
  if (!FILES.includes(name)) return Promise.reject(new Error('Unknown official catalog file'));
  const url = CDN + name + '.csv.gz';
  const destination = path.join(cacheDir, name + '.csv.gz');
  return new Promise((resolve, reject) => {
    let settled = false, timer;
    const fail = error => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } };
    const req = request(url, { headers: { 'User-Agent': 'lego-finder-catalog/1.1' } }, response => {
      response.on('error', () => fail(new CatalogSourceError('SOURCE_UNAVAILABLE', name + ': download interrupted')));
      if (response.statusCode !== 200) {
        const status = response.statusCode;
        fail(new CatalogSourceError(status === 429 || status >= 500 ? 'SOURCE_UNAVAILABLE' : [401,403].includes(status) ? 'SOURCE_BLOCKED' : 'SOURCE_INVALID', name + ': HTTP ' + status, retryAfter(response.headers['retry-after'])));
        response.destroy(); return;
      }
      const length = response.headers['content-length'];
      if (length !== undefined && (!/^\d+$/.test(String(length)) || Number(length) > maxBytes)) {
        fail(new Error(name + ': source exceeds size limit')); response.destroy(); return;
      }
      const chunks = []; let size = 0;
      response.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > maxBytes) { fail(new Error(name + ': source exceeds size limit')); response.destroy(); return; }
        chunks.push(chunk);
      });
      response.on('aborted', () => fail(new CatalogSourceError('SOURCE_UNAVAILABLE', name + ': truncated download')));
      response.on('end', () => {
        if (settled) return;
        try {
          const buffer = Buffer.concat(chunks);
          decodeCsv(buffer);
          fs.mkdirSync(cacheDir, { recursive: true });
          const temporary = destination + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
          try { fs.writeFileSync(temporary, buffer); fs.renameSync(temporary, destination); }
          finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
          settled = true; clearTimeout(timer);
          resolve({ url, lastModified: response.headers['last-modified'] || null,
            sha256: crypto.createHash('sha256').update(buffer).digest('hex') });
        } catch (error) { fail(error); }
      });
    });
    timer = setTimeout(() => { fail(new CatalogSourceError('TIMEOUT', name + ': download timed out')); req.destroy(); }, timeoutMs);
    req.on('error', () => fail(new CatalogSourceError('SOURCE_UNAVAILABLE', name + ': request failed')));
  });
}

// RFC 4180 parsing, including commas, doubled quotes, and embedded newlines.
// Yield rows so the large inventory never needs a second full array in memory.
function* csvRows(text) {
  let row = [], field = '', quoted = false, closed = false;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const cell = () => { row.push(field); field = ''; closed = false; };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; closed = true; } }
      else field += char;
    } else if (char === ',') cell();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      cell();
      if (row.some(value => value !== '')) yield row;
      row = [];
    } else if (closed) throw new Error('Unexpected characters after quoted CSV field');
    else if (char === '"') { if (field) throw new Error('Unexpected quote in CSV field'); quoted = true; }
    else field += char;
  }
  if (quoted) throw new Error('Unterminated quoted CSV field');
  if (field || row.length || closed) { cell(); yield row; }
}

function* readRows(name, requiredFields, cacheDir = CACHE) {
  const file = path.join(cacheDir, name + '.csv.gz');
  const text = decodeCsv(fs.readFileSync(file));
  const iterator = csvRows(text);
  const header = iterator.next().value;
  if (!header || new Set(header).size !== header.length || requiredFields.some(field => !header.includes(field))) {
    throw new Error(name + ': missing expected CSV columns');
  }
  const indexes = requiredFields.map(field => header.indexOf(field));
  let records = 0;
  for (const row of iterator) {
    if (row.length !== header.length) throw new Error(name + ': malformed CSV record');
    records++; yield indexes.map(index => row[index]);
  }
  if (!records) throw new Error(name + ': empty official CSV');
}


function compactImage(url) {
  return url.startsWith(PART_IMAGE_BASE) ? url.slice(PART_IMAGE_BASE.length) : url;
}

function safeBuildDirectory(cacheDir, prefix) {
  fs.mkdirSync(cacheDir, { recursive: true });
  return fs.mkdtempSync(path.join(cacheDir, prefix));
}
function removeBuildDirectory(directory, cacheDir) {
  const absolute = path.resolve(directory), parent = path.resolve(cacheDir);
  if (path.dirname(absolute) !== parent || !/^catalog-(build|previous)-[A-Za-z0-9_-]+$/.test(path.basename(absolute))) throw new Error('Unsafe catalog temporary directory');
  fs.rmSync(absolute, { recursive: true, force: true });
}
function publishBuild(stage, outputDir, cacheDir, fsImpl = fs) {
  // Build and validate every file before exposing any of the new snapshot.
  // A failed replacement restores the previous catalog; Pages only publishes
  // the complete successful build, never a partially converted generation.
  fs.mkdirSync(path.dirname(outputDir), { recursive: true });
  const backup = safeBuildDirectory(cacheDir, 'catalog-previous-');
  fs.rmdirSync(backup);
  const hadPrevious = fsImpl.existsSync(outputDir);
  if (hadPrevious) fsImpl.renameSync(outputDir, backup);
  try { fsImpl.renameSync(stage, outputDir); }
  catch (error) { if (hadPrevious) fsImpl.renameSync(backup, outputDir); throw error; }
  if (hadPrevious) removeBuildDirectory(backup, cacheDir);
}
function validCount(name, values, previous) {
  const count = typeof values === 'number' ? values : values.length;
  if (!count || (previous >= 100 && count < previous * 0.9)) throw new Error(name + ': empty or unexpectedly incomplete catalog');
}
function buildCatalog({ cacheDir = CACHE, outputDir = OUTPUT, sources = {}, now = () => new Date() } = {}) {
  const previousFile = path.join(outputDir, 'manifest.json');
  const previous = fs.existsSync(previousFile) ? JSON.parse(fs.readFileSync(previousFile, 'utf8')) : null;
  const stage = safeBuildDirectory(cacheDir, 'catalog-build-');
  const read = (name, fields) => readRows(name, fields, cacheDir);
  let changed = !previous;
  function write(name, value) {
    const content = JSON.stringify(value), destination = path.join(stage, name + '.json');
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, content);
    const current = path.join(outputDir, name + '.json');
    if (!fs.existsSync(current) || fs.readFileSync(current, 'utf8') !== content) changed = true;
  }
  try {

    const sets = Array.from(read('sets', ['set_num', 'name', 'year', 'theme_id', 'num_parts', 'img_url']),
      row => [row[0], row[1], +row[2], +row[3], +row[4], row[5]]);
    const themes = Array.from(read('themes', ['id', 'name', 'parent_id']),
      row => ({ id: +row[0], name: row[1], parent_id: row[2] ? +row[2] : null }));
    const parts = Array.from(read('parts', ['part_num', 'name', 'part_cat_id', 'part_material']),
      row => [row[0], row[1], +row[2], row[3], '']);
    validCount('sets', sets, previous?.counts?.sets);
    validCount('themes', themes, previous?.counts?.themes);
    validCount('parts', parts, previous?.counts?.parts);
    if (new Set(sets.map(row => row[0])).size !== sets.length || new Set(themes.map(row => row.id)).size !== themes.length ||
        sets.some(row => !row[0] || !row[1] || !Number.isInteger(row[2]) || row[2] < 1900 || row[2] > now().getUTCFullYear() + 3 ||
          !Number.isInteger(row[3]) || !Number.isInteger(row[4]) || row[4] < 0)) throw new Error('Invalid or duplicate set catalog record');
    const themeIds = new Set(themes.map(row => row.id));
    if (sets.some(row => !themeIds.has(row[3]))) throw new Error('Set references unknown theme');
    const partIndex = new Map(parts.map(row => [row[0], row]));
    const colors = Array.from(read('colors', ['id', 'name', 'rgb', 'is_trans']),
      row => ({ id: +row[0], name: row[1], rgb: row[2], is_trans: row[3] === 'True' }));
    const categories = Array.from(read('part_categories', ['id', 'name']),
      row => ({ id: +row[0], name: row[1] }));
    const minifigs = Object.fromEntries(Array.from(read('minifigs', ['fig_num', 'name', 'num_parts', 'img_url']),
      row => [row[0], [row[1], +row[2], row[3]]]));

    // The API serves the newest inventory version. Older versions would inflate
    // both the parts list and available-color counts, so discard them explicitly.
    const latest = new Map();
    for (const [id, version, setNum] of read('inventories', ['id', 'version', 'set_num'])) {
      const current = latest.get(setNum);
      if (!current || +version > current.version) latest.set(setNum, { id: +id, version: +version });
    }
    validCount('inventories', latest.size, previous?.counts?.inventories);
    const inventoriesById = new Map();
    const inventoryShards = Array.from({ length: SHARDS }, () => ({}));
    for (const [setNum, inventory] of latest) {
      const value = { id: inventory.id, version: inventory.version, parts: [], minifigs: [] };
      inventoryShards[+shardFor(setNum)][setNum] = value;
      inventoriesById.set(inventory.id, { setNum, value });
    }

    // Minifigure inventories are separate CSV records. Associate their parts
    // with containing sets when computing part-color availability and quantities.
    const minifigParents = new Map();
    for (const [inventoryId, figNum, quantity] of read('inventory_minifigs', ['inventory_id', 'fig_num', 'quantity'])) {
      const inventory = inventoriesById.get(+inventoryId);
      if (!inventory) continue;
      inventory.value.minifigs.push([figNum, +quantity]);
      if (!inventory.setNum.startsWith('fig-')) {
        if (!minifigParents.has(figNum)) minifigParents.set(figNum, []);
        minifigParents.get(figNum).push({ inventoryId: +inventoryId, quantity: +quantity });
      }
    }

    const partColors = new Map();
    let inventoryRows = 0;
    for (const [inventoryId, partNum, colorId, quantity, spare, image] of read('inventory_parts',
      ['inventory_id', 'part_num', 'color_id', 'quantity', 'is_spare', 'img_url'])) {
      const inventory = inventoriesById.get(+inventoryId);
      if (!inventory) continue;
      const compact = compactImage(image);
      inventory.value.parts.push([partNum, +colorId, +quantity, spare === 'True' ? 1 : 0, compact]);
      inventoryRows++;
      const part = partIndex.get(partNum);
      if (part && !part[4] && compact) part[4] = compact;
      let byColor = partColors.get(partNum);
      if (!byColor) { byColor = new Map(); partColors.set(partNum, byColor); }
      let entry = byColor.get(+colorId);
      if (!entry) {
        entry = { image: compact, inventories: new Set(), quantity: 0, elements: [] };
        byColor.set(+colorId, entry);
      }
      if (!entry.image && compact) entry.image = compact;
      if (inventory.setNum.startsWith('fig-')) {
        for (const parent of minifigParents.get(inventory.setNum) || []) {
          entry.inventories.add(parent.inventoryId);
          entry.quantity += +quantity * parent.quantity;
        }
      } else {
        entry.inventories.add(+inventoryId);
        entry.quantity += +quantity;
      }
    }
    for (const [elementId, partNum, colorId] of read('elements', ['element_id', 'part_num', 'color_id'])) {
      let byColor = partColors.get(partNum);
      if (!byColor) { byColor = new Map(); partColors.set(partNum, byColor); }
      let entry = byColor.get(+colorId);
      if (!entry) {
        entry = { image: '', inventories: new Set(), quantity: 0, elements: [] };
        byColor.set(+colorId, entry);
      }
      entry.elements.push(elementId);
    }

    validCount('inventory parts', inventoryRows, previous?.counts?.inventoryRows);
    validCount('minifigs', Object.keys(minifigs).length, previous?.counts?.minifigs);
    validCount('colors', colors, previous?.counts?.colors);
    validCount('categories', categories, previous?.counts?.categories);
    const colorShards = Array.from({ length: SHARDS }, () => ({}));
    for (const [partNum, byColor] of partColors) {
      colorShards[+shardFor(partNum)][partNum] = Array.from(byColor, ([colorId, entry]) =>
        [colorId, entry.image, entry.inventories.size, entry.quantity, entry.elements]);
    }
    write('sets', sets);
    write('themes', themes);
    write('parts', parts);
    write('colors', colors);
    write('categories', categories);
    write('minifigs', minifigs);
    for (let index = 0; index < SHARDS; index++) {
      const suffix = String(index).padStart(3, '0');
      write('inventories/' + suffix, inventoryShards[index]);
      write('part-colors/' + suffix, colorShards[index]);
    }
    // Write last, so a failed conversion cannot publish a successful manifest.
    const manifest = {
      schemaVersion: 1,
      generatedAt: now().toISOString(),
      source: 'Rebrickable official daily CSV downloads',
      sourceUrl: 'https://rebrickable.com/downloads/',
      shards: SHARDS,
      years: [...new Set(sets.map(row => row[2]))].sort((left, right) => right - left),
      counts: { sets: sets.length, themes: themes.length, parts: parts.length, colors: colors.length,
        categories: categories.length, minifigs: Object.keys(minifigs).length,
        inventories: latest.size, inventoryRows },
      sources,
    };
    if (previous) {
      const before = { ...previous }, after = { ...manifest };
      delete before.generatedAt; delete after.generatedAt;
      if (JSON.stringify(before) !== JSON.stringify(after)) changed = true;
    }
    if (!changed) manifest.generatedAt = previous.generatedAt;
    write('manifest', manifest);
    if (changed) publishBuild(stage, outputDir, cacheDir);
    else removeBuildDirectory(stage, cacheDir);
    return { manifest, changed };
  } catch (error) { if (fs.existsSync(stage)) removeBuildDirectory(stage, cacheDir); throw error; }
}

async function main({ cached = false, cacheDir = CACHE, outputDir = OUTPUT, now = () => new Date(), downloadImpl = download } = {}) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const previousFile = path.join(outputDir, 'manifest.json');
  const previousSources = fs.existsSync(previousFile) ? JSON.parse(fs.readFileSync(previousFile, 'utf8')).sources || {} : {};
  const sources = {};
  for (let start = 0; start < FILES.length; start += 3) {
    const batch = FILES.slice(start, start + 3);
    const outcomes = await Promise.allSettled(batch.map(async name => [name, cached
      ? previousSources[name] || { url: CDN + name + '.csv.gz', lastModified: null }
      : await downloadImpl(name, { cacheDir })]));
    const failed = outcomes.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    for (const { value: [name, source] } of outcomes) { sources[name] = source; console.log('Read official source:', name); }
  }
  const result = buildCatalog({ cacheDir, outputDir, sources, now });
  console.log('Catalog published:', JSON.stringify({ changed: result.changed, ...result.manifest.counts }));
  return result;
}
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--cached') || new Set(args).size !== args.length) { console.error('Usage: node scripts/fetch-catalog.js [--cached]'); process.exitCode = 1; }
  else main({ cached: args.includes('--cached') }).catch(error => {
    const errorCode = error instanceof CatalogSourceError ? error.errorCode : 'SOURCE_INVALID';
    console.error(JSON.stringify({ event: 'content-source-error', errorCode, retryAfterSeconds: error.retryAfterSeconds || 0 }));
    process.exitCode = ['SOURCE_UNAVAILABLE', 'TIMEOUT'].includes(errorCode) ? 75 : 1;
  });
}
module.exports = { CatalogSourceError, csvRows, shardFor, readRows, download, buildCatalog, publishBuild, main };
