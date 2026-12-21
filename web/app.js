import { connect } from './client.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const OBSERVER_LIMIT = 4;
const LOCAL_LIMIT = 12;
const SEARCH_LIMIT = 24;
const NODE_W = 184;
const NODE_H = 60;

const KIND_LABELS = {
  fact: '事实',
  correction: '纠正',
  hint: '提示',
  hypothesis: '假设',
  constraint: '约束',
  check: '检查',
  risk: '风险',
};

const PROGRESS_LABELS = {
  pending: '待处理',
  queued: '排队中',
  ready: '就绪',
  running: '执行中',
  active: '进行中',
  in_progress: '执行中',
  review: '待验收',
  accepted: '已接受',
  integrated: '已集成',
  done: '已完成',
  merged: '已合并',
  completed: '已完成',
  complete: '已完成',
  finished: '已完成',
  blocked: '阻塞',
  failed: '失败',
  paused: '已暂停',
  cancelled: '已取消',
  canceled: '已取消',
};

const DONE_KEYS = new Set(['integrated', 'done', 'merged', 'completed', 'complete', 'finished']);
const AGENT_STATUS_LABELS = {
  done: '已完成',
  completed: '已完成',
  finished: '已完成',
  failed: '失败',
  error: '失败',
  cancelled: '已取消',
  canceled: '已取消',
  stopped: '已停止',
  exited: '已退出',
  settled: '已结束',
  idle: '空闲',
  pending: '待启动',
};

const ui = {};
let api = null;
let booted = false;
let snapshot = normalizeSnapshot(null);

let view = 'map';
let layout = 'standard';
let selectedNode = null;
let showAll = false;
let query = '';
let focusTaskId = null;
let historyOpen = false;

let guideTarget = null;
let lastGuideKey = null;
let localGuideError = '';
const pendingGuides = new Map();
const pendingObserve = new Set();
const closingObservers = new Set();
const observerPanes = new Map();
let directorRecord = null;
let observerSeq = 0;

/* ---------- DOM helpers (project text only via textContent) ---------- */

function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  appendChildren(el, children);
  return el;
}

function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value == null || value === false) continue;
      if (key === 'text') el.textContent = value;
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
  return el;
}

