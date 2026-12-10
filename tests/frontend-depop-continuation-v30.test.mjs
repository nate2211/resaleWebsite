import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const dir=mkdtempSync(join(tmpdir(),'rml-v30-'));
const result=spawnSync(process.platform==='win32'?'tsc.cmd':'tsc',['--target','ES2022','--module','commonjs','--moduleResolution','node','--lib','ES2022,DOM,DOM.Iterable','--strict','--rootDir','app','--outDir',dir,'app/lib/frontend-marketplaces.ts','app/api/listings/route.ts'],{encoding:'utf8',shell:process.platform==='win32'});
assert.equal(result.status,0,result.stdout||result.stderr);
writeFileSync(join(dir,'package.json'),' {"type":"commonjs"}');
const require=createRequire(import.meta.url);
const {parseDepopSearchState}=require(join(dir,'lib/marketplace-source-parsers.js'));
const {searchMarketplaceFrontend}=require(join(dir,'lib/frontend-marketplaces.js'));
const {listingIdentity,browseMarketStreams,newBrowseStreams,newListingKeys,browseResultWindow}=require(join(dir,'lib/market-browse.js'));
const object=(n)=>({slug:`fixture-supreme-tshirt-${String(n).padStart(4,'0')}`,description:'Supreme t-shirt\nExample',brand_name:'Supreme',active_status:'active',status:'STATUS_ONSALE',sizes:[{name:'M'}],preview:{formats:{P0:{url:`https://media-photos.depop.com/r1/${n}/P0.jpg`}}},pricing:{display_price:{headline_price:{amount:'25.00',currency:'USD'},strikethrough_price:{amount:'50.00'}}},attributes:{product_type:'tshirts',condition:'good'}});
const firstObjects=Array.from({length:24},(_,i)=>object(i+1));
const envelope={state:{queries:[{state:{data:{pages:[{data:{meta:{total_count:1000},page_info:{has_more:true,last:'opaque-token'},objects:firstObjects}}],pageParams:[':']}}}]}};
const flight=`<html><script>self.__next_f.push([1,${JSON.stringify('2a:'+JSON.stringify(envelope)+'\n')}])</script></html>`;
const source='https://www.depop.com/search/?q=Supreme&page=1';
test('structured React flight extracts real card fields and cursor',()=>{
 const parsed=parseDepopSearchState(flight);
 assert.equal(parsed.records.length,24); assert.equal(parsed.nextCursor,'opaque-token'); assert.equal(parsed.hasMore,true); assert.equal(parsed.totalResults,1000); assert.equal(parsed.records[0].price,25); assert.equal(parsed.records[0].size,'M');
});
const route=require(join(dir,'api/listings/route.js'));
const fetchPage=(query,page,seen,cursor)=>searchMarketplaceFrontend({marketplace:'Depop',query,page,seenIdentities:seen,cursor});
const headers={'content-type':'application/json','x-rml-final-url':source};
const payload=(start,count,price,next)=>({data:{meta:{total_count:1000},page_info:{has_more:next!==null,last:next},objects:Array.from({length:count},(_,i)=>{const o=object(start+i);o.pricing.display_price.headline_price.amount=String(price);return o;})}});
const apiPayload=(start,count,next)=>({items:Array.from({length:count},(_,i)=>{const o=object(start+i);return {url:`https://www.depop.com/products/${o.slug}/`,description:o.description,brand:'Supreme',price:25,currency:'USD',size:'M',image:o.preview.formats.P0.url,status:'STATUS_ONSALE',sold:false};}),next_cursor:next,total:1000});
test('free path: initial page, repeated ignored filter, new price-search cards, next round and retry',async()=>{
 const oldFetch=globalThis.fetch, oldWindow=globalThis.window;let fail=false;const requests=[];
 try {
  globalThis.window={setTimeout,clearTimeout};
  globalThis.fetch=async(input)=>{const u=new URL(input,'https://example.test');const src=new URL(u.searchParams.get('source'));requests.push([u.searchParams.get('rml_depop'),src.searchParams.get('priceMin')]);if(u.searchParams.get('rml_depop')==='start')return new Response(flight,{headers:{...headers,'content-type':'text/html'}});if(fail)return new Response(JSON.stringify({error:'Temporary upstream failure'}),{status:502});const min=src.searchParams.get('priceMin');const body=min==='0'?payload(1,24,25,'repeat'):min==='15'?payload(25,24,20,'more'):payload(49,24,30,'more');return new Response(JSON.stringify(body),{headers});};
  const one=await browseMarketStreams(newBrowseStreams(['Supreme']),'quick',fetchPage);assert.equal(one.listings.length,24);assert.equal(one.streams[0].cursor,'discovery:0');
  const two=await browseMarketStreams(one.streams,'quick',fetchPage);assert.equal(two.listings.length,24,JSON.stringify(two.pages));assert.equal(two.hasMore,true);assert.equal(two.streams[0].nextPage,2);assert.deepEqual(requests,[['start',null],['discovery','0'],['discovery','15']]);
  const after=[...one.listings,...two.listings];const keys=newListingKeys(one.listings,after);assert.deepEqual(browseResultWindow(after,keys,'latest',96).cards,two.listings);
  fail=true;const failed=await browseMarketStreams(two.streams,'quick',fetchPage);assert.equal(failed.hasMore,true);assert.equal(failed.streams[0].nextPage,2);assert.equal(failed.streams[0].cursor,'discovery:2');
  fail=false;const three=await browseMarketStreams(failed.streams,'quick',fetchPage);assert.equal(three.listings.length,24);assert.equal(new Set([...after,...three.listings].map(listingIdentity)).size,72);
 }finally{globalThis.fetch=oldFetch;globalThis.window=oldWindow;}
});
test('authorized server feed: exact cursor passes through relay, no extension, final page explicit',async()=>{
 const oldFetch=globalThis.fetch,oldWindow=globalThis.window,oldKey=process.env.RML_DEPOP_AUTHORIZED_API_KEY;const calls=[];
 try{
  process.env.RML_DEPOP_AUTHORIZED_API_KEY='test-secret';globalThis.window={setTimeout,clearTimeout};
  globalThis.fetch=async(input,init)=>{const u=new URL(String(input),'https://example.test');if(u.origin==='https://example.test')return route.GET(new Request(u,init));assert.equal(u.origin,'https://api.api.sh');assert.equal(init.headers['x-api-key'],'test-secret');const cursor=u.searchParams.get('cursor');calls.push(cursor);return Response.json(cursor==='cursor-2'?apiPayload(25,24,'cursor-3'):cursor==='cursor-3'?apiPayload(49,24,null):apiPayload(1,24,'cursor-2'));};
  const one=await browseMarketStreams(newBrowseStreams(['Supreme']),'quick',fetchPage);assert.equal(one.listings.length,24,JSON.stringify(one.pages));assert.equal(one.streams[0].cursor,'provider:cursor-2');
  const two=await browseMarketStreams(one.streams,'quick',fetchPage);assert.equal(two.listings.length,24);assert.equal(two.hasMore,true);assert.equal(two.streams[0].cursor,'provider:cursor-3');
  const three=await browseMarketStreams(two.streams,'quick',fetchPage);assert.equal(three.listings.length,24);assert.equal(three.hasMore,false);assert.deepEqual(calls,[null,'cursor-2','cursor-3']);
 }finally{globalThis.fetch=oldFetch;globalThis.window=oldWindow;if(oldKey===undefined)delete process.env.RML_DEPOP_AUTHORIZED_API_KEY;else process.env.RML_DEPOP_AUTHORIZED_API_KEY=oldKey;}
});
test('duplicate-only provider page keeps button available while advancing opaque cursor',async()=>{
 const oldFetch=globalThis.fetch,oldWindow=globalThis.window;
 try{globalThis.window={setTimeout,clearTimeout};let calls=0;globalThis.fetch=async()=>new Response(JSON.stringify(calls++===0?apiPayload(1,24,'a'):calls===2?apiPayload(1,24,'b'):apiPayload(25,24,null)),{headers:{...headers,'x-rml-recovery-transport':'depop-authorized-feed'}});const one=await browseMarketStreams(newBrowseStreams(['Supreme']),'quick',fetchPage);const two=await browseMarketStreams(one.streams,'quick',fetchPage);assert.equal(two.listings.length,0);assert.equal(two.hasMore,true);assert.equal(two.streams[0].nextPage,1);assert.equal(two.streams[0].cursor,'provider:b');const three=await browseMarketStreams(two.streams,'quick',fetchPage);assert.equal(three.listings.length,24);assert.equal(three.hasMore,false);}finally{globalThis.fetch=oldFetch;globalThis.window=oldWindow;}
});
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));
