// loop-driver: the host-independent driver, exercised end to end with the REAL loop-cli and a
// FAKE host (a small node script that acts as optimizer/verifier by calling loop-cli with
// $MI_LOOP_ACTOR). Temp dirs only; no GPU, no model, no git, no shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loopPath } from './round-loop.mjs';
import { validateHosts, hostFor, buildInvocation, hostSessionId, lockPathOf, DriverError, adapterBlock } from './loop-driver.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'loop-cli.mjs');
const DRIVER = join(HERE, 'loop-driver.mjs');
const GATE_HOOK = join(HERE, '..', 'agent', 'loop', 'host-examples', 'gate-hook.mjs');
const STOP_HOOK = join(HERE, '..', 'agent', 'loop', 'host-examples', 'stop-hook.mjs');
const SESSION = 'drv-root';
const APPROVAL = 'MI-G0G1-APPROVED: spec@r1 golden@r1 plan@r1';
const ROUTES = [{ provider: 'prov-a', model: 'model-a', model_identity: 'Model A' }, { provider: 'prov-b', model: 'model-b', model_identity: 'Model B' }];

// The fake host. Behaviour per role comes from env FAKE_OPTIMIZER / FAKE_VERIFIER:
// work (default) | noop | noop-bootstrap | noop-first | crash | hang; FAKE_BOOT_VERDICT=fail fails the bootstrap gate.
const FAKE_HOST = String.raw`
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
const opt = k => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : undefined; };
const { MI_LOOP_ACTOR: actor, MI_LOOP_ROLE: role, MI_LOOP_ROOT: root, MI_LOOP_CLI: CLI } = process.env;
const G = JSON.parse(process.env.MI_LOOP_CLI_ARGS);
const from = opt('prompt-from');
const prompt = from === 'stdin' ? readFileSync(0, 'utf8') : from === 'file' ? readFileSync(opt('brief'), 'utf8') : from === 'arg' ? opt('prompt') : '';
const runsFile = join(root, 'fake-runs.jsonl');
const previous = existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.actor === actor).length : 0;
appendFileSync(runsFile, JSON.stringify({ actor, role, model: opt('model'), host_role: opt('role'), argv, pid: process.pid, cwd: process.cwd(), from,
  adapter: prompt.includes('=== HOST ADAPTER'), repair: prompt.includes('=== REPAIR'), prompt_head: prompt.slice(0, 200), prompt_len: prompt.length,
  env: { session: process.env.MI_LOOP_SESSION, brief: process.env.MI_LOOP_BRIEF_FILE, extra: process.env.FAKE_EXTRA ?? null } }) + '\n');
const behavior = process.env['FAKE_' + role.toUpperCase()] ?? 'work';
const sha = s => createHash('sha256').update(s).digest('hex');
let n = 0;
const data = (name, value) => { const d = process.env.MI_LOOP_DATA_DIR; mkdirSync(d, { recursive: true }); const p = join(d, (n++) + '-' + name); writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value)); return p; };
function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...G, '--actor', actor, ...args], { encoding: 'utf8' });
  const out = JSON.parse(r.stdout);
  if (r.status !== 0) { console.error('loop-cli refused ' + args.join(' ') + ': ' + out.error); process.exit(5); }
  return out;
}
const FUNC = { id: 'functional-v0', commit: 'f00d001', code_object_sha256: sha('functional-co-1') };
const C1 = { id: 'c1', commit: 'c1-commit', code_object_sha256: sha('c1-co') };
const st = cli(['status']);
const boot = st.status.bootstrap?.status === 'BUILD';
if (behavior === 'hang') { setInterval(() => {}, 1e6); }
else if (behavior === 'crash') { console.error('fake host crash'); process.exit(7); }
else if (behavior === 'noop' || (behavior === 'noop-bootstrap' && boot) || (behavior === 'noop-first' && previous === 0)) { console.log('fake host did nothing'); process.exit(0); }
else if (role === 'optimizer') {
  for (const s of ['kernel-wiki', 'rocprof-report', 'mi355-profiling']) cli(['skill', '--name', s]);
  if (!boot) cli(['profile', '--data', data('profile.json', { kernel: st.status.champion, status: 'observed', path: data('capture.json', '{}'), analysis_path: data('analysis-out.json', '{}') })]);
  cli(['wiki', '--purpose', 'analysis', '--mode', 'get_page', '--page-id', 'mi350-page']);
  cli(['wiki', '--purpose', 'reference', '--mode', 'search', '--query', 'LDS MFMA recipe']);
  if (!boot) cli(['analyze', '--data', data('analysis.json', { summary: 'profile shows LDS bank conflicts',
    profile_directions: ['reuse-placement', 'writeback-overlap'].map((family, i) => ({ id: 'extra-' + i, mechanism_family: family, mechanism: 'profile-derived ' + family,
      profile_observation: 'synthetic', expected_effect: 'lower latency', falsifier: 'no change', resource_tradeoff: 'more registers', difference_from_wiki: 'distinct', wiki_ids: ['mi350-page'], status: 'proposed' })),
    proposals: [{ id: 'c1', mechanism: 'LDS padding', expected_effect: 'less LDS conflict', falsifier: 'no change', wiki_ids: ['mi350-page'],
      estimate: { bucket_class: 'latency', critical_path: 'unknown', resource_bound: 'unknown', bound_ns: null, bound_basis: 'unknown', unknown_reason: 'fake host: no same-arch figure', vs_baseline: 'unknown', decision: 'implement' } }] })]);
  const k = boot ? FUNC : C1;
  const isa = join(root, 'records', 'isa', k.id + '-' + actor + '.s'); mkdirSync(join(root, 'records', 'isa'), { recursive: true }); writeFileSync(isa, '; fake ISA dump for ' + k.id + '\n');
  const codegen = { registers: { vgpr: 64, agpr: 0, sgpr: 32 }, scratch_or_spill_bytes: 0, lds_bytes: 0, occupancy_waves: 'unknown', global_access_widths: 'fake host: not inspected', wait_placement_notes: 'fake host: not inspected', isa_artifact: isa, checked_by: actor };
  cli(['handoff', '--data', data('handoff.json', { candidate_ids: [k.id], summary: k.id + ' frozen (fake host)', candidates: [{ id: k.id, kernel: k, worktree: root, codegen }] })]);
  console.log('optimizer handed off ' + k.id);
} else {
  const b = cli(['brief', '--role', 'verifier']);
  for (const s of ['rocprof-report', 'mi355-profiling']) cli(['skill', '--name', s]);
  cli(['wiki', '--purpose', 'measurement', '--mode', 'get_page', '--page-id', 'mi350-page']);
  const fail = boot && process.env.FAKE_BOOT_VERDICT === 'fail';
  for (const c of b.candidates) {
    const verdict = fail ? { correctness: 'FAIL', measurement: 'NOT_RUN', mechanism: 'inconclusive' }
      : { correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: boot ? { m128: 1500, m4096: 30000 } : { m128: 500, m4096: 11000 }, ...(boot ? {} : { profile_path: data('vprof.json', '{}') }) };
    if (verdict.measurement === 'VALID') {
      verdict.fair_comparison = Object.fromEntries(['interleaved_ab', 'dispatcher_choice', 'cold_cache_rotation', 'clock_throttle_checked', 'profilers_off_in_timing', 'whole_chain', 'chained_drift'].map(k => [k, { status: 'unavailable', note: 'fake host: no GPU' }]));
      verdict.fair_comparison.resolved_runtime_path = { status: 'done', note: 'fake host: frozen identity', path: 'fake/' + c.id + '.co', code_object_sha256: c.kernel.code_object_sha256 };
      verdict.bound_check = { bound_ns: null, measured_ns: verdict.latency_ns, gap_note: 'fake host: no numeric bound' };
    }
    cli(['evidence', '--data', data('evidence.json', { round: st.status.round, spec_revision: 'spec@r1', golden_revision: 'golden@r1', kernel: c.kernel, evidence_path: data('ev.json', '{}'), ...verdict })]);
  }
  console.log('verifier recorded ' + b.candidates.length);
}
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mi-loop-driver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = join(dir, 'task'); mkdirSync(root);
  const wiki = join(dir, 'knowledge');
  for (const arch of ['mi350', 'mi400', 'common']) {
    const folder = join(wiki, 'wiki', arch); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${arch}-page.md`), `---\n${JSON.stringify({ id: `${arch}-page`, title: 'LDS MFMA recipe measurement', arch, confidence: 'experimental', tags: ['LDS'], type: 'technique' })}\n---\n# LDS measurement\nOnly this architecture.\n`);
  }
  const skills = join(dir, 'skills');
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling', 'mi450-pmc-collect']) {
    mkdirSync(join(skills, name, 'scripts'), { recursive: true });
    writeFileSync(join(skills, name, 'SKILL.md'), `# ${name}\nSynthetic fixture method.\n`);
  }
  const fake = join(dir, 'fake-host.mjs'); writeFileSync(fake, FAKE_HOST);
  const g = ['--root', root, '--session', SESSION, '--wiki-root', wiki, '--skills-root', skills];
  const f = {
    dir, root, wiki, skills, fake,
    cli(args, caller) {
      const env = { ...process.env }; delete env.MI_LOOP_ACTOR; if (caller) env.MI_LOOP_ACTOR = caller;
      const r = spawnSync(process.execPath, [CLI, ...g, ...args], { cwd: root, env, encoding: 'utf8' });
      return { code: r.status, out: JSON.parse(r.stdout) };
    },
    ok(args, caller) { const r = f.cli(args, caller); assert.equal(r.code, 0, JSON.stringify(r.out)); return r.out; },
    init(over = {}) {
      const cfg = { objective: 'gemm bf16 meets per-bucket latency targets on gfx950', target_gfx: 'gfx950', spec_revision: 'spec@r1', golden_revision: 'golden@r1', bootstrap: true,
        targets: [{ bucket: 'm128', max_ns: 600 }, { bucket: 'm4096', max_ns: 12000 }], max_rounds: 5, max_wall_seconds: 3600, optimizer_models: ROUTES, ...over };
      const p = join(dir, `config-${Math.random()}.json`); writeFileSync(p, JSON.stringify(cfg));
      return f.ok(['init', '--config', p, '--approval', APPROVAL]);
    },
    state: () => JSON.parse(readFileSync(loopPath(root, SESSION), 'utf8')),
    stateBytes: () => readFileSync(loopPath(root, SESSION), 'utf8'),
    driverDir: join(dirname(loopPath(root, SESSION)), 'driver'),
    runs: () => (existsSync(join(root, 'fake-runs.jsonl')) ? readFileSync(join(root, 'fake-runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []),
    log: () => readFileSync(join(dirname(loopPath(root, SESSION)), 'driver', 'driver.log.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    hosts(obj) { const p = join(dir, `hosts-${Math.random()}.json`); writeFileSync(p, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)); return p; },
    /** A fake-host entry; `from` chooses the prompt delivery mode. */
    entry(from = 'stdin', env = {}, extra = {}) {
      const tail = from === 'stdin' ? [] : from === 'file' ? ['--brief', '{brief_file}'] : ['--prompt', '{prompt}'];
      return { command: [process.execPath, fake, '--model', '{model}', '--role', '{role}', '--actor', '{actor}', '--prompt-from', from, ...tail], prompt: from, env, timeout_s: 120, ...extra };
    },
    driverArgs: hostsFile => [DRIVER, ...g, '--hosts', hostsFile, '--poll-ms', '400'],
    drive(hostsFile, extra = []) {
      return new Promise((res, rej) => {
        const env = { ...process.env }; delete env.MI_LOOP_ACTOR;
        const child = spawn(process.execPath, [...f.driverArgs(hostsFile), ...extra], { cwd: root, env });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
        child.on('error', rej);
        child.on('close', code => { let json = null; try { json = JSON.parse(out); } catch { /* asserted by caller */ } res({ code, out: json, raw: out, err, child }); });
        f.lastChild = child;
      });
    },
  };
  return f;
}
const waitFor = async (pred, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

test('bootstrap round 0 -> round 1 -> MET, a different model per round, each launched with its own hosts.json command', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ _comment: 'comments are ignored',
    models: {
      'prov-a/model-a': { ...f.entry('stdin', { FAKE_EXTRA: '{model}:{role}' }), command: [...f.entry('stdin').command, '--literal', 'x && echo pwned > pwned.txt', '$(touch owned)', '%PATH%;|'] },
      'Model B': { ...f.entry('file'), verifier: { prompt: 'arg', command: f.entry('arg').command } },
    } });
  const r = await f.drive(hosts);
  assert.equal(r.code, 0, r.err); assert.equal(r.out.result, 'done'); assert.equal(r.out.status, 'MET'); assert.equal(r.out.champion.id, 'c1');
  const runs = f.runs();
  assert.deepEqual(runs.map(x => [x.role, x.model, x.from]), [['optimizer', 'model-a', 'stdin'], ['verifier', 'model-b', 'arg'], ['optimizer', 'model-b', 'file'], ['verifier', 'model-a', 'stdin']]);
  assert.ok(runs.every(x => x.adapter && !x.repair && x.host_role === x.role && x.env.session === SESSION), 'every launch got the HOST ADAPTER prompt and the MI_LOOP_* env');
  assert.ok(runs.every(x => x.argv.includes(x.actor)), '{actor} placeholder expanded');
  assert.ok(runs.filter(x => x.role === 'optimizer').every(x => /^opt-[0-9a-f-]{36}$/.test(x.actor)) && runs.filter(x => x.role === 'verifier').every(x => /^ver-[0-9a-f-]{36}$/.test(x.actor)));
  assert.equal(new Set(runs.map(x => x.actor)).size, 4, 'fresh actor per round role');
  // argv passes literally (no shell): metacharacters reach the host untouched and run nothing.
  const lit = runs[0].argv;
  assert.deepEqual(lit.slice(lit.indexOf('--literal') + 1), ['x && echo pwned > pwned.txt', '$(touch owned)', '%PATH%;|']);
  assert.equal(existsSync(join(f.root, 'pwned.txt')) || existsSync(join(f.root, 'owned')), false);
  assert.equal(runs[0].env.extra, 'model-a:optimizer', 'placeholders in env values');
  const s = f.state();
  assert.deepEqual(s.optimizer_history.map(o => [o.model, o.status]), [['model-a', 'finished'], ['model-b', 'finished']]);
  assert.deepEqual(s.verifier_history.map(v => [v.model, v.optimizer_model, v.status]), [['model-b', 'model-a', 'finished'], ['model-a', 'model-b', 'finished']]);
  assert.equal(f.ok(['check']).ok, true);
  // Logs: JSONL with the whole sequence, per-actor prompt/stdout/stderr/run files, lock released.
  const events = f.log().map(e => e.event);
  for (const e of ['start', 'next', 'assign-optimizer', 'spawn', 'exit', 'finish-actor', 'register-verifier', 'settle', 'exit-driver']) assert.ok(events.includes(e), e);
  const optDir = join(f.driverDir, runs[0].actor);
  for (const name of ['prompt-1.md', 'stdout-1.log', 'stderr-1.log', 'run-1.json']) assert.ok(existsSync(join(optDir, name)), name);
  assert.match(readFileSync(join(optDir, 'stdout-1.log'), 'utf8'), /optimizer handed off functional-v0/);
  const prompt = readFileSync(join(optDir, 'prompt-1.md'), 'utf8');
  assert.match(prompt, /=== HOST ADAPTER/); assert.match(prompt, /ROUND_OPTIMIZER \(BOOTSTRAP round 0/);
  assert.match(prompt, /mi_wiki .*-> LOOP wiki/); assert.match(prompt, /mi_worker \/ mi_branch +-> NO CLI equivalent/);
  assert.match(prompt, /must NEVER run .*settle, stop, resume, init, assign-optimizer, register-verifier, next/);
  assert.match(prompt, new RegExp(`--actor ${runs[0].actor}`));
  const run = JSON.parse(readFileSync(join(optDir, 'run-1.json'), 'utf8'));
  assert.equal(run.status, 'finished'); assert.equal(run.exit_code, 0); assert.equal(run.host_key, 'prov-a/model-a');
  const verPrompt = readFileSync(join(f.driverDir, runs[1].actor, 'prompt-1.md'), 'utf8');
  assert.match(verPrompt, /LOOP evidence --data/); assert.doesNotMatch(verPrompt, /LOOP handoff --data/);
  assert.equal(existsSync(lockPathOf(f.root)), false);
});

test('failed bootstrap attempt is retried by the next model; hosts entry env selects the behaviour', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ models: { 'prov-a/model-a': f.entry('stdin'), 'prov-b/model-b': f.entry('stdin', { FAKE_BOOT_VERDICT: 'fail' }) } });
  const r = await f.drive(hosts);
  assert.equal(r.code, 0, r.err); assert.equal(r.out.status, 'MET');
  assert.deepEqual(f.runs().map(x => `${x.role}:${x.model}`), ['optimizer:model-a', 'verifier:model-b', 'optimizer:model-b', 'verifier:model-a', 'optimizer:model-a', 'verifier:model-b']);
  const s = f.state();
  assert.deepEqual(s.history.map(h => [h.round, h.bootstrap ?? false, h.outcome ?? (h.met ? 'met' : 'settled')]).slice(0, 2).map(x => x.slice(0, 2)), [[0, true], [0, true]]);
  assert.equal(s.bootstrap.status, 'DONE');
  assert.equal(f.ok(['check']).ok, true);
});

