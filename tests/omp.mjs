import { startHost } from './host.mjs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-omp-'));
const cwd = join(root, 'repo');
mkdirSync(cwd);
const execute = promisify(execFile);
const hostEnv = { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root };
const stopHost = await startHost(binary, hostEnv);
function invoke(...args) {
  const result = execute(binary, args, {
    cwd,
    timeout: 15000,
    env: hostEnv,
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
const interrupted = Promise.withResolvers();
const recoveryCalls = [];
let auxiliaryCalls = 0;
async function recoveryRequest(res, text, tools) {
  if (text.includes('<additional-context>') && text.includes('ONP')) {
    // Both native soft summaries deliberately omit every project fact.
    recoveryCalls.push('summary');
    return reply(res, 'native-summary-only');
  }
  if (!tools.some(tool => tool.function?.name === 'bash')) {
    auxiliaryCalls++;
    return reply(res, 'auxiliary');
  }
  const turn = recoveryCalls.filter(call => call === scenario).length + 1;
  recoveryCalls.push(scenario);
  const bash = command => reply(res, 'Checking', { name: 'bash', input: { command } });
  assert.match(text, /managed-contract/);
  assert.match(text, /recover-acceptance/);
  if (scenario === 'interrupted') {
    if (turn === 1) {
      assert.match(text, /optional-advice/);
      return bash(`onp finding 'retry disproved' --evidence 'private-file:1' --experience note --version 1`);
    }
    interrupted.resolve(res);
    return; // The supervisor terminates this worker while its next request is still in flight.
  }
  assert.match(text, /retry disproved/);
  assert.match(text, /private-file:1/);
  assert.doesNotMatch(text, /optional-advice/);
  if (turn === 1) {
    const { task } = JSON.parse((await invoke('history', 'recover')).stdout);
    await invoke('notify', 'recover', task.attempts.at(-1).id, 'api', 'replay-after-compaction');
    return bash(`onp finding 'next check is a duplicate request' --kind next --evidence 'trace-27'`);
  }
  assert.equal(text.includes('replay-after-compaction'), turn === 2 || turn === 3);
  if (turn === 2) {
    // Cross the configured threshold between tool calls, leaving the finding outside the retained tail.
    return reply(res, 'Inspecting', { name: 'read', input: { path: 'private-file' } }, 55000);
  }
  assert.match(text, /native-summary-only/);
  assert.match(text, /next check is a duplicate request/);
  assert.match(text, /trace-27/);
  if (turn === 3) return bash(`onp handoff 'recovered both findings'`);
  return reply(res, 'Finished');
}
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  const { messages, tools = [] } = JSON.parse(body);
  assert.ok(tools.every((tool) => !tool.function?.name?.startsWith('onp_')), 'unexpected ONP tool');
  const text = JSON.stringify(messages);
  if (scenario === 'interrupted' || scenario === 'recovered') return recoveryRequest(res, text, tools);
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
      assert.match(text, /project-graph-goal/);
      assert.match(text, /coordinate deliveries/);
      assert.match(text, /protect protocol/);
      assert.match(text, /left outcome/);
      assert.match(text, /right outcome/);
      assert.match(text, /leave left alone/);
      assert.match(text, /leave right alone/);
      assert.doesNotMatch(text, /unrelated-remit|private-selection-reason|private-guide/);
      if (wave === 'left') {
        const { tasks } = JSON.parse((await invoke('summary', '--since', '0')).stdout);
        assert.ok(tasks.leftCopy.blockers.includes('duplicate delivery held by left'));
        assert.ok(tasks.leftOverlap.blockers.includes('scope held by left'));
      }
      const { task } = JSON.parse((await invoke('history', wave)).stdout);
      const attempt = task.attempts.at(-1).id;
      await invoke('notify', wave, attempt, 'api', 'superseded-note');
      await invoke('notify', wave, attempt, 'api', `update-for-${wave}`);
      waveArrivals.add(wave);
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
  reply(res, content, tool);
});

function reply(res, content, tool, promptTokens = 120) {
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
    prompt_tokens: promptTokens,
    completion_tokens: 10,
    total_tokens: promptTokens + 10,
    prompt_tokens_details: { cached_tokens: 20 },
  });
  res.end('data: [DONE]\n\n');
}

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(cwd, 'private-file'), 'private-content');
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
  let fullRun;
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
    const main = report.turns.filter(t => t.role === 'main');
    assert.deepEqual(report.main_context, {
      turns: main.length, unknown_inputs: 0, first_input_tokens: 120, last_input_tokens: 120, peak_input_tokens: 120,
    });
    assert.equal(main[0].input_delta, null);
    assert.deepEqual(main[0].preceding_tools, {});
    assert.ok(main.every(t => Number.isInteger(t.assistant_ms) && t.assistant_ms <= t.offset_ms - t.request_offset_ms), log);
    if (scenario === 'full') {
      fullRun = dir;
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
      const category = useEval ? 'eval' : { direct: 'read', prune: 'onp', full: 'task' }[scenario];
      const output = main[1].preceding_tools[category];
      assert.ok(output.text_bytes > 0 && output.count === 1 && output.errors === 0, log);
      assert.deepEqual(report.tool_outputs, main[1].preceding_tools);
      assert.equal(main[1].input_delta, 0);
      if (director) assert.ok(log.indexOf('"route"') < log.indexOf('"tool"'), log);
    }
    if (scenario === 'unreported') assert.equal(stdout.trim(), '42');
    assert.ok((await invoke('list')).stdout.includes(id));
    console.log(scenario, (await invoke('report', id)).stdout.trim());
  }

  const exportProject = async () => (await invoke('report')).stdout.trim();
  const priorRequests = requests.length;
  const firstFile = await exportProject();
  const firstText = readFileSync(firstFile, 'utf8');
  const firstReport = JSON.parse(firstText);
  assert.equal(firstReport.schema, 'onp.feedback.v1');
  assert.equal(statSync(firstFile).mode & 0o077, 0);
  assert.doesNotMatch(firstText, /private-|project-graph-goal|local-dummy-key|onplab|onp-omp-|events.jsonl/);
  assert.equal(firstReport.runs.length, 9);
  assert.equal(firstReport.usage.known_total, 15 * 130);
  assert.equal(firstReport.usage.request_hooks, 15);
  assert.equal(firstReport.usage.by_role.subagent.known_total, 130);
  assert.equal(firstReport.usage.by_role.director.known_total, 8 * 130);
  assert.equal(firstReport.usage.by_kind.interactive_director.known_total, 8 * 130);
  assert.equal(firstReport.usage.by_kind.subagent.known_total, 130);
  assert.equal(firstReport.usage.by_phase.initialization.known_total, 15 * 130);
  assert.ok(firstReport.runs.every(r => r.turns.every(t => t.phase === 'initialization')));
  assert.deepEqual(firstReport.usage.routes, { direct: 1, full: 1, prune: 1, unreported: 1 });
  assert.ok(firstReport.usage.injection.guidance_bytes > 0);
  assert.ok(firstReport.usage.injection.brief_bytes > 0);
  assert.ok(firstReport.runs.every(r => r.assessments.join() === 'rework,pass'));
  assert.equal(firstReport.usage.main_active_union_ms, firstReport.usage.main_active_ms);
  appendFileSync(join(fullRun, 'events.jsonl'), '{"private-damage":');
  const secondFile = await exportProject();
  assert.notEqual(firstFile, secondFile);
  assert.equal(readFileSync(firstFile, 'utf8'), firstText);
  const secondReport = JSON.parse(readFileSync(secondFile, 'utf8'));
  assert.equal(secondReport.revision, firstReport.revision);
  assert.deepEqual(secondReport.usage, firstReport.usage);
  assert.deepEqual(secondReport.runs.find(r => r.subagent_tokens).gaps, ['events_unreadable']);
  assert.equal(requests.length, priorRequests);
  console.log('Project feedback: 9 scoped runs, exact token totals, private snapshots and torn journal passed');

  // Exercise actual dispatch with a local provider, including the assigned worktree and handoff.
  const git = (...args) => execute('git', args, { cwd, env: { PATH: process.env.PATH, HOME: root } });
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
  // F08. Two different deliveries share a dependency. A protected contract links a third domain.
  await invoke('budget', '--slots', '2', '--seconds', '90');
  const query = async (...args) => JSON.parse((await invoke(...args)).stdout);
  const guide = join(root, 'guide.json');
  writeFileSync(guide, JSON.stringify({
    sources: ['private-file:1'], practices: 'private-guide', verify: 'read private-file', troubleshoot: 'ask Director',
  }));
  const beforeTeam = (await query('brief')).revision;
  for (const [domain, node, name, remit] of [
    ['delivery', 'first', 'Delta', 'coordinate deliveries'],
    ['protocol', 'wire', 'Iris', 'protect protocol'],
    ['audit', 'audit', 'Atlas', 'audit outputs'],
    ['other', 'isolated', 'Tess', 'unrelated-remit'],
  ]) {
    await invoke('node', node, node, '--domain', domain);
    await invoke('appoint', domain, name, '--model', 'lab/local', '--remit', remit,
      '--exclusions', `outside ${domain}`, '--reason', 'private-selection-reason', '--guide', guide);
  }
  await invoke('node', 'first', 'left client', '--domain', 'delivery', '--uses', 'wire');
  await invoke('node', 'second', 'right client', '--domain', 'delivery', '--uses', 'wire');
  await invoke('node', 'follow', 'after left', '--domain', 'delivery');
  await invoke('contract', 'shared', 'compatible frames', '--node', 'wire', '--node', 'audit');
  for (const [side, node, other] of [['left', 'first', 'right'], ['right', 'second', 'left']]) {
    await invoke('task', side, `private-input ${side} outcome`, '--node', node, '--owner', 'Delta',
      '--scope', side, '--exclusions', `leave ${other} alone`, '--accept', `wave-${side}`, '--seconds', '12');
  }
  const batch = join(root, 'tasks.json');
  const base = { owner: 'delivery', nodes: ['first'], accept: 'output verified', seconds: 12, exclusions: 'only assigned files' };
  writeFileSync(batch, JSON.stringify([
    { ...base, id: 'leftCopy', goal: 'private-input left outcome', scope: ['copy'] },
    { ...base, id: 'leftOverlap', goal: 'check left outcome', scope: ['left/test'] },
    { ...base, id: 'follow', goal: 'inspect delivery', nodes: ['follow'], scope: ['report'], needs: ['left'], direct: true },
    { ...base, id: 'audit', goal: 'check frames', nodes: ['audit'], owner: 'audit', scope: ['checks'] },
    { ...base, id: 'isolated', goal: 'unrelated-work', nodes: ['isolated'], owner: 'other', scope: ['other'] },
  ]));
  await invoke('batch', batch);
  await invoke('task', 'unclear', 'missing non-goals', '--node', 'first', '--owner', 'delivery',
    '--scope', 'unclear', '--accept', 'clear', '--seconds', '12');
  await invoke('task', 'vacancy', 'direct without Lead', '--node', 'entry', '--owner', 'service',
    '--scope', 'vacancy', '--accept', 'confirmed', '--seconds', '12', '--direct');
  await assert.rejects(invoke('task', 'empty', ' ', '--node', 'first', '--owner', 'delivery',
    '--scope', 'empty', '--accept', 'clear'), /goal/);
  const pending = (await query('summary', '--since', String(beforeTeam))).tasks;
  assert.match(pending.unclear.blockers.join(), /missing task exclusions/);
  assert.match(pending.vacancy.blockers.join(), /appointed Lead/);
  const plan = await query('plan', '--domain', 'delivery', '--parallel', '2');
  assert.deepEqual(plan.selected, ['left', 'right']);
  assert.equal(plan.deferred.leftCopy, 'duplicate delivery held by left');
  assert.equal(plan.deferred.leftOverlap, 'scope held by left');
  const events = (await query('changes', '--since', String(beforeTeam), '--limit', '50')).events;
  assert.ok(events.some(e => e.action === 'appoint' && e.domain === 'delivery' && e.lead === 'Delta'));
  assert.ok(events.some(e => e.task === 'left' && e.domains.includes('delivery')));
  const left = await query('context', 'left');
  assert.equal(left.division.role, 'worker');
  assert.equal(left.division.lead.name, 'Delta');
  assert.equal(left.division.lead.exclusions, 'outside delivery');
  assert.equal(left.return_to, 'Delta');
  assert.equal(left.direct, false);
  assert.equal(left.exclusions, 'leave right alone');
  assert.deepEqual(Object.keys(left.division.adjacent), ['audit', 'protocol']);
  assert.equal(left.division.adjacent.protocol.name, 'Iris');
  assert.equal(left.division.related.right.goal, 'private-input right outcome');
  assert.deepEqual(left.division.related.right.scope, ['right']);
  assert.equal(left.division.related.audit.domain, 'audit');
  assert.equal(left.division.related.follow.relation, 'consumer');
  assert.equal(left.division.related.follow.direct, true);
  assert.doesNotMatch(JSON.stringify(left), /unrelated-work|Tess|private-selection-reason|private-guide/);
  const direct = await query('context', 'follow');
  assert.equal(direct.division.role, 'lead');
  assert.equal(direct.return_to, 'Director');
  assert.equal(direct.division.related.left.relation, 'prerequisite');
  for (const [role, recipient] of [['director', 'user'], ['lead', 'Director']]) {
    const card = await query('context', 'left', '--role', role);
    assert.equal(card.division.role, role);
    assert.equal(card.return_to, recipient);
    assert.equal(card.division.adjacent.audit.name, 'Atlas');
  }
  await invoke('experience', 'pointer', 'prior-theory', '--node', 'wire', '--author', 'Delta',
    '--condition', 'frames', '--reconsider', 'changes', '--evidence', 'private-test');
  const required = Buffer.byteLength(JSON.stringify(await query('context', 'left', '--advice', '0')));
  const bounded = await query('context', 'left', '--max-bytes', String(required));
  assert.deepEqual(bounded.division, left.division);
  assert.deepEqual(bounded.experiences, []);
  await assert.rejects(invoke('context', 'left', '--max-bytes', String(required - 1)), /required context/);
  const startRevision = (await query('brief')).revision;
  await assert.rejects(invoke('dispatch', '--workers-only', '--parallel', '2', '--domain', 'delivery', '--model', 'onplab/private-model'), error => {
    assert.equal(error.code, 1);
    const wave = JSON.parse(error.stdout);
    assert.equal(wave.submitted, 1, `${error.stdout}\n${error.stderr}`);
    assert.equal(wave.incomplete, 1, error.stdout);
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
  const submitted = await query('context', 'left');
  assert.equal(submitted.previous_handoff.handoff.text, 'left checked');
  assert.equal(submitted.experiences[0].text, 'prior-theory');
  for (const flags of [['--role', 'reviewer'], ['--independent']]) {
    const clean = await query('context', 'left', ...flags);
    assert.equal(clean.exclusions, 'leave right alone');
    assert.equal(clean.contracts[0].text, 'compatible frames');
    assert.equal(clean.division.domain, 'delivery');
    assert.doesNotMatch(JSON.stringify(clean), /Delta|Iris|left checked|prior-theory|private-test|private-guide|right outcome/);
  }
  console.log('Scoped responsibilities, conflicts, context limits and independent views passed');
  console.log('Attempt updates merged, isolated and delivered without follow-up requests');
  console.log('Concurrent OMP workers, independent settlement and partial failure passed');

  for (const action of ['pause', 'claim']) {
    const gate = {
      started: Promise.withResolvers(),
      release: Promise.withResolvers(), requests: 0,
    };
    interventions.set(action, gate);
    await invoke('task', action, 'private-input', '--node', 'entry', '--owner', 'lead', '--scope', action, '--accept', `interrupt-${action}`, '--seconds', '12');
    const dispatch = assert.rejects(invoke('dispatch', action, '--workers-only', '--model', 'onplab/private-model'), /Workspace retained/);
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

  // Managed dispatch reads the isolated agent's config, without the explicit --config used by run.
  writeFileSync(join(root, 'config.yml'), readFileSync(join(root, 'lab.yml'), 'utf8') +
    'compaction: {enabled: true, methodOrder: [soft], midTurnEnabled: true, asyncEnabled: false, thresholdTokens: 42000, keepRecentTokens: 1}\n');
  await invoke('task', 'recover', 'Verify retry', '--node', 'entry', '--owner', 'lead', '--scope', 'private-file', '--accept', 'recover-acceptance', '--seconds', '12');
  scenario = 'interrupted';
  const dispatch = assert.rejects(invoke('dispatch', 'recover', '--workers-only', '--model', 'onplab/private-model'), /Workspace retained/);
  const response = await Promise.race([interrupted.promise, dispatch]);
  assert.ok(response, 'finding must complete before interruption');
  await invoke('pause', 'recover', 'stop before handoff');
  await dispatch;
  assert.ok(response.destroyed);
  const prior = JSON.parse((await invoke('history', 'recover')).stdout).task.attempts[0];
  assert.equal(prior.compactions, 0);
  assert.ok(!prior.handoffs?.length);
  const { findings } = JSON.parse((await invoke('context', 'recover')).stdout);
  assert.deepEqual(findings.map(f => [f.text, f.evidence, f.experience, f.version]), [
    ['retry disproved', 'private-file:1', 'note', 1],
  ]);
  await invoke('return', 'recover', prior.id, 'confirmed stopped', '--stopped');
  await invoke('resume', 'recover');
  scenario = 'recovered';
  await invoke('dispatch', 'recover', '--workers-only', '--model', 'onplab/private-model');
  const recovered = JSON.parse((await invoke('history', 'recover')).stdout).task;
  assert.equal(recovered.progress, 'review');
  assert.equal(recovered.attempts.length, 2);
  assert.equal(recovered.attempts[1].compactions, 1);
  assert.equal(recovered.attempts[1].handoffs.at(-1).text, 'recovered both findings');
  assert.deepEqual(recoveryCalls, ['interrupted', 'interrupted', 'recovered', 'recovered', 'summary', 'summary', 'recovered', 'recovered']);
  console.log('Findings survived interruption and native OMP compaction. HTTP requests', recoveryCalls, { auxiliaryCalls });
  await invoke('goal', 'revised delivery requirement');
  const revised = await query('context', 'left', '--role', 'reviewer');
  assert.equal(revised.original_goal, 'project-graph-goal');
  assert.equal(revised.project_goal, 'revised delivery requirement');
  const concurrent = JSON.parse(readFileSync(await exportProject(), 'utf8'));
  assert.ok(concurrent.usage.main_active_union_ms < concurrent.usage.main_active_ms);
  assert.equal(concurrent.project.counts.claim, 1);
  assert.ok(concurrent.project.counts.pause >= 2);
  assert.ok(concurrent.project.tasks.some(t => t.attempts.some(a => a.compactions === 1)));
  const managed = concurrent.runs.filter(r => r.operation !== null);
  assert.ok(managed.some(r => r.kind === 'execution' && r.hub_registered));
  assert.ok(Number.isInteger(concurrent.project.milestones.first_attempt_ms));
  assert.ok(concurrent.usage.by_phase.execution.known_total > 0);
  assert.ok(managed.some(r => r.main_context.peak_input_tokens === 55000 && r.turns.some(t => t.input_delta < 0)));
  assert.deepEqual(concurrent.coverage.missing_operations, []);
} finally {
  await stopHost();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
