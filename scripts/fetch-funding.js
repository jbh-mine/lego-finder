#!/usr/bin/env node
// Public BrickLink Designer Program page data; no login, API key, or JS execution.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = path.resolve(__dirname, '..');
const INDEX = 'https://www.bricklink.com/v3/designer-program/main.page';
const BASE = 'https://www.bricklink.com/v3/designer-program/';
const MAX_HTML = 4 * 1024 * 1024;
const MAX_IMAGE = 3 * 1024 * 1024;
const SLUG = /^(?:series-[1-9]\d{0,3}|20\d{2}-wave-[1-9]\d?)$/;
const ID = /^bdp-s[1-9]\d{0,3}-\d{1,9}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
class SourceError extends Error {
  constructor(code, diagnostic) {
    super('Official funding source could not be refreshed.');
    this.code = code;
    this.diagnostic = diagnostic;
  }
}
const invalid = diagnostic => new SourceError('SOURCE_INVALID', diagnostic);
function challenge(html) {
  return /<title[^>]*>\s*(?:just a moment|attention required|access denied|robot check|captcha|security check|human verification|verify you are human|are you a robot|checking your browser|please wait while we verify)|\/cdn-cgi\/challenge-platform\/|awsWafCookieDomainList|awswaf\.com\/[^"'\s]*challenge\.js|window\._cf_chl_opt|id=["']challenge-form["']/i.test(html);
}
function parseEmbeddedModels(html) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > MAX_HTML) throw invalid('HTML_INVALID');
  const marker = /blapp\.models\.set\s*\(/g, match = marker.exec(html);
  if (!match && challenge(html)) throw new SourceError('SOURCE_BLOCKED', 'CHALLENGE_PAGE');
  if (!match) throw invalid('MODEL_MISSING');
  let start = marker.lastIndex; while (/\s/.test(html[start] || '') && start < html.length) start++;
  if (html[start] !== '[') throw invalid('MODEL_SHAPE');
  let depth = 0, quoted = false, escape = false, end;
  for (let i = start; i < html.length; i++) {
    const char = html[i];
    if (quoted) { if (escape) escape = false; else if (char === '\\') escape = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === '[' || char === '{') depth++;
    else if (char === ']' || char === '}') { if (--depth === 0) { end = i + 1; break; } }
  }
  if (!end || quoted) throw invalid('MODEL_TRUNCATED');
  let models; try { models = JSON.parse(html.slice(start, end)); } catch { throw invalid('MODEL_JSON'); }
  if (!Array.isArray(models) || models.length > 100) throw invalid('MODEL_INVALID');
  const output = {};
  for (const model of models) if (object(model) && ['listSeries', 'submissions_finalists', 'crowdData'].includes(model.name)) {
    if (Object.hasOwn(output, model.name)) throw invalid('MODEL_DUPLICATE'); output[model.name] = model.data;
  }
  return output;
}
function officialDate(value) {
  if (value === null || value === undefined || value === 0) return null;
  if (!Number.isSafeInteger(value) || value < Date.UTC(2020, 0, 1) || value > Date.UTC(2100, 0, 1)) throw invalid('DATE_INVALID');
  // Official timestamps include request-dependent milliseconds. They do not
  // describe event precision, and must not create daily fake schedule changes.
  return new Date(Math.floor(value / 1000) * 1000).toISOString();
}
function stage(phase) {
  if (phase === 'CLOSED') return 'closed';
  if (['CROWD_FUNDING', 'CROWDFUNDING'].includes(phase)) return 'funding';
  if (phase === 'POST_VALIDATION') return 'upcoming';
  return 'reviewing';
}
function normalizeRound(row) {
  if (!object(row) || !Number.isSafeInteger(row.idSeries) || row.idSeries < 1 || row.idSeries > 9999 ||
      typeof row.strSlug !== 'string' || !SLUG.test(row.strSlug) || typeof row.strName !== 'string' || !row.strName.trim() || row.strName.length > 100 ||
      typeof row.phase !== 'string' || !/^[A-Z_]{1,40}$/.test(row.phase) || typeof row.bShow !== 'boolean') throw invalid('ROUND_INVALID');
  return { id: row.idSeries, slug: row.strSlug, name: row.strName.trim(), visible: row.bShow,
    officialRoundPhase: row.phase, stage: stage(row.phase), sourceUrl: BASE + row.strSlug + '/main.page',
    fundingStartAt: officialDate(row.udtCrowdFundingStart), fundingEndAt: officialDate(row.udtCrowdFundingEnd),
    productionStartAt: officialDate(row.udtProductionStart), finalistsAnnouncedAt: officialDate(row.udtDesignsAnnounced) };
}
function discoverRounds(models) {
  if (!Array.isArray(models.listSeries) || !models.listSeries.length || models.listSeries.length > 100) throw invalid('ROUNDS_MISSING');
  const rounds = models.listSeries.map(normalizeRound).filter(row => row.visible);
  if (!rounds.length || new Set(rounds.map(x => x.id)).size !== rounds.length || new Set(rounds.map(x => x.slug)).size !== rounds.length) throw invalid('ROUNDS_INVALID');
  return rounds.sort((a, b) => b.id - a.id);
}
function text(value, max = 12000) {
  if (typeof value !== 'string' || value.length > max) throw invalid('DESCRIPTION_INVALID');
  return value.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}
