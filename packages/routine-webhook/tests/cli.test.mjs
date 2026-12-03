import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const cli = new URL('../bin/nia-routine-webhook.mjs', import.meta.url).pathname;
function run(args, env = {}, input = '', timeout) {
  return new Promise((resolve, reject) => {
    const child=spawn(process.execPath,[cli,...args],{env:{...process.env,NIA_ROUTINE_ID:'',NIA_ROUTINE_WEBHOOK_SECRET:'',...env},stdio:['pipe','pipe','pipe'],timeout,killSignal:'SIGKILL'});
    let stdout='',stderr='';child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);child.on('error',reject);
    child.on('close',code=>resolve({code,stdout,stderr}));child.stdin.end(input);
  });
}
const json=(res,value,code=200)=>{res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
test('CLI init, stdin/send, filtered listen --once, profiles, rotate-secret and delete', {timeout:15000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'routine-cli-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  let origin,secret='whsec_demo_original';let patch,created,deleted=false,sent,acks=[];
  const routine=()=>({routineId:'routine1',teamId:'team1',agentSlug:'ops-agent',agentName:'ops-agent',name:'Order Dispatch',task:'Check inventory',enabled:true,autoApproveReply:true,connectMac:created?.connectMac ?? true,webhookUrl:`${origin}/api/webhook/routine/routine1`,webhookSecret:secret,createdAt:'2026-11-13T00:00:00.000Z',updatedAt:'2026-11-13T00:00:00.000Z'});
  const server=http.createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks).toString();const body=raw?JSON.parse(raw):undefined;
    if(req.url==='/api/agent-connect/start')return json(res,{connectId:'c',connectCode:'A7F39C2B',pollSecret:'poll-secret',clientLabel:body.clientLabel,expiresInSeconds:600,verificationUrl:`${origin}/connect/A7F39C2B`});
    if(req.url.startsWith('/api/agent-connect/status'))return json(res,{status:'approved',teamId:'team1',agentSlug:'ops-agent',agentName:'ops-agent',issuer:origin,audience:'nia-teams-workload',expiresInSeconds:3600,workloadToken:'setup-token-not-for-disk'});
    if(req.url==='/api/webhook/routine/routine1') {sent=body;assert.ok(req.headers['x-hub-signature-256']);return json(res,{accepted:true,teamId:'team1',groupChatId:'chat1',messageId:'message1'});}
    assert.equal(req.headers.authorization,'Bearer setup-token-not-for-disk');
    if(req.method==='POST'){created=body;return json(res,{ok:true,routine:routine()},201);}
    if(req.method==='PATCH'){patch=body;secret='whsec_demo_rotated';return json(res,{ok:true,routine:routine()});}
    if(req.method==='DELETE'){deleted=true;return json(res,{ok:true,routineId:'routine1'});}
    json(res,{},404);
  });
  const sockets=new Set();server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  const wss=new WebSocketServer({server,path:'/ws'});wss.on('connection',ws=>ws.on('message',raw=>{
    const m=JSON.parse(raw);if(m.type==='routine_auth'){
      assert.equal(m.secret,secret);assert.equal(m.cursor,null);
      ws.send(JSON.stringify({type:'routine_auth_ok',routineId:'routine1',cursor:null}));
      for(const [eventId,topicKey,cursor]of [['e0','other:1','c0'],['e1','order:1042','c1'],['e2','order:1042','c2']])ws.send(JSON.stringify({type:'routine.reply',routineId:'routine1',eventId,topicKey,cursor,content:'Inventory synchronized.',createdAt:'2026-11-13T00:00:00.000Z'}));
    }else if(m.type==='routine_cursor')acks.push(m.cursor);
  }));
  server.listen(0,'127.0.0.1');await once(server,'listening');origin=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{for(const s of sockets)s.destroy();for(const s of wss.clients)s.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));});
  const common=['--config-dir',dir,'--profile','dispatch'];
  const init=await run(['init',...common,'--server',origin,'--name','Order Dispatch','--task','Check inventory','--auto-approve-reply']);
  assert.equal(init.code,0,init.stderr);assert.ok(init.stderr.includes('/connect/A7F39C2B'));assert.equal(JSON.parse(init.stdout).routineId,'routine1');assert.ok(!init.stdout.includes(secret));
  assert.equal(created.connectMac,true);assert.equal(JSON.parse(init.stdout).connectMac,true);
  assert.equal((await stat(join(dir,'credentials.json'))).mode&0o777,0o600);
  const send=await run(['send',...common,'--topic-key','order:1042','--title','Order #1042','--payload','{"order":1042}','--context-keys','order'],'','Check inventory');
  assert.equal(send.code,0,send.stderr);assert.equal(JSON.parse(send.stdout).accepted,true);assert.equal(sent.message,'Check inventory');assert.equal(sent.title,'Order #1042');
  const oneWay=await run(['send',...common,'--topic-key','order:1042','--message','Work in GroupChat','--return','none']);
  assert.equal(oneWay.code,0,oneWay.stderr);assert.equal(JSON.parse(oneWay.stdout).accepted,true);assert.deepEqual(sent.source.return,{type:'none'});
  const listen=await run(['listen',...common,'--once','--topic-key','order:1042','--timeout-ms','3000']);assert.equal(listen.code,0,listen.stderr);
  assert.equal(listen.stdout.trim().split('\n').length,1);assert.equal(JSON.parse(listen.stdout).eventId,'e1');assert.deepEqual(acks,['c0','c1']);
  let data=JSON.parse(await readFile(join(dir,'credentials.json'),'utf8'));assert.equal(data.profiles.dispatch.cursor,'c1');assert.equal(data.profiles.dispatch.connectMac,true);
  const profiles=await run(['profiles',...common]);assert.equal(profiles.code,0);assert.ok(profiles.stdout.includes('[REDACTED]'));assert.ok(!profiles.stdout.includes(secret));
  const rotate=await run(['rotate-secret',...common]);assert.equal(rotate.code,0,rotate.stderr);assert.deepEqual(patch,{rotateSecret:true});
  data=JSON.parse(await readFile(join(dir,'credentials.json'),'utf8'));assert.equal(data.profiles.dispatch.webhookSecret,'whsec_demo_rotated');assert.equal(data.profiles.dispatch.cursor,'c1');assert.equal(data.profiles.dispatch.connectMac,true);
  assert.ok(!JSON.stringify(data).includes('setup-token'));
  for(const [flag,expected] of [['--no-connect-mac',false],['--connect-mac',true]]) {
    const result=await run(['init',...common,'--server',origin,'--name','Order Dispatch','--task','Check inventory',flag]);
    assert.equal(result.code,0,result.stderr);assert.equal(created.connectMac,expected);assert.equal(JSON.parse(result.stdout).connectMac,expected);
    const saved=JSON.parse(await readFile(join(dir,'credentials.json'),'utf8'));assert.equal(saved.profiles.dispatch.connectMac,expected);
  }
  const del=await run(['delete',...common]);assert.equal(del.code,0,del.stderr);assert.ok(deleted);assert.deepEqual(JSON.parse(await readFile(join(dir,'credentials.json'),'utf8')).profiles,{});
});

