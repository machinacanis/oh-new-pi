import { startHost } from './host.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-pipeline-'));
const cwd = join(root, 'repo');
mkdirSync(cwd);
const env = { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root,
  OMP_DAEMON_DIR: join(root, 'daemon'), OMP_DAEMON_IDLE_GRACE_MS: '500' };
const run = (file, ...args) => execFileSync(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const cli = (...args) => JSON.parse(run(binary, ...args));
const gates = new Map(['cancel', 'alpha', 'beta'].map(id => [id, Promise.withResolvers()]));
const proceed = Promise.withResolvers();
const consultation = Promise.withResolvers();
const continueConsultation = Promise.withResolvers();
const waitingForCancel = Promise.withResolvers();
const counts = new Map();
let cancel = true;
const modelDir = join(root, '.config/onp/models');
mkdirSync(modelDir, { recursive: true });
writeFileSync(join(modelDir, 'policy.json'), JSON.stringify({
  roles: { worker: 'local', lead: 'design' },
  tiers: [{ name: 'local', models: [{ id: 'lab/loop', note: 'private-note-17' }, { id: 'lab/alt', hint: 'beta files' }] },
    { name: 'design', models: [{ id: 'lab/alt' }] }],
}));
const stopHost = await startHost(binary, env, ['loop', 'alt']);
let issuedFinding = false;
const models = new Map();
const exploring = Promise.withResolvers();
const frontendRequests = [];
const handbacks = new Map();
const pages = { solo: 'design+data', visual: 'design', data: 'data', delegated: 'design+data' };
function frontend({ messages, model }, prompt, card, res) {
  const review = prompt.includes('ONP_REVIEW');
  const probing = card?.scope?.includes('scratch');
  const event = prompt.match(/ONP_LEAD_(DISPATCH|HANDBACK) (.*)/);
  const { id } = card ?? {};
  const result = messages.find(m => m.role === 'tool');
  const tool = (name, args) => ({ tool_calls: [{ index: 0, id: 'call_frontend', type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] });
  if (event) {
    const data = JSON.parse(event[2]);
    assert.equal(model, 'alt');
    assert.equal(data.domain, 'ui');
    assert.equal(data.lead, 'Delta');
    if (event[1] === 'DISPATCH') {
      const decisions = data.tasks.map(({ id }) => {
        assert.ok(Object.hasOwn(pages, id));
        return { task: id, action: 'delegate', reason: 'Independent page work', guidance: 'Keep to page scope' };
      });
      return { content: JSON.stringify({ decisions }) };
    }
    const { task, phase, candidate, handoff } = data;
    assert.ok(Object.hasOwn(pages, task));
    if (phase !== 'handback') {
      assert.ok(['blocked', 'budget'].includes(phase));
      return { content: JSON.stringify({ action: 'escalate', summary: 'Director intervention required' }) };
    }
    assert.equal(handoff, 'private-delivery');
    if (!result) return tool('read', { path: task });
    assert.ok(JSON.stringify(result).includes(pages[task]), `missing ${task} contents in handback`);
    assert.ok(!handbacks.has(task));
    handbacks.set(task, candidate);
    return { content: JSON.stringify({ action: 'ready', summary: 'Page inspected; independent review required' }) };
  }
  if (review) {
    assert.equal(handbacks.get(id), card.candidate);
    assert.equal(model, 'alt');
    assert.doesNotMatch(prompt, /private-delivery|exploration-found/);
    if (!result) return tool('read', { path: id });
    assert.ok(JSON.stringify(result).includes(pages[id]), `missing ${id} contents in review`);
    return { content: JSON.stringify({ verdict: 'pass', evidence: `${id} contains ${pages[id]}` }) };
  }
  if (!prompt.includes('Execute this assignment')) return { content: 'complete' };
  assert.ok(Object.hasOwn(pages, id), prompt);
  assert.equal(model, 'loop');
  if (result) {
    if (id === 'data' && probing) {
      if (messages.filter(m => m.role === 'tool').length === 1) return tool('onp', { args: ['finding','exploration-found','--evidence','scratch:1'] });
      exploring.resolve(res);
      return;
    }
    return { content: 'complete' };
  }
  frontendRequests.push([id, model]);
  assert.doesNotMatch(prompt, /private-delivery/);
  if (id === 'data' && probing) {
    return tool('onp', { args: ['checkpoint'], files: [{path:'scratch',content:'probe\n'}] });
  }
  if (id === 'data') {
    assert.match(prompt, /exploration-found/);
    assert.deepEqual(card.scope, ['data']);
  }
  return tool('onp', { args: ['handoff','private-delivery'], files: [{path:id,content:pages[id] + '\n'}] });
}
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  const text = JSON.stringify(request.messages);
  const prompt = request.messages.filter(m => m.role === 'user').flatMap(m =>
    typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n');
  // Related tasks also carry goals and scopes. Select the top-level assignment only.
  const payload = prompt.match(/(?:Task card \(project data\)|Candidate card): (\{[^\n]*\})/)?.[1];
  const card = payload && JSON.parse(payload);
  const task = card?.goal?.startsWith('build-file-') && card.id;
  if (prompt.includes('ONP_DESIGN_ARCHITECT')) {
    if (!request.messages.some(m => m.role === 'tool')) {
      consultation.resolve();
      await continueConsultation.promise;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const tool_calls = [{ index: 0, id: 'inspect', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'scope.txt' }) } }];
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      res.end(chunk({ role: 'assistant', tool_calls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n');
    } else {
      assert.match(prompt, /clarified-scope/);
      assert.match(text, /observed-baseline/);
      waitingForCancel.resolve(res);
    }
    return;
  }
  const reply = card?.project_goal?.includes('page-fixture') || prompt.includes('ONP_LEAD_')
    ? frontend(request, prompt, card, res) : { content: 'complete' };
  if (!reply) return;
  const delta = { role: 'assistant', ...reply };
  if (task) {
    assert.doesNotMatch(text, /private-note-17/);
    if (cancel && issuedFinding) {
      gates.get('cancel').resolve(res);
      return;
    }
    if (cancel) {
      assert.match(text, /obsolete-format/);
      issuedFinding = true;
      const args = ['finding','newline-required','--evidence','alpha byte check','--experience','format','--version','1'];
      delta.tool_calls = [{ index: 0, id: 'call_report', type: 'function', function: { name: 'onp', arguments: JSON.stringify({ args }) } }];
    } else {
      const { model } = request;
      assert.equal(model, task === 'beta' ? 'alt' : 'loop');
      models.set(task, model);
      if (task === 'alpha') assert.match(text, /newline-required/);
      else assert.doesNotMatch(text, /newline-required/);
      assert.match(text, /corrected-format/);
      assert.doesNotMatch(text, /obsolete-format/);
    }
    const count = 1 + (counts.get(task) ?? 0);
    if (!cancel) counts.set(task, count);
    assert.equal(text.includes('only-for-alpha'), task === 'alpha' && count === 2);
    if (!cancel && count === 1) {
      if (task === 'amended') {
        cli('task', 'unplanned', 'build-file-unplanned', '--node', 'entry', '--owner', 'service', '--scope', 'unplanned', '--accept', 'new requirement', '--seconds', '20');
      } else if (gates.has(task)) {
        gates.get(task).resolve();
        await proceed.promise;
      }
      const files = [{path:task,content:task === 'combined' ? 'alpha\nbeta\n' : task+'\n'}];
      delta.tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'onp', arguments: JSON.stringify({ args:['handoff',`wrote ${task}`],files }) } }];
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  emit(delta, null);
  emit({}, delta.tool_calls ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
});
let host;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(root, 'models.yml'), `providers:
  lab:
    baseUrl: http://127.0.0.1:${server.address().port}/v1
    api: openai-completions
    apiKey: local-test
    models:
      - {id: loop, name: Local, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: alt, name: Alternate, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
`);
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'Local');
  run('git', 'config', 'user.email', 'local@example.invalid');
  writeFileSync(join(cwd, 'scope.txt'), 'observed-baseline');
  run('git', 'add', 'scope.txt');
  run('git', 'commit', '-qm', 'base');
  // RPC verifies the owner's session file before forwarding cancellation or steering.
  host = spawn(binary, ['run', '--', '--mode', 'rpc', '--no-extensions', '--no-title', '--no-prewalk',
    '--no-context-files', '--no-rules', '--no-skills', '--no-lsp', '--only-mcp=onp-none', '--offline', '--model', 'lab/loop', '--thinking', 'off'],
    { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const frames = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const until = async predicate => {
    for (;;) {
      const { value, done } = await frames.next();
      assert.ok(!done, 'RPC closed');
      const frame = JSON.parse(value);
      if (predicate(frame)) return frame;
      if (frame.type === 'extension_ui_request' && frame.method === 'notify' && frame.notifyType === 'error') throw new Error(frame.message);
    }
  };
  let serial = 0;
  function send(type, args) {
    const id = `rpc${++serial}`;
    host.stdin.write(JSON.stringify({ id, type, ...args }) + '\n');
    return id;
  }
  const ui = async pattern => (await until(f => f.type === 'extension_ui_request' && f.method === 'notify' && pattern.test(f.message))).message;
  async function launch(message) {
    send('prompt', { message });
    return JSON.parse(await ui(/^\{"bindings"/)).bindings;
  }
  async function control(type, subagentId, message) {
    const id = send(type, { subagentId, message });
    const response = await until(f => f.id === id && f.type === 'response');
    assert.ok(response.success, JSON.stringify(response));
    if (type === 'cancel_subagent') assert.equal(response.data.cancelled, true);
  }
  const watchdog = setTimeout(() => { console.error('RPC timeout', counts, cli('summary')); host.stdin.end(); server.closeAllConnections(); }, 20000);
  watchdog.unref();
  await until(f => f.type === 'ready');
  const handshake = send('negotiate_protocol', { protocolVersion: 2 });
  await until(f => f.id === handshake);
  assert.equal(cli('init', '--', 'combine outputs').goal, 'combine outputs');
  cli('budget', '--slots', '2', '--seconds', '180');
  const [architect] = await launch(`/onp design ${cli('brief').revision} ["scope.txt"]`);
  await consultation.promise;
  await control('steer_subagent', architect.agent, 'clarified-scope');
  continueConsultation.resolve();
  const liveRequest = await waitingForCancel.promise;
  const readTranscript = send('get_subagent_messages', { subagentId: architect.agent });
  const transcript = await until(f => f.id === readTranscript && f.type === 'response');
  assert.equal(transcript.success, true);
  assert.match(JSON.stringify(transcript.data), /observed-baseline/);
  await control('cancel_subagent', architect.agent);
  await ui(/cancelled the consultation/);
  assert.ok(liveRequest.destroyed, 'consultation request still open');
  assert.equal(cli('status').reserved_ms, 0);
  assert.equal(cli('status').nodes, 0);
  console.log('Native Architect transcript, operator message, cancellation and empty draft passed');
  cli('node', 'entry', 'entry', '--domain', 'service');
  for (const task of ['alpha', 'beta', 'combined']) {
    cli('task', task, `build-file-${task}`, '--node', 'entry', '--owner', 'service', '--scope', task, '--accept', 'output matches', '--seconds', '20');
  }
  cli('depends', 'combined', 'alpha', 'beta');
  const format = ['--node', 'entry', '--author', 'lead', '--condition', 'line output', '--reconsider', 'format change'];
  cli('experience', 'format', 'obsolete-format', '--evidence', 'previous fixture', ...format);
  const plan = cli('plan');
  const [first] = await launch(`/onp dispatch ${plan.revision} 1 service`);
  const pending = await gates.get('cancel').promise;
  const workerQuery = send('get_subagent_messages', { subagentId: first.agent });
  const workerTranscript = await until(f => f.id === workerQuery && f.type === 'response');
  assert.equal(workerTranscript.success, true);
  assert.match(JSON.stringify(workerTranscript.data), /newline-required/);
  await control('cancel_subagent', first.agent);
  await ui(/incomplete wave/);
  assert.ok(pending.destroyed, 'cancel must close the external worker request');
  assert.match(cli('history', first.task).task.paused, /cancelled/);
  cli('return', first.task, first.attempt, 'stopped', '--stopped');
  cli('resume', first.task);
  assert.deepEqual(cli('brief').experience_review, ['format']);
  assert.equal(cli('history', 'format').findings[0].attempt, first.attempt);
  assert.doesNotMatch(run(binary, 'context', 'alpha', '--role', 'reviewer'), /newline-required|obsolete-format/);
  cli('experience', 'format', 'corrected-format', '--version', '1', '--evidence', 'newline check', ...format);
  assert.deepEqual(cli('brief').experience_review, []);
  cli('choose-model', 'beta', 'lab/alt', '--reason', 'specialist for beta');
  cancel = false;
  console.log('Native cancel revoked the bound attempt and terminated its OMP process');

  const verify = `const fs = require('node:fs'); const id = process.env.ONP_CHECK_TASK || 'combined';
    const expected = id === 'combined' ? 'alpha\\nbeta\\n' : id + '\\n';
    require('node:assert').equal(fs.readFileSync(id, 'utf8'), expected);`;
  const revision = cli('plan').revision;
  const bindings = await launch(`/onp orchestrate ${revision} 2 qa local --release ${JSON.stringify(['node', '-e', verify])}`);
  assert.deepEqual(bindings.map(b => b.task), ['alpha', 'beta']);
  assert.deepEqual(bindings.map(b => b.model), ['lab/loop', 'lab/alt']);
  await Promise.all(['alpha', 'beta'].map(id => gates.get(id).promise));
  assert.throws(() => cli('pause', first.task, 'late', '--attempt', first.attempt), /no longer active/);
  await control('steer_subagent', bindings[0].agent, 'only-for-alpha');
  proceed.resolve();
  const wait = send('prompt', { message: '/onp wait' });
  const next = JSON.parse(await ui(/^\{"bindings"/)).bindings;
  assert.deepEqual(next.map(b => b.task), ['combined']);
  const summary = JSON.parse(await ui(/"last_release_check"/));
  await until(f => f.type === 'prompt_result' && f.id === wait);
  assert.equal(summary.events.bind, 3);
  assert.ok(!cli('history').events.some(e => e.action === 'role-start' && e.detail.role === 'lead'));
  assert.deepEqual(Object.fromEntries(models), {alpha: 'loop', beta: 'alt', combined: 'loop'});
  assert.equal(cli('history', 'alpha').task.attempts[0].findings[0].text, 'newline-required');
  assert.equal(summary.events.notify ?? 0, 0);
  const audit = readdirSync(join(root, 'onp/runs'), { recursive: true }).filter(p => p.endsWith('guidance.jsonl'))
    .flatMap(p => readFileSync(join(root, 'onp/runs', p), 'utf8').trim().split('\n').map(row => JSON.parse(row)));
  for (const [target, text] of [[architect, 'clarified-scope'], [bindings[0], 'only-for-alpha']]) {
    const records = audit.filter(entry => entry.attempt === target.attempt && entry.agent === target.agent && entry.text === text);
    assert.deepEqual(records.map(entry => entry.status), ['recorded', 'injected']);
    assert.equal(records[0].source, 'operator');
    assert.equal(records[0].id, records[1].id);
  }
  assert.equal(summary.events.accept, 3);
  assert.equal(summary.events.merge, 3);
  assert.equal(summary.events.release, 1);
  assert.equal(summary.reserved_ms, 0);
  assert.equal(summary.integration, summary.stable);
  assert.equal(summary.last_release_check.commit, summary.integration);
  assert.equal(summary.last_release_check.passed, true);
  const changes = cli('changes', '--since', String(revision), '--limit', '50');
  for (const b of [...bindings, ...next]) {
    assert.ok(changes.events.some(e => e.action === 'bind' && e.attempt === b.attempt && e.agent === b.agent && e.job === b.job));
    assert.equal(counts.get(b.task), 2);
    assert.equal(cli('history', b.task).task.attempts.at(-1).handoffs.at(-1).text, `wrote ${b.task}`);
  }
  cli('clean', '--stable', '--to', join(root, 'export'));
  assert.equal(readFileSync(join(root, 'export', 'combined'), 'utf8'), 'alpha\nbeta\n');
  console.log('OMP RPC named waves, directed message, dependency, checks, wait and Stable export passed');

  cli('task', 'amended', 'build-file-amended', '--node', 'entry', '--owner', 'service', '--scope', 'amended', '--accept', 'output matches', '--seconds', '20');
  const before = cli('plan').revision;
  const pipeline = promisify(execFile)(binary, ['orchestrate', '--if-revision', String(before), '--model', 'lab/loop', '--reviewer', 'qa', '--environment', 'local', '--release', '--', 'node', '-e', verify], { cwd, env, timeout: 10000 });
  pipeline.child.stdin.end();
  await assert.rejects(pipeline, /project changed during execution/);
  const stopped = cli('summary', '--since', String(before));
  assert.equal(stopped.stable, summary.stable);
  assert.equal(stopped.integration, summary.integration);
  assert.equal(stopped.tasks.amended.next, 'accept');
  assert.equal(stopped.tasks.unplanned.next, 'dispatch');
  assert.equal(stopped.events.start, 1);
  assert.equal(stopped.reserved_ms, 0);
  clearTimeout(watchdog);
  console.log('Concurrent project revision stopped automatic review, further dispatch and release');
  await leadDelivery();
} finally {
  proceed.resolve();
  if (host && host.exitCode === null) {
    host.stdin.end();
    await once(host, 'exit');
  }
  server.closeAllConnections();
  server.close();
  await stopHost();
  rmSync(root, { recursive: true, force: true });
}

async function leadDelivery() {
  const cwd = join(root, 'frontend');
  mkdirSync(cwd);
  const run = (file, ...args) => execFileSync(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  const cli = (...args) => JSON.parse(run(binary, ...args));
  const invoke = async (session, ...args) => {
    const result = promisify(execFile)(binary, args, { cwd, env: session, timeout: 30000 });
    result.child.stdin.end();
    return JSON.parse((await result).stdout);
  };
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'Local');
  run('git', 'config', 'user.email', 'local@example.invalid');
  run('git', 'commit', '--allow-empty', '-qm', 'base');
  cli('init', '--', 'page-fixture: deliver a page with visual design and data');
  cli('budget', '--slots', '2', '--seconds', '180');
  cli('node', 'page', 'frontend page', '--domain', 'ui');
  const guide = join(root, 'guide.json');
  writeFileSync(guide, JSON.stringify({ sources: ['git HEAD'], practices: 'Use the page fixtures',
    verify: 'Read each page', troubleshoot: 'Ask Director about missing data' }));
  cli('appoint', 'ui', 'Delta', '--remit', 'frontend design and data', '--exclusions', 'API',
    '--model', 'lab/alt', '--reason', 'visual quality', '--guide', guide);
  const task = (id, ...args) => cli('task', id, `deliver ${id} part of page-fixture`, '--node', 'page',
    '--owner', 'ui', '--scope', id, '--accept', `${id} contains ${pages[id]}`, '--seconds', '15', ...args);
  const verify = `const assert = require('node:assert/strict'), fs = require('node:fs');
    const id = process.env.ONP_CHECK_TASK;
    for (const [key, line] of Object.entries(${JSON.stringify(pages)})) if (!id || id === key)
      assert.equal(fs.readFileSync(key, 'utf8'), line + '\\n');
    assert.ok(!fs.existsSync('scratch'));`;
  const check = reviewer => ['--reviewer', reviewer, '--environment', 'local', '--', 'node', '-e', verify];
  const pipeline = (...args) => ['orchestrate', '--if-revision', String(cli('plan').revision),
    '--parallel', '2', '--role-seconds', '10', '--review-model', 'lab/alt', ...args];
  assert.throws(() => task('solo', '--direct', '--exclusions', 'API'), /--direct/);
  task('solo', '--exclusions', 'API');
  const before = cli('plan').revision;
  assert.throws(() => cli('start', 'solo', 'Delta'), /Lead execution/);
  assert.throws(() => cli('transfer','solo','--to','lead','--reason','shortcut'), /lead/);
  assert.throws(() => cli(...pipeline(...check('lab/loop'))), /reviewer must differ/);
  const unavailable = { ...env, HOME: join(root, 'missing-lead') };
  const missing = join(unavailable.HOME, '.config/onp/models');
  mkdirSync(missing, { recursive: true });
  writeFileSync(join(missing, 'policy.json'), readFileSync(join(modelDir, 'policy.json')));
  const stopUnavailable = await startHost(binary, unavailable, ['loop']);
  try {
    await assert.rejects(invoke(unavailable, 'dispatch', 'solo'), /unavailable|no available|Lead tier/);
    assert.deepEqual(frontendRequests, []);
  } finally { await stopUnavailable(); }
  assert.equal(cli('plan').revision, before);
  assert.equal(cli('status').reserved_ms, 0);
  // Absence of Workers never turns the only Lead into an executor.
  const isolated = { ...env, HOME: join(root, 'lead-only') };
  const config = join(isolated.HOME, '.config/onp/models');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'policy.json'), JSON.stringify({ roles: { worker: 'offline', lead: 'design' },
    tiers: [{ name: 'offline', models: [{ id: 'lab/retired' }] }, { name: 'design', models: [{ id: 'lab/alt' }] }] }));
  const stop = await startHost(binary, isolated, ['alt']);
  try {
    await assert.rejects(invoke(isolated, ...pipeline(...check('qa'))), /no available model|no Worker|unavailable/);
    assert.deepEqual(frontendRequests, []);
  } finally { await stop(); }

  const solo = await invoke(env, ...pipeline(...check('qa')));
  assert.equal(solo.events.review, 1);
  assert.equal(solo.reserved_ms, 0);
  assert.deepEqual(frontendRequests, [['solo', 'loop']]);
  task('data', '--scope', 'scratch', '--exclusions', 'visual design');
  const transfer = ['transfer', 'data', '--to', 'worker', '--scope', 'data', '--reason', 'probe complete', '--exclusions', 'scratch'];
  const dispatch = assert.rejects(invoke(env, 'dispatch', 'data'), /Workspace retained|claimed/);
  const held = await Promise.race([exploring.promise, dispatch]);
  assert.ok(held, 'Worker must reach the provider after recording findings');
  const [first] = cli('history', 'data').task.attempts;
  assert.equal(first.worker, 'lab/loop');
  assert.equal(first.findings[0].text, 'exploration-found');
  assert.equal(run('git', 'show', `${first.checkpoint}:scratch`), 'probe\n');
  assert.throws(() => cli('return', 'data', first.id, 'early', '--stopped'), /still running/);
  assert.throws(() => cli('submit', 'data', first.id), /still running/);
  assert.throws(() => cli(...transfer), /idle pending/);
  await assert.rejects(invoke({ ...env, ONP_ROLE: 'lead' }, 'claim', 'data'), /Director/);
  assert.equal(cli('status').reserved_ms, first.reserved_ms);
  await invoke(env, 'claim', 'data');
  await dispatch;
  assert.ok(held.destroyed);
  assert.equal(cli('status').reserved_ms, first.reserved_ms);
  assert.throws(() => cli(...transfer), /idle pending/);
  cli('handback', 'data', '--stopped');
  cli(...transfer);
  const revision = cli('plan').revision;
  assert.throws(() => execFileSync(binary, ['handoff', 'late'], { env,
    cwd: join(cwd, '.omp/onp/.runtime/worktrees', first.id), stdio: 'pipe' }), /no longer active/);
  assert.throws(() => cli('return', 'data', first.id, 'again', '--stopped'), /not the active/);
  assert.equal(cli('plan').revision, revision);
  assert.equal(cli('status').reserved_ms, 0);
  task('visual', '--exclusions', 'data');
  task('delegated', '--exclusions', 'API');
  const result = await invoke(env, ...pipeline('--release', ...check('qa')));
  assert.equal(result.reserved_ms, 0);
  assert.equal(result.events.review, 3);
  assert.deepEqual([...handbacks.keys()].sort(), Object.keys(pages).sort());
  assert.equal(result.integration, result.stable);
  assert.deepEqual(frontendRequests.slice(1).sort(), [['data', 'loop'], ['data', 'loop'], ['delegated', 'loop'], ['visual', 'loop']]);
  const { samples } = cli('observations');
  const prior = samples.find(s => s.attempt === first.id);
  assert.equal(prior.direct, false);
  assert.equal(prior.responsible, 'Delta');
  assert.equal(prior.context.findings, 1);
  assert.ok(prior.settled_ms > 0);
  assert.deepEqual(prior.checks, []);
  for (const [id, expected] of Object.entries(pages)) {
    assert.equal(run('git', 'show', `${result.stable}:${id}`), `${expected}\n`);
    const sample = samples.filter(s => s.task === id).at(-1);
    assert.equal(sample.direct, false);
    assert.equal(sample.responsible, 'Delta');
    assert.equal(sample.worker, 'lab/loop');
    assert.deepEqual(sample.execution.models, ['lab/loop']);
    assert.equal(sample.execution.restored_checkpoint, false);
    assert.ok(sample.settled_ms > 0);
    assert.deepEqual(sample.checks.map(c => [c.action, c.reviewer]), [['review', 'qa'], ['accept', 'qa'], ['merge', 'qa']]);
  }
  assert.throws(() => cli('release', ...check('lab/loop')), /independent/);
  console.log('Worker isolation, interrupted exploration, scoped transfer and Lead handbacks passed');
}
