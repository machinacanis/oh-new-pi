import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createConnection } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GhosttyCore } from './ghostty.js';
import { localRelay, guestEnv, locate, navigate } from './observer.mjs';

const [renderer, ...args] = process.argv.slice(2);
const root = import.meta.dir;
const hubPath = join(root, '../hub.path');
const execute = promisify(execFile);
const secret = randomBytes(32).toString('hex');
const assets = new Set(['index.html', 'app.js', 'style.css', 'client.js', 'terminal.js', 'terminal.css', 'ghostty.js', 'ghostty-vt.wasm', 'LICENSE']);
const observers = new Map();
let client, director, project = null, source, stamp, lastState, pending, stopping = false;
let agents = [], guidance = [];
const send = message => client?.send(JSON.stringify(message));
const error = message => send({ type: 'error', message });

function publish() {
  if (!client) return;
  const views = Array.from(observers.values(), ({ id, agent, attempt, status }) => ({ id, agent, attempt, status }));
  const state = JSON.stringify({ type: 'state', project, agents, guidance, observers: views, renderer });
  if (lastState !== state) client.send(state);
  lastState = state;
}

function hub(frame) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(readFileSync(hubPath, 'utf8'), () => socket.write(JSON.stringify(frame) + '\n'));
    let body = '';
    socket.setEncoding('utf8').setTimeout(5000, () => socket.destroy(Error('Hub timeout')));
    socket.on('error', reject).on('data', data => {
      body += data;
      if (body.includes('\n')) {
        socket.destroy();
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      }
    }).on('close', () => reject(Error('Hub disconnected')));
  });
}

async function refresh() {
  if (!client || pending) return pending;
  pending = (async () => {
    if (!existsSync(hubPath)) {
      agents = []; guidance = []; publish(); return;
    }
    try {
      const info = source && statSync(source, { throwIfNoEntry: false });
      const version = info && `${info.ino}:${info.mtimeMs}`;
      if (!version || version !== stamp) {
        const { stdout } = await execute(process.env.ONP_BIN, ['web-state'], { timeout: 5000, maxBuffer: 32 << 20 });
        ({ project, source } = JSON.parse(stdout));
        stamp = version;
      }
      ({ agents, guidance } = await hub({ web: 'state' }));
    } catch {
      stamp = null; project = null; agents = []; guidance = [];
      error('工程或 Agent Hub 暂不可读，已停止指导');
    }
    publish();
  })().finally(() => { pending = null; });
  return pending;
}

// The PTY and VT emulator live independently of the tab. Answer terminal queries
// here, never replay query responses from a browser back to the process.
async function spawnPane(id, cmd, cwd, env, exited) {
  const core = await GhosttyCore.load({ wasmPath: new URL('./ghostty-vt.wasm', import.meta.url).href });
  let cols = 144, rows = 38, bytes = 0, start = 0, history = [], attached, closed = false, update;
  core.init(cols, rows);
  core.setScrollbackLines(0);
  const record = frame => {
    const msg = JSON.stringify({ id, ...frame });
    history.push(msg);
    bytes += msg.length;
    while (bytes > 4 * 1024 * 1024 && start < history.length - 1) bytes -= history[start++].length;
    if (start > 1024 || start > history.length / 2) { history = history.slice(start); start = 0; }
    if (attached && attached === client) client.send(msg);
  };
  const child = Bun.spawn(cmd, { cwd, env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    terminal: { cols, rows, data(terminal, chunk) {
      if (closed) return;
      core.writeRaw(chunk);
      let reply;
      while ((reply = core.getResponse()) !== null) terminal.write(reply);
      record({ type: 'out', data: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length).toString('base64') });
      if (pane.changed && !update) update = setTimeout(() => { update = null; pane.changed?.(); }, 24);
    } },
  });
  const pane = {
    core, child, changed: null,
    write(data) { if (!closed) child.terminal.write(data); },
    attach() {
      if (attached === client) return;
      attached = client;
      send({ type: 'begin', id, cols, rows });
      for (let i = start; i < history.length; i++) client.send(history[i]);
      send({ type: 'end', id });
    },
    resize(w, h) {
      if (closed || !Number.isInteger(w) || !Number.isInteger(h) || w < 2 || h < 2 || w > 600 || h > 250) return;
      if (w === cols && h === rows) return;
      cols = w; rows = h;
      core.resize(w, h);
      record({ type: 'size', cols, rows });
      child.terminal.resize(w, h);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(update);
      child.terminal.close();
      if (child.exitCode === null) child.kill();
      core.dispose();
    },
  };
  record({ type: 'size', cols, rows });
  child.exited.then(code => { pane.close(); exited(code); });
  return pane;
}

function closeView(view, reason) {
  if (!view || !observers.delete(view.id)) return;
  view.cancel?.();
  relay.release(view);
  view.pane?.close();
  if (view.pane) view.pane.child.exited.then(() => rmSync(view.dir, { recursive: true, force: true }));
  if (reason) error(reason);
  publish();
}
const relay = localRelay(view => {
  if (view) closeView(view, '只读连接已断开，观察窗已关闭');
  else for (const item of observers.values()) closeView(item, 'Director 房间已关闭');
});

