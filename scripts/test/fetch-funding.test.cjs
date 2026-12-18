const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { errorReport, parseEmbeddedModels, officialDate, normalizeRound, discoverRounds, normalizeProjects, imageUrl, fetchBytes, cachedImage, buildSnapshot, publishSnapshot } = require('../fetch-funding.js');
const at = Date.UTC(2026, 11, 18), checked = new Date(at).toISOString();
const source = 'https://www.bricklink.com/v3/designer-program/series-10/main.page';
const img = 'https://file.bricklink.info/19/1234/1234567.ABCDEF1234567890.png';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6CYsAAAAASUVORK5CYII=', 'base64');
function series(extra = {}) { return { idSeries: 10, strSlug: 'series-10', strName: 'Series 10', bShow: true, phase: 'POST_VALIDATION', udtCrowdFundingStart: Date.UTC(2027, 1, 1, 16) + 123, udtCrowdFundingEnd: Date.UTC(2027, 1, 12, 20) + 456, udtProductionStart: Date.UTC(2027, 6, 1) + 789, ...extra }; }
function project(extra = {}) { return { idSubmission: 3681, typeStage: 'FINALIST', bRejected: false, bPending: false, dmBDPSeries: { idSeries: 10 }, strSubmissionName: 'Train Station', strSubmissionDescription: '<p>A public <strong>railway</strong> design.</p>', dmUserBuilder: { dmUser: { skUsername: 'designer' } }, arrImages: [{ dmThumbnail: { url: img } }], nTotalParts: 1000, nTotalLots: 200, nStickerCnt: 2, nMinifigureCnt: 4, nTotalPartsOverride: 0, ...extra }; }
function models(rows = [project()], opts = {}) { return { listSeries: [series()], submissions_finalists: { errorCode: 'EC_OK', data: { submissions: rows, cnt: rows.length } }, crowdData: [], ...opts }; }
function html(data) { return '<script>blapp.models.set(' + JSON.stringify(Object.entries(data).map(([name, data]) => ({ name, data }))) + ');</script>'; }
function response(data, contentType = 'text/html', status = 200) { return new Response(data, { status, headers: { 'content-type': contentType } }); }
function transport(data = models(), calls = []) { return async url => { calls.push(url); return url.startsWith('https://file.bricklink.info/') ? response(png, 'image/png') : response(html(data)); }; }
function temporary() { return fs.mkdtempSync(path.join(os.tmpdir(), 'funding-refresh-test-')); }
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