test('optimizer exits without handoff -> bounded repair of the SAME actor -> bootstrap retry; verifier repair re-runs the same verifier', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ models: { 'prov-a/model-a': f.entry('file', { FAKE_OPTIMIZER: 'noop-bootstrap', FAKE_VERIFIER: 'noop-first' }), 'prov-b/model-b': f.entry('stdin') } });
  const r = await f.drive(hosts);
  assert.equal(r.code, 0, r.err); assert.equal(r.out.status, 'MET');
  const runs = f.runs();
  const first = runs.filter(x => x.actor === runs[0].actor);
  assert.equal(first.length, 3, 'initial run + 2 repairs (default repair limit 2)');
  assert.deepEqual(first.map(x => x.repair), [false, true, true]);
  assert.match(readFileSync(join(f.driverDir, runs[0].actor, 'prompt-2.md'), 'utf8'), /=== REPAIR \(driver, attempt 1\/2\)[\s\S]*protocol repair 1\/2/);
  const s = f.state();
  assert.equal(s.history[0].outcome, 'protocol-incomplete'); assert.equal(s.history[0].bootstrap, true);
  assert.equal(s.optimizer_history[0].model, 'model-a'); assert.equal(s.optimizer_history[1].model, 'model-b', 'retry on the other model');
  // The bootstrap verifier (model-a) did nothing on its first run; the repair re-ran the same verifier id.
  const v = runs.filter(x => x.role === 'verifier' && x.model === 'model-a');
  assert.equal(v.length, 2); assert.equal(v[0].actor, v[1].actor); assert.deepEqual(v.map(x => x.repair), [false, true]);
  assert.ok(f.log().some(e => e.event === 'next' && e.action === 'repair_verifier'));
  assert.ok(f.log().some(e => e.event === 'round-closed' && e.outcome === 'protocol-incomplete'));
});

