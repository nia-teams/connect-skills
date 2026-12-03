#!/usr/bin/env node
import { HttpError, NetworkError, serverOrigin } from '../dist/http.js';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { RoutineWebhookClient, CredentialStore, initializeRoutine, withProvisioning, routineProfile } from '../dist/index.js';

const help = `nia-routine-webhook <init|send|listen|profiles|rotate-secret|delete>
  init --name NAME --task TEXT [--auto-approve-reply|--require-reply-approval] [--connect-mac|--no-connect-mac]
  send --topic-key KEY [--message TEXT | stdin] [--title TEXT] [--payload JSON]
       [--context-keys k1,k2] [--wake|--wake-human|--no-wake] [--return wss|none|https://...] [--idempotency-key KEY]
       --wake (default) wakes the Agent.
       --wake-human notifies human members without waking the Agent.
       --no-wake posts silently, creating new topics archived with zero unread.
       With --wake-human or --no-wake, the only return mode is none (the default).
  send --ndjson < events.ndjson
       Read one SDK SendOptions object per line; write one JSON receipt per nonblank line.
       Use shared and local MCP flags only; put event fields in the JSON objects.
       Per-line MCP declarations require the listener's --client-id when nonempty.
       Continue after line errors; exit 1 if any line failed.
  listen [--topic-key KEY] [--once] [--timeout-ms MS]
  listen runs until stopped unless --timeout-ms is set or --once is used (default 600000 ms).
  Local MCP (send/listen): --client-id ID [--mcp NAME=COMMAND] [--mcp-url NAME=URL] [--mcp-config PATH]
  Repeat --mcp and --mcp-url for multiple servers. Use a config file for subprocess arguments.
  Shared: --profile NAME --config-dir DIR --server https://nia-teams.com
  Setup: --label TEXT --timeout-ms 600000
  profiles displays redacted local profiles. rotate-secret and delete require browser approval.
`;
const strings = ['name','task','profile','config-dir','server','label','timeout-ms','topic-key','message','title','payload','context-keys','return','idempotency-key','client-id','mcp-config'];
const wakeModes = { wake: true, 'wake-human': 'human', 'no-wake': false };
const eventFlags = ['topic-key', 'message', 'title', 'payload', 'context-keys', 'idempotency-key', ...Object.keys(wakeModes), 'return'];
const eventFields = new Set(['topicKey', 'message', 'title', 'payload', 'contextKeys', 'wake', 'return', 'idempotencyKey', 'mcpServers']);
async function output(value) {
  await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve()));
}
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validateEvent(event, hasClientId) {
  if (Object.keys(event).some(key => !eventFields.has(key))) throw new Error('Unknown SendOptions field');
  for (const key of ['title', 'idempotencyKey']) {
    if (event[key] !== undefined && typeof event[key] !== 'string') throw new Error(`${key} must be a string`);
  }
  if (event.payload !== undefined && !isObject(event.payload)) throw new Error('payload must be an object');
  if (event.contextKeys !== undefined && (!Array.isArray(event.contextKeys) || event.contextKeys.some(key => typeof key !== 'string'))) {
    throw new Error('contextKeys must be an array of strings');
  }
  const delivery = event.return;
  if (delivery !== undefined) {
    if (!isObject(delivery) || !['none', 'wss', 'callback'].includes(delivery.type)) throw new Error('Invalid return type');
    if (delivery.type === 'callback' && typeof delivery.url !== 'string') throw new Error('Callback URL must be a string');
    if (Object.keys(delivery).some(key => key !== 'type' && !(key === 'url' && delivery.type === 'callback'))) {
      throw new Error('Unknown return field');
    }
  }
  if (Array.isArray(event.mcpServers) && event.mcpServers.length && !hasClientId) {
    throw new Error("send with local MCP requires the listener's --client-id");
  }
}
async function sendReceipt(client, line, hasClientId) {
  let event;
  try { event = JSON.parse(line); }
  catch { return { ok: false, error: 'Invalid JSON', retryable: false }; }
  if (!isObject(event)) return { ok: false, error: 'Expected a JSON object', retryable: false };
  const { topicKey, idempotencyKey = randomUUID() } = event;
  const correlation = {
    ...(typeof topicKey === 'string' ? { topicKey } : {}),
    ...(typeof idempotencyKey === 'string' ? { idempotencyKey } : {}),
  };
  try {
    validateEvent(event, hasClientId);
    const { accepted, teamId, groupChatId, messageId } = await client.send({ ...event, idempotencyKey });
    return { ok: true, accepted, teamId, groupChatId, messageId, ...correlation };
  } catch (error) {
    const http = error instanceof HttpError;
    const retryable = error instanceof NetworkError || (http && (error.status === 429 || error.status >= 500));
    return { ok: false, error: error.message, retryable, ...(http ? { status: error.status } : {}), ...correlation };
  }
}
async function sendNdjson(client, hasClientId) {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let stopped = false;
  const stop = () => { stopped = true; reader.close(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    for await (const line of reader) {
      if (stopped) break; // readline may already have buffered lines.
      if (!line.trim()) continue;
      const receipt = await sendReceipt(client, line, hasClientId);
      if (!receipt.ok) process.exitCode = 1;
      await output(receipt);
    }
  } finally {
    reader.close();
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
  }
}
async function localMcpOptions(values, command) {
  const servers = Object.create(null);
  const add = (name, target) => {
    if (Object.hasOwn(servers, name)) throw new Error('Duplicate local MCP server name');
    servers[name] = target;
  };
  if (values['mcp-config'] !== undefined) {
    let config;
    try { config = JSON.parse(await readFile(values['mcp-config'], 'utf8')); }
    catch { throw new Error('Could not read --mcp-config as JSON'); }
    if (!config?.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
      throw new Error('--mcp-config must contain an mcpServers object');
    }
    for (const [name, target] of Object.entries(config.mcpServers)) {
      if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error('Invalid local MCP target');
      // Standard config files often identify Streamable HTTP by URL without a type.
      add(name, (target.type === 'streamable-http' || (target.type === undefined && target.url !== undefined))
        ? { ...target, type: 'http' } : target);
    }
  }
  for (const [flag, field] of [['mcp', 'command'], ['mcp-url', 'url']]) {
    for (const value of values[flag] ?? []) {
      const equals = value.indexOf('=');
      if (equals <= 0 || equals === value.length - 1) throw new Error(`Use --${flag} NAME=${field.toUpperCase()}`);
      add(value.slice(0, equals), { type: field === 'command' ? 'stdio' : 'http', [field]: value.slice(equals + 1) });
    }
  }
  if (command === 'send' && Object.keys(servers).length && values['client-id'] === undefined) {
    throw new Error("send with local MCP requires the listener's --client-id");
  }
  return { clientId: values['client-id'], mcpServers: servers };
}
async function main() {
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    mcp: { type: 'string', multiple: true }, 'mcp-url': { type: 'string', multiple: true },
    ...Object.fromEntries(strings.map(name => [name, { type: 'string' }])),
    ...Object.fromEntries(['auto-approve-reply','require-reply-approval','connect-mac','no-connect-mac',...Object.keys(wakeModes),'once','ndjson','help'].map(name => [name, { type: 'boolean' }]))
  } });
  const [command] = positionals;
  if (v.ndjson && command !== 'send') throw new Error('--ndjson is only accepted by send');
  if (v.help || !command) { process.stdout.write(help); return; }
  if (positionals.length > 1) throw new Error('Unexpected positional arguments');
  if (v.ndjson) {
    const conflict = eventFlags.find(flag => v[flag] !== undefined);
    if (conflict) throw new Error(`--ndjson cannot be combined with --${conflict}`);
    if (process.stdin.isTTY) throw new Error('Pipe NDJSON lines to stdin');
  }
  const timeoutMs = Number(v['timeout-ms'] ?? 600000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('Invalid timeout-ms');
  if (!['init','send','listen','profiles','rotate-secret','delete'].includes(command)) throw new Error('Unknown command; use --help');
  if (!['send','listen'].includes(command) && ['client-id','mcp','mcp-url','mcp-config'].some(flag => v[flag] !== undefined)) {
    throw new Error('Local MCP flags are only accepted by send and listen');
  }
  const wakeFlags = Object.keys(wakeModes).filter(flag => v[flag]);
  if (wakeFlags.length) {
    if (command !== 'send') throw new Error('--wake, --wake-human, and --no-wake are only accepted by send');
    if (wakeFlags.length > 1) throw new Error('Choose only one of --wake, --wake-human, or --no-wake');
  }
  if (v.server) serverOrigin(v.server);
  const store = new CredentialStore(v['config-dir']);
  const setup = (serverUrl = v.server) => ({ serverUrl, clientLabel: v.label, timeoutMs,
    onVerification: ({ verificationUrl }) => { process.stderr.write(`Open this URL and confirm authorization:\n${verificationUrl}\n`); } });
  if (command === 'init') {
    if (!v.name || !v.task) throw new Error('init requires --name and --task');
    if (v['auto-approve-reply'] && v['require-reply-approval']) throw new Error('Choose one reply approval mode');
    if (v['connect-mac'] && v['no-connect-mac']) throw new Error('Choose one Mac connection mode');
    const p = await initializeRoutine({ ...setup(), name: v.name, task: v.task,
      autoApproveReply: v['auto-approve-reply'] ? true : v['require-reply-approval'] ? false : undefined,
      connectMac: v['no-connect-mac'] ? false : true,
      profile: v.profile, configDir: v['config-dir'] });
    await output({ profile: v.profile ?? 'default', routineId: p.routineId, agentSlug: p.agentSlug, webhookUrl: p.webhookUrl, connectMac: p.connectMac === true }); return;
  }
  if (command === 'profiles') {
    const data = await store.read();
    await output({ defaultProfile: data.defaultProfile, profiles: Object.fromEntries(Object.entries(data.profiles).map(([name, p]) => [name, { ...p, webhookSecret: '[REDACTED]' }])) }); return;
  }
  if (command === 'rotate-secret' || command === 'delete') {
    const p = await store.get(v.profile);
    if (v.server && new URL(v.server).origin !== p.serverUrl) throw new Error('Server must match the saved profile');
    await withProvisioning(setup(p.serverUrl), async api => {
      if (api.teamId !== p.teamId) throw new Error('Authorize the same Agent as the saved profile');
      if (command === 'delete') { await api.delete(p.routineId); await store.remove(v.profile); }
      else {
        const updated = routineProfile(await api.update(p.routineId, { rotateSecret: true }), p.serverUrl);
        await store.save({ ...updated, cursor: p.cursor }, v.profile ?? (await store.read()).defaultProfile);
      }
    });
    await output({ ok: true, routineId: p.routineId }); return;
  }
  // Direct environment configuration does not open or create a credential file.
  const direct = !!process.env.NIA_ROUTINE_ID && !!process.env.NIA_ROUTINE_WEBHOOK_SECRET && !v.profile;
  const p = direct ? undefined : await store.get(v.profile);
  if (p && v.server && new URL(v.server).origin !== p.serverUrl) throw new Error('Server must match the saved profile');
  const mcp = await localMcpOptions(v, command);
  const client = new RoutineWebhookClient({ ...(p ?? { serverUrl: v.server }), ...mcp });
  if (command === 'send') {
    if (v.ndjson) return sendNdjson(client, v['client-id'] !== undefined);
    if (!v['topic-key']) throw new Error('send requires --topic-key');
    let message = v.message;
    if (message === undefined) {
      if (process.stdin.isTTY) throw new Error('Provide --message or pipe stdin');
      const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
      message = Buffer.concat(chunks).toString('utf8');
    }
    const delivery = !v.return ? undefined : ['wss','none'].includes(v.return) ? { type: v.return } : { type: 'callback', url: v.return };
    await output(await client.send({ topicKey: v['topic-key'], message, title: v.title,
      payload: v.payload ? JSON.parse(v.payload) : undefined, contextKeys: v['context-keys']?.split(','),
      wake: wakeModes[wakeFlags[0]], return: delivery, idempotencyKey: v['idempotency-key'] })); return;
  }
  if (command === 'listen') {
    let matched = false, timedOut = false;
    const stream = client.listen({ initialCursor: p?.cursor,
      onReady: Object.keys(mcp.mcpServers).length ? () => process.stderr.write('Local MCP listener ready.\n') : undefined,
      onReply: async reply => {
        if (v['topic-key'] && reply.topicKey !== v['topic-key']) return;
        await output(reply); matched = true;
      },
      persistCursor: async cursor => {
        if (p) await store.setCursor(cursor, v.profile);
      },
      onProcessed: () => { if (v.once && matched) stream.stop(); },
      onError: () => process.stderr.write('Reply stream interrupted; reconnecting.\n')
    });
    const timer = v.once || v['timeout-ms'] !== undefined
      ? setTimeout(() => { timedOut = true; stream.stop(); }, timeoutMs) : undefined;
    const stop = () => stream.stop(); process.on('SIGINT', stop); process.on('SIGTERM', stop);
    try { await stream.run(); } finally { clearTimeout(timer); process.off('SIGINT', stop); process.off('SIGTERM', stop); }
    if (timedOut) throw new Error('Listen timed out'); return;
  }
  throw new Error('Unknown command; use --help');
}
main().catch(error => { process.stderr.write(`Error: ${error.message}\n`); process.exitCode = 1; });
