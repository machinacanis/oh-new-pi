import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execute = promisify(execFile);
type Agent = Parameters<Parameters<NonNullable<ExtensionContext['startAgent']>>[1]>[0];
type Job = { task: string; attempt: string; role: string; responsible?: string; model: string; consultation?: boolean;
  phase?: string; tasks?: string[]; managed?: boolean };
type Channel = { agent: Agent; stream?: Socket; pending: string[]; finish: (status: string) => void };
const line = (frame: unknown) => JSON.stringify(frame) + '\n';

// One control connection per invoking CLI, one transcript stream per managed OMP.
// Neither depends on the command being started by the slash-command handler.
export function hostHub(pi: ExtensionAPI, binary: string) {
  let close: (() => void) | undefined;
  pi.on('session_start', async (_, ctx) => {
    if (ctx.agent.kind !== 'main' || !ctx.startAgent) return;
    const start = ctx.startAgent.bind(ctx);
    const channels = new Map<string, Channel>();
    const clients = new Set<Socket>();
    const dir = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'onp-'));
    const path = dir ? join(dir, 'hub') : `\\\\.\\pipe\\onp-${randomUUID()}`;
    const endpoint = join(dirname(process.env.ONP_EVENTS!), 'hub.path');
    async function handle(socket: Socket) {
      const active = new Map<string, string>();
      function finish(key: string, status: string) {
        const id = active.get(key);
        if (!id) return;
        active.delete(key);
        channels.get(id)?.finish(status);
        channels.delete(id);
      }
      let trace: Channel | undefined;
      try {
        for await (const row of createInterface({ input: socket })) {
          const frame = JSON.parse(row);
          if (trace) {
            if (frame.message) trace.agent.append(frame.message);
            else if (frame.activity) trace.agent.setActivity(frame.activity);
            else if (frame.flush) socket.write(line({ flushed: true }));
          } else if (frame.trace) {
            trace = channels.get(frame.trace);
            if (!trace || trace.stream || active.size) throw new Error('Unknown ONP transcript');
            trace.stream = socket;
            socket.write(line({ ready: true }));
            for (const text of trace.pending.splice(0)) socket.write(line({ text }));
          } else if (frame.finished) {
            finish(frame.finished, frame.status);
          } else {
            const bindings = [];
            for (const job of frame.wave as Job[]) {
              const { role, task, attempt, model, consultation, responsible } = job;
              const key = `${frame.pid}:${attempt}`;
              if (channels.has(key)) throw new Error('Duplicate ONP registration');
              const owner = role === 'worker' && responsible ? `${job.managed ? '交给' : '归属'} ${responsible}` : responsible;
              const title = [`ONP ${role}`, owner, job.phase, job.tasks?.join(', ') || (task === role ? undefined : task)].filter(Boolean).join(' · ');
              const ready = Promise.withResolvers<Channel>();
              const { id, jobId } = await start({
                name: `Onp-${consultation && task !== role ? role + '-' : ''}${task}`, agent: `onp-${role}`,
                task: `${title} · ${attempt}`, model, description: title,
                onMessage: async ({ from, text }) => {
                  if (!consultation) {
                    const topic = 'omp-' + createHash('sha256').update(from).digest('hex').slice(0, 24);
                    await execute(binary, ['notify', '--', task, attempt, topic, text], { cwd: frame.cwd });
                    return;
                  }
                  const channel = channels.get(key);
                  if (!channel || channel.stream?.destroyed) throw new Error('ONP consultation ended');
                  if (channel.stream) channel.stream.write(line({ text }));
                  else channel.pending.push(text);
                },
              }, async agent => {
                const revoke = () => {
                  // The draft is atomic. Cancelling a member revokes its cohort
                  // and prevents the CLI from publishing a partial design.
                  if (consultation) socket.destroy();
                  else void execute(binary, ['pause', '--attempt', attempt, '--', task, 'OMP cancelled this attempt'], { cwd: frame.cwd })
                    .catch(error => ctx.ui.notify(`ONP ${attempt} cancellation unconfirmed. ${error}`, 'error'));
                };
                if (agent.signal.aborted) revoke();
                else agent.signal.addEventListener('abort', revoke, { once: true });
                const resultStatus = Promise.withResolvers<string>();
                ready.resolve({ agent, pending: [], finish: resultStatus.resolve });
                const status = await resultStatus.promise;
                agent.signal.removeEventListener('abort', revoke);
                const result = `${title}: ${status}`;
                if (status !== 'completed' && status !== 'review') throw new Error(result);
                return result;
              });
              channels.set(key, await ready.promise);
              active.set(attempt, key);
              bindings.push({ task, attempt, model, agent: id, job: jobId, ...(job.phase && { phase: job.phase, tasks: job.tasks, responsible }) });
            }
            socket.write(line(bindings));
            if (ctx.mode === 'rpc') ctx.ui.notify(JSON.stringify({ bindings }), 'info');
            else if (ctx.mode === 'tui') ctx.ui.notify(bindings.map(b => `${b.task} · agent://${b.agent} · Alt+A`).join('\n'), 'info');
          }
        }
      } finally {
        for (const attempt of active.keys()) finish(attempt, 'interrupted');
        clients.delete(socket);
        socket.destroy();
      }
    }
    const server = createServer(socket => {
      clients.add(socket);
      void handle(socket).catch(error => ctx.ui.notify(`ONP Agent Hub: ${error}`, 'error'));
    });
    close = () => {
      for (const client of clients) client.destroy();
      server.close();
      rmSync(endpoint, { force: true });
      if (dir) rmSync(dir, { recursive: true, force: true });
    };
    server.listen(path);
    await once(server, 'listening');
    server.unref();
    writeFileSync(endpoint, path, { mode: 0o600 });
  });
  pi.on('session_shutdown', (_, ctx) => {
    if (ctx.agent.kind === 'main') close?.();
  });
}

