import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {test} from 'node:test';
const src = f => readFileSync(new URL('../'+f, import.meta.url), 'utf8');
const moduleOf = async (file, prelude='') => import('data:text/javascript;base64,'+Buffer.from(prelude+src(file).replace(/^import .*?;\r?\n/gm,'')).toString('base64'));
const {createGenerator,markGenLog} = await moduleOf('web6/gen.js', 'const escapeForComfy = s => s;\n');
const memory = new Map();
globalThis.localStorage = {getItem:k=>memory.get(k)||null,setItem:(k,v)=>memory.set(k,v)};
const store = await import('../web6/store.js');
const {sanitizeSettings} = await import('../web/engine.js');
const {effectiveHeats} = await import('../web/draw-with-seed.js');
const data = JSON.parse(src('web/lexicon.json'));
const fnSource = (file,name) => { const s=src(file);const start=s.indexOf('function '+name+'('); const end=s.indexOf('\n}',start);return s.slice(start,end+2); };
const {makeShelf} = await import('../web6/tab-sync.js');
// fuse.js 的 savePrints／loadPrints 透過 printShelf（兩個分頁一起開時合併存檔）讀寫 writeJ／readJ：抽出來單獨跑時一起補上。
const fuseShelf = ctx => {ctx.adoptPrints ??= () => {};ctx.printShelf ??= makeShelf({read:()=>(ctx.readJ?ctx.readJ(ctx.FK.prints,[]):[])||[],write:v=>ctx.writeJ(ctx.FK.prints,v),max:ctx.PRINT_MAX||80,when:p=>Number(p.at)||0});if(!ctx.serPrint){if(!vm.isContext(ctx))vm.createContext(ctx);ctx.serPrint=vm.runInContext(fnSource('web6/fuse.js','serPrint')+'\nserPrint',ctx);}};
const evaluate = (file,name,ctx) => {if(file==='web6/fuse.js'&&(name==='savePrints'||name==='loadPrints'))fuseShelf(ctx);if(!vm.isContext(ctx))vm.createContext(ctx);return vm.runInContext(fnSource(file,name)+'\n'+name,ctx);};
const payload = file => {const s=src(file);return vm.runInNewContext(s.slice(s.indexOf('payload:')+8,s.indexOf('update:',s.indexOf('payload:'))).trim().replace(/,$/,''),{currentSampling:()=>({steps:77,cfg:14})});};
const response = (job,events=[['done',{image:'/image',seed:123}]]) => new Response(events.map(([e,d])=>`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join(''),{headers:{'X-Gen-Job':job}});
async function run(method,shot,fetcher,p=()=>({})) {let idle;const ended=new Promise(r=>idle=r);const calls=[];globalThis.fetch=async (u,o)=>{calls.push([u,o]);return fetcher(u,o,calls.length);};const gen=createGenerator({payload:p,update(){},idle});gen[method](shot);await ended;return calls;}
test('fresh enqueue discards a retained terminal job and transient progress',async()=>{const shot={positive:'x',seed:123,job:'old',progress:.9,netFail:true,result:{old:true},live:true,_savedJob:'old'};const calls=await run('enqueue',shot,()=>response('new'));assert.equal(calls[0][0],'/api/gen');assert.equal(calls[0][1].method,'POST');assert.equal(shot.job,'new');assert.equal(shot.netFail,false);assert.equal(shot.live,false);});
test('explicit resume attaches retained job',async()=>{const calls=await run('resume',{positive:'x',job:'old'},()=>response('old'));assert.equal(calls[0][0],'/api/gen/attach?job=old&since=0');});
test('disconnected fresh request reattaches with replay offset',async()=>{const calls=await run('enqueue',{positive:'x'},(u,o,n)=>n===1?response('new',[['queued',{prompt_id:'p'}]]):response('new'));assert.equal(calls[0][0],'/api/gen');assert.equal(calls[1][0],'/api/gen/attach?job=new&since=1');});
test('a temporary 503 while reattaching retries instead of failing the shot (astra-6)',async()=>{const shot={positive:'x'};const calls=await run('enqueue',shot,(u,o,n)=>n===1?response('new',[['queued',{prompt_id:'p'}]]):n===2?new Response(JSON.stringify({error:'busy'}),{status:503}):response('new'));assert.equal(calls[1][0],'/api/gen/attach?job=new&since=1');assert.equal(calls[2][0],'/api/gen/attach?job=new&since=1');assert.equal(shot.status,'done');});
test('undo right after remove: the log marks reach the server in order (astra-6)',async()=>{const seen=[];globalThis.fetch=async(u,o)=>{const b=JSON.parse(o.body);if(b.mark)await new Promise(r=>setTimeout(r,60));seen.push(b.mark);return new Response('{}');};markGenLog('j1','discard');const last=markGenLog('j1',null);await last;assert.deepEqual(seen,['discard',null]);});
test('server failure retry starts a new request',async()=>{const shot={positive:'x'};await run('enqueue',shot,()=>response('failed',[['error',{error:'bad'}]]));assert.equal(shot.status,'failed');const calls=await run('enqueue',shot,()=>response('retry'));assert.equal(calls[0][0],'/api/gen');});
for(const file of ['web6/app.js','web6/fuse.js']) {
 test(file+' request uses saved sampling independent of panel',async()=>{const calls=await run('enqueue',{positive:'x',seed:1,sampling:{steps:19,cfg:4}},()=>response('x'),payload(file));assert.equal(JSON.parse(calls[0][1].body).steps,19);assert.equal(JSON.parse(calls[0][1].body).cfg,4);});
 test(file+' legacy sampling uses server defaults',async()=>{const calls=await run('enqueue',{positive:'x'},()=>response('x'),payload(file));assert.equal(JSON.parse(calls[0][1].body).steps,undefined);});
 test(file+' heat cell changes reach the next draw',()=>{const ctx={settings:sanitizeSettings({heats:['tease']},data),data,picksKey:()=>'',groupPicksSync:null,refreshRelated(){},rulesHeat:null,workVersion:0,sanitizeSettings,saveSettings(){},saveFuseSettings(){},renderOverreach(){},writeJ(){},FK:{},retrial(){},retrialPicked(){},retrialLater(){},renderAll(){},renderCase(){},renderRating(){},renderPool(){},renderRules(){},renderLibrary(){},renderGoBar(){},renderLibraryChrome(){},renderGoFloat(){},pool:new Set(),lex:{},lib:{byTag:new Map()},hand:{update(){}},refreshStamps(){},syncPoolFlags(){}};const change=evaluate(file,'setSettings',ctx);for (const heat of ['activity','tease']) {
   const offGroups = ['activity','tease','flash','sex'].filter(h => h !== heat).map(h => 'pose:' + h);
   change({offGroups});
   assert.deepEqual(effectiveHeats(ctx.settings), [heat]);
 }});
}
// 撤下排隊中的成品（app.js 的 removeShot）：正在畫的是 current、還沒送出去的是 queued，拿掉的不會再送。
test('generator.holds tells current from queued, and a dropped shot is never sent',async()=>{let release;const held=new Promise(r=>release=r);let idle;const ended=new Promise(r=>idle=r);const bodies=[];globalThis.fetch=async(u,o)=>{if(o&&o.body)bodies.push(JSON.parse(o.body).seed);if(bodies.length===1)await held;return response('j'+bodies.length);};const gen=createGenerator({payload:()=>({}),update(){},idle});const a={id:'a',positive:'x',seed:1},b={id:'b',positive:'x',seed:2},c={id:'c',positive:'x',seed:3};gen.enqueue(a);gen.enqueue(b);gen.enqueue(c);await new Promise(r=>setTimeout(r,0));assert.equal(gen.holds(a),'current');assert.equal(gen.holds(b),'queued');assert.equal(gen.holds({id:'z'}),null);gen.drop(new Set(['b']));assert.equal(gen.holds(b),null);release();await ended;assert.deepEqual(bodies,[1,3]);});
// 2026-11-26：連續生圖時，上一張一進 ComfyUI（拿到 prompt_id），下一張就先送過去排在後面，中間顯示卡不閒著。
const liveStream = (job) => {
  let ctl;
  const enc = new TextEncoder();
  const body = new ReadableStream({ start: (c) => (ctl = c) });
  return {
    res: new Response(body, { headers: { 'X-Gen-Job': job } }),
    push: (e, d) => ctl.enqueue(enc.encode(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`)),
    end: () => ctl.close(),
  };
};
const tick = () => new Promise((r) => setTimeout(r, 5));
test('SSE keepalive renews the idle timeout without changing the replay offset', async (t) => {
  const timer = globalThis.setTimeout;
  let renewals = 0;
  t.mock.method(globalThis, 'setTimeout', (fn, delay, ...args) => {
    if (delay === 90000) renewals++;
    return timer(fn, delay, ...args);
  });
  const body = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(': keepalive\n\n'));
      ctrl.close();
    }
  });
  const shot = { positive: 'still life' };
  const calls = await run('enqueue', shot, (u,o,n) => n === 1
    ? new Response(body, { headers: { 'X-Gen-Job': 'slow' } })
    : response('slow'));
  assert.equal(renewals, 4); // 兩次連線開啟，外加心跳與成品各一塊。
  assert.equal(calls[1][0], '/api/gen/attach?job=slow&since=0');
  assert.equal(shot.status, 'done');
});
test('back-to-back shots: the next one is sent as soon as the current one is queued in ComfyUI, results stay in order', async () => {
  const streams = [];
  const posts = [];
  globalThis.fetch = async (u, o) => { if (o?.body) posts.push(JSON.parse(o.body).seed); const s = liveStream('j' + posts.length); streams.push(s); return s.res; };
  let idle; const ended = new Promise((r) => (idle = r));
  const done = [];
  const gen = createGenerator({ payload: () => ({}), update(s) { if (s.status === 'done') done.push(s.seed); }, idle });
  for (const seed of [1, 2, 3]) gen.enqueue({ positive: 'x', seed });
  await tick();
  assert.deepEqual(posts, [1], 'only the first is sent before it reaches ComfyUI');
  streams[0].push('queued', { prompt_id: 'p1' });
  await tick();
  assert.deepEqual(posts, [1, 2], 'second sent while the first is still drawing');
  assert.equal(gen.pending, 3);
  streams[1].push('queued', { prompt_id: 'p2' });
  await tick();
  assert.deepEqual(posts, [1, 2], 'never more than one ahead');
  streams[0].push('done', { image: '/a', seed: 1 }); streams[0].end();
  await tick();
  assert.deepEqual(posts, [1, 2, 3], 'third goes out once the second is current and already queued');
  streams[1].push('done', { image: '/b', seed: 2 }); streams[1].end();
  streams[2].push('queued', { prompt_id: 'p3' }); streams[2].push('done', { image: '/c', seed: 3 }); streams[2].end();
  await ended;
  assert.deepEqual(done, [1, 2, 3]);
});
test('stop cancels both the drawing shot and the one already sent ahead', async () => {
  const streams = [];
  const cancels = [];
  let n = 0;
  globalThis.fetch = async (u, o) => {
    if (String(u).startsWith('/api/gen/cancel')) { cancels.push(JSON.parse(o.body).job); return new Response('{}'); }
    n++;
    const s = liveStream('j' + n);
    o.signal?.addEventListener('abort', () => { try { s.end(); } catch {} });
    streams.push(s);
    return s.res;
  };
  let idle; const ended = new Promise((r) => (idle = r));
  const gen = createGenerator({ payload: () => ({}), update() {}, idle });
  const a = { positive: 'x', seed: 1 }, b = { positive: 'x', seed: 2 };
  gen.enqueue(a); gen.enqueue(b);
  await tick();
  streams[0].push('queued', { prompt_id: 'p1' });
  await tick();
  assert.equal(gen.holds(b), 'current', 'b is already in hand (sent ahead)');
  gen.stop();
  await ended;
  assert.deepEqual(cancels.sort(), ['j1', 'j2']);
  assert.equal(a.status, 'cancelled'); assert.equal(b.status, 'cancelled');
});
test('infinite loop: soon() is asked once the last shot is in ComfyUI, and the shot it adds is sent ahead', async () => {
  const streams = [];
  const posts = [];
  globalThis.fetch = async (u, o) => { if (o?.body) posts.push(JSON.parse(o.body).seed); const s = liveStream('j' + posts.length); streams.push(s); return s.res; };
  let idle; const ended = new Promise((r) => (idle = r));
  let gen; let asked = 0;
  gen = createGenerator({ payload: () => ({}), update() {}, idle, soon: () => { if (asked++ === 0) setTimeout(() => gen.enqueue({ positive: 'y', seed: 9 }), 1); } });
  gen.enqueue({ positive: 'x', seed: 1 });
  await tick();
  streams[0].push('queued', { prompt_id: 'p1' });
  await tick(); await tick();
  assert.equal(asked >= 1, true);
  assert.deepEqual(posts, [1, 9], 'next round goes out while the first is still drawing');
  streams[0].push('done', { image: '/a', seed: 1 }); streams[0].end();
  streams[1].push('queued', { prompt_id: 'p2' }); streams[1].push('done', { image: '/b', seed: 9 }); streams[1].end();
  await ended;
});
test('generator tells the server which room sent it (gen-status badge)',async()=>{let idle;const ended=new Promise(r=>idle=r);let body;globalThis.fetch=async(u,o)=>{body=JSON.parse(o.body);return response('j');};const gen=createGenerator({origin:'fuse',payload:()=>({width:1}),update(){},idle});gen.enqueue({positive:'x',seed:1});await ended;assert.equal(body.origin,'fuse');assert.equal(body.width,1);});
test('shots still waiting in the client queue survive leaving the room, but not for long',()=>{store.saveShots([{id:'w',status:'queued'},{id:'r',status:'running',job:'j'},{id:'d',status:'done'},{id:'n',status:'running'}]);const [w,r,d,n]=store.loadShots();assert.equal(w.waiting,true);assert.ok(Date.now()-w.waitedAt<5000);assert.equal(store.stillWaiting(w),true);assert.equal(r.waiting,false);assert.equal(r.live,true);assert.equal(d.waiting,false);assert.equal(n.waiting,true);assert.equal(store.stillWaiting({...w,waitedAt:Date.now()-store.WAIT_KEEP_MS-1}),false);assert.equal(store.stillWaiting({...w,job:'x'}),false);});
test('fuse keeps waiting prints and marks them to re-enqueue',()=>{let saved;const ctx={prints:[{id:'p',positive:'x',status:'queued',at:'t'},{id:'q',positive:'y',status:'stopped'}],PRINT_MAX:80,writeJ:(k,v)=>saved=v,FK:{prints:'p'},S:store};evaluate('web6/fuse.js','savePrints',ctx)();assert.equal(saved[0].waiting,true);const loaded=evaluate('web6/fuse.js','loadPrints',Object.assign(ctx,{readJ:()=>saved}))();assert.equal(loaded.length,1);assert.equal(loaded[0].status,'queued');assert.equal(loaded[0]._waiting,true);});
test('draw-only shots are not kept after a reload (old saves included)',()=>{store.saveShots([{id:'drawonly',status:'drawn',positive:'x'},{id:'printed',status:'done',positive:'y'}]);const ids=store.loadShots().map(s=>s.id);assert.ok(ids.includes('printed'));assert.ok(!ids.includes('drawonly'));localStorage.setItem('mochi.shots.v1',JSON.stringify([{id:'old-drawn',status:'drawn'},{id:'old-done',status:'done'}]));assert.deepEqual(store.loadShots().map(s=>s.id),['old-done']);});
test('shot persistence includes sampling and active hires sampling',()=>{store.saveShots([{id:'s',sampling:{steps:19,cfg:4},hi:{job:'h',status:'running',mode:'deep',scale:2,sampling:{steps:23,cfg:5,denoise:.3}}}]);const saved=store.loadShots()[0];assert.deepEqual(saved.sampling,{steps:19,cfg:4});assert.deepEqual(saved.hiresJob.sampling,{steps:23,cfg:5,denoise:.3});});

