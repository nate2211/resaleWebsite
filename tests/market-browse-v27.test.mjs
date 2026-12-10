import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const dir = mkdtempSync(join(tmpdir(), 'rml-browse-'));
const compiler = spawnSync(process.platform === 'win32' ? 'tsc.cmd' : 'tsc', ['--target','ES2022','--module','commonjs','--moduleResolution','node','--lib','ES2022,DOM,DOM.Iterable','--strict','--rootDir','app','--outDir',dir,'app/lib/market-browse.ts','app/lib/apparel.ts'], {encoding:'utf8',shell:process.platform==='win32'});
assert.equal(compiler.status,0,compiler.stdout || compiler.stderr);
writeFileSync(join(dir,'package.json'),' {"type":"commonjs"}');
const {planBrowseQueries, newBrowseStreams, browseMarketStreams, uniqueBrowseListings, newListingKeys, browseResultWindow} = createRequire(import.meta.url)(join(dir,'lib/market-browse.js'));
const {inferApparelType} = createRequire(import.meta.url)(join(dir,'lib/apparel.js'));
const item=(n,q='a')=>({marketplace:'Mercari Japan',title:'Supreme T-shirt',price:20,image:'https://example.com/p.jpg',url:`https://zenmarket.jp/mercariproduct.aspx?itemCode=m${n}&q=${q}`});
const page=(listings,hasMore=true,status='live')=>({listings,hasMore,status,message:'fixture',sourceUrl:'https://zenmarket.jp/'});
test('Japanese query variants retain brand and article, with no duplicate category',()=>{
 assert.deepEqual(planBrowseQueries('Mercari Japan','Supreme tee','T-Shirts','smart'),['Supreme tee','シュプリーム Tシャツ']);
 assert.equal(inferApparelType('シュプリーム Tシャツ'),'T-Shirts');
 assert.equal(planBrowseQueries('Depop','BAPE','All clothing','quick').length,1);
});
test('independent cursors, deduplication and multiple pages',async()=>{
 const calls=[]; const streams=newBrowseStreams(['a','b']);
 const run=await browseMarketStreams(streams,'smart',async(q,p)=>{calls.push([q,p]); return page([item(p,q), item(p+2,q)],q==='a');});
 assert.deepEqual(calls,[['a',0],['b',0],['a',1]]);
 assert.equal(run.listings.length,4); assert.equal(run.streams[0].nextPage,2); assert.equal(run.streams[1].done,true);
 assert.equal(uniqueBrowseListings([item(1,'a'),item(1,'b'),{...item(1),url:'https://jp.mercari.com/item/m1'}]).length,1);
});
test('repeated pages pause after two repeats, transient failure retries same page next round',async()=>{
 const a=await browseMarketStreams(newBrowseStreams(['a']),'deep',async()=>page([item(1)])); assert.equal(a.streams[0].done,false); assert.equal(a.streams[0].paused,true); assert.equal(a.hasMore,true);
 const b=await browseMarketStreams(newBrowseStreams(['a']),'smart',async()=>page([],false,'unavailable'));assert.equal(b.attempted,1);assert.equal(b.streams[0].nextPage,0);assert.equal(b.hasMore,true);
 const c=await browseMarketStreams(b.streams,'smart',async()=>page([item(1)],false));assert.equal(c.listings.length,1);assert.equal(c.hasMore,false);
});
test('aborted search cannot schedule another page',async()=>{ const ctrl=new AbortController(); let calls=0; await assert.rejects(browseMarketStreams(newBrowseStreams(['a']),'deep',async()=>{calls++;ctrl.abort();return page([item(1)]);},ctrl.signal),{name:'AbortError'});assert.equal(calls,1); });
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));

// V28 regression: the accumulated grid used to render only its first 96 cards.
test('new round appears immediately beyond the original 96-card render window', () => {
 const before = Array.from({length: 150}, (_, i) => item(i));
 const appended = Array.from({length: 110}, (_, i) => item(150 + i));
 const after = uniqueBrowseListings([...before, ...appended, item(3, 'duplicate')]);
 const latest = newListingKeys(before, after);
 assert.equal(latest.length, 110);
 const next = browseResultWindow(after, latest, 'latest', 96);
 assert.equal(next.total, 110);
 assert.deepEqual(next.cards, appended.slice(0,96));
 assert.deepEqual(browseResultWindow(after, latest, 'latest', 192).cards, appended);
 assert.deepEqual(browseResultWindow(after, latest, 'all', 96).cards, before.slice(0,96));
});
test('sorting, filters and duplicates cannot be confused with newly loaded items', () => {
 const previous = [item(1), item(2)];
 const after = [item(1,'other'), item(2), item(3), item(4)];
 const keys = newListingKeys(previous, after);
 assert.equal(keys.length, 2);
 const filtered = [after[3], after[0]];
 const view = browseResultWindow(filtered, keys, 'latest', 96);
 assert.deepEqual(view.cards, [after[3]]);
 assert.equal(keys.length - view.latest.length, 1);
 assert.deepEqual(newListingKeys(after, after), []);
 assert.equal(browseResultWindow(after, [], 'all', 96).cards.length, 4);
});
test('later page adapter receives prior stable listing identities', async () => {
 const observed = [];
 await browseMarketStreams(newBrowseStreams(['a']), 'smart', async (q,p,seen) => {
   observed.push([...seen]); return page([item(p)]);
 });
 assert.deepEqual(observed, [[], ['Mercari Japan:m0']]);
});

test('Depop cursor and retry survive duplicate or unavailable page two', async () => {
 const first = await browseMarketStreams(newBrowseStreams(['a']), 'quick', async () => ({ ...page([item(1)]), nextCursor:'opaque', retryable:true }));
 for (const response of [page([],false,'unavailable'), {...page([item(1)]), retryable:true}]) {
  const retry = await browseMarketStreams(first.streams, 'quick', async (q,p,seen,cursor) => { assert.equal(p,1); assert.equal(cursor,'opaque'); return response; });
  assert.equal(retry.hasMore,true); assert.equal(retry.streams[0].nextPage,1); assert.equal(retry.listings.length,0);
  const recovered = await browseMarketStreams(retry.streams,'quick',async () => ({...page([item(2)]),retryable:true}));
  assert.equal(recovered.listings.length,1); assert.equal(recovered.streams[0].nextPage,2); assert.equal(recovered.hasMore,true);
 }
});

// V34 direct Mercari: preserve the next-page action after the former 600-card cap.
test('Mercari limits permit page 6 after 600 results and preserve new-card visibility',async()=>{
 let streams=newBrowseStreams(['raf simons T-shirt']),all=[];
 for(let i=0;i<7;i++){const r=await browseMarketStreams(streams,'quick',async(q,p,seen)=>({...page(Array.from({length:120},(_,j)=>({...item(p*120+j),url:`https://jp.mercari.com/item/m${10000000000+p*120+j}`}))),nextCursor:`page:${p+2}`,retryable:true}),undefined,{maxPages:90,maxSeen:10800});assert.equal(r.listings.length,120);assert.equal(r.hasMore,true);assert.equal(newListingKeys(all,[...all,...r.listings]).length,120);all.push(...r.listings);streams=r.streams;}
 assert.equal(all.length,840);assert.equal(streams[0].nextPage,7);
});