test('CLI environment-only send never creates config directory; errors are nonzero',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'routine-env-'));t.after(()=>rm(dir,{recursive:true,force:true}));const missing=join(dir,'must-not-exist');
  const server=http.createServer((req,res)=>json(res,{accepted:true,teamId:'t',groupChatId:'g',messageId:'m'}));server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise(r=>server.close(r)));
  const result=await run(['send','--topic-key','order:1','--message','Check','--config-dir',missing],{NIA_ROUTINE_ID:'routine1',NIA_ROUTINE_WEBHOOK_SECRET:'whsec_test',NIA_TEAMS_URL:`http://127.0.0.1:${server.address().port}`});
  assert.equal(result.code,0,result.stderr);await assert.rejects(stat(missing),{code:'ENOENT'});
  const bad=await run(['init','--name','x']);assert.equal(bad.code,1);assert.match(bad.stderr,/--task/);
  const conflict=await run(['init','--name','x','--task','x','--connect-mac','--no-connect-mac','--server',`http://127.0.0.1:${server.address().port}`,'--config-dir',missing]);
  assert.equal(conflict.code,1);assert.match(conflict.stderr,/Choose one Mac connection mode/);assert.equal(conflict.stdout,'');
  await assert.rejects(stat(missing),{code:'ENOENT'});
  const help=await run(['--help']);assert.equal(help.code,0);assert.match(help.stdout,/rotate-secret/);assert.match(help.stdout,/\[--connect-mac\|--no-connect-mac\]/);
});