test('mochi makeShot snapshots sampling at creation',()=>{let panel={steps:17,cfg:3};const ctx={SECTION_ORDER:[],maxShownHeat:()=>null,lib:{byTag:new Map()},currentTriggerText:()=>'',weightPositive:(p)=>p,insertTriggerAfterCast:s=>s,currentLorasPayload:()=>[],currentCkpt:()=>'',currentWorkflowId:()=>'',currentSampling:()=>({...panel}),currentPose:()=>null,shotSeq:1,settings:{}};const make=evaluate('web6/app.js','makeShot',ctx);const shot=make({positive:'x',sections:{}},1,new Set());panel={steps:70,cfg:9};assert.deepEqual(JSON.parse(JSON.stringify(shot.sampling)),{steps:17,cfg:3});});
test('fuse retains a new print beside an active job and reloads its frozen sampling', () => {
  let panel = {steps: 17, cfg: 3};
  let saved = [];
  const old = {id: 'earlier', status: 'queued', positive: 'teacup', reserved: 'original-job'};
  const ctx = {
    ensurePicked(){}, committedTrial: () => ({positive: 'x', mine: [], letter: 'A'}),
    printForTrial: () => null, recordUses(){}, tagsOfPositive: () => [],
    lib: {byTag: new Map()}, picked: 0, sigOf: () => '', comfyOk: true,
    printSeedOf: () => 1, isFixedSeed: () => false, trialPositive: t => t.positive,
    trialHeat: () => null, settings: {}, currentLorasPayload: () => [],
    currentCkpt: () => '', currentWorkflowId: () => '', currentSampling: () => ({...panel}),
    currentPose: () => null, bed: {pins: [], carried: {}}, seeds: [], prints: [old],
    PRINT_MAX: 1, hiresBusy: () => false, renderLine(){},
    generator: {enqueue(p){ p.status = 'queued'; }}, savePrints(){},
    $: () => ({scrollTo(){}}), reduced: () => true, renderPreview(){}, renderTrials(){},
    renderPrintBar(){}, rollPress(){}, sfx: {roll(){}}, haptic(){}, announce(){},
    FK: {prints: 'p'}, S: store, readJ: () => saved, writeJ: (_, v) => { saved = v; },
  };
  ctx.printShelf = makeShelf({read: () => saved, write: v => { saved = v; },
    max: 1, when: () => 0, protect: p => p.waiting});
  evaluate('web6/fuse.js', 'printNow', ctx)();
  assert.equal(ctx.prints.length, 2);
  panel = {steps: 70, cfg: 9};
  evaluate('web6/fuse.js', 'savePrints', ctx)();
  assert.equal(saved[1].reserved, 'original-job');
  const loaded = evaluate('web6/fuse.js', 'loadPrints', ctx)();
  assert.deepEqual(JSON.parse(JSON.stringify(loaded[0].sampling)), {steps: 17, cfg: 3});
  assert.equal(loaded[1].id, old.id);
});
test('queued hires task captures mode sampling before request and persists it',async()=>{let panel={steps:22,cfg:5,denoise:.3};const hires=await moduleOf('web6/hires.js',`const el=()=>{}; const currentHiresSampling=()=>globalThis.hiresPanel(); const createGenerator=h=>globalThis.hiresGenerator(h);\n`);globalThis.hiresPanel=()=>({...panel});let genHooks,queued;globalThis.hiresGenerator=h=>{genHooks=h;return{enqueue:t=>queued=t};};const runner=hires.createHires({update(){}});const target={positive:'x',image:'/base',width:1024,height:1024};runner.start(target,'deep',2);panel={steps:77,cfg:14,denoise:.9};assert.deepEqual(genHooks.payload(queued).hires,{mode:'deep',scale:2,image:'/base',steps:22,cfg:5,denoise:.3});queued.job='h';genHooks.update(queued);assert.deepEqual(store.hiresJobOf(target).sampling,{steps:22,cfg:5,denoise:.3});});