test('verifier on the optimizer\'s model is refused by the CLI; the driver exits 2 without stopping the loop', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ models: { 'prov-a/model-a': f.entry('stdin') } });
  const r = await f.drive(hosts);
  assert.equal(r.code, 2, r.err); assert.equal(r.out.result, 'error');
  assert.match(r.out.error, /No independent verifier could be registered/); assert.match(r.out.error, /different confirmed model/);
  assert.match(r.out.hint, /never stops the loop/);
  const s = f.state();
  assert.equal(s.status, 'RUNNING'); assert.ok(!s.verifier, 'no verifier registered'); assert.equal(s.optimizer.status, 'finished');
  assert.deepEqual(f.runs().map(x => x.role), ['optimizer'], 'no verifier process was spawned');
  assert.equal(existsSync(lockPathOf(f.root)), false);
});

test('driver restart mid-run continues from next (max-steps exit 4, then rerun to MET)', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ default: f.entry('stdin') });
  const first = await f.drive(hosts, ['--max-steps', '3']);
  assert.equal(first.code, 4, first.err); assert.equal(first.out.result, 'max-steps'); assert.equal(first.out.round, 1);
  assert.equal(existsSync(lockPathOf(f.root)), false);
  assert.equal(f.runs().length, 2);
  const second = await f.drive(hosts);
  assert.equal(second.code, 0, second.err); assert.equal(second.out.status, 'MET');
  const runs = f.runs();
  assert.equal(runs.length, 4); assert.equal(new Set(runs.map(x => x.actor)).size, 4);
  assert.equal(f.log().filter(e => e.event === 'start').length, 2);
});