test('CLI send supports all wake flags without changing omitted wake', async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push(JSON.parse(Buffer.concat(chunks).toString()));
    json(res, { accepted: true, teamId: 't', groupChatId: 'g', messageId: 'm' });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(r => server.close(r)));
  const env = { NIA_ROUTINE_ID: 'routine1', NIA_ROUTINE_WEBHOOK_SECRET: 'whsec_fixture',
    NIA_TEAMS_URL: `http://127.0.0.1:${server.address().port}` };
  const send = ['send', '--topic-key', 'order:1042', '--message', 'Inventory update'];
  for (const flags of [[], ['--no-wake'], ['--no-wake', '--return', 'none'], ['--wake'], ['--wake-human'], ['--wake-human', '--return', 'none']]) {
    const result = await run([...send, ...flags], env);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).accepted, true);
  }
  assert.ok(!Object.hasOwn(calls[0], 'wake'));
  assert.deepEqual(calls.map(body => [body.wake, body.source.return.type]), [
    [undefined, 'wss'], [false, 'none'], [false, 'none'], [true, 'wss'], ['human', 'none'], ['human', 'none'],
  ]);
  const conflicts = [
    ['--no-wake', '--wake'], ['--wake', '--wake-human'], ['--wake-human', '--no-wake'],
    ['--wake', '--wake-human', '--no-wake'],
  ];
  for (const [args, error] of [
    ...conflicts.map(flags => [[...send, ...flags], /Choose only one of --wake, --wake-human, or --no-wake/]),
    [[...send, '--no-wake', '--return', 'wss'], /wake: false requires return type none/],
    [[...send, '--no-wake', '--return', 'https://example.com/routine'], /wake: false requires return type none/],
    [[...send, '--wake-human', '--return', 'wss'], /wake: "human" requires return type none/],
    [[...send, '--wake-human', '--return', 'https://example.com/routine'], /wake: "human" requires return type none/],
    [['listen', '--no-wake'], /only accepted by send/],
    [['listen', '--wake-human'], /only accepted by send/],
  ]) {
    const result = await run(args, env, '', 3000);
    assert.equal(result.code, 1);
    assert.match(result.stderr, error);
    assert.equal(result.stdout, '');
  }
  assert.equal(calls.length, 6, 'invalid flag combinations never send');
  assert.match((await run(['send', '--help'])).stdout, /\[--wake\|--wake-human\|--no-wake\]/);
});

