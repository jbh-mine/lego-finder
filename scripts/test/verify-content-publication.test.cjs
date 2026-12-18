const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verify } = require('../verify-content-publication.cjs');

function fixture() {
  const status = { sources: { catalog: { itemCount: 1, dataUpdatedAt: 'v1', lastScheduledRunId: '100' },
    funding: { itemCount: 1, dataUpdatedAt: 'v2', lastScheduledRunId: '101' } } };
  const catalog = { generatedAt: 'v1', counts: { sets: 1 } };
  const sets = '[[1]]';
  const funding = { meta: { retrievedAt: 'v2' }, upcoming: [{ id: 'bdp-one' }] };
  const images = { projects: { 'bdp-one': { images: [{ path: 'one.jpg' }] } } };
  const files = {
    'data/content-updates.json': JSON.stringify(status), 'data/catalog/manifest.json': JSON.stringify(catalog),
    'data/catalog/sets.json?v=v1': sets, 'index.html': '<script src="/lego-finder/static/js/main.abc.js"></script>',
    '/lego-finder/static/js/main.abc.js': 'v2 bdp-one one.jpg',
  };
  return { expected: { status, catalog, sets, funding, images }, files, get: async name => files[name] };
}
test('publication check requires actual catalog rows and the live funding bundle', async () => {
  const { expected, get } = fixture();
  const proof = await verify(expected, get);
  assert.equal(proof.catalogRun, '100');
  assert.equal(proof.fundingRun, '101');
});
test('a current status file alone cannot mask stale catalog or funding data', async () => {
  for (const [key, stale] of Object.entries({
    'data/catalog/sets.json?v=v1': '[[2]]', '/lego-finder/static/js/main.abc.js': 'old bdp-one one.jpg',
    'data/content-updates.json': '{}', 'data/catalog/manifest.json': '{}',
    'index.html': '<script src="https://example.org/main.abc.js"></script>',
  })) {
    const { expected, files, get } = fixture();
    files[key] = stale;
    await assert.rejects(verify(expected, get));
  }
});