test('a running actor left by a dead driver is reconciled (finish-actor interrupted) and repaired as the same actor; a live orphan blocks', async t => {
  const f = fixture(t);
  f.init();
  f.ok(['assign-optimizer', '--actor', 'opt-dead']); // the dead driver had assigned and spawned it
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  const runDir = join(f.driverDir, 'opt-dead'); mkdirSync(runDir, { recursive: true });
  // Live orphan first: the run file names a live pid on this host -> exit 2, nothing changed.
  writeFileSync(join(runDir, 'run-1.json'), JSON.stringify({ actor: 'opt-dead', pid: process.pid, host: hostname(), started_at: new Date().toISOString() }));
  const before = f.stateBytes();
  const hosts = f.hosts({ default: f.entry('stdin') });
  const blocked = await f.drive(hosts);
  assert.equal(blocked.code, 2, blocked.err); assert.match(blocked.out.error, /may still run .*pid \d+ is still alive/);
  assert.equal(f.stateBytes(), before, 'state untouched');
  // The process is gone: reconcile and continue.
  writeFileSync(join(runDir, 'run-1.json'), JSON.stringify({ actor: 'opt-dead', pid: dead, host: hostname(), started_at: new Date().toISOString() }));
  const r = await f.drive(hosts);
  assert.equal(r.code, 0, r.err); assert.equal(r.out.status, 'MET');
  const log = f.log();
  assert.ok(log.some(e => e.event === 'reconcile' && e.actor === 'opt-dead'));
  assert.ok(log.some(e => e.event === 'next' && e.action === 'repair_optimizer' && e.actor === 'opt-dead'));
  const runs = f.runs();
  assert.equal(runs[0].actor, 'opt-dead'); assert.equal(runs[0].repair, true);
  assert.equal(JSON.parse(readFileSync(join(runDir, 'run-1.json'), 'utf8')).reason, 'driver-died');
  assert.ok(existsSync(join(runDir, 'run-2.json')), 'repair attempt numbered after the dead one');
  const s = f.state(); assert.equal(s.optimizer_history[0].session_id, 'opt-dead'); assert.equal(s.optimizer_history[0].status, 'finished');
});

