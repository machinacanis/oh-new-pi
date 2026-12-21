import { startHost } from './host.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const goal = 'Publish a line in alpha and copy it to beta.';
const counterexample = 'Line 1 contains draft instead of approved';
const privateNote = 'worker-private-handoff';
const sharedHint = 'suitable for independent copy checks';
const directorHint = 'specialist in copy domain';
const names = { producer: 'Atlas', consumer: 'Delta', protected: 'Iris', cache: 'Fern', archive: 'Ash' };
const guide = { sources: ['protocol.txt v2'], practices: 'Preserve the approved line; revisit on protocol change',
  verify: 'grep -qx approved beta', troubleshoot: 'If v1 examples fail, check protocol.txt and ask Atlas' };
const choice = { model: 'lab/spare', reason: 'independent copy verification' };
const json = value => ({ content: JSON.stringify(value) });

async function fixture(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'onp-management-'));
  const cwd = join(root, 'repo');
  const env = { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: root, XDG_STATE_HOME: root,
    OMP_DAEMON_DIR: join(root, 'daemon'), OMP_DAEMON_IDLE_GRACE_MS: '500' };
  const config = join(root, '.config/onp/models');
  const parallel = scenario === 'parallel';
  const policyPath = join(config, 'policy.json');
  if (['stable', 'unavailable', 'wrong-tier', 'parallel', 'incremental', 'execution'].includes(scenario)) {
    mkdirSync(config, { recursive: true });
    const ids = ['architect', 'lead', 'director', 'loop', 'review'];
    writeFileSync(policyPath, JSON.stringify({
      tiers: ids.map(name => ({ name, models: [{ id: 'lab/retired' }, { id: 'lab/' + name, note: 'local-only-critique' },
        { id: 'lab/spare', hint: name === 'loop' ? sharedHint : undefined,
          directorHint: name === 'lead' ? directorHint : undefined }] })),
      roles: { architect: 'architect', lead: 'lead', director: 'director',
        worker: scenario === 'unavailable' ? 'review' : 'loop', reviewer: parallel ? undefined : 'review' },
    }));
  }
  const available = scenario === 'unavailable' ? ['loop'] : ['loop', 'spare', 'review', 'lead', 'director', 'architect'];
  let stopHost = await startHost(binary, env, available);
  const run = (file, ...args) => execFileSync(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  const cli = (...args) => JSON.parse(run(binary, ...args));
  // Consultations settle even when the proposal is rejected. Compare every durable
  // graph field separately from their revision and most recent outcome.
  function graphState() {
    const { revision, team, ...graph } = cli('graph','json');
    assert.equal(team.revision, revision);
    const { domains, conflicts, schema } = team;
    return { ...graph, conflicts, schema, domains:domains.map(({ last_consultation, ...row }) => row) };
  }
  const git = (...args) => run('git', ...args);
  const invoke = async (...args) => {
    const result = promisify(execFile)(binary, args, { cwd, env, timeout: 45000 });
    result.child.stdin.end();
    return JSON.parse((await result).stdout);
  };
  const restricted = (role, ...args) => execFileSync(binary, args, { cwd, env: { ...env, ONP_ROLE: role },
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 3000 });
  const requests = [];
  const reviews = [];
  const handbacks = [];
  const dispatches = [];
  const inspected = [];
  const guidance = 'private-dispatch-guidance';
  const advice = 'private-next-check';
  const chosen = { model: 'lab/spare', reason: 'specialist on left' };
  const workers = [];
  const leads = [];
  const recruitments = [];
  const posts = [];
  const calls = [];
  let phase = scenario;
  let receivedGoal = false;
  const onboarding = new Set();
  const bothReady = Promise.withResolvers();
  const conversation = {
    plan: `${goal} 先把范围梳理出来，不要找其他人。`,
    design: '请架构师和两边的负责人一起拆一下，只涉及 alpha 和 beta，先看分工。',
    approve: '用纯文本这个方案可以，就按这个定。先别开工。',
    integrate: '按刚才的分工都做完。独立审查，有问题每项可以返工一次。本地用仓库里的检查，先别发布。',
    release: '再跑一次相同的检查，通过就发布这个版本。',
  };
  const call = (args, files) => ({tool_calls:[{index:0,id:'managed_action',type:'function',
    function:{name:'onp',arguments:JSON.stringify({args,files})}}]});
  let proposal;
  async function speak(step) {
    const proc = promisify(execFile)(binary, ['run', '--', '--offline', '--no-session', '--no-extensions',
      '--no-title', '--no-prewalk', '--no-context-files', '--no-rules', '--no-skills', '--no-lsp',
      '--only-mcp=onp-none', '--model', 'lab/loop', '--tools', 'bash', '--thinking', 'off', '-p', conversation[step]],
      { cwd, env, timeout: 45000 });
    proc.child.stdin.end();
    const { stdout } = await proc;
    assert.match(stdout, /Operator action required/);
    assert.equal(cliRevision(), proposal.revision, 'noninteractive model must not grant its request');
    const trusted = promisify(execFile)(binary, proposal.args, { cwd, env, timeout: 45000 });
    trusted.child.stdin.end(proposal.input);
    await trusted;
    function cliRevision() { return step === 'plan' && !existsSync(join(cwd,'.omp/onp/project.json')) ? 0 : cli('status').revision; }
  }
  function respond(messages, model) {
    const prompt = messages.filter(m => m.role === 'user').flatMap(m =>
      typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n');
    // The loopback supplies the model's choices. All state, checks and worker runs are real.
    const event = prompt.match(/ONP_LEAD_(DISPATCH|HANDBACK) (.*)/);
    if (event) {
      const data = JSON.parse(event[2]);
      const { lead } = cli('team', '--domain', data.domain).domains[0];
      assert.equal(data.lead, lead.name);
      assert.equal(`lab/${model}`, lead.model);
      if (event[1] === 'DISPATCH') {
        dispatches.push(data.tasks.map(t => t.id));
        if (scenario === 'execution') {
          assert.ok(data.tasks.every(t => t.seconds > 0 && t.exclusions && t.division.lead.name === 'Atlas'));
          if (phase === 'omit') return json({ decisions: [] });
          return json({ decisions: data.tasks.map(({ id }) => ({ task:id,
            action: phase === 'stop' ? 'escalate' : 'delegate', reason: 'scope decision', guidance,
            choice: id === 'left' ? chosen : undefined })) });
        }
        return json({ decisions: data.tasks.map(({ id }) => ({ task: id, action: 'delegate',
          reason: 'Contained file change', guidance: 'Check the line against the acceptance criteria' })) });
      }
      const { task, candidate, handoff, phase: duty } = data;
      if (scenario === 'execution') {
        const active = cli('status').consultation;
        assert.equal(active.phase, duty);
        assert.deepEqual(active.tasks, [task]);
        assert.equal(cli('team', '--domain', data.domain).domains[0].duty, 'consulting');
        inspected.push([task, duty]);
        if (duty === 'blocked' || duty === 'budget') {
          if (duty === 'blocked') assert.equal(data.recent_domain_reports[0].task,'left');
          assert.equal(candidate, null);
          assert.equal(handoff, 'need-help');
          return json({ action: 'advise', summary: advice });
        }
        assert.equal(duty, 'handback');
        assert.equal(handoff, privateNote);
        assert.equal(run('git','show',`${candidate}:${task}`), 'approved\n');
        if (phase === 'revoke') cli('pause',task,'operator revocation');
        return json({ action:phase === 'invalid' ? 'advise' : phase === 'risk' ? 'escalate' : 'ready', summary:'private-domain-result' });
      }
      if (duty !== 'handback') {
        assert.ok(['blocked', 'budget'].includes(duty));
        return json({ action: 'escalate', summary: 'Director must resolve the interruption' });
      }
      assert.equal(handoff, privateNote);
      const read = messages.find(m => m.role === 'tool');
      if (!read) return { tool_calls: [{ index: 0, id: 'lead_read', type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: task }) } }] };
      const expected = run('git', 'show', `${candidate}:${task}`).trim();
      assert.match(expected, /^(draft|approved)$/);
      assert.ok(JSON.stringify(read).includes(expected), 'Lead must see the submitted file');
      handbacks.push([task, candidate]);
      return json({ action: 'ready', summary: 'Inspected the submitted line; send for independent review' });
    }
    if (scenario === 'pending') {
      const step = Object.keys(conversation).find(key => prompt.includes(conversation[key]));
      if (step) {
        const result = messages.find(m => m.role === 'tool');
        if (result) return { content: 'Operator action required' };
        const text = messages.flatMap(m => typeof m.content === 'string' ? m.content : m.content.map(p => p.text)).join('\n');
        const graph = { nodes: [{ id: 'publish', domain: 'producer', description: 'Publish the line', files: ['alpha'], uses: [] }] };
        if (step === 'plan') {
          assert.match(text, /No ONP project yet/);
          proposal = { args: ['init','--map','-','--',goal], input: JSON.stringify(graph), revision: 0 };
        } else {
          const brief = JSON.parse(text.match(/ONP brief \(project data[^\n]+\n(\{.*\})/)[1]);
          const { revision, focus } = brief;
          if (step === 'design') {
            assert.equal(focus.next, 'plan');
            proposal = { revision, args: ['design','--if-revision',String(revision),'--scope','alpha','--scope','beta','--role-seconds','10'] };
          } else if (step === 'approve') {
            assert.equal(focus.text, 'Use plain text');
            assert.equal(focus.reason, 'Readers expect text');
            proposal = { revision, args: ['--at-revision',String(revision),'approve',focus.id,String(focus.version),'user'] };
          } else if (step === 'integrate') {
            assert.equal(focus.task, 'alpha');
            assert.equal(focus.next, 'dispatch');
            proposal = { revision, args: ['orchestrate','--if-revision',String(revision),'--role-seconds','10','--review-model','lab/review','--max-rework','1','--reviewer','qa','--environment','local','--','node','verify.cjs'] };
          } else {
            assert.equal(focus.next, 'release');
            proposal = { revision, args: ['--at-revision',String(revision),'release','--reviewer','qa','--environment','local','--','node','verify.cjs'] };
          }
        }
        return call(proposal.args);
      }
    }
    if (prompt.includes('ONP_DESIGN_ARCHITECT')) {
      receivedGoal = prompt.includes(goal);
      if (scenario === 'revision') cli('goal', 'New goal takes precedence');
      if (scenario === 'malformed') return { content: 'no structured proposal' };
      if (scenario === 'incremental') return json({
        nodes: [
          { id: 'publish', domain: 'producer', description: 'Publish the line', files: [], uses: [] },
          { id: 'copy', domain: 'consumer', description: 'Copy the published line', files: ['beta'], uses: ['guard'] },
          { id: 'guard', domain: 'protected', description: 'Protect the API', files: [], uses: ['copy'] },
        ],
        contracts: [{ id: 'guard-v2', text: 'Use v2', nodes: ['guard'] }], decisions: [],
      });
      return json({
        nodes: [
          { id: 'publish', domain: 'producer', description: 'Publish the line', files: ['alpha'], uses: [] },
          { id: 'copy', domain: 'consumer', description: 'Copy the published line', files: ['beta'], uses: ['publish'] },
        ],
        contracts: [{ id: 'line', text: 'One line containing approved', nodes: ['publish'] }],
        decisions: scenario === 'stable' || parallel ? [] : [
          { id: 'format', text: 'Use plain text', nodes: ['publish'], reason: 'Readers expect text' },
        ],
      });
    }
    if (prompt.includes('ONP_DESIGN_RECRUIT')) {
      const { vacancies } = JSON.parse(prompt.match(/Recruitment: (.*)/)[1]);
      recruitments.push(vacancies);
      return json({ leads: vacancies.map(domain => ({ domain, name: names[domain],
        remit: `Maintain ${domain}`, exclusions: `Avoid edits outside ${domain}`,
        model: phase === 'bad-model' ? 'lab/director' :
          scenario === 'incremental' && domain === 'consumer' ? 'lab/spare' : undefined,
        reason: domain === 'consumer' ? 'copy interface expertise' : `${domain} maintenance expertise`,
      })) });
    }
    if (prompt.includes('ONP_DESIGN_LEAD')) {
      const { domain, lead, task_limit } = JSON.parse(prompt.match(/ONP_DESIGN_LEAD (.*)/)[1]);
      assert.equal(lead, names[domain]);
      if (scenario === 'incremental' || parallel) assert.equal(prompt.includes(sharedHint), task_limit > 0);
      if (scenario === 'incremental') {
        const read = messages.find(m => m.role === 'tool');
        if (!read) return { tool_calls: [{ index: 0, id: 'guide_1', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'protocol.txt' }) } }] };
        assert.match(JSON.stringify(read), /v2 requires approved/);
        calls.push({ domain, model, prompt });
      }
      leads.push(domain);
      if (phase === 'protect') return json({ guide, tasks: [], decisions: [] });
      if (phase === 'guide-choice') return json({ guide, tasks: [], decisions: [
        { id: 'retention', text: 'Retain a copy', nodes: ['cache'], reason: 'Retain restart data' },
      ] });
      if (phase === 'failed-guide' || (phase === 'partial-guide' && domain === 'cache')) {
        return json({ guide: { ...guide, sources: [] }, tasks: [], decisions: [] });
      }
      if (phase === 'partial-guide') return json({ guide: { ...guide, practices: 'Do not publish this partial edit' }, tasks: [], decisions: [] });
      if (phase === 'lead-revision') cli('goal', 'New goal during onboarding');
      if (scenario === 'incremental' && (domain !== 'consumer' || phase === 'refresh')) {
        return json({ guide: phase === 'refresh' ? { ...guide, sources: ['guard-v2 revision 2'] } : guide,
          tasks: [], decisions: [] });
      }
      const id = domain === 'producer' ? 'alpha' : 'beta';
      const scope = [id];
      if (scenario === 'escape' && id === 'alpha') scope.push('alpha-private');
      const selected = scenario === 'wrong-tier' ? { model: 'lab/director', reason: 'invalid tier' } :
        parallel && id === 'beta' ? choice : undefined;
      const taskId = ['cycle', 'missing'].includes(phase) ? 'extra' : id;
      return json({ guide, tasks: [{ id: taskId, goal: `build-file-${taskId}`, accept: 'One approved line', choice: selected,
        exclusions: `Do not change ${id === 'alpha' ? 'beta' : 'alpha'}`,
        nodes: [id === 'alpha' ? 'publish' : 'copy'], scope, seconds: 20,
        needs: phase === 'missing' ? ['unknown'] : phase === 'cycle' ? [taskId] : [] }], decisions: [] });
    }
    if (prompt.includes('ONP_DESIGN_DIRECTOR')) {
      return json({ dependencies: parallel || phase !== scenario ? [] : [{ task: 'beta', needs: ['alpha'] }], decisions: [] });
    }
    const payload = prompt.match(/(?:Task card \(project data\)|Candidate card): (\{[^\n]*\})/)?.[1];
    const card = payload && JSON.parse(payload);
    const task = card?.id;
    if (scenario === 'execution' && task && prompt.includes('Execute this assignment')) {
      const outputs = messages.filter(m => m.role === 'tool');
      if (task === 'late' && outputs.length === 1) {
        assert.match(prompt, /ONP budget warning:/);
        return call(['handoff','--blocked','need-help']);
      }
      if (outputs.length) return {content:'complete'};
      workers.push(task);
      if (phase !== 'legacy') assert.equal(card.lead_guidance,guidance);
      assert.equal(model,task === 'left' ? 'spare' : 'loop');
      if (task === 'late') return call(['brief']);
      if (task === 'right') {
        if (phase === 'wave') return call(['handoff','--blocked','need-help']);
        assert.equal(card.previous_lead_advice.summary,advice);
      }
      return call(['handoff',privateNote], [{path:task,content:'approved\n'}]);
    }
    if (parallel && task && prompt.includes('Execute this assignment')) {
      requests.push({ task, model, advice: prompt.includes('copy from integrated alpha') });
    }
    if (parallel && task === 'beta' && prompt.includes('Execute this assignment') && messages.filter(m => m.role === 'tool').length === 1) {
      return call(['handoff',privateNote]);
    }
    if (prompt.includes('ONP_REVIEW')) {
      const read = messages.find(m => m.role === 'tool');
      if (!read) {
        return { tool_calls: [{ index: 0, id: 'read_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: task }) } }] };
      }
      const reject = JSON.stringify(read).includes('draft');
      assert.ok(reject || JSON.stringify(read).includes('approved'), 'Reviewer must inspect candidate contents');
      reviews.push({ task, candidate: card.candidate,
        leaked: JSON.stringify(messages).includes(privateNote) });
      return json(reject ? { verdict: 'reject', evidence: counterexample } :
        { verdict: 'pass', evidence: `${task} contains the approved line` });
    }
    if (task && prompt.includes('Execute this assignment') && !messages.some(m => m.role === 'tool')) {
      const correction = prompt.includes(counterexample);
      workers.push({ task, correction });
      const content = task === 'alpha' && !parallel && !correction ? 'draft\n' : 'approved\n';
      if (parallel && task === 'beta') {
        assert.throws(() => git('show', `${card.integration}:alpha`));
        return call(['finding','copy has no alpha in this wave','--evidence','alpha absent in integration','--experience','copy-source','--version','1'], [{path:task,content}]);
      }
      return call(['handoff',privateNote], [{path:task,content}]);
    }
    return { content: 'complete' };
  }
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.end('{"data":[]}');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const marker = body.match(/ONP_DESIGN_(ARCHITECT|RECRUIT|LEAD|DIRECTOR)/)?.[1];
    posts.push(marker);
    if (phase === 'parallel-guides' && marker === 'LEAD' && !request.messages.some(m => m.role === 'tool')) {
      const domain = JSON.parse(request.messages.filter(m => m.role === 'user').flatMap(m =>
        typeof m.content === 'string' ? m.content : m.content.map(part => part.text)).join('\n').match(/ONP_DESIGN_LEAD (.*)/)[1]).domain;
      onboarding.add(domain);
      const state = cli('status');
      assert.equal(state.running, 2);
      assert.equal(state.reserved_ms, 20000);
      assert.deepEqual([state.consultation.label, ...state.parallel_consultations.map(c => c.label)].sort(), ['archive', 'cache']);
      if (onboarding.size === 2) bothReady.resolve();
      await bothReady.promise;
    }
    assert.ok(!body.includes('local-only-critique'));
    if (scenario === 'incremental' || parallel) {
      assert.equal(body.includes(directorHint), marker === 'RECRUIT');
      if (marker !== 'LEAD' && !body.includes('ONP_LEAD_DISPATCH')) assert.ok(!body.includes(sharedHint));
    }
    if (scenario === 'stable') {
      const expected = marker === 'RECRUIT' ? 'director' : marker?.toLowerCase() ??
        (body.includes('ONP_REVIEW') ? 'review' : body.includes('ONP_LEAD_') ? 'lead' : 'loop');
      assert.equal(request.model, expected);
    }
    if (scenario === 'execution' && phase === 'late' && request.model === 'loop' && !request.messages.some(m => m.role === 'tool')) {
      const a = cli('history', 'late').task.attempts.at(-1);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, a.started + a.reserved_ms * 0.81 - Date.now())));
    }
    const delta = { role: 'assistant', ...respond(request.messages, request.model) };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-test', object: 'chat.completion.chunk', created: 1000, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    emit(delta, null);
    emit({}, delta.tool_calls ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(join(root, 'models.yml'), `providers:
  lab:
    baseUrl: http://127.0.0.1:${server.address().port}/v1
    api: openai-completions
    apiKey: local-test
    models:
      - {id: review, name: Review, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: spare, name: Spare, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: architect, name: Architect, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: lead, name: Lead, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: director, name: Director, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
      - {id: loop, name: Local, input: [text], reasoning: false, contextWindow: 65536, maxTokens: 4096}
`);
    mkdirSync(cwd);
    git('init', '-q');
    git('config', 'user.name', 'Local');
    git('config', 'user.email', 'local@example.invalid');
    writeFileSync(join(cwd, 'protocol.txt'), 'v2 requires approved. Obsolete v1 examples used draft.\n');
    git('add', 'protocol.txt');
    if (scenario === 'pending') {
      writeFileSync(join(cwd, 'verify.cjs'), `for (const file of process.env.ONP_CHECK_TASK === 'alpha' ? ['alpha'] : ['alpha', 'beta'])
        require('node:assert/strict').equal(require('node:fs').readFileSync(file, 'utf8'), 'approved\\n');`);
      git('add', 'verify.cjs');
    }
    git('commit', '-qm', 'base');
    if (scenario === 'pending') {
      await speak('plan');
      assert.equal(cli('status').nodes, 1);
      assert.equal(cli('status').goal, goal);
      assert.equal(cli('status').revision, 1);
      assert.deepEqual(recruitments, []);
      await speak('design');
      assert.ok(receivedGoal);
      assert.deepEqual(leads.sort(), ['consumer', 'producer']);
      const { tasks } = cli('graph', 'json');
      assert.equal(tasks.alpha.owner, 'producer');
      assert.equal(tasks.beta.owner, 'consumer');
      assert.deepEqual(tasks.beta.needs, ['alpha']);
      assert.deepEqual(cli('brief').pending_decisions, [{ id: 'format', version: 1 }]);
      assert.deepEqual(cli('ready'), []);
      await speak('approve');
      assert.deepEqual(cli('ready').map(t => t.id), ['alpha']);
      assert.deepEqual(workers, []);
      await speak('integrate');
      const integrated = cli('summary');
      assert.equal(integrated.stable, null);
      assert.equal(integrated.events.reject, 1);
      assert.equal(integrated.events.merge, 2);
      assert.deepEqual(handbacks, reviews.map(r => [r.task, r.candidate]));
      assert.equal(git('show', `${integrated.integration}:beta`), 'approved\n');
      await speak('release');
      assert.equal(cli('status').stable, integrated.integration);
      assert.equal(cli('brief').focus.next, 'stable');
      assert.equal(cli('status').reserved_ms, 0);
      return;
    }
    cli('init', goal);
    cli('budget', '--slots', '2', '--seconds', '120');
    if (scenario === 'execution') {
      const rev = () => String(cli('brief').revision);
      const attempt = id => cli('history',id).task.attempts.at(-1);
      const check = ['--reviewer','qa','--environment','local','--','grep','-qx','approved','right'];
      const runLead = (id, revision = rev()) => invoke('lead-review',id,'--if-revision',revision,'--role-seconds','10');
      const dispatch = (...args) => invoke('dispatch',...args,'--if-revision',rev(),'--role-seconds','10');
      const task = (id,seconds='15') => cli('task', id, `provide ${id}`, '--scope',id,'--node','publish','--owner','producer',
        '--accept',`${id} contains approved`,'--exclusions','protocol and other files','--seconds',seconds);
      cli('node','publish','publish the line','--domain','producer');
      const file = join(root,'guide.json');
      writeFileSync(file,JSON.stringify(guide));
      cli('appoint','producer','Atlas','--model','lab/lead','--guide',file,'--reason','protocol expertise',
        '--remit','publish approved files','--exclusions','protocol changes');
      task('left'); task('right');
      phase='omit';
      await assert.rejects(dispatch('left'),/missing Lead delegation decision/);
      phase='override';
      await assert.rejects(dispatch('left','--model','lab/loop'),/cannot override/);
      assert.equal(attempt('left'),undefined);
      assert.equal(cli('status').reserved_ms,0);
      phase='wave';
      const base=rev();
      await assert.rejects(dispatch('--parallel','2'),error=>{
        const wave=JSON.parse(error.stdout);
        assert.deepEqual(wave.results.map(r=>[r.task,r.status,r.lead.outcome]),[['left','review','ready'],['right','blocked','blocked']]);
        return true;
      });
      assert.deepEqual(dispatches.at(-1),['left','right']);
      assert.equal(attempt('left').lead.dispatch,attempt('right').lead.dispatch);
      assert.equal(attempt('left').selection.model,chosen.model);
      assert.deepEqual(workers.slice().sort(),['left','right']);
      assert.equal(cli('team').domains[0].duty,'blocked');
      assert.equal(cli('summary','--since',base).lead_reports.producer.right.summary,advice);
      assert.equal(cli('summary').tasks.left.next,'accept');
      assert.equal(cli('history','left').task.evidence.length,0);
      assert.doesNotMatch(run(binary,'context','right','--role','reviewer'),/private-next-check|need-help|private-dispatch/);
      assert.doesNotMatch(run(binary,'context','right','--independent'),/private-next-check|need-help/);
      const events=cli('changes','--since',base,'--task','right','--limit','50').events;
      assert.ok(events.some(e=>e.action==='role-end' && e.phase==='blocked' && e.agent && e.job));
      assert.ok(events.some(e=>e.action==='role-start' && e.phase==='dispatch' && e.revision===attempt('right').lead.dispatch));
      cli('resume','right');
      phase='invalid';
      await assert.rejects(dispatch('right'), /invalid Lead handback decision/);
      assert.equal(cli('summary').tasks.right.next,'lead_review');
      const candidate=cli('history','right').task.candidate;
      assert.throws(()=>cli('accept','right',...check),/Lead handback pending/);
      assert.throws(()=>restricted('lead','lead-review','right','--if-revision',rev()),/Director/);
      await assert.rejects(runLead('right',base),/project changed/);
      phase='revoke';
      await assert.rejects(runLead('right'),/project changed during consultation/);
      assert.equal(attempt('right').lead.outcome,null);
      assert.equal(cli('status').reserved_ms,0);
      cli('resume','right');
      phase='risk';
      assert.equal((await runLead('right')).outcome,'escalate');
      assert.equal(cli('team').domains[0].duty,'escalate');
      assert.equal(cli('summary').tasks.right.next,'paused');
      cli('resume','right');
      phase='recover';
      assert.equal((await runLead('right')).commit,candidate);
      await assert.rejects(runLead('right'),/already inspected/);
      assert.equal(workers.filter(t=>t==='right').length,2);
      cli('accept','right',...check);
      phase='legacy';
      task('legacy');
      const legacy = await dispatch('legacy','--workers-only');
      assert.equal(attempt('legacy').lead,undefined);
      assert.equal((await runLead('legacy')).commit,legacy.commit);
      assert.equal(attempt('legacy').lead.adopted,true);
      phase='stop';
      task('hold');
      await assert.rejects(dispatch('hold'),/Lead escalated/);
      assert.equal(cli('summary').tasks.hold.next,'paused');
      assert.equal(cli('team').domains[0].duty,'escalate');
      assert.equal(attempt('hold'),undefined);
      phase='late';
      task('late','10');
      await assert.rejects(dispatch('late'),/budget/);
      assert.deepEqual(inspected.at(-1),['late','budget']);
      assert.equal(attempt('late').lead.outcome,'budget');
      assert.equal(cli('status').reserved_ms,0);
      const feedback=readFileSync(run(binary,'report').trim(),'utf8');
      assert.doesNotMatch(feedback,/private-|Atlas|lab\/|need-help|producer|specialist on left/);
      const {project,runs,usage,coverage}=JSON.parse(feedback);
      const management=project.summary.lead_management;
      assert.equal(management.adopted,1);
      assert.equal(management.reused_plans,0);
      assert.deepEqual(management.outcomes,{ready:3,blocked:1,budget:1});
      assert.equal(management.pending,0);
      assert.equal(project.summary.checks,1);
      for (const phase of ['dispatch','handback','budget','blocked']) {
        const direct=runs.filter(r=>r.lead_phase===phase);
        assert.ok(direct.length>0 && usage.by_lead_phase[phase]);
        assert.equal(direct.length,management.consultations[phase]);
        assert.ok(direct.every(r=>r.hub_registered && project.events.some(e=>e.action==='role-start' && e.revision===r.operation && e.lead_phase===phase && e.tasks.every(Number.isInteger))));
      }
      assert.deepEqual(coverage.missing_operations,[]);
      return;
    }
    if (scenario === 'limit') {
      cli('node', 'publish', 'publish the line', '--domain', 'producer');
      cli('task', 'alpha', 'build-file-alpha', '--scope', 'alpha', '--node', 'publish', '--owner', 'producer', '--accept', 'approved');
      cli('budget', '--seconds', '900');
      const attempt = cli('start', 'alpha', 'author');
      writeFileSync(join(attempt.workspace, 'alpha'), 'draft\n');
      cli('submit', 'alpha', attempt.card.attempt.id);
      const check = ['--reviewer', 'qa', '--environment', 'local', '--', 'node', '-e', 'process.exit(0)'];
      const args = ['orchestrate', '--if-revision', String(cli('plan').revision), '--review-model', 'lab/loop', '--role-seconds', '10', ...check];
      const result = promisify(execFile)(binary, args, { cwd, env, timeout: 12000 });
      result.child.stdin.end();
      await assert.rejects(result, /Rework limit reached/);
      const summary = cli('summary');
      assert.equal(summary.tasks.alpha.next, 'paused');
      assert.equal(summary.tasks.alpha.last_check.passed, false);
      assert.equal(summary.events.start, 1);
      assert.equal(summary.reserved_ms, 0);
      assert.equal(cli('context', 'alpha').counterexample.evidence, counterexample);
      return;
    }
    if (scenario === 'incremental') {
      cli('node', 'publish', 'Publish the line', '--domain', 'producer');
      cli('task', 'alpha', 'build-file-alpha', '--scope', 'alpha', '--node', 'publish', '--owner', 'producer',
        '--accept', 'approved', '--seconds', '20');
      const attempt = cli('start', 'alpha', 'author');
      writeFileSync(join(attempt.workspace, 'alpha'), 'approved\n');
      cli('submit', 'alpha', attempt.card.attempt.id);
      const prior = cli('history', 'alpha').task;
      assert.ok(prior.candidate);
      const revision = () => cli('plan').revision;
      const design = (...args) => invoke('design', '--if-revision', String(revision()), '--scope', 'beta',
        '--role-seconds', '10', ...args);
      const recruit = (...args) => design('--recruit', ...args);
      const team = domain => cli('team', '--domain', domain).domains[0];
      const initial = await design('--max-tasks', '1');
      assert.deepEqual(initial.tasks, ['beta']);
      assert.deepEqual(recruitments, [['consumer', 'producer', 'protected']]);
      assert.deepEqual(calls.map(c => [c.domain, c.model]),
        [['consumer', 'spare'], ['producer', 'lead'], ['protected', 'lead']]);
      assert.deepEqual(cli('history', 'alpha').task, prior);
      assert.deepEqual(cli('history', 'beta').task.needs, ['alpha']);
      assert.equal(team('consumer').lead.reason, 'copy interface expertise');
      assert.equal(team('consumer').lead.model, 'lab/spare');
      const guarded = team('protected');
      assert.equal(guarded.lead.name, 'Iris');
      assert.deepEqual(guarded.lead.guide, guide);
      assert.deepEqual(guarded.tasks, []);
      assert.deepEqual(guarded.contracts, { 'guard-v2': 1 });
      assert.ok(calls.every(c => c.prompt.includes('Maintain protected') && c.prompt.includes('Avoid edits outside producer')));
      const history = () => cli('history').events;
      const events = history().filter(e => e.action === 'role-end').map(e => e.detail);
      assert.deepEqual(events.map(e => e.label), ['architect', 'recruit', 'consumer', 'producer', 'protected', 'director']);
      assert.deepEqual(events.filter(e => e.role === 'lead').map(e => e.execution.models),
        [['lab/spare'], ['lab/lead'], ['lab/lead']]);
      const rev = revision();
      assert.deepEqual((await recruit()).domains, []);
      assert.equal(revision(), rev);
      cli('node', 'cache', 'Retain data after restart', '--domain', 'cache');
      const gap = revision();
      await assert.rejects(invoke('design', '--if-revision', String(rev), '--recruit', '--scope', 'beta'),
        /project changed since planning/);
      await assert.rejects(recruit('--lead-model', 'lab/director'), /outside the assigned Lead tier/);
      await assert.rejects(recruit('--lead-model', 'lab/retired'), /unavailable/);
      assert.equal(revision(), gap);
      phase = 'bad-model';
      await assert.rejects(recruit(), /outside the assigned Lead tier/);
      assert.equal(calls.length, 3);
      phase = 'failed-guide';
      await assert.rejects(recruit(), /onboarding guide/);
      assert.equal(team('cache').lead, null);
      assert.equal(history().at(-1).detail.outcome, 'failed');
      assert.equal(history().at(-1).detail.label, 'cache');
      assert.equal(cli('status').reserved_ms, 0);
      phase = 'retry';
      cli('node', 'archive', 'Preserve old snapshots', '--domain', 'archive');
      const group = ['--domain', 'archive', '--domain', 'cache', '--domain', 'protected', '--max-tasks', '0',
        '--lead-model', 'lab/lead'];
      const grouped = posts.length;
      const unchanged = ['consumer', 'producer', 'protected'].map(team);
      await assert.rejects(recruit(...group, '--domain', 'unknown'), /unknown domain/);
      await assert.rejects(recruit(...group, '--max-domains', '2'), /--max-domains/);
      await assert.rejects(invoke('orchestrate', '--if-revision', String(revision()), '--recruit', ...group,
        '--refresh-guide', '--scope', 'beta', '--reviewer', 'qa', '--environment', 'local', '--', 'true'), /use --design/);
      assert.equal(posts.length, grouped);
      await assert.rejects(recruit(...group, '--onboard-parallel', '3'), /free slots/);
      await assert.rejects(recruit('--domain', 'cache', '--onboard-parallel', '2'), /--max-tasks 0/);
      assert.equal(posts.length, grouped);
      phase = 'parallel-guides';
      const hired = await recruit(...group, '--onboard-parallel', '2');
      phase = 'retry';
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual([...onboarding].sort(), ['archive', 'cache']);
      // One nomination, two independent source reads (request + tool result),
      // no re-onboarding of Iris and no subsequent Director turn.
      assert.deepEqual(posts.slice(grouped).filter(Boolean), ['RECRUIT', 'LEAD', 'LEAD', 'LEAD', 'LEAD']);
      assert.deepEqual(hired.domains, ['archive', 'cache']);
      assert.deepEqual(['consumer', 'producer', 'protected'].map(team), unchanged);
      assert.equal(team('archive').lead.name, 'Ash');
      assert.match(team('archive').lead.reason, /--lead-model lab\/lead/);
      const cachePrompt = calls.findLast(c => c.domain === 'cache').prompt;
      assert.ok(cachePrompt.includes('Retain data after restart'));
      assert.doesNotMatch(cachePrompt, /Preserve old snapshots|Publish the line|build-file-alpha|Use v2/);
      assert.ok(cachePrompt.includes('Maintain archive') && cachePrompt.includes('Avoid edits outside producer'));
      const settled = posts.length;
      const staffed = cli('team');
      assert.throws(() => restricted('lead', 'design', '--if-revision', String(staffed.revision), '--scope', 'beta',
        '--recruit', ...group), /Director/);
      await assert.rejects(recruit(...group, '--scope', '../escape'), /unsafe path/);
      assert.deepEqual((await recruit(...group)).domains, []);
      assert.equal(posts.length, settled);
      assert.deepEqual(cli('team'), staffed);
      assert.deepEqual(hired.tasks, []);
      assert.deepEqual(team('cache').lead.guide, guide);
      assert.deepEqual(team('archive').lead.guide, guide);
      assert.equal(team('cache').lead.name, 'Fern');
      assert.deepEqual(recruitments.slice(1), [['cache'], ['cache'], ['archive', 'cache']]);
      const reassign = () => recruit('--domain', 'cache', '--max-tasks', '0', '--lead-model', 'lab/spare');
      await reassign();
      assert.deepEqual(posts.slice(settled).filter(Boolean), ['LEAD', 'LEAD']);
      assert.equal(calls.at(-1).model, 'spare');
      assert.match(team('cache').lead.reason, /--lead-model lab\/spare/);
      const rerouted = cli('team');
      const current = posts.length;
      await reassign();
      assert.equal(posts.length, current);
      assert.deepEqual(cli('team'), rerouted);
      assert.equal(team('protected').lead.since, guarded.lead.since);
      assert.deepEqual(cli('history', 'alpha').task, prior);
      const graph = graphState();
      const resume = () => recruit('--domain', 'consumer');
      for (const [name, error] of [['duplicate', /duplicate design ID beta/], ['missing', /unknown task unknown/],
        ['cycle', /task dependency cycle/]]) {
        phase = name;
        await assert.rejects(resume(), error);
        assert.deepEqual(graphState(), graph);
        assert.equal(team('consumer').last_consultation.detail.label, 'consumer');
        assert.equal(cli('status').reserved_ms, 0);
      }
      cli('experience', 'old-rule', 'Only v2 is supported', '--author', 'lead', '--node', 'copy',
        '--condition', 'version 2', '--evidence', 'protocol.txt', '--reconsider', 'contract revision');
      cli('contract', 'guard-v2', 'Use v3 on restart', '--node', 'guard');
      assert.equal(team('consumer').guide_review, revision());
      assert.equal(cli('context','beta','--role','lead').division.guide, undefined);
      const before = team('consumer').lead;
      phase = 'lead-revision';
      await assert.rejects(resume(), /project changed during consultation/);
      assert.deepEqual(team('consumer').lead, before);
      assert.equal(cli('status').consultation, null);
      phase = 'refresh';
      await resume();
      const updated = team('consumer').lead;
      assert.equal(updated.name, before.name);
      assert.equal(updated.model, 'lab/spare');
      assert.deepEqual(updated.guide.sources, ['guard-v2 revision 2']);
      assert.equal(team('consumer').guide_review, null);
      assert.deepEqual(cli('context','beta','--role','lead').division.guide, updated.guide);
      assert.ok(updated.since > before.since);
      const recovery = calls.at(-1).prompt;
      assert.ok(recovery.includes(guide.practices) && recovery.includes('Use v3 on restart'));
      const restored = JSON.parse(recovery.match(/Recovery .*?: (.*)/)[1]);
      assert.equal(restored.experiences['old-rule'].status, 'review');
      assert.ok(recovery.includes('New goal during onboarding') && recovery.includes('project changed during consultation'));
      // A changed goal invalidates Fern's guide. Re-checking it against the
      // baseline does not replace Fern, clear unread notices or wake Iris.
      phase = 'confirm-guide';
      const cache = team('cache');
      assert.ok(cache.guide_review);
      const refresh = posts.length;
      const guideOnly = ['--domain', 'cache', '--max-tasks', '0'];
      await recruit(...guideOnly);
      assert.deepEqual(posts.slice(refresh).filter(Boolean), ['LEAD', 'LEAD']);
      assert.equal(team('cache').guide_review, null);
      assert.deepEqual(team('cache').lead, cache.lead);
      assert.deepEqual(team('cache').attention, cache.attention);
      const fresh = posts.length;
      await recruit(...guideOnly);
      assert.equal(posts.length, fresh);
      phase = 'guide-choice';
      const decision = await recruit(...guideOnly, '--refresh-guide');
      assert.deepEqual(posts.slice(fresh).filter(Boolean), ['LEAD', 'LEAD', 'DIRECTOR']);
      assert.deepEqual(decision.pending, ['retention']);
      assert.deepEqual(team('cache').lead, cache.lead);
      assert.equal(team('cache').guide_review, decision.revision);
      const intact = graphState();
      phase = 'partial-guide';
      await assert.rejects(recruit('--domain', 'archive', '--domain', 'cache', '--max-tasks', '0', '--refresh-guide',
        '--onboard-parallel', '2'), /onboarding guide/);
      assert.deepEqual(graphState(), intact);
      assert.deepEqual(history().slice(-2).map(e => [e.detail.label, e.detail.outcome]), [['archive', 'completed'], ['cache', 'failed']]);
      assert.equal(cli('status').running, 0);
      assert.deepEqual(cli('status').parallel_consultations, []);
      assert.equal(recruitments.length, 4);
      assert.equal(history().filter(e => e.action === 'role-start' && e.detail.role === 'architect').length, 1);
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual(workers, []);
      return;
    }
    const before = graphState();
    const options = ['--if-revision', String(cli('plan').revision), '--scope', 'alpha', '--scope', 'beta',
      '--role-seconds', '10'];
    if (scenario === 'unavailable') {
      assert.throws(() => run(binary, 'design', ...options), /no available model for architect/);
      assert.deepEqual(graphState(), before);
      assert.equal(cli('status').reserved_ms, 0);
      assert.equal(receivedGoal, false);
      cli('node', 'publish', 'publish the line', '--domain', 'producer');
      cli('task', 'alpha', 'build-file-alpha', '--scope', 'alpha', '--node', 'publish', '--owner', 'producer', '--accept', 'approved', '--seconds', '20');
      const revision = cli('plan').revision;
      assert.throws(() => run(binary, 'design', '--recruit', '--if-revision', String(revision), '--scope', 'alpha'),
        /no available model for lead/);
      for (const command of ['worker-models', 'dispatch']) {
        assert.throws(() => run(binary, command, 'alpha'), /no available model for worker/);
      }
      assert.equal(cli('plan').revision, revision);
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual(cli('history', 'alpha').task.attempts, []);
      return;
    }
    const verify = `const fs = require('node:fs');
      const files = process.env.ONP_CHECK_TASK === 'alpha' ? ['alpha'] : ['alpha', 'beta'];
      for (const file of files) require('node:assert/strict').equal(fs.readFileSync(file, 'utf8'), 'approved\\n');`;
    const args = scenario === 'stable' ? ['orchestrate', '--design', ...options, '--parallel', '2',
      '--max-rework', '1', '--reviewer', 'qa', '--environment', 'local',
      '--release', '--', 'node', '-e', verify] : ['design', ...options];
    const result = invoke(...args);
    if (scenario === 'wrong-tier') {
      await assert.rejects(result, /outside the assigned Worker tier/);
      assert.deepEqual(graphState(), before);
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual(workers, []);
      return;
    }
    if (scenario === 'revision' || scenario === 'malformed') {
      await assert.rejects(result, scenario === 'revision' ? /project changed during consultation/ : /invalid architect response/);
      const state = cli('status');
      assert.equal(state.reserved_ms, 0);
      assert.equal(state.consultation, null);
      assert.equal(state.nodes, 0);
      assert.deepEqual(leads, []);
      if (scenario === 'revision') assert.equal(state.goal, 'New goal takes precedence');
      return;
    }
    if (scenario === 'escape') {
      await assert.rejects(result, error => error.code === 1 && /scope|outside/i.test(error.stderr));
      assert.deepEqual(leads, ['consumer', 'producer']);
      const settled = cli('history').events.filter(e => e.action === 'role-end' && e.detail.role === 'lead');
      assert.deepEqual(settled.map(e => e.detail.outcome), ['completed', 'failed']);
      assert.deepEqual(cli('team').domains, []);
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual(graphState(), before);
      return;
    }
    const summary = await result;
    assert.ok(receivedGoal, 'Architect needs the goal from init');
    assert.deepEqual(leads.sort(), ['consumer', 'producer']);
    const { tasks } = cli('graph', 'json');
    assert.equal(tasks.alpha.owner, 'producer');
    assert.equal(tasks.beta.owner, 'consumer');
    if (parallel) {
      const policy = readFileSync(policyPath, 'utf8');
      assert.deepEqual(summary.choices, { beta: choice });
      const preview = cli('worker-models', '--all');
      assert.deepEqual(preview.candidates, [{ id: 'lab/loop' }, { id: 'lab/spare', hint: sharedHint }]);
      assert.equal(preview.choices.alpha.source, 'default');
      assert.deepEqual(preview.choices.beta, { ...choice, source: 'lead' });
      assert.throws(() => restricted('reviewer', 'choose-model', 'alpha', 'lab/spare', '--reason', 'denied'), /Lead or Director/);
      assert.throws(() => restricted('lead', 'choose-model', 'alpha', 'lab/director', '--reason', 'denied'), /outside the assigned Worker tier/);
      for (const command of ['worker-models', 'dispatch']) {
        assert.throws(() => restricted('lead', command, 'alpha', '--model', 'lab/director'), /outside the assigned Worker tier/);
        assert.throws(() => run(binary, command, 'alpha', '--model', 'lab/retired'), /no available model for worker/);
      }
      assert.equal(cli('plan').revision, preview.revision);
      assert.equal(cli('status').reserved_ms, 0);
      assert.deepEqual(workers, []);
      cli('experience', 'copy-source', 'copy from integrated alpha', '--author', 'lead', '--node', 'copy',
        '--condition', 'after integration', '--evidence', 'line contract', '--reconsider', 'parallel work');
      const delivered = await invoke('orchestrate', '--if-revision', String(cli('plan').revision), '--parallel', '2',
        '--role-seconds', '10',
        '--reviewer', 'qa', '--environment', 'local', '--', 'node', '-e',
        `require('node:assert/strict').equal(require('node:fs').readFileSync(process.env.ONP_CHECK_TASK, 'utf8'), 'approved\\n')`);
      assert.equal(delivered.reserved_ms, 0);
      assert.equal(delivered.events.finding, 1);
      assert.equal(delivered.events.accept, 2);
      const history = cli('history').events;
      const start = history.filter(e => e.action === 'start');
      assert.equal(start.length, 2);
      assert.ok(start[1].revision < history.find(e => e.action === 'submit').revision);
      const observations = cli('observations');
      assert.deepEqual(observations.samples.map(s => s.task), ['alpha', 'beta']);
      for (const sample of observations.samples) {
        const actual = requests.filter(r => r.task === sample.task);
        assert.equal(actual.length, sample.task === 'beta' ? 3 : 2);
        assert.ok(actual.every(r => `lab/${r.model}` === preview.choices[sample.task].model));
        assert.deepEqual(sample.selection, preview.choices[sample.task]);
        assert.deepEqual(sample.execution.models, [sample.selection.model]);
        assert.equal(sample.execution.request_hooks, actual.length);
        assert.equal(sample.context.compactions, 0);
        assert.deepEqual(sample.checks.map(e => e.action), ['accept', 'merge']);
      }
      const beta = observations.samples[1];
      assert.deepEqual(beta.context.advice['copy-source'], [1]);
      assert.equal(beta.context.findings, 1);
      const attempt = cli('history', 'beta').task.attempts[0];
      assert.equal(attempt.findings[0].evidence, 'alpha absent in integration');
      assert.equal(cli('context', 'beta').experiences.length, 0);
      const noteArgs = ['copy checks passed', '--condition', 'independent generation', '--counterexample', 'source unavailable during wave'];
      assert.throws(() => run(binary, 'model-note', 'beta', observations.samples[0].attempt, ...noteArgs), /settled attempt/);
      assert.throws(() => restricted('worker', 'model-note', 'beta', beta.attempt, ...noteArgs), /Lead or Director/);
      restricted('lead', 'model-note', 'beta', beta.attempt, ...noteArgs);
      const [note] = cli('worker-models').notes;
      assert.equal(note.model, 'lab/spare');
      assert.equal(note.attempt, beta.attempt);
      assert.equal(note.commit, beta.checks[0].commit);
      assert.equal(note.counterexample, noteArgs.at(-1));
      assert.equal(readFileSync(policyPath, 'utf8'), policy);
      assert.ok(!readFileSync(join(cwd, '.omp/onp/project.json'), 'utf8').includes('local-only-critique'));
      cli('uphold', 'copy-source', '1', '--by', 'lead', '--evidence', 'alpha is now integrated');
      cli('task', 'gamma', 'build-file-gamma', '--owner', 'consumer', '--node', 'copy', '--scope', 'gamma', '--accept', 'approved', '--seconds', '20', '--exclusions', 'leave beta unchanged');
      restricted('lead', 'choose-model', 'gamma', 'lab/spare', '--reason', `beta passed in ${note.attempt}`);
      assert.equal(cli('worker-models', 'gamma').choices.gamma.model, 'lab/spare');
      restricted('lead', 'choose-model', 'gamma', '--reset');
      assert.equal(cli('worker-models', 'gamma').choices.gamma.model, 'lab/loop');
      restricted('lead', 'choose-model', 'gamma', 'lab/spare', '--reason', `beta passed in ${note.attempt}`);
      const explicit = cli('worker-models', '--model', 'lab/loop', '--', 'gamma').choices.gamma;
      assert.equal(explicit.source, 'explicit');
      assert.equal(explicit.model, 'lab/loop');
      assert.equal(requests.length, 5);
      await invoke('dispatch', 'gamma', '--model', 'lab/loop', '--role-seconds', '10');
      assert.deepEqual(handbacks.slice().sort(), ['alpha', 'beta', 'gamma'].map(id => [id, cli('history', id).task.candidate]));
      const gamma = cli('observations', 'gamma').samples[0];
      assert.deepEqual(gamma.selection, explicit);
      assert.deepEqual(requests.filter(r => r.task === 'gamma').map(r => [r.model, r.advice]), [['loop', true], ['loop', true]]);
      cli('accept', 'gamma', '--reviewer', 'qa', '--environment', 'local', '--', 'grep', '-qx', 'approved', 'gamma');
      assert.equal(cli('status').reserved_ms, 0);
      return;
    }
    assert.deepEqual(tasks.beta.needs, ['alpha']);
    assert.deepEqual(workers, [{ task: 'alpha', correction: false }, { task: 'alpha', correction: true },
      { task: 'beta', correction: false }]);
    assert.deepEqual(reviews.map(r => r.task), ['alpha', 'alpha', 'beta']);
    assert.deepEqual(reviews.map(r => git('show', `${r.candidate}:${r.task}`)), ['draft\n', 'approved\n', 'approved\n']);
    const attempts = [...tasks.alpha.attempts, ...tasks.beta.attempts];
    assert.deepEqual(attempts.map(a => a.handoffs.at(-1).text), [privateNote, privateNote, privateNote]);
    assert.ok(reviews.every(r => !r.leaked));
    assert.deepEqual(handbacks, reviews.map(r => [r.task, r.candidate]));
    assert.deepEqual(dispatches, [['alpha'], ['beta']], 'reconsider the rejected attempt and the downstream task after integration');
    assert.ok(tasks.beta.attempts[0].lead.dispatch > tasks.alpha.attempts[1].lead.handback);
    assert.equal(tasks.alpha.attempts[0].lead.dispatch, null);
    assert.ok(tasks.alpha.attempts[1].lead.dispatch > tasks.alpha.attempts[0].lead.handback);
    const consultations = 8 + dispatches.length + handbacks.length;
    assert.equal(summary.events['role-start'], consultations);
    assert.equal(summary.events['role-end'], consultations);
    for (const {detail} of cli('history').events.filter(e => e.action === 'role-end')) {
      assert.equal(detail.hub.attempt, detail.id);
      assert.ok(detail.hub.agent && detail.hub.job, detail.role);
    }
    assert.equal(tasks.alpha.attempts[0].responsible, 'Atlas');
    assert.ok(!tasks.alpha.attempts[0].direct);
    assert.equal(tasks.beta.attempts[0].responsible, 'Delta');
    assert.equal(tasks.beta.attempts[0].direct, false);
    assert.deepEqual(tasks.beta.attempts[0].execution.models, ['lab/loop']);
    assert.ok(cli('status').consultation_ms > 0);
    assert.equal(summary.events.reject, 1);
    const { samples } = cli('observations', 'alpha');
    assert.equal(samples[0].checks[0].passed, false);
    assert.equal(samples[0].another_attempt, true);
    assert.equal(samples[1].previous_attempt, samples[0].attempt);
    assert.equal(samples[1].checks[0].passed, true);
    assert.equal(summary.events.accept, 2);
    assert.equal(summary.events.merge, 2);
    assert.equal(summary.reserved_ms, 0);
    assert.equal(summary.last_release_check.passed, true);
    assert.equal(summary.stable, summary.integration);
    assert.equal(cli('status').stable, summary.stable);
    for (const file of ['alpha', 'beta']) assert.equal(git('show', `${summary.stable}:${file}`), 'approved\n');

    // F12. Keep the same project, but retire the official host and discard its session.
    const revision = () => String(cli('brief').revision);
    cli('node', 'guard', 'protect protocol v2', '--domain', 'protected');
    phase = 'protect';
    await invoke('design','--if-revision',revision(),'--recruit','--scope','gamma','--role-seconds','10');
    const asleep = cli('team', '--lead', 'Iris').domains[0];
    assert.deepEqual(asleep.tasks, []);
    cli('node','mirror','third copy','--domain','consumer','--uses','copy');
    cli('task','gamma','build-file-gamma','--owner','consumer','--node','mirror','--accept','approved',
      '--scope','gamma','--seconds','20','--exclusions','leave alpha and beta unchanged');
    const interrupted = cli('start','gamma','investigator');
    const delta = join(root,'restart.json');
    writeFileSync(delta, JSON.stringify({ goal: `${goal} Retain the extra copy after restart.`,
      nodes: [{id:'mirror', domain:'consumer', description:'persist third copy', files:['gamma'], uses:['copy']}] }));
    assert.deepEqual(cli('--at-revision', revision(),'map',delta).affected, ['gamma']);
    cli('claim','gamma');
    const previousSession = env.ONP_EVENTS;
    await stopHost();
    env.HOME = join(root,'restarted');
    const restarted = join(env.HOME,'.config/onp/models');
    mkdirSync(restarted, {recursive:true});
    writeFileSync(join(restarted,'policy.json'),readFileSync(policyPath));
    stopHost = await startHost(binary, env, available);
    assert.notEqual(env.ONP_EVENTS, previousSession);
    assert.equal(cli('status').stable, summary.stable);
    assert.equal(cli('context','gamma').original_goal, goal);
    assert.deepEqual(cli('team','--lead','Iris').domains[0], asleep);
    const held = cli('team','--lead','Delta').domains[0].tasks.find(t => t.id === 'gamma');
    assert.equal(held.attempt, interrupted.card.attempt.id);
    assert.ok(held.claimed && held.stale);
    assert.deepEqual(cli('plan').selected, []);
    assert.throws(() => run(binary,'dispatch','gamma'), /claimed|running|not pending|not ready/);
    cli('handback','gamma','--stopped');
    assert.throws(() => run(binary,'submit','gamma',held.attempt), /not the active|no longer active|not running/);
    phase = 'restart';
    const finished = await invoke('orchestrate','--if-revision',revision(),'--role-seconds','10','--release',
      '--reviewer','qa','--environment','local','--','grep','-qx','approved','gamma');
    const last = cli('history','gamma').task;
    assert.equal(last.attempts.length, 2);
    assert.equal(last.attempts[1].responsible, 'Delta');
    assert.deepEqual(last.attempts[1].execution.models, ['lab/loop']);
    assert.deepEqual(reviews.at(-1), { task:'gamma',candidate:last.candidate,leaked:false });
    assert.deepEqual(handbacks.at(-1), ['gamma', last.candidate]);
    assert.equal(last.evidence.find(row => row.action === 'accept').commit, last.candidate);
    assert.equal(finished.stable,finished.integration);
    assert.notEqual(finished.stable,summary.stable);
    assert.equal(git('show',`${finished.stable}:gamma`),'approved\n');
    assert.equal(finished.reserved_ms,0);
    assert.equal(leads.filter(d => d === 'protected').length,1);
    const requestCount = requests.length;
    const feedback = readFileSync(run(binary,'report').trim(), 'utf8');
    assert.doesNotMatch(feedback, /worker-private|lab\/|Atlas|Delta|gamma|alpha|approved|beta|private|grep|\.txt/);
    const { project, usage, coverage, runs } = JSON.parse(feedback);
    assert.equal(project.summary.releases, 2);
    assert.equal(project.summary.stable, project.summary.integration);
    assert.equal(project.counts.reject, 1);
    assert.equal(project.summary.additional_attempts, 2);
    assert.equal(project.summary.checks, 8);
    assert.equal(project.summary.failed_checks, 0);
    assert.equal(coverage.expected_managed_operations, project.counts['role-start'] + 4);
    assert.deepEqual(coverage.missing_operations, []);
    assert.equal(coverage.expected_managed_operations, runs.length);
    assert.equal(runs.filter(r => r.role === 'worker').length, 4);
    assert.ok(runs.every(r => r.assignment_bytes > 0));
    assert.ok(runs.every(r => r.hub_registered === true));
    assert.equal(usage.assignment_bytes, runs.reduce((sum,r) => sum + r.assignment_bytes, 0));
    const rejection = project.events.find(e => e.action === 'reject');
    const failed = project.tasks.find(t => t.id === rejection.task).attempts[0];
    assert.equal(failed.operation, rejection.operation);
    const rejected = runs.find(r => r.operation === rejection.operation);
    assert.ok(rejected.request_hooks > 0 && rejected.turns.length > 0);
    const folders = join(root, 'onp/runs');
    const originals = readdirSync(folders).filter(id => readFileSync(join(folders,id,'role'),'utf8') === 'worker').sort();
    renameSync(join(folders, originals[0]), join(root, 'unavailable-worker'));
    const partial = JSON.parse(readFileSync(run(binary,'report').trim(), 'utf8'));
    assert.deepEqual(partial.coverage.missing_operations, [rejection.operation]);
    assert.equal(partial.coverage.unavailable_runs, 1);
    assert.equal(partial.usage.request_hooks, usage.request_hooks - rejected.request_hooks);
    assert.deepEqual(partial.project, project);
    assert.equal(requests.length, requestCount);
    console.log('Project report linked consultations, attempts, rejection, recovery and two releases');
  } finally {
    await stopHost();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const scenarios = ['execution','incremental','stable','parallel','wrong-tier','pending','escape','limit','revision','malformed','unavailable'];
const selected = process.argv.slice(3);
for (const name of selected) assert.ok(scenarios.includes(name), `Unknown management scenario: ${name}`);
const pending = selected.length ? [...new Set(selected)] : scenarios;
// Run independent projects in bounded parallel slots, retaining individual outcomes.
const failures = [];
async function next() {
  while (pending.length) {
    const name = pending.shift();
    try {
      await fixture(name);
      console.log(`Management scenario passed: ${name}`);
    } catch (error) { failures.push(error); }
  }
}
await Promise.all([next(), next(), next()]);
if (failures.length) throw new AggregateError(failures, 'Management scenarios failed');
