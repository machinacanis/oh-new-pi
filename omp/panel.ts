import { configureModels, resolveLaunch, type Launch } from './models.js';
import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

type Control = {
  director: boolean;
  running(): boolean;
  start(launch: Launch): void;
};
type Check = { action: string; commit: string; passed: boolean };
type Task = {
  id: string; goal: string; owner: string; progress: string; next: string; ready: boolean;
  acceptance: string; scope: string[]; needs: string[]; blockers: string[]; seconds: number;
  claimed: boolean; paused: string | null; stale: string | null; candidate: string | null;
  attempt: string | null; worker: string | null; deadline_ms: number | null;
  lead: string | null; direct: boolean;
  agent: string | null; job: string | null; handoff: { text: string; blocked: boolean } | null;
  last_check: Check | null;
};
type Decision = {
  id: string; version: number;
  decision: { seen: boolean; approved_by: string | null; author: string; reason: string; text: string; nodes: string[] };
};
const dutyLabels = {
  dormant: '待命', consulting: '咨询中', executing: '亲自执行', waiting: '等待 Worker',
  review: '待领域复核', escalate: '已上报 Director', blocked: '阻塞', budget: '预算退回', recover: '超时待核查',
};
const phaseLabels = { dispatch: '派发研判', handback: '领域复核', blocked: '阻塞求助', budget: '预算预警' };
type Duty = keyof typeof dutyLabels;
type Management = {
  attempt: string; adopted: boolean; pending: boolean; handback: number | null;
  outcome?: 'ready' | 'escalate' | 'blocked' | 'budget' | null; summary?: string | null;
};
type TeamRow = { domain: string; lead: string | null; remit: string | null; attention: number; duty?: Duty };
type Organization = {
  revision: number;
  domains: {
    domain: string; nodes: string[]; contracts: Record<string, unknown>;
    lead: null | {
      name: string; remit: string; exclusions: string; model: string; reason: string; since: number;
      guide: { sources: string[]; practices: string; verify: string; troubleshoot: string };
    };
    duty?: Duty;
    consultation?: { id: string; phase?: keyof typeof phaseLabels; tasks?: string[] };
    tasks: (Pick<Task, 'id' | 'progress' | 'scope' | 'attempt' | 'worker' | 'claimed' | 'direct'> & { management?: Management })[];
    guide_review: number | null;
    last_consultation: { revision: number; detail: { outcome: string } } | null;
    attention: { revision: number; action: string; affected: string[]; reason?: string }[];
  }[];
  conflicts: { task: string; owner: string; domains: string[] }[];
};
type Focus = { next: string; task?: string; id?: string; version?: number };
type Snapshot = {
  focus: Focus;
  revision: number; goal: string; tasks: Task[]; decisions: Decision[]; domains: string[]; team: TeamRow[];
  spent_ms: number; reserved_ms: number; budget_ms: number | null; running: number; concurrency: number;
  consultation: { id: string; label: string; role: string } | null;
  integration: string | null; stable: string | null; releases: number; issues: string[];
  last_release_check: (Check & { issues?: string[]; risks?: string[] }) | null;
  events: { revision: number; action: string; task?: string; id?: string }[];
};
type Plan = { revision: number; selected: string[]; deferred: Record<string, string>; reserve_ms: number };
const modelSources = { default: '等级默认', lead: 'Lead 选型', explicit: '本次指定', inherited: '跟随 OMP', appointment: 'Lead 自做' };
type WorkerModels = { revision: number; choices: Record<string, { model: string; source: keyof typeof modelSources }> };
type Row = { id: string; label: string; description?: string };
const nextLabel: Record<string, string> = {
  dispatch: '可派发', wait: '等待', monitor: '执行中', recover: '需核查', inspect_handoff: '有阻塞',
  paused: '暂停', await_user: '已接管', lead_review: '待领域复核', accept: '待审', merge: '待合并', integrated: '已集成',
  recheck: '待复验', reopen: '待重开',
  map: '梳理需求与边界', plan: '安排分工与验收', baseline: '执行前需登记 Git 基线',
  decision: '有方案待确认', consultation: '正在咨询', recover_role: '需核查超时咨询',
  release: '已集成，待发布验收', stable: '当前集成版本已发布',
};