// Only one unassigned peer may be joining. Established panes run independently.
let opening = Promise.resolve();
function observe(agent, attempt) {
  if (!agents.some(a => a.agent === agent && a.attempt === attempt) || observers.size >= 4 ||
      Array.from(observers.values()).some(v => v.attempt === attempt)) throw Error('观察目标无效、已打开或已达四窗上限');
  const id = randomUUID();
  const view = { id, agent, attempt, status: 'opening', dir: join(temp, id) };
  observers.set(id, view); publish();
  opening = opening.then(async () => {
    if (!observers.has(id)) return;
    try {
      const link = await relay.link(director.child.pid);
      if (!observers.has(id)) return;
      relay.allow(view);
      view.pane = await spawnPane(id, ['omp', 'join', link], view.dir, guestEnv(view.dir), () => closeView(view, '只读终端已退出'));
      if (!observers.has(id)) { view.pane.close(); return; }
      await new Promise(resolve => {
        const cancel = locate(view, () => {
          view.status = 'ready';
          publish();
          if (view.attach === client && client) view.pane.attach();
          resolve();
        }, reason => closeView(view, reason));
        view.cancel = () => { cancel(); resolve(); };
      });
    } catch { closeView(view, '无法连接本机只读房间，请检查 OMP 版本和 Collab 状态'); }
  });
}

async function handle(ws, msg) {
  if (!ws.data.auth) {
    if (msg.type !== 'auth' || msg.secret !== secret) return ws.close(4003);
    clearTimeout(ws.data.timeout);
    ws.data.auth = true;
    client?.close(4000);
    client = ws; lastState = null;
    publish(); await refresh(); return;
  }
  if (client !== ws || stopping) return;
  const view = observers.get(msg.id);
  const pane = msg.id === 'director' ? director : view?.status === 'ready' && view.pane;
  switch (msg.type) {
    case 'attach': if (view) view.attach = client; if (pane) pane.attach(); break;
    case 'size': if (pane) pane.resize(msg.cols, msg.rows); break;
    case 'input':
      if (msg.id !== 'director' || typeof msg.data !== 'string') throw Error('观察窗禁止输入');
      director.write(msg.data); break;
    case 'observe': observe(msg.agent, msg.attempt); break;
    case 'close': closeView(view); break;
    case 'navigate': navigate(view, msg.action, msg.id === 'director' ? director : null); break;
    case 'guide': {
      if (!project || msg.guide?.revision !== project.revision) throw Error('工程修订已变化，请复核');
      const reply = await hub({ web: 'guide', guide: msg.guide }).catch(() => null);
      if (!reply?.ok) throw Error(reply?.error || '未获得指导回执，请核对记录');
      await refresh(); break;
    }
    default: throw Error('未知操作');
  }
}

const temp = mkdtempSync(join(tmpdir(), 'onp-web-'));
const overlay = join(temp, 'collab.yml');
writeFileSync(overlay, `collab: {relayUrl: '${relay.url}', autoStart: 'view'}\n`);
let http, poll;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  clearInterval(poll);
  client?.close(4001);
  const panes = Array.from(observers.values(), v => v.pane).concat(director).filter(Boolean);
  for (const view of observers.values()) closeView(view);
  director?.close();
  http?.stop(true); relay.stop();
  const timer = setTimeout(() => { for (const p of panes) if (p.child.exitCode === null) p.child.kill(9); }, 2000);
  await Promise.all(panes.map(p => p.child.exited));
  clearTimeout(timer);
  rmSync(temp, { recursive: true, force: true });
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(0));
try {
  director = await spawnPane('director', ['omp', ...args, '--config', overlay], process.cwd(), process.env, stop);
  http = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch(req, server) {
      const host = `127.0.0.1:${server.port}`;
      if (req.method !== 'GET' || req.headers.get('host') !== host) return new Response(null, { status: 403 });
      const path = new URL(req.url).pathname.slice(1) || 'index.html';
      if (path === 'socket' && req.headers.get('origin') === `http://${host}` && server.upgrade(req, { data: {} })) return;
      if (!assets.has(path)) return new Response(null, { status: 404 });
      return new Response(Bun.file(join(root, path)), { headers: {
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src data: blob:; connect-src 'self' ws://${host}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      } });
    },
    websocket: { idleTimeout: 0, maxPayloadLength: 1 << 20, backpressureLimit: 32 << 20, closeOnBackpressureLimit: true,
      open(ws) { ws.data.timeout = setTimeout(() => ws.close(4003), 5000); },
      message(ws, text) {
        let msg;
        try { msg = JSON.parse(text); } catch { ws.close(4003); return; }
        handle(ws, msg).catch(e => {
          if (ws === client) send({ type: 'error', message: e.message, request: msg?.type, id: msg?.guide?.id });
          else ws.close(4003);
        });
      },
      close(ws) { clearTimeout(ws.data.timeout); if (ws === client) client = null; },
    },
  });
  poll = setInterval(refresh, 750);
  console.log(`ONP Web: http://127.0.0.1:${http.port}/#${secret}\n仅限本机本人使用，请勿分享此链接。Ctrl+C 关闭工作台。`);
} catch (e) {
  console.error(`ONP Web: ${e.message}`);
  await stop(1);
}