test('mochi same-seed reprint posts a fresh job with frozen sampling',async()=>{let fresh;const node={getBoundingClientRect:()=>({top:0})};const ctx={noteUses(){},shotSeq:2,shots:[],shotNode:()=>node,flip:(n,f)=>f(),wallFlip:f=>f(),$:()=>({prepend(){}}),enter(){},innerHeight:800,trimWall(){},S:{saveShots(){}},generator:{enqueue:s=>fresh=s},renderGoBar(){}};evaluate('web6/app.js','reprint',ctx)({id:'old',status:'done',job:'oldjob',positive:'x',seed:42,sampling:{steps:19,cfg:4}});const calls=await run('enqueue',fresh,()=>response('new'),payload('web6/app.js'));assert.equal(calls[0][0],'/api/gen');const body=JSON.parse(calls[0][1].body);assert.equal(body.seed,42);assert.equal(body.steps,19);});
test('fuse retry posts a fresh job preserving original seed and sampling',async()=>{let fresh;const ctx={generator:{enqueue:s=>fresh=s},savePrints(){}};const shot={status:'failed',job:'oldjob',positive:'x',seed:42,sampling:{steps:19,cfg:4}};evaluate('web6/fuse.js','reprint',ctx)(shot);const calls=await run('enqueue',fresh,()=>response('new'),payload('web6/fuse.js'));assert.equal(calls[0][0],'/api/gen');assert.equal(JSON.parse(calls[0][1].body).steps,19);assert.equal(JSON.parse(calls[0][1].body).seed,42);});
test('real queued hires request uses snapshot after the panel changes',async()=>{let panel={steps:22,cfg:5,denoise:.3};globalThis.hiresPanel=()=>({...panel});globalThis.hiresGenerator=createGenerator;const hires=await moduleOf('web6/hires.js','const el=()=>{}; const currentHiresSampling=()=>globalThis.hiresPanel(); const createGenerator=h=>globalThis.hiresGenerator(h);\n');let release;const held=new Promise(r=>release=r);let finish;const completed=new Promise(r=>finish=r);const calls=[];globalThis.fetch=async(u,o)=>{calls.push([u,o]);if(calls.length===1)await held;return response('h'+calls.length);};let done=0;const runner=hires.createHires({update(){},done(){if(++done===2)finish();}});const t=()=>({positive:'x',image:'/base',width:1024,height:1024});runner.start(t(),'deep',2);runner.start(t(),'deep',2);panel={steps:77,cfg:14,denoise:.9};release();await completed;assert.equal(calls.length,2);assert.equal(JSON.parse(calls[1][1].body).hires.steps,22);assert.equal(JSON.parse(calls[1][1].body).hires.denoise,.3);});
test('hires resume restores saved sampling and attaches the original job',async()=>{globalThis.hiresPanel=()=>({steps:77,cfg:14});globalThis.hiresGenerator=createGenerator;const hires=await moduleOf('web6/hires.js','const el=()=>{}; const currentHiresSampling=()=>globalThis.hiresPanel(); const createGenerator=h=>globalThis.hiresGenerator(h);\n');let finished;const done=new Promise(r=>finished=r);const calls=[];globalThis.fetch=async(u,o)=>{calls.push([u,o]);return response('old');};const t={positive:'x',image:'/base',width:1024,height:1024};hires.createHires({update(){},done:finished}).resume(t,{job:'old',mode:'deep',scale:2,sampling:{steps:22,cfg:5,denoise:.3}});await done;assert.equal(calls[0][0],'/api/gen/attach?job=old&since=0');assert.deepEqual(t.hires.sampling,{steps:22,cfg:5,denoise:.3});});
test('face fix: starts from the image before the fix, stacks after Hires, undo and resume',async()=>{const hires=await moduleOf('web6/hires.js',`const el=()=>{}; const currentHiresSampling=(m)=>globalThis.facePanel(m); const createGenerator=h=>globalThis.faceGenerator(h);\n`);const asked=[];globalThis.facePanel=(m)=>{asked.push(m);return m==='face'?{denoise:.45}:{};};let genHooks,queued;globalThis.faceGenerator=h=>{genHooks=h;return{enqueue:t=>queued=t,resume:t=>queued=t};};const done=[];const runner=hires.createHires({update(){},done:(t,k)=>done.push(k||'hires')});const finish=(image)=>{queued.status='done';queued.image=image;genHooks.update(queued);};
const t={positive:'x',image:'/a',width:832,height:1216};
assert.equal(runner.startFace(t),true);assert.deepEqual(genHooks.payload(queued).hires,{mode:'face',image:'/a',denoise:.45});assert.equal(asked.at(-1),'face');assert.equal(hires.faceBusy(t),true);assert.equal(runner.startFace(t),false,'one job per image');
finish('/f1');assert.equal(t.image,'/f1');assert.equal(t.baseImage,'/a');assert.equal(t.face.from,'/a');assert.equal(done.at(-1),'face');assert.equal(t.hires,undefined);
runner.startFace(t);assert.equal(genHooks.payload(queued).hires.image,'/a','fix again starts from the unfixed image');finish('/f2');assert.equal(t.face.from,'/a');
assert.equal(runner.undoFace(t),true);assert.equal(t.image,'/a');assert.equal(t.baseImage,null);assert.equal(t.face,null);assert.equal(runner.undoFace(t),false);
runner.startFace(t);finish('/f3');runner.start(t,'quick',1.5);assert.equal(genHooks.payload(queued).hires.image,'/a','Hires upscales the original, not the fixed face');queued.result={width:1248,height:1824};finish('/h');assert.equal(t.face,null);assert.equal(t.hires.width,1248);
runner.startFace(t);assert.equal(genHooks.payload(queued).hires.image,'/h','face fix after Hires works on the big image');queued.job='fj';genHooks.update(queued);assert.deepEqual(store.hiresJobOf(t),{job:'fj',promptId:null,mode:'face',scale:1,sampling:{denoise:.45},from:'/h',stack:false});finish('/hf');assert.equal(t.baseImage,'/a');assert.equal(t.hires.width,1248);
runner.undoFace(t);assert.equal(t.image,'/h');assert.equal(t.baseImage,'/a','undo keeps the Hires original');
const u={positive:'x',image:'/h2',width:832,height:1216};assert.equal(runner.resume(u,{job:'r',mode:'face',scale:1,sampling:{},from:'/h1'}),true);assert.equal(u.hi.mode,'face');assert.equal(u.hi.from,'/h1');finish('/rf');assert.equal(u.face.from,'/h1');assert.equal(u.image,'/rf');
assert.equal(runner.resume({positive:'x',image:'/z'},{job:'r2',mode:'face',scale:1}),false,'a face job without from cannot be resumed');});
test('tagsOfPositive keeps literal brackets and matches engine parseWeighted for every lexicon tag',async()=>{const {tagsOfPositive}=await import('../web6/usage.js');const {parseWeighted}=await import('../web/engine.js');const esc=t=>t.replace(/[()]/g,c=>'\\'+c);const bad=[];for(const {tag} of data.tags){if(tag==='1girl'||tag==='smile')continue;for(const form of [tag,`(${tag}:1.2)`,esc(tag),`(${esc(tag)}:0.8)`]){const got=tagsOfPositive(`1girl, ${form}, smile`);if(got.length!==3||got[1]!==tag)bad.push([form,got]);}if(parseWeighted(`(${tag}:1.2)`).tag!==tag)bad.push(['engine',tag]);}assert.deepEqual(bad.slice(0,5),[]);assert.deepEqual(tagsOfPositive('star (sky), (star (sky):1.2)'),['star (sky)']);});
test('usage flush: two tabs sending the same pending entry keep entries recorded mid-flight, and send ids',async()=>{const tabA=await import('../web6/usage.js?tab=a');const tabB=await import('../web6/usage.js?tab=b');memory.set('mochi.usage.v1',JSON.stringify({v:1,counts:{},mine:{},last:{},seeded:true,synced:true}));memory.set('mochi.usage.pending.v1',JSON.stringify([{id:'x',tags:['smile'],mine:[],at:1}]));const sent=[];const gates=[];globalThis.fetch=(u,o)=>{sent.push(JSON.parse(o.body));return new Promise(r=>gates.push(()=>r(new Response(JSON.stringify({ok:true,counts:{smile:1},mine:{},last:{}}),{status:200}))));};const fa=tabA.flushUsage();const fb=tabB.flushUsage();await new Promise(r=>setTimeout(r,0));assert.equal(sent.length,2);assert.deepEqual(sent.map(b=>b.entries.map(e=>e.id)),[['x'],['x']],'both tabs send the same id, the server counts it once');gates[0]();await fa;tabA.recordUses([{tags:['solo'],mine:[]}],()=>true);const y=JSON.parse(memory.get('mochi.usage.pending.v1'));assert.equal(y.length,1);assert.equal(y[0].tags[0],'solo');assert.ok(y[0].id,'new entries carry an id');gates[1]();await fb;const left=JSON.parse(memory.get('mochi.usage.pending.v1'));assert.deepEqual(left.map(e=>e.tags[0]),['solo'],'the entry recorded mid-flight is not dropped');
memory.set('mochi.usage.v1',JSON.stringify({v:1,counts:{smile:2},mine:{},last:{},seeded:true,synced:false}));memory.set('mochi.usage.pending.v1',JSON.stringify([{tags:['smile'],mine:[],at:1}]));sent.length=0;gates.length=0;const f1=tabA.flushUsage();await new Promise(r=>setTimeout(r,0));const first=sent[0];assert.ok(first.mergeId,'first sync sends a merge id');assert.ok(first.entries[0].id,'old pending entries get an id before sending');gates[0]();await f1;assert.equal(JSON.parse(memory.get('mochi.usage.pending.v1')).length,0);await new Promise(r=>setTimeout(r,450));});
test('client.streamIdleMs from /api/ping sets the generator watchdog (web6, web7)',async()=>{for(const dir of ['web6','web7']){const g=await moduleOf(dir+'/gen.js','const escapeForComfy = s => s;\n');const delays=[];const realSet=globalThis.setTimeout;globalThis.fetch=async(u)=>u==='/api/ping'?new Response(JSON.stringify({ok:true,streamIdleMs:300000})):response('j');assert.equal(await g.linkState(),'ok');globalThis.setTimeout=(fn,ms,...a)=>{delays.push(ms);return realSet(fn,ms===300000?0:ms,...a);};let idle;const ended=new Promise(r=>idle=r);try{const gen=g.createGenerator({payload:()=>({}),update(){},idle});gen.enqueue({positive:'x',seed:1});await ended;}finally{globalThis.setTimeout=realSet;}assert.ok(delays.includes(300000),dir+' watchdog uses 300000, got '+delays.join(','));}});
test('face fix layers: redo from original vs stack on this one, undo peels one layer, old saves count as one',async()=>{const hires=await moduleOf('web6/hires.js',`const el=()=>{}; const currentHiresSampling=()=>({}); const createGenerator=h=>globalThis.layerGenerator(h);\n`);let genHooks,queued;globalThis.layerGenerator=h=>{genHooks=h;return{enqueue:t=>queued=t,resume:t=>queued=t};};const runner=hires.createHires({update(){}});const finish=(image)=>{queued.status='done';queued.image=image;genHooks.update(queued);};
const t={positive:'x',image:'/a',width:832,height:1216};
runner.startFace(t);finish('/f1');assert.equal(hires.faceDepth(t),1);
runner.startFace(t,{stack:true});assert.equal(genHooks.payload(queued).hires.image,'/f1','stack starts from the fixed image');finish('/f2');
runner.startFace(t,{stack:true});finish('/f3');assert.equal(hires.faceDepth(t),3);assert.deepEqual(t.face.history,['/a','/f1','/f2']);
runner.startFace(t,{stack:false});assert.equal(genHooks.payload(queued).hires.image,'/a','redo starts from the unfixed original');queued.job='r';genHooks.update(queued);assert.equal(store.hiresJobOf(t).stack,false);finish('/r1');assert.equal(hires.faceDepth(t),1,'redo resets to one layer');assert.equal(t.image,'/r1');
runner.startFace(t,{stack:true});finish('/r2');assert.equal(runner.undoFace(t),true);assert.equal(t.image,'/r1');assert.equal(hires.faceDepth(t),1);assert.equal(runner.undoFace(t),true);assert.equal(t.image,'/a');assert.equal(t.face,null);assert.equal(t.baseImage,null);
const old={positive:'x',image:'/fixed',baseImage:'/orig',width:832,height:1216,face:{from:'/orig',seed:1}};assert.equal(hires.faceDepth(old),1,'old saves count as one layer');runner.startFace(old,{stack:true});assert.equal(genHooks.payload(queued).hires.image,'/fixed');finish('/f4');assert.deepEqual(old.face.history,['/orig','/fixed']);
const r={positive:'x',image:'/x2',width:8,height:8,face:{from:'/x0',history:['/x0','/x1']}};assert.equal(runner.resume(r,{job:'j',mode:'face',scale:1,from:'/x2',stack:true}),true);finish('/x3');assert.deepEqual(r.face.history,['/x0','/x1','/x2'],'a resumed stack job keeps the layers below it');});
test('shared draw hook uses enabled heat cells within the rating and preserves settings', async () => {
  const { effectiveHeats, withEffectiveHeats } = await import('../web/draw-with-seed.js');
  const heats = ['activity', 'tease', 'flash', 'sex'];
  for (const rating of ['general', 'sensitive', 'explicit']) {
    const settings = sanitizeSettings({ rating, heats }, data);
    assert.deepEqual(effectiveHeats(settings), rating === 'general' ? ['activity', 'tease'] : heats);
    assert.equal(withEffectiveHeats(settings), settings);
  }
});
test('favorite characters: list storage, only-favorites draws stay inside the list, empty list draws like before',async()=>{memory.delete('mochi.fav.chars.v1');globalThis.addEventListener??=()=>{};globalThis.__createSyncedList=(await import('../web6/synced-list.js')).createSyncedList;const fc=await moduleOf('web6/fav-chars.js','const characterGroupsOf=()=>null, cachedGroups=()=>[]; const createSyncedList=globalThis.__createSyncedList; const el=()=>({}); const openSheet=()=>({}); const cardNode=()=>({}); const cardMatches=()=>true; const DUR={}; const CURVE={}; const css=()=>""; const reducedMotion=()=>true;\n');const {favChars,withFavChars}=fc;assert.equal(favChars.toggle('yor briar'),true);favChars.add('kujo jolyne');assert.deepEqual(favChars.list(),['kujo jolyne','yor briar'],'newest first');assert.deepEqual(JSON.parse(memory.get('mochi.fav.chars.v1')),['kujo jolyne','yor briar']);assert.equal(withFavChars({characterFavOnly:false}).characterFavorites,undefined);assert.deepEqual(withFavChars({characterFavOnly:true}).characterFavorites,['kujo jolyne','yor briar']);
const {indexLexicon,drawOne,defaultSettings,mulberry32}=await import('../web/engine.js');const lex=indexLexicon(data);const chars=new Set((lex.byGroup.get('subject:character')||[]).map(i=>i.tag));const favs=['yor briar','kujo jolyne','kishibe rohan'];const base={...sanitizeSettings({...defaultSettings(data),drawCharacter:true,girl:true,boy:false,rating:'general'},data)};const drawn=(s)=>{const got=new Set();for(let i=0;i<80;i++){const o=drawOne(lex,s,new Set(),new Set(),mulberry32(7000+i),7000+i);for(const t of o.positive.split(', '))if(chars.has(t))got.add(t);}return got;};const only=drawn(sanitizeSettings({...base,characterFavOnly:true,characterFavorites:favs},data));assert.ok(only.size>0,'favorites are drawn');assert.ok([...only].every(t=>favs.includes(t)),'only from the list: '+[...only]);assert.ok(!only.has('kishibe rohan'),'girls only: male favorites stay out');assert.ok(drawn(sanitizeSettings({...base,characterFavOnly:true,characterFavorites:[]},data)).size>5,'empty list = like before');favChars.remove('yor briar');favChars.remove('kujo jolyne');});
test('renamed tags: stored old names switch to the new ones once, lexicon and page tables agree, prompt strings stay',async()=>{const m=await import('../web6/tag-renames.js');assert.deepEqual(Object.entries(m.TAG_RENAMES).sort(),Object.entries(data.renamed||{}).sort(),'web6/tag-renames.js must match lexicon.json renamed');const mem=new Map([['mochi.fav.chars.v1',JSON.stringify(['aizawa shota','yor briar'])],['mochi.hand.v1',JSON.stringify({tags:['missing legwear'],weights:{'missing legwear':1.2}})],['mochi.shots.v1',JSON.stringify([{positive:'1girl, missing legwear, solo',mine:['missing legwear']}])],['other.key',JSON.stringify(['missing legwear'])]]);const st={get length(){return mem.size;},key:i=>[...mem.keys()][i]??null,getItem:k=>mem.has(k)?mem.get(k):null,setItem:(k,v)=>mem.set(k,String(v))};assert.equal(m.migrateRenamedTags(st),3);assert.deepEqual(JSON.parse(mem.get('mochi.fav.chars.v1')),['eraser head (boku no hero academia)','yor briar']);assert.deepEqual(JSON.parse(mem.get('mochi.hand.v1')),{tags:['no legwear'],weights:{'no legwear':1.2}});const shots=JSON.parse(mem.get('mochi.shots.v1'));assert.equal(shots[0].positive,'1girl, missing legwear, solo','what was sent stays as sent');assert.deepEqual(shots[0].mine,['no legwear']);assert.deepEqual(JSON.parse(mem.get('other.key')),['missing legwear'],'only mochi.* keys');mem.set('mochi.fav.chars.v1',JSON.stringify(['aizawa shota']));assert.equal(m.migrateRenamedTags(st),0,'runs once');for(const f of ['app','fuse','book','album']){const s=src('web6/'+f+'.js');assert.equal(s.match(/^import .*$/m)[0],'import "./tag-renames.js";',f+'.js must import tag-renames.js first');}});

