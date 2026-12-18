#!/usr/bin/env node
// Check what a site visitor receives, including the funding data embedded in the app.
const { readFileSync } = require('node:fs');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: sleep } = require('node:timers/promises');
const SITE = 'https://jbh-mine.github.io/lego-finder/';
const json = file => JSON.parse(readFileSync(file, 'utf8'));
async function download(path) {
  const url = new URL(path, SITE);
  if (!url.href.startsWith(SITE)) throw new Error('Unexpected site');
  url.searchParams.set('verify', Date.now());
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('Not published');
  return response.text();
}
function expectedFiles() {
  return {
    status: json('public/data/content-updates.json'), catalog: json('public/data/catalog/manifest.json'),
    sets: readFileSync('public/data/catalog/sets.json', 'utf8').trim(),
    funding: json('src/data/bdpUpcoming.json'), images: json('src/data/fundingImages.json'),
  };
}
async function verify(expected, get = download) {
  const { status, catalog, sets, funding, images } = expected;
  const remote = JSON.parse(await get('data/content-updates.json'));
  if (!isDeepStrictEqual(remote, status)) throw new Error('Status mismatch');
  const manifest = JSON.parse(await get('data/catalog/manifest.json'));
  if (!isDeepStrictEqual(manifest, catalog) || manifest.counts.sets !== status.sources.catalog.itemCount ||
      manifest.generatedAt !== status.sources.catalog.dataUpdatedAt) throw new Error('Catalog mismatch');
  const html = await get('index.html');
  const script = html.match(/src="(\/lego-finder\/static\/js\/main\.[a-f0-9]+\.js)"/)?.[1];
  if (!script) throw new Error('No application bundle');
  const [bundle, rows] = await Promise.all([get(script), get('data/catalog/sets.json?v=' + encodeURIComponent(manifest.generatedAt))]);
  if (rows.trim() !== sets || JSON.parse(rows).length !== manifest.counts.sets) throw new Error('Set list mismatch');
  const version = funding.meta.retrievedAt;
  if (version !== status.sources.funding.dataUpdatedAt || !bundle.includes(version) ||
      funding.upcoming.length !== status.sources.funding.itemCount ||
      !funding.upcoming.every(({ id }) => bundle.includes(id) &&
        images.projects[id]?.images.length > 0 && images.projects[id].images.every(image => bundle.includes(image.path)))) {
    throw new Error('Funding bundle mismatch');
  }
  return { event: 'content-publication-verified', sets: manifest.counts.sets, finalists: funding.upcoming.length,
    catalogRun: status.sources.catalog.lastScheduledRunId ?? null, fundingRun: status.sources.funding.lastScheduledRunId ?? null,
    catalogRecoveryRun: status.sources.catalog.lastRecoveryRunId ?? null, fundingRecoveryRun: status.sources.funding.lastRecoveryRunId ?? null };
}
async function main() {
  const expected = expectedFiles();
  const attempts = process.argv.includes('--wait') ? 13 : 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      console.log(JSON.stringify(await verify(expected)));
      return;
    } catch {
      if (attempt === attempts) throw new Error('Publication not verified');
      await sleep(15000);
    }
  }
}
if (require.main === module) main().catch(() => {
  console.error('Published content is unavailable or differs from the validated snapshot.');
  process.exitCode = 1;
});
module.exports = { verify };