test('parses JSON without executing scripts and discards guest/session metadata', () => {
  const parsed = parseEmbeddedModels(html({ ...models(), session: { idSession: 'private', strIpAddr: 'private' } }) + 'throw new Error("never execute");');
  assert.equal(Object.hasOwn(parsed, 'session'), false); assert.equal(parsed.listSeries.length, 1);
  assert.throws(() => parseEmbeddedModels('<script>blapp.models.set([evil()]);</script>'), { code: 'SOURCE_INVALID' });
  assert.throws(() => parseEmbeddedModels('maintenance'), { code: 'SOURCE_INVALID' });
});
test('round discovery uses official slugs and phases, normalizes unstable milliseconds', () => {
  const row = normalizeRound(series()); assert.equal(row.stage, 'upcoming'); assert.equal(row.fundingStartAt, '2027-02-01T16:00:00.000Z');
  assert.equal(normalizeRound(series({ phase: 'CLOSED' })).stage, 'closed');
  assert.equal(normalizeRound(series({ phase: 'CROWD_FUNDING' })).stage, 'funding');
  assert.throws(() => discoverRounds({ listSeries: [series(), series()] }), { code: 'SOURCE_INVALID' });
  assert.throws(() => normalizeRound(series({ strSlug: '../another' })), { code: 'SOURCE_INVALID' });
  assert.equal(officialDate(0), null); assert.throws(() => officialDate(Number.MAX_SAFE_INTEGER), { code: 'SOURCE_INVALID' });
});
test('preserves exact curated translations while official facts replace stale stage and images', () => {
  const old = { id: 'bdp-s10-01', brickLinkUrl: source.replace('main.page', '3681/Train-Station'), nameKo: '기차역', descriptionKo: '검증된 번역', status: 'rumor', imageUrl: 'https://old.test/image' };
  const row = normalizeProjects(models(), normalizeRound(series()), [old], checked)[0];
  assert.equal(row.id, old.id); assert.equal(row.nameKo, old.nameKo); assert.equal(row.descriptionKo, old.descriptionKo);
  assert.equal(row.status, 'confirmed'); assert.equal(row.stage, 'upcoming'); assert.equal(row.setNum, null); assert.deepEqual(row.officialPrices, {});
  assert.equal(row.imageUrl, img); assert.equal(row.lastVerifiedAt, checked); assert.equal(row.descriptionEn, 'A public railway design.');
});
test('only explicit official SKU and currency-matched funding prices become product facts', () => {
  const data = models(undefined, { crowdData: [{ idSubmission: 3681, sku: 910066, listPrice: [{ codeCountry: 'KR', idCurrency: 78, mPrice: 189900 }, { codeCountry: 'US', idCurrency: 1, mPrice: 119.99 }], stock: { bFunded: true, bSoldOut: false } }] });
  const row = normalizeProjects(data, normalizeRound(series({ phase: 'CLOSED' })), [], checked)[0];
  assert.equal(row.setNum, '910066-1'); assert.deepEqual(row.officialPrices.KR, { value: 189900, currency: 'KRW' }); assert.equal(row.stage, 'closed');
  data.crowdData[0].listPrice[0].idCurrency = 1;
  assert.throws(() => normalizeProjects(data, normalizeRound(series()), [], checked), { code: 'SOURCE_INVALID' });
});
test('unannounced empty UPCOMING round is recorded without requesting restricted finalists', () => {
  const row = normalizeRound(series({ phase: 'UPCOMING' }));
  assert.deepEqual(normalizeProjects(models([], { submissions_finalists: { errorCode: 'EC_NOT_PERMITTED', data: { submissions: [], cnt: 0 } }, crowdData: null }), row, [], checked), []);
  assert.throws(() => normalizeProjects(models([], { submissions_finalists: { errorCode: 'EC_NOT_PERMITTED', data: { submissions: [], cnt: 0 } } }), normalizeRound(series()), [], checked), { code: 'SOURCE_INVALID' });
});
test('rejects partial rows, ambiguous IDs and nonofficial image locations', () => {
  assert.throws(() => normalizeProjects(models([project({ bPending: true })]), normalizeRound(series()), [], checked), { code: 'SOURCE_INVALID' });
  assert.throws(() => normalizeProjects(models([project(), project()]), normalizeRound(series()), [], checked), { code: 'SOURCE_INVALID' });
  assert.throws(() => imageUrl('https://file.bricklink.info.evil.test/19/1/1.ABC.png'), { code: 'SOURCE_INVALID' });
  assert.throws(() => imageUrl('https://file.bricklink.info/19/1/1.ABC.png?token=secret'), { code: 'SOURCE_INVALID' });
});
test('bounded network handling separates blocked, retryable, malformed and oversized sources', async () => {
  await assert.rejects(fetchBytes(source, 50, async () => response('forbidden', 'text/html', 403)), { code: 'SOURCE_BLOCKED' });
  await assert.rejects(fetchBytes(source, 50, async () => response('unavailable', 'text/html', 503)), { code: 'SOURCE_UNAVAILABLE' });
  await assert.rejects(fetchBytes(source, 3, async () => response('large')), { code: 'SOURCE_INVALID' });
  await assert.rejects(fetchBytes(source, 50, async () => { throw new TypeError('network'); }), { code: 'SOURCE_UNAVAILABLE' });
});
test('validated full snapshot publishes source-hashed local images and matching metadata', async () => {
  const root = temporary(); try {
    fs.mkdirSync(path.join(root, 'src/data'), { recursive: true });
    const snapshot = await buildSnapshot({ transport: transport(), now: () => at, publicRoot: path.join(root, 'public') });
    assert.equal(snapshot.document.upcoming.length, 1); assert.equal(snapshot.imageDocument.meta.retrievedAt, checked);
    const photo = snapshot.imageDocument.projects['bdp-s10-3681'].images[0]; assert.match(photo.path, /-[a-f0-9]{20}\.png$/);
    publishSnapshot(snapshot, root);
    assert.deepEqual(fs.readFileSync(path.join(root, 'public', photo.path)), png);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'src/data/bdpUpcoming.json'))).meta.projectCount, 1);
  } finally { cleanup(root); }
});
test('cached verified images avoid repeat downloads; corrupt local bytes are downloaded again', async () => {
  const root = temporary(); try {
    fs.mkdirSync(path.join(root, 'src/data'), { recursive: true });
    const snapshot = await buildSnapshot({ transport: transport(), now: () => at, publicRoot: path.join(root, 'public') }); publishSnapshot(snapshot, root);
    const calls = [], second = await buildSnapshot({ oldDoc: snapshot.document, oldImages: snapshot.imageDocument, transport: transport(models(), calls), now: () => at, publicRoot: path.join(root, 'public') });
    assert.equal(calls.filter(x => x.startsWith('https://file.bricklink.info/')).length, 0);
    const photo = second.imageDocument.projects['bdp-s10-3681'].images[0]; fs.writeFileSync(path.join(root, 'public', photo.path), 'broken');
    assert.equal(cachedImage(photo, path.join(root, 'public')), null);
    const repairCalls = []; await buildSnapshot({ oldImages: snapshot.imageDocument, transport: transport(models(), repairCalls), now: () => at, publicRoot: path.join(root, 'public') });
    assert.equal(repairCalls.filter(x => x.startsWith('https://file.bricklink.info/')).length, 1);
  } finally { cleanup(root); }
});
test('partial upstream failure retains last good files, disappearing finalists cannot erase history', async () => {
  const root = temporary(); try {
    fs.mkdirSync(path.join(root, 'src/data'), { recursive: true }); const filename = path.join(root, 'src/data/bdpUpcoming.json'); fs.writeFileSync(filename, '{"lastGood":true}');
    await assert.rejects(buildSnapshot({ transport: async url => url.startsWith('https://file.bricklink.info/') ? response('down', 'text/plain', 503) : response(html(models())), publicRoot: path.join(root, 'public'), now: () => at }), { code: 'SOURCE_UNAVAILABLE' });
    assert.equal(fs.readFileSync(filename, 'utf8'), '{"lastGood":true}');
    await assert.rejects(buildSnapshot({ oldDoc: { upcoming: [{ officialSeriesId: 10, officialSubmissionId: 999 }] }, transport: transport(), now: () => at, publicRoot: path.join(root, 'public') }), { code: 'SOURCE_INVALID' });
  } finally { cleanup(root); }
});
test('retired promotion refuses writes and cannot generate fake product numbers or prices', () => {
  const script = path.resolve(__dirname, '../promote-bdp-upcoming.js');
  const result = spawnSync(process.execPath, [script, '--apply'], { encoding: 'utf8' }); assert.equal(result.status, 1); assert.match(result.stdout, /disabled/);
  assert.match(execFileSync(process.execPath, [script], { encoding: 'utf8' }), /fetch-funding/);
});

