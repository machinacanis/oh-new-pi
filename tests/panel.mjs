import { startHost } from './host.mjs';
// Optional Linux TUI smoke test. Run with node tests/panel.mjs [path/to/onp].
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-panel-'));
const cwd = join(root, 'repo');
const env = { HOME: root, PATH: process.env.PATH, LANG: 'C.UTF-8', SHELL: '/bin/sh',
  PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root, OMP_DAEMON_DIR: join(root, 'daemon'),
  OMP_DAEMON_IDLE_GRACE_MS: '500', OMP_SKIP_SETUP: '1' };
const options = { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 };
const run = (file, ...args) => execFileSync(file, args, options);
const cli = (...args) => JSON.parse(run(binary, ...args));
const socket = ['-u', '-S', join(root, 'tmux.sock'), '-f', '/dev/null'];
const tmux = (...args) => run('tmux', ...socket, ...args);
const capture = ['capture-pane', '-p', '-t', 'panel'];
const send = (...keys) => tmux('send-keys', '-t', 'panel', ...keys);
const goal = 'Render the order total';
const proposal = 'Round each line item';
const discussion = 'Can we discuss offline orders first?';
const chatGoal = '断网再连也别重复下单，支付接口保持不变';
const query = 'Which folder contains the order tests?';
const resume = '接着上次的来，先看看卡在哪儿了';
const chatMap = {
  nodes: [
    { id: 'orders', domain: 'store', description: 'Offline orders', files: ['retry.ts'], uses: ['payments'] },
    { id: 'payments', domain: 'payments', description: 'Protected payment interface', files: [], uses: [] },
  ],
  tasks: [{ id: 'retry', owner: 'store', goal: 'Retry a pending order', nodes: ['orders'], scope: ['retry.ts'],
    accept: 'No duplicates', seconds: 30, exclusions: 'No payment interface changes' }],
};
const inspecting = Promise.withResolvers();
const inspectDone = Promise.withResolvers();
const releaseWorker = Promise.withResolvers();
const releaseLead = Promise.withResolvers();
const reviewSummary = 'Totals ready for independent checks';
let architectEffort = 'high';
let directorRequest;
const modelRequests = [];
let wrote = false;
const stopHost = await startHost(binary, env, ['panelprobe', 'workerprobe']);
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  modelRequests.push({
    director: body.includes('You are the ONP Director.'), resume: body.includes(resume),
    report: body.includes('/onp report'), title: /\btitle\b/i.test(body),
    prediction: /\bpredict\w*\b/i.test(body), tools: JSON.parse(body).tools?.length ?? 0,
  });
  assert.ok(!body.includes('private-ability-note'));
  assert.doesNotMatch(body, /offline specialist/);
  if (!body.includes('ONP_LEAD_DISPATCH')) assert.doesNotMatch(body, /order totals/);
  const delta = { role: 'assistant', content: 'Local reply' };
  let command;
  const request = JSON.parse(body);
  const leadEvent = body.includes('ONP_LEAD_') && request.messages.filter(m => m.role === 'user').flatMap(m =>
    typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n').match(/^ONP_LEAD_(DISPATCH|HANDBACK) (.+)$/m);
  if (leadEvent) {
    assert.equal(request.model, 'panelprobe');
    const data = JSON.parse(leadEvent[2]);
    if (leadEvent[1] === 'DISPATCH') {
      assert.deepEqual(data.tasks.map(t => t.id), ['total']);
      delta.content = JSON.stringify({ decisions: [{ task: 'total', action: 'delegate',
        reason: 'One small arithmetic change', guidance: 'Show the sum and keep payment handling unchanged' }] });
    } else {
      assert.equal(data.task, 'total');
      assert.equal(data.phase, 'handback');
      await releaseLead.promise;
      delta.content = JSON.stringify({ action: 'ready', summary: reviewSummary });
    }
  } else if (body.includes('ONP_DESIGN_ARCHITECT') && !request.tools?.length) {
    // Auto can ask OMP's judge to classify the same prompt without the role's tools.
    assert.equal(architectEffort, 'auto');
    delta.content = 'low';
    if (!request.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'judge', object: 'chat.completion', created: 1000, model: request.model,
        choices: [{ index: 0, message: delta, finish_reason: 'stop' }] }));
      return;
    }
  } else if (body.includes('ONP_DESIGN_ARCHITECT')) {
    assert.equal(request.model, 'workerprobe');
    if (architectEffort === 'high') assert.equal(request.reasoning_effort, 'high');
    else assert.ok(['low', 'high'].includes(request.reasoning_effort));
    if (request.messages.some(m => m.role === 'tool')) {
      inspecting.resolve();
      await inspectDone.promise;
      delta.content = 'not a design';
    } else {
      delta.tool_calls = [{ index: 0, id: 'inspect', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'orders.txt' }) } }];
    }
  } else if (body.includes('You are the ONP Director.') && (body.includes(discussion) || body.includes(resume))) {
    const { messages } = JSON.parse(body);
    directorRequest = messages.flatMap(({ content }) => content).map(part => part?.text ?? part).join('\n');
    if (body.includes(resume)) delta.content = 'Ready work reviewed';
    else if (!body.includes(chatGoal)) delta.content = body.includes(query) ? 'Folder query answered' : 'Discussing offline orders';
    else if (directorRequest.includes('ONP brief (project data')) delta.content = 'Continuing the same project';
    else if (messages.some(message => message.role === 'tool')) delta.content = 'Project recorded';
    else command = { args: ['init', '--map', '-', '--', chatGoal], input: JSON.stringify(chatMap) };
  } else if (!wrote && body.includes(goal)) {
    assert.equal(JSON.parse(body).model, 'workerprobe');
    assert.equal(JSON.parse(body).reasoning_effort, 'low');
    const tools = request.tools.map(t => t.function.name);
    assert.ok(tools.includes('onp'));
    assert.deepEqual(tools.filter(t => ['bash','eval','task','read','grep','glob','edit','write'].includes(t)), []);
    const inputs = request.messages.filter(m => m.role === 'tool');
    if (!inputs.length) {
      await releaseWorker.promise;
      command = { args: ['route','--path','orders.txt','--line','2'] };
    } else {
      const amounts = JSON.stringify(inputs).match(/amounts: (\d+), (\d+)/);
      assert.ok(amounts, 'Worker must receive order amounts from its assigned graph source');
      const total = Number(amounts[1]) + Number(amounts[2]);
      wrote = true;
      command = { args: ['handoff', 'calculated order total'], files: [{ path: 'total.ts', content: `export const total = ${total}\n` }] };
    }
  }
  if (command) delta.tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'onp', arguments: JSON.stringify(command) } }];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test',
    object: 'chat.completion.chunk', created: 1000, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  emit(delta, null);
  emit({}, delta.tool_calls ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
});

