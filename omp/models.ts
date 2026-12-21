import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const roles = ['worker', 'architect', 'lead', 'director', 'reviewer'] as const;
type Role = typeof roles[number];
const names: Record<Role, string> = {
  worker: 'Worker', architect: 'Architect', lead: 'Lead', director: 'Director', reviewer: 'Reviewer',
};
type NativeModel = NonNullable<ExtensionContext['model']>;
type Effort = 'off' | 'auto' | `${NonNullable<NativeModel['thinking']>['efforts'][number]}`;
type Candidate = { id: string; effort?: Effort; note?: string; hint?: string; directorHint?: string };
const route = (m: Candidate) => m.effort ? `${m.id}:${m.effort}` : m.id;
const annotations = [
  { key: 'note', label: '私人批注', prompt: '私人批注 · 仅保存在本机' },
  { key: 'hint', label: 'Lead 提示', prompt: '共享提示 · 本机各项目的 Lead 可在选择 Worker 时参考' },
  { key: 'directorHint', label: 'Director 提示', prompt: '共享提示 · 本机各项目的 Director 可在选择 Lead 时参考' },
] as const;
type Tier = { name: string; models: Candidate[] };
type Policy = { tiers: Tier[]; roles: Partial<Record<Role, string>> };
const modelId = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
const cleanName = /^[^\p{Cc}\p{Cf}\s/]+$/u;
const validId = /^[^/\s\p{Cc}\p{Cf}]+\/[^\s\p{Cc}\p{Cf}]+$/u;

