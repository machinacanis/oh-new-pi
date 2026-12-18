import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const counts = new Map();
let cancel = true;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  const text = JSON.stringify(JSON.parse(body).messages);
  const task = text.match(/build-file-(alpha|beta|combined|amended|unplanned)/)?.[1];
  const delta = { role: 'assistant', content: 'complete' };
  if (task) {
    if (cancel) {
      gates.get('cancel').resolve(res);
      return;
    }
    const count = 1 + (counts.get(task) ?? 0);
    counts.set(task, count);
    assert.equal(text.includes('only-for-alpha'), task === 'alpha' && count === 2);
    if (count === 1) {
      if (task === 'amended') {
        cli('task', 'unplanned', 'build-file-unplanned', '--node', 'entry', '--owner', 'lead', '--scope', 'unplanned', '--accept', 'new requirement', '--seconds', '20');
      } else if (gates.has(task)) {
        gates.get(task).resolve();
        await proceed.promise;
      }
      const change = task === 'combined' ? 'cat alpha beta > combined' : `echo ${task} > ${task}`;
      const command = `${change} && onp handoff 'wrote ${task}'`;
      delta.tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }];
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: 'loop', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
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
`);
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'Local');
  run('git', 'config', 'user.email', 'local@example.invalid');
  run('git', 'commit', '--allow-empty', '-qm', 'base');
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
  send('prompt', { message: '/onp-init' });
  await ui(/\/onp-init <项目目标>/);
  send('prompt', { message: '/onp-init combine outputs' });
  assert.equal(JSON.parse(await ui(/"goal"/)).goal, 'combine outputs');
  cli('budget', '--slots', '2', '--seconds', '120');
  cli('node', 'entry', 'entry', '--domain', 'service');
  for (const task of ['alpha', 'beta', 'combined']) {
    cli('task', task, `build-file-${task}`, '--node', 'entry', '--owner', 'lead', '--scope', task, '--accept', 'output matches', '--seconds', '20');
  }
  cli('depends', 'combined', 'alpha', 'beta');
  const plan = cli('plan');
  const [first] = await launch(`/onp-dispatch ${plan.revision} 1 service`);
  const pending = await gates.get('cancel').promise;
  await control('cancel_subagent', first.agent);
  await ui(/incomplete wave/);
  assert.ok(pending.destroyed, 'cancel must close the external worker request');
  assert.match(cli('history', first.task).task.paused, /cancelled/);
  cli('return', first.task, first.attempt, 'stopped', '--stopped');
  cli('resume', first.task);
  cancel = false;
  console.log('Native cancel revoked the bound attempt and terminated its OMP process');

  const verify = `const fs = require('node:fs'); const id = process.env.ONP_CHECK_TASK || 'combined';
    const expected = id === 'combined' ? 'alpha\\nbeta\\n' : id + '\\n';
    require('node:assert').equal(fs.readFileSync(id, 'utf8'), expected);`;
  const revision = cli('plan').revision;
  const bindings = await launch(`/onp-orchestrate ${revision} 2 qa local --release ${JSON.stringify(['node', '-e', verify])}`);
  assert.deepEqual(bindings.map(b => b.task), ['alpha', 'beta']);
  await Promise.all(['alpha', 'beta'].map(id => gates.get(id).promise));
  assert.throws(() => cli('pause', first.task, 'late', '--attempt', first.attempt), /no longer active/);
  await control('steer_subagent', bindings[0].agent, 'only-for-alpha');
  proceed.resolve();
  const wait = send('prompt', { message: '/onp-wait' });
  const next = JSON.parse(await ui(/^\{"bindings"/)).bindings;
  assert.deepEqual(next.map(b => b.task), ['combined']);
  const summary = JSON.parse(await ui(/"last_release_check"/));
  await until(f => f.type === 'prompt_result' && f.id === wait);
  assert.equal(summary.events.bind, 3);
  assert.equal(summary.events.notify, 1);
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

  cli('task', 'amended', 'build-file-amended', '--node', 'entry', '--owner', 'lead', '--scope', 'amended', '--accept', 'output matches', '--seconds', '20');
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
} finally {
  proceed.resolve();
  if (host && host.exitCode === null) {
    host.stdin.end();
    await once(host, 'exit');
  }
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