test('CLI listen --once and --timeout-ms exit when peers ignore close frames', {timeout:8000},async t=>{
  let deliver=true;
  const server=http.createServer();
  const sockets=new Set();server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  const wss=new WebSocketServer({server,path:'/ws'});
  wss.on('connection',ws=>ws.on('message',raw=>{
    if(JSON.parse(raw).type==='routine_auth'){
      ws.send(JSON.stringify({type:'routine_auth_ok',routineId:'routine1',cursor:null}));
      if(deliver)ws.send(JSON.stringify({type:'routine.reply',routineId:'routine1',eventId:'e1',topicKey:'order:1042',cursor:'c1',content:'Done.',createdAt:'2026-11-13T00:00:00.000Z'}));
      ws._socket.pause();
    }
  }));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{for(const s of sockets)s.destroy();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));});
  const env={NIA_ROUTINE_ID:'routine1',NIA_ROUTINE_WEBHOOK_SECRET:'whsec_fixture',NIA_TEAMS_URL:`http://127.0.0.1:${server.address().port}`};
  const onceResult=await run(['listen','--once','--timeout-ms','3000'],env,'',2500);
  assert.equal(onceResult.code,0,onceResult.stderr);assert.equal(JSON.parse(onceResult.stdout).eventId,'e1');
  deliver=false;
  const timeoutResult=await run(['listen','--timeout-ms','250'],env,'',2500);
  assert.equal(timeoutResult.code,1,timeoutResult.stderr);assert.match(timeoutResult.stderr,/Listen timed out/);
});

test('persistent listen omits the default deadline; --once and --timeout-ms retain deadlines', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-listen-timer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = join(dir, 'clock.mjs');
  await writeFile(clock, `
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 600000 ? 150 : ms, ...args);
  `);
  const server = http.createServer();
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', ws => ws.on('message', raw => {
    if (JSON.parse(raw).type === 'routine_auth') ws.send(JSON.stringify({ type: 'routine_auth_ok', routineId: 'routine1' }));
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([new Promise(resolve => wss.close(resolve)), new Promise(resolve => server.close(resolve))]);
  });
  const env = { ...process.env, NODE_OPTIONS: `--import=${clock}`, NIA_ROUTINE_ID: 'routine1',
    NIA_ROUTINE_WEBHOOK_SECRET: 'whsec_fixture', NIA_TEAMS_URL: `http://127.0.0.1:${server.address().port}` };
  const peer = once(wss, 'connection');
  const active = spawn(process.execPath, [cli, 'listen'], { env, stdio: 'ignore' });
  t.after(() => active.kill('SIGKILL'));
  const exit = once(active, 'close');
  await peer;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(active.exitCode, null);
  active.kill('SIGTERM');
  assert.deepEqual(await exit, [0, null]);
  for (const flags of [['--once'], ['--timeout-ms', '100']]) {
    const result = await run(['listen', ...flags], env, '', 2500);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Listen timed out/);
  }
});

const ndjson = ['send', '--ndjson'];
const fixtureKey = topicKey => `fixture:${topicKey}`;
const event = (topicKey, fields = {}) => ({ topicKey, message: `Message for ${topicKey}`, idempotencyKey: fixtureKey(topicKey), ...fields });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const encode = events => events.map(value => JSON.stringify(value) + '\n').join('');
const accepted = topicKey => ({ accepted: true, teamId: 't', groupChatId: 'g', messageId: `m:${topicKey}` });
const receipt = (topicKey, idempotencyKey = fixtureKey(topicKey)) => ({ ok: true, ...accepted(topicKey), topicKey, idempotencyKey });
function failure(error, retryable = false, details = {}) {
  const { topicKey, idempotencyKey = topicKey === undefined ? undefined : fixtureKey(topicKey), ...status } = details;
  return { ok: false, error, retryable, ...status, topicKey, idempotencyKey: idempotencyKey ?? undefined };
}

async function ndjsonServer(t, respond = (req, res, topicKey) => json(res, accepted(topicKey))) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    calls.push({ body, headers: req.headers });
    respond(req, res, body.source.topicKey);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { calls, env: { NIA_ROUTINE_ID: 'routine1', NIA_ROUTINE_WEBHOOK_SECRET: 'whsec_fixture',
    NIA_TEAMS_URL: `http://127.0.0.1:${server.address().port}` } };
}

