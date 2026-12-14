import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const script = fileURLToPath(new URL('./instagram-import.mjs', import.meta.url));
function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {env:{...process.env,...env}});
    let output = '';
    child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    child.on('error', reject); child.on('exit', code => resolve({code,output}));
  });
}

test('help works without opening a browser or starting an import', async () => {
  const result = await run(['--help']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /instagram-import/);
});

test('rejects foreign hosts and post URLs before any side effects', async () => {
  for (const url of ['https://instagram.com.evil.test/user/', 'https://www.instagram.com/p/abc/']) {
    const result = await run([url, 'Album']);
    assert.equal(result.code, 1);
    assert.match(result.output, /must be an Instagram profile/i);
  }
});

test('downloads carousel photos at the largest size, resumes, and passes album literally to npm', async t => {
  const root = await mkdtemp(join(tmpdir(),'ig-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const jpeg = Buffer.concat([Buffer.from([255,216,255]),Buffer.alloc(200,1)]);
  const hits = [];
  const server = createServer((req,res)=>{
    hits.push(req.url);
    res.writeHead(req.url==='/small.jpg'?400:200, {'content-type':'image/jpeg'});
    res.end(jpeg);
  }).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const candidate = (path,width)=>({url:base+path,width,height:width});
  const posts = [
    {pk:'10',code:'first',media_type:1,image_versions2:{candidates:[candidate('/single.jpg',1080)]}},
    {pk:'20',code:'carousel',media_type:8,carousel_media:[
      {pk:'21',media_type:1,image_versions2:{candidates:[candidate('/small.jpg',100),candidate('/best.jpg',1080)]}},
      {pk:'22',media_type:2,image_versions2:{candidates:[candidate('/video-cover.jpg',1080)]}},
      {pk:'23',media_type:1,image_versions2:{candidates:[]}},
    ]},
  ];
  const data = join(root,'data'); await mkdir(data);
  await writeFile(join(data,'state.json'),JSON.stringify({version:1,username:'photographer',posts,cursor:null,done:true}));
  const args = ['https://www.instagram.com/photographer/', 'Album with spaces; literal', '--dir', data];
  const first = await run([...args,'--download-only']);
  assert.equal(first.code,0,first.output);
  assert.deepEqual((await readdir(join(data,'photos'))).sort(),['10_01_10.jpg','20_01_21.jpg']);
  assert.deepEqual(hits.sort(),['/best.jpg','/single.jpg']);
  assert.equal(JSON.parse(await readFile(join(data,'unavailable.json'))).length,1);
  const gallery = join(root,'gallery'); const bin = join(root,'bin');
  await mkdir(gallery); await mkdir(bin);
  await writeFile(join(gallery,'package.json'),JSON.stringify({scripts:{import:'fake'}}));
  await writeFile(join(bin,'npm'), '#!/usr/bin/env node\nrequire("node:fs").writeFileSync("received.json",JSON.stringify(process.argv.slice(2)));\nconsole.log("fake import completed");\n', {mode:0o755});
  const second = await run([...args,'--gallery',gallery], {PATH:bin+':'+process.env.PATH});
  assert.equal(second.code,0,second.output);
  assert.equal(hits.length,2,'cached photos must not be downloaded again');
  assert.deepEqual(JSON.parse(await readFile(join(gallery,'received.json'))),['run','import:no-ai','--',join(data,'photos'),'Album with spaces; literal']);
  assert.match(await readFile(join(data,'import.log'),'utf8'),/fake import completed/);
});

test('HTML disguised as an image is not imported or marked as downloaded', async t => {
  const root = await mkdtemp(join(tmpdir(),'ig-bad-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const server=createServer((req,res)=>{res.writeHead(200,{'content-type':'text/html'});res.end('login required');}).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const post={pk:'1',code:'bad',media_type:1,image_versions2:{candidates:[{url:`http://127.0.0.1:${server.address().port}/bad.jpg`,width:100,height:100}]}};
  await writeFile(join(root,'state.json'),JSON.stringify({version:1,username:'photographer',posts:[post],cursor:null,done:true}));
  const result=await run(['photographer','Album','--dir',root,'--download-only']);
  assert.equal(result.code,1,result.output);
  assert.deepEqual(await readdir(join(root,'photos')),[]);
  assert.equal(JSON.parse(await readFile(join(root,'download-failures.json'))).length,1);
});

test('WebP and PNG from Instagram become valid JPEGs and resume without re-downloading', async t => {
  const gallery=process.cwd();
  const sharp=createRequire(join(gallery,'package.json'))('sharp');
  const root=await mkdtemp(join(tmpdir(),'ig-formats-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const webp=await sharp({create:{width:20,height:12,channels:3,background:'#ff0000'}}).webp().toBuffer();
  const png=await sharp({create:{width:12,height:20,channels:4,background:{r:0,g:0,b:255,alpha:0.5}}}).png().toBuffer();
  let requests=0;
  const server=createServer((req,res)=>{
    requests++;
    res.writeHead(200,{'content-type':req.url==='/webp'?'image/webp':'image/png'});
    res.end(req.url==='/webp'?webp:png);
  }).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const posts=[{pk:'50',code:'formats',media_type:8,carousel_media:[
    {pk:'51',media_type:1,image_versions2:{candidates:[{url:base+'/webp',width:20,height:12}]}},
    {pk:'52',media_type:1,image_versions2:{candidates:[{url:base+'/png',width:12,height:20}]}},
  ]}];
  await writeFile(join(root,'state.json'),JSON.stringify({version:1,username:'photographer',posts,cursor:null,done:true}));
  const args=['photographer','Album','--dir',root,'--gallery',gallery,'--download-only'];
  const result=await run(args);
  assert.equal(result.code,0,result.output);
  for(const [file,width,height] of [['50_01_51.jpg',20,12],['50_02_52.jpg',12,20]]) {
    const meta=await sharp(join(root,'photos',file)).metadata();
    assert.equal(meta.format,'jpeg');assert.equal(meta.width,width);assert.equal(meta.height,height);
  }
  assert.deepEqual(JSON.parse(await readFile(join(root,'download-failures.json'))),[]);
  const resumed=await run(args);
  assert.equal(resumed.code,0,resumed.output);
  assert.equal(requests,2,'converted JPEGs must be reused on the next run');
});