// 手機走 http 沒有 Web Locks，兩個分頁都會接著印排著的那張：排進來就取好編號、存起來，接著印沿用同一個，伺服器只畫一次。
test('a waiting shot keeps its reserved job id across a reload, and the resumed request reuses it',async()=>{const shot={id:'w2',positive:'x',seed:1};let idle;const ended=new Promise(r=>idle=r);const bodies=[];globalThis.fetch=async(u,o)=>{bodies.push(JSON.parse(o.body));return response(JSON.parse(o.body).job);};const gen=createGenerator({payload:()=>({}),update(){},idle});
gen.enqueue(shot);const reserved=shot._reserved;assert.ok(reserved,'enqueue picks the id');store.saveShots([{...shot,status:'queued',job:null}]);const back=store.loadShots().find(s=>s.id==='w2');assert.equal(back.reserved,reserved);await ended;assert.equal(bodies[0].job,reserved);
let idle2;const ended2=new Promise(r=>idle2=r);const gen2=createGenerator({payload:()=>({}),update(){},idle:idle2});gen2.enqueue(back,{reserved:back.reserved});await ended2;assert.equal(bodies[1].job,reserved,'the second tab sends the same id');});
test('a Hires queued behind another one is saved and requeued with the same id after a reload',async()=>{const hires=await moduleOf('web6/hires.js',`const el=()=>{}; const currentHiresSampling=()=>({steps:20}); const createGenerator=h=>globalThis.queuedGen(h);\n`);const enq=[];globalThis.queuedGen=h=>({enqueue:(t,o={})=>{t._reserved=o.reserved||'fresh-'+enq.length;enq.push(t);h.update(t);},resume(){}});let saves=0;const runner=hires.createHires({update(){},save(){saves++;}});
const t={positive:'x',image:'/base',width:1024,height:1024};assert.equal(runner.start(t,'deep',2),true);assert.ok(saves>=1,'saved right away');const saved=store.hiresJobOf(t);assert.equal(saved.job,null);assert.equal(saved.reserved,'fresh-0');assert.equal(saved.mode,'deep');assert.ok(Number.isFinite(saved.seed));
const u={positive:'x',image:'/base',width:1024,height:1024};assert.equal(runner.resume(u,saved),true);assert.equal(enq[1]._reserved,'fresh-0');assert.equal(enq[1].seed,saved.seed);assert.equal(u.hi.status,'queued');});
// 第五輪 Astra：別的分頁開的 Hires（這頁手上沒有那個工作），按停要照伺服器的工作編號停掉，不是只清掉狀態。
test('stopping a hires started in another tab cancels it on the server',async()=>{const hires=await moduleOf('web6/hires.js',`const el=()=>{}; const currentHiresSampling=()=>({}); const createGenerator=h=>globalThis.hiresGenerator(h);\n`);const sent=[];globalThis.hiresGenerator=()=>({enqueue(){},cancelOne(){sent.push('local');},cancelRemote:(job,pid)=>sent.push([job,pid])});const runner=hires.createHires({update(){}});const target={positive:'x',image:'/base',hi:{task:'other-tab',job:'J1',promptId:'P1',status:'running'}};runner.cancel(target);assert.deepEqual(sent,[['J1','P1']]);assert.equal(target.hi,null);});