function streamNdjson(t, env, stdio = ['pipe', 'pipe', 'pipe']) {
  const child = spawn(process.execPath, [cli, ...ndjson], { env: { ...process.env, ...env }, stdio,
    timeout: 4000, killSignal: 'SIGKILL' });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', chunk => stderr += chunk);
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  return { child, closed, lines, stderr: () => stderr };
}

test('CLI NDJSON batch sends FIFO with SDK options and skips blank lines without writing a spool', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-ndjson-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missing = join(dir, 'no-spool');
  const { env, calls } = await ndjsonServer(t);
  const events = [event('agent', { wake: true, title: 'Run', payload: { count: 2 }, contextKeys: ['count'], idempotencyKey: 'batch-agent-01' }),
    event('human', { wake: 'human', return: { type: 'none' } }), event('silent', { wake: false })];
  const input = `\r\n  \t\r\n${encode(events.slice(0, 2)).replaceAll('\n', '\r\n')}\n${JSON.stringify(events[2])}`;
  assert.deepEqual(await run([...ndjson, '--config-dir', missing, '--server', env.NIA_TEAMS_URL], env, input, 3000),
    { code: 0, stdout: encode(events.map(({ topicKey, idempotencyKey }) => receipt(topicKey, idempotencyKey))), stderr: '' });
  assert.deepEqual(calls.map(({ body }) => [body.source.topicKey, body.wake, body.source.return]), [
    ['agent', true, { type: 'wss' }], ['human', 'human', { type: 'none' }], ['silent', false, { type: 'none' }],
  ]);
  assert.deepEqual(calls[0].body, { protocol: 'nia-routine-source-v1', message: events[0].message, wake: true, title: 'Run',
    source: { type: 'external-agent', topicKey: 'agent', return: { type: 'wss' } }, payload: { count: 2 } });
  assert.equal(calls[0].headers['x-nia-context-keys'], 'count');
  assert.equal(calls[0].headers['idempotency-key'], 'batch-agent-01');
  assert.match(calls[0].headers['x-hub-signature-256'], /^sha256=[a-f0-9]{64}$/);
  assert.deepEqual(await run(ndjson, env, '\n  \t\n', 3000), { code: 0, stdout: '', stderr: '' });
  assert.equal(calls.length, 3);
  await assert.rejects(stat(missing), { code: 'ENOENT' });
});

test('CLI NDJSON flushes each receipt before stdin closes', { timeout: 6000 }, async t => {
  const { env, calls } = await ndjsonServer(t);
  const { child, closed, lines, stderr } = streamNdjson(t, env);
  for (const topicKey of ['first', 'second']) {
    child.stdin.write(encode([event(topicKey, { idempotencyKey: undefined })]));
    const line = await lines.next();
    const key = calls.at(-1).headers['idempotency-key'];
    assert.match(key, uuid);
    assert.deepEqual(line, { value: JSON.stringify(receipt(topicKey, key)), done: false });
    assert.equal(child.stdin.writableEnded, false);
  }
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  assert.equal((await lines.next()).done, true);
  assert.equal(stderr(), '');
  assert.deepEqual(calls.map(({ body }) => body.source.topicKey), ['first', 'second']);
});

