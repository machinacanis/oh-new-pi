// Real Chrome + official OMP + two parallel tasks, using only a local model.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import WebSocket from 'ws';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-browser-'));
const cwd = join(root, 'repo');
const env = { HOME: root, PATH: process.env.PATH, LANG: 'C.UTF-8', XDG_STATE_HOME: root, TMPDIR: root,
  PI_CODING_AGENT_DIR: root, OMP_DAEMON_DIR: join(root, 'daemon'), OMP_SKIP_SETUP: '1', OMP_DAEMON_IDLE_GRACE_MS: '500' };
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
const cli = (...args) => JSON.parse(run(binary, ...args));
const tasks = ['item', 'itemextra'];
const prompts = { item: [], itemextra: [] };
const release = Promise.withResolvers();
const finish = Promise.withResolvers();
const model = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"data":[]}');
  let body = '';
  for await (const buf of req) body += buf;
  const { messages, model } = JSON.parse(body);
  const prompt = messages.filter(m => m.role === 'user').flatMap(m =>
    typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n');
  const card = prompt.match(/Task card \(project data\): (\{[^\n]*\})/)?.[1];
  let delta = { role: 'assistant', content: 'complete' };
  if (card) {
    const { id } = JSON.parse(card);
    const step = prompts[id].push(prompt);
    if (step === 2) await release.promise;
    if (step === 3) await finish.promise;
    if (step < 3) {
      const name = step === 1 ? 'read' : 'onp';
      const input = step === 1 ? { path: id + '.txt' } : { args: ['handoff', `verified ${id}`],
        files: [{ path: id + '.txt', content: `record-${id}-visible\ndone\n` }] };
      delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + step, type: 'function', function: { name, arguments: JSON.stringify(input) } }] };
    }
  }
  const event = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion.chunk', created: 1000, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(event(delta, null) + event({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
});
let web, browser, page, protocol, dispatch, exit, failed;
const shot = async name => {
  if (process.env.ONP_WEB_SHOTS && page && !page.isClosed()) await page.screenshot({ path: join(process.env.ONP_WEB_SHOTS, name + '.png') });
};
async function until(predicate, label, timeout = 12000) {
  const deadline = Date.now() + timeout;
  do {
    if (failed) throw failed;
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 60));
  } while (Date.now() < deadline);
  throw Error('Timeout: ' + label);
}
try {
  mkdirSync(cwd);
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  writeFileSync(join(root, 'config.yml'), `memory: {backend: off}
models: {offline: true}
startup: {checkUpdate: false}
prewalk: {enabled: false}
composer: {predictions: false}
autolearn: {enabled: false}
advisor: {enabled: false}
retry: {enabled: false, maxRetries: 0, modelFallback: false}
modelRoles: {default: lab/director, smol: lab/director, slow: lab/director}
`);
  writeFileSync(join(root, 'models.yml'), `providers:
  lab:
    baseUrl: http://127.0.0.1:${model.address().port}/v1
    api: openai-completions
    apiKey: offline-test
    models:
      - {id: director, name: Director, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: worker, name: Worker, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
`);
  const policy = join(root, '.config/onp/models');
  mkdirSync(policy, { recursive: true });
  writeFileSync(join(policy, 'policy.json'), JSON.stringify({ roles: { worker: 'local' }, tiers: [{ name: 'local', models: [{ id: 'lab/worker' }] }] }));
  run('git', 'init', '-q');
  run('git', 'config', 'user.name', 'Local');
  run('git', 'config', 'user.email', 'local@example.invalid');
  for (const id of tasks) writeFileSync(join(cwd, id + '.txt'), 'record-' + id + '-visible\n');
  run('git', 'add', '--all');
  run('git', 'commit', '-qm', 'baseline');
  const webgl = process.argv.includes('--webgl');
  web = spawn(binary, ['web', ...(webgl ? ['--webgl'] : []), '--', '--no-extensions', '--no-title', '--no-prewalk',
    '--no-context-files', '--no-rules', '--no-skills', '--no-lsp', '--only-mcp=onp-none', '--offline', '--model', 'lab/director', '--thinking', 'off'],
    { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  exit = once(web, 'exit');
  const first = await createInterface({ input: web.stdout })[Symbol.asyncIterator]().next();
  assert.ok(first.value?.startsWith('ONP Web: '), 'workbench did not start');
  const url = new URL(first.value.slice(9));
  const endpoint = `ws://${url.host}/socket`;
  const denied = new WebSocket(endpoint, { origin: 'https://unrelated.invalid' });
  await assert.rejects(once(denied, 'open'), /Unexpected server response/);
  const anonymous = new WebSocket(endpoint, { origin: url.origin });
  await once(anonymous, 'open');
  anonymous.send(JSON.stringify({ type: 'attach', id: 'director' }));
  assert.equal((await once(anonymous, 'close'))[0], 4003);
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true,
    userDataDir: join(root, 'browser'), args: ['--disable-background-networking', '--no-first-run', '--enable-unsafe-swiftshader'] });
  page = await browser.newPage();
  await page.setViewport({ width: 1540, height: 960 });
  page.on('pageerror', e => { failed = e; });
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().replace(/(https?|ws):\S+/g, '[local]')); });
  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');
  let state;
  cdp.on('Network.webSocketFrameReceived', ({ response }) => {
    const frame = JSON.parse(response.payloadData);
    if (frame.type === 'state') state = frame;
    if (frame.type === 'error') console.error('workbench:', frame.message);
  });
  const text = selector => page.$eval(selector, el => el.textContent.replace(/\s+/g, ' '));
  const visible = (selector, token) => until(async () => (await text(selector)).includes(token), selector + ' ' + token);
  await page.goto(url.href);
  await visible('#term-director', 'collab:1');
  assert.equal(state.project, null);
  assert.equal(state.renderer, webgl ? 'webgl' : 'dom');
  assert.equal(new URL(page.url()).hash, '');
  await page.click('#term-director');
  await cdp.send('Input.imeSetComposition', { text: 'cao', selectionStart: 3, selectionEnd: 3 });
  await cdp.send('Input.insertText', { text: '中文草稿' });
  await visible('#term-director', '中文草稿');
  await page.reload();
  await visible('#term-director', '中文草稿');
  for (const [width, height] of [[390, 844], [768, 1024], [1280, 720], [1366, 768], [1920, 1080], [1540, 960]]) {
    await page.setViewport({ width, height });
    const ratio = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const rect = document.querySelector('#term-director .term-grid').getBoundingClientRect();
      const clipped = (start, end, limit) => Math.max(0, Math.min(end, limit) - Math.max(start, 0));
      return clipped(rect.left, rect.right, innerWidth) * clipped(rect.top, rect.bottom, innerHeight) / (innerWidth * innerHeight);
    });
    console.log(`${width}×${height} visible Director grid: ${(ratio * 100).toFixed(1)}%`);
    assert.ok(ratio >= 0.5, 'Director grid must cover at least half of the viewport');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await visible('#term-director', '中文草稿');
    if (width === 390) await shot('narrow');
  }
  console.log('Local origin, authentication, Chinese draft, narrow layout and reconnect passed');
  const runs = join(root, 'onp/runs');
  const dir = join(runs, readdirSync(runs).find(id => existsSync(join(runs, id, 'hub.path'))));
  env.ONP_EVENTS = join(dir, 'events.jsonl');
  cli('init', '--', '订单重试与幂等');
  cli('budget', '--slots', '2', '--seconds', '240');
  cli('node', 'order.create', '订单创建', '--domain', 'store', '--file', 'item.txt');
  cli('node', 'order.retry', '失败重试', '--domain', 'store', '--uses', 'order.create', '--file', 'itemextra.txt');
  cli('contract', 'idempotency', '重试应复用订单号', '--node', 'order.create');
  for (const [i, id] of tasks.entries()) cli('task', id, 'update ' + id, '--owner', 'store', '--node', i ? 'order.retry' : 'order.create',
    '--scope', id + '.txt', '--accept', 'append done', '--seconds', '90');
  const revision = cli('plan').revision;
  await until(() => state.project?.revision === revision, 'project revision');
  assert.deepEqual(state.project.nodes['order.retry'].uses, ['order.create']);
  await visible('#graph-svg', 'order.create');
  await visible('#node-detail', '重试应复用订单号');
  await shot('map');
  await page.click('#tab-run');
  dispatch = promisify(execFile)(binary, ['dispatch', '--workers-only', '--parallel', '2', '--if-revision', String(revision)],
    { cwd, env, timeout: 60000 }).catch(e => { failed = e; });
  await until(() => tasks.every(id => prompts[id].length === 2) && state.agents.length === 2, 'two active Workers');
  const agent = id => state.agents.find(a => a.task === id);
  const observe = async id => {
    await page.click(`#running-agents [data-action="observe"][data-agent="${agent(id).agent}"]`);
    await until(() => state.observers.some(v => v.attempt === agent(id).attempt && v.status === 'ready'), 'native observer ' + id, 21000);
    const pane = `[data-observer-id="${state.observers.find(v => v.attempt === agent(id).attempt).id}"] .term-host`;
    await visible(pane, `record-${id}-visible`);
    assert.ok(!(await text(pane)).includes('record-' + tasks.find(t => t !== id) + '-visible'));
  };
  await observe('itemextra');
  await observe('item');
  const bound = agent('item');
  await page.click(`#running-agents [data-action="guide"][data-agent="${bound.agent}"]`);
  await visible('#guide-binding', bound.attempt);
  await page.select('#guide-kind', 'risk');
  await page.type('#guide-text', 'risk-only-for-item');
  await page.click('#guide-submit');
  await until(() => state.guidance[0]?.status === 'recorded', 'recorded guidance');
  const event = state.guidance[0];
  assert.equal(event.attempt, bound.attempt);
  assert.equal(event.kind, 'risk');
  assert.equal(cli('plan').revision, event.revision);
  assert.deepEqual(tasks.map(t => prompts[t].length), [2, 2]);
  await page.click('#layout-toggle');
  await shot('panes');
  await page.reload();
  await visible('#term-director', '中文草稿');
  await visible('#observer-grid', 'record-item-visible');
  await visible('#observer-grid', 'record-itemextra-visible');
  console.log('Graph, exact native transcripts, simultaneous observers and live refresh passed');
  protocol = new WebSocket(endpoint, { origin: url.origin });
  await once(protocol, 'open');
  const send = msg => protocol.send(JSON.stringify(msg));
  const errors = [];
  protocol.on('message', buf => {
    const msg = JSON.parse(buf);
    if (msg.type === 'state') state = msg;
    if (msg.type === 'error') errors.push(msg.message);
  });
  send({ type: 'auth', secret: url.hash.slice(1) });
  const reject = async (msg, re) => {
    send(msg);
    await until(() => errors.length, 'rejection ' + msg.type);
    assert.match(errors.shift(), re);
  };
  const observer = state.observers[0].id;
  await reject({ type: 'input', id: observer, data: 'x' }, /禁止输入/);
  await reject({ type: 'navigate', id: observer, action: 'revive' }, /仅允许/);
  const guide = change => ({ type: 'guide', guide: { ...event, id: crypto.randomUUID(), ...change } });
  await reject(guide({ revision: event.revision - 1 }), /修订/);
  await reject(guide({ attempt: agent('itemextra').attempt }), /inactive/);
  await reject(guide({ kind: 'approve' }), /kind/);
  await reject(guide({ text: 'x'.repeat(2001) }), /2000/);
  await reject(guide({ id: event.id, text: 'different' }), /already used/);
  send(guide({ id: event.id }));
  send({ type: 'close', id: observer });
  await until(() => state.observers.length === 1, 'observer close');
  assert.equal(cli('plan').revision, event.revision);
  release.resolve();
  await until(() => tasks.every(id => prompts[id].length === 3) && state.guidance[0]?.status === 'injected', 'next context');
  assert.equal(prompts.item[2].split('risk-only-for-item').length, 2);
  assert.ok(!prompts.itemextra[2].includes('risk-only-for-item'));
  await until(() => state.project?.revision === cli('plan').revision, 'latest handoff');
  send(guide({ revision: state.project.revision, text: 'after-final-request' }));
  await until(() => state.guidance.length === 2, 'late guidance');
  finish.resolve();
  await dispatch;
  await until(() => state.guidance[1]?.status === 'undelivered' && agent('item').status !== 'running', 'undelivered');
  await reject(guide({ revision: state.project.revision }), /inactive/);
  assert.deepEqual(errors, []);
  const audit = readFileSync(join(dir, 'guidance.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(audit.map(entry => entry.status), ['recorded', 'injected', 'recorded', 'undelivered']);
  send({ type: 'input', id: 'director', data: '\x15' });
  send({ type: 'input', id: 'director', data: '/collab stop' });
  send({ type: 'input', id: 'director', data: '\r' });
  await until(() => !state.observers.length, 'room shutdown');
  send({ type: 'input', id: 'director', data: '/exit' });
  send({ type: 'input', id: 'director', data: '\r' });
  await until(() => web.exitCode !== null, 'Director shutdown');
  assert.equal(web.exitCode, 0);
  assert.ok(!existsSync(join(dir, 'web')));
  console.log('Guest closure, directed injection, replay, invalid/late guidance and room shutdown passed');
} catch (e) {
  await shot('failure');
  if (page && !page.isClosed()) console.error((await page.evaluate(() => document.body.innerText)).replace(/\S{40,}/g, '[long]').slice(-1500));
  throw e;
} finally {
  protocol?.terminate();
  release.resolve(); finish.resolve();
  if (browser) await browser.close();
  if (web?.pid && web.exitCode === null && !web.signalCode) { process.kill(-web.pid, 'SIGTERM'); await exit; }
  await dispatch;
  model.closeAllConnections(); model.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