// Rows and dialog titles can contain project data, never terminal escape sequences.
function plain(text: string) {
  return text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ');
}
export function focusLabel(focus: Focus) {
  const label = nextLabel[focus.next] ?? focus.next;
  if (focus.next === 'decision') return `${label} · ${focus.id} v${focus.version}`;
  return focus.task ? `${label} · ${focus.task}` : label;
}

// Draft only IDs validated by the CLI. Project text is untrusted, even in the editor.
function question(focus: Focus, revision: number) {
  const context = `（项目 r${revision}）`;
  if (focus.next === 'decision') return `请讲讲方案 ${focus.id} v${focus.version} 的取舍和影响，先别批准。${context}`;
  if (focus.task) return `任务 ${focus.task} 现在进展如何？下一步有什么建议？${context}`;
  if (focus.next === 'map' || focus.next === 'plan') return `按当前目标，建议怎么分工、怎么验收？先给我看计划。${context}`;
  if (focus.next === 'stable' || focus.next === 'release') return `现在能交付哪个版本？还有哪些风险？${context}`;
  return `上次进行到哪了？请核对现场，告诉我下一步建议。${context}`;
}

function duration(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}
function taskState(t: Task) {
  const expired = t.deadline_ms !== null && t.deadline_ms <= Date.now() && !t.claimed;
  return expired ? '已超时' : nextLabel[t.next] ?? t.next;
}
function taskDetails(t: Task) {
  const details = [
    `${t.id}  ·  ${t.owner}  ·  ${taskState(t)}  ·  ${duration(t.seconds * 1000)}`,
    `目标  ${t.goal}`, `验收  ${t.acceptance}`, `范围  ${t.scope.join('  ')}`,
  ];
  if (t.needs.length) details.push(`依赖  ${t.needs.join(', ')}`);
  if (t.blockers.length) details.push(`阻塞  ${t.blockers.join(' · ')}`);
  if (t.attempt) details.push(`尝试  ${t.attempt}   ${t.worker ?? ''}   剩余 ${duration((t.deadline_ms ?? 0) - Date.now())}`);
  if (t.agent) details.push(`联络  agent://${t.agent}   作业 ${t.job}`);
  if (t.handoff) details.push(`${t.handoff.blocked ? '求助' : '交接'}  ${t.handoff.text}`);
  if (t.candidate) details.push(`候选  ${t.candidate}`);
  if (t.last_check) details.push(`检查  ${t.last_check.action}  ${t.last_check.passed ? '通过' : '失败'}  ${t.last_check.commit}`);
  return details.map(plain).join('\n');
}