// 2026-12-25：一次 1 張的無限抽，每輪都是新的 pump：送出就失敗的要數得到三張。人按的、Hires 每次重新數。
const failing = () => { globalThis.fetch = async () => new Response(JSON.stringify({ error: 'x' }), { status: 400 }); };
test('auto rounds of one shot stop after three straight failures, manual ones never add up', async () => {
  failing(); let sent = 0, stopped = 0, gen, end; const ended = new Promise((r) => (end = r));
  const next = (auto) => { sent++; gen.enqueue({ positive: 'x', seed: sent }, { auto }); };
  gen = createGenerator({ payload: () => ({}), update() {}, stopped() { stopped++; end(); }, idle() { if (!stopped && sent < 12) setTimeout(() => next(true), 0); else end(); } });
  next(false); await ended; assert.equal(sent, 3); assert.equal(stopped, 1);
  let by = 0, stop2 = 0, idle2; gen = createGenerator({ payload: () => ({}), update() {}, stopped() { stop2++; }, idle: () => idle2() });
  for (; by < 5; by++) { const w = new Promise((r) => (idle2 = r)); gen.enqueue({ positive: 'x', seed: by }); await w; }
  assert.equal(stop2, 0);
});
test('a checkpoint the server swapped is written back and announced once; a moved folder is not a swap', async () => {
  const said = []; const make = async (ckpt, got) => { let idle; const w = new Promise((r) => (idle = r)); const s = { positive: 'x', seed: 1, ckpt };
    globalThis.fetch = async () => new Response('event: done\ndata: ' + JSON.stringify({ image: '/i', ckpt: got }) + '\n\n', { headers: { 'X-Gen-Job': 'j' } });
    const gen = createGenerator({ payload: () => ({}), update() {}, idle, ckptSwapped: (a, b) => said.push([a, b]) }); gen.enqueue(s); await w; return s.ckpt; };
  assert.equal(await make('A/gone.safetensors', 'Illu/wai.safetensors'), 'Illu/wai.safetensors');
  assert.equal(await make('A/wai.safetensors', 'Illu/WAI.safetensors'), 'A/wai.safetensors');
  assert.equal(await make(null, 'Illu/wai.safetensors'), null);
  assert.deepEqual(said, [['A/gone.safetensors', 'Illu/wai.safetensors']]);
});

