import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const dir=mkdtempSync(join(tmpdir(),'rml-image-v39-'));
const result=spawnSync(process.platform==='win32'?'tsc.cmd':'tsc',['--target','ES2022','--module','commonjs','--lib','ES2022,DOM','--strict','--rootDir','app','--outDir',dir,'app/lib/listing-images.ts','app/api/image-proxy/route.ts'],{encoding:'utf8',shell:process.platform==='win32'});
assert.equal(result.status,0,result.stdout||result.stderr);
writeFileSync(join(dir,'package.json'),'{"type":"commonjs"}');
const require=createRequire(import.meta.url);
const {listingImageCandidates}=require(join(dir,'lib/listing-images.js'));
const {GET}=require(join(dir,'api/image-proxy/route.js'));
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));
const image='https://img.fril.jp/img/841313910/l/2900239709.jpg?width=800&x=1';
const fallback='/listing-placeholder.svg';
const req=url=>new Request(`https://resalemasterlab.cloud-cord.com/api/image-proxy?url=${encodeURIComponent(url)}`);
test('Rakuma image keeps original URL and retries exactly once through existing same-origin relay',()=>{
 assert.deepEqual(listingImageCandidates(image,'Rakuten Rakuma'),[image,`/api/image-proxy?url=${encodeURIComponent(image)}`,fallback]);
 assert.deepEqual(listingImageCandidates(image,'Depop'),[image,fallback]);
 assert.deepEqual(listingImageCandidates('https://img.fril.jp.evil.test/photo.jpg','Rakuten Rakuma'),['https://img.fril.jp.evil.test/photo.jpg',fallback]);
 assert.deepEqual(listingImageCandidates('javascript:alert(1)','Rakuten Rakuma'),[fallback]);
 assert.deepEqual(listingImageCandidates(fallback,'Rakuten Rakuma'),[fallback]);
});
test('relay validates host, content and response size, does not follow access denials',async()=>{
 const original=globalThis.fetch;let calls=0;
 try {
 globalThis.fetch=async(url,init)=>{calls++;assert.equal(String(url),image);assert.equal(init.redirect,'manual');return new Response(new Uint8Array([255,216,255,217]),{headers:{'content-type':'image/jpeg'}});};
 assert.equal((await GET(req('https://img.fril.jp.evil.test/x'))).status,400);assert.equal(calls,0);
 const good=await GET(req(image));assert.equal(good.status,200);assert.equal(good.headers.get('content-type'),'image/jpeg');assert.equal((await good.arrayBuffer()).byteLength,4);
 globalThis.fetch=async()=>new Response('<svg/>',{headers:{'content-type':'image/svg+xml'}});assert.equal((await GET(req(image))).status,415);
 globalThis.fetch=async()=>new Response(new Uint8Array(4_500_001),{headers:{'content-type':'image/jpeg'}});assert.equal((await GET(req(image))).status,413);
 globalThis.fetch=async()=>new Response('Forbidden',{status:403});assert.equal((await GET(req(image))).status,502);
 } finally {globalThis.fetch=original;}
});
test('large portrait card styling is responsive and product image retries are finite',()=>{
 const css=readFileSync(new URL('../app/globals.css',import.meta.url),'utf8').split('/* V39:')[1];
 assert.match(css,/220px/);assert.match(css,/aspect-ratio: 4 \/ 5/);assert.match(css,/object-fit: contain/);assert.match(css,/repeat\(2, minmax\(0, 1fr\)\)/);assert.match(css,/max-width: 350px/);
 const page=readFileSync(new URL('../app/page.tsx',import.meta.url),'utf8');assert.match(page,/Math.min\(current \+ 1, candidates.length - 1\)/);assert.match(page,/key=\{`\$\{listing.id\}:\$\{candidates.join/);
});
