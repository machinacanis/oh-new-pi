import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const goal = 'Publish a line in alpha and copy it to beta.';
const counterexample = 'Line 1 contains draft instead of approved';
const privateNote = 'worker-private-handoff';
const json = value => ({ content: JSON.stringify(value) });

async function fixture(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'onp-management-'));
  const cwd = join(root, 'repo');
  const env = { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root,
    OMP_DAEMON_DIR: join(root, 'daemon'), OMP_DAEMON_IDLE_GRACE_MS: '500' };
  const run = (file, ...args) => execFileSync(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  const cli = (...args) => JSON.parse(run(binary, ...args));
  const git = (...args) => run('git', ...args);
  const reviews = [];
  const workers = [];
  const leads = [];
  let receivedGoal = false;
  function respond(messages) {
    const prompt = messages.filter(m => m.role === 'user').flatMap(m =>
      typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n');
    if (prompt.includes('ONP_DESIGN_ARCHITECT')) {
      receivedGoal = prompt.includes(goal);
      if (scenario === 'revision') cli('goal', 'New goal takes precedence');
      if (scenario === 'malformed') return { content: 'no structured proposal' };
      return json({
        nodes: [
          { id: 'publish', domain: 'producer', description: 'Publish the line', files: ['alpha'], uses: [] },
          { id: 'copy', domain: 'consumer', description: 'Copy the published line', files: ['beta'], uses: ['publish'] },
        ],
        contracts: [{ id: 'line', text: 'One line containing approved', nodes: ['publish'] }],
        decisions: scenario === 'stable' ? [] : [
          { id: 'format', text: 'Use plain text', nodes: ['publish'], reason: 'Readers expect text' },
        ],
      });
    }
    if (prompt.includes('ONP_DESIGN_LEAD')) {
      const domain = prompt.match(/"domain"\s*:\s*"(producer|consumer)"/)?.[1];
      leads.push(domain);
      const id = domain === 'producer' ? 'alpha' : 'beta';
      const scope = [id];
      if (scenario === 'escape' && id === 'beta') scope.push('beta-private');
      return json({ tasks: [{ id, goal: `build-file-${id}`, accept: 'One approved line',
        nodes: [id === 'alpha' ? 'publish' : 'copy'], scope, seconds: 20, needs: [] }], decisions: [] });
    }
    if (prompt.includes('ONP_DESIGN_DIRECTOR')) {
      return json({ dependencies: [{ task: 'beta', needs: ['alpha'] }], decisions: [] });
    }
    const task = prompt.match(/build-file-(alpha|beta)/)?.[1];
    if (prompt.includes('ONP_REVIEW')) {
      const read = messages.find(m => m.role === 'tool');
      if (!read) {
        return { tool_calls: [{ index: 0, id: 'read_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: task }) } }] };
      }
      const reject = JSON.stringify(read).includes('draft');
      assert.ok(reject || JSON.stringify(read).includes('approved'), 'Reviewer must inspect candidate contents');
      reviews.push({ task, candidate: prompt.match(/"candidate"\s*:\s*"([a-f0-9]+)"/)?.[1],
        leaked: JSON.stringify(messages).includes(privateNote) });
      return json(reject ? { verdict: 'reject', evidence: counterexample } :
        { verdict: 'pass', evidence: `${task} contains the approved line` });
    }
    if (task && prompt.includes('Execute this assignment') && !messages.some(m => m.role === 'tool')) {
      const correction = prompt.includes(counterexample);
      workers.push({ task, correction });
      const edit = task === 'beta' ? 'cat alpha > beta' : `echo ${correction ? 'approved' : 'draft'} > alpha`;
      const command = `${edit} && onp handoff '${privateNote}'`;
      return { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }] };
    }
    return { content: 'complete' };
  }
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.end('{"data":[]}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const delta = { role: 'assistant', ...respond(JSON.parse(body).messages) };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: 'loop', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    emit(delta, null);
    emit({}, delta.tool_calls ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  });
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
    mkdirSync(cwd);
    git('init', '-q');
    git('config', 'user.name', 'Local');
    git('config', 'user.email', 'local@example.invalid');
    git('commit', '--allow-empty', '-qm', 'base');
    cli('init', goal);
    cli('budget', '--slots', '2', '--seconds', '120');
    if (scenario === 'limit') {
      cli('node', 'publish', 'publish the line', '--domain', 'producer');
      cli('task', 'alpha', 'build-file-alpha', '--scope', 'alpha', '--node', 'publish', '--owner', 'producer', '--accept', 'approved');
      cli('budget', '--seconds', '900');
      const attempt = cli('start', 'alpha', 'author');
      writeFileSync(join(attempt.workspace, 'alpha'), 'draft\n');
      cli('submit', 'alpha', attempt.card.attempt.id);
      const check = ['--reviewer', 'qa', '--environment', 'local', '--', 'node', '-e', 'process.exit(0)'];
      const args = ['orchestrate', '--if-revision', String(cli('plan').revision), '--review-model', 'lab/loop', '--role-seconds', '10', ...check];
      const result = promisify(execFile)(binary, args, { cwd, env, timeout: 12000 });
      result.child.stdin.end();
      await assert.rejects(result, /Rework limit reached/);
      const summary = cli('summary');
      assert.equal(summary.tasks.alpha.next, 'paused');
      assert.equal(summary.tasks.alpha.last_check.passed, false);
      assert.equal(summary.events.start, 1);
      assert.equal(summary.reserved_ms, 0);
      assert.equal(cli('context', 'alpha').counterexample.evidence, counterexample);
      return;
    }
    const before = cli('graph', 'json');
    const options = ['--if-revision', String(cli('plan').revision), '--scope', 'alpha', '--scope', 'beta',
      '--model', 'lab/loop', '--role-seconds', '10'];
    const verify = `const fs = require('node:fs');
      const files = process.env.ONP_CHECK_TASK === 'alpha' ? ['alpha'] : ['alpha', 'beta'];
      for (const file of files) require('node:assert/strict').equal(fs.readFileSync(file, 'utf8'), 'approved\\n');`;
    const args = scenario === 'stable' ? ['orchestrate', '--design', ...options, '--parallel', '2',
      '--review-model', 'lab/loop', '--max-rework', '1', '--reviewer', 'qa', '--environment', 'local',
      '--release', '--', 'node', '-e', verify] : ['design', ...options];
    const result = promisify(execFile)(binary, args, { cwd, env, timeout: 45000 });
    result.child.stdin.end();
    if (scenario === 'revision' || scenario === 'malformed') {
      await assert.rejects(result, scenario === 'revision' ? /project changed during consultation/ : /invalid architect response/);
      const state = cli('status');
      assert.equal(state.reserved_ms, 0);
      assert.equal(state.consultation, null);
      assert.equal(state.nodes, 0);
      assert.deepEqual(leads, []);
      if (scenario === 'revision') assert.equal(state.goal, 'New goal takes precedence');
      return;
    }
    if (scenario === 'escape') {
      await assert.rejects(result, error => error.code === 1 && /scope|outside/i.test(error.stderr));
      assert.ok(leads.includes('consumer'));
      assert.deepEqual(cli('graph', 'json'), before);
      return;
    }
    const summary = JSON.parse((await result).stdout);
    assert.ok(receivedGoal, 'Architect needs the goal from init');
    assert.deepEqual(leads.sort(), ['consumer', 'producer']);
    const { tasks } = cli('graph', 'json');
    assert.equal(tasks.alpha.owner, 'producer');
    assert.equal(tasks.beta.owner, 'consumer');
    assert.deepEqual(tasks.beta.needs, ['alpha']);
    if (scenario === 'pending') {
      assert.deepEqual(cli('brief').pending_decisions, [{ id: 'format', version: 1 }]);
      assert.deepEqual(cli('ready'), []);
      cli('approve', 'format', '1', 'user');
      assert.deepEqual(cli('ready').map(t => t.id), ['alpha']);
      return;
    }
    assert.deepEqual(workers, [{ task: 'alpha', correction: false }, { task: 'alpha', correction: true },
      { task: 'beta', correction: false }]);
    assert.deepEqual(reviews.map(r => r.task), ['alpha', 'alpha', 'beta']);
    assert.deepEqual(reviews.map(r => git('show', `${r.candidate}:${r.task}`)), ['draft\n', 'approved\n', 'approved\n']);
    const attempts = [...tasks.alpha.attempts, ...tasks.beta.attempts];
    assert.deepEqual(attempts.map(a => a.handoffs.at(-1).text), [privateNote, privateNote, privateNote]);
    assert.ok(reviews.every(r => !r.leaked));
    assert.equal(summary.events['role-start'], 7);
    assert.equal(summary.events['role-end'], 7);
    assert.ok(cli('status').consultation_ms > 0);
    assert.equal(summary.events.reject, 1);
    assert.equal(summary.events.accept, 2);
    assert.equal(summary.events.merge, 2);
    assert.equal(summary.reserved_ms, 0);
    assert.equal(summary.last_release_check.passed, true);
    assert.equal(summary.stable, summary.integration);
    assert.equal(cli('status').stable, summary.stable);
    for (const file of ['alpha', 'beta']) assert.equal(git('show', `${summary.stable}:${file}`), 'approved\n');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

await fixture('stable');
console.log('Design, cross-domain dependency, independent rejection, corrected candidate and Stable passed');
await fixture('pending');
console.log('Design decisions require approval before dispatch');
await fixture('escape');
console.log('Out-of-scope Lead proposal left the graph unchanged');
await fixture('limit');
console.log('Reviewer rejection paused the task at the retry limit');
await Promise.all(['revision', 'malformed'].map(fixture));
console.log('Revision drift and malformed replies stopped design and settled the role');