test('funding respects provider retry delays', async () => {
  await assert.rejects(fetchBytes('https://www.bricklink.com/', 50, async () =>
    new Response('', { status: 429, headers: { 'Retry-After': '7200' } })),
  { code: 'SOURCE_UNAVAILABLE', retryAfterSeconds: 7200 });
});

test('only previously indexed, verified, replaced image hashes are pruned', async () => {
  const root = temporary(); try {
    fs.mkdirSync(path.join(root, 'src/data'), { recursive: true });
    const snapshot = await buildSnapshot({ transport: transport(), now: () => at, publicRoot: path.join(root, 'public') });
    publishSnapshot(snapshot, root);
    const image = snapshot.imageDocument.projects['bdp-s10-3681'].images[0];
    const old = path.join(root, 'public', image.path);
    fs.copyFileSync(old, old + '.other');
    const replacement = { ...image, path: image.path.replace('.png', '-new.png') };
    snapshot.imageDocument.projects['bdp-s10-3681'].images = [replacement];
    snapshot.pendingFiles = [{ path: replacement.path, bytes: png }];
    publishSnapshot(snapshot, root);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(old + '.other'), true);
    assert.equal(fs.existsSync(path.join(root, 'public', replacement.path)), true);
  } finally { cleanup(root); }
});

