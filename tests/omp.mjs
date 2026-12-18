import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-omp-'));
const execute = promisify(execFile);
function invoke(...args) {
  const result = execute(binary, args, {
    cwd: root,
    timeout: 15000,
    env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root },
  });
  result.child.stdin.end();
  return result;
}
const requests = [];
let scenario;
const waveArrivals = new Set();
const waveReady = Promise.withResolvers();
const waveRequests = new Map();
const interventions = new Map();
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, tools = [] } = JSON.parse(body);
  assert.ok(tools.every((tool) => !tool.function?.name?.startsWith('onp_')), 'unexpected ONP tool');
  const text = JSON.stringify(messages);
  const role = text.includes('private-input')
    ? 'main'
    : text.includes('private-context')
      ? 'sub'
      : 'auxiliary';
  if (role !== 'auxiliary') {
    const skill = role === 'sub' ? 'Worker' : ({ architect: 'Architect', lead: 'Domain Lead', reviewer: 'Reviewer', worker: 'Worker' })[scenario] ?? 'Director';
    assert.equal(text.includes('# ONP workflow'), scenario !== 'observe', `${scenario} ${role} shared Skill`);
    assert.equal(text.includes(`ONP ${skill}.`), scenario !== 'observe', `${scenario} ${role} role Skill`);
    if (role === 'sub') {
      assert.ok(!text.includes('You are the ONP Director'));
      assert.ok(text.includes('No bash or eval'));
    } else if (scenario !== 'observe') {
      const available = new Set(tools.map(tool => tool.function?.name));
      if (scenario === 'lead' || scenario === 'reviewer') {
        assert.ok(text.includes('available eval language'));
      } else {
        assert.ok(available.has('bash'));
        assert.ok(text.includes(available.has('eval') ? 'Use bash for single onp commands' : 'Use bash to run onp'));
      }
    }
  }
  requests.push({ role, policy: text.includes('You are the ONP Director') });
  if (scenario === 'worker' && text.includes('managed-acceptance')) {
    assert.ok(text.includes('managed-contract'));
    assert.ok(!text.includes('optional-advice'));
  }
  if (['prune', 'lead', 'reviewer'].includes(scenario) && role === 'main' && requests.filter((r) => r.role === 'main').length === 2) {
    assert.ok(text.includes('project-graph-goal'), 'missing ONP project query result');
  }
  const intervention = interventions.get(text.match(/interrupt-(pause|claim)/)?.[1]);
  if (intervention) {
    intervention.requests++;
    if (intervention.requests === 1) {
      intervention.started.resolve(res);
      await intervention.release.promise;
      if (res.destroyed) return;
    }
  }
  const wave = text.match(/wave-(left|right)/)?.[1];
  const firstInWave = wave && !waveArrivals.has(wave);
  if (wave) {
    const count = (waveRequests.get(wave) ?? 0) + 1;
    waveRequests.set(wave, count);
    assert.doesNotMatch(text, /superseded-note/);
    assert.equal(text.includes('update-for-left'), wave === 'left' && count === 2);
    assert.equal(text.includes('update-for-right'), wave === 'right' && count === 2);
    if (firstInWave) {
      waveArrivals.add(wave);
      const { task } = JSON.parse((await invoke('history', wave)).stdout);
      const attempt = task.attempts.at(-1).id;
      await invoke('notify', wave, attempt, 'api', 'superseded-note');
      await invoke('notify', wave, attempt, 'api', `update-for-${wave}`);
      if (waveArrivals.size === 2) waveReady.resolve();
      await waveReady.promise;
    }
  }
  const calls = {
    worker: text.includes('managed-acceptance') && { name: 'bash', input: { command: `onp handoff 'verified on baseline'` } },
    direct: { name: 'read', input: { path: 'private-file' } },
    prune: { name: 'bash', input: { command: 'onp brief' } },
    lead: { name: 'eval', input: { language: 'js', code: `print(JSON.parse(await sh('onp brief')).goal)` } },
    reviewer: { name: 'eval', input: { language: 'py', code: `import json\nprint(json.loads(sh('onp brief'))['goal'])` } },
    full: {
      name: 'task',
      input: {
        context: 'private-context',
        tasks: [
          {
            agent: 'inspector',
            name: 'Inspector',
            task: 'Return 42.',
            solutionSpace: 'one answer',
          },
        ],
      },
    },
  };
  const tool = wave
    ? firstInWave && wave === 'left'
      ? { name: 'read', input: { path: 'private-file' } }
      : waveRequests.get(wave) === (wave === 'left' ? 2 : 1) && { name: 'bash', input: { command: wave === 'left'
          ? `onp handoff 'left checked'` : `onp handoff --blocked 'missing requirement'` } }
    : intervention
      ? intervention.requests === 1 && { name: 'read', input: { path: 'private-file' } }
      : role === 'main' && requests.filter((r) => r.role === 'main').length === 1 && calls[scenario];
  const content =
    scenario === 'unreported' || scenario === 'observe' ? '42' : `[ONP ${scenario}] private-reply`;
  const delta = { role: 'assistant', content };
  if (tool)
    delta.tool_calls = [
      {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.input) },
      },
    ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (choices, usage) =>
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-loop',
          object: 'chat.completion.chunk',
          created: 1000,
          model: 'private-model',
          choices,
          usage,
        }) +
        '\n\n',
    );
  emit([{ index: 0, delta, finish_reason: null }]);
  emit([{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }]);
  emit([], {
    prompt_tokens: 120,
    completion_tokens: 10,
    total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 20 },
  });
  res.end('data: [DONE]\n\n');
});

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(root, 'private-file'), 'private-content');
  mkdirSync(join(root, 'agents'));
  writeFileSync(
    join(root, 'agents/inspector.md'),
    `---
name: inspector
description: Inspect the given number
model: onplab/private-model
tools: [read]
blocking: true
---
Return the requested number.
`,
  );
  writeFileSync(
    join(root, 'models.yml'),
    `providers:
  onplab:
    baseUrl: http://127.0.0.1:${server.address().port}/v1
    api: openai-completions
    apiKey: local-dummy-key
    models:
      - id: private-model
        name: Local
        reasoning: false
        input: [text]
        contextWindow: 65536
        maxTokens: 4096
        cost: {input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1}
`,
  );
  writeFileSync(
    join(root, 'lab.yml'),
    `memory: {backend: off}
autolearn: {enabled: false}
advisor: {enabled: false}
task: {maxRecursionDepth: 1, maxConcurrency: 1, batch: true, structured: false, isolation: {enabled: false}}
retry: {enabled: false, maxRetries: 0, modelFallback: false}
modelRoles: {default: onplab/private-model, smol: onplab/private-model, slow: onplab/private-model}
`,
  );
  await invoke('init', 'project-graph-goal');
  const args = [
    '--',
    '--no-extensions',
    '--no-session',
    '--config',
    join(root, 'lab.yml'),
    '--no-title',
    '--no-prewalk',
    '--no-context-files',
    '--no-rules',
    '--no-skills',
    '--no-lsp',
    '--only-mcp=onp-none',
    '--offline',
    '--model',
    'onplab/private-model',
    '--thinking',
    'off',
    '--tools',
    'read,task,bash',
    '--max-time',
    '10',
    '--system-prompt',
    'Answer the question.',
    '-p',
    'private-input',
  ];
  const rolesToRun = ['architect', 'lead', 'worker', 'reviewer'];
  for (scenario of ['direct', 'prune', 'full', 'unreported', 'observe', ...rolesToRun]) {
    requests.length = 0;
    const observe = scenario === 'observe';
    const director = !observe && !rolesToRun.includes(scenario);
    const flags = observe ? ['--observe'] : director ? [] : ['--role', scenario];
    const useEval = scenario === 'lead' || scenario === 'reviewer';
    const sessionArgs = useEval ? args.map((arg) => arg === 'read,task,bash' ? 'eval' : arg) : args;
    const { stderr, stdout } = await invoke('run', ...flags, ...sessionArgs);
    const id = /onp run (\d+-\d+)/.exec(stderr)?.[1];
    assert.ok(id, stderr);
    const dir = join(root, 'onp/runs', id);
    const log = readFileSync(join(dir, 'events.jsonl'), 'utf8');
    assert.equal(statSync(dir).mode & 0o077, 0);
    assert.doesNotMatch(log, /private-(input|content|file|reply)|local-dummy-key/);
    const roles =
      scenario === 'full'
        ? ['main', 'sub', 'main']
        : scenario === 'direct' || scenario === 'prune' || useEval
          ? ['main', 'main']
          : ['main'];
    const workload = requests.filter((r) => r.role !== 'auxiliary');
    assert.deepEqual(
      workload,
      roles.map((role) => ({ role, policy: role === 'main' && director })),
      stderr + log,
    );
    assert.ok(requests.filter((r) => r.role === 'auxiliary').every((r) => !r.policy));
    console.log(
      scenario,
      'HTTP requests',
      requests.map((r) => r.role),
    );
    await invoke('feedback', id, 'rework', 'private-note');
    await invoke('feedback', id, 'pass');
    const output = (await invoke('export', id)).stdout;
    assert.doesNotMatch(output, /private-|local-dummy-key|onplab/);
    const report = JSON.parse(output);
    assert.deepEqual(
      report.decisions.map((d) => d.route),
      director ? [scenario] : [],
      log,
    );
    assert.deepEqual(report.assessments, ['rework', 'pass']);
    assert.equal(report.known_total, 130 * roles.length, log);
    assert.equal(report.request_hooks, roles.length);
    assert.equal(report.unfinished_loops, 0);
    assert.ok(report.main_active_ms > 0);
    if (scenario === 'full') {
      assert.deepEqual(
        report.turns.filter((t) => t.role === 'sub').map((t) => t.depth),
        [1],
        log,
      );
      assert.equal(report.subagent_tokens, 130, log);
    }
    if (scenario === 'direct' || scenario === 'prune' || scenario === 'full' || useEval) {
      assert.equal(report.tool_calls, 1, log);
      assert.equal(report.tool_errors, 0, log);
      if (director) assert.ok(log.indexOf('"route"') < log.indexOf('"tool"'), log);
    }
    if (scenario === 'unreported') assert.equal(stdout.trim(), '42');
    assert.ok((await invoke('list')).stdout.includes(id));
    console.log(scenario, (await invoke('report', id)).stdout.trim());
  }

  // Exercise actual dispatch with a local provider, including the assigned worktree and handoff.
  const git = (...args) => execute('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: root } });
  await git('init', '-q');
  await git('config', 'user.name', 'ONP test');
  await git('config', 'user.email', 'onp@localhost');
  await git('add', 'private-file');
  await git('commit', '-qm', 'base');
  await invoke('baseline');
  await invoke('node', 'entry', 'entry point', '--domain', 'service', '--file', 'private-file');
  await invoke('contract', 'policy', 'managed-contract', '--node', 'entry');
  await invoke('task', 'managed', 'private-input', '--node', 'entry', '--owner', 'lead', '--scope', 'private-file', '--accept', 'managed-acceptance', '--seconds', '12');
  await invoke('experience', 'note', 'optional-advice', '--node', 'entry', '--author', 'lead', '--condition', 'retry', '--reconsider', 'change', '--evidence', 'case 1');
  scenario = 'worker';
  requests.length = 0;
  await invoke('dispatch', 'managed', '--model', 'onplab/private-model', '--advice', '0');
  const { task } = JSON.parse((await invoke('history', 'managed')).stdout);
  assert.equal(task.progress, 'review');
  assert.equal(task.attempts[0].handoffs.at(-1).text, 'verified on baseline');
  console.log('Managed dispatch, bounded context and worktree handoff passed');
  await invoke('budget', '--slots', '2', '--seconds', '90');
  for (const side of ['left', 'right']) {
    await invoke('task', side, 'private-input', '--node', 'entry', '--owner', 'lead', '--scope', side, '--accept', `wave-${side}`, '--seconds', '12');
  }
  const startRevision = JSON.parse((await invoke('brief')).stdout).revision;
  await assert.rejects(invoke('dispatch', '--parallel', '2', '--domain', 'service', '--model', 'onplab/private-model'), error => {
    assert.equal(error.code, 1);
    const wave = JSON.parse(error.stdout);
    assert.equal(wave.submitted, 1);
    assert.equal(wave.incomplete, 1);
    assert.deepEqual(wave.results.map(row => [row.task, row.status]), [['left', 'review'], ['right', 'blocked']]);
    assert.equal(wave.results[1].reason, 'missing requirement');
    return true;
  });
  const summary = JSON.parse((await invoke('summary', '--since', String(startRevision))).stdout);
  assert.equal(summary.tasks.left.next, 'accept');
  assert.equal(summary.tasks.right.next, 'paused');
  assert.equal(summary.reserved_ms, 0);
  assert.equal(summary.events.start, 2);
  assert.equal(summary.events.submit, 1);
  assert.equal(summary.events.return, 1);
  assert.equal(summary.events.notify, 4);
  assert.equal(waveRequests.get('left'), 3);
  assert.equal(waveRequests.get('right'), 2);
  console.log('Attempt updates merged, isolated and delivered without follow-up requests');
  console.log('Concurrent OMP workers, independent settlement and partial failure passed');

  for (const action of ['pause', 'claim']) {
    const gate = {
      started: Promise.withResolvers(),
      release: Promise.withResolvers(), requests: 0,
    };
    interventions.set(action, gate);
    await invoke('task', action, 'private-input', '--node', 'entry', '--owner', 'lead', '--scope', action, '--accept', `interrupt-${action}`, '--seconds', '12');
    const dispatch = assert.rejects(invoke('dispatch', action, '--model', 'onplab/private-model'), /Workspace retained/);
    try {
      const response = await Promise.race([gate.started.promise, dispatch]);
      assert.ok(response, 'worker must reach the provider before revocation');
      await invoke(action, action, ...(action === 'pause' ? ['operator paused'] : []));
      assert.ok(response.destroyed, `${action} returned with a live worker request`);
    } finally {
      gate.release.resolve();
      await dispatch;
    }
    assert.equal(gate.requests, 1);
    const { task } = JSON.parse((await invoke('history', action)).stdout);
    const attempt = task.attempts.at(-1);
    assert.equal(attempt.settled_ms, null);
    if (action === 'pause') {
      assert.equal(task.paused, 'operator paused');
      await invoke('return', action, attempt.id, 'confirmed stopped', '--stopped');
      await invoke('resume', action);
    } else {
      assert.equal(task.claimed, true);
      await invoke('handback', action, '--stopped', '--complete');
      assert.equal(JSON.parse((await invoke('history', action)).stdout).task.progress, 'review');
    }
  }
  console.log('Pause and claim confirmed managed OMP exit before returning');
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
