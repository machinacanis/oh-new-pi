import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const run = promisify(execFile);
const inspect = new Set(['read', 'grep', 'glob']);
const authorization = new Set(['init', 'map', 'design', 'dispatch', 'lead-review']);

// Native readers understand URLs and virtual stores as well as files. Only local
// workspace paths are part of the managed tool surface.
function local(cwd: string, path: unknown, tool: string) {
  if (path === undefined) return tool !== 'read';
  if (typeof path !== 'string' || !path || /[\0\r\n~\\]|:\/\/|^\w+:\/|^!/.test(path)) return false;
  return path.split(';').every(part => {
    if (tool === 'read') part = part.replace(/:(?:raw|[0-9+,\-]+)(?::(?:raw|[0-9+,\-]+))*$/, '');
    if (!part || part.includes(':') || part.split('/').some(s => ['..', '.git', '.omp'].includes(s))) return false;
    const base = part.split(/[*?{[]/, 1)[0];
    const target = resolve(cwd, base.length < part.length ? base.slice(0, base.lastIndexOf('/') + 1) : part);
    try {
      const rel = relative(realpathSync(cwd), realpathSync(target));
      return !isAbsolute(rel) && !rel.split(sep).some(s => ['..', '.git', '.omp'].includes(s));
    } catch { return false; }
  });
}

export function gate(pi: ExtensionAPI, binary: string) {
  const consulting = !!process.env.ONP_REPLY;
  const denied = { block: true, reason: 'ONP: unavailable outside the authorized graph operation.' };
  // Managed jobs are registered by the trusted Hub. The model has no task tool.
  if (consulting || process.env.ONP_WORKER) pi.on('before_subagent_spawn', () => denied);
  pi.on('tool_call', ({ toolName, input }, ctx) => {
    if (ctx.agent.kind !== 'main') return denied;
    if (toolName === 'onp' && !consulting) return;
    if (process.env.ONP_WORKER) return denied;
    if (inspect.has(toolName) && local(ctx.cwd, (input as { path?: unknown }).path, toolName)) return;
    return denied;
  });
  if (consulting) return;
  const type = pi.arktype;
  const change = type({ path: 'string', content: 'string', 'find?': 'string', 'remove?': 'boolean' });
  const parameters = type({ args: 'string[]', 'input?': 'string', 'files?': change.array() });
  pi.registerTool<typeof parameters>({
    name: 'onp', label: 'ONP', loadMode: 'essential', parameters,
    description: 'ONP argv without shell or executable. Worker: args:["route"] for graph evidence and results, ["route","--path",file,"--line","1"] for a scoped excerpt. Also handoff, finding, checkpoint, context, updates. Worker only: files:[{path,content,find?}] within assigned scope; find replaces one exact match, omit to write, remove:true with empty content deletes. args:[] edits only. Director can propose init/map (input: JSON string), design or dispatch for operator confirmation. No test, shell, approval or release.',
    async execute(_id, { args, input, files }, signal, _update, ctx) {
      if (ctx.agent.kind !== 'main' || input !== undefined && files !== undefined) throw Error('Invalid ONP request');
      const op = args[0] === '--at-revision' ? args[2] : args[0];
      const flags = ['agent'];
      if (authorization.has(op)) {
        if (process.env.ONP_ROLE !== 'director' || ctx.mode !== 'tui' || !ctx.hasUI || files ||
            !await ctx.ui.confirm('授权本次 ONP 操作？', JSON.stringify({ args, input }).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))) {
          throw Error('Operator authorization required');
        }
        flags.push('--confirmed');
      }
      if (files) flags.push('--changes');
      const proc = run(binary, [...flags, '--', ...args], { cwd: ctx.cwd, signal, maxBuffer: 4 * 1024 * 1024 });
      proc.child.stdin?.on('error', () => {});
      proc.child.stdin?.end(files ? JSON.stringify(files) : input);
      const { stdout } = await proc;
      return { content: [{ type: 'text', text: stdout.trimEnd() }], details: {} };
    },
  });
}
