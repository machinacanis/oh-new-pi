import { startHost } from './host.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const binary = resolve(process.argv[2] ?? 'target/debug/onp');
const root = mkdtempSync(join(tmpdir(), 'onp-guards-'));
const cwd = join(root, 'repo');
const env = { HOME:root, PATH:process.env.PATH, XDG_STATE_HOME:root, OMP_DAEMON_DIR:join(root,'daemon'), ONP_UNTRUSTED:'denied' };
const stop = await startHost(binary, env);
const run = (file, args, options={}) => execFileSync(file,args,{cwd,env,encoding:'utf8',stdio:'pipe',...options});
const cli = (...args) => JSON.parse(run(binary,args));
const history = () => cli('history').events.filter(e=>e.action==='check-start');
const check = ['--reviewer','independent','--environment','local','--','node','-e',`
  const fs=require('node:fs'), assert=require('node:assert/strict');
  assert.equal(process.env.ONP_CHECK_ACTION, 'accept');
  assert.ok(!process.env.ONP_EVENTS && !process.env.ONP_UNTRUSTED);
  assert.ok(!fs.existsSync(${JSON.stringify(root)}));
  assert.equal(fs.readFileSync('out/value','utf8'),'v1');
  assert.equal(fs.readFileSync('provider','utf8'),'contract');
`];
try {
  mkdirSync(cwd);
  const git = (...args) => run('git',args);
  git('init','-q'); git('config','user.name','Test'); git('config','user.email','test@example.invalid');
  writeFileSync(join(cwd,'provider'),'contract');
  git('add','provider'); git('commit','-qm','base');
  cli('init','Guard execution');
  cli('node','provider','provider','--domain','core','--file','provider');
  cli('node','feature','feature','--domain','ui','--uses','provider');
  cli('node','provider','provider','--domain','core','--file','provider','--uses','feature');
  const task = (id,scope='out') => cli('task',id,'Write value','--node','feature','--owner','ui','--scope',scope,'--accept','value is v1');
  task('one');
  cli('decide','format','value format','--node','feature','--author','lead','--reason','requirement');
  const revision = cli('plan').revision;
  for (const args of [['approve','format','1','user'],['start','one','any'],['accept','one',...check],['orchestrate','--if-revision',String(revision),...check],['release',...check],['budget','--slots','50'],['agent','--confirmed','--','dispatch','one']]) {
    assert.throws(()=>run(binary,['agent','--',...args]),/requires a trusted operator|not a project operation/);
  }
  assert.equal(cli('plan').revision,revision);
  assert.deepEqual(cli('plan').selected,[]);
  cli('--at-revision',String(revision),'approve','format','1','user');
  const {card,workspace}=cli('start','one','implementer');
  const attempt=card.attempt.id;
  const edit = (files,...args) => run(binary,['agent','--changes','--',...args],
    {cwd:workspace,env:{...env,ONP_WORKER:attempt,ONP_ROLE:'worker'},input:JSON.stringify(files)});
  const file={path:'out/value',content:'v1'};
  mkdirSync(join(workspace,'out'));
  symlinkSync(cwd,join(workspace,'out/link'));
  for (const path of ['provider','out/../provider','out/link/provider','out/.git/config']) {
    assert.throws(()=>edit([file,{path,content:'forbidden'}]),/scope|unsafe/);
    assert.throws(()=>readFileSync(join(workspace,'out/value')),/ENOENT/);
  }
  assert.throws(()=>edit([file],'release',...check),/unavailable/);
  assert.equal(readFileSync(join(cwd,'provider'),'utf8'),'contract');
  rmSync(join(workspace,'out/link'));
  edit([file],'handoff','v1 written');
  cli('submit','one',attempt);
  assert.throws(()=>edit([{...file,content:'late'}]),/no longer active/);
  assert.throws(()=>run(binary,['accept','one',...check],{env:{...env,ONP_ROLE:'lead'}}),/Director/);
  assert.deepEqual(history(),[]);
  const concurrent = await Promise.allSettled([0,1].map(()=>{
    const proc=promisify(execFile)(binary,['accept','one',...check],{cwd,env});
    proc.child.stdin.end(); return proc;
  }));
  const passed=concurrent.filter(s=>s.status==='fulfilled');
  assert.equal(passed.length,1,concurrent.map(s=>s.reason?.message).join('\n'));
  assert.match(concurrent.find(s=>s.status==='rejected').reason.message,/reserved|cannot accept/);
  const receipt=JSON.parse(passed[0].value.stdout).verification;
  assert.equal(history().length,1);
  assert.throws(()=>cli('merge','one',...check.slice(0,5),'true'),/already performed/);
  assert.equal(cli('merge','one',...check).verification.grant,receipt.grant);
  assert.equal(cli('release',...check).evidence.verification.coverage.one.grant,receipt.grant);
  assert.equal(history().length,1);
  cli('contract','changed','new upstream constraint','--node','provider');
  assert.throws(()=>cli('recheck','one',...check.slice(0,5),'false'),/check failed/);
  assert.throws(()=>cli('recheck','one',...check),/already failed/);
  assert.equal(history().length,2);
  assert.equal(cli('summary').tasks.one.last_check.passed,false);
  cli('contract','changed','updated upstream constraint','--node','provider');
  const repaired=cli('recheck','one',...check.slice(0,5),'grep','-qx','v1','out/value');
  assert.notEqual(repaired.verification.key,receipt.key);
  assert.equal(history().length,3);
  console.log('Gate: human authority, cyclic graph, scope, revocation, single execution under contention, failure lock and upstream evidence passed');
} finally { await stop(); rmSync(root,{recursive:true,force:true}); }
