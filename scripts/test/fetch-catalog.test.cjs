const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { csvRows, download, buildCatalog, publishBuild } = require('../fetch-catalog');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lego-catalog-test-'));
  t.after(() => {
    if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('lego-catalog-test-')) throw Error('Unsafe test directory');
    fs.rmSync(root, { recursive: true, force: true });
  });
  const cacheDir = path.join(root, 'cache'), outputDir = path.join(root, 'public', 'catalog');
  fs.mkdirSync(cacheDir);
  const files = {
    sets: 'set_num,name,year,theme_id,num_parts,img_url\n10001-1,Example set,2026,1,2,https://cdn.rebrickable.com/media/sets/10001-1.jpg\n10002-1,Announced next year,2027,1,0,\n',
    themes: 'id,name,parent_id\n1,Example Theme,\n',
    parts: 'part_num,name,part_cat_id,part_material\n3001,Brick,1,Plastic\n',
    colors: 'id,name,rgb,is_trans\n0,Black,000000,False\n',
    part_categories: 'id,name\n1,Bricks\n',
    minifigs: 'fig_num,name,num_parts,img_url\nfig-1,Figure,1,\n',
    inventories: 'id,version,set_num\n1,1,10001-1\n2,2,10001-1\n3,1,fig-1\n',
    inventory_minifigs: 'inventory_id,fig_num,quantity\n2,fig-1,1\n',
    inventory_parts: 'inventory_id,part_num,color_id,quantity,is_spare,img_url\n1,3001,0,99,False,\n2,3001,0,2,False,https://cdn.rebrickable.com/media/parts/test.jpg\n3,3001,0,1,False,\n',
    elements: 'element_id,part_num,color_id\n1234,3001,0\n',
  };
  const put = (name, text) => fs.writeFileSync(path.join(cacheDir, name + '.csv.gz'), zlib.gzipSync(text));
  Object.entries(files).forEach(([name, text]) => put(name, text));
  return { root, cacheDir, outputDir, files, put, now: () => new Date('2026-12-18T10:00:00Z') };
}
function snapshot(directory) {
  const output = {};
  function walk(dir) { for (const name of fs.readdirSync(dir)) { const file = path.join(dir,name); if (fs.statSync(file).isDirectory()) walk(file); else output[path.relative(directory,file)] = fs.readFileSync(file,'utf8'); } }
  walk(directory); return output;
}
function requestFor({ body, status = 200, headers = {}, error = false, never = false }) {
  return (_url, _options, callback) => {
    const req = new EventEmitter(); req.destroy = () => {};
    process.nextTick(() => {
      if (error) { req.emit('error', new Error('private network details')); return; }
      if (never) return;
      const response = new PassThrough(); response.statusCode = status; response.headers = headers;
      callback(response); response.end(body || '');
    });
    return req;
  };
}
test('strict CSV handles BOM, embedded newlines/quotes and rejects malformed or duplicate columns', t => {
  assert.deepEqual([...csvRows('\ufeffa,b\r\n"one, two","a\n""b"""\r\n')], [['a','b'],['one, two','a\n"b"']]);
  for (const text of ['a,b\na"b,c', 'a,b\n"a"wrong,b', 'a,b\n"unterminated,b']) assert.throws(() => [...csvRows(text)]);
  const f = fixture(t); f.put('themes','id,name,id\n1,Theme,1\n');
  assert.throws(() => buildCatalog(f), /expected CSV columns/);
});
test('complete generation preserves exact variants/latest inventory and includes future catalog years', t => {
  const f = fixture(t), result = buildCatalog(f);
  assert.equal(result.changed,true); assert.deepEqual(result.manifest.years,[2027,2026]);
  assert.equal(result.manifest.counts.sets,2); assert.equal(result.manifest.counts.inventoryRows,2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.outputDir,'sets.json')))[1][2],2027);
  assert.equal(result.manifest.generatedAt,'2026-12-18T10:00:00.000Z');
});
test('unchanged sources produce identical output and stable generation timestamp', t => {
  const f = fixture(t), before = buildCatalog(f), data = snapshot(f.outputDir);
  const after = buildCatalog({...f, now:()=>new Date('2026-12-19T10:00:00Z')});
  assert.equal(after.changed,false); assert.equal(after.manifest.generatedAt,before.manifest.generatedAt);
  assert.deepEqual(snapshot(f.outputDir),data);
});
test('malformed/truncated source fails before publishing any new catalog file', t => {
  const f = fixture(t); buildCatalog(f); const before = snapshot(f.outputDir);
  f.put('inventory_parts',f.files.inventory_parts+'2,3001\n');
  assert.throws(()=>buildCatalog(f),/malformed CSV record/); assert.deepEqual(snapshot(f.outputDir),before);
  assert.deepEqual(fs.readdirSync(f.cacheDir).filter(x=>x.startsWith('catalog-')),[]);
});
test('duplicate/missing set or theme records never replace a valid catalog', t => {
  const f = fixture(t); buildCatalog(f); const before = snapshot(f.outputDir);
  f.put('sets', f.files.sets + f.files.sets.split('\n')[1]+'\n');
  assert.throws(()=>buildCatalog(f),/duplicate/);
  f.put('sets', f.files.sets.replace(',2026,1,',',2026,99,'));
  assert.throws(()=>buildCatalog(f),/unknown theme/); assert.deepEqual(snapshot(f.outputDir),before);
});
test('failed directory replacement restores previous complete snapshot', t => {
  const f = fixture(t); buildCatalog(f); const before=snapshot(f.outputDir);
  const stage=fs.mkdtempSync(path.join(f.cacheDir,'catalog-build-')); fs.writeFileSync(path.join(stage,'manifest.json'),'new');
  let calls=0;
  assert.throws(()=>publishBuild(stage,f.outputDir,f.cacheDir,{...fs,renameSync:(from,to)=>{if(++calls===2)throw Error('simulated replace failure');fs.renameSync(from,to);}}),/replace failure/);
  assert.equal(calls,3); assert.deepEqual(snapshot(f.outputDir),before);
});
test('download validates complete gzip then atomically replaces cached source', async t => {
  const f=fixture(t), body=zlib.gzipSync(f.files.sets);
  const source=await download('sets',{cacheDir:f.cacheDir,request:requestFor({body,headers:{'last-modified':'Thu, 17 Dec 2026 07:12:04 GMT'}})});
  assert.match(source.sha256,/^[a-f0-9]{64}$/); assert.equal(source.lastModified,'Thu, 17 Dec 2026 07:12:04 GMT');
  assert.deepEqual(fs.readFileSync(path.join(f.cacheDir,'sets.csv.gz')),body);
});
test('invalid/oversize gzip does not poison existing cache', async t => {
  const f=fixture(t), file=path.join(f.cacheDir,'sets.csv.gz'), before=fs.readFileSync(file);
  for(const options of [{body:'bad-gzip'},{body:zlib.gzipSync(f.files.sets),headers:{'content-length':'9999'},maxBytes:10},{body:zlib.gzipSync(f.files.sets),maxBytes:10}]) {
    await assert.rejects(download('sets',{cacheDir:f.cacheDir,...options,request:requestFor(options)}));
    assert.deepEqual(fs.readFileSync(file),before);
  }
});
test('network/429/5xx/timeout failures are retryable while forbidden sources fail closed', async t => {
  const f=fixture(t);
  for (const [options,code] of [[{error:true},'SOURCE_UNAVAILABLE'],[{status:503},'SOURCE_UNAVAILABLE'],[{status:429},'SOURCE_UNAVAILABLE'],[{status:403},'SOURCE_BLOCKED'],[{never:true},'TIMEOUT']]) {
    await assert.rejects(download('sets',{cacheDir:f.cacheDir,timeoutMs:20,request:requestFor(options)}),error=>error.errorCode===code);
  }
});
test('empty required inventories never erase valid published detail shards', t => {
  const f=fixture(t); buildCatalog(f); const before=snapshot(f.outputDir);
  f.put('inventory_parts', f.files.inventory_parts.split('\n')[0]+'\n');
  assert.throws(()=>buildCatalog(f),/empty official CSV/);
  assert.deepEqual(snapshot(f.outputDir),before);
});