function readLocal(name: string) {
  try { return readFileSync(join(process.env.ONP_MODEL_DIR!, name), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function writeLocal(path: string, body: string) {
  const temp = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temp, body, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

function load(raw: string | undefined): Policy {
  const policy: Policy = raw === undefined ? { tiers: [], roles: {} } : JSON.parse(raw);
  // Import pre-tier choices once, without editing the user's files on session startup.
  if (raw === undefined) for (const role of roles) {
    const id = readLocal(role)?.trim();
    if (!id) continue;
    policy.tiers.push({ name: names[role], models: [{ id }] });
    policy.roles[role] = names[role];
  }
  const labels = new Set<string>();
  for (const tier of policy.tiers) {
    if (!cleanName.test(tier.name) || tier.name === 'reset' || labels.has(tier.name)) throw new Error('模型等级名无效或重复');
    labels.add(tier.name);
    const ids = new Set<string>();
    for (const item of tier.models) {
      if (typeof item.id !== 'string' || !validId.test(item.id) || ids.has(route(item)) ||
        (item.effort !== undefined && (typeof item.effort !== 'string' || !/^[a-z]+$/.test(item.effort))) ||
        [item.note, item.hint, item.directorHint].some(text => text !== undefined &&
        (typeof text !== 'string' || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text)))) throw new Error(`请检查 ${tier.name} 的候选模型与批注`);
      ids.add(route(item));
    }
  }
  for (const [role, tier] of Object.entries(policy.roles)) {
    if (!roles.some(r => r === role) || !labels.has(tier)) throw new Error(`未知的角色等级 ${role} / ${tier}`);
  }
  return policy;
}

// Both the OMP bridge and in-session CLI use this resolution. Never forward private notes.
let published: string | undefined;
export function syncModels(ctx: ExtensionContext, policy = load(readLocal('policy.json'))) {
  const catalog = ctx.models.list();
  const available = new Set(catalog.map(modelId));
  const current = ctx.model && modelId(ctx.model);
  // OMP clamps unsupported levels. Only publish exact native choices; literal catalog IDs win collisions.
  const efforts: Record<string, readonly Effort[]> = Object.create(null);
  for (const model of catalog) {
    if (!model.reasoning || !model.thinking) continue;
    const id = modelId(model);
    const { efforts: levels, requiresEffort, suppressWhenOff } = model.thinking;
    const choices: Effort[] = requiresEffort && !suppressWhenOff ? [...levels, 'auto'] : ['off', ...levels, 'auto'];
    efforts[id] = choices.filter(level => !available.has(`${id}:${level}`));
  }
  function usable(m: Candidate) {
    return m.effort ? !!efforts[m.id]?.includes(m.effort) : available.has(m.id);
  }
  function supports(id: string) {
    if (available.has(id)) return true;
    const colon = id.lastIndexOf(':');
    return colon > 0 && efforts[id.slice(0, colon)]?.some(level => level === id.slice(colon + 1));
  }
  const picks = new Map(policy.tiers.map(t => {
    const first = t.models.find(usable);
    return [t.name, first && route(first)] as const;
  }));
  const routes: Partial<Record<Role, string | null>> = {};
  for (const role of roles) {
    const name = policy.roles[role];
    if (name) routes[role] = picks.get(name) ?? null;
  }
  function candidates(role: 'worker' | 'lead') {
    const tier = policy.tiers.find(t => t.name === policy.roles[role]);
    return tier?.models.filter(usable).map(m => ({
      id: route(m), hint: role === 'worker' ? m.hint : m.directorHint,
    }));
  }
  const workerCandidates = candidates('worker');
  const leadCandidates = process.env.ONP_ROLE === 'director' ? candidates('lead') : undefined;
  const body = JSON.stringify({ current, routes, workerCandidates, leadCandidates, available: [...available], efforts });
  if (body !== published) {
    writeLocal(join(dirname(process.env.ONP_EVENTS!), 'routes.json'), body);
    published = body;
  }
  return { policy, catalog, available, efforts, usable, supports, current, picks, routes };
}

export type Launch = { args: string[]; summary: string };
export function resolveLaunch(ctx: ExtensionContext, args: string[]): Launch {
  const { current, supports, routes, policy } = syncModels(ctx);
  const end = args.indexOf('--');
  const flags = args.slice(0, end < 0 ? args.length : end);
  const descriptions: string[] = [];
  function resolve(role: Role) {
    const flag = role === 'worker' ? '--model=' : `--${role === 'reviewer' ? 'review' : role}-model=`;
    const explicit = flags.find(v => v.startsWith(flag));
    const model = explicit ? explicit.slice(flag.length) : policy.roles[role] || role === 'reviewer' ? routes[role] : current;
    if (role === 'reviewer' && model === undefined) {
      descriptions.push('Reviewer · 关闭');
      return;
    }
    const tier = explicit ? '本次指定' : policy.roles[role] ?? '跟随 OMP';
    // Rust resolves each domain or task separately. A direct Lead needs no Worker tier.
    const perAssignment = !explicit && (role === 'worker' || role === 'lead');
    const usable = model && supports(model);
    if (!usable && !perAssignment) throw new Error(`${names[role]} · ${tier} 没有可用模型，请检查 /onp model`);
    if (usable && !explicit && !perAssignment) flags.push(flag + model);
    descriptions.push(`${names[role]}${perAssignment ? ' 默认' : ''} · ${tier} → ${usable ? model : '无可用候选'}`);
  }
  if (args[0] === 'design' || flags.includes('--design')) {
    resolve('architect');
    resolve('lead');
    resolve('director');
  }
  if (args[0] !== 'design') resolve('worker');
  if (args[0] === 'orchestrate') resolve('reviewer');
  return { args: end < 0 ? flags : [...flags, ...args.slice(end)], summary: descriptions.join('\n') };
}

export async function configureModels(ctx: ExtensionContext, args: string) {
  const ui = ctx.ui;
  let raw = readLocal('policy.json');
  const policy = load(raw);
  const { tiers } = policy;
  let view = syncModels(ctx, policy);
  const linked = (tier: Tier) => roles.filter(r => policy.roles[r] === tier.name).map(r => names[r]).join('、');
  function save() {
    const body = JSON.stringify(policy, null, 2) + '\n';
    load(body);
    if (readLocal('policy.json') !== raw) throw new Error('配置已在其他会话更改，请重新打开 /onp model');
    mkdirSync(process.env.ONP_MODEL_DIR!, { recursive: true, mode: 0o700 });
    writeLocal(join(process.env.ONP_MODEL_DIR!, 'policy.json'), body);
    raw = body;
    view = syncModels(ctx, policy);
  }
  function roleRow(role: Role) {
    const tier = policy.roles[role];
    const selected = tier ? view.routes[role] : view.current;
    const description = tier ? `${tier} → ${selected ?? '无可用候选'}` : role === 'reviewer' ? '关闭独立审查' : `跟随 OMP · ${selected ?? '未选择'}`;
    return { label: names[role], description };
  }
  function tierRow(t: Tier) {
    return { label: `等级 · ${t.name}`, description: `${t.models.length} 个候选 · ${view.picks.get(t.name) ?? '无可用候选'} · ${linked(t) || '未分配'}` };
  }
  function remaining(t: Tier, id: string) {
    const used = new Set(t.models.filter(m => m.id === id).map(m => m.effort));
    return [undefined, ...(view.efforts[id] ?? [])].filter(level => !used.has(level));
  }
  async function chooseEffort(t: Tier, id: string): Promise<Candidate | undefined> {
    if (!view.efforts[id]?.length) return { id };
    const levels = remaining(t, id);
    const labels: string[] = levels.map(level => level ?? '跟随 OMP');
    const pick = await ui.select(`推理强度 · ${id}`, labels);
    if (!pick) return;
    return { id, effort: levels[labels.indexOf(pick)] };
  }
  async function add(t: Tier) {
    const used = new Set(t.models.map(m => m.id));
    const items = view.catalog.filter(m => !used.has(modelId(m)) || remaining(t, modelId(m)).length).map(m => ({
      label: modelId(m), value: modelId(m), description: `${m.name} · ${m.contextWindow} tokens`,
    }));
    if (!items.length) { ui.notify('OMP 没有更多可添加的模型', 'info'); return; }
    const title = `添加候选 · ${t.name}`;
    const id = ui.searchSelect ? await ui.searchSelect<string>(title, {
      placeholder: '搜索提供商或模型', noun: '模型', debounceMs: 0,
      async search(query) {
        const terms = query.toLowerCase().split(/\s+/);
        return { items: items.filter(m => terms.every(term => `${m.label} ${m.description}`.toLowerCase().includes(term))) };
      },
    }) : await ui.select(title, items);
    if (!id) return;
    const candidate = await chooseEffort(t, id);
    if (!candidate) return;
    t.models.push(candidate);
    return true;
  }
  async function create() {
    const name = (await ui.input('新建等级 · 名称', '常规'))?.trim();
    if (!name) return;
    if (!cleanName.test(name) || name === 'reset' || tiers.some(t => t.name === name)) throw new Error('等级名称重复或无效，请勿使用空格、斜线或 reset');
    const tier: Tier = { name, models: [] };
    if (!await add(tier)) return;
    tiers.push(tier);
    return tier;
  }
  async function editTier(t: Tier) {
    let cursor = 0;
    for (;;) {
      const rows = t.models.map(m => ({ label: route(m), description: [
        view.picks.get(t.name) === route(m) ? '当前首选' : view.usable(m) ? '候选' : '不可用',
        m.note && `私人：${m.note}`, m.hint && `Lead：${m.hint}`, m.directorHint && `Director：${m.directorHint}`,
      ].filter(Boolean).join(' · ') }));
      const users = linked(t);
      const pick = await ui.select(`等级 · ${t.name}\n默认选首个可用模型，Director 按领域选 Lead，Lead 按任务选 Worker   ${users || '未分配'}`, [
        ...rows, '添加候选', '分配给角色', '删除等级',
      ], { initialIndex: cursor });
      if (!pick) return;
      if (pick === '添加候选') {
        if (!await add(t)) continue;
        cursor = t.models.length - 1;
      } else if (pick === '分配给角色') {
        const label = await ui.select(`分配等级 · ${t.name}`, roles.map(roleRow));
        const role = roles.find(r => names[r] === label);
        if (!role) continue;
        policy.roles[role] = t.name;
      } else if (pick === '删除等级') {
        if (users) { ui.notify(`请先解除 ${users} 的等级分配`, 'warning'); continue; }
        if (!await ui.confirm('删除等级', t.name)) continue;
        tiers.splice(tiers.indexOf(t), 1);
        save();
        return;
      } else {
        cursor = rows.findIndex(row => row.label === pick);
        const m = t.models[cursor];
        const details = annotations.map(({ key, label }) => `${label} · ${m[key] || (key === 'note' ? '无' : '未共享')}`);
        const action = await ui.select([route(m), ...details].join('\n'), [
          ...annotations.flatMap(({ key, label }) => {
            const suffix = key === 'note' ? label : ` ${label}`;
            return m[key] ? ['编辑' + suffix, '清除' + suffix] : ['编辑' + suffix];
          }),
          ...(cursor ? ['上移'] : []), ...(cursor + 1 < rows.length ? ['下移'] : []),
          ...(view.available.has(m.id) && remaining(t, m.id).length ? ['更改推理强度'] : []), '移除候选',
        ]);
        if (!action) continue;
        const field = annotations.find(({ label }) => action.endsWith(label));
        if (field) {
          if (action.startsWith('清除')) delete m[field.key];
          else {
            const text = await ui.input(field.prompt, m[field.key]);
            if (!text?.trim()) continue;
            m[field.key] = text;
          }
        } else if (action === '更改推理强度') {
          const candidate = await chooseEffort(t, m.id);
          if (!candidate) continue;
          if (annotations.some(({ key }) => m[key]) &&
            !await ui.confirm('更改推理强度并保留批注与提示', `${route(m)} → ${route(candidate)}`)) continue;
          m.effort = candidate.effort;
        } else if (action === '移除候选') {
          if (!await ui.confirm('移除候选', `${t.name} · ${route(m)}`)) continue;
          t.models.splice(cursor, 1);
          cursor = Math.max(0, cursor - 1);
        } else {
          t.models.splice(cursor, 1);
          cursor += action === '上移' ? -1 : 1;
          t.models.splice(cursor, 0, m);
        }
      }
      save();
    }
  }
  async function assign(role: Role, value?: string) {
    if (!value) {
      const rows = tiers.map(tierRow);
      const pick = await ui.select(`选择等级 · ${names[role]}`, [...rows, '新建等级', role === 'reviewer' ? '关闭独立审查' : '跟随当前 OMP 模型'],
        { initialIndex: Math.max(0, tiers.findIndex(t => t.name === policy.roles[role])) });
      if (!pick) return;
      if (pick === '新建等级') {
        const created = await create();
        if (!created) return;
        value = created.name;
      } else value = tiers[rows.findIndex(t => t.label === pick)]?.name ?? 'reset';
    }
    if (value === 'reset') delete policy.roles[role];
    else if (tiers.some(t => t.name === value)) policy.roles[role] = value;
    else throw new Error(`没有等级 ${value}，请在 /onp model 中创建`);
    save();
    ui.notify(`${names[role]} · ${roleRow(role).description}`, 'info');
  }
  const [name, value, ...extra] = args.trim().split(/\s+/);
  const role = roles.find(r => r === name);
  if ((name && !role) || extra.length) throw new Error(`用法 /onp model [${roles.join('|')}] [等级名|reset]`);
  if (role && value) return assign(role, value);
  if (ctx.mode !== 'tui') {
    ui.notify((role ? [role] : roles).map(roleRow).map(r => `${r.label}  ${r.description}`).join('\n'), 'info');
    return;
  }
  if (role) return assign(role);
  let cursor = 0;
  for (;;) {
    const rows = tiers.map(tierRow);
    const choice = await ui.select('ONP · 模型等级', [...rows, '新建等级', '角色分配'], { initialIndex: cursor });
    if (!choice) return;
    if (choice === '角色分配') {
      const label = await ui.select('角色分配 · 本机默认值', roles.map(roleRow));
      const target = roles.find(r => names[r] === label);
      if (target) await assign(target);
    } else {
      const tier = choice === '新建等级' ? await create() : tiers[rows.findIndex(r => r.label === choice)];
      if (!tier) continue;
      if (choice === '新建等级') save();
      await editTier(tier);
      cursor = Math.max(0, tiers.indexOf(tier));
    }
  }
}