// 2026-12-28：三個分頁一起連續印，瀏覽器的 6 條連線被佔滿，別的墨池頁打不開。全部分頁合計最多 4 條一直開著。
test('every tab together keeps at most four print streams open; the others look in now and then and still finish', async () => {
  const held = new Set();
  const locks = {
    request: async (name, opt, fn) => {
      if (held.has(name)) return fn(null);
      held.add(name);
      try { return await fn({ name }); } finally { held.delete(name); }
    },
  };
  const { streamSlot, createGenerator: make } = await moduleOf('web6/gen.js', 'const escapeForComfy = s => s;\n');
  const got = [];
  for (let i = 0; i < 6; i++) got.push(await streamSlot(locks));
  assert.deepEqual(got.map(Boolean), [true, true, true, true, false, false]);
  got[1]();
  await tick();
  assert.ok(await streamSlot(locks), 'a finished print gives its place back');
  assert.ok(await streamSlot(null), 'no Web Locks (plain http on the LAN): no limit, as before');
  // 位子都滿了：這張看一眼就放掉連線，過一下接上去，最後還是拿到成品。
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks, configurable: true });
  let calls = 0, open = 0, most = 0, idle;
  const ended = new Promise((r) => (idle = r));
  const urls = [];
  globalThis.fetch = async (u, o) => {
    calls++; urls.push(u); open++; most = Math.max(most, open);
    if (calls === 3) { open--; return response('j', [['done', { image: '/image', seed: 5 }]]); }
    const s = liveStream('j');
    s.push(calls === 1 ? 'queued' : 'progress', calls === 1 ? { prompt_id: 'p' } : { value: 3, max: 10 });
    const enc = s.res.body.getReader();
    const body = new ReadableStream({
      pull: async (c) => { const { value } = await enc.read(); if (value) c.enqueue(value); },
      start: (c) => o.signal.addEventListener('abort', () => { open--; c.error(new DOMException('x', 'AbortError')); }),
    });
    return new Response(body, { headers: { 'X-Gen-Job': 'j' } });
  };
  const shot = { positive: 'x', seed: 5 };
  const notes = [];
  make({ payload: () => ({}), update: (s) => notes.push(s.note), idle }).enqueue(shot);
  await ended;
  delete globalThis.navigator.locks;
  assert.equal(shot.status, 'done');
  assert.equal(most, 1);
  assert.deepEqual(urls, ['/api/gen', '/api/gen/attach?job=j&since=1', '/api/gen/attach?job=j&since=2']);
  assert.ok(notes.includes('繪製 3/10'));
  assert.ok(!notes.some((n) => /斷了|沒有回應/.test(n)), 'letting go on purpose is not an error');
});