test('CLI NDJSON isolates failures and classifies retries without echoing response bodies', { timeout: 8000 }, async t => {
  const { env, calls } = await ndjsonServer(t, (req, res, topicKey) => {
    switch (topicKey) {
      case 'client-error': return json(res, { token: 'secret-response-body' }, 400);
      case 'rate-limited': return json(res, { token: 'secret-response-body' }, 429);
      case 'server-error': return json(res, { token: 'secret-response-body' }, 503);
      case 'network-error': return req.socket.destroy();
      case 'truncated-response':
        res.writeHead(200, { 'Content-Length': 100 });
        return res.end('secret-partial-response', () => req.socket.destroy());
      case 'redirect': res.writeHead(307, { location: '/must-not-follow' }); return res.end('secret-response-body');
      case 'bad-response': res.writeHead(200); return res.end('secret-response-body');
      case 'null-response': return json(res, null);
      default: return json(res, accepted(topicKey));
    }
  });
  const input = '{"whsec_input_secret":\n' + encode([null, [], 42, 'text', { message: 'Missing topic', idempotencyKey: fixtureKey('missing-topic') }, { topicKey: 'missing', idempotencyKey: fixtureKey('missing') },
    event('payload', { payload: null }), event('context', { contextKeys: [42] }), event('title', { title: 42 }),
    event('key', { idempotencyKey: 12345678 }), event('null-key', { idempotencyKey: null }),
    event('invalid-key', { idempotencyKey: 'short' }), event('delivery', { return: null }),
    event('callback', { return: { type: 'callback', url: 'https://user:secret@example.test' } }),
    event('unknown', { whsec_input_secret: true }), event('wake', { wake: 'human', return: { type: 'wss' } }),
    event('client-error'), event('rate-limited'), event('server-error', { idempotencyKey: undefined }),
    event('network-error'), event('truncated-response'), event('redirect'), event('bad-response'),
    event('null-response'), event('recovered')]);
  const result = await run(ndjson, env, input, 4000);
  const attempts = calls.filter(({ body }) => body.source.topicKey === 'server-error');
  const key = attempts[0].headers['idempotency-key'];
  assert.match(key, uuid);
  assert.deepEqual(attempts.map(({ headers }) => headers['idempotency-key']), [key, key, key]);
  const results = [failure('Invalid JSON'), ...Array.from({ length: 4 }, () => failure('Expected a JSON object')),
    failure('Invalid topicKey', false, { idempotencyKey: fixtureKey('missing-topic') }), failure('message is required', false, { topicKey: 'missing' }),
    failure('payload must be an object', false, { topicKey: 'payload' }),
    failure('contextKeys must be an array of strings', false, { topicKey: 'context' }),
    failure('title must be a string', false, { topicKey: 'title' }),
    failure('idempotencyKey must be a string', false, { topicKey: 'key', idempotencyKey: null }),
    failure('idempotencyKey must be a string', false, { topicKey: 'null-key', idempotencyKey: null }),
    failure('Invalid Idempotency-Key', false, { topicKey: 'invalid-key', idempotencyKey: 'short' }),
    failure('Invalid return type', false, { topicKey: 'delivery' }),
    failure('Expected a clean HTTPS origin or loopback HTTP URL', false, { topicKey: 'callback' }),
    failure('Unknown SendOptions field', false, { topicKey: 'unknown' }),
    failure('wake: "human" requires return type none', false, { topicKey: 'wake' }),
    failure('HTTP request failed (400)', false, { status: 400, topicKey: 'client-error' }),
    failure('HTTP request failed (429)', true, { status: 429, topicKey: 'rate-limited' }),
    failure('HTTP request failed (503)', true, { status: 503, topicKey: 'server-error', idempotencyKey: key }),
    failure('Network request failed', true, { topicKey: 'network-error' }),
    failure('Network request failed', true, { topicKey: 'truncated-response' }),
    failure('Redirects are not allowed', false, { topicKey: 'redirect' }),
    failure('Invalid JSON response', false, { topicKey: 'bad-response' }),
    failure('Invalid invocation response', false, { topicKey: 'null-response' }), receipt('recovered')];
  assert.deepEqual(result, { code: 1, stdout: encode(results), stderr: '' });
  assert.deepEqual(calls.map(({ body }) => body.source.topicKey), [
    'client-error', 'rate-limited', 'server-error', 'server-error', 'server-error', 'network-error', 'network-error', 'network-error',
    'truncated-response', 'redirect', 'bad-response', 'null-response', 'recovered',
  ]);
  assert.equal(calls[1].headers['idempotency-key'], fixtureKey('rate-limited'));
});

