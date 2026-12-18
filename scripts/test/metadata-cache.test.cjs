const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

test('metadata requests prefer live responses, then fall back offline', async () => {
  const origin = 'https://example.test';
  const listeners = {}, stored = new Map();
  let online = true;
  const cache = {
    put: async (request, response) => stored.set(request.url, response),
    match: async request => stored.get(request.url)?.clone(),
  };
  vm.runInNewContext(readFileSync(require.resolve('../../public/sw.js'), 'utf8'), {
    URL, Response,
    self: { location: { origin }, addEventListener(name, handler) { listeners[name] = handler; } },
    caches: { open: async () => cache, match: cache.match },
    fetch: async () => { if (!online) throw new Error('offline'); return new Response('new'); },
  });
  for (const resource of ['catalog/manifest.json', 'content-updates.json']) {
    const request = new Request(origin + '/lego-finder/data/' + resource);
    const get = async () => {
      const waiting = [];
      let response;
      listeners.fetch({ request, respondWith(p) { response = p; }, waitUntil(p) { waiting.push(p); } });
      const body = await (await response).text();
      await Promise.all(waiting);
      return body;
    };
    await cache.put(request, new Response('old'));
    online = true;
    assert.equal(await get(), 'new');
    online = false;
    assert.equal(await get(), 'new');
  }
});
