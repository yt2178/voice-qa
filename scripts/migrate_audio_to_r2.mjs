#!/usr/bin/env node
/** KV audio:* -> R2 (idempotent). Usage: CF_TOKEN=.. ACCOUNT=.. KV_NS=.. R2_BUCKET=.. node scripts/migrate_audio_to_r2.mjs [--apply] */
const ACC=process.env.ACCOUNT, TOK=process.env.CF_TOKEN, NS=process.env.KV_NS, BUCKET=process.env.R2_BUCKET;
const APPLY=process.argv.includes("--apply");
const H={Authorization:`Bearer ${TOK}`};
const keys=await (await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/storage/kv/namespaces/${NS}/keys?limit=1000`,{headers:H})).json();
const audio=(keys.result||[]).map(k=>k.name).filter(k=>k.startsWith("audio:"));
let ok=0,skip=0,fail=0,bytes=0;const errors=[];
for(const k of audio){
  const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/storage/kv/namespaces/${NS}/values/${encodeURIComponent(k)}`,{headers:H});
  if(!r.ok){fail++;errors.push([k,r.status]);continue;}
  const buf=await r.arrayBuffer();
  if(buf.byteLength<1000){skip++;continue;}
  bytes+=buf.byteLength;
  if(!APPLY){ok++;continue;}
  const p=await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/r2/buckets/${BUCKET}/objects/${encodeURIComponent(k)}`,{method:"PUT",headers:{...H,"Content-Type":"audio/wav"},body:buf});
  if(p.ok)ok++;else{fail++;errors.push([k,p.status]);}
}
console.log(JSON.stringify({mode:APPLY?"APPLY":"DRY-RUN",found:audio.length,ok,skip,fail,mb:+(bytes/1048576).toFixed(2),errors:errors.slice(0,5)},null,2));
