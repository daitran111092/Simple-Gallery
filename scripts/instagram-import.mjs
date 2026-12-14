#!/usr/bin/env node
// Node 22+, ego-browser, and Gallery. Non-JPEG images use Gallery's existing sharp.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const HELP = `Usage: node scripts/instagram-import.mjs <instagram-profile-url|username> <album> [options]

Example:
  node scripts/instagram-import.mjs "https://www.instagram.com/_quynhto_/" "Quynh To"

Options:
  --dir PATH        Work directory (default: OS temp/instagram-import/USERNAME)
  --gallery PATH    Gallery project (default: ~/Projects/Kahn/Gallery)
  --download-only   Collect + download; do not import to S3
  --collect-only    Save the post list only; do not download or import
  --refresh         Refresh the post list/URLs, preserving downloaded files
  --help            Show this help

Requires an Instagram login in ego-browser. If login/verification is needed,
complete it in the browser, then run the same command again.
Re-running resumes the saved snapshot; use --refresh to discover new posts.
Photos in posts/carousels only; excludes videos, Stories, Highlights, tagged posts.
`;

function profile(input) {
  let name = input.replace(/^@/, '');
  if (input.includes('://')) {
    let u;
    try { u = new URL(input); } catch { throw Error('Input must be an Instagram profile URL or username.'); }
    if (u.protocol !== 'https:' || !['instagram.com','www.instagram.com'].includes(u.hostname) || u.port || u.username || u.password)
      throw Error('Input must be an Instagram profile URL or username.');
    const parts = u.pathname.split('/').filter(Boolean);
    if (parts.length !== 1) throw Error('Input must be an Instagram profile URL, not a post or Reel.');
    name = parts[0];
  }
  if (!/^[A-Za-z0-9_][A-Za-z0-9._]{0,29}$/.test(name) || ['p','reel','reels','stories','explore','accounts','direct'].includes(name.toLowerCase()))
    throw Error('Input must be an Instagram profile URL or username.');
  return name.toLowerCase();
}

function options(args) {
  const positional = []; const opts = {};
  for (let i=0;i<args.length;i++) {
    const arg=args[i];
    if (['--dir','--gallery'].includes(arg)) {
      if (!args[i+1] || args[i+1].startsWith('--')) throw Error(`Missing value for ${arg}`);
      opts[arg.slice(2)] = resolve(args[++i]);
    } else if (['--download-only','--collect-only','--refresh'].includes(arg)) opts[arg.slice(2)]=true;
    else if (arg.startsWith('--')) throw Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  if(positional.length!==2 || !positional[1].trim()) throw Error(HELP);
  const username=profile(positional[0]);
  return {...opts, username, album:positional[1], dir:opts.dir || join(tmpdir(),'instagram-import',username), gallery:opts.gallery || join(homedir(),'Projects/Kahn/Gallery')};
}

async function readJSON(path) { return JSON.parse(await fs.readFile(path,'utf8')); }
async function saveJSON(path,value) {
  await fs.writeFile(path+'.tmp', JSON.stringify(value), {mode:0o600});
  await fs.rename(path+'.tmp',path);
}

function child(command,args,{cwd,input,logFile}={}) {
  return new Promise((resolvePromise,reject)=>{
    const proc=spawn(command,args,{cwd,stdio:['pipe','pipe','pipe']});
    const log=logFile ? createWriteStream(logFile,{flags:'a',mode:0o600}) : null;
    const forward=signal=>proc.kill(signal);
    const interrupt=()=>forward('SIGINT'); const terminate=()=>forward('SIGTERM');
    process.on('SIGINT',interrupt); process.on('SIGTERM',terminate);
    proc.stdout.on('data',chunk=>{process.stdout.write(chunk);log?.write(chunk)});
    proc.stderr.on('data',chunk=>{process.stderr.write(chunk);log?.write(chunk)});
    const cleanup=()=>{process.off('SIGINT',interrupt);process.off('SIGTERM',terminate)};
    proc.on('error',err=>{cleanup();log?.end();reject(err)});
    proc.on('close',(code,signal)=>{
      cleanup();
      const done=()=>code===0 ? resolvePromise() : reject(Error(`${command} stopped (${signal || code}). Progress saved; run the same command to resume.`));
      if(log) log.end(done); else done();
    });
    proc.stdin.on('error',()=>{});
    proc.stdin.end(input || '');
  });
}

// Serialized into ego-browser's Node runtime. No cookies/tokens leave that runtime.
async function collect(config) {
  const fs = await import('node:fs/promises');
  const statePath=config.dir+'/state.json';
  const sessionPath=config.dir+'/browser.json';
  const save=async(path,data)=>{
    await fs.writeFile(path+'.tmp',JSON.stringify(data),{mode:0o600});
    await fs.rename(path+'.tmp',path);
  };
  let previous;
  try {previous=JSON.parse(await fs.readFile(sessionPath,'utf8'))} catch(e) {if(e.code!=='ENOENT')throw e}
  const entry=previous ? (await listTaskSpaces()).find(s=>s.id===previous.spaceId) : null;
  if (entry && !['agent','user','agentDelegatedToUser'].includes(entry.ownership))
    throw Error('Browser space is not available. Return control in ego-browser before resuming.');
  const task=!entry ? await taskSpace('Instagram import @'+config.username)
    : entry.ownership==='user' ? await claimTaskSpace(entry.id)
    : entry.ownership==='agentDelegatedToUser' ? await takeOverTaskSpace(entry.id)
    : await taskSpace(entry.id);
  const page=(await task.pages())[0] ?? await task.adopt((await task.tabs())[0].page);
  await save(sessionPath,{spaceId:task.spaceId});
  console.log('Ego task space: '+task.spaceId);
  const pauseForUser=async()=>{
    const state=await page.evaluate(()=>({url:location.href,text:document.body?.innerText || ''}));
    if (/\/accounts\/login|\/challenge\/|\/checkpoint\//.test(state.url) || /confirm (?:it.s|you.re)|enter.*security code|verify.*human/i.test(state.text)) {
      await task.handOff();
      throw Error('LOGIN_REQUIRED: Complete login/verification in ego-browser, then rerun the same command.');
    }
    return state;
  };
  await page.cdp('Network.enable',{maxTotalBufferSize:50000000,maxResourceBufferSize:10000000});
  await page.goto('https://www.instagram.com/'+config.username+'/');
  await page.waitForFunction(()=>document.querySelector('main') || /\/accounts\/login|\/challenge\//.test(location.href),undefined,{timeout:20000});
  console.log(await page.snapshot());
  let body=null;
  let initialConnection=null;
  const findConnection=o=>{
    if(!o || typeof o!=='object')return null;
    if(o.xdt_api__v1__feed__user_timeline_graphql_connection)return o.xdt_api__v1__feed__user_timeline_graphql_connection;
    for(const v of Object.values(o)) {const c=findConnection(v);if(c)return c}
    return null;
  };
  // Observe the website's actual request, including its current query id.
  // We do not hardcode undocumented API ids or persist auth request bodies.
  const pending=new Set();
  for(let attempt=0;attempt<20 && !body;attempt++) {
    await pauseForUser();
    const events=await page.events();
    for(const e of events) {
      if(e.method==='Network.requestWillBeSent' && e.params.request.url.includes('/api/graphql')) {
        const data=e.params.request.postData;
        if(data) {
          const p=new URLSearchParams(data);
          try {
            const vars=JSON.parse(p.get('variables'));
            if(p.get('fb_api_req_friendly_name')==='PolarisProfilePostsTabContentQuery_connection' && vars.username?.toLowerCase()===config.username) body=data;
          } catch {}
        }
      }
      if(e.method==='Network.responseReceived' && e.params.response.url.includes('/api/graphql'))pending.add(e.params.requestId);
    }
    for(const id of pending) {
      try {
        const r=await page.cdp('Network.getResponseBody',{requestId:id});
        initialConnection ||= findConnection(JSON.parse(r.body));
        pending.delete(id);
      } catch {}
    }
    if(body)break;
    if(attempt===5 || attempt===10 || attempt===15)await page.evaluate(()=>window.scrollTo(0,document.body.scrollHeight));
    await new Promise(r=>setTimeout(r,500));
  }
  let state=JSON.parse(await fs.readFile(statePath,'utf8'));
  if(!body) {
    // Tiny profiles may contain their entire feed in server-rendered JSON.
    initialConnection ||= await page.evaluate(()=>{
      function find(o) {
        if(!o||typeof o!=='object')return null;
        if(o.xdt_api__v1__feed__user_timeline_graphql_connection)return o.xdt_api__v1__feed__user_timeline_graphql_connection;
        for(const v of Object.values(o)){const c=find(v);if(c)return c}return null;
      }
      for(const s of document.querySelectorAll('script[type="application/json"]')){try{const c=find(JSON.parse(s.textContent));if(c)return c}catch{}}
      return null;
    });
    if(initialConnection?.page_info?.has_next_page===false) {
      const posts=new Map(state.posts.map(p=>[p.pk,p]));
      for(const edge of initialConnection.edges)posts.set(edge.node.pk,edge.node);
      state={...state,posts:[...posts.values()],cursor:null,done:true};await save(statePath,state);
      console.log('Timeline complete: '+state.posts.length+' posts.');return;
    }
    console.log(await page.snapshot());
    throw Error('No readable profile timeline request found. Check the profile/access in ego-browser; saved browser space was kept.');
  }
  const posts=new Map(state.posts.map(p=>[p.pk,p]));
  while(!state.done) {
    await pauseForUser();
    const result=await page.evaluate(async({body,cursor})=>{
      const params=new URLSearchParams(body);const vars=JSON.parse(params.get('variables'));
      vars.after=cursor;vars.first=48;vars.data={...vars.data,count:48};params.set('variables',JSON.stringify(vars));
      const r=await fetch('/api/graphql',{method:'POST',body:params,credentials:'include',signal:AbortSignal.timeout(30000)});
      if(!r.ok)return {httpStatus:r.status};
      try{return await r.json()}catch{return {invalidJSON:true}}
    },{body,cursor:state.cursor});
    if(result.httpStatus)throw Error('Instagram HTTP '+result.httpStatus+'. Stopped; retry later with the same command.');
    const conn=findConnection(result);
    if(!conn || !Array.isArray(conn.edges) || !conn.page_info)
      throw Error('Instagram returned no timeline data (login, rate limit, or website change). Saved progress retained.');
    for(const {node} of conn.edges)posts.set(node.pk,node);
    const next=conn.page_info.end_cursor;
    const done=!conn.page_info.has_next_page;
    if(!done && (!conn.edges.length || !next || next===state.cursor))throw Error('Timeline pagination did not advance; stopped without importing.');
    state={...state,posts:[...posts.values()],cursor:next,done,updatedAt:new Date().toISOString()};
    await save(statePath,state);
    console.log(JSON.stringify({posts:state.posts.length,done}));
    await new Promise(r=>setTimeout(r,800));
  }
}

function manifest(posts) {
  const items=new Map();const unavailable=[];
  for(const post of posts)for(const [index,item]of (post.carousel_media || [post]).entries()) {
    if(item.media_type!==1)continue;
    if(!/^\d+$/.test(String(post.pk)) || !/^\d+$/.test(String(item.pk)))throw Error('Invalid media id in saved state.');
    const candidates=item.image_versions2?.candidates || [];
    const best=[...candidates].filter(c=>c.url).sort((a,b)=>(b.width||0)*(b.height||0)-(a.width||0)*(a.height||0))[0];
    if(!best){unavailable.push({post:post.code,id:item.pk,index:index+1});continue}
    items.set(`${post.pk}_${index+1}`,{file:`${post.pk}_${String(index+1).padStart(2,'0')}_${item.pk}.jpg`,url:best.url,post:post.code,width:best.width,height:best.height});
  }
  return {items:[...items.values()],unavailable};
}

async function downloadAll(config,items) {
  const folder=join(config.dir,'photos');await fs.mkdir(folder,{recursive:true});
  const counts={downloaded:0,existing:0,failed:0};const failures=[];let cursor=0;
  const isJPEG=b=>b.length>=100 && b[0]===255 && b[1]===216 && b[2]===255;
  let sharp;
  const asJPEG=async buffer=>{
    if(isJPEG(buffer))return buffer;
    sharp ||= createRequire(join(config.gallery,'package.json'))('sharp');
    return sharp(buffer,{failOn:'error'}).rotate().flatten({background:'#ffffff'}).jpeg({quality:95}).toBuffer();
  };
  const download=async item=>{
    const path=join(folder,item.file);
    try {if(isJPEG(await fs.readFile(path))){counts.existing++;return}} catch(e){if(e.code!=='ENOENT')throw e}
    for(let attempt=0;attempt<3;attempt++) {
      try {
        const r=await fetch(item.url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(40000)});
        if(!r.ok)throw Error('HTTP '+r.status);
        if(!r.headers.get('content-type')?.startsWith('image/'))throw Error('Response is not an image');
        const buffer=await asJPEG(Buffer.from(await r.arrayBuffer()));
        await fs.writeFile(path+'.part',buffer,{mode:0o600});await fs.rename(path+'.part',path);
        counts.downloaded++;return;
      }catch(e){
        if(attempt===2){counts.failed++;failures.push({file:item.file,error:e.message});return}
        await new Promise(r=>setTimeout(r,1000*(attempt+1)));
      }
    }
  };
  await Promise.all(Array.from({length:4},async()=>{
    while(cursor<items.length){const item=items[cursor++];await download(item);const n=counts.downloaded+counts.existing+counts.failed;if(n%50===0)console.log(JSON.stringify({processed:n,total:items.length,...counts}))}
  }));
  await saveJSON(join(config.dir,'download-failures.json'),failures);
  console.log('Download result: '+JSON.stringify(counts));
  if(failures.length)throw Error(`${failures.length} downloads failed; import NOT started. Details: ${join(config.dir,'download-failures.json')}. Retry with --refresh only if URLs expired.`);
  return counts;
}

async function main() {
  if(process.argv.includes('--help')){console.log(HELP);return}
  const config=options(process.argv.slice(2));
  if(!config['download-only'] && !config['collect-only']) {
    const pkg=await readJSON(join(config.gallery,'package.json'));
    if(!pkg.scripts?.import)throw Error('Gallery project has no npm import command. Use --gallery PATH.');
  }
  await fs.mkdir(config.dir,{recursive:true,mode:0o700});
  const statePath=join(config.dir,'state.json');
  let state;
  try{state=await readJSON(statePath)}catch(e){if(e.code!=='ENOENT')throw e}
  if(state && state.username!==config.username)throw Error('Work directory belongs to another profile. Use a different --dir.');
  if(!state)state={version:1,username:config.username,posts:[],cursor:null,done:false};
  if(config.refresh)state={...state,cursor:null,done:false};
  await saveJSON(statePath,state);
  console.log(`Profile: @${config.username}\nAlbum: ${config.album}\nWork directory: ${config.dir}`);
  if(!state.done) {
    await child('ego-browser',['nodejs'],{input:`${collect.toString()}\nawait collect(${JSON.stringify(config)});`});
    // Finish in a separate browser invocation, after collection has completed.
    const session=await readJSON(join(config.dir,'browser.json'));
    await child('ego-browser',['nodejs'],{input:`const task=await taskSpace(${JSON.stringify(session.spaceId)}); await task.finish({keep:[]});`});
    await fs.unlink(join(config.dir,'browser.json'));
  } else console.log('Using saved complete timeline. Add --refresh to scan new posts.');
  state=await readJSON(statePath);
  if(!state.done)throw Error('Timeline is incomplete; import NOT started.');
  const {items,unavailable}=manifest(state.posts);
  await saveJSON(join(config.dir,'manifest.json'),items);await saveJSON(join(config.dir,'unavailable.json'),unavailable);
  console.log(`Timeline: ${state.posts.length} posts; ${items.length} downloadable photos; ${unavailable.length} photos without a URL.`);
  if(config['collect-only'])return;
  const counts=await downloadAll(config,items);
  if(config['download-only'])return;
  if(!items.length)throw Error('No downloadable photos; import NOT started.');
  console.log('Running Gallery import (including AI/faces if enabled in its .env)...');
  await child('npm',['run','import:no-ai','--',join(config.dir,'photos'),config.album],{cwd:config.gallery,logFile:join(config.dir,'import.log')});
  await saveJSON(join(config.dir,'last-run.json'),{username:config.username,album:config.album,finishedAt:new Date().toISOString(),photos:items.length,unavailable:unavailable.length,...counts,importExitCode:0});
  console.log('Import command finished. See import.log for upload and AI-analysis totals.');
}

main().catch(err=>{console.error('instagram-import: '+err.message);process.exitCode=1});