export async function openPanel(ctx: ExtensionContext, binary: string, control: Control) {
  const ui = ctx.ui;
  async function cli<T>(...args: string[]): Promise<T> {
    const { stdout } = await execute(binary, args, { cwd: ctx.cwd, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(stdout);
  }
  let state: Snapshot;
  try {
    state = await cli('panel');
  } catch (error) {
    if (!String(error).includes('no ONP project here')) throw error;
    ui.notify('这里还没有 ONP 项目。请在对话中告诉 Director 你希望在这里完成的目标和限制。', 'info');
    return;
  }
  type Page = 'home' | 'tasks' | 'decisions' | 'schedule' | 'delivery' | 'team';
  let page: Page = 'home', notice = '', decisionPage = 0;
  const focus = new Map<Page, string>();
  let parallel = Math.min(2, state.concurrency), domain = '';
  const pageSize = 5;
  let draft: string | undefined;
  function discuss(focus: Focus) {
    if (ui.getEditorText()) {
      notice = '输入框已有草稿，已保留。按 Esc 返回对话。';
      return;
    }
    draft = question(focus, state.revision);
  }
  function menu(): { title: string; rows: Row[] } {
    const revision = 'r' + state.revision;
    const row = (id: string, label: string, description?: string) => ({ id, label: plain(label), description: description && plain(description) });
    if (page === 'home') {
      const integrated = state.tasks.filter(t => t.next === 'integrated').length;
      const waiting = state.decisions.filter(d => !d.decision.approved_by).length;
      const unread = state.decisions.filter(d => !d.decision.seen).length;
      const budget = duration(state.spent_ms) + ' / ' + (state.budget_ms === null ? '不限' : duration(state.budget_ms));
      return { title: 'ONP · ' + plain(state.goal) + '   ' + revision, rows: [
        row('tasks', '任务', '已集成 ' + integrated + '/' + state.tasks.length + '   运行 ' + state.running + '/' + state.concurrency + '   就绪 ' + state.tasks.filter(t => t.ready).length),
        row('decisions', '决定', '待批准 ' + waiting + '   未阅 ' + unread),
        row('schedule', '调度', (control.running() ? '编排中   ' : '') + '预算 ' + budget + '   预留 ' + duration(state.reserved_ms)),
        row('delivery', '交付', state.stable ? 'Stable ' + state.stable.slice(0, 12) : '尚未发布 Stable'),
        row('models', '模型等级', '候选顺序、私人批注、分角色提示和角色分配'),
        row('team', '团队', `领域 ${state.team.length}   空缺 ${state.team.filter(d => !d.lead).length}   待核清 ${state.team.reduce((sum, d) => sum + d.attention, 0)}`),
        ...(control.director ? [row('discuss', '回到对话', `${focusLabel(state.focus)} · 填入问题，按 Enter 前可编辑`)] : []),
      ] };
    }
    if (page === 'team') {
      const rows = state.team.map(d => {
        const duty = d.duty ? `  ·  ${dutyLabels[d.duty]}` : '';
        return row(d.domain, `${d.domain}  ·  ${d.lead ?? '负责人空缺'}${duty}  ·  待核清 ${d.attention}`, d.remit ?? '请 Director 安排 Lead');
      });
      rows.push(row(':conflicts', '核查归属冲突', '对照任务负责人和节点领域'));
      return { title: 'ONP · 团队   ' + revision, rows };
    }
    if (page === 'tasks') {
      const rows = state.tasks.map(t => row(t.id, t.id + '  ·  ' + taskState(t) + '  ·  ' + t.owner, t.goal));
      if (!rows.length) rows.push(control.director ? row(':discuss', '讨论分工与验收', '填入问题，回到对话') : row('', '尚无任务'));
      return { title: 'ONP · 任务   ' + revision, rows };
    }
    if (page === 'decisions') {
      const pages = Math.max(1, Math.ceil(state.decisions.length / pageSize));
      decisionPage = Math.min(decisionPage, pages - 1);
      const start = decisionPage * pageSize;
      const rows = state.decisions.slice(start, start + pageSize).map(({ id, version, decision: d }) =>
        row(id, id + ' v' + version + '  ·  ' + (d.approved_by ? '已批准' : '待批准') + (d.seen ? '' : '  ·  未阅'), d.text));
      if (decisionPage > 0) rows.push(row(':prev', '上一页'));
      if (decisionPage + 1 < pages) rows.push(row(':next', '下一页'));
      return { title: 'ONP · 决定   ' + (decisionPage + 1) + '/' + pages + '   ' + revision, rows: rows.length ? rows : [row('', '暂无决定')] };
    }
    if (page === 'schedule') {
      const rows = [
        row('plan', '预览并派发一批', (domain || '全部领域') + '   最多 ' + parallel + ' 项任务'),
        row('domain', '派发领域', domain || '全部领域'),
        row('parallel', '并行上限', String(parallel)),
        row('budget', '项目预算与并发槽位', '项目上限 ' + state.concurrency + ' 个槽位'),
        row('run', '全项目编排与验收', '按依赖连续派发，可选择发布 Stable'),
      ];
      if (control.director) rows.push(row('design', '建立或修订工程图', '确认授权范围后开始设计'));
      return { title: 'ONP · 调度   ' + revision, rows };
    }
    return { title: 'ONP · 交付   ' + revision, rows: [
      row('stable', 'Stable', (state.stable?.slice(0, 12) ?? '尚未发布') + '   共 ' + state.releases + ' 次发布'),
      row('integration', 'Integration', state.integration?.slice(0, 12) ?? '登记 Git 基线'),
      row('release', '验收并发布 Stable'), row('recover', '核查执行现场与缺失提交'), row('events', '最近项目事件'),
    ] };
  }

  // Only replace an idle menu on revision changes. Never dismiss an input or a confirmation.
  async function selectPage() {
    const { title, rows } = menu();
    const stop = new AbortController();
    let update: Snapshot | undefined, error: unknown, busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await cli<Snapshot>('panel', '--since', String(state.revision));
        if (!stop.signal.aborted && next.tasks) { update = next; stop.abort(); }
      } catch (cause) {
        if (!stop.signal.aborted) { error = cause; stop.abort(); }
      } finally { busy = false; }
    }, 2000);
    try {
      const label = await ui.select(notice ? title + '\n' + plain(notice) : title, rows, {
        initialIndex: Math.max(0, rows.findIndex(r => r.id === focus.get(page))), signal: stop.signal,
      });
      if (error) throw error;
      if (update) { state = update; return null; }
      return rows.find(r => r.label === label)?.id;
    } finally { clearInterval(timer); stop.abort(); }
  }
  async function change(title: string, message: string, ...args: string[]) {
    if (!await ui.confirm(plain(title), plain(`r${state.revision}  ·  ${message}`))) return false;
    await cli('--at-revision', String(state.revision), ...args);
    notice = `${title} · 已完成`;
    return true;
  }
  type CheckOptions = { message: string; args: string[] };
  let lastCheck: CheckOptions | undefined;
  async function checkOptions(): Promise<CheckOptions | undefined> {
    if (lastCheck) {
      const choice = await ui.select('本次面板的验收设置', [
        { label: '沿用上次验收设置', description: plain(lastCheck.message) }, { label: '更换命令或验收人' },
      ]);
      if (!choice) return;
      if (choice === '沿用上次验收设置') return lastCheck;
    }
    const command = (await ui.input('可信验收命令 · 简单命令或 JSON 参数数组', 'npm test'))?.trim();
    if (!command) return;
    // Never pass a typed command through a shell or guess quoting and expansions.
    const simple = !command.startsWith('[');
    if (simple && /["'`\\|&;<>$*?(){}\r\n]/u.test(command)) throw new Error('复杂参数请用 JSON 数组，例如 ["grep","-q","two words","file"]');
    const argv = simple ? command.split(/\s+/u) : JSON.parse(command);
    if (!Array.isArray(argv) || !argv.length || argv.some(v => typeof v !== 'string') || !argv[0].trim()) throw new Error('请输入命令和参数的 JSON 数组');
    const reviewer = (await ui.input('独立验收人'))?.trim();
    if (!reviewer) return;
    return { message: `${reviewer} / local · ${JSON.stringify(argv)}`, args: [`--reviewer=${reviewer}`, '--environment', 'local', '--', ...argv] };
  }
  async function checkCandidate(title: string, action: string, ...target: string[]) {
    const check = await checkOptions();
    if (check && await change(title, check.message, action, ...target, ...check.args)) lastCheck = check;
  }
  async function showTeam(id: string) {
    const conflicts = id === ':conflicts';
    const team = await cli<Organization>('team', ...(conflicts ? [] : [`--domain=${id}`]));
    if (team.revision !== state.revision) throw new Error('项目已变更，请重新查看团队');
    if (conflicts) {
      const rows = team.conflicts.map(c => plain(`${c.task} · 任务归属 ${c.owner} · 节点领域 ${c.domains.join(' / ')}`));
      await ui.select('归属冲突 · 请 Director 协调', rows.length ? rows : ['暂无冲突']);
      return;
    }
    const { lead, duty, consultation, nodes, contracts, tasks, attention, guide_review, last_consultation } = team.domains[0];
    const title = [`${id} · ${lead?.name ?? '负责人空缺'}${duty ? ` · ${dutyLabels[duty]}` : ''} · r${team.revision}`];
    if (consultation) {
      const phase = consultation.phase ? phaseLabels[consultation.phase] : '领域规划';
      title.push(`${phase}  ${consultation.tasks?.join(' / ') ?? ''} · ${consultation.id}`);
    }
    if (lead) title.push(`职责  ${lead.remit}`, `不负责  ${lead.exclusions}`, `任命  r${lead.since} · ${lead.model} · ${lead.reason}`);
    if (guide_review) title.push(`r${guide_review} 后需重新核对入职指引`);
    if (!consultation && last_consultation?.detail.outcome === 'failed' && (!lead || last_consultation.revision > lead.since)) {
      title.push(`r${last_consultation.revision} 咨询失败，请核对记录后重试`);
    }
    const rows: string[] = [];
    for (const t of tasks) {
      const executor = t.direct ? `Lead ${lead?.name ?? '空缺'}` : 'Worker';
      const m = t.management;
      const status = t.claimed ? '用户持有' : t.attempt ? `${executor} 执行中` : m?.pending ? '待领域复核' : `${t.progress} · ${executor}`;
      rows.push(`${t.id} · ${status} · ${t.scope.join(' / ')}${t.attempt ? ` · ${t.attempt} ${t.worker ?? ''}` : ''}`);
      if (m?.outcome) {
        const verdict = m.outcome === 'ready' ? '领域已复核' : dutyLabels[m.outcome];
        rows.push(`${t.id} · ${verdict} · ${m.adopted ? '接手 ' : ''}${m.attempt}${m.handback ? ` · r${m.handback}` : ''}${m.summary ? ` · ${m.summary}` : ''}`);
      }
    }
    if (!tasks.length) rows.push('暂无开发任务');
    for (const a of attention) rows.push(`待核清  r${a.revision} · ${a.action} · ${a.affected.join(' / ')}${a.reason ? ` · ${a.reason}` : ''}`);
    rows.push(`节点  ${nodes.join(' / ')}`, `契约  ${Object.keys(contracts).join(' / ') || '无'}`);
    if (lead) {
      const { sources, practices, verify, troubleshoot } = lead.guide;
      rows.push(`资料  ${sources.join(' / ')}`, `实践  ${practices}`, `验证  ${verify}`, `排查  ${troubleshoot}`);
    }
    await ui.select(title.map(plain).join('\n'), rows.map(plain));
  }
  async function actTask(t: Task) {
    const actions: Record<string, string> = {};
    if (control.director && t.next === 'lead_review' && t.lead) actions.l = '请负责人复核候选';
    if (t.next === 'accept') actions.v = '验收候选';
    if (t.next === 'merge') actions.v = '合并并检查';
    if (t.next === 'recheck') actions.v = '复验集成版本';
    if (!t.claimed) actions.c = '接管';
    else actions.h = '交还';
    if (t.paused) actions.u = '恢复';
    else actions.p = '暂停';
    if (t.attempt && !t.paused && !t.claimed && !t.stale) actions.n = '补充信息';
    if (t.attempt && !t.claimed) actions.x = '确认停止并退回尝试';
    if (!t.attempt && !t.claimed && t.progress === 'review') actions.b = '退回候选';
    if (!t.attempt && !t.claimed && (t.stale || t.progress !== 'pending')) actions.o = '重新打开任务';
    if (control.director) actions.d = '回到对话讨论此任务';
    const choice = await ui.select(taskDetails(t), Object.values(actions));
    const key = Object.keys(actions).find(k => actions[k] === choice) ?? '';
    if (!actions[key]) return;
    if (key === 'd') return discuss({ next: t.next, task: t.id });
    const title = `${actions[key]} · ${t.id}`;
    if (key === 'l') {
      if (control.running()) throw new Error('本会话已有编排正在运行');
      const summary = plain(`Lead ${t.lead} · 仅复核当前候选 · 上限 120 秒 · 不重跑 Worker，不代替验收`);
      if (await ui.confirm(plain(title), summary)) control.start({ args: ['lead-review', '--if-revision', String(state.revision), '--', t.id], summary });
      return;
    }
    if (key === 'v') return checkCandidate(title, t.next, t.id);
    if (key === 'c') await change(title, '保留给用户，停止受管执行。', 'claim', t.id);
    if (key === 'u') await change(title, '解除暂停，保留已有执行记录。', 'resume', t.id);
    if (key === 'h') {
      if (!t.attempt) return change(title, '解除用户持有。', 'handback', t.id);
      const choice = await ui.select('交还之前请先核实所有外部进程已停止', ['提交成果待审', '保留现场并退回']);
      if (!choice) return;
      await change(title, `确认 ${t.attempt} 的外部操作全部停止，并${choice}。`, 'handback', t.id, '--stopped', ...(choice === '提交成果待审' ? ['--complete'] : []));
    }
    if (key === 'n' && t.attempt) {
      const topic = await ui.input('补充主题 ID · 同一主题只保留最新内容', 'api.retry');
      if (!topic) return;
      const body = await ui.input('项目事实 · 下一次已有请求送达');
      if (body) await change(title, `${t.attempt} / ${topic} · ${body}`, 'notify', '--', t.id, t.attempt, topic, body);
    }
    if (['p', 'b', 'o', 'x'].includes(key)) {
      const reason = await ui.input(plain(`${title} · 原因或可复现反例`));
      if (!reason?.trim()) return;
      if (key === 'x' && t.attempt) await change(title, `确认 ${t.attempt} 的所有外部进程已停止。${reason}`, 'return', '--stopped', '--', t.id, t.attempt, reason);
      else await change(title, reason, key === 'p' ? 'pause' : key === 'b' ? 'reject' : 'reopen', '--', t.id, reason);
    }
  }
  async function actDecision(d: Decision) {
    const name = d.id + ' v' + d.version;
    const visible = state.decisions.slice(decisionPage * pageSize, (decisionPage + 1) * pageSize);
    const options: string[] = [];
    if (!d.decision.seen) options.push('标为已阅');
    if (!d.decision.approved_by) options.push('批准此版本');
    if (visible.some(v => !v.decision.seen)) options.push('本页未阅项标为已阅');
    if (control.director) options.push('回到对话讨论此方案');
    const title = [name + '  ·  ' + d.decision.author, d.decision.text, '依据  ' + d.decision.reason,
      '范围  ' + d.decision.nodes.join(', '), d.decision.approved_by ? '批准人  ' + d.decision.approved_by : '已阅不会批准提案'].map(plain).join('\n');
    const key = await ui.select(title, options.length ? options : ['返回']);
    if (key === '回到对话讨论此方案') return discuss({ next: 'decision', id: d.id, version: d.version });
    if (key === '标为已阅' && !d.decision.seen) await change(`标为已阅 · ${name}`, d.decision.text, 'seen', d.id, String(d.version));
    if (key === '批准此版本' && !d.decision.approved_by) await change(`批准 · ${name}`, `批准人 user · ${d.decision.text} · 相关任务可能解锁`, 'approve', d.id, String(d.version), 'user');
    if (key === '本页未阅项标为已阅') {
      const ids = visible.filter(v => !v.decision.seen).map(v => `${v.id}:${v.version}`);
      if (ids.length) await change('本页标为已阅', `仅标记阅读 · ${ids.join('  ')}`, 'seen-batch', ...ids);
    }
  }
  async function schedule(id: string) {
    const revision = String(state.revision);
    if (id === 'domain') {
      const choice = await ui.select('单批派发领域', ['全部领域', ...state.domains.map(d => plain(`领域 · ${d}`))]);
      if (choice) domain = state.domains.find(d => plain(`领域 · ${d}`) === choice) ?? '';
    } else if (id === 'parallel' || id === 'budget') {
      const slots = '并发槽位';
      const choice = id === 'parallel' ? '单批并行上限' : await ui.select('项目预算', [slots, '累计代理时间（秒）']);
      if (!choice) return;
      const value = await ui.input(choice);
      if (value === undefined) return;
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('请输入正整数');
      if (id === 'parallel') parallel = Number(value);
      else await change(`调整${choice}`, value, 'budget', choice === slots ? '--slots' : '--seconds', value);
    } else {
      if (control.running()) throw new Error('本会话已有编排正在运行');
      let args: string[], message: string, preview: string[] | undefined;
      if (id === 'plan') {
        const batch = ['--parallel', String(parallel), ...(domain ? ['--domain', domain] : [])];
        const plan = await cli<Plan>('--at-revision', revision, 'plan', ...batch);
        if (!plan.selected.length) {
          const reason = Object.entries(plan.deferred).map(([task, why]) => `${task} · ${why}`).join(' / ');
          throw new Error(reason || '本批没有就绪任务，请查看任务阻塞原因或调整领域。');
        }
        message = `派发 ${plan.selected.length} 项 · 预留 ${duration(plan.reserve_ms)} · ${domain || '全部领域'}`;
        preview = ['--', ...plan.selected];
        args = ['dispatch', '--if-revision', revision, ...batch];
      } else if (id === 'design') {
        const scope = await ui.input('授权路径 · 每行一个或用逗号分隔', 'src, tests');
        if (!scope) return;
        const paths = scope.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
        if (!paths.length) throw new Error('需要明确授权路径');
        message = `建立或修订工程图 · 授权路径 ${paths.join(' / ')} · Architect、Lead、Director`;
        args = ['design', '--if-revision', revision, ...paths.map(path => `--scope=${path}`)];
      } else {
        const check = await checkOptions();
        if (!check) return;
        const destination = await ui.select('交付范围', ['集成并验收', '集成并发布 Stable']);
        if (!destination) return;
        const release = destination.endsWith('Stable');
        message = `全项目 ${state.tasks.length} 项 · 并行 ${parallel} · ${destination} · ${check.message}`;
        preview = ['--all'];
        args = ['orchestrate', '--if-revision', revision, '--parallel', String(parallel), ...(release ? ['--release'] : []), ...check.args];
      }
      const launch = resolveLaunch(ctx, args);
      const lines = [plain(message)];
      if (preview) {
        const result = await cli<WorkerModels>('worker-models', ...preview);
        if (result.revision !== state.revision) throw new Error('项目已变更，请重新预览派发');
        for (const [task, choice] of Object.entries(result.choices)) {
          lines.push(plain(`${task} → ${choice.model} · ${modelSources[choice.source]}`));
        }
        if (control.director) {
          const leads = new Set<string>();
          for (const t of state.tasks) {
            if (!t.direct && t.lead && (Object.hasOwn(result.choices, t.id) || (id === 'run' && t.progress === 'review'))) {
              leads.add(t.lead);
            }
          }
          if (leads.size) {
            const names = plain([...leads].join(' / '));
            const seconds = 120;
            const managed = '启用 Lead 管理';
            const cost = `按需研判派发、复核交接和处理求助；额外计入预算，每次上限 ${seconds} 秒`;
            const mode = await ui.select(`领域负责人 · ${names}`, [
              { label: managed, description: cost },
              { label: '不追加 Lead 咨询', description: '不改变执行人或独立验收要求；已有待复核交接不能跳过' },
            ]);
            if (!mode) return;
            launch.args.splice(1, 0, mode === managed ? `--role-seconds=${seconds}` : '--workers-only');
            lines.splice(1, 0, mode === managed ? `Lead ${names} · ${cost}` : `不追加 Lead 咨询 · ${names}`);
          }
        }
      }
      lines.push(launch.summary);
      if (await ui.confirm('确认启动 · r' + revision, lines.join('\n'))) {
        control.start(launch);
        notice = '启动请求已提交 · 查看任务与事件确认结果';
      }
    }
  }
  async function delivery(id: string) {
    if (id === 'events') {
      const events = state.events.slice().reverse().map(e => plain('r' + e.revision + '   ' + e.action + '   ' + (e.task ?? e.id ?? '')));
      await ui.select('最近项目事件', events.length ? events : ['暂无事件']);
      return;
    }
    if (id === 'integration' && !state.integration) return change('登记基线', '使用当前 Git HEAD 作为集成基线', 'baseline');
    if (id === 'release') return checkCandidate('验收并发布 Stable', 'release');
    if (id === 'integration' || id === 'stable') {
      const commit = state[id];
      if (!commit) throw new Error('尚无 Stable 可导出');
      const title = id === 'integration' ? '导出 Integration' : '导出 Stable';
      const check = state.last_release_check;
      const lines = [id === 'stable' ? 'Stable' : 'Integration', commit];
      if (id === 'integration') lines.push(...state.issues);
      else if (check) lines.push('最近发布检查  ' + (check.passed ? '通过' : '失败') + '  ' + check.commit, ...(check.issues ?? []), ...(check.risks ?? []));
      if (!await ui.select(lines.map(plain).join('\n'), [title])) return;
      const path = await ui.input(title + ' 到项目外的新目录');
      if (path) await change(title, `${commit} → ${path}`, 'clean', `--${id}`, `--to=${path}`);
      return;
    }
    if (id !== 'recover') return;
    const result = await cli<{ missing_commits: string[]; workspaces: {task: string; attempt: string}[]; source: {paths: string[]} }>('--at-revision', String(state.revision), 'recover');
    const items = [...result.missing_commits.map(v => `缺失提交 ${v}`), ...result.workspaces.map(w => `执行现场 ${w.task}  ${w.attempt}`), ...result.source.paths.map(p => `源码变化 ${plain(p)}`)];
    const role = state.consultation;
    const stranded = role && plain(`处理管理角色 ${role.id} · ${role.label}`);
    if (stranded) items.unshift(stranded);
    if (!items.length) { notice = '核查完成 · 无在途尝试、缺失提交或源码漂移'; return; }
    const choice = await ui.select('现场核查 · 可在任务页处理未结算尝试', items);
    if (role && choice === stranded) await change('结算管理角色', `确认 ${role.id} 及其外部进程已停止。`, 'return-role', role.id, '--stopped');
  }

  for (;;) {
    const id = await selectPage();
    if (id === null) continue;
    notice = '';
    if (!id) {
      if (page === 'home') return;
      page = 'home';
      continue;
    }
    focus.set(page, id);
    try {
      if (page === 'home') {
        if (id === 'discuss') discuss(state.focus);
        else if (id === 'models') await configureModels(ctx, '');
        else if (id === 'tasks' || id === 'decisions' || id === 'schedule' || id === 'delivery' || id === 'team') page = id;
      } else if (page === 'team') await showTeam(id);
      else if (page === 'tasks' && id === ':discuss') discuss({ next: 'plan' });
      else if (page === 'tasks') {
        // A worker can finish between the last menu redraw and Enter.
        const update = await cli<Snapshot>('panel', '--since', String(state.revision));
        if (update.tasks) state = update;
        const current = state.tasks.find(t => t.id === id);
        if (current) await actTask(current);
      }
      else if (page === 'decisions') {
        if (id === ':prev' || id === ':next') decisionPage += id === ':next' ? 1 : -1;
        else await actDecision(state.decisions.find(d => d.id === id)!);
      } else if (page === 'schedule') await schedule(id);
      else await delivery(id);
      if (draft) {
        ui.setEditorText(draft);
        return;
      }
    } catch (error) {
      notice = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()
        ? error.stderr.trim().split('\n').at(-1)! : String(error);
    }
    state = await cli('panel');
  }
}