function appendChildren(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    if (child instanceof Node) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

function arr(value) {
  return Array.isArray(value) ? value : [];
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function errMessage(err) {
  if (err && typeof err.message === 'string' && err.message) return err.message;
  return err == null ? '未知错误' : String(err);
}

function mkKey(agent, attempt) {
  return `${agent == null ? '' : String(agent)}\u0000${attempt == null ? '' : String(attempt)}`;
}

function compareText(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function clipText(value, maxUnits) {
  const text = value == null ? '' : String(value);
  let units = 0;
  let out = '';
  for (const ch of text) {
    const w = ch.codePointAt(0) > 0x2e7f ? 2 : 1;
    if (units + w > maxUnits - 1) return `${out}…`;
    units += w;
    out += ch;
  }
  return out;
}

function toneOf(value) {
  const text = String(value == null ? '' : value);
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return hash % 6;
}

function fmtValue(value) {
  if (value == null) return '—';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? '是' : '否';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function numOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  const v = Math.max(0, ms);
  if (v < 1000) return `${Math.round(v)}ms`;
  const s = v / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  const m = s / 60;
  if (m < 60) return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, '')}m`;
  const hr = m / 60;
  return `${hr >= 10 ? Math.round(hr) : hr.toFixed(1).replace(/\.0$/, '')}h`;
}

function formatClock(value) {
  let date = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e11 ? value * 1000 : value);
  } else if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      date = new Date(n < 1e11 ? n * 1000 : n);
    } else {
      date = new Date(trimmed);
    }
  }
  if (!date || Number.isNaN(date.getTime())) {
    const raw = value == null ? '—' : String(value);
    return { short: raw, full: raw };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const short = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const full = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${short}`;
  return { short, full };
}

function progressInfo(value) {
  if (value == null || value === '') return { label: '—', pct: null, done: false, key: '' };
  if (typeof value === 'number' && Number.isFinite(value)) {
    const pct = value >= 0 && value <= 1 ? value * 100 : value;
    const clamped = Math.max(0, Math.min(100, pct));
    return { label: `${Math.round(pct)}%`, pct: clamped, done: pct >= 100, key: 'numeric' };
  }
  if (typeof value === 'string') {
    const key = value.trim().toLowerCase();
    const done = DONE_KEYS.has(key);
    return { label: PROGRESS_LABELS[key] || value, pct: done ? 100 : null, done, key };
  }
  return { label: fmtValue(value), pct: null, done: false, key: '' };
}

function progressBadgeClass(key, done) {
  if (done) return 'badge-green';
  if (key === 'running' || key === 'active' || key === 'in_progress') return 'badge-accent';
  if (key === 'review') return 'badge-violet';
  if (key === 'blocked' || key === 'failed' || key === 'cancelled' || key === 'canceled') return 'badge-red';
  if (key === 'paused') return 'badge-amber';
  return 'badge-neutral';
}

function statusLabel(status) {
  if (status == null || status === '') return '未知';
  const raw = String(status);
  return AGENT_STATUS_LABELS[raw.toLowerCase()] || raw;
}

function titleOfAgent(agent) {
  if (!agent) return '未知目标';
  if (agent.title != null && String(agent.title).trim() !== '') return String(agent.title);
  return fmtValue(agent.agent);
}

function guidanceStatusMeta(status) {
  if (status === 'recorded') return { label: '已记录', cls: 'badge-accent', title: '服务端已记录该指导' };
  if (status === 'injected') return { label: '已注入', cls: 'badge-violet', title: '已进入该尝试的上下文，不代表已采纳' };
  if (status === 'undelivered') return { label: '未送达', cls: 'badge-red', title: '未能进入该尝试的上下文' };
  return { label: status || '未知', cls: 'badge-neutral', title: '' };
}

/* ---------- Snapshot accessors ---------- */

function normalizeSnapshot(raw) {
  const s = isObject(raw) ? raw : {};
  const renderer = s.renderer === 'webgl' ? 'webgl' : (s.renderer === 'dom' ? 'dom' : (s.renderer == null ? '' : String(s.renderer)));
  return {
    project: isObject(s.project) ? s.project : null,
    agents: Array.isArray(s.agents) ? s.agents.filter((a) => isObject(a)) : [],
    guidance: Array.isArray(s.guidance) ? s.guidance.filter((g) => isObject(g)) : [],
    observers: Array.isArray(s.observers) ? s.observers.filter((o) => isObject(o) && typeof o.id === 'string') : [],
    renderer,
  };
}

function projectView() {
  const p = snapshot.project;
  const nodes = isObject(p && p.nodes) ? p.nodes : {};
  const tasks = isObject(p && p.tasks) ? p.tasks : {};
  const contracts = Array.isArray(p && p.contracts) ? p.contracts : [];
  const leads = isObject(p && p.leads) ? p.leads : {};
  const events = Array.isArray(p && p.events) ? p.events : [];
  return {
    p, nodes, tasks, contracts, leads, events,
    nodeIds: Object.keys(nodes).sort(compareText),
    taskIds: Object.keys(tasks).sort(compareText),
  };
}

function nodeOf(nodes, id) {
  const n = nodes[id];
  return isObject(n) ? n : {};
}

function findAgentRecord(agent, attempt) {
  return snapshot.agents.find((a) => a.agent === agent && a.attempt === attempt) || null;
}

function rendererText() {
  if (snapshot.renderer === 'webgl') return 'WebGL';
  if (snapshot.renderer === 'dom') return 'DOM';
  return snapshot.renderer || '—';
}

/* ---------- Topbar / status / layout ---------- */

function renderTopbar() {
  const p = snapshot.project;
  if (!p) {
    ui.projectGoal.textContent = '尚未载入工程';
    ui.projectGoal.title = '';
    ui.projectRev.hidden = true;
    return;
  }
  const goal = typeof p.goal === 'string' && p.goal.trim() ? p.goal.trim() : '未命名工程';
  ui.projectGoal.textContent = goal;
  ui.projectGoal.title = goal;
  ui.projectRev.hidden = false;
  ui.projectRev.textContent = `修订 r${fmtValue(p.revision)}`;
}

function renderLayout() {
  ui.app.classList.toggle('layout-standard', layout === 'standard');
  ui.app.classList.toggle('layout-terminal', layout === 'terminal');
  ui.app.dataset.layout = layout;
  ui.app.dataset.view = view;
  const showMap = view === 'map';
  ui.viewMap.hidden = !showMap;
  ui.viewRun.hidden = showMap;
  ui.tabMap.setAttribute('aria-selected', showMap ? 'true' : 'false');
  ui.tabRun.setAttribute('aria-selected', showMap ? 'false' : 'true');
  ui.tabMap.tabIndex = showMap ? 0 : -1;
  ui.tabRun.tabIndex = showMap ? -1 : 0;
  ui.layoutToggle.textContent = layout === 'terminal' ? '恢复分栏' : '终端优先';
  ui.layoutToggle.setAttribute('aria-pressed', layout === 'terminal' ? 'true' : 'false');
  ui.layoutToggle.title = layout === 'terminal'
    ? '返回工程地图或运行驾驶舱分栏'
    : '在更大的终端空间中查看 Director 与观察窗';
}

function setStatus(message) {
  ui.statusMessage.textContent = message === '已连接' ? '' : message;
  updateStatusbar();
}

function setError(message) {
  const text = message == null ? '' : String(message);
  ui.errorText.textContent = text;
  ui.errorMessage.hidden = text === '';
  updateStatusbar();
}

function updateStatusbar() {
  const hasStatus = ui.statusMessage.textContent !== '';
  const hasError = !ui.errorMessage.hidden && ui.errorText.textContent !== '';
  ui.statusbar.hidden = !hasStatus && !hasError;
}

function showLocalError(message) {
  setError(message);
}

/* ---------- Terminal sizing ---------- */

// Reserve half the viewport for the actual grid, excluding the page header,
// terminal controls, padding and the partial cell at each edge.
function applyTerminalSizes() {
  const { innerWidth: w, innerHeight: h } = window;
  const width = Math.max(w * 0.62, w * h * 0.515 / Math.max(1, h - 148) + 44);
  ui.app.style.setProperty('--dock-w', `${Math.ceil(width)}px`);
}

/* ---------- Terminal panes ---------- */

function navBtn(action, paneId, label, title) {
  return h('button', { type: 'button', class: 'pane-btn', 'data-nav': action, 'data-pane-id': paneId, title }, label);
}

function searchActionBtn(action, paneId, label, title) {
  return h('button', { type: 'button', class: 'pane-btn', 'data-search-action': action, 'data-pane-id': paneId, title }, label);
}

function setupDirectorRecord() {
  const pane = document.getElementById('pane-director');
  const host = document.getElementById('term-director');
  const searchRow = document.getElementById('search-row-director');
  const searchInput = document.getElementById('search-input-director');
  const toggleBtn = pane.querySelector('[data-search-toggle="director"]');
  return {
    id: 'director', pane, host, searchRow, searchInput, toggleBtn,
    observer: null,
  };
}

function createObserverPane(obs) {
  const id = obs.id;
  const titleEl = h('strong', { class: 'pane-name', text: '观察窗' });
  const badgeEl = h('span', { class: 'pane-badge', text: '打开中' });
  const guideBtn = h('button', {
    type: 'button', class: 'pane-btn', 'data-pane-action': 'guide', 'data-pane-id': id,
    'aria-pressed': 'false', title: '设为指导目标',
  }, '指导');
  const closeBtn = h('button', {
    type: 'button', class: 'pane-btn pane-btn-danger', 'data-pane-action': 'close', 'data-pane-id': id,
    title: '关闭观察窗', 'aria-label': '关闭观察窗',
  }, '关闭');
  const head = h('header', { class: 'pane-head' },
    h('div', { class: 'pane-title' }, h('span', { class: 'pane-dot', 'aria-hidden': 'true' }), titleEl, badgeEl),
    h('div', { class: 'pane-head-actions' }, guideBtn, closeBtn),
  );
  const agentEl = h('span', { class: 'mono' });
  const attemptEl = h('span', { class: 'mono' });
  const roleEl = h('span', { class: 'pane-meta-role' });
  const rendererEl = h('span', { class: 'pane-renderer' });
  const meta = h('div', { class: 'pane-meta' }, agentEl, attemptEl, roleEl, rendererEl);
  const toggleBtn = h('button', {
    type: 'button', class: 'pane-btn', 'data-search-toggle': id, 'aria-expanded': 'false',
  }, '查找');
  const toolbar = h('div', { class: 'pane-toolbar', role: 'group', 'aria-label': '终端控制' },
    navBtn('up', id, '上', '向上滚动'),
    navBtn('down', id, '下', '向下滚动'),
    navBtn('top', id, '顶', '滚动到顶部'),
    navBtn('bottom', id, '底', '滚动到底部'),
    navBtn('expand', id, '展开', '展开终端'),
    toggleBtn,
  );
  const searchInput = h('input', {
    type: 'search', class: 'pane-search-input', placeholder: '查找终端内容…',
    'aria-label': '在当前终端中查找', autocomplete: 'off', spellcheck: 'false',
  });
  const searchRow = h('div', { class: 'pane-search', hidden: true },
    searchInput,
    searchActionBtn('prev', id, '上一个', '上一个匹配（Shift+Enter）'),
    searchActionBtn('next', id, '下一个', '下一个匹配（Enter）'),
    searchActionBtn('clear', id, '清除', '清除查找'),
  );
  const host = h('div', { class: 'term-host term-host-observer', 'data-observer-id': id });
  observerSeq += 1;
  host.id = `term-observer-${observerSeq}`;
  const body = h('div', { class: 'term-body' }, host);
  const pane = h('section', {
    class: 'term-pane observer-pane', 'data-observer-id': id, 'aria-label': '观察窗',
  }, head, meta, toolbar, searchRow, body);


  const rec = {
    id, pane, host, titleEl, badgeEl, agentEl, attemptEl, roleEl, rendererEl,
    guideBtn, closeBtn, searchRow, searchInput, toggleBtn, observer: obs,
  };
  observerPanes.set(id, rec);
  ui.observerGrid.appendChild(pane);
  ui.observerEmpty.hidden = true;
  updateObserverPane(rec, obs);
  if (pendingObserve.has(mkKey(obs.agent, obs.attempt))) pane.scrollIntoView({ block: 'nearest' });

  try {
    api.mount(id, host);
  } catch (err) {
    showLocalError(`无法挂载观察窗 ${id}：${errMessage(err)}`);
  }
  return rec;
}

function updateObserverPane(rec, obs) {
  rec.observer = obs;
  const agentRec = findAgentRecord(obs.agent, obs.attempt);
  const title = agentRec ? titleOfAgent(agentRec) : (obs.agent ? String(obs.agent) : '观察窗');
  rec.titleEl.textContent = title;
  rec.titleEl.title = title;
  const opening = obs.status !== 'ready';
  rec.badgeEl.textContent = obs.status === 'ready' ? '就绪' : (obs.status === 'opening' ? '打开中' : fmtValue(obs.status));
  rec.badgeEl.className = `pane-badge ${opening ? 'is-opening' : 'is-ready'}`;
  rec.agentEl.textContent = obs.agent ? String(obs.agent) : '—';
  rec.attemptEl.textContent = obs.attempt ? `· ${obs.attempt}` : '';
  rec.roleEl.textContent = agentRec && agentRec.role ? String(agentRec.role) : '';
  rec.rendererEl.textContent = snapshot.renderer ? rendererText() : '';
  rec.pane.setAttribute('aria-label', `观察窗 ${title}`);
}

function removeObserverPane(id) {
  const rec = observerPanes.get(id);
  if (!rec) return;
  try {
    if (api && typeof api.unmount === 'function') api.unmount(id);
  } catch (err) {
    showLocalError(`无法卸载观察窗 ${id}：${errMessage(err)}`);
  }
  const obs = rec.observer;
  rec.pane.remove();
  observerPanes.delete(id);
  closingObservers.delete(id);
  if (guideTarget && obs && guideTarget.agent === obs.agent && guideTarget.attempt === obs.attempt) {
    const stillAgent = findAgentRecord(guideTarget.agent, guideTarget.attempt);
    const stillObserver = [...observerPanes.values()].some((r) => r.observer && r.observer.agent === guideTarget.agent && r.observer.attempt === guideTarget.attempt);
    if (!stillAgent && !stillObserver) guideTarget = null;
  }
}

function reconcileObservers() {
  const list = snapshot.observers;
  const seen = new Set();
  for (const obs of list) {
    if (!obs || typeof obs.id !== 'string' || seen.has(obs.id)) continue;
    seen.add(obs.id);
    const rec = observerPanes.get(obs.id);
    if (rec) updateObserverPane(rec, obs);
    else createObserverPane(obs);
  }
  for (const id of [...observerPanes.keys()]) {
    if (!seen.has(id)) removeObserverPane(id);
  }
  ui.observerEmpty.hidden = observerPanes.size > 0 || !guideTarget;
  for (const id of [...closingObservers]) if (!seen.has(id)) closingObservers.delete(id);
  for (const obs of list) pendingObserve.delete(mkKey(obs.agent, obs.attempt));
  const runningKeys = new Set(snapshot.agents.filter((a) => a.status === 'running').map((a) => mkKey(a.agent, a.attempt)));
  for (const key of [...pendingObserve]) if (!runningKeys.has(key)) pendingObserve.delete(key);

  if (guideTarget) {
    const exists = !!findAgentRecord(guideTarget.agent, guideTarget.attempt)
      || list.some((o) => o.agent === guideTarget.agent && o.attempt === guideTarget.attempt);
    if (!exists) guideTarget = null;
  }
  if (!guideTarget && list.length) {
    const first = list[0];
    if (first && typeof first.agent === 'string' && typeof first.attempt === 'string') {
      guideTarget = { agent: first.agent, attempt: first.attempt };
    }
  }
}

function renderPaneStates() {
  const rText = rendererText();
  ui.rendererLabel.textContent = `渲染 ${rText}`;
  for (const rec of observerPanes.values()) {
    const obs = rec.observer;
    const isTarget = !!guideTarget && obs && guideTarget.agent === obs.agent && guideTarget.attempt === obs.attempt;
    rec.pane.classList.toggle('is-target', isTarget);
    rec.guideBtn.classList.toggle('is-active', isTarget);
    rec.guideBtn.setAttribute('aria-pressed', isTarget ? 'true' : 'false');
    const closing = closingObservers.has(rec.id);
    rec.pane.classList.toggle('is-closing', closing);
    rec.closeBtn.disabled = closing;
    rec.closeBtn.textContent = closing ? '关闭中' : '关闭';
    rec.rendererEl.textContent = snapshot.renderer ? rText : '';
  }
}

function paneRecordById(paneId) {
  if (paneId === 'director') return directorRecord;
  return observerPanes.get(paneId) || null;
}

function sendNavigate(paneId, action) {
  if (!api || typeof api.navigate !== 'function') { showLocalError('终端导航接口不可用'); return; }
  try {
    api.navigate(paneId, action);
  } catch (err) {
    showLocalError(`终端操作失败：${errMessage(err)}`);
  }
}

function sendSearch(paneId, searchQuery, backwards) {
  if (!api || typeof api.search !== 'function') { showLocalError('终端查找接口不可用'); return; }
  try {
    api.search(paneId, searchQuery, backwards);
  } catch (err) {
    showLocalError(`终端查找失败：${errMessage(err)}`);
  }
}

function togglePaneSearch(paneId) {
  const rec = paneRecordById(paneId);
  if (!rec || !rec.searchRow) return;
  const show = rec.searchRow.hidden;
  rec.searchRow.hidden = !show;
  if (rec.toggleBtn) {
    rec.toggleBtn.setAttribute('aria-expanded', show ? 'true' : 'false');
    rec.toggleBtn.classList.toggle('is-active', show);
  }
  if (show) rec.searchInput.focus();
}

function runPaneSearch(paneId, action) {
  const rec = paneRecordById(paneId);
  if (!rec) return;
  if (action === 'clear') {
    rec.searchInput.value = '';
    sendSearch(paneId, '', false);
    rec.searchInput.focus();
    return;
  }
  const q = rec.searchInput.value;
  if (!q.trim()) { rec.searchInput.focus(); return; }
  sendSearch(paneId, q, action === 'prev');
}

function requestCloseObserver(id) {
  if (!observerPanes.has(id) || closingObservers.has(id)) return;
  if (!api || typeof api.close !== 'function') { showLocalError('关闭观察窗接口不可用'); return; }
  try {
    api.close(id);
  } catch (err) {
    showLocalError(`无法关闭观察窗：${errMessage(err)}`);
    return;
  }
  closingObservers.add(id);
  renderPaneStates();
}

function requestObserve(agent, attempt) {
  const key = mkKey(agent, attempt);
  if (pendingObserve.has(key)) return;
  if (snapshot.observers.some((o) => o.agent === agent && o.attempt === attempt)) return;
  if (snapshot.observers.length >= OBSERVER_LIMIT) {
    showLocalError(`最多同时平铺 ${OBSERVER_LIMIT} 个观察窗，请先关闭一个观察窗。`);
    return;
  }
  if (!api || typeof api.observe !== 'function') { showLocalError('观察接口不可用'); return; }
  try {
    api.observe(agent, attempt);
  } catch (err) {
    showLocalError(`无法打开观察窗：${errMessage(err)}`);
    return;
  }
  pendingObserve.add(key);
  guideTarget = { agent, attempt };
  renderGuide();
  renderRun();
}

function selectGuideTarget(agent, attempt) {
  if (typeof agent !== 'string' || typeof attempt !== 'string') return;
  guideTarget = { agent, attempt };
  localGuideError = '';
  renderGuide();
  renderRun();
  renderPaneStates();
  if (ui.guidePanel && typeof ui.guidePanel.scrollIntoView === 'function') {
    try { ui.guidePanel.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
  }
}

/* ---------- Guidance panel ---------- */

function getGuideTargetInfo() {
  if (!guideTarget) return null;
  const { agent, attempt } = guideTarget;
  const record = findAgentRecord(agent, attempt);
  const observer = snapshot.observers.find((o) => o.agent === agent && o.attempt === attempt) || null;
  if (!record && !observer) return null;
  return { agent, attempt, record, observer, running: !!record && record.status === 'running' };
}

function resolvePendingGuides() {
  if (!pendingGuides.size) return;
  const byId = new Map(snapshot.guidance.map((g) => [g.id, g]));
  for (const [id, pending] of [...pendingGuides]) {
    if (!byId.has(id)) continue;
    pendingGuides.delete(id);
    if (guideTarget && guideTarget.agent === pending.agent && guideTarget.attempt === pending.attempt) {
      if (ui.guideText.value.trim() === pending.text) {
        ui.guideText.value = '';
        updateGuideCount();
      }
    }
  }
}

function updateGuideCount() {
  ui.guideCount.textContent = `${ui.guideText.value.length} / 2000`;
}

function updateGuideSubmitState(infoArg) {
  const info = infoArg === undefined ? getGuideTargetInfo() : infoArg;
  const raw = ui.guideText.value;
  const text = raw.trim();
  const p = snapshot.project;
  const revisionReady = !!p && typeof p.revision === 'number' && Number.isFinite(p.revision);
  ui.guideSubmit.disabled = !(info && info.running && revisionReady && text.length > 0 && raw.length <= 2000);
}

function auditItem(g) {
  const status = g.status == null ? '' : String(g.status);
  const meta = guidanceStatusMeta(status);
  const kindLabel = KIND_LABELS[g.kind] || (g.kind == null ? '未分类' : String(g.kind));
  const clock = formatClock(g.at);
  const source = g.source === 'web' ? '网页' : (g.source === 'operator' ? '操作员' : (g.source == null ? '未知来源' : String(g.source)));
  return h('div', {
    class: 'audit-item', 'data-guidance-id': g.id == null ? '' : String(g.id), 'data-status': status,
  },
    h('div', { class: 'audit-item-head' },
      h('span', { class: 'audit-kind', text: kindLabel }),
      h('span', { class: `badge ${meta.cls}`, text: meta.label, title: meta.title }),
    ),
    h('p', { class: 'audit-text', text: g.text == null ? '' : String(g.text) }),
    h('div', { class: 'audit-meta' },
      h('span', { text: `来源 ${source}` }),
      h('span', { text: `修订 r${fmtValue(g.revision)}` }),
      h('span', { class: 'mono', text: clock.short, title: clock.full }),
    ),
  );
}

function pendingAuditItem(pg) {
  return h('div', {
    class: 'audit-item is-pending', 'data-pending': 'true', 'data-guidance-id': pg.id,
  },
    h('div', { class: 'audit-item-head' },
      h('span', { class: 'audit-kind', text: KIND_LABELS[pg.kind] || pg.kind }),
      h('span', { class: 'badge badge-amber badge-dashed', text: '等待记录' }),
    ),
    h('p', { class: 'audit-text', text: pg.text }),
    h('div', { class: 'audit-meta' },
      h('span', { text: '来源 网页' }),
      h('span', { text: `修订 r${fmtValue(pg.revision)}` }),
      h('span', { text: '已发送，等待服务端确认' }),
    ),
  );
}

function renderAudit(info, pendingForTarget) {
  const children = [];
  if (info) {
    const records = snapshot.guidance.filter((g) => g.agent === info.agent && g.attempt === info.attempt);
    const sorted = records.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    const seenIds = new Set(records.map((g) => g.id));
    const pending = pendingForTarget.filter((pg) => !seenIds.has(pg.id));
    for (const g of sorted) children.push(auditItem(g));
    for (const pg of pending.slice().reverse()) children.push(pendingAuditItem(pg));
    ui.guideAuditCount.textContent = `${sorted.length + pending.length} 条`;
  } else {
    ui.guideAuditCount.textContent = '';
  }
  if (!children.length) {
    children.push(h('p', { class: 'audit-empty', text: info ? '该目标暂无指导记录。' : '绑定观察目标后显示其指导审计记录。' }));
  }
  ui.guideAudit.replaceChildren(...children);
}

function renderGuide() {
  const info = getGuideTargetInfo();
  const key = info ? mkKey(info.agent, info.attempt) : null;
  if (key !== lastGuideKey) {
    lastGuideKey = key;
    localGuideError = '';
    ui.guideText.value = '';
    updateGuideCount();
  }
  const p = snapshot.project;
  const currentRev = p && typeof p.revision === 'number' ? p.revision : null;
  ui.guidePanel.hidden = !info;

  if (!info) {
    ui.guideState.textContent = '未绑定';
    ui.guideState.className = 'badge badge-neutral';
    ui.guideBinding.replaceChildren(h('p', {
      class: 'binding-empty',
      text: '未选择观察目标。点击观察窗或运行驾驶舱中的 Agent 以绑定指导对象。',
    }));
  } else {
    const rec = info.record;
    const running = info.running;
    ui.guideState.textContent = running ? '可提交' : (rec ? `已结束 · ${statusLabel(rec.status)}` : '状态未知');
    ui.guideState.className = `badge ${running ? 'badge-green' : 'badge-neutral'}`;
    const title = rec ? titleOfAgent(rec) : '观察目标';
    const lines = [];
    lines.push(h('div', { class: 'binding-title-row' },
      h('span', { class: 'binding-title', text: title }),
      h('span', { class: `badge ${running ? 'badge-green' : 'badge-neutral'}`, text: running ? '运行中' : (rec ? statusLabel(rec.status) : '未在 Agent 列表') }),
    ));
    lines.push(h('div', { class: 'binding-line' }, '绑定：', h('span', { class: 'mono', text: `${info.agent} / ${info.attempt}` })));
    const extra = [];
    if (rec && rec.role) extra.push(`角色 ${rec.role}`);
    if (rec && rec.task) extra.push(`任务 ${rec.task}`);
    if (rec && rec.model) extra.push(`模型 ${rec.model}`);
    if (extra.length) lines.push(h('div', { class: 'binding-line', text: extra.join(' · ') }));
    lines.push(h('div', { class: 'binding-line' },
      '工程修订 ', h('strong', { text: currentRev == null ? '—' : `r${currentRev}` }),
      ' · ', running ? '仅运行中的尝试可提交指导' : '该尝试不可提交新指导',
    ));
    ui.guideBinding.replaceChildren(...lines);
  }

  const canType = !!(info && info.running);
  ui.guideText.disabled = !canType;
  ui.guideKind.disabled = !canType;
  ui.guideText.placeholder = canType
    ? '向当前观察目标补充事实、约束或检查项（1–2000 字符）…'
    : (info ? '该尝试不在运行中，无法提交指导。' : '请先选择运行中的观察目标…');
  updateGuideSubmitState(info);

  const pendingForTarget = info
    ? [...pendingGuides.values()].filter((pg) => pg.agent === info.agent && pg.attempt === info.attempt)
    : [];
  ui.guidePending.hidden = pendingForTarget.length === 0;
  ui.guidePending.textContent = pendingForTarget.length
    ? `已发送 ${pendingForTarget.length} 条指导，等待服务端记录确认…`
    : '';
  ui.guideError.textContent = localGuideError || '';
  renderAudit(info, pendingForTarget);
}

function submitGuide() {
  const info = getGuideTargetInfo();
  if (!info) { localGuideError = '请先绑定观察目标。'; renderGuide(); return; }
  if (!info.running) { localGuideError = '仅运行中的尝试可提交指导。'; renderGuide(); return; }
  const p = snapshot.project;
  if (!p || typeof p.revision !== 'number' || !Number.isFinite(p.revision)) {
    localGuideError = '工程修订不可用，无法提交指导。';
    renderGuide();
    return;
  }
  const text = ui.guideText.value.trim();
  if (!text) { localGuideError = '请输入指导内容。'; renderGuide(); return; }
  if (text.length > 2000) { localGuideError = '指导内容不能超过 2000 字符。'; renderGuide(); return; }
  const kind = ui.guideKind.value;
  if (!Object.prototype.hasOwnProperty.call(KIND_LABELS, kind)) {
    localGuideError = '请选择有效的指导类型。';
    renderGuide();
    return;
  }
  const payload = { agent: info.agent, attempt: info.attempt, kind, text, revision: p.revision, id: crypto.randomUUID() };
  if (!api || typeof api.guide !== 'function') { localGuideError = '指导接口不可用。'; renderGuide(); return; }
  try {
    api.guide(payload);
  } catch (err) {
    localGuideError = `提交失败：${errMessage(err)}`;
    renderGuide();
    return;
  }
  localGuideError = '';
  const already = snapshot.guidance.some((g) => g && g.id === payload.id);
  if (already) {
    if (ui.guideText.value.trim() === text) { ui.guideText.value = ''; updateGuideCount(); }
    renderGuide();
    return;
  }
  pendingGuides.set(payload.id, { ...payload, sentAt: Date.now() });
  renderGuide();
}

/* ---------- Project map ---------- */

function buildSearchIndex(data) {
  const index = new Map();
  for (const id of data.nodeIds) {
    const n = nodeOf(data.nodes, id);
    const parts = [id, n.domain, n.kind, n.description, data.leads[n.domain], ...arr(n.files), ...arr(n.uses)];
    for (const tid of data.taskIds) {
      const t = isObject(data.tasks[tid]) ? data.tasks[tid] : {};
      if (arr(t.nodes).map(String).includes(id)) parts.push(tid, t.owner, t.goal);
    }
    for (const c of data.contracts) {
      if (!isObject(c)) continue;
      if (arr(c.nodes).map(String).includes(id)) parts.push(c.id, c.text);
    }
    index.set(id, parts.filter((v) => v != null).map((v) => String(v).toLowerCase()).join('\n'));
  }
  return index;
}

function renderSearchResults(q, matched) {
  if (!q) {
    ui.searchResults.hidden = true;
    ui.searchResults.replaceChildren();
    return;
  }
  ui.searchResults.hidden = false;
  const children = [];
  if (!matched.length) {
    children.push(h('span', { class: 'search-empty', text: `未找到与「${q}」匹配的节点` }));
  } else {
    children.push(h('span', { class: 'search-results-label', text: `匹配 ${matched.length} 个节点` }));
    for (const id of matched.slice(0, 12)) {
      children.push(h('button', {
        type: 'button', class: `result-chip${id === selectedNode ? ' is-selected' : ''}`, 'data-node-id': id, title: id,
      }, id));
    }
    if (matched.length > 12) {
      children.push(h('span', { class: 'search-results-label', text: `… 另有 ${matched.length - 12} 个` }));
    }
  }
  ui.searchResults.replaceChildren(...children);
}

function computeVisibleGraph(q, matched, data) {
  const { nodes, nodeIds } = data;
  if (q) {
    const shown = matched.slice(0, SEARCH_LIMIT);
    if (matched.includes(selectedNode) && !shown.includes(selectedNode)) shown.push(selectedNode);
    return { mode: 'search', ids: shown, center: null, hidden: Math.max(0, matched.length - shown.length), total: nodeIds.length };
  }
  if (showAll || nodeIds.length <= LOCAL_LIMIT) {
    return { mode: 'all', ids: nodeIds.slice(), center: null, hidden: 0, total: nodeIds.length };
  }
  const center = selectedNode && Object.prototype.hasOwnProperty.call(nodes, selectedNode) ? selectedNode : nodeIds[0];
  const set = new Set([center]);
  for (const u of arr(nodeOf(nodes, center).uses).map(String)) {
    if (Object.prototype.hasOwnProperty.call(nodes, u)) set.add(u);
  }
  for (const id of nodeIds) {
    if (arr(nodeOf(nodes, id).uses).map(String).includes(center)) set.add(id);
  }
  return { mode: 'local', ids: [...set], center, hidden: Math.max(0, nodeIds.length - set.size), total: nodeIds.length };
}

function domainNameOf(node) {
  return node.domain == null || node.domain === '' ? '未分领域' : String(node.domain);
}

function renderDomainStrip(data) {
  const byDomain = new Map();
  for (const id of data.nodeIds) {
    const domain = domainNameOf(nodeOf(data.nodes, id));
    if (!byDomain.has(domain)) byDomain.set(domain, []);
    byDomain.get(domain).push(id);
  }
  const domains = [...byDomain.keys()].sort(compareText);
  const selNode = selectedNode ? nodeOf(data.nodes, selectedNode) : null;
  const currentDomain = selNode ? domainNameOf(selNode) : '';
  const buttons = domains.map((domain) => {
    const ids = byDomain.get(domain);
    const idSet = new Set(ids);
    const leadRaw = domain === '未分领域' ? null : data.leads[domain];
    const lead = leadRaw == null || leadRaw === '' ? '未任命负责人' : String(leadRaw);
    let taskCount = 0;
    for (const tid of data.taskIds) {
      const t = isObject(data.tasks[tid]) ? data.tasks[tid] : {};
      if (arr(t.nodes).map(String).some((nid) => idSet.has(nid))) taskCount += 1;
    }
    return h('button', {
      type: 'button',
      class: `domain-chip${currentDomain === domain ? ' is-active' : ''}`,
      'data-domain': domain,
      title: `查看 ${domain} 领域的节点`,
    },
      h('span', { class: 'domain-name', text: domain }),
      h('span', { class: 'domain-lead', text: `负责人：${lead}` }),
      h('span', { class: 'domain-count', text: `${ids.length} 节点 · ${taskCount} 任务` }),
    );
  });
  ui.domainStrip.replaceChildren(...buttons);
}

function renderGraph(data, vis, matched) {
  const { nodes } = data;
  const visible = vis.ids.filter((id) => Object.prototype.hasOwnProperty.call(nodes, id));
  const visibleSet = new Set(visible);
  const matchedSet = new Set(matched);
  const q = query.trim();
  const svg = ui.graphSvg;
  svg.replaceChildren();

  if (!visible.length) {
    const w = 480;
    const hgt = 120;
    svg.setAttribute('width', String(w));
    svg.setAttribute('height', String(hgt));
    svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`);
    svg.style.width = `${w}px`;
    svg.style.height = `${hgt}px`;
    svg.appendChild(svgEl('text', { class: 'graph-empty-text', x: 24, y: 64 }, '没有可显示的节点'));
    ui.graphCaption.textContent = `搜索匹配 ${matched.length} 个节点 · 图中显示 0 个`;
    return;
  }

  const positions = new Map();
  let svgW;
  let svgH;
  if (vis.mode === 'local') {
    const center = vis.center;
    const deps = [...new Set(arr(nodeOf(nodes, center).uses).map(String))]
      .filter((u) => u !== center && visibleSet.has(u))
      .sort(compareText);
    const dependents = visible
      .filter((id) => id !== center && arr(nodeOf(nodes, id).uses).map(String).includes(center))
      .sort(compareText);
    const cols = [];
    if (deps.length) cols.push({ ids: deps, role: 'deps' });
    cols.push({ ids: [center], role: 'center' });
    if (dependents.length) cols.push({ ids: dependents, role: 'dependents' });
    const colGap = 84;
    const rowGap = 14;
    const pad = 16;
    const maxCount = Math.max(...cols.map((c) => c.ids.length));
    const totalH = maxCount * NODE_H + (maxCount - 1) * rowGap;
    svgW = pad * 2 + cols.length * NODE_W + (cols.length - 1) * colGap;
    svgH = pad * 2 + totalH;
    cols.forEach((col, ci) => {
      const x = pad + ci * (NODE_W + colGap);
      const colH = col.ids.length * NODE_H + (col.ids.length - 1) * rowGap;
      const startY = pad + (totalH - colH) / 2;
      col.ids.forEach((id, ri) => positions.set(id, { x, y: startY + ri * (NODE_H + rowGap) }));
    });
  } else {
    const layer = new Map();
    const visiting = new Set();
    const depth = (id) => {
      if (layer.has(id)) return layer.get(id);
      if (visiting.has(id)) return 0;
      visiting.add(id);
      let d = 0;
      for (const u of arr(nodeOf(nodes, id).uses).map(String)) {
        if (u !== id && visibleSet.has(u)) d = Math.max(d, depth(u) + 1);
      }
      visiting.delete(id);
      layer.set(id, d);
      return d;
    };
    for (const id of visible) depth(id);
    const groups = new Map();
    for (const id of visible) {
      const l = layer.get(id) || 0;
      if (!groups.has(l)) groups.set(l, []);
      groups.get(l).push(id);
    }
    const layers = [...groups.keys()].sort((a, b) => a - b);
    const colGap = 72;
    const rowGap = 16;
    const pad = 16;
    const maxCount = Math.max(...layers.map((l) => groups.get(l).length));
    const totalH = maxCount * NODE_H + (maxCount - 1) * rowGap;
    svgW = pad * 2 + layers.length * NODE_W + (layers.length - 1) * colGap;
    svgH = pad * 2 + totalH;
    layers.forEach((l, ci) => {
      const ids = groups.get(l).slice().sort((a, b) => {
        const da = domainNameOf(nodeOf(nodes, a));
        const db = domainNameOf(nodeOf(nodes, b));
        return compareText(da, db) || compareText(a, b);
      });
      const x = pad + ci * (NODE_W + colGap);
      const colH = ids.length * NODE_H + (ids.length - 1) * rowGap;
      const startY = pad + (totalH - colH) / 2;
      ids.forEach((id, ri) => positions.set(id, { x, y: startY + ri * (NODE_H + rowGap) }));
    });
  }

  const edges = [];
  const edgeSeen = new Set();
  for (const from of visible) {
    for (const to of arr(nodeOf(nodes, from).uses).map(String)) {
      if (to === from || !visibleSet.has(to)) continue;
      const key = `${from}\u0000${to}`;
      if (edgeSeen.has(key)) continue;
      edgeSeen.add(key);
      edges.push({ from, to });
    }
  }

  svg.setAttribute('width', String(svgW));
  svg.setAttribute('height', String(svgH));
  svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
  svg.style.width = `${svgW}px`;
  svg.style.height = `${svgH}px`;

  const defs = svgEl('defs');
  for (const [id, cls] of [['onp-arrow', 'graph-arrow'], ['onp-arrow-active', 'graph-arrow-active']]) {
    const marker = svgEl('marker', {
      id, viewBox: '0 0 10 10', refX: 8.5, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1 L 9 5 L 0 9 z', class: cls }));
    defs.appendChild(marker);
  }
  svg.appendChild(defs);

  const edgeLayer = svgEl('g', { class: 'graph-edges' });
  for (const { from, to } of edges) {
    const s = positions.get(from);
    const t = positions.get(to);
    if (!s || !t) continue;
    const forward = t.x > s.x;
    const x1 = forward ? s.x + NODE_W : s.x;
    const x2 = forward ? t.x : t.x + NODE_W;
    const y1 = s.y + NODE_H / 2;
    const y2 = t.y + NODE_H / 2;
    const bend = Math.max(26, Math.abs(x2 - x1) * 0.42) * (forward ? 1 : -1);
    const active = from === selectedNode || to === selectedNode;
    const path = svgEl('path', {
      d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
      class: `graph-edge${active ? ' is-active' : ''}`,
      'marker-end': active ? 'url(#onp-arrow-active)' : 'url(#onp-arrow)',
    });
    path.appendChild(svgEl('title', {}, `${from} 依赖 ${to}`));
    edgeLayer.appendChild(path);
  }
  svg.appendChild(edgeLayer);

  const nodeLayer = svgEl('g', { class: 'graph-nodes' });
  for (const id of visible) {
    const pos = positions.get(id);
    if (!pos) continue;
    const n = nodeOf(nodes, id);
    const domain = domainNameOf(n);
    const kind = n.kind == null || n.kind === '' ? '未分类' : String(n.kind);
    const desc = n.description == null ? '' : String(n.description);
    const isMatch = q !== '' && matchedSet.has(id);
    const g = svgEl('g', {
      class: `graph-node tone-${toneOf(domain)}${id === selectedNode ? ' is-selected' : ''}${isMatch ? ' is-match' : ''}`,
      transform: `translate(${pos.x}, ${pos.y})`,
      'data-node-id': id,
      tabindex: '0',
      role: 'button',
      'aria-label': `节点 ${id}，领域 ${domain}，类型 ${kind}${id === selectedNode ? '，已选中' : ''}`,
    });
    g.appendChild(svgEl('title', {}, desc ? `${id}\n${domain} · ${kind}\n${desc}` : `${id}\n${domain} · ${kind}`));
    g.appendChild(svgEl('rect', { class: 'node-box', x: 0, y: 0, width: NODE_W, height: NODE_H, rx: 10 }));
    g.appendChild(svgEl('rect', { class: 'node-accent', x: 0, y: 10, width: 4, height: NODE_H - 20, rx: 2 }));
    g.appendChild(svgEl('text', { class: 'node-id', x: 16, y: 25 }, clipText(id, 22)));
    g.appendChild(svgEl('text', { class: 'node-sub', x: 16, y: 44 }, clipText(`${domain} · ${kind}`, 28)));
    nodeLayer.appendChild(g);
  }
  svg.appendChild(nodeLayer);

  let caption;
  if (vis.mode === 'search') {
    caption = `搜索匹配 ${matched.length} 个节点 · 图中显示 ${visible.length} 个${vis.hidden ? `，另有 ${vis.hidden} 个未显示` : ''}`;
  } else if (vis.mode === 'local') {
    caption = `局部视图：以 ${vis.center} 为中心显示 ${visible.length} / ${vis.total} 个节点${vis.hidden ? `，其余 ${vis.hidden} 个已折叠` : ''}`;
  } else {
    caption = `全部节点：${visible.length} 个 · 依赖边 ${edges.length} 条`;
  }
  ui.graphCaption.textContent = caption;
}

function renderGraphControls(q, vis, total) {
  if (q) {
    ui.graphFocus.hidden = false;
    ui.graphFocus.textContent = '清除搜索';
    ui.graphToggleAll.hidden = true;
  } else if (total > LOCAL_LIMIT) {
    ui.graphFocus.hidden = true;
    ui.graphToggleAll.hidden = false;
    ui.graphToggleAll.textContent = showAll ? '仅看选中邻域' : `展开全部（${total} 个节点）`;
  } else {
    ui.graphFocus.hidden = true;
    ui.graphToggleAll.hidden = true;
  }
}

function detailSection(key, title, count, content) {
  return h('section', { class: 'detail-section', 'data-section': key },
    h('h3', {}, title, h('span', { class: 'count-pill', text: String(count) })),
    content,
  );
}

function renderNodeDetail(data) {
  const id = selectedNode;
  if (!id || !Object.prototype.hasOwnProperty.call(data.nodes, id)) {
    ui.nodeDetail.replaceChildren(h('p', { class: 'inspector-empty', text: '选择地图中的节点查看详情。' }));
    return;
  }
  const n = nodeOf(data.nodes, id);
  const domain = domainNameOf(n);
  const kind = n.kind == null || n.kind === '' ? '未分类' : String(n.kind);
  const leadRaw = domain === '未分领域' ? null : data.leads[domain];
  const lead = leadRaw == null || leadRaw === '' ? '未任命负责人' : String(leadRaw);
  const uses = [...new Set(arr(n.uses).map(String).filter(Boolean))];
  const dependents = data.nodeIds.filter((other) => other !== id && arr(nodeOf(data.nodes, other).uses).map(String).includes(id));
  const relatedTasks = data.taskIds.filter((tid) => arr((isObject(data.tasks[tid]) ? data.tasks[tid] : {}).nodes).map(String).includes(id));
  const relatedContracts = data.contracts.filter((c) => isObject(c) && arr(c.nodes).map(String).includes(id));

  const children = [];
  children.push(h('div', { class: 'inspector-head' },
    h('h2', { class: 'inspector-title', text: id }),
    h('div', { class: 'inspector-chips' },
      h('span', { class: 'chip', text: `类型 ${kind}` }),
      h('span', { class: 'chip', text: `领域 ${domain}` }),
    ),
  ));
  children.push(h('p', { class: 'inspector-desc', text: n.description == null || n.description === '' ? '暂无描述' : String(n.description) }));
  children.push(h('div', { class: 'inspector-meta' },
    h('span', {}, '负责人：', h('strong', { text: lead })),
  ));

  let depsContent;
  if (!uses.length) {
    depsContent = h('p', { class: 'detail-empty', text: '无依赖' });
  } else {
    depsContent = h('div', { class: 'rel-list' }, uses.map((u) => {
      if (Object.prototype.hasOwnProperty.call(data.nodes, u)) {
        const un = nodeOf(data.nodes, u);
        return h('button', { type: 'button', class: 'rel-btn', 'data-node-id': u, title: `查看节点 ${u}` },
          h('span', { text: u }),
          un.kind == null || un.kind === '' ? null : h('span', { class: 'rel-kind', text: String(un.kind) }),
        );
      }
      return h('span', { class: 'rel-missing', text: `${u}（图中未定义）` });
    }));
  }
  children.push(detailSection('deps', '依赖', uses.length, depsContent));

  let depByContent;
  if (!dependents.length) {
    depByContent = h('p', { class: 'detail-empty', text: '无被依赖节点' });
  } else {
    depByContent = h('div', { class: 'rel-list' }, dependents.map((did) => {
      const dn = nodeOf(data.nodes, did);
      return h('button', { type: 'button', class: 'rel-btn', 'data-node-id': did, title: `查看节点 ${did}` },
        h('span', { text: did }),
        dn.kind == null || dn.kind === '' ? null : h('span', { class: 'rel-kind', text: String(dn.kind) }),
      );
    }));
  }
  children.push(detailSection('dependents', '被依赖', dependents.length, depByContent));

  const files = arr(n.files).map(String).filter(Boolean);
  const filesContent = files.length
    ? h('div', { class: 'file-list' }, files.map((f) => h('span', { class: 'file-item', text: f })))
    : h('p', { class: 'detail-empty', text: '无关联文件' });
  children.push(detailSection('files', '文件', files.length, filesContent));

  let tasksContent;
  if (!relatedTasks.length) {
    tasksContent = h('p', { class: 'detail-empty', text: '无关联任务' });
  } else {
    tasksContent = h('div', { class: 'rel-tasks' }, relatedTasks.map((tid) => {
      const t = isObject(data.tasks[tid]) ? data.tasks[tid] : {};
      const prog = progressInfo(t.progress);
      const done = prog.done && !t.stale;
      const badges = [h('span', { class: `badge ${progressBadgeClass(prog.key, done)}`, text: prog.label })];
      if (t.paused) badges.push(h('span', { class: 'badge badge-amber', text: '已暂停', title: typeof t.paused === 'string' ? `暂停原因：${t.paused}` : '已暂停' }));
      if (t.stale) badges.push(h('span', { class: 'badge badge-amber', text: '已过期', title: typeof t.stale === 'string' ? `过期原因：${t.stale}` : '已过期' }));
      return h('div', { class: 'rel-task' },
        h('div', { class: 'rel-task-head' }, h('span', { class: 'rel-task-id', text: tid }), badges),
        h('p', { class: 'rel-task-goal', text: t.goal == null || t.goal === '' ? '（无任务目标）' : String(t.goal) }),
        h('p', { class: 'rel-task-meta', text: `负责人：${t.owner == null || t.owner === '' ? '未指定' : String(t.owner)}` }),
        h('div', { class: 'rel-task-actions' },
          h('button', { type: 'button', class: 'btn btn-ghost btn-small', 'data-task-id': tid }, '在运行中查看'),
        ),
      );
    }));
  }
  children.push(detailSection('tasks', '关联任务', relatedTasks.length, tasksContent));

  let contractsContent;
  if (!relatedContracts.length) {
    contractsContent = h('p', { class: 'detail-empty', text: '无关联契约' });
  } else {
    contractsContent = h('div', { class: 'contract-list' }, relatedContracts.map((c) => h('div', { class: 'contract-card' },
      h('div', { class: 'contract-head' },
        h('span', { class: 'contract-id', text: c.id == null || c.id === '' ? '未命名契约' : String(c.id) }),
        h('span', { class: 'badge badge-accent', text: `v${fmtValue(c.version)}` }),
      ),
      h('p', { class: 'contract-text', text: c.text == null ? '' : String(c.text) }),
    )));
  }
  children.push(detailSection('contracts', '契约', relatedContracts.length, contractsContent));

  ui.nodeDetail.replaceChildren(...children);
}

function renderMap() {
  const p = snapshot.project;
  if (!p) {
    ui.mapSub.textContent = '领域、节点、依赖、契约与任务归属';
    ui.mapEmptyTitle.textContent = '尚未载入工程';
    ui.mapEmptyText.textContent = '连接后将在此显示工程节点、依赖关系与契约；没有数据时不展示示例内容。';
    ui.mapEmpty.hidden = false;
    ui.mapContent.hidden = true;
    ui.searchResults.hidden = true;
    return;
  }
  const data = projectView();
  ui.mapSub.textContent = `修订 r${fmtValue(p.revision)} · ${data.nodeIds.length} 个节点 · ${data.taskIds.length} 个任务 · ${data.contracts.length} 份契约`;
  if (!data.nodeIds.length) {
    ui.mapEmptyTitle.textContent = '工程地图为空';
    ui.mapEmptyText.textContent = '当前工程还没有节点。可在 Director 终端中初始化或补充工程地图后再查看。';
    ui.mapEmpty.hidden = false;
    ui.mapContent.hidden = true;
    ui.searchResults.hidden = true;
    return;
  }
  ui.mapEmpty.hidden = true;
  ui.mapContent.hidden = false;

  if (!selectedNode || !Object.prototype.hasOwnProperty.call(data.nodes, selectedNode)) {
    selectedNode = data.nodeIds[0];
  }
  const q = query.trim();
  let matched = [];
  if (q) {
    const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    const index = buildSearchIndex(data);
    matched = data.nodeIds.filter((id) => {
      const hay = index.get(id) || '';
      return terms.every((term) => hay.includes(term));
    });
    if (matched.length && !matched.includes(selectedNode)) selectedNode = matched[0];
  }
  renderSearchResults(q, matched);
  const vis = computeVisibleGraph(q, matched, data);
  renderDomainStrip(data);
  renderGraph(data, vis, matched);
  renderNodeDetail(data);
  renderGraphControls(q, vis, data.nodeIds.length);
}

function selectNode(id) {
  if (typeof id !== 'string' || !id) return;
  selectedNode = id;
  renderMap();
}

function clearSearchAndFocus() {
  query = '';
  ui.nodeSearch.value = '';
  showAll = false;
  renderMap();
}

function openTaskInRun(taskId) {
  if (typeof taskId !== 'string' || !taskId) return;
  focusTaskId = taskId;
  view = 'run';
  if (layout === 'terminal') layout = 'standard';
  renderAll();
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      const card = ui.taskList.querySelector('.task-card.is-focus');
      if (card && typeof card.scrollIntoView === 'function') {
        try { card.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
      }
    });
  }
}

/* ---------- Run cockpit ---------- */

function barNode(segments, label) {
  const bar = h('div', { class: 'bar', role: 'img', 'aria-label': label });
  for (const seg of segments) {
    const pct = Math.max(0, Math.min(100, Number(seg.pct) || 0));
    if (pct <= 0) continue;
    bar.appendChild(h('span', { class: seg.cls, style: { width: `${pct}%` } }));
  }
  return bar;
}

function legendItem(cls, text) {
  return h('span', { class: 'kpi-sub' }, h('span', { class: `legend-dot ${cls}`, 'aria-hidden': 'true' }), text);
}

function shortSha(value) {
  const text = String(value);
  return text.length > 12 ? text.slice(0, 12) : text;
}

function renderKpis(data) {
  const { p, taskIds, tasks } = data;
  const entries = taskIds.map((id) => ({ id, t: isObject(tasks[id]) ? tasks[id] : {} }));
  const total = entries.length;
  const infos = entries.map((e) => progressInfo(e.t.progress));
  const doneCount = entries.filter((e, i) => infos[i].done && !e.t.stale).length;
  let runningTasks = 0;
  let reviewTasks = 0;
  let pausedTasks = 0;
  let staleTasks = 0;
  entries.forEach((e, i) => {
    const key = infos[i].key;
    if (!infos[i].done && (key === 'running' || key === 'active' || key === 'in_progress')) runningTasks += 1;
    if (key === 'review') reviewTasks += 1;
    if (e.t.paused) pausedTasks += 1;
    if (e.t.stale) staleTasks += 1;
  });
  const runningAgents = snapshot.agents.filter((a) => a.status === 'running').length;
  const historyAgents = snapshot.agents.length - runningAgents;

  const progressCard = h('div', { class: 'kpi-card', 'data-kpi': 'progress' },
    h('span', { class: 'kpi-label', text: '任务进度' }),
    h('span', { class: 'kpi-value' }, `${doneCount}`, h('span', { class: 'kpi-unit', text: `/ ${total} 已完成` })),
    barNode([{ cls: 'bar-done', pct: total ? (doneCount / total) * 100 : 0 }], `任务完成 ${doneCount} / ${total}`),
    h('span', {
      class: 'kpi-sub',
      text: total ? `执行中 ${runningTasks} · 待验收 ${reviewTasks} · 暂停 ${pausedTasks} · 过期 ${staleTasks}` : '暂无任务',
    }),
  );

  const budgetN = numOrNull(p.budget_ms);
  const spent = Math.max(0, numOrNull(p.spent_ms) ?? 0);
  const reserved = Math.max(0, numOrNull(p.reserved_ms) ?? 0);
  const hasBudget = budgetN != null && budgetN > 0;
  const budgetCard = h('div', { class: 'kpi-card', 'data-kpi': 'budget' },
    h('span', { class: 'kpi-label', text: '时间预算' }),
  );
  if (!hasBudget) {
    budgetCard.append(
      h('span', { class: 'kpi-value', text: `已用 ${formatDuration(spent)}`, title: `${spent} ms` }),
      h('span', { class: 'kpi-sub', text: `未设置预算上限 · 预留 ${formatDuration(reserved)}` }),
    );
  } else {
    const remaining = budgetN - spent - reserved;
    const scale = Math.max(budgetN, spent + reserved) || budgetN;
    const legend = [
      legendItem('spent', `已用 ${formatDuration(spent)}`),
      legendItem('reserved', `预留 ${formatDuration(reserved)}`),
    ];
    if (remaining >= 0) legend.push(legendItem('remaining', `剩余 ${formatDuration(remaining)}`));
    else legend.push(h('span', { class: 'kpi-sub', style: { color: 'var(--red)' }, text: `超支 ${formatDuration(-remaining)}` }));
    budgetCard.append(
      h('span', { class: 'kpi-value', title: `已用 ${spent} ms / 预算 ${budgetN} ms` },
        formatDuration(spent), h('span', { class: 'kpi-unit', text: `/ 预算 ${formatDuration(budgetN)}` })),
      barNode([
        { cls: 'bar-spent', pct: (spent / scale) * 100 },
        { cls: 'bar-reserved', pct: (reserved / scale) * 100 },
      ], `已用 ${spent} ms，预留 ${reserved} ms，预算 ${budgetN} ms`),
      h('div', { class: 'budget-legend' }, legend),
    );
  }

  const stable = p.stable != null && p.stable !== '' ? String(p.stable) : '';
  const integration = p.integration != null && p.integration !== '' ? String(p.integration) : '';
  const revisionCard = h('div', { class: 'kpi-card', 'data-kpi': 'revision' },
    h('span', { class: 'kpi-label', text: '修订与交付' }),
    h('span', { class: 'kpi-value', text: `修订 r${fmtValue(p.revision)}` }),
    h('div', { class: 'kpi-sub-list' },
      h('span', { class: 'kpi-sub' }, '稳定版本：', stable ? h('span', { class: 'kpi-sha', text: shortSha(stable), title: stable }) : '未发布'),
      h('span', { class: 'kpi-sub' }, '集成版本：', integration ? h('span', { class: 'kpi-sha', text: shortSha(integration), title: integration }) : '无'),
    ),
  );

  const concurrencyText = fmtValue(p.concurrency);
  const concurrencyCard = h('div', { class: 'kpi-card', 'data-kpi': 'concurrency' },
    h('span', { class: 'kpi-label', text: '并发与 Agent' }),
    h('span', { class: 'kpi-value' },
      concurrencyText,
      typeof p.concurrency === 'number' ? h('span', { class: 'kpi-unit', text: '并发上限' }) : null,
    ),
    h('span', { class: 'kpi-sub', text: `运行中 Agent ${runningAgents} · 历史 ${historyAgents}` }),
  );

  ui.runKpis.replaceChildren(progressCard, budgetCard, revisionCard, concurrencyCard);
}

function agentCard(a) {
  const key = mkKey(a.agent, a.attempt);
  const observed = snapshot.observers.some((o) => o.agent === a.agent && o.attempt === a.attempt);
  const pending = pendingObserve.has(key);
  const full = snapshot.observers.length >= OBSERVER_LIMIT;
  const isTarget = !!guideTarget && guideTarget.agent === a.agent && guideTarget.attempt === a.attempt;
  let observeLabel = '观察终端';
  let observeDisabled = false;
  let observeTitle = '在终端区打开观察窗';
  if (observed) {
    observeLabel = '已观察';
    observeDisabled = true;
    observeTitle = '该尝试已有观察窗';
  } else if (pending) {
    observeLabel = '正在打开…';
    observeDisabled = true;
    observeTitle = '等待观察窗就绪';
  } else if (full) {
    observeLabel = '观察窗已满';
    observeDisabled = true;
    observeTitle = `最多同时平铺 ${OBSERVER_LIMIT} 个观察窗`;
  }
  const title = titleOfAgent(a);
  return h('article', {
    class: `agent-card is-running${isTarget ? ' is-target' : ''}`,
    'data-agent': String(a.agent ?? ''),
    'data-attempt': String(a.attempt ?? ''),
  },
    h('div', { class: 'agent-card-head' },
      h('div', { class: 'agent-title' },
        h('span', { class: 'pulse-dot', 'aria-hidden': 'true' }),
        h('h3', { text: title, title }),
      ),
      h('span', { class: 'badge badge-green', text: '运行中' }),
    ),
    h('div', { class: 'agent-meta' },
      h('span', { class: 'chip mono', text: `agent ${fmtValue(a.agent)}` }),
      h('span', { class: 'chip mono', text: `尝试 ${fmtValue(a.attempt)}` }),
      a.role ? h('span', { class: 'chip', text: String(a.role) }) : null,
      a.model ? h('span', { class: 'chip mono', text: String(a.model) }) : null,
    ),
    a.task ? h('div', { class: 'agent-task' }, '任务 ', h('strong', { text: String(a.task) })) : null,
    h('div', { class: 'agent-activity' },
      h('span', { class: 'activity-label', text: '当前活动' }),
      h('span', { class: `activity-text${a.activity ? '' : ' is-idle'}`, text: a.activity ? String(a.activity) : '暂无活动上报' }),
    ),
    h('div', { class: 'agent-actions' },
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-small', 'data-action': 'observe',
        'data-agent': String(a.agent ?? ''), 'data-attempt': String(a.attempt ?? ''),
        disabled: observeDisabled, title: observeTitle,
      }, observeLabel),
      h('button', {
        type: 'button', class: `btn btn-small ${isTarget ? 'btn-primary' : 'btn-ghost'}`, 'data-action': 'guide',
        'data-agent': String(a.agent ?? ''), 'data-attempt': String(a.attempt ?? ''),
        'aria-pressed': isTarget ? 'true' : 'false', title: '绑定到结构化指导面板',
      }, isTarget ? '指导中' : '指导'),
    ),
  );
}

function historyItem(a) {
  const isTarget = !!guideTarget && guideTarget.agent === a.agent && guideTarget.attempt === a.attempt;
  const title = titleOfAgent(a);
  const metaParts = [`Agent ${fmtValue(a.agent)}`, `尝试 ${fmtValue(a.attempt)}`];
  if (a.role) metaParts.push(String(a.role));
  if (a.model) metaParts.push(String(a.model));
  if (a.task) metaParts.push(`任务 ${a.task}`);
  return h('div', {
    class: `history-item${isTarget ? ' is-target' : ''}`,
    'data-agent': String(a.agent ?? ''),
    'data-attempt': String(a.attempt ?? ''),
  },
    h('div', { class: 'history-head' },
      h('span', { class: 'history-title', text: title, title }),
      h('span', { class: 'badge badge-neutral', text: statusLabel(a.status) }),
    ),
    h('div', { class: 'history-meta', text: metaParts.join(' · ') }),
    a.activity ? h('div', { class: 'agent-activity' },
      h('span', { class: 'activity-label', text: '最近活动' }),
      h('span', { class: 'activity-text', text: String(a.activity) }),
    ) : null,
    h('div', { class: 'agent-actions' },
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-small', 'data-action': 'observe',
        'data-agent': a.agent, 'data-attempt': a.attempt,
        disabled: snapshot.observers.some(o => o.attempt === a.attempt),
      }, '查看转录'),
      h('button', {
        type: 'button', class: 'btn btn-ghost btn-small', 'data-action': 'guide',
        'data-agent': String(a.agent ?? ''), 'data-attempt': String(a.attempt ?? ''),
        'aria-pressed': isTarget ? 'true' : 'false',
      }, isTarget ? '当前审计目标' : '查看指导审计'),
    ),
  );
}

function renderAgents() {
  const agents = snapshot.agents;
  const running = agents.filter((a) => a.status === 'running');
  const history = agents.filter((a) => a.status !== 'running');
  ui.agentsSummary.textContent = `运行中 ${running.length} · 历史 ${history.length}`;
  const cards = running.map((a) => agentCard(a));
  if (!cards.length) cards.push(h('div', { class: 'inline-empty', text: '当前没有运行中的受管 Agent。' }));
  ui.runningAgents.replaceChildren(...cards);
  ui.historyWrap.hidden = history.length === 0;
  ui.historyToggle.textContent = `${historyOpen ? '收起' : '展开'}历史 Agent（${history.length}）`;
  ui.historyToggle.setAttribute('aria-expanded', historyOpen ? 'true' : 'false');
  ui.historyAgents.hidden = !historyOpen;
  ui.historyAgents.replaceChildren(...history.map((a) => historyItem(a)));
}

function renderEvents(data) {
  const events = data.events.slice().reverse();
  ui.eventsSummary.textContent = events.length ? `共 ${events.length} 条 · 最新在前` : '';
  if (!events.length) {
    ui.eventsList.replaceChildren(h('li', { class: 'inline-empty', text: '暂无事件记录。' }));
    return;
  }
  ui.eventsList.replaceChildren(...events.map((raw) => {
    const e = isObject(raw) ? raw : {};
    const clock = formatClock(e.at);
    return h('li', { class: 'event-item' },
      h('time', { class: 'event-time', text: clock.short, title: clock.full }),
      h('span', { class: 'event-rev', text: `r${fmtValue(e.revision)}` }),
      h('span', { class: 'event-action', text: e.action == null || e.action === '' ? '（无动作名）' : String(e.action) }),
      e.task != null && e.task !== '' ? h('span', { class: 'event-task', text: String(e.task) }) : null,
    );
  }));
}

function taskCard(id, raw) {
  const t = isObject(raw) ? raw : {};
  const info = progressInfo(t.progress);
  const done = info.done && !t.stale;
  const badges = [h('span', { class: `badge ${progressBadgeClass(info.key, done)}`, text: info.label })];
  if (t.paused) badges.push(h('span', { class: 'badge badge-amber', text: '已暂停', title: typeof t.paused === 'string' ? `暂停原因：${t.paused}` : '已暂停' }));
  if (t.stale) badges.push(h('span', { class: 'badge badge-amber', text: '已过期', title: typeof t.stale === 'string' ? `过期原因：${t.stale}` : '已过期' }));
  const pct = info.pct != null ? info.pct : (done ? 100 : null);
  let progressRow;
  if (pct != null) {
    progressRow = h('div', { class: 'task-progress-row' },
      barNode([{ cls: done ? 'bar-done' : 'bar-progress', pct }], `任务 ${id} 进度 ${Math.round(pct)}%`),
      h('span', { class: 'task-progress-text', text: info.label }),
    );
  } else {
    progressRow = h('div', { class: 'task-progress-row' },
      h('span', { class: 'task-progress-text', text: `阶段：${info.label}` }),
    );
  }
  const nodeIds = arr(t.nodes).map(String).filter(Boolean);
  const nodeRow = h('div', { class: 'task-nodes' },
    h('span', { text: '节点' }),
    nodeIds.length
      ? nodeIds.map((nid) => h('button', { type: 'button', class: 'node-chip', 'data-goto-node': nid, title: `在工程地图查看 ${nid}` }, nid))
      : h('span', { class: 'detail-empty', text: '无' }),
  );
  const scope = arr(t.scope).map(String).filter(Boolean);
  const scopeRow = h('div', { class: 'task-nodes' },
    h('span', { text: '范围' }),
    scope.length
      ? scope.map((s) => h('span', { class: 'file-item', text: s }))
      : h('span', { class: 'detail-empty', text: '无' }),
  );
  const needs = arr(t.needs).map(String).filter(Boolean);
  const acceptance = t.acceptance == null ? '' : String(t.acceptance);
  return h('article', {
    class: `task-card${focusTaskId === id ? ' is-focus' : ''}`,
    'data-task-id': id,
  },
    h('div', { class: 'task-head' }, h('span', { class: 'task-id', text: id }), badges),
    h('p', { class: 'task-goal', text: t.goal == null || t.goal === '' ? '（无任务目标）' : String(t.goal) }),
    progressRow,
    h('div', { class: 'task-meta' },
      h('span', {}, '负责人：', h('strong', { text: t.owner == null || t.owner === '' ? '未指定' : String(t.owner) })),
      h('span', {}, '依赖任务：', h('strong', { text: needs.length ? needs.join('、') : '无' })),
    ),
    nodeRow,
    scopeRow,
    h('p', { class: 'task-acceptance', title: acceptance },
      h('strong', { text: '验收：' }), acceptance === '' ? '未填写' : acceptance),
  );
}

function renderTasks(data) {
  const total = data.taskIds.length;
  ui.tasksSummary.textContent = total ? `${total} 个任务` : '';
  if (!total) {
    ui.taskList.replaceChildren(h('div', { class: 'inline-empty', text: '暂无任务。' }));
    return;
  }
  ui.taskList.replaceChildren(...data.taskIds.map((id) => taskCard(id, data.tasks[id])));
}

function renderRun() {
  const p = snapshot.project;
  if (!p) {
    ui.runSub.textContent = '进度、预算、受管 Agent 与最近事件';
    ui.runEmptyTitle.textContent = '尚未载入工程';
    ui.runEmptyText.textContent = '连接后将在此显示任务进度、时间预算、受管 Agent 与事件；没有数据时不展示示例内容。';
    ui.runEmpty.hidden = false;
    ui.runContent.hidden = true;
    return;
  }
  ui.runEmpty.hidden = true;
  ui.runContent.hidden = false;
  const data = projectView();
  ui.runSub.textContent = `修订 r${fmtValue(p.revision)} · 任务 ${data.taskIds.length} 个 · 受管 Agent ${snapshot.agents.length} 个`;
  renderKpis(data);
  renderAgents();
  renderEvents(data);
  renderTasks(data);
}

function renderAll() {
  renderTopbar();
  renderLayout();
  reconcileObservers();
  applyTerminalSizes();
  renderMap();
  renderRun();
  renderGuide();
  renderPaneStates();
}

/* ---------- Wiring ---------- */

function initDom() {
  const byId = (id) => document.getElementById(id);
  ui.app = byId('app');
  ui.main = byId('main');
  ui.projectGoal = byId('project-goal');
  ui.projectRev = byId('project-rev');
  ui.tabMap = byId('tab-map');
  ui.tabRun = byId('tab-run');
  ui.layoutToggle = byId('layout-toggle');
  ui.statusbar = byId('statusbar');
  ui.statusMessage = byId('status-message');
  ui.errorMessage = byId('error-message');
  ui.errorText = byId('error-text');
  ui.errorDismiss = byId('error-dismiss');

  ui.viewMap = byId('view-map');
  ui.viewRun = byId('view-run');
  ui.mapSub = byId('map-sub');
  ui.nodeSearch = byId('node-search');
  ui.searchResults = byId('search-results');
  ui.mapEmpty = byId('map-empty');
  ui.mapEmptyTitle = byId('map-empty-title');
  ui.mapEmptyText = byId('map-empty-text');
  ui.mapContent = byId('map-content');
  ui.domainStrip = byId('domain-strip');
  ui.graphCaption = byId('graph-caption');
  ui.graphFocus = byId('graph-focus');
  ui.graphToggleAll = byId('graph-toggle-all');
  ui.graphScroll = byId('graph-scroll');
  ui.graphSvg = byId('graph-svg');
  ui.nodeDetail = byId('node-detail');

  ui.runSub = byId('run-sub');
  ui.runEmpty = byId('run-empty');
  ui.runEmptyTitle = byId('run-empty-title');
  ui.runEmptyText = byId('run-empty-text');
  ui.runContent = byId('run-content');
  ui.runKpis = byId('run-kpis');
  ui.agentsSummary = byId('agents-summary');
  ui.runningAgents = byId('running-agents');
  ui.historyWrap = byId('history-wrap');
  ui.historyToggle = byId('history-toggle');
  ui.historyAgents = byId('history-agents');
  ui.eventsSummary = byId('events-summary');
  ui.eventsList = byId('events-list');
  ui.tasksSummary = byId('tasks-summary');
  ui.taskList = byId('task-list');

  ui.dock = byId('dock');
  ui.rendererLabel = byId('renderer-label');
  ui.observerEmpty = byId('observer-empty');
  ui.observerGrid = byId('observer-grid');
  ui.guidePanel = byId('guide-panel');
  ui.guideState = byId('guide-state');
  ui.guideBinding = byId('guide-binding');
  ui.guideKind = byId('guide-kind');
  ui.guideText = byId('guide-text');
  ui.guideCount = byId('guide-count');
  ui.guideSubmit = byId('guide-submit');
  ui.guideHint = byId('guide-hint');
  ui.guidePending = byId('guide-pending');
  ui.guideError = byId('guide-error');
  ui.guideAuditCount = byId('guide-audit-count');
  ui.guideAudit = byId('guide-audit');
}

function switchView(next) {
  if (next !== 'map' && next !== 'run') return;
  view = next;
  if (layout === 'terminal') layout = 'standard';
  renderAll();
  if (matchMedia('(max-width: 1099px), (max-height: 579px)').matches) ui.main.scrollIntoView();
}

function toggleLayout() {
  layout = layout === 'terminal' ? 'standard' : 'terminal';
  renderAll();
}

function firstSearchMatch() {
  const q = query.trim();
  if (!q) return null;
  const data = projectView();
  if (!data.nodeIds.length) return null;
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const index = buildSearchIndex(data);
  return data.nodeIds.find((id) => {
    const hay = index.get(id) || '';
    return terms.every((term) => hay.includes(term));
  }) || null;
}

function bindEvents() {
  ui.tabMap.addEventListener('click', () => switchView('map'));
  ui.tabRun.addEventListener('click', () => switchView('run'));
  ui.tabMap.parentElement.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = view === 'map' ? 'run' : 'map';
    switchView(next);
    (next === 'map' ? ui.tabMap : ui.tabRun).focus();
  });
  ui.layoutToggle.addEventListener('click', toggleLayout);
  ui.errorDismiss.addEventListener('click', () => setError(''));

  ui.nodeSearch.addEventListener('input', () => {
    query = ui.nodeSearch.value;
    renderMap();
  });
  ui.nodeSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = firstSearchMatch();
      if (first) { selectedNode = first; renderMap(); }
    } else if (e.key === 'Escape') {
      clearSearchAndFocus();
    }
  });
  ui.searchResults.addEventListener('click', (e) => {
    const target = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-node-id]') : null;
    if (target) selectNode(target.getAttribute('data-node-id'));
  });
  ui.domainStrip.addEventListener('click', (e) => {
    const target = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-domain]') : null;
    if (!target) return;
    const domain = target.getAttribute('data-domain');
    const data = projectView();
    const ids = data.nodeIds.filter((id) => domainNameOf(nodeOf(data.nodes, id)) === domain);
    if (!ids.length) return;
    selectedNode = ids[0];
    showAll = false;
    if (query.trim()) {
      query = '';
      ui.nodeSearch.value = '';
    }
    renderMap();
  });
  ui.graphFocus.addEventListener('click', clearSearchAndFocus);
  ui.graphToggleAll.addEventListener('click', () => {
    if (query.trim()) { clearSearchAndFocus(); return; }
    showAll = !showAll;
    renderMap();
  });

  const activateGraphNode = (target) => {
    const node = target && typeof target.closest === 'function' ? target.closest('[data-node-id]') : null;
    if (!node) return false;
    const id = node.getAttribute('data-node-id');
    if (!id) return false;
    selectNode(id);
    return true;
  };
  ui.graphSvg.addEventListener('click', (e) => { activateGraphNode(e.target); });
  ui.graphSvg.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (activateGraphNode(e.target)) e.preventDefault();
  });

  ui.nodeDetail.addEventListener('click', (e) => {
    const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
    if (!target) return;
    const nodeBtn = target.closest('[data-node-id]');
    if (nodeBtn) { selectNode(nodeBtn.getAttribute('data-node-id')); return; }
    const taskBtn = target.closest('[data-task-id]');
    if (taskBtn) openTaskInRun(taskBtn.getAttribute('data-task-id'));
  });

  ui.runContent.addEventListener('click', (e) => {
    const target = e.target && typeof e.target.closest === 'function' ? e.target : null;
    if (!target) return;
    const goto = target.closest('[data-goto-node]');
    if (goto) {
      const id = goto.getAttribute('data-goto-node');
      if (id) {
        selectedNode = id;
        view = 'map';
        if (layout === 'terminal') layout = 'standard';
        renderAll();
      }
      return;
    }
    const btn = target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    const agent = btn.getAttribute('data-agent') || '';
    const attempt = btn.getAttribute('data-attempt') || '';
    if (action === 'observe') requestObserve(agent, attempt);
    else if (action === 'guide') selectGuideTarget(agent, attempt);
  });
  ui.historyToggle.addEventListener('click', () => {
    historyOpen = !historyOpen;
    renderRun();
  });

  ui.guideText.addEventListener('input', () => {
    updateGuideCount();
    localGuideError = '';
    renderGuide();
  });
  ui.guideText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submitGuide();
    }
  });
  ui.guideSubmit.addEventListener('click', submitGuide);

  ui.dock.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const navEl = target.closest('[data-nav]');
    if (navEl) {
      const paneId = navEl.getAttribute('data-pane-id') || '';
      const action = navEl.getAttribute('data-nav');
      if (paneId && ['up', 'down', 'top', 'bottom', 'expand'].includes(action)) sendNavigate(paneId, action);
      return;
    }
    const toggleEl = target.closest('[data-search-toggle]');
    if (toggleEl) {
      togglePaneSearch(toggleEl.getAttribute('data-search-toggle') || '');
      return;
    }
    const searchAct = target.closest('[data-search-action]');
    if (searchAct) {
      runPaneSearch(searchAct.getAttribute('data-pane-id') || '', searchAct.getAttribute('data-search-action'));
      return;
    }
    const actionEl = target.closest('[data-pane-action]');
    if (actionEl) {
      const paneId = actionEl.getAttribute('data-pane-id') || '';
      const action = actionEl.getAttribute('data-pane-action');
      if (action === 'guide') {
        const rec = observerPanes.get(paneId);
        if (rec && rec.observer) selectGuideTarget(rec.observer.agent, rec.observer.attempt);
      } else if (action === 'close') {
        requestCloseObserver(paneId);
      }
      return;
    }
    if (target.closest('button, input, select, textarea, a, label')) return;
    const pane = target.closest('.observer-pane');
    if (pane) {
      const id = pane.getAttribute('data-observer-id');
      const rec = id ? observerPanes.get(id) : null;
      if (rec && rec.observer) selectGuideTarget(rec.observer.agent, rec.observer.attempt);
    }
  });

  ui.dock.addEventListener('keydown', (e) => {
    const input = e.target;
    if (!input || !input.classList || !input.classList.contains('pane-search-input')) return;
    const pane = input.closest('.term-pane');
    if (!pane) return;
    const paneId = pane.getAttribute('data-pane-id') === 'director' ? 'director' : (pane.getAttribute('data-observer-id') || '');
    if (e.key === 'Enter') {
      e.preventDefault();
      const q = input.value;
      if (!q.trim()) return;
      sendSearch(paneId, q, e.shiftKey);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      input.value = '';
      const rec = paneRecordById(paneId);
      if (rec && rec.searchRow) {
        rec.searchRow.hidden = true;
        if (rec.toggleBtn) {
          rec.toggleBtn.setAttribute('aria-expanded', 'false');
          rec.toggleBtn.classList.remove('is-active');
        }
      }
    }
  });

  window.addEventListener('resize', applyTerminalSizes);
}

function onState(raw) {
  snapshot = normalizeSnapshot(raw);
  resolvePendingGuides();
  if (booted) renderAll();
}

function boot() {
  initDom();
  bindEvents();
  directorRecord = setupDirectorRecord();
  renderAll();
  try {
    api = connect({
      state(raw) { onState(raw); },
      status(message) { setStatus(message); },
      error(message, frame) {
        if (frame?.request === 'guide') pendingGuides.delete(frame.id);
        if (frame?.request === 'observe') pendingObserve.clear();
        setError(message);
        renderGuide();
        renderRun();
      },
    });
  } catch (err) {
    api = null;
    showLocalError(`连接工作台失败：${errMessage(err)}`);
  }
  booted = true;
  applyTerminalSizes();
  if (api && typeof api.mount === 'function') {
    try {
      api.mount('director', directorRecord.host);
    } catch (err) {
      showLocalError(`无法挂载 Director 终端：${errMessage(err)}`);
    }
  }
  renderAll();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