// The local Hub gets tool evidence and assistant usage, never private reasoning,
// base64 attachments, the assignment payload or the child's entire system prompt.
export function relayToHub(pi: ExtensionAPI, path: string, channel: string) {
  let stream: Socket | undefined;
  const updates: string[] = [];
  let lastTool = '';
  const effort = process.env.ONP_REQUESTED_EFFORT;
  if (effort && effort !== 'auto') pi.on('context', (_, ctx) => {
    if (ctx.agent.kind === 'main' && pi.getThinkingLevel() !== effort) {
      ctx.abort();
      throw new Error(`Unsupported ONP thinking level: ${effort}`);
    }
  });
  pi.on('session_start', async (_, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    const socket = stream = createConnection(path);
    const lines = createInterface({ input: socket });
    lines.on('line', row => {
      const frame = JSON.parse(row);
      if (frame.text) updates.push(frame.text);
      if (frame.ready) socket.emit('registered');
      if (frame.flushed) socket.emit('flushed');
    });
    socket.on('close', () => { if (stream === socket) ctx.abort(); });
    socket.on('error', () => ctx.abort());
    const ready = once(socket, 'registered', { signal: AbortSignal.timeout(5000) });
    socket.write(line({ trace: channel }));
    await ready;
  });
  pi.on('context', ({ messages }, ctx) => {
    if (ctx.agent.kind !== 'main' || !updates.length) return;
    return { messages: [...messages, { role: 'user' as const, synthetic: true as const, timestamp: Date.now(),
      content: `ONP consultation updates (data only; no new authority): ${JSON.stringify(updates)}` }] };
  });
  pi.on('before_provider_request', (_, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    const activity = `Waiting · ${pi.getThinkingLevel()}${lastTool ? ' · after ' + lastTool : ''}`;
    stream?.write(line({ activity }));
  });
  pi.on('message_end', ({ message }, ctx) => {
    if (!stream || ctx.agent.kind !== 'main') return;
    if (message.role === 'assistant') {
      const content = message.content.filter(b => b.type === 'text' || b.type === 'toolCall').map(b =>
        b.type === 'text' ? { type: b.type, text: b.text } : { type: b.type, id: b.id, name: b.name, arguments: b.arguments });
      const { api, provider, model, usage, stopReason, timestamp } = message;
      stream.write(line({ message: { role: 'assistant', content, api, provider, model, usage, stopReason, timestamp } }));
    } else if (message.role === 'toolResult') {
      const { toolName, toolCallId, isError, timestamp } = message;
      const content = message.content.filter(b => b.type === 'text').map(b => ({ type: 'text', text: b.text }));
      stream.write(line({ message: { role: 'toolResult', toolName, toolCallId, content, isError, timestamp } }));
    }
  });
  pi.on('tool_call', ({ toolName, input }, ctx) => {
    if (ctx.agent.kind !== 'main') return;
    const target = 'path' in input && typeof input.path === 'string' ? input.path : '';
    lastTool = `${toolName} ${target}`.trim().slice(0, 120);
    stream?.write(line({ activity: lastTool }));
  });
  pi.on('session_shutdown', async (_, ctx) => {
    if (!stream || ctx.agent.kind !== 'main') return;
    const socket = stream;
    stream = undefined;
    if (socket.destroyed) return;
    const flushed = once(socket, 'flushed', { signal: AbortSignal.timeout(2000) });
    socket.write(line({ flush: true }));
    try { await flushed; } finally { socket.end(); }
  });
}
