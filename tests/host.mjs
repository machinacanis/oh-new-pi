import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, watch, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep an isolated official OMP session alive for tests that invoke the internal CLI.
export async function startHost(binary, env, models = ['local']) {
  const root = env.HOME;
  env.XDG_CONFIG_HOME = join(root, '.config');
  const agentDir = join(root, 'test-host');
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'models.yml'), `providers:
  lab:
    baseUrl: http://127.0.0.1:1/v1
    api: openai-completions
    apiKey: local-test
    models:
${models.map(id => `      - {id: ${id}, name: ${id}, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}`).join('\n')}
`);
  const proc = spawn(binary, ['run', '--', '--mode', 'rpc', '--offline', '--no-session', '--model', 'lab/' + models[0],
    '--no-extensions', '--no-title', '--no-prewalk', '--no-context-files', '--no-rules', '--no-skills',
    '--no-lsp', '--only-mcp=onp-none'], { cwd: root, env: { ...env, OMP_SKIP_SETUP: '1',
      PI_CODING_AGENT_DIR: agentDir, OMP_DAEMON_DIR: join(root, 'test-host-daemon'), OMP_DAEMON_IDLE_GRACE_MS: '500' } });
  let errors = '';
  proc.stderr.on('data', chunk => { errors += chunk; });
  const exited = once(proc, 'exit');
  const timer = setTimeout(() => proc.stdin.end(), 15000);
  try {
    for await (const line of createInterface({ input: proc.stdout })) {
      if (JSON.parse(line).type !== 'ready') continue;
      const run = /onp run (\d+-\d+)/.exec(errors);
      if (!run) throw new Error(errors);
      const dir = join(env.XDG_STATE_HOME, 'onp/runs', run[1]);
      env.ONP_EVENTS = join(dir, 'events.jsonl');
      // RPC readiness and extension session_start are separate host events.
      const ready = () => existsSync(join(dir, 'routes.json')) && existsSync(join(dir, 'hub.path'));
      if (!ready()) {
        const watcher = watch(dir);
        const signal = AbortSignal.timeout(5000);
        try {
          while (!ready()) await once(watcher, 'change', { signal });
        } catch (error) {
          throw new Error(`Host did not publish model routes and Agent Hub: ${errors}`, { cause: error });
        } finally { watcher.close(); }
      }
      // Registered managed roles also emit native progress frames to this host.
      proc.stdout.resume();
      return async () => { proc.stdin.end(); await exited; };
    }
    throw new Error(`OMP exited before ready: ${errors}`);
  } catch (error) {
    proc.stdin.end();
    throw error;
  } finally { clearTimeout(timer); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const stop = await startHost(process.argv[2], process.env);
  console.log(process.env.ONP_EVENTS);
  process.stdin.resume();
  await once(process.stdin, 'end');
  await stop();
}
