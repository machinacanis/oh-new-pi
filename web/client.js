import { WTerm } from './terminal.js';
import { GhosttyCore } from './ghostty.js';

export function connect(ui) {
  if (location.hash) {
    sessionStorage.setItem('onp', location.hash.slice(1));
    history.replaceState(null, '', location.pathname);
  }
  const secret = sessionStorage.getItem('onp');
  const panes = new Map();
  let socket, renderer, online = false;
  function send(data) {
    if (!online || socket.readyState !== WebSocket.OPEN) throw Error('连接不可用，操作未发送');
    socket.send(JSON.stringify(data));
  }
  function dispose(p) {
    p.term?.destroy();
    p.term = null;
    p.el.replaceChildren();
  }
  async function start(id, p) {
    const current = socket;
    dispose(p);
    const core = await GhosttyCore.load({ wasmPath: '/ghostty-vt.wasm' });
    if (current !== socket || panes.get(id) !== p || !online) { core.dispose(); return; }
    p.live = false;
    const term = p.term = new WTerm(p.el, {
      core, renderer, autoResize: true, scrollbackLines: 4000,
      onData(data) {
        if (id === 'director' && p.live && !p.writing && online) send({ type: 'input', id, data });
      },
      onResize(cols, rows) {
        if (p.live && !p.writing && online) send({ type: 'size', id, cols, rows });
      },
    });
    await term.init();
    if (term !== p.term || current !== socket || !online) return;
    send({ type: 'attach', id });
  }
  function mount(id, el) {
    const pane = { el };
    panes.set(id, pane);
    if (online) start(id, pane).catch(e => ui.error(`终端加载失败：${e.message}`));
  }
  function frame(msg) {
    if (msg.type === 'state') {
      renderer = msg.renderer;
      if (!online) {
        online = true;
        ui.status('已连接');
        for (const [id, p] of panes) start(id, p).catch(e => ui.error(e.message));
      }
      ui.state(msg);
      return;
    }
    if (msg.type === 'error') return ui.error(msg.message, msg);
    const p = panes.get(msg.id);
    if (!p?.term) return;
    p.writing = true;
    try {
      if (msg.type === 'out') p.term.write(Uint8Array.fromBase64(msg.data));
      if (msg.type === 'size' && !p.live) p.term.resize(msg.cols, msg.rows);
    } finally { p.writing = false; }
    if (msg.type === 'end') {
      p.live = true;
      p.term.fit();
      send({ type: 'size', id: msg.id, cols: p.term.cols, rows: p.term.rows });
    }
  }
  function open() {
    socket = new WebSocket(`ws://${location.host}/socket`);
    socket.onopen = () => socket.send(JSON.stringify({ type: 'auth', secret }));
    socket.onmessage = e => frame(JSON.parse(e.data));
    socket.onclose = ({ code }) => {
      online = false;
      if (code === 4000) return ui.status('已在其他标签打开');
      if (code === 4001) return ui.status('会话已结束');
      if (code === 4003) return ui.error('请使用启动时的本机链接');
      ui.status('断线重连中');
      setTimeout(open, 1200);
    };
  }
  queueMicrotask(() => secret ? open() : ui.error('请使用启动时的本机链接'));
  return {
    mount,
    unmount(id) { const pane = panes.get(id); if (pane) dispose(pane); panes.delete(id); },
    observe: (agent, attempt) => send({ type: 'observe', agent, attempt }),
    close: id => send({ type: 'close', id }),
    navigate: (id, action) => send({ type: 'navigate', id, action }),
    guide: guide => send({ type: 'guide', guide }),
    search(id, query, backwards = false) {
      const p = panes.get(id);
      if (!p?.term) return;
      if (!query) p.term.clearSearch();
      else if (query !== p.query) p.term.search(query);
      else if (backwards) p.term.findPrevious();
      else p.term.findNext();
      p.query = query;
    },
  };
}
