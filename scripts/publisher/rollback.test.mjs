import assert from 'node:assert/strict';
import {it} from 'node:test';
import {capturePrevious,indexAssets} from './rollback.mjs';
it('captures only Pages assets, not source-owned external font services or injected Insights',()=>{
 const html='<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Newsreader&display=swap" rel="stylesheet"><link rel="stylesheet" href="/journal.css"><script type="module" src="/assets/index-journal-abcdef123456.js"></script><script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/v1"></script>';
 assert.deepEqual(indexAssets(html),['/assets/index-journal-abcdef123456.js','/journal.css']);
 assert.throws(()=>indexAssets(html+'<script src="https://untrusted.example/code.js"></script>'),/same-origin/);
 assert.throws(()=>indexAssets(html+'<script src="https://fonts.googleapis.com/css2"></script>'),/same-origin/);
});
const previous={id:'11111111-1111-4111-8111-111111111111',url:'https://0123456789.mdbase-journal.pages.dev',environment:'production'};
const snapshotSite=({delay=()=>0,fail}={})=>{
 const load={active:0,peak:0};
 const files=new Map([['/','<script src="/app.js"></script>'],['/.well-known/mdbase-app.json','{}'],['/mdbase-shell-sw.js',''],['/mdbase-shell-runtime.js','']]);
 files.set('/app.js',Array.from({length:40},(_,i)=>`"/chunks/c${i}.js"`).join(','));
 for(let i=0;i<40;i++)files.set(`/chunks/c${i}.js`,i===0?'"/fonts/deep.woff2"':'');
 files.set('/fonts/deep.woff2','font');
 const fetchImpl=async(url)=>{
  const {hostname,pathname}=new URL(url);
  if(hostname==='api.cloudflare.com')return Response.json({success:true,result:{name:'mdbase-journal',production_branch:'main',canonical_deployment:previous}});
  load.peak=Math.max(load.peak,++load.active);
  try{
   await new Promise(resolve=>setTimeout(resolve,delay(pathname)));
   if(pathname===fail)return new Response('',{status:503});
   return files.has(pathname)?new Response(files.get(pathname),{headers:{'content-type':pathname==='/'?'text/html':'text/plain'}}):new Response('<!doctype html>',{headers:{'content-type':'text/html'}});
  }finally{load.active--;}
 };
 return {files,load,options:{accountId:'a'.repeat(32),apiToken:'token',fetchImpl}};
};
it('snapshots every referenced file in bounded parallel batches, in the same order whatever the timing',async()=>{
 const plain=snapshotSite(),uneven=snapshotSite({delay:path=>path.length*7%5});
 const a=await capturePrevious(plain.options),b=await capturePrevious(uneven.options);
 assert.deepEqual(a.probes.map(p=>p.path).sort(),[...plain.files.keys()].sort());
 assert.deepEqual(b,a);
 assert.ok(uneven.load.peak>1&&uneven.load.peak<=16,`peak ${uneven.load.peak}`);
});
it('refuses a snapshot when a required file cannot be read',async()=>{
 await assert.rejects(capturePrevious(snapshotSite({fail:'/mdbase-shell-sw.js'}).options),/bytes unavailable/);
});