test('401, 403 and 405 stop immediately with only status and bounded provider metadata', async () => {
  for (const status of [401, 403, 405]) {
    let calls = 0;
    await assert.rejects(buildSnapshot({ transport: async () => {
      calls++;
      return new Response('private provider text', { status, headers: { 'Retry-After': '27000', 'Set-Cookie': 'private' } });
    } }), error => {
      assert.deepEqual(errorReport(error), { event: 'content-source-error', errorCode: 'SOURCE_BLOCKED',
        diagnostic: 'HTTP_' + status, retryAfterSeconds: 27000 });
      return true;
    });
    assert.equal(calls, 1);
  }
});
test('recognizable challenge pages are blocked even with 2xx or retryable HTTP status', async () => {
  for (const status of [200, 202, 503]) {
    await assert.rejects(fetchBytes(source, 2048, async () => new Response('<title>Just a moment...</title>', {
      status, headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Retry-After': '43200' },
    })), { code: 'SOURCE_BLOCKED', diagnostic: 'CHALLENGE_PAGE', retryAfterSeconds: 43200 });
  }
  for (const challenge of [{ 'cf-mitigated': 'challenge' }, { 'x-amzn-waf-action': 'captcha' }]) {
    await assert.rejects(fetchBytes(source, 100, async () => new Response('', { headers: challenge })),
      { code: 'SOURCE_BLOCKED', diagnostic: 'CHALLENGE_HEADER' });
  }
});
test('a redirect is never followed and its explicit cooldown survives', async () => {
  await assert.rejects(fetchBytes(source, 512, async (url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://example.invalid/', 'Retry-After': '65000' } });
  }), { code: 'SOURCE_INVALID', diagnostic: 'HTTP_302', retryAfterSeconds: 65000 });
});
test('provider backoff survives other HTTP failures, dates and 2xx retry instructions', async () => {
  for (const [status, code, diagnostic] of [[404, 'SOURCE_INVALID', 'HTTP_404'], [503, 'SOURCE_UNAVAILABLE', 'HTTP_503'],
    [200, 'SOURCE_UNAVAILABLE', 'RETRY_AFTER']]) {
    const until = new Date(Date.now() + 4 * 3600000).toUTCString();
    await assert.rejects(fetchBytes(source, 32, async () => new Response('private', { status, headers: { 'Retry-After': until } })), error => {
      assert.equal(error.code, code);
      assert.equal(error.diagnostic, diagnostic);
      assert.ok(error.retryAfterSeconds >= Math.ceil((Date.parse(until) - Date.now()) / 1000));
      return true;
    });
  }
});
test('invalid source structures emit stage-specific codes without revealing source text or URLs', async () => {
  for (const [body, diagnostic] of [
    ['<html>private provider error</html>', 'MODEL_MISSING'],
    ['blapp.models.set([private]);', 'MODEL_JSON'],
    [html({ listSeries: [series({ strSlug: 'private?' })] }), 'ROUND_INVALID'],
    [html(models([project({ strSubmissionName: '' })])), 'FINALIST_INVALID'],
  ]) {
    await assert.rejects(buildSnapshot({ transport: async () => response(body) }), error => {
      const report = errorReport(error);
      assert.equal(report.errorCode, 'SOURCE_INVALID');
      assert.equal(report.diagnostic, diagnostic);
      assert.match(report.diagnostic, /^[A-Z][A-Z0-9_]{1,39}$/);
      assert.doesNotMatch(JSON.stringify(report), /private|http:|https:|bricklink/i);
      return true;
    });
  }
  assert.equal(errorReport(new Error('private')).diagnostic, 'UNEXPECTED_ERROR');
});