test('one driver per root: a live lock refuses, a stale lock from a dead pid is taken over', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ default: f.entry('stdin') });
  const lock = lockPathOf(f.root);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), session: 'other', started_at: 'x' }));
  const r = await f.drive(hosts);
  assert.equal(r.code, 2); assert.match(r.out.error, /Another loop-driver holds/);
  assert.ok(existsSync(lock), 'a foreign lock is never removed');
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
  writeFileSync(lock, JSON.stringify({ pid: dead, host: hostname(), session: 'other', started_at: 'x' }));
  const r2 = await f.drive(hosts, ['--max-steps', '1']);
  assert.equal(r2.code, 4, r2.err);
  assert.ok(f.log().some(e => e.event === 'stale-lock-removed'));
  assert.equal(existsSync(lock), false);
});

test('a human stop while a host runs interrupts it (poll sees interrupt[]): finish-actor interrupted, exit 3', async t => {
  const f = fixture(t);
  f.init();
  const hosts = f.hosts({ default: f.entry('stdin', { FAKE_OPTIMIZER: 'hang' }) });
  const running = f.drive(hosts);
  assert.ok(await waitFor(() => f.runs().length === 1), 'host started');
  f.ok(['stop', '--reason', 'human_pause', '--detail', 'operator pause']);
  const r = await running;
  assert.equal(r.code, 3, r.err); assert.equal(r.out.result, 'stopped'); assert.equal(r.out.stop.reason, 'human_pause');
  const s = f.state(); assert.equal(s.optimizer.status, 'interrupted');
  assert.ok(f.log().some(e => e.event === 'kill' && e.reason === 'interrupt'));
  assert.ok(await waitFor(() => !alive(f.runs()[0].pid), 10000), 'hung host process was terminated');
});

test('SIGINT to the driver kills the running host, records finish-actor interrupted, releases the lock, exits 130', { skip: process.platform === 'win32' ? 'Windows cannot deliver SIGINT to another process (child.kill terminates it); the dead-driver reconciliation test covers this path there' : false }, async t => {
  const f = fixture(t);
  f.init();
  const running = f.drive(f.hosts({ default: f.entry('stdin', { FAKE_OPTIMIZER: 'hang' }) }));
  assert.ok(await waitFor(() => f.runs().length === 1), 'host started');
  f.lastChild.kill('SIGINT');
  const r = await running;
  assert.equal(r.code, 130, r.err); assert.equal(r.out.result, 'interrupted');
  const s = f.state(); assert.equal(s.optimizer.status, 'interrupted'); assert.equal(s.status, 'RUNNING', 'SIGINT never stops the loop');
  assert.ok(await waitFor(() => !alive(f.runs()[0].pid), 10000));
  assert.equal(existsSync(lockPathOf(f.root)), false);
  const again = await f.drive(f.hosts({ default: f.entry('stdin') }));
  assert.equal(again.code, 0, again.err); assert.equal(again.out.status, 'MET', 'restart repairs the interrupted optimizer and finishes');
});

test('host timeout -> failed; wall budget kills the host -> interrupted -> done BUDGET_EXHAUSTED', async t => {
  const f = fixture(t);
  f.init({ bootstrap: { max_attempts: 1 } });
  const r = await f.drive(f.hosts({ default: f.entry('stdin', { FAKE_OPTIMIZER: 'hang' }, { timeout_s: 1, kill_grace_s: 1 }) }), ['--repair-limit', '0']);
  assert.equal(r.code, 3, r.err); assert.equal(r.out.stop.code, 'bootstrap-baseline-failed');
  assert.equal(f.state().optimizer_history[0].status, 'failed');
  assert.ok(f.log().some(e => e.event === 'kill' && e.reason === 'timeout'));

  const g = fixture(t);
  g.init({ max_wall_seconds: 4 });
  const w = await g.drive(g.hosts({ default: g.entry('stdin', { FAKE_OPTIMIZER: 'hang' }) }));
  assert.equal(w.code, 0, w.err); assert.equal(w.out.result, 'done'); assert.equal(w.out.status, 'BUDGET_EXHAUSTED');
  assert.equal(g.state().optimizer_history[0].status, 'interrupted');
  assert.ok(g.log().some(e => e.event === 'kill' && ['wall', 'interrupt'].includes(e.reason)));
});