let observer;
// A tmux control client signals output. Match the rendered pane, since OMP can repaint just a few cells.
async function until(label, matches, timeout = 5000) {
  const signal = AbortSignal.timeout(timeout);
  while (!signal.aborted) {
    if (matches(tmux(...capture))) return;
    const event = await once(observer.stdout, 'data', { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
    if (!event) break;
  }
  // A final redraw can arrive while the control client is attaching to stdout.
  const last = tmux(...capture);
  if (!matches(last)) assert.fail(`Timed out waiting for ${label}; focus: ${last.split('\n').find(s => s.includes('❯'))?.trim()}`);
}
async function submit(command) {
  send('-l', `${command} `);
  await until(`editor input ${command}`, screen => screen.includes(command));
  send('Enter');
}
async function exitSession() {
  await submit('/exit');
  tmux('wait-for', 'finished');
  assert.equal(tmux('display-message', '-p', '-t', 'panel', '#{pane_dead_status}').trim(), '0');
}
const dialog = screen => /\bYes\b/.test(screen) && /\bNo\b/.test(screen);
const selected = label => screen => screen.includes('❯ ' + label);
const home = screen => screen.includes('ONP · Display orders') && screen.includes('模型等级');
const tasks = screen => screen.includes('ONP · 任务') && screen.includes(goal) && !dialog(screen);
const decisions = screen => screen.includes('ONP · 决定') && screen.includes(proposal) && !dialog(screen);
async function move(label, ...keys) {
  send(...keys);
  await until('focus ' + label, selected(label));
}
async function open(label, ...keys) {
  if (keys.length) await move(label, ...keys);
  else await until('selected ' + label, selected(label));
  send('Enter');
}
async function confirm(action, updated) {
  const revision = cli('status').revision;
  await open(action);
  await until(action + ' confirmation', dialog);
  assert.equal(cli('status').revision, revision, action + ' applied before confirmation');
  send('Enter');
  await until(action + ' result', screen => !dialog(screen) && updated(screen));
}

async function answer(label, value) {
  await until(label, screen => screen.includes(label));
  send('-l', value);
  send('Enter');
}
async function check(action, result, mode) {
  await open(action);
  if (mode === 'reuse') {
    await open('沿用上次验收设置');
  } else {
    if (mode === 'change') {
      await until('check settings loaded', selected('沿用上次验收设置'));
      await open('更换命令或验收人', 'Down');
    }
    await answer('可信验收命令', '["grep","-q","total = 12","total.ts"]');
    await answer('独立验收人', 'tester');
  }
  await until('confirm check', screen => dialog(screen) && screen.includes('tester') && screen.includes('total = 12'));
  send('Enter');
  await until(result, screen => !dialog(screen) && screen.includes(mode === 'change' ? result : `total  ·  ${result}`));
}

try {
  mkdirSync(cwd);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  writeFileSync(join(root, 'models.yml'), `providers:
  lab:
    baseUrl: http://127.0.0.1:${server.address().port}/v1
    api: openai-completions
    apiKey: local-test
    models:
      - id: workerprobe
        name: WorkerProbe
        input: [text]
        reasoning: true
        thinking: {mode: effort, efforts: [low, high], requiresEffort: true}
        compat: {supportsReasoningEffort: true}
        contextWindow: 65536
        maxTokens: 4096
      - {id: panelprobe, name: panelprobe, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
`);
  const config = join(root, 'config.yml');
  writeFileSync(config, `memory: {backend: off}
models: {offline: true}
startup: {checkUpdate: false}
prewalk: {enabled: false}
autolearn: {enabled: false}
advisor: {enabled: false}
retry: {enabled: false, maxRetries: 0, modelFallback: false}
modelRoles: {default: lab/panelprobe, smol: lab/panelprobe, slow: lab/panelprobe}
`);
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'Local');
  run('git', 'config', 'user.email', 'local@example.invalid');
  writeFileSync(join(cwd, 'orders.txt'), 'Read the requirements for totals\namounts: 5, 7\n');
  run('git', 'add', 'orders.txt');
  run('git', 'commit', '-qm', 'base');

  tmux('new-session', '-d', '-s', 'panel', '-x', '150', '-y', '48', '--', binary, 'run', '--',
    '--no-extensions', '--no-session', '--config', config, '--no-title', '--no-prewalk', '--no-context-files',
    '--no-rules', '--no-skills', '--no-lsp', '--only-mcp=onp-none', '--offline', '--model', 'lab/panelprobe',
    '--thinking', 'off', ';', 'set-option', 'remain-on-exit', 'on', ';', 'set-hook', '-g', 'pane-died', 'wait-for -S finished');
  observer = spawn('tmux', [...socket, '-C', 'attach-session', '-f', 'ignore-size', '-t', 'panel'],
    { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const editor = screen => /panelprobe.*\n╰─(?:\s|$)/i.test(screen) && !screen.includes('↑/↓ navigate');
  await until('OMP editor', editor, 15000);
  await submit('/onp model');
  await open('新建等级');
  await answer('新建等级 · 名称', 'standard');
  await until('model picker', screen => screen.includes('添加候选 · standard') && screen.includes('lab/panelprobe'));
  send('-l', 'panelprobe');
  await until('filtered model', screen => screen.includes('panelprobe') && !screen.includes('lab/workerprobe'));
  send('Enter');
  await until('tier editor', screen => screen.includes('分配给角色') && screen.includes('当前首选'));
  await open('添加候选', 'Down');
  await until('second candidate', screen => screen.includes('添加候选 · standard') && screen.includes('lab/workerprobe'));
  send('Enter');
  await until('native effort picker', screen => screen.includes('推理强度 · lab/workerprobe') && selected('跟随 OMP')(screen));
  assert.match(tmux(...capture), /\bauto\b/);
  assert.doesNotMatch(tmux(...capture), /\bmedium\b/);
  await open('high', 'Down', 'Down');
  await until('two candidates', screen => screen.includes('分配给角色') && screen.includes('lab/workerprobe:high'));
  await open('lab/workerprobe');
  await open('编辑私人批注');
  await answer('私人批注 · 仅保存在本机', 'private-ability-note');
  await until('note displayed', screen => screen.includes('候选 · 私人：private-ability-note'));
  await open('lab/workerprobe');
  await open('编辑 Lead 提示', 'Down', 'Down');
  await answer('共享提示', 'order totals');
  const leadHint = '私人：private-ability-note · Lead：order totals';
  await until('separate Lead hint', screen => screen.includes('候选 · ' + leadHint));
  await open('lab/workerprobe');
  await open('编辑 Director 提示', 'Down', 'Down', 'Down', 'Down');
  await answer('Director 可在选择 Lead 时参考', 'offline specialist');
  const annotated = leadHint + ' · Director：offline specialist';
  await until('separate Director hint', screen => screen.includes('候选 · ' + annotated));
  await open('lab/workerprobe');
  await open('上移', 'Down', 'Down', 'Down', 'Down', 'Down', 'Down');
  await until('priority changed', screen => screen.includes('当前首选 · ' + annotated));
  await open('添加候选', 'Down', 'Down');
  await until('same model different effort', screen => screen.includes('添加候选 · standard') && screen.includes('lab/workerprobe'));
  send('Enter');
  await until('only unused efforts', screen => screen.includes('推理强度 · lab/workerprobe') && selected('跟随 OMP')(screen));
  assert.doesNotMatch(tmux(...capture), /\bhigh\b/);
  await open('low', 'Down');
  await until('distinct candidates', screen => selected('lab/workerprobe:low')(screen) && screen.includes('lab/workerprobe:high'));
  await open('分配给角色', 'Down', 'Down');
  await open('Worker');
  await until('tier assigned', screen => screen.includes('分配给角色') && screen.includes('Worker'));
  const setting = join(env.XDG_CONFIG_HOME, 'onp/models/policy.json');
  const policy = () => JSON.parse(readFileSync(setting, 'utf8'));
  const high = { id: 'lab/workerprobe', effort: 'high', note: 'private-ability-note' };
  const low = { id: 'lab/workerprobe', effort: 'low' };
  assert.deepEqual(policy().tiers[0].models, [{ ...high, hint: 'order totals', directorHint: 'offline specialist' }, { id: 'lab/panelprobe' }, low]);
  assert.equal(policy().roles.worker, 'standard');
  send('Escape');
  await until('tier list', screen => screen.includes('角色分配') && screen.includes('3 个候选'));
  send('Escape');
  await until('model picker closed', editor);
  const project = join(cwd, '.omp/onp/project.json');
  await submit('/onp model lead standard');
  await until('shared tier', screen => policy().roles.lead === 'standard' && editor(screen));
  await submit('/onp');
  await until('empty panel returns to chat', screen => editor(screen) && screen.includes('请在对话中告诉 Director'));
  assert.doesNotMatch(tmux(...capture), /初始化/);
  send('-l', '/onp i');
  await until('impact completion', screen => screen.includes('impact'));
  assert.doesNotMatch(tmux(...capture), /Initialize ONP|\binit\b/);
  send('-l', 'nit Discard this goal ');
  await until('removed command typed', screen => screen.includes('/onp init Discard this goal'));
  send('Enter');
  await until('removed command refused', screen => editor(screen) && screen.includes('未知或不可用的子命令'));
  await submit('/onp help');
  await until('project help', screen => editor(screen) && screen.includes('/onp team') && screen.includes('/onp design'));
  assert.doesNotMatch(tmux(...capture), /\/onp init(?! Discard)|Initialize ONP/);
  assert.equal(existsSync(project), false);
  console.log('Empty panel returns to chat and no user initialization route remains');
  cli('init', '--', 'Display orders');
  await submit('/onp model architect standard');
  await until('architect tier', screen => policy().roles.architect === 'standard' && editor(screen));
  await submit(`/onp design ${cli('brief').revision} ["total.ts"]`);
  await until('Architect registration', screen => screen.includes('Alt+A') && /architect/i.test(screen), 12000);
  await Promise.race([inspecting.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Architect did not inspect orders')), 10000).unref())]);
  send('M-a');
  await until('live Architect in native Alt+A', screen => screen.includes('Agent Hub') && /architect/i.test(screen));
  await until('live source inspection', screen => screen.includes('Agent Hub') && screen.includes('orders.txt') && /workerprobe.*high/.test(screen));
  console.log('Native Alt+A showed live Architect and orders.txt inspection');
  send('Escape');
  inspectDone.resolve();
  await until('malformed draft rolled back', screen => editor(screen) && screen.includes('invalid architect response'), 10000);
  assert.equal(cli('status').nodes, 0);
  assert.equal(cli('status').reserved_ms, 0);
  const guide = join(root, 'guide.json');
  writeFileSync(guide, JSON.stringify({ sources: ['order specification v1'], practices: 'Use integer cents',
    verify: 'Check duplicate orders', troubleshoot: 'Contact the store owner' }));
  const appoint = invoke => invoke('appoint', 'store', 'Atlas', '--remit', 'Order summaries', '--exclusions', 'Payment handling',
    '--model', 'lab/panelprobe', '--reason', 'Invoice experience', '--guide', guide);
  cli('node', 'order', 'Order summary', '--domain', 'store', '--file', 'orders.txt');
  appoint(cli);
  cli('task', 'total', goal, '--node', 'order', '--owner', 'store', '--scope', 'total.ts',
    '--accept', 'Show the sum', '--seconds', '30', '--exclusions', 'Payment handling');
  cli('decide', 'rounding', proposal, '--author', 'store', '--reason', 'Match invoices', '--node', 'order');
  const task = () => cli('history', 'total').task;
  // The CLI test host has a different catalog. Inspect the actual TUI's live, authenticated routes.
  const runs = join(root, 'onp/runs');
  const tuiEvents = readdirSync(runs).filter(id => existsSync(join(runs, id, 'hub.path')))
    .map(id => join(runs, id, 'events.jsonl')).filter(path => path !== env.ONP_EVENTS);
  assert.equal(tuiEvents.length, 1);
  const modelCli = (...args) => JSON.parse(execFileSync(binary, args, { ...options, env: { ...env, ONP_EVENTS: tuiEvents[0] } }));
  assert.deepEqual(cli('history').events.find(e => e.action === 'role-end').detail.execution.models, ['lab/workerprobe:high']);
  architectEffort = 'auto';
  await assert.rejects(promisify(execFile)(binary, ['design', '--if-revision', String(cli('brief').revision), '--scope', 'total.ts',
    '--architect-model', 'lab/workerprobe:auto'], { cwd, env: { ...env, ONP_EVENTS: tuiEvents[0] }, timeout: 15000 }), /invalid architect response/);
  assert.deepEqual(cli('history').events.at(-1).detail.execution.models, ['lab/workerprobe:auto']);
  console.log('Managed Architect high and auto verified through OMP and project evidence');
  const preview = modelCli('worker-models', 'total');
  assert.deepEqual(preview.candidates, [{ id: 'lab/workerprobe:high', hint: 'order totals' }, { id: 'lab/panelprobe' }, { id: 'lab/workerprobe:low' }]);
  assert.equal(preview.choices.total.model, 'lab/workerprobe:high');
  assert.throws(() => modelCli('choose-model', 'total', 'lab/workerprobe', '--reason', 'outside tier'), /outside the assigned Worker tier/);
  assert.throws(() => modelCli('worker-models', 'total', '--model', 'lab/workerprobe:medium'), /no available model for worker/);
  assert.throws(() => modelCli('worker-models', 'total', '--model', 'lab/workerprobe:off'), /no available model for worker/);
  assert.equal(modelCli('worker-models', 'total', '--model', 'lab/workerprobe:auto').choices.total.model, 'lab/workerprobe:auto');
  modelCli('choose-model', 'total', 'lab/workerprobe:low', '--reason', 'simple arithmetic');
  const decision = () => cli('history', 'rounding').decision[0];
  assert.equal(task().claimed, false);
  assert.equal(decision().seen, false);
  await submit('/onp');
  await until('root menu', home);
  await move('决定', 'Down');
  await move('任务', 'Up');
  send('Escape');
  await until('Esc restores editor', editor);
  await submit('/onp');
  await until('reopened', home);
  send('C-c');
  await until('Ctrl+C restores editor', editor);
  assert.equal(task().claimed, false);
  await submit('/onp');
  await until('editor accepted another command', home);
  console.log('Native Up, Down, Esc and Ctrl+C returned focus to a usable OMP editor');
  const beforeDraft = modelRequests.length;
  const revision = cli('brief').revision;
  async function discardDraft(text) {
    await until('editable draft ' + text, screen => editor(screen) && screen.includes(text) && screen.includes(`项目 r${revision}`));
    send('-l', '只说风险');
    await until('edited without submitting', screen => screen.includes('只说风险'));
    send('C-u');
    await until('draft cleared', screen => editor(screen) && !screen.includes('只说风险') && !screen.includes(text));
    assert.equal(cli('brief').revision, revision);
    await submit('/onp');
    await until('menu reopened', home);
  }
  await open('回到对话', 'Down', 'Down', 'Down', 'Down', 'Down', 'Down');
  await discardDraft('方案 rounding v1 的取舍');
  await open('决定', 'Down');
  await open('rounding');
  await open('回到对话讨论此方案', 'Down', 'Down', 'Down');
  await discardDraft('方案 rounding v1 的取舍');
  assert.equal(decision().approved_by, null);
  assert.equal(decision().seen, false);
  await open('任务');
  await open('total');
  await until('task actions loaded', selected('接管'));
  await open('回到对话讨论此任务', 'Down', 'Down');
  await discardDraft('任务 total 现在进展如何');
  assert.equal(modelRequests.length, beforeDraft);
  console.log('Home, decision and task returned editable questions without sending, marking read or approving');
  await open('任务');
  await until('task goal', tasks);
  await open('total');
  await open('接管');
  await until('stale claim confirmation', dialog);
  cli('budget', '--slots', '2');
  send('Enter');
  await until('stale claim refused', screen => tasks(screen) && screen.includes('project changed'));
  assert.equal(task().claimed, false);
  await open('total');
  await confirm('接管', screen => tasks(screen) && task().claimed === true);
  send('Escape');
  await until('home after claim', home);
  await open('团队', 'Down', 'Down', 'Down', 'Down', 'Down');
  await until('dormant appointment', screen => screen.includes('ONP · 团队') && screen.includes('Atlas  ·  待命') && screen.includes('Order summaries'));
  await open('store');
  await until('occupied work and remit', screen => screen.includes('total · 用户持有') && screen.includes('total.ts') &&
    screen.includes('Payment handling') && screen.includes('Invoice experience') && screen.includes('lab/panelprobe'));
  send('Escape');
  await until('back to team list', selected('store'));
  send('Escape');
  await until('back from team', home);
  await open('任务', 'Up', 'Up', 'Up', 'Up', 'Up');
  await until('return to claimed task', tasks);
  await open('total');
  await confirm('交还', screen => tasks(screen) && task().claimed === false);
  send('Escape');
  await until('task list returned to menu', home);
  await open('决定', 'Down');
  await until('decision text', decisions);
  await open('rounding');
  await confirm('标为已阅', screen => decisions(screen) && decision().seen === true);
  assert.equal(decision().approved_by, null);
  assert.deepEqual(cli('brief').pending_decisions, [{ id: 'rounding', version: 1 }]);
  assert.deepEqual(cli('ready'), []);
  await open('rounding');
  await confirm('批准此版本', screen => screen.includes('暂无决定') && !screen.includes(proposal) && decision().approved_by === 'user');
  assert.deepEqual(cli('brief').pending_decisions, []);
  assert.equal(cli('brief').actions.total.next, 'dispatch');
  send('Escape');
  await until('decisions returned to menu', home);
  await open('调度', 'Down');
  await open('预览并派发一批');
  await until('Lead mode selection', screen => selected('启用 Lead 管理')(screen) && screen.includes('领域负责人 · Atlas'));
  await open('不追加 Lead 咨询', 'Down');
  await until('no additional consultations preview', screen => dialog(screen) && screen.includes('不追加 Lead 咨询 · Atlas'));
  send('Escape');
  await until('cancelled dispatch', selected('预览并派发一批'));
  assert.equal(task().attempts.length, 0);
  await open('预览并派发一批');
  await open('启用 Lead 管理');
  await until('wave preview', screen => dialog(screen) && screen.includes('total → lab/workerprobe:low') && screen.includes('standard → lab/workerprobe:high') &&
    screen.includes('Lead Atlas') && screen.includes('额外计入预算，每次上限 120 秒'));
  assert.equal(task().attempts.length, 0);
  send('Enter');
  await until('launch', screen => screen.includes('预览并派发一批'));
  send('Escape');
  await until('back to home', home);
  await open('团队', 'Down', 'Down', 'Down');
  const duty = name => screen => selected('store')(screen) && screen.includes(`Atlas  ·  ${name}`);
  await until('managed Worker running without a live Lead consultation', duty('等待 Worker'), 15000);
  assert.equal(cli('status').consultation, null);
  releaseWorker.resolve();
  await until('live Lead inspecting the handback', duty('咨询中'), 15000);
  await open('store');
  const activeLead = cli('status').consultation;
  assert.equal(activeLead.phase, 'handback');
  await until('specific active consultation', screen => screen.includes(activeLead.id) && screen.includes('领域复核  total') && screen.includes('total · 待领域复核'));
  send('Escape');
  await until('return to live duty', duty('咨询中'));
  releaseLead.resolve();
  await until('Lead finished without accepting', duty('待命'), 15000);
  const domain = cli('team', '--domain', 'store').domains[0];
  const managed = domain.tasks.find(t => t.id === 'total').management;
  assert.equal(managed.since, domain.lead.since);
  assert.equal(managed.attempt, task().attempts.at(-1).id);
  assert.equal(managed.outcome, 'ready');
  assert.equal(task().progress, 'review');
  await open('store');
  await until('review evidence in domain menu', screen => screen.includes('领域已复核') && screen.includes(managed.attempt) && screen.includes(reviewSummary));
  send('Escape');
  await until('return to dormant team', duty('待命'));
  send('Escape');
  await until('team returned to home', home);
  await open('任务', 'Up', 'Up', 'Up', 'Up', 'Up');
  await until('submitted task', screen => tasks(screen) && screen.includes('total  ·  待审') && task().progress === 'review', 15000);
  assert.equal(task().attempts.at(-1).handoffs.at(-1).text, 'calculated order total');
  assert.equal(task().attempts.at(-1).worker, 'lab/workerprobe:low');
  assert.deepEqual(task().attempts.at(-1).execution.models, ['lab/workerprobe:low']);
  assert.doesNotMatch(readFileSync(project, 'utf8'), /private-ability-note|order totals|offline specialist/);
  await open('total');
  await check('验收候选', '待合并');
  assert.equal(task().progress, 'accepted');
  await open('total');
  await check('合并并检查', '已集成', 'reuse');
  assert.equal(task().progress, 'integrated');
  send('Escape');
  await until('back from tasks', home);
  await open('交付', 'Down', 'Down', 'Down');
  await until('delivery', screen => screen.includes('Integration') && screen.includes('Stable'));
  await move('验收并发布', 'Down', 'Down');
  await check('验收并发布', '共 1 次发布', 'change');
  const state = cli('status');
  assert.ok(state.stable && state.stable === state.integration);
  await open('Stable', 'Up', 'Up');
  await until('Stable evidence', screen => screen.includes('最近发布检查') && screen.includes('通过'));
  await open('导出 Stable');
  const destination = join(root, 'export');
  await answer('导出 Stable 到', destination);
  await until('confirm export', dialog);
  send('Enter');
  await until('export', screen => !dialog(screen) && screen.includes('导出 Stable · 已完成'));
  assert.equal(readFileSync(join(destination, 'total.ts'), 'utf8').trim(), 'export const total = 12');
  send('Escape');
  await until('delivery returned to menu', home);
  send('Escape');
  await until('panel closed', screen => editor(screen) && screen.includes('当前集成版本已发布'));
  const note = modelCli('model-note', 'total', task().attempts.at(-1).id, 'correct arithmetic', '--condition', 'sum checked');
  assert.equal(note.model, 'lab/workerprobe:low');
  assert.deepEqual(modelCli('worker-models').notes.map(n => n.model), ['lab/workerprobe:low']);
  await exitSession();
  console.log('OMP panel: revision guard, task control, decisions, dispatch, checks, Stable export and exit passed');

  const chat = join(root, 'empty');
  mkdirSync(chat);
  const chatCli = (...args) => JSON.parse(execFileSync(binary, args, { ...options, cwd: chat }));
  async function startDirector() {
    tmux('respawn-pane', '-t', 'panel', '-c', chat, '--', binary);
    await until('Director editor', screen => screen.includes('ONP Director') && editor(screen), 15000);
  }
  await startDirector();
  await submit(discussion);
  await until('discussion', screen => screen.includes('Discussing offline orders'));
  assert.match(directorRequest, /No ONP project yet/);
  assert.equal(existsSync(join(chat, '.omp/onp/project.json')), false);
  await submit(query);
  await until('one-time query', screen => screen.includes('Folder query answered'));
  assert.equal(existsSync(join(chat, '.omp/onp/project.json')), false);
  await submit(`${chatGoal}，先把分工理出来。`);
  await until('human authorization', screen => screen.includes('授权本次 ONP 操作'));
  assert.equal(existsSync(join(chat, '.omp/onp/project.json')), false);
  send('Enter');
  await until('project creation', screen => screen.includes('Project recorded') && screen.includes('执行前需登记 Git 基线'));
  const created = chatCli('status');
  assert.equal(created.goal, chatGoal);
  assert.equal(created.revision, 1);
  assert.equal(created.integration, null);
  assert.equal(created.nodes, 2);
  assert.equal(created.tasks[0].id, 'retry');
  assert.deepEqual(chatCli('impact', 'payments').tasks, ['retry']);
  assert.equal(created.running, 0);
  assert.equal(created.reserved_ms, 0);
  const saved = readFileSync(join(chat, '.omp/onp/project.json'), 'utf8');
  for (const text of [discussion, query, '先把分工理出来']) assert.ok(!saved.includes(text));
  await submit(chatGoal);
  await until('repeated goal', screen => screen.includes('Continuing the same project'));
  assert.equal(chatCli('status').revision, created.revision);
  console.log(tmux(...capture).trim());
  await exitSession();

  appoint(chatCli);
  chatCli('contract', 'dedup', 'One order after reconnect', '--node', 'orders');
  const brief = chatCli('brief');
  await startDirector();
  await until('pending work on startup', screen => screen.includes('执行前需登记 Git 基线') && screen.includes('retry'));
  await submit('/onp');
  await until('project restored', screen => screen.includes('ONP · ' + chatGoal) && screen.includes('空缺 1'));
  await open('团队', 'Down', 'Down', 'Down', 'Down', 'Down');
  await until('contact and vacancy restored', screen => screen.includes('负责人空缺') && screen.includes('Atlas') && screen.includes('待核清'));
  await open('payments');
  await until('protected domain without tasks', screen => screen.includes('暂无开发任务') && screen.includes('payments'));
  send('Escape');
  await until('back to team after vacancy', selected('payments'));
  send('Escape');
  await until('project root after restart', selected('团队'));
  send('Escape');
  await until('return to Director', editor);
  await submit('/onp model');
  await until('model recovered after restart', screen => screen.includes('lab/workerprobe:high') && screen.includes('3 个候选') && screen.includes('Worker'));
  await open('等级 · standard');
  await until('note and hint recovered', screen => screen.includes('当前首选 · ' + annotated));
  await open('lab/workerprobe');
  await open('清除 Lead 提示', 'Down', 'Down', 'Down');
  await until('Director hint preserved', screen => screen.includes('当前首选 · 私人：private-ability-note · Director：offline specialist') && !screen.includes('order totals'));
  assert.deepEqual(policy().tiers[0].models[0], { ...high, directorHint: 'offline specialist' });
  await open('lab/workerprobe');
  await open('清除 Director 提示', 'Down', 'Down', 'Down', 'Down');
  await until('only the note remains', screen => screen.includes('当前首选 · 私人：private-ability-note') && !screen.includes('offline specialist'));
  assert.deepEqual(policy().tiers[0].models, [high, { id: 'lab/panelprobe' }, low]);
  send('Escape');
  await until('back to tiers', screen => screen.includes('角色分配'));
  send('Escape');
  await until('back to conversation', editor);
  assert.equal(policy().roles.lead, 'standard');
  assert.equal(policy().roles.worker, 'standard');
  await submit('/onp model worker reset');
  await until('reset worker', screen => !policy().roles.worker && editor(screen));
  assert.equal(policy().roles.lead, 'standard');
  console.log('Model ordering, distinct Lead and Director hints, private notes, restart, sharing and reset passed');
  await submit(resume);
  await until('resumed project', screen => screen.includes('Ready work reviewed'));
  assert.ok(directorRequest.includes(JSON.stringify(brief)), 'missing current project brief');
  assert.match(directorRequest, /Atlas/);
  assert.match(directorRequest, /Order summaries/);
  const pending = chatCli('team', '--domain', 'store').domains[0].attention[0];
  assert.equal(pending.action, 'contract');
  assert.ok(directorRequest.includes(JSON.stringify(pending)));
  assert.match(directorRequest, /Retry a pending order/);
  assert.doesNotMatch(directorRequest, /No ONP project yet/);
  assert.deepEqual(chatCli('brief'), brief);
  // Include background traffic from the preceding chat in its own session's accounting.
  await exitSession();
  console.log('Resumed chat POST markers', modelRequests.filter(r => r.resume));
  await startDirector();
  const beforeReport = modelRequests.length;
  await submit('/onp report');
  await until('project feedback saved', screen => screen.includes('反馈文件已保存') && /onp-report-\d+-\d+\.json/.test(screen));
  const path = tmux(...capture).match(/onp-report-\d+-\d+\.json/)[0];
  const report = JSON.parse(readFileSync(join(root, 'onp/reports', path), 'utf8'));
  assert.equal(report.revision, brief.revision);
  assert.equal(report.project.summary.tasks, 1);
  assert.equal(report.project.summary.releases, 0);
  assert.deepEqual(report.runs.map(run => run.after_init), [true, false, false]);
  assert.deepEqual(report.runs.map(run => run.role), ['director', 'director', 'director']);
  assert.ok(report.runs[1].turns.length > 0);
  assert.ok(report.runs[2].gaps.includes('open_or_interrupted'));
  assert.equal(report.runs[2].request_hooks, 0);
  assert.deepEqual(chatCli('brief'), brief);
  await exitSession();
  assert.deepEqual(modelRequests.slice(beforeReport), []);
  console.log('TUI /onp report saved three Director sessions without another request or unrelated project data');
  console.log('Bare onp: Director discussion, conversational creation and restart with pending work passed');
} catch (error) {
  console.error('Panel failure:', error.stack);
  if (observer) {
    const screen = spawnSync('tmux', [...socket, ...capture], options);
    const status = spawnSync(binary, ['status'], options);
    console.error('Last terminal screen:\n' + (screen.stdout || screen.stderr));
    console.error('Project state:', status.stdout || status.stderr);
  }
  throw error;
} finally {
  inspectDone.resolve();
  releaseWorker.resolve();
  releaseLead.resolve();
  observer?.stdin.end();
  spawnSync('tmux', [...socket, 'kill-server'], options);
  server.close();
  server.closeAllConnections();
  await stopHost();
  rmSync(root, { recursive: true, force: true });
}