test('CLI NDJSON MCP declarations require a listener ID only when attaching servers', { timeout: 8000 }, async t => {
  const { env, calls } = await ndjsonServer(t);
  const servers = [{ name: 'resolver', instructions: 'Look up inventory' }];
  const dynamic = event('dynamic', { mcpServers: servers });
  const empty = event('empty', { mcpServers: [] });
  const defaultMcp = event('default');
  assert.deepEqual(await run([...ndjson, '--client-id', 'workstation'], env, encode([dynamic]), 3000),
    { code: 0, stdout: encode([receipt('dynamic')]), stderr: '' });
  assert.deepEqual(await run([...ndjson, '--client-id', 'workstation', '--mcp', 'inventory=node'], env,
    encode([defaultMcp, empty]), 3000), { code: 0, stdout: encode([receipt('default'), receipt('empty')]), stderr: '' });
  assert.deepEqual(await run(ndjson, env, encode([dynamic, empty]), 3000), { code: 1,
    stdout: encode([failure("send with local MCP requires the listener's --client-id", false, { topicKey: 'dynamic' }), receipt('empty')]), stderr: '' });
  assert.deepEqual(calls.map(({ body }) => body.source.mcp), [
    { clientId: 'workstation', servers }, { clientId: 'workstation', servers: [{ name: 'inventory' }] }, undefined, undefined,
  ]);
});

test('CLI accepts --ndjson only on send with no per-event flags and non-terminal stdin', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-ndjson-tty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tty = join(dir, 'tty.mjs');
  await writeFile(tty, 'process.stdin.isTTY = true;');
  assert.match((await run(['send', '--help'])).stdout, /send --ndjson/);
  for (const command of ['init', 'listen', 'profiles', 'rotate-secret', 'delete']) {
    assert.deepEqual(await run([command, '--ndjson'], {}, '', 2000),
      { code: 1, stdout: '', stderr: 'Error: --ndjson is only accepted by send\n' });
  }
  for (const flags of [['--topic-key', 'x'], ['--message', ''], ['--title', 'x'], ['--payload', '{}'],
    ['--context-keys', 'x'], ['--idempotency-key', 'fixture1'], ['--wake'], ['--wake-human'], ['--no-wake'], ['--return', 'none']]) {
    assert.deepEqual(await run([...ndjson, ...flags], {}, '', 2000),
      { code: 1, stdout: '', stderr: `Error: --ndjson cannot be combined with ${flags[0]}\n` });
  }
  assert.deepEqual(await run(ndjson, { NODE_OPTIONS: `--import=${tty}` }, '', 2000),
    { code: 1, stdout: '', stderr: 'Error: Pipe NDJSON lines to stdin\n' });
});

test('CLI NDJSON finishes the in-flight request and skips queued lines on SIGINT and SIGTERM', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'routine-ndjson-signal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observe = join(dir, 'observe.mjs');
  // Acknowledge delivery over IPC so the server does not answer before the child's signal handlers run.
  await writeFile(observe, `for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.send(signal));`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    let respond;
    const inFlight = new Promise(resolve => { respond = resolve; });
    const { env, calls } = await ndjsonServer(t, (req, res, topicKey) => respond(() => json(res, accepted(topicKey))));
    const { child, closed, lines, stderr } = streamNdjson(t, { ...env, NODE_OPTIONS: `--import=${observe}` }, ['pipe', 'pipe', 'pipe', 'ipc']);
    child.stdin.write(encode([event('in-flight'), event('queued')]));
    const reply = await inFlight;
    const delivered = once(child, 'message');
    assert.equal(child.kill(signal), true);
    const [observed] = await delivered;
    assert.equal(observed, signal);
    reply();
    assert.deepEqual(await lines.next(), { value: JSON.stringify(receipt('in-flight')), done: false });
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await lines.next()).done, true);
    assert.equal(stderr(), '');
    assert.deepEqual(calls.map(({ body }) => body.source.topicKey), ['in-flight']);
  }
});
