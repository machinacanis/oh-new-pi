// Optional Linux TUI smoke test. Run with node tests/panel.mjs [path/to/onp].
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const chatGoal = 'Prevent duplicate offline orders';
const create = `Start a project here: ${chatGoal}`;
const resume = 'What is ready to work on?';
let directorRequest;
let wrote = false;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const chunk of req) body += chunk;
  const delta = { role: 'assistant', content: 'Local reply' };
  let command;
  if (body.includes('You are the ONP Director.') && (body.includes(discussion) || body.includes(resume))) {
    const { messages } = JSON.parse(body);
    directorRequest = messages.flatMap(({ content }) => content).map(part => part?.text ?? part).join('\n');
    if (body.includes(resume)) delta.content = 'Ready work reviewed';
    else if (!body.includes(create)) delta.content = 'Discussing offline orders';
    else if (messages.some(message => message.role === 'tool')) delta.content = 'Project recorded';
    else command = `onp init -- '${chatGoal}'`;
  } else if (!wrote && body.includes(goal)) {
    wrote = true;
    command = `echo 'export const total = 12' > total.ts && onp handoff 'calculated order total'`;
  }
  if (command) delta.tool_calls = [{ index: 0, id: 'call_1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command }) } }];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test',
    object: 'chat.completion.chunk', created: 1000, model: 'panelprobe', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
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
  assert.fail(`Timed out waiting for ${label}`);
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
const tasks = screen => screen.includes('ONP') && screen.includes(goal) && !dialog(screen);
const decisions = screen => screen.includes('ONP') && screen.includes(proposal) && !dialog(screen);
async function confirm(key, action, updated) {
  const revision = cli('status').revision;
  send(key);
  await until(`${action} confirmation`, dialog);
  assert.equal(cli('status').revision, revision, `${action} applied before confirmation`);
  send('Enter');
  await until(`${action} result`, screen => !dialog(screen) && updated(screen));
}

async function answer(label, value) {
  await until(label, screen => screen.includes(label));
  send('-l', value);
  send('Enter');
}
async function check(key, result) {
  send(key);
  await answer('可信验收命令', '["grep","-q","total = 12","total.ts"]');
  await answer('独立验收人', 'tester');
  await until('confirm check', screen => dialog(screen) && screen.includes('tester'));
  send('Enter');
  await until(result, screen => !dialog(screen) && screen.includes(result));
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
  run('git', 'commit', '--allow-empty', '-qm', 'base');

  tmux('new-session', '-d', '-s', 'panel', '-x', '150', '-y', '48', '--', binary, 'run', '--',
    '--no-extensions', '--no-session', '--config', config, '--no-title', '--no-prewalk', '--no-context-files',
    '--no-rules', '--no-skills', '--no-lsp', '--only-mcp=onp-none', '--offline', '--model', 'lab/panelprobe',
    '--thinking', 'off', ';', 'set-option', 'remain-on-exit', 'on', ';', 'set-hook', '-g', 'pane-died', 'wait-for -S finished');
  observer = spawn('tmux', [...socket, '-C', 'attach-session', '-f', 'ignore-size', '-t', 'panel'],
    { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const editor = screen => /panelprobe/i.test(screen) && !screen.includes(goal);
  await until('OMP editor', editor, 15000);
  const project = join(cwd, '.omp/onp/project.json');
  const prompt = '初始化 ONP · 项目目标';
  await submit('/onp-init');
  await answer(prompt, '   ');
  await until('empty goal dismissed', screen => editor(screen) && !screen.includes(prompt) && !dialog(screen));
  assert.equal(existsSync(project), false);
  await submit('/onp-init');
  await answer(prompt, 'Discard this goal');
  await until('confirm project directory', screen => dialog(screen) && screen.includes(cwd) && screen.includes('Discard this goal'));
  send('Escape');
  await until('cancel initialization', screen => editor(screen) && !dialog(screen));
  assert.equal(existsSync(project), false);
  await submit('/onp-init');
  await answer(prompt, 'Display orders');
  await until('confirm initialization', screen => dialog(screen) && screen.includes('Display orders'));
  assert.equal(existsSync(project), false);
  send('Enter');
  await until('initialized', screen => !dialog(screen) && screen.includes('Display orders') && existsSync(project));
  assert.equal(cli('status').goal, 'Display orders');
  console.log('OMP /onp-init: blank input, cancellation and confirmed project creation passed');
  cli('node', 'order', 'Order summary', '--domain', 'store');
  cli('task', 'total', goal, '--node', 'order', '--owner', 'store', '--scope', 'total.ts',
    '--accept', 'Show the sum', '--seconds', '30');
  cli('decide', 'rounding', proposal, '--author', 'store', '--reason', 'Match invoices', '--node', 'order');
  const task = () => cli('history', 'total').task;
  const decision = () => cli('history', 'rounding').decision[0];
  assert.equal(task().claimed, false);
  assert.equal(decision().seen, false);
  await submit('/onp');
  await until('task goal', tasks);
  console.log(tmux(...capture).trim());
  send('c');
  await until('stale claim confirmation', dialog);
  cli('budget', '--slots', '2');
  send('Enter');
  await until('stale claim refused', screen => tasks(screen) && screen.includes('project changed'));
  assert.equal(task().claimed, false);
  await confirm('c', 'claim', screen => tasks(screen) && task().claimed === true);
  await confirm('h', 'idle handback', screen => tasks(screen) && task().claimed === false);
  send('2');
  await until('decision text', decisions);
  await confirm('m', 'mark as seen', screen => decisions(screen) && decision().seen === true);
  assert.equal(decision().approved_by, null);
  assert.deepEqual(cli('brief').pending_decisions, [{ id: 'rounding', version: 1 }]);
  assert.deepEqual(cli('ready'), []);
  await confirm('a', 'approve', screen => screen.includes('ONP') && decision().approved_by === 'user');
  assert.deepEqual(cli('brief').pending_decisions, []);
  assert.equal(cli('brief').actions.total.next, 'dispatch');
  send('3');
  await until('scheduling', screen => screen.includes('预览并派发一批'));
  send('Enter');
  await until('wave preview', screen => dialog(screen) && screen.includes('total'));
  assert.equal(task().attempts.length, 0);
  send('Enter');
  await until('launch', screen => screen.includes('预览并派发一批'));
  send('1');
  await until('submitted task', screen => tasks(screen) && screen.includes('待审') && task().progress === 'review', 15000);
  assert.equal(task().attempts.at(-1).handoffs.at(-1).text, 'calculated order total');
  await check('v', '待合并');
  assert.equal(task().progress, 'accepted');
  await check('v', '已集成');
  assert.equal(task().progress, 'integrated');
  send('4');
  await until('delivery', screen => screen.includes('Integration') && screen.includes('Stable'));
  send('j', 'j');
  await until('release row', screen => screen.includes('› 验收并发布'));
  await check('Enter', '共 1 次发布');
  const state = cli('status');
  assert.ok(state.stable && state.stable === state.integration);
  send('k', 'k');
  await until('Stable evidence', screen => screen.includes('最近发布检查') && screen.includes('通过'));
  console.log(tmux(...capture).trim());
  send('Enter');
  const destination = join(root, 'export');
  await answer('导出 Stable', destination);
  await until('confirm export', dialog);
  send('Enter');
  await until('export', screen => !dialog(screen) && screen.includes('导出 Stable · 已完成'));
  assert.equal(readFileSync(join(destination, 'total.ts'), 'utf8').trim(), 'export const total = 12');
  send('1');
  await until('return to tasks', tasks);
  send('q');
  await until('panel closed', editor);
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
  await submit(create);
  await until('project creation', screen => screen.includes('Project recorded'));
  assert.equal(chatCli('status').goal, chatGoal);
  console.log(tmux(...capture).trim());
  await exitSession();

  chatCli('node', 'orders', 'Offline orders', '--domain', 'store');
  chatCli('task', 'retry', 'Retry a pending order', '--node', 'orders', '--owner', 'store', '--scope', 'retry.ts',
    '--accept', 'No duplicates', '--seconds', '30');
  const brief = chatCli('brief');
  await startDirector();
  await submit(resume);
  await until('resumed project', screen => screen.includes('Ready work reviewed'));
  assert.ok(directorRequest.includes(JSON.stringify(brief)), 'missing current project brief');
  assert.doesNotMatch(directorRequest, /No ONP project yet/);
  assert.deepEqual(chatCli('brief'), brief);
  await exitSession();
  console.log('Bare onp: Director discussion, conversational creation and restart with pending work passed');
} catch (error) {
  if (observer) {
    const screen = spawnSync('tmux', [...socket, ...capture], options);
    const status = spawnSync(binary, ['status'], options);
    console.error('Last terminal screen:\n' + (screen.stdout || screen.stderr));
    console.error('Project state:', status.stdout || status.stderr);
  }
  throw error;
} finally {
  observer?.stdin.end();
  spawnSync('tmux', [...socket, 'kill-server'], options);
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true });
}