function imageUrl(value) {
  if (typeof value !== 'string') throw invalid('IMAGE_URL_MISSING');
  let url; try { url = new URL(value, 'https://www.bricklink.com'); } catch { throw invalid('IMAGE_URL_INVALID'); }
  if (url.protocol !== 'https:' || url.hostname !== 'file.bricklink.info' || url.username || url.password || url.search || url.hash ||
      !/^\/19\/\d+\/\d+\.[A-Fa-f0-9]+\.(?:png|jpe?g)$/.test(url.pathname)) throw invalid('IMAGE_URL_REJECTED');
  return url.href;
}
function number(value, max = 100000) {
  return Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
}
function normalizeProjects(models, round, oldItems, checkedAt) {
  const block = models.submissions_finalists;
  if (object(block) && block.errorCode === 'EC_NOT_PERMITTED' && round.officialRoundPhase === 'UPCOMING' && block.data?.cnt === 0 && Array.isArray(block.data?.submissions) && block.data.submissions.length === 0) return [];
  if (!object(block) || block.errorCode !== 'EC_OK' || !object(block.data) || !Array.isArray(block.data.submissions) ||
      !Number.isSafeInteger(block.data.cnt) || block.data.cnt !== block.data.submissions.length || block.data.cnt > 100) throw invalid('FINALISTS_INVALID');
  if (!Array.isArray(models.crowdData) && models.crowdData !== null) throw invalid('CROWD_INVALID');
  const crowd = new Map();
  for (const row of models.crowdData || []) {
    if (!object(row) || !Number.isSafeInteger(row.idSubmission) || crowd.has(row.idSubmission)) throw invalid('CROWD_ROW_INVALID'); crowd.set(row.idSubmission, row);
  }
  const seen = new Set();
  const projects = block.data.submissions.map(row => {
    if (!object(row) || !Number.isSafeInteger(row.idSubmission) || row.idSubmission < 1 || row.idSubmission > 999999999 || seen.has(row.idSubmission) ||
        row.typeStage !== 'FINALIST' || row.bRejected !== false || row.bPending !== false || row.dmBDPSeries?.idSeries !== round.id ||
        typeof row.strSubmissionName !== 'string' || !row.strSubmissionName.trim() || row.strSubmissionName.length > 200 || !Array.isArray(row.arrImages) || !row.arrImages.length) throw invalid('FINALIST_INVALID');
    seen.add(row.idSubmission);
    // Match the real source ID, never a similar title or a generated LEGO SKU.
    const prefix = BASE + round.slug + '/' + row.idSubmission + '/';
    const old = oldItems.find(item => typeof item.brickLinkUrl === 'string' && item.brickLinkUrl.startsWith(prefix));
    const id = old && ID.test(old.id) ? old.id : 'bdp-s' + round.id + '-' + row.idSubmission;
    const slug = row.strSubmissionName.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const sourceUrl = old?.brickLinkUrl || prefix + (slug || 'Project');
    const galleryImages = row.arrImages.slice(0, 3).map(image => imageUrl(image?.dmThumbnail?.url || image?.dmImage?.url));
    const designer = row.dmUserBuilder?.dmUser?.skUsername;
    if (typeof designer !== 'string' || !designer || designer.length > 100) throw invalid('DESIGNER_INVALID');
    const sale = crowd.get(row.idSubmission), officialPrices = {};
    if (sale) {
      if (!Array.isArray(sale.listPrice) || !sale.listPrice.every(object)) throw invalid('PRICES_INVALID');
      for (const [country, currency, currencyId] of [['KR', 'KRW', 78], ['US', 'USD', 1]]) {
        const prices = sale.listPrice.filter(p => p.codeCountry === country);
        if (prices.length > 1) throw invalid('PRICE_DUPLICATE');
        if (prices.length) {
          const p = prices[0]; if (p.idCurrency !== currencyId || typeof p.mPrice !== 'number' || !Number.isFinite(p.mPrice) || p.mPrice <= 0 || p.mPrice > 10000000) throw invalid('PRICE_INVALID');
          officialPrices[country] = { value: p.mPrice, currency };
        }
      }
    }
    const count = (override, base) => number(override) > 0 ? number(override) : number(base);
    return { ...(old || {}), id, officialSubmissionId: row.idSubmission, officialSeriesId: round.id,
      nameEn: row.strSubmissionName.trim(), nameKo: old?.nameKo || row.strSubmissionName.trim(), designer, round: round.name,
      status: 'confirmed', stage: round.stage, officialRoundPhase: round.officialRoundPhase,
      expectedLaunchDate: round.fundingStartAt?.slice(0, 10) || null,
      fundingStartAt: round.fundingStartAt, fundingEndAt: round.fundingEndAt, productionStartAt: round.productionStartAt,
      crowdfundingNote: null, sourceUrl, brickLinkUrl: sourceUrl, ideasProjectUrl: sourceUrl,
      roundSourceUrl: round.sourceUrl, lastVerifiedAt: checkedAt,
      setNum: Number.isSafeInteger(sale?.sku) && sale.sku > 0 && sale.sku <= 9999999 ? sale.sku + '-1' : null,
      officialPrices, officialFunding: sale?.stock && typeof sale.stock.bFunded === 'boolean' && typeof sale.stock.bSoldOut === 'boolean'
        ? { funded: sale.stock.bFunded, soldOut: sale.stock.bSoldOut } : null,
      estimatedUsd: officialPrices.US?.value || null,
      estimatedParts: count(row.nTotalPartsOverride, row.nTotalParts), uniqueParts: count(row.nTotalLotsOverride, row.nTotalLots),
      minifigures: number(row.nMinifigureCnt, 1000), stickers: count(row.nStickerCntOverride, row.nStickerCnt),
      imageUrl: galleryImages[0], galleryImages,
      descriptionEn: text(row.strSubmissionDescription), descriptionKo: old?.descriptionKo || text(row.strSubmissionDescription) };
  });
  return projects;
}
async function fetchBytes(url, maxBytes, transport = fetch, signal) {
  let response;
  try { response = await transport(url, { method: 'GET', redirect: 'manual', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000), headers: { Accept: url.startsWith(BASE) ? 'text/html' : 'image/*', 'User-Agent': 'LEGOFinder/1.0 (+https://jbh-mine.github.io/lego-finder/)' } }); }
  catch (error) {
    if (signal?.aborted || error?.name === 'TimeoutError') throw new SourceError('TIMEOUT', 'REQUEST_TIMEOUT');
    throw new SourceError('SOURCE_UNAVAILABLE', 'REQUEST_FAILED');
  }
  const retry = response.headers.get('retry-after');
  const seconds = retry === null ? 0 : /^\d+$/.test(retry) ? Number(retry) : Math.ceil((Date.parse(retry) - Date.now()) / 1000);
  const status = response.status;
  const diagnostic = Number.isInteger(status) && status >= 100 && status <= 599 ? 'HTTP_' + status : 'HTTP_INVALID';
  const fail = (code, reason) => {
    const error = new SourceError(code, reason);
    if (seconds > 0) error.retryAfterSeconds = Number.isSafeInteger(seconds) ? seconds : Number.MAX_SAFE_INTEGER;
    throw error;
  };
  if ([401, 403, 405].includes(status)) fail('SOURCE_BLOCKED', diagnostic);
  if (/^(challenge|captcha)$/i.test(response.headers.get('x-amzn-waf-action')) ||
      /^challenge$/i.test(response.headers.get('cf-mitigated'))) fail('SOURCE_BLOCKED', 'CHALLENGE_HEADER');
  const unavailable = status === 429 || status >= 500;
  const contentType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const html = ['text/html', 'application/xhtml+xml'].includes(contentType);
  const httpError = () => fail(unavailable ? 'SOURCE_UNAVAILABLE' : 'SOURCE_INVALID', diagnostic);
  // Reject redirects without following them, retaining any explicit Retry-After.
  if (status >= 300 && status < 400) httpError();
  if (!response.ok && !html && !url.startsWith(BASE)) httpError();
  if (response.redirected || (response.url && new URL(response.url).origin !== new URL(url).origin)) fail('SOURCE_INVALID', 'REDIRECT_REJECTED');
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    if (!response.ok) httpError();
    fail('SOURCE_INVALID', 'CONTENT_LENGTH');
  }
  const reader = response.body?.getReader();
  if (!reader) {
    if (!response.ok) httpError();
    fail('SOURCE_INVALID', 'BODY_MISSING');
  }
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        if (!response.ok) httpError();
        fail('SOURCE_INVALID', 'BODY_TOO_LARGE');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof SourceError) throw error;
    fail('SOURCE_UNAVAILABLE', 'BODY_READ_FAILED');
  } finally { reader.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  if (html || url.startsWith(BASE)) {
    const page = bytes.toString('utf8');
    if (!page.includes('blapp.models.set') && challenge(page)) fail('SOURCE_BLOCKED', 'CHALLENGE_PAGE');
  }
  if (!response.ok) httpError();
  // A positive Retry-After on a 2xx interstitial must stop subsequent requests too.
  if (seconds > 0) fail('SOURCE_UNAVAILABLE', 'RETRY_AFTER');
  return { bytes, contentType };
}
function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { mimeType: 'image/png', extension: '.png' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) return { mimeType: 'image/jpeg', extension: '.jpg' };
  throw invalid('IMAGE_FORMAT');
}
function cachedImage(entry, publicRoot) {
  if (!object(entry) || !/^images\/funding\/[a-z0-9.-]+\.(?:png|jpg)$/.test(entry.path) || !/^[a-f0-9]{64}$/.test(entry.sha256)) return null;
  try {
    const bytes = fs.readFileSync(path.join(publicRoot, entry.path));
    if (bytes.length !== entry.bytes || bytes.length > MAX_IMAGE || crypto.createHash('sha256').update(bytes).digest('hex') !== entry.sha256) return null;
    if (imageFormat(bytes).mimeType !== entry.mimeType) return null; return { ...entry, bytesData: bytes };
  } catch { return null; }
}
async function buildSnapshot({ oldDoc = { upcoming: [] }, oldImages = { projects: {} }, transport = fetch, now = Date.now, publicRoot = path.join(ROOT, 'public'), signal } = {}) {
  const checkedAt = new Date(now()).toISOString();
  const page = async url => {
    const result = await fetchBytes(url, MAX_HTML, transport, signal);
    if (!['text/html', 'application/xhtml+xml'].includes(result.contentType)) throw invalid('PAGE_TYPE');
    let html; try { html = new TextDecoder('utf-8', { fatal: true }).decode(result.bytes); } catch { throw invalid('PAGE_ENCODING'); }
    return parseEmbeddedModels(html);
  };
  const indexModels = await page(INDEX), rounds = discoverRounds(indexModels), projects = [], images = {}, pendingFiles = [];
  for (const round of rounds) {
    const models = await page(round.sourceUrl), found = discoverRounds(models).find(row => row.id === round.id);
    if (!found || found.slug !== round.slug) throw invalid('ROUND_MISMATCH');
    // The list and per-round page must agree on public lifecycle before commit.
    const freshRound = found;
    const rows = normalizeProjects(models, freshRound, oldDoc.upcoming || [], checkedAt);
    round.finalistCount = rows.length;
    Object.assign(round, freshRound);
    for (const item of rows) {
      const photos = [];
      for (const sourceUrl of item.galleryImages) {
        const previous = oldImages.projects?.[item.id]?.images?.find(entry => entry.sourceUrl === sourceUrl);
        let image = cachedImage(previous, publicRoot);
        if (!image) {
          const result = await fetchBytes(sourceUrl, MAX_IMAGE, transport, signal);
          if (!['image/png', 'image/jpeg'].includes(result.contentType)) throw invalid('IMAGE_TYPE');
          const format = imageFormat(result.bytes), sha256 = crypto.createHash('sha256').update(result.bytes).digest('hex');
          image = { path: 'images/funding/' + item.id + '-' + sha256.slice(0, 20) + format.extension, sourceUrl, mimeType: format.mimeType, bytes: result.bytes.length, sha256, bytesData: result.bytes };
        }
        const { bytesData, ...entry } = image;
        pendingFiles.push({ path: entry.path, bytes: bytesData }); photos.push(entry);
      }
      images[item.id] = { brickLinkUrl: item.brickLinkUrl, nameEn: item.nameEn, images: photos };
      projects.push(item);
    }
  }
  if (!projects.length || new Set(projects.map(x => x.id)).size !== projects.length) throw invalid('PROJECTS_INVALID');
  const oldSourceKeys = new Set((oldDoc.upcoming || []).filter(x => x.officialSubmissionId).map(x => x.officialSeriesId + ':' + x.officialSubmissionId));
  const newSourceKeys = new Set(projects.map(x => x.officialSeriesId + ':' + x.officialSubmissionId));
  // A disappearing finalist is a partial source response, not permission to erase history.
  if ([...oldSourceKeys].some(key => !newSourceKeys.has(key))) throw invalid('PROJECTS_INCOMPLETE');
  return { document: { schemaVersion: 3, meta: { description: 'Official public BrickLink Designer Program finalist announcements. Funding lifecycle is separate from product release; no generated LEGO set numbers or prices.',
      source: INDEX, retrievedAt: checkedAt, lastUpdated: checkedAt.slice(0, 10), rounds, projectCount: projects.length,
      imagePolicy: 'Up to three official gallery thumbnails per finalist. Source-hashed local images; verified cached content is reused.',
      statusMeaning: { confirmed: 'Official finalist; this does not mean a product has shipped.' } }, upcoming: projects },
    imageDocument: { schemaVersion: 1, meta: { retrievedAt: checkedAt, source: 'Official BrickLink Designer Program public project galleries', note: 'SHA-256 verified cached bytes or newly validated official thumbnails; original source URLs retained.' }, projects: images }, pendingFiles };
}
function atomicJson(filename, value) {
  const temporary = filename + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n'); fs.renameSync(temporary, filename);
}
function publishSnapshot(snapshot, root = ROOT) {
  const index = path.join(root, 'src/data/fundingImages.json');
  const previous = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : null;
  // Every network response and image is checked before touching the working snapshot.
  for (const file of snapshot.pendingFiles) {
    const destination = path.join(root, 'public', file.path);
    if (fs.existsSync(destination) && fs.readFileSync(destination).equals(file.bytes)) continue;
    fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.writeFileSync(destination, file.bytes);
  }
  atomicJson(index, snapshot.imageDocument);
  try {
    atomicJson(path.join(root, 'src/data/bdpUpcoming.json'), snapshot.document);
  } catch (error) {
    if (previous) atomicJson(index, previous);
    else fs.unlinkSync(index);
    throw error;
  }
  // Only prune verified, replaced thumbnails generated by this collector.
  const keep = new Set(snapshot.pendingFiles.map(file => file.path));
  const publicRoot = path.join(root, 'public');
  for (const [id, item] of Object.entries(previous?.projects || {})) {
    if (!ID.test(id)) continue;
    for (const entry of item.images || []) {
      if (keep.has(entry.path) || !cachedImage(entry, publicRoot)) continue;
      const suffix = entry.mimeType === 'image/png' ? '.png' : '.jpg';
      if (entry.path !== 'images/funding/' + id + '-' + entry.sha256.slice(0, 20) + suffix) continue;
      try { fs.unlinkSync(path.join(publicRoot, entry.path)); } catch { /* Safe to retain. */ }
    }
  }
}
async function main(args = process.argv.slice(2)) {
  if (args.some(arg => arg !== '--apply') || new Set(args).size !== args.length) throw invalid('ARGS_INVALID');
  const read = file => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  const snapshot = await buildSnapshot({ oldDoc: read('src/data/bdpUpcoming.json'), oldImages: read('src/data/fundingImages.json'), signal: AbortSignal.timeout(9 * 60 * 1000) });
  if (args.includes('--apply')) publishSnapshot(snapshot);
  console.log(JSON.stringify({ event: 'funding-refresh-complete', applied: args.includes('--apply'), rounds: snapshot.document.meta.rounds.length, projects: snapshot.document.upcoming.length, checkedAt: snapshot.document.meta.retrievedAt }));
}
module.exports = { SourceError, errorReport, parseEmbeddedModels, officialDate, normalizeRound, discoverRounds, normalizeProjects, imageUrl, imageFormat, cachedImage, fetchBytes, buildSnapshot, publishSnapshot, main };
function errorReport(error) {
  // Never forward an exception message, raw URL, response body or header.
  const known = error instanceof SourceError;
  const errorCode = known ? error.code : 'SOURCE_INVALID';
  const diagnostic = known && /^[A-Z][A-Z0-9_]{1,39}$/.test(error.diagnostic) ? error.diagnostic : 'UNEXPECTED_ERROR';
  return { event: 'content-source-error', errorCode, diagnostic, retryAfterSeconds: known ? error.retryAfterSeconds : undefined };
}
if (require.main === module) main().catch(error => {
  const report = errorReport(error);
  console.error(JSON.stringify(report));
  process.exitCode = ['SOURCE_UNAVAILABLE', 'TIMEOUT'].includes(report.errorCode) ? 75 : 1;
});