test('hosts.json validation: every problem is reported, exit 2, nothing written', async t => {
  const f = fixture(t);
  f.init();
  const before = f.stateBytes();
  const bad = [
    ['{not json', /not valid JSON/],
    [[], /must hold a JSON object/],
    [{}, /models is required/],
    [{ models: { x: { command: 'claude -p' } } }, /argv ARRAY of strings \(never a shell string\)/],
    [{ models: { x: { command: [] } } }, /non-empty argv ARRAY/],
    [{ models: { x: { command: ['a', 1] } } }, /argv ARRAY of strings/],
    [{ models: { x: { command: ['a', '{bogus}'] } } }, /unknown placeholder \{bogus\}/],
    [{ models: { x: { command: ['a'], prompt: 'pipe' } } }, /prompt must be stdin\|arg\|file/],
    [{ models: { x: { command: ['a'], prompt: 'arg' } } }, /needs a \{prompt\} element/],
    [{ models: { x: { command: ['a'], prompt: 'file' } } }, /needs \{brief_file\}/],
    [{ models: { x: { command: ['a'], timeout_s: -1 } } }, /timeout_s must be a positive number/],
    [{ models: { x: { command: ['a'], env: { MI_LOOP_ACTOR: 'me' } } } }, /MI_LOOP_\* variables are set by the driver/],
    [{ models: { x: { command: ['a'], env: { A: 1 } } } }, /env\.A must be a string/],
    [{ models: { x: { command: ['a'], shell: true } } }, /models\["x"\]\.shell is not a known key/],
    [{ models: { x: { command: ['a'], verifier: { prompt: 'arg' } } } }, /\(verifier\)\.command: prompt "arg" needs a \{prompt\} element/],
    [{ models: {}, extra: 1 }, /hosts\.extra is not a known key/],
  ];
  for (const [content, pattern] of bad) {
    const r = await f.drive(f.hosts(content));
    assert.equal(r.code, 2, `${JSON.stringify(content)}: ${r.err}`); assert.match(r.out.error, pattern, JSON.stringify(content));
  }
  const multi = await f.drive(f.hosts({ models: { x: { command: 'a', prompt: 'nope' }, y: { command: ['b', '{nope}'] } } }));
  assert.match(multi.out.error, /models\["x"\]\.command[\s\S]*models\["y"\]\.command: unknown placeholder/, 'all entries reported at once');
  const missing = await f.drive(join(f.dir, 'no-such-hosts.json'));
  assert.equal(missing.code, 2); assert.match(missing.out.error, /Cannot read hosts file/);
  const usage = spawnSync(process.execPath, [DRIVER, '--root', f.root, '--hosts', 'x.json'], { encoding: 'utf8' });
  assert.equal(usage.status, 2); assert.match(JSON.parse(usage.stdout).error, /--session is required/);
  assert.equal(f.stateBytes(), before); assert.equal(existsSync(f.driverDir), false); assert.equal(existsSync(lockPathOf(f.root)), false);
  assert.doesNotThrow(() => validateHosts({ models: { ok: { command: ['x'], optimizer: { command: ['y', '{prompt}'], prompt: 'arg' } } } }), 'a role override may change the prompt mode');
  assert.throws(() => validateHosts({ models: { x: { command: ['a', '{model}'], timeout_s: 1e9 } } }), DriverError);
});

