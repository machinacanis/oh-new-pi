import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);

type Control = {
  director: boolean;
  running(): boolean;
  start(args: string[], model?: string): void;
};
type Check = { action: string; commit: string; passed: boolean };
type Task = {
  id: string; goal: string; owner: string; progress: string; next: string; ready: boolean;
  acceptance: string; scope: string[]; needs: string[]; blockers: string[]; seconds: number;
  claimed: boolean; paused: string | null; stale: string | null; candidate: string | null;
  attempt: string | null; worker: string | null; deadline_ms: number | null;
  agent: string | null; job: string | null; handoff: { text: string; blocked: boolean } | null;
  last_check: Check | null;
};
type Decision = {
  id: string; version: number;
  decision: { seen: boolean; approved_by: string | null; author: string; reason: string; text: string; nodes: string[] };
};
type Snapshot = {
  revision: number; goal: string; tasks: Task[]; decisions: Decision[]; domains: string[];
  spent_ms: number; reserved_ms: number; budget_ms: number | null; running: number; concurrency: number;
  consultation: { id: string; label: string; role: string } | null;
  integration: string | null; stable: string | null; releases: number; issues: string[];
  last_release_check: (Check & { issues?: string[]; risks?: string[] }) | null;
  events: { revision: number; action: string; task?: string; id?: string }[];
};
type Plan = { revision: number; selected: string[]; deferred: Record<string, string>; reserve_ms: number };
type Row = { id: string; label: string; details: string[] };
const nextLabel: Record<string, string> = {
  dispatch: '可派发', wait: '等待', monitor: '执行中', recover: '需核查', inspect_handoff: '有阻塞',
  paused: '暂停', await_user: '已接管', accept: '待审', merge: '待合并', integrated: '已集成',
  recheck: '待复验', reopen: '待重开',
};

// Rows and dialog titles can contain project data, never terminal escape sequences.
function plain(text: string) {
  return text.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ');
}
function duration(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}
function wrap(text: string, width: number) {
  const lines: string[] = [];
  let row = '', cells = 0;
  for (const c of plain(text)) {
    const size = c.charCodeAt(0) < 0x1100 ? 1 : 2;
    if (cells + size > width) { lines.push(row); row = ''; cells = 0; }
    row += c;
    cells += size;
  }
  lines.push(row);
  return lines;
}
function taskRow(t: Task): Row {
  const expired = t.deadline_ms !== null && t.deadline_ms <= Date.now() && !t.claimed;
  const state = expired ? '已超时' : nextLabel[t.next] ?? t.next;
  const details = [
    `${t.id}  ·  ${t.owner}  ·  ${state}  ·  ${duration(t.seconds * 1000)}`,
    `目标  ${t.goal}`, `验收  ${t.acceptance}`, `范围  ${t.scope.join('  ')}`,
  ];
  if (t.needs.length) details.push(`依赖  ${t.needs.join(', ')}`);
  if (t.blockers.length) details.push(`阻塞  ${t.blockers.join(' · ')}`);
  if (t.attempt) details.push(`尝试  ${t.attempt}   ${t.worker ?? ''}   剩余 ${duration((t.deadline_ms ?? 0) - Date.now())}`);
  if (t.agent) details.push(`联络  agent://${t.agent}   作业 ${t.job}`);
  if (t.handoff) details.push(`${t.handoff.blocked ? '求助' : '交接'}  ${t.handoff.text}`);
  if (t.candidate) details.push(`候选  ${t.candidate}`);
  if (t.last_check) details.push(`检查  ${t.last_check.action}  ${t.last_check.passed ? '通过' : '失败'}  ${t.last_check.commit}`);
  return { id: t.id, label: `${state.padEnd(4)}   ${t.id}  ·  ${t.owner}  │  ${t.goal}`, details };
}
function decisionRow({ id, version, decision: d }: Decision): Row {
  return {
    id, label: `${d.seen ? '已阅' : '未阅'}  ${d.approved_by ? '已批准' : '待批准'}   ${id} v${version}  │  ${d.text}`,
    details: [`${id} v${version}  ·  ${d.author}  ·  ${d.nodes.join(', ')}`, `提案  ${d.text}`, `依据  ${d.reason}`,
      d.approved_by ? `批准人  ${d.approved_by}` : '待批准   标为已阅不会放行相关任务'],
  };
}

