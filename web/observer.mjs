import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';

const execute = promisify(execFile);
const keys = new Map([['up', '\x1b[5~'], ['down', '\x1b[6~'], ['top', '\x1b[H'], ['bottom', '\x1b[F'], ['expand', '\x0f']]);

// Collab owns the encrypted payload. Only its four-byte routing prefix belongs to the relay.
export function localRelay(disconnected) {
  let host, joining, serial = 0;
  const peers = new Map();
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(req, srv) {
      const { pathname, searchParams } = new URL(req.url);
      const role = searchParams.get('role');
      if (!req.headers.has('origin') && /^\/r\/[\w-]+$/.test(pathname) &&
          ((role === 'host' && !host) || (role === 'guest' && joining && host?.data.room === pathname)) &&
          srv.upgrade(req, { data: { room: pathname, role } })) return;
      return new Response(null, { status: 403 });
    },
    websocket: {
      idleTimeout: 0, backpressureLimit: 16 << 20, closeOnBackpressureLimit: true,
      open(ws) {
        if (ws.data.role === 'host' && !host) { host = ws; return; }
        if (!joining || ws.data.role !== 'guest' || ws.data.room !== host?.data.room) return ws.close();
        const peer = ws.data.peer = ++serial;
        ws.data.viewer = joining;
        joining.peer = ws;
        joining = null;
        peers.set(peer, ws);
        host.send(JSON.stringify({ t: 'peer-joined', peer }));
      },
      message(ws, frame) {
        if (typeof frame === 'string' || frame.length < 4) return;
        const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.length);
        if (ws === host) {
          const id = bytes.readUInt32BE(0);
          if (id) peers.get(id)?.send(bytes);
          else for (const peer of peers.values()) peer.send(bytes);
        } else if (ws.data.peer && peers.has(ws.data.peer)) {
          bytes.writeUInt32BE(ws.data.peer, 0);
          host?.send(bytes);
        }
      },
      close(ws) {
        if (ws === host) {
          host = null;
          disconnected(null);
          for (const peer of peers.values()) peer.close();
        } else if (peers.delete(ws.data.peer)) {
          host?.send(JSON.stringify({ t: 'peer-left', peer: ws.data.peer }));
          disconnected(ws.data.viewer);
        }
      },
    },
  });
  const url = `ws://127.0.0.1:${server.port}`;
  return {
    url, stop: () => server.stop(true),
    async link(pid) {
      const room = host;
      if (!room) throw Error('本机只读房间尚未连接');
      const { stdout } = await execute('omp', ['collab', 'link', String(pid), '--view', '--json'], { timeout: 5000 });
      const link = JSON.parse(stdout);
      if (host !== room || link.access !== 'view' || !link.url.includes(url + room.data.room + '.')) {
        throw Error('无法确认 Director 的只读房间');
      }
      return link.url;
    },
    allow(viewer) { joining = viewer; },
    release(viewer) {
      if (joining === viewer) joining = null;
      viewer.peer?.close();
    },
  };
}

export function guestEnv(dir) {
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(`${dir}/config.yml`, `models: {offline: true}
startup: {checkUpdate: false}
prewalk: {enabled: false}
composer: {predictions: false}
memory: {backend: off}
autolearn: {enabled: false}
advisor: {enabled: false}
collab: {autoStart: 'off', displayName: 'ONP observer'}
`);
  return { HOME: dir, PI_CODING_AGENT_DIR: dir, OMP_SKIP_SETUP: '1', OMP_DAEMON_DIR: `${dir}/daemon`,
    OMP_DAEMON_IDLE_GRACE_MS: '500', TMPDIR: dir, PATH: process.env.PATH, LANG: 'C.UTF-8', SHELL: '/bin/sh' };
}

function screen(core) {
  const lines = [];
  for (let row = 0; row < core.getRows(); row++) {
    let line = '';
    for (let col = 0; col < core.getCols(); col++) {
      const cell = core.getCell(row, col);
      if (cell.width !== 0) line += cell.chars ?? String.fromCodePoint(cell.char || 32);
    }
    lines.push(line.trim().replace(/\s+/g, ' '));
  }
  return lines;
}

// A matching search string is not a binding. Inspect the actual selected row, then
// verify the opened transcript before exposing output or navigation to the client.
export function locate(viewer, ready, fail) {
  const { agent, pane } = viewer;
  let stage = 'join', previous, steps = 0;
  const timer = setTimeout(() => fail(`无法核实 ${agent} 的原生转录（${stage}）`), 15000);
  const next = (name, key) => {
    stage = name;
    pane.write(key);
  };
  pane.changed = () => {
    if (!viewer.peer || pane.core.synchronizedOutput()) return;
    const lines = screen(pane.core);
    if (stage === 'join') {
      if (lines.some(l => l.includes('collab guest:'))) next('roster', '\x1ba');
      return;
    }
    if (stage === 'open') {
      const title = lines.find(l => l.startsWith('Agent Hub · '));
      if (!title) return;
      if (title !== `Agent Hub · ${agent}`) return fail('观察目标不匹配，已关闭');
      clearTimeout(timer);
      pane.changed = null;
      ready();
      return;
    }
    if (!lines.some(l => l.includes('Roster ·'))) return;
    const names = lines.map(l => l.match(/^│ (?:❯ )?\S+ (Onp-[^ │]+)/)?.[1]);
    const selected = lines.findIndex((l, i) => names[i] && l.startsWith('│ ❯ '));
    if (selected < 0 || previous === names[selected]) return;
    const target = names.indexOf(agent);
    if (target < 0 && stage === 'roster') {
      if (!/^Onp-[\w.-]+$/.test(agent)) return fail('无法安全过滤该代理名');
      return next('filter', '/' + agent);
    }
    if (stage === 'filter') {
      if (lines.some(l => l.includes('/' + agent))) next('filtered', '\r');
      return;
    }
    if (target === selected) return next('open', '\r');
    if (++steps > 100) return fail('名册不稳定，未打开观察窗');
    previous = names[selected];
    next('select', target < 0 || target > selected ? '\x1b[B' : '\x1b[A');
  };
  pane.changed();
  return () => clearTimeout(timer);
}

export function navigate(viewer, action, director) {
  const key = keys.get(action);
  if (director && key) return director.write(key);
  if (!key || viewer?.status !== 'ready' || viewer.peer?.readyState !== 1) throw Error('只读窗仅允许转录导航');
  viewer.pane.write(key);
}