test('--dry-run prints the exact argv/env without spawning, assigning or writing anything', async t => {
  const f = fixture(t);
  f.init();
  const before = f.stateBytes();
  const hosts = f.hosts({ models: { 'prov-a/model-a': { ...f.entry('file'), model_arg: 'alias-a', command: [...f.entry('file').command, '--m', '{model_arg}', '--sid', '{host_session}', '--route', '{route}', '--root', '{task_root}'], repair_command: [...f.entry('file').command, '--resume', '{host_session}'] } } });
  const r = await f.drive(hosts, ['--dry-run']);
  assert.equal(r.code, 0, r.err); assert.equal(r.out.dry_run, true); assert.equal(r.out.next_preview.action, 'start_optimizer');
  const sp = r.out.spawn;
  assert.match(sp.actor, /^opt-[0-9a-f-]{36}$/);
  assert.equal(sp.argv[0], process.execPath); assert.equal(sp.argv[1], f.fake);
  assert.deepEqual(sp.argv.slice(2, 8), ['--model', 'model-a', '--role', 'optimizer', '--actor', sp.actor]);
  assert.equal(sp.argv[sp.argv.indexOf('--brief') + 1], sp.brief_file);
  assert.equal(sp.argv[sp.argv.indexOf('--m') + 1], 'alias-a');
  assert.equal(sp.argv[sp.argv.indexOf('--sid') + 1], hostSessionId(SESSION, sp.actor));
  assert.equal(sp.argv[sp.argv.indexOf('--route') + 1], 'prov-a/model-a');
  assert.equal(sp.argv[sp.argv.indexOf('--root') + 1], f.root);
  assert.equal(sp.env.MI_LOOP_ACTOR, sp.actor); assert.equal(sp.env.MI_LOOP_ROLE, 'optimizer'); assert.equal(sp.env.MI_LOOP_SESSION, SESSION); assert.equal(sp.env.MI_LOOP_ROOT, f.root);
  assert.equal(sp.prompt_mode, 'file'); assert.equal(sp.cwd, f.root);
  assert.deepEqual(f.runs(), [], 'nothing spawned');
  assert.equal(f.stateBytes(), before, 'nothing assigned');
  assert.equal(existsSync(f.driverDir), false, 'no files written'); assert.equal(existsSync(lockPathOf(f.root)), false);
  assert.match(hostSessionId('s', 'a'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(hostSessionId('s', 'a'), hostSessionId('s', 'a'));
});

test('no shell anywhere: every spawn passes an argv array with shell:false', () => {
  for (const file of [DRIVER, GATE_HOOK, STOP_HOOK]) {
    const src = readFileSync(file, 'utf8');
    assert.ok(!/shell:\s*true/.test(src), `${file}: shell:true`);
    const imports = [...src.matchAll(/import \{([^}]*)\} from 'node:child_process'/g)].flatMap(m => m[1].split(',').map(s => s.trim()));
    assert.ok(imports.length && imports.every(n => ['spawn', 'spawnSync'].includes(n)), `${file}: child_process imports ${imports}`);
    const calls = [...src.matchAll(/\bspawn(?:Sync)?\(/g)].length;
    const guarded = [...src.matchAll(/shell:\s*false/g)].length;
    assert.ok(calls > 0 && guarded >= calls, `${file}: ${calls} spawn calls, ${guarded} shell:false`);
  }
  const inv = buildInvocation({ rootDir: '/r', session: 's', actorGlobalArgs: [] }, { entry: { command: ['tool', '{prompt}'], prompt: 'arg' }, route: ROUTES[0], role: 'optimizer', actor: 'opt-1', prompt: 'a "quoted" $(x) && y', briefFile: '/b.md' });
  assert.deepEqual(inv.argv, ['tool', 'a "quoted" $(x) && y'], 'the prompt is one argv element');
});

test('example hosts file validates; example hooks: closed on state/sealed writes, gate refusals block, fail open on CLI crash, Stop only for the root', async t => {
  const example = JSON.parse(readFileSync(join(HERE, '..', 'agent', 'loop', 'host-examples', 'driver-hosts.example.json'), 'utf8'));
  validateHosts(example);
  JSON.parse(readFileSync(join(HERE, '..', 'agent', 'loop', 'host-examples', 'claude-code.settings.example.json'), 'utf8'));
  const f = fixture(t);
  f.init();
  f.ok(['assign-optimizer', '--actor', 'opt-h']);
  const hook = (script, input, env) => {
    const e = { ...process.env, MI_LOOP_ROOT: f.root, MI_LOOP_SESSION: SESSION, ...env };
    for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
    const r = spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: e });
    return { code: r.status, err: r.stderr };
  };
  const asOpt = { MI_LOOP_ACTOR: 'opt-h', MI_LOOP_ROLE: 'optimizer' };
  const stateFile = loopPath(f.root, SESSION);
  let h = hook(GATE_HOOK, { tool_name: 'Write', tool_input: { file_path: stateFile }, cwd: f.root }, { ...asOpt, MI_LOOP_CLI: join(f.dir, 'missing-cli.mjs') });
  assert.equal(h.code, 2); assert.match(h.err, /loop-owned/, 'closed even when the CLI is unavailable');
  h = hook(GATE_HOOK, { tool_name: 'Read', tool_input: { file_path: join(f.root, 'records', 'sealed', 'hidden.json') }, cwd: f.root }, asOpt);
  assert.equal(h.code, 2); assert.match(h.err, /only by the independent verifier/);
  h = hook(GATE_HOOK, { tool_name: 'Bash', tool_input: { command: `node "${CLI}" --root "${f.root}" --session ${SESSION} --actor opt-h settle` }, cwd: f.root }, asOpt);
  assert.equal(h.code, 2); assert.match(h.err, /settle is root\/driver-only/);
  h = hook(GATE_HOOK, { tool_name: 'Bash', tool_input: { command: `node "${CLI}" --root "${f.root}" --session ${SESSION} --actor opt-h wiki --purpose analysis --mode search --query "next settle"` }, cwd: f.root }, asOpt);
  assert.equal(h.code, 0, h.err);
  h = hook(GATE_HOOK, { tool_name: 'Write', tool_input: { file_path: join(f.root, 'kernel.hip') }, cwd: f.root }, asOpt);
  assert.equal(h.code, 2); assert.match(h.err, /wiki gate/, 'the real loop-cli gate refuses code edits before receipts');
  h = hook(GATE_HOOK, { tool_name: 'Write', tool_input: { file_path: join(f.root, 'kernel.hip') }, cwd: f.root }, { ...asOpt, MI_LOOP_CLI: join(f.dir, 'missing-cli.mjs') });
  assert.equal(h.code, 0); assert.match(h.err, /FAIL-OPEN/);
  h = hook(GATE_HOOK, { tool_name: 'Write', tool_input: { file_path: join(f.root, 'notes.md') }, cwd: f.root }, { MI_LOOP_ROOT: undefined, MI_LOOP_SESSION: undefined });
  assert.equal(h.code, 0, 'not a loop session');
  // Stop hook: actors may always stop; the root is held while the loop runs, with loop protection.
  assert.equal(hook(STOP_HOOK, { session_id: 'cc-1' }, asOpt).code, 0);
  const sid = `cc-${Math.random()}`;
  const rootEnv = { MI_LOOP_ACTOR: undefined, MI_LOOP_ROLE: 'root' };
  // AskUserQuestion reaches the real loop-cli gate: refused while RUNNING, recorded for the audit.
  h = hook(GATE_HOOK, { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'which direction?' }] }, cwd: f.root }, asOpt);
  assert.equal(h.code, 2); assert.match(h.err, /no routine human questions/); assert.match(h.err, /HUMAN POLICY\./);
  assert.deepEqual(f.state().question_attempts.map(q => [q.actor, q.tool]), [['opt-h', 'ask_user_question']]);
  h = hook(STOP_HOOK, { session_id: sid, stop_hook_active: false }, rootEnv);
  assert.equal(h.code, 2); assert.match(h.err, /not finished .*next action: wait_optimizer/);
  assert.match(h.err, /Continue per `next`/); assert.match(h.err, /do not end your turn with a question/);
  assert.match(h.err, /loop-cli decision --topic T --chosen C/); assert.match(h.err, /ONLY for the four human checkpoints/);
  assert.equal(hook(STOP_HOOK, { session_id: sid, stop_hook_active: true }, rootEnv).code, 2);
  assert.equal(hook(STOP_HOOK, { session_id: sid, stop_hook_active: true }, rootEnv).code, 2);
  h = hook(STOP_HOOK, { session_id: sid, stop_hook_active: true }, rootEnv);
  assert.equal(h.code, 0); assert.match(h.err, /allowing the stop after 3 consecutive blocks/);
  f.ok(['stop', '--reason', 'human_pause', '--detail', 'done for today']);
  assert.equal(hook(STOP_HOOK, { session_id: sid, stop_hook_active: false }, rootEnv).code, 0, 'stopped loop: allowed');
  h = hook(STOP_HOOK, { session_id: sid }, { ...rootEnv, MI_LOOP_CLI: join(f.dir, 'missing-cli.mjs') });
  assert.equal(h.code, 0); assert.match(h.err, /FAIL-OPEN/);
});