export async function promptProjectGoal(ctx: ExtensionContext) {
  const goal = (await ctx.ui.input('初始化 ONP · 项目目标'))?.trim();
  if (!goal || !await ctx.ui.confirm('初始化项目', plain(`${ctx.cwd} · ${goal}`))) return;
  return goal;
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
    const goal = await promptProjectGoal(ctx);
    if (!goal) return;
    await cli('init', '--', goal);
    state = await cli('panel');
  }
  let page = 0, scroll = 0, notice = '', failure = false;
  let model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : '';
  let parallel = Math.min(2, state.concurrency), domain = '', reviewModel = '';
  const focus = ['', '', '', ''];
  const planArgs = () => ['--parallel', String(parallel), ...(domain ? ['--domain', domain] : [])];
  function rows(): Row[] {
    if (page === 0) return state.tasks.map(taskRow);
    if (page === 1) return state.decisions.map(decisionRow);
    if (page === 2) {
      const items = [
        ['plan', '预览并派发一批', `领域 ${domain || '全部'}  ·  最多 ${parallel} 个 Worker`],
        ['model', `执行模型    ${model || '未选'}`, '仅对本面板随后启动的任务生效。保留当前 OMP 对话模型。'],
        ['domain', `派发领域    ${domain || '全部'}`, '筛选单批派发。全项目编排覆盖所有领域。'],
        ['parallel', `并行上限    ${parallel}`, `本面板发起的每一批均受项目 ${state.concurrency} 个槽位限制。`],
        ['budget', '项目预算与并发槽位', '调整项目累计代理秒数或同时运行的尝试数量。'],
        ['review', `独立审查    ${reviewModel || '关闭'}`, '全项目编排时额外启动 Reviewer。拒绝后停止并保留反例。'],
        ['run', '全项目编排与验收', '按依赖连续派发并逐项验收。可选择发布 Stable。'],
      ];
      if (control.director && !state.tasks.length) items.unshift(['design', '从目标建立任务图', '授权 Architect 和领域负责人进行设计，确认写入范围后生成初始任务。']);
      return items.map(([id, label, info]) => ({ id, label, details: [info, `模型  ${model || '未选'}`, `单批领域  ${domain || '全部领域'}   并行 ${parallel}`] }));
    }
    const release = state.last_release_check;
    const items: Row[] = [
      { id: 'stable', label: `Stable       ${state.stable?.slice(0, 12) ?? '尚未发布'}  ·  共 ${state.releases} 次发布`,
        details: [state.stable ?? '尚无 Stable', ...(release ? [`最近发布检查  ${release.passed ? '通过' : '失败'}  ${release.commit}`, ...(release.issues ?? []), ...(release.risks ?? [])] : [])] },
      { id: 'integration', label: `Integration  ${state.integration?.slice(0, 12) ?? '缺少 Git 基线'}`, details: [state.integration ?? '先创建初始提交，再登记基线。', ...state.issues] },
      { id: 'release', label: '验收并发布 Stable', details: ['对当前集成版本运行可信命令。所有任务须已集成、决定须已批准。', state.integration ?? '尚未登记基线'] },
      { id: 'recover', label: '核查执行现场与缺失提交', details: state.consultation ? [`${state.consultation.role}  ${state.consultation.id}`] : ['检查工作树、未结算尝试、外部源码变化和缺失的提交。'] },
      { id: 'events', label: '最近项目事件', details: state.events.slice().reverse().map(e => `r${e.revision}   ${e.action}   ${e.task ?? e.id ?? ''}`) },
    ];
    return items;
  }
  async function change(title: string, message: string, ...args: string[]) {
    if (!await ui.confirm(plain(title), plain(`r${state.revision}  ·  ${message}`))) return;
    await cli('--at-revision', String(state.revision), ...args);
    notice = `${title} · 已完成`;
  }
  async function checkOptions() {
    const command = await ui.input('可信验收命令 · JSON 参数数组', '["npm","test"]');
    if (!command) return;
    const argv = JSON.parse(command);
    if (!Array.isArray(argv) || !argv.length || argv.some(v => typeof v !== 'string') || !argv[0].trim()) throw new Error('请输入命令和参数的 JSON 数组');
    const reviewer = await ui.input('独立验收人');
    if (!reviewer?.trim()) return;
    return { message: `${reviewer} / local · ${JSON.stringify(argv)}`, args: [`--reviewer=${reviewer}`, '--environment', 'local', '--', ...argv] };
  }
  async function checkCandidate(title: string, action: string, ...target: string[]) {
    const check = await checkOptions();
    if (check) await change(title, check.message, action, ...target, ...check.args);
  }
  async function actTask(t: Task, key: string) {
    const actions: Record<string, string> = {};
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
    if (key === 'enter') {
      const choice = await ui.select(plain(t.id), Object.values(actions));
      key = Object.keys(actions).find(k => actions[k] === choice) ?? '';
    }
    if (!actions[key]) return;
    const title = `${actions[key]} · ${t.id}`;
    if (key === 'v') return checkCandidate(title, t.next, t.id);
    if (key === 'c') await change(title, '保留给用户，停止受管 Worker。', 'claim', t.id);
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
  async function actDecision(d: Decision, key: string, visible: Decision[]) {
    const name = `${d.id} v${d.version}`;
    if (key === 'enter') {
      const options: string[] = [];
      if (!d.decision.seen) options.push('标为已阅');
      if (!d.decision.approved_by) options.push('批准此版本');
      if (visible.some(v => !v.decision.seen)) options.push('本页未阅项标为已阅');
      const choice = await ui.select(plain(name), options);
      if (!choice) return;
      key = choice === '标为已阅' ? 'm' : choice === '批准此版本' ? 'a' : 'b';
    }
    if (key === 'm' && !d.decision.seen) await change(`标为已阅 · ${name}`, d.decision.text, 'seen', d.id, String(d.version));
    if (key === 'a' && !d.decision.approved_by) await change(`批准 · ${name}`, `批准人 user · ${d.decision.text} · 相关任务可能解锁`, 'approve', d.id, String(d.version), 'user');
    if (key === 'b') {
      const ids = visible.filter(v => !v.decision.seen).map(v => `${v.id}:${v.version}`);
      if (ids.length) await change('本页标为已阅', `仅标记阅读 · ${ids.join('  ')}`, 'seen-batch', ...ids);
    }
  }
  async function schedule(id: string) {
    const revision = String(state.revision);
    if (id === 'model' || id === 'review') {
      const available = ctx.modelRegistry.getAvailable().map(m => `${m.provider}/${m.id}`);
      if (!available.length) throw new Error('没有可用的对话模型');
      if (id === 'model') model = await ui.select('本面板的执行模型', available) ?? model;
      else {
        const selected = await ui.select('独立审查模型', ['关闭', ...available]);
        if (selected) reviewModel = selected === '关闭' ? '' : selected;
      }
    } else if (id === 'domain') {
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
      if (!model) throw new Error('请先选择执行模型');
      let args: string[], message: string;
      if (id === 'plan') {
        const plan = await cli<Plan>('--at-revision', revision, 'plan', ...planArgs());
        if (!plan.selected.length) {
          const reason = Object.entries(plan.deferred).map(([task, why]) => `${task} · ${why}`).join(' / ');
          throw new Error(reason || '本批没有就绪任务，请查看任务阻塞原因或调整领域。');
        }
        message = `派发 ${plan.selected.join(' / ')} · 预留 ${duration(plan.reserve_ms)} · ${domain || '全部领域'}`;
        args = ['dispatch', '--if-revision', revision, ...planArgs()];
      } else if (id === 'design') {
        const scope = await ui.input('授权路径 · 每行一个或用逗号分隔', 'src, tests');
        if (!scope) return;
        const paths = scope.split(/[,\n]/).map(s => s.trim()).filter(Boolean);
        if (!paths.length) throw new Error('需要明确授权路径');
        message = `建立初始任务图 · 授权路径 ${paths.join(' / ')} · Architect、Lead、Director`;
        args = ['design', '--if-revision', revision, ...paths.map(path => `--scope=${path}`)];
      } else {
        const check = await checkOptions();
        if (!check) return;
        const destination = await ui.select('交付范围', ['集成并验收', '集成并发布 Stable']);
        if (!destination) return;
        const release = destination.endsWith('Stable');
        message = `全项目 ${state.tasks.length} 项 · 并行 ${parallel} · ${destination} · 独立审查 ${reviewModel || '关闭'} · ${check.message}`;
        args = ['orchestrate', '--if-revision', revision, '--parallel', String(parallel), ...(reviewModel ? [`--review-model=${reviewModel}`] : []), ...(release ? ['--release'] : []), ...check.args];
      }
      if (await ui.confirm(`确认启动 · r${revision}`, plain(`${message} · ${model}`))) {
        control.start(args, model);
        notice = '启动请求已提交 · 查看任务与事件确认结果';
      }
    }
  }
  async function delivery(id: string) {
    if (id === 'integration' && !state.integration) return change('登记基线', '使用当前 Git HEAD 作为集成基线', 'baseline');
    if (id === 'release') return checkCandidate('验收并发布 Stable', 'release');
    if (id === 'integration' || id === 'stable') {
      const commit = state[id];
      if (!commit) throw new Error('尚无 Stable 可导出');
      const title = id === 'integration' ? '导出 Integration' : '导出 Stable';
      const path = await ui.input(`${title} 到项目外的新目录`);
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
    const choice = await ui.custom<{ key: string; id: string; visible: Decision[] } | undefined>((host, theme, _, done) => {
      let closed = false, busy = false, visible: Decision[] = [];
      async function refresh() {
        if (busy || closed) return;
        busy = true;
        try {
          const update = await cli<Snapshot>('panel', '--since', String(state.revision));
          if (!closed && update.tasks) state = update;
        } catch (error) {
          if (!closed) { failure = true; notice = String(error); }
        } finally {
          busy = false;
          if (!closed) host.requestRender();
        }
      }
      const timer = setInterval(refresh, 2000);
      function dispose() { closed = true; clearInterval(timer); }
      return {
        dispose,
        render(width) {
          const height = Math.max(10, host.size().rows - 3);
          const list = rows();
          const index = Math.max(0, list.findIndex(row => row.id === focus[page]));
          const selected = list[index];
          focus[page] = selected?.id ?? '';
          const unread = state.decisions.filter(item => !item.decision.seen).length;
          const waiting = state.decisions.filter(item => !item.decision.approved_by).length;
          const integrated = state.tasks.filter(t => t.next === 'integrated').length;
          const tab = ['1 任务', `2 决定 ${unread} 未阅`, '3 调度', '4 交付'];
          const accent = (v: string) => theme.fg('accent', theme.bold(v));
          const dim = (v: string) => theme.fg('muted', v);
          const line = dim('─'.repeat(Math.max(1, width - 2)));
          const output = [
            ` ${accent('ONP')}  ${theme.bold('工程控制面板')}  ${dim(`r${state.revision}`)}  ${control.running() ? theme.fg('success', '编排中') : ''}  ${waiting ? theme.fg('warning', `${waiting} 待批准`) : ''}`,
            ` ${plain(state.goal)}`,
            ` 集成 ${integrated}/${state.tasks.length}   运行 ${state.running}/${state.concurrency}   已用 ${duration(state.spent_ms)}   预留 ${duration(state.reserved_ms)}   预算 ${state.budget_ms === null ? '不限' : duration(state.budget_ms)}`,
            ` ${tab.map((name, i) => i === page ? theme.inverse(` ${name} `) : dim(name)).join('    ')}`,
            line,
          ];
          const space = Math.max(2, height - output.length - 4);
          const size = Math.min(Math.max(1, list.length), Math.max(1, Math.floor(space * .53)));
          const first = Math.max(0, Math.min(index - Math.floor(size / 2), list.length - size));
          visible = page === 1 ? state.decisions.slice(first, first + size) : [];
          if (!selected) output.push(dim(page === 0 ? '  尚无任务 · 按 3 进入调度' : '  没有未阅或待批准的决定'));
          for (const [i, row] of list.slice(first, first + size).entries()) {
            const label = plain(row.label);
            output.push(i + first === index ? accent(` › ${label}`) : `   ${label}`);
          }
          const details = selected?.details.flatMap(s => wrap(s, Math.max(12, width - 5))) ?? [];
          const room = space - size;
          scroll = Math.max(0, Math.min(scroll, details.length - room));
          output.push(dim(` ── ${list.length ? `${index + 1}/${list.length}` : '0'}  ${details.length > room ? ' [ ] 滚动详情' : ''}`));
          for (const part of details.slice(scroll, scroll + room)) output.push(`  ${part}`);
          while (output.length < height - 3) output.push('');
          const hints = ['c 接管  h 交还  p 暂停  u 恢复  n 补充  v 验收或合并', 'm 已阅  b 本页已阅  a 批准', 'Enter 选择或预览  ·  仅确认后派发', 'Enter 核查、发布或导出所选版本'];
          output.push(notice ? theme.fg(failure ? 'error' : 'success', ` ${plain(notice)}`) : line, ` ${hints[page]}`, dim(' 1–4 切页   ↑↓ 选择   Enter 操作   r 刷新   q 关闭'));
          return output;
        },
        handleInput(data) {
          if (closed) return;
          if (['q', '\x1b', '\x03'].includes(data)) { dispose(); done(undefined); return; }
          const key = data === '\r' || data === '\n' ? 'enter' : data;
          if (key === 'r') { notice = ''; failure = false; void refresh(); return; }
          if (/^[1-4]$/.test(key)) { page = Number(key) - 1; scroll = 0; }
          else if (['\t', '\x1b[C', '\x1b[D'].includes(key)) { page = (page + (key === '\x1b[D' ? 3 : 1)) % 4; scroll = 0; }
          else if (['k', 'j', '\x1b[A', '\x1b[B'].includes(key)) {
            const list = rows();
            const delta = key === 'k' || key === '\x1b[A' ? -1 : 1;
            const i = list.findIndex(row => row.id === focus[page]);
            focus[page] = list[Math.max(0, Math.min(list.length - 1, i + delta))]?.id ?? '';
            scroll = 0;
          } else if (key === '[' || key === ']') scroll += key === '[' ? -1 : 1;
          else if (focus[page] && (key === 'enter' || (page === 0 && /^[chpunv]$/.test(key)) || (page === 1 && /^[mab]$/.test(key)))) {
            dispose(); done({ key, id: focus[page], visible }); return;
          } else return;
          notice = ''; failure = false;
          host.requestRender();
        },
      };
    }, { overlay: true, fullscreen: true });
    if (!choice) return;
    notice = ''; failure = false;
    try {
      const { id, key } = choice;
      if (page === 0) await actTask(state.tasks.find(t => t.id === id)!, key);
      if (page === 1) await actDecision(state.decisions.find(d => d.id === id)!, key, choice.visible);
      if (page === 2) await schedule(id);
      if (page === 3) await delivery(id);
    } catch (error) {
      notice = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' && error.stderr.trim()
        ? error.stderr.trim().split('\n').at(-1)! : String(error);
      failure = true;
    }
    state = await cli('panel');
  }
}