test('HOST ADAPTER states the human policy, allows decision for both roles; examples deny AskUserQuestion; gate hook maps it', async () => {
  const ctx = { rootDir: '/task', session: 's1', actorGlobalArgs: ['--root', '/task', '--session', 's1'] };
  for (const role of ['optimizer', 'verifier']) {
    const text = adapterBlock(ctx, role, `${role}-1`);
    const may = text.split('\n').find(l => l.startsWith('Commands you MAY run:'));
    assert.match(may, /\bdecision\b/, role); assert.match(may, /\bgate\b/);
    assert.match(text, /mi_loop decision +-> LOOP decision --topic T --chosen C/);
    assert.match(text, /Asking is impossible/); assert.match(text, /Do not ask questions/);
    assert.match(text, /Write every such decision with LOOP decision/); assert.match(text, /protocol violation/);
    const start = text.split('\n').indexOf('HUMAN POLICY in this headless run:');
    const policyLines = text.split('\n').slice(start, text.split('\n').findIndex((l, i) => i > start && !l.startsWith('  ')));
    assert.ok(policyLines.length >= 6 && policyLines.length <= 8, `${role}: ${policyLines.length} policy lines`);
  }
  assert.match(adapterBlock(ctx, 'optimizer', 'o'), /direction\/proposals .*worst-target bucket/);
  assert.match(adapterBlock(ctx, 'optimizer', 'o'), /block_kind "permission"\|"safety"\|"budget"/);
  assert.match(adapterBlock(ctx, 'verifier', 'v'), /measurement details within the frozen protocol/);
  const example = JSON.parse(readFileSync(join(HERE, '..', 'agent', 'loop', 'host-examples', 'driver-hosts.example.json'), 'utf8'));
  validateHosts(example);
  for (const [key, entry] of Object.entries(example.models).filter(([, e]) => e.command[0] === 'claude')) {
    for (const argv of [entry.command, entry.repair_command, entry.verifier?.command, entry.optimizer?.command].filter(Boolean)) {
      const i = argv.indexOf('--disallowedTools');
      assert.ok(i > 0 && argv[i + 1].split(',').includes('AskUserQuestion'), `${key}: ${argv.join(' ')}`);
      assert.equal(argv.filter(a => a === '--disallowedTools').length, 1, `${key}: one --disallowedTools`);
    }
  }
  const settings = JSON.parse(readFileSync(join(HERE, '..', 'agent', 'loop', 'host-examples', 'claude-code.settings.example.json'), 'utf8'));
  assert.ok(settings.permissions.deny.includes('AskUserQuestion'));
  assert.ok(settings.hooks.PreToolUse[0].matcher.split('|').includes('AskUserQuestion'));
  const { mapTool } = await import(pathToFileURL(GATE_HOOK).href);
  assert.deepEqual(mapTool('AskUserQuestion', { questions: [] }), { tool: 'ask_user_question', args: { questions: [] } });
});

test('hostFor resolves provider/model, then model_identity, then default; role overrides merge', () => {
  const hosts = validateHosts({ models: { 'prov-a/model-a': { command: ['a'], verifier: { command: ['va'], env: { V: '1' } }, env: { E: '1' } }, 'model b': { command: ['b'] } }, default: { command: ['d'] } });
  assert.equal(hostFor(hosts, ROUTES[0], 'optimizer').entry.command[0], 'a');
  const v = hostFor(hosts, ROUTES[0], 'verifier').entry; assert.equal(v.command[0], 'va'); assert.deepEqual(v.env, { E: '1', V: '1' });
  assert.equal(hostFor(hosts, ROUTES[1], 'optimizer').key, 'model b', 'normalized model_identity match');
  assert.equal(hostFor(hosts, { provider: 'p', model: 'z', model_identity: 'Z' }, 'optimizer').key, 'default');
  assert.equal(hostFor({ models: {} }, ROUTES[0], 'optimizer'), null);
});

test('hosts.json: {host_session} in command without a repair_command is refused (a second process with the same --session-id is rejected by Claude Code)', () => {
  const entry = extra => ({ models: { 'p/m': { command: ['claude', '-p', '--session-id', '{host_session}'], prompt: 'stdin', ...extra } } });
  assert.throws(() => validateHosts(entry({})), /uses \{host_session\} but no repair_command/);
  assert.doesNotThrow(() => validateHosts(entry({ repair_command: ['claude', '-p', '--resume', '{host_session}'] })));
  assert.doesNotThrow(() => validateHosts({ models: { 'p/m': { command: ['claude', '-p'], prompt: 'stdin' } } }));
});
