import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from './index.mjs';
import { loopPath } from './round-loop.mjs';
import { withEstimate, withFair } from './estimate-fixtures.mjs';

const testProfileDirections = () => ['reuse-placement', 'writeback-overlap'].map((family, i) => ({
  id: `extra-${i}`, mechanism_family: family, mechanism: `profile-derived ${family}`,
  profile_observation: 'synthetic fixture profile observation', expected_effect: 'lower uncovered latency', falsifier: 'no signal change',
  resource_tradeoff: 'live registers/buffers may increase', difference_from_wiki: 'distinct from wiki LDS padding and work decomposition',
  wiki_ids: ['mi350-page'], status: 'proposed',
}));

function fixture(t, rotate = false) {
  const dir = mkdtempSync(join(tmpdir(), 'mi-fixed-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wiki = join(dir, 'knowledge');
  for (const arch of ['mi350', 'mi400', 'common']) {
    const folder = join(wiki, 'wiki', arch); mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${arch}-page.md`), `---\n${JSON.stringify({ id: `${arch}-page`, title: 'LDS MFMA recipe measurement', arch, confidence: 'experimental', tags: ['LDS'], type: 'technique' })}\n---\n# LDS measurement\nOnly this architecture. Keep qualifiers.\n`);
  }
  const events = [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'MI-INTAKE MI-SINGLE-LOOP' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'MI-G0G1-APPROVED: config/spec/plan@r1' }] } }];
  const actors = new Map(), hooks = new Map(), dirs = new Map(), contexts = new Map(), appended = [];
  const mk = (id, parent) => {
    const toolMap = new Map();
    const session = { header: { cwd: dir, parentSession: parent }, snapshotEvents: () => id === 'main' ? events : [],
      append: (type, data) => { appended.push(type); if (id === 'main') events.push({ type, data }); } };
    const agent = { id, status: 'running', session, ctx: { tools: { register: def => {
      if (toolMap.has(def.name)) throw new Error('duplicate ' + def.name);
      toolMap.set(def.name, def); return () => toolMap.delete(def.name);
    } }, systemPrompt: { context: entry => { contexts.set(id, entry); return () => contexts.delete(id); } } }, toolMap };
    actors.set(id, agent); return agent;
  };
  const root = mk('main'); root.options = { provider: 'mock', model: 'controller' };
  const requests = [], completions = new Map();
  const llm = { resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }), resolveCallConfig: async () => ({}) };
  const modelSelection = { allowedModelsFor: () => ['model-a','model-b','verifier-c'].map(model => ({ provider: 'mock', model })) };
  const subagents = { getProvider: () => ({ inheritsParentContext: false, capabilities: { agentOptions: true } }), startActivation: async spec => {
    requests.push(spec); const a = mk(spec.childId, 'main'); a.options = spec.request.agentOptions; a.session.header.cwd = spec.request.cwd; hooks.get('agent/created')({ agent: a });
    let resolveResult; const result = new Promise(r => { resolveResult = r; }); completions.set(a.id, () => { a.status = 'idle'; resolveResult({ stopReason: 'completed', output: [] }); });
    return { childId: a.id, result, dispose: async () => completions.get(a.id)?.() };
  } };
  const ctx = { logger: { warn: () => {} }, on: (name, fn) => hooks.set(name, fn), effect: cb => { cb(); },
    get: name => name === 'llm' ? llm : name === 'subagentModelSelection' ? modelSelection : name === 'subagents' ? subagents : name === 'workingDirectory' ? { get: s => dirs.get(s) ?? s.header.cwd } : undefined,
    agents: { list: () => [...actors.values()], get: id => actors.get(id) },
    agentTeams: { tryMembership: a => a === root ? { role: 'lead', root, name: 'lead' } : undefined,
      listTasks: () => [], listMembers: () => [{ id: 'main', role: 'lead' }] } };
  const skillsDir = join(dir, 'skills');
  for (const name of ['kernel-wiki', 'rocprof-report', 'mi355-profiling', 'mi450-pmc-collect']) { mkdirSync(join(skillsDir, name, 'scripts'), { recursive: true }); writeFileSync(join(skillsDir, name, 'SKILL.md'), `# ${name}\nSynthetic fixture method.\n`); writeFileSync(join(skillsDir, name, 'scripts', 'run.py'), '# fixture'); }
  apply(ctx, { skillsRoot: skillsDir, kernelWikiRoot: wiki, autoAdvance: false, requireOptimizerRotation: rotate, loopRootPointerDirectory: join(dir, 'pointers') });
  const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
  const call = async (agent, name, args) => agent.toolMap.get(name).execute(args, { agent });
  const gate = (agent, name, args) => hooks.get('tools/pre-execute')({ agent, name, arguments: args }, async () => ({ kind: 'allow' }));
  const child = async (id, parent = 'main', cwd = dir) => { const a = mk(id, parent); a.session.header.cwd = cwd; a.options = { ...(actors.get(parent)?.options ?? root.options) }; hooks.get('agent/created')({ agent: a }); await tick(); return a; };
  const config = { objective: 'Improve this kernel on gfx950 in every bucket', target_gfx: 'gfx950', spec_revision: 'spec-r1', golden_revision: 'golden-r1',
    functional_kernel: { id: 'base', commit: 'base-commit', code_object_sha256: 'base-object' },
    targets: [{ bucket: 'small', baseline_ns: 1000, max_ns: 600 }, { bucket: 'large', baseline_ns: 10000, max_ns: 6000 }], max_rounds: 5, max_wall_seconds: 3600 };
  const wikiReady = async (agent, purpose) => {
    await call(agent, 'mi_wiki', { mode: 'get_page', purpose, page_id: 'mi350-page' });
    if (purpose !== 'measurement') await call(agent, 'mi_wiki', { mode: 'search', purpose: 'reference', query: 'MFMA recipe' });
  };
  const files = name => { const p = join(dir, name); writeFileSync(p, '{}'); return p; };
  const skillsReady = async (agent, names) => { for (const name of names) await call(agent, 'mi_skill', { name }); };
  return { skillsReady, appended, pointerDir: join(dir, 'pointers'), dir, root, ctx, config, actors, contexts, dirs, events, call, gate, tick, child, wikiReady, files, requests, completions };
}

test('fixed-round tools are scoped, require human init, gate all participants, and continue automatically', async t => {
  const f = fixture(t); await f.tick();
  assert.ok(f.root.toolMap.has('mi_loop') && f.root.toolMap.has('mi_wiki'));
  const init = await f.call(f.root, 'mi_loop', { action: 'init', data: f.config });
  assert.equal(init.stage, 'PROFILE');
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'init', data: { ...f.config, objective: 'study reference' } }), /already exists/);
  assert.match((await f.gate(f.root, 'ask_user_question', {})).reason, /no routine human/);
  assert.match((await f.gate(f.root, 'write', { file_path: 'kernel.hip' })).reason, /code edits wait/);
  await f.call(f.root, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('base-profile.json') } });
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'analyze', data: {} }), /wiki gate/);
  await f.wikiReady(f.root, 'analysis');
  const proposals = [{ id: 'c1', mechanism: 'LDS padding', expected_effect: 'less LDS conflict', falsifier: 'no change', wiki_ids: ['mi350-page'] },
    { id: 'c2', mechanism: 'different work decomposition', expected_effect: 'more overlap', falsifier: 'no change', wiki_ids: ['mi350-page'] }].map(withEstimate);
  await f.call(f.root, 'mi_loop', { action: 'analyze', data: { profile_directions: testProfileDirections(), summary: 'profile shows LDS issue', proposals, external_gap: 'exact compiler flag missing from same-arch wiki' } });
  const worker = await f.child('worker');
  assert.ok(worker.toolMap.has('mi_wiki'));
  assert.match(f.contexts.get(worker.id).text(), /goal=.*target=gfx950\/mi350/);
  assert.match((await f.gate(worker, 'write', { file_path: 'worker.hip' })).reason, /wiki gate/);
  assert.match((await f.gate(worker, 'web_search', { queries: ['compiler flag'] })).reason, /wiki gate/);
  await f.wikiReady(worker, 'implementation');
  assert.equal((await f.gate(worker, 'write', { file_path: 'worker.hip' })).kind, 'allow');
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: worker.id } }), /non-author/);
  const verifier = await f.child('verifier');
  await f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: verifier.id } });
  await assert.rejects(() => f.call(verifier, 'mi_loop', { action: 'init', data: f.config }), /Only the main loop/);
  const ev = withFair({ round: 1, spec_revision: 'spec-r1', golden_revision: 'golden-r1', kernel: { id: 'c1', commit: 'c1-commit', code_object_sha256: 'c1-object' },
    correctness: 'PASS', measurement: 'VALID', mechanism: 'inconclusive', latency_ns: { small: 800, large: 8000 },
    evidence_path: f.files('verification.json'), profile_path: f.files('candidate-profile.json') });
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'record_evidence', data: ev }), /does not certify itself/);
  await assert.rejects(() => f.call(verifier, 'mi_loop', { action: 'record_evidence', data: ev }), /wiki gate/);
  await f.wikiReady(verifier, 'measurement');
  assert.match((await f.gate(verifier, 'edit', { file_path: 'kernel.hip' })).reason, /verifier cannot edit/);
  await f.call(verifier, 'mi_loop', { action: 'record_evidence', data: ev });
  const settled = await f.call(f.root, 'mi_loop', { action: 'settle' });
  assert.equal(settled.round, 2); assert.equal(settled.status, 'RUNNING'); assert.equal(settled.champion.id, 'c1');
  assert.match(f.contexts.get(verifier.id).text(), /round 2\/5.*RUNNING\/PROFILE/);
  assert.match((await f.gate(worker, 'web_search', { queries: ['compiler flag'] })).reason, /wiki gate/);
  assert.match((await f.gate(f.root, 'update_goal', { action: 'complete' })).reason, /not MET/);
  assert.match((await f.gate(f.root, 'write', { file_path: join(f.dir, 'records', 'single-loop', 'main', 'state.json') })).reason, /plugin-owned/);
  // The root pointer is durable and cwd-independent.
  // The pointer lives in a plugin-owned file, never in the session log (an unknown required event type makes DSH refuse to load the session).
  assert.deepEqual(f.appended, [], 'the plugin must not append any custom session event');
  assert.equal(f.events.some(e => /loop-root/.test(e.type)), false);
  assert.equal(JSON.parse(readFileSync(join(f.pointerDir, 'main.json'), 'utf8')).directory, f.dir);
  f.dirs.set(f.root.session, join(f.dir, 'other-cwd'));
  const status = await f.call(f.root, 'mi_loop', { action: 'status' }); assert.equal(status.round, 2);
  assert.equal(JSON.parse(readFileSync(loopPath(f.dir, 'main'), 'utf8')).objective, f.config.objective);
});

test('DSH: ask_user_question denial carries HUMAN_POLICY; mi_loop decision logs root/verifier choices, refuses workers and state edits', async t => {
  const { HUMAN_POLICY, decisionsPath } = await import('./round-loop.mjs');
  const f = fixture(t); await f.tick();
  await f.call(f.root, 'mi_loop', { action: 'init', data: f.config });
  const denial = (await f.gate(f.root, 'ask_user_question', { questions: [{ id: 'q', question: 'retry or next model?' }] })).reason;
  assert.match(denial, /^Fixed loop: no routine human questions.*Continue /); assert.ok(denial.includes(HUMAN_POLICY)); assert.match(denial, /mi_loop decision/);
  assert.ok(f.contexts.get('main').text().includes(HUMAN_POLICY), 'root context carries the policy');
  const before = readFileSync(loopPath(f.dir, 'main'), 'utf8');
  const out = await f.call(f.root, 'mi_loop', { action: 'decision', data: { topic: 'retry', chosen: 'next confirmed model', options: ['same', 'next confirmed model'], why: 'protocol: rotation' } });
  assert.equal(out.count, 1); assert.equal(out.logged.role, 'root'); assert.equal(out.logged.round, 1);
  assert.equal(readFileSync(loopPath(f.dir, 'main'), 'utf8'), before, 'a decision does not change the loop state');
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'decision', data: { topic: 'x' } }), /decision.chosen is required/);
  const worker = await f.child('worker-d');
  await assert.rejects(() => f.call(worker, 'mi_loop', { action: 'decision', data: { topic: 't', chosen: 'c' } }), /worker reports its choice/);
  const verifier = await f.child('verifier-d');
  await f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: verifier.id } });
  assert.equal((await f.call(verifier, 'mi_loop', { action: 'decision', data: { topic: 'case order', chosen: 'large first', options: 'small|large first' } })).count, 2);
  const rows = readFileSync(decisionsPath(f.dir, 'main'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(rows.map(r => [r.actor, r.role, r.topic]), [['main', 'root', 'retry'], ['verifier-d', 'verifier', 'case order']]);
  assert.deepEqual(rows[1].options, ['small', 'large first']);
});

test('fixed loop init accepts only host-attested human approval, not an agent relay', async t => {
  const f = fixture(t); f.events[1].data.source = { kind: 'agent-message' }; await f.tick();
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'init', data: f.config }), /Human G0\/G1/);
  assert.equal((await f.call(f.root, 'mi_wiki', { mode: 'search', purpose: 'reference', arch: 'mi350', query: 'LDS' })).receipt, null);
});


test('Stage2 starts only after Stage1 MET and human integration approval, keeping prior evidence', async t => {
  const f = fixture(t); await f.tick();
  await f.call(f.root, 'mi_loop', { action: 'init', data: f.config });
  await f.call(f.root, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('profile.json') } });
  await f.wikiReady(f.root, 'analysis');
  await f.call(f.root, 'mi_loop', { action: 'analyze', data: { profile_directions: testProfileDirections(), summary: 'profile-backed LDS change', proposals: [withEstimate({ id: 'win', mechanism: 'LDS pad', expected_effect: 'less conflict', falsifier: 'same conflicts', wiki_ids: ['mi350-page'] })] } });
  const verifier = await f.child('independent');
  await f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: verifier.id } });
  await f.wikiReady(verifier, 'measurement');
  await f.call(verifier, 'mi_loop', { action: 'record_evidence', data: withFair({ round: 1, spec_revision: 'spec-r1', golden_revision: 'golden-r1',
    kernel: { id: 'win', commit: 'accepted-commit', code_object_sha256: 'accepted-object' }, correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed',
    latency_ns: { small: 500, large: 5000 }, evidence_path: f.files('pass.json'), profile_path: f.files('win-profile.json') }) });
  const met = await f.call(f.root, 'mi_loop', { action: 'settle' }); assert.equal(met.status, 'MET');
  const data = { ...f.config, phase: 'stage2', functional_kernel: met.champion, spec_revision: 'spec-stage2', golden_revision: 'golden-stage2' };
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'init', data }), /already exists/);
  f.events.push({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'MI-PHASE2-APPROVED: accepted-commit aiter:integration atom:integration scoped extended buckets' }] } });
  const next = await f.call(f.root, 'mi_loop', { action: 'init', data });
  assert.equal(next.phase, 'stage2'); assert.equal(next.stage, 'PROFILE');
  const saved = JSON.parse(readFileSync(loopPath(f.dir, 'main'), 'utf8'));
  assert.equal(saved.previous_phase.status, 'MET'); assert.equal(saved.previous_phase.champion.id, 'win');
  assert.deepEqual(saved.participants, {}); assert.deepEqual(saved.evidence, {});
  assert.equal(saved.golden_revision, 'golden-stage2');
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'init', data }), /already exists/);
});


test('default rotating loop auto-starts a new model each round, optimizer owns work, and nested writers stay scoped', async t => {
  const f = fixture(t, true); await f.tick();
  const data = { ...f.config, optimizer_models: [{ provider: 'mock', model: 'model-a' }, { provider: 'mock', model: 'model-b' }], verification_models: [{ provider: 'mock', model: 'verifier-c' }] };
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'init', data: f.config }), /TWO different/);
  const started = await f.call(f.root, 'mi_loop', { action: 'init', data });
  const a = f.actors.get(started.first_optimizer.optimizer.session_id);
  assert.equal(a.options.model, 'model-a'); assert.ok(a.toolMap.has('mi_worker'));
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'profile', data: {} }), /lightweight controller/);
  await assert.rejects(() => f.call(a, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('rot-profile.json') } }), /methods are not loaded/);
  assert.match((await f.gate(a, 'write', { file_path: join(f.dir, 'early.hip') })).reason, /code edits wait/);
  await assert.rejects(() => f.call(a, 'mi_skill', { name: 'mi450-pmc-collect' }), /not part of the pinned mi350/);
  const loaded = await f.call(a, 'mi_skill', { name: 'kernel-wiki' });
  assert.match(loaded.content, /Synthetic fixture method/); assert.ok(loaded.scripts.some(s => s.endsWith('run.py'))); assert.match(loaded.sha256, /^[0-9a-f]{64}$/);
  await f.skillsReady(a, ['rocprof-report', 'mi355-profiling']);
  await assert.rejects(() => f.call(a, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('rot-profile.json') } }), /analysis_path is required/);
  await f.call(a, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('rot-profile.json'), analysis_path: f.files('rot-analysis.json') } });
  await f.wikiReady(a, 'analysis');
  const proposals = [withEstimate({ id: 'r1', mechanism: 'LDS padding', expected_effect: 'less conflicts', falsifier: 'unchanged', wiki_ids: ['mi350-page'] })];
  await f.call(a, 'mi_loop', { action: 'analyze', data: { summary: 'profile-backed', proposals, profile_directions: testProfileDirections() } });
  // Prepared branch fixture models a mi_worker worktree, without launching compilers or a GPU.
  const wdir = join(f.dir, 'writer-code'), rdir = join(f.dir, 'records', 'experiments', 'r1');
  mkdirSync(wdir, { recursive: true }); mkdirSync(rdir, { recursive: true });
  const { saveRegistry } = await import('./branches.mjs');
  saveRegistry(f.dir, { version: 1, branches: { r1: { worktree: wdir, records: rdir, resultFile: join(rdir, 'result.json'), round: 1, preparedAt: Date.now() } } });
  const w = await f.child('nested-writer', a.id, wdir);
  assert.match((await f.gate(w, 'write', { file_path: join(wdir, 'kernel.hip') })).reason, /wiki gate/);
  await f.wikiReady(w, 'implementation');
  assert.equal((await f.gate(w, 'write', { file_path: join(wdir, 'kernel.hip') })).kind, 'allow');
  assert.match((await f.gate(w, 'write', { file_path: join(f.dir, 'wrong.hip') })).reason, /write scope/);
  const same = await f.child('same-model-check'); same.options = { provider: 'mock', model: 'model-a' };
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: same.id } }), /different confirmed model/);
  const check = await f.child('independent-check'); check.options = { provider: 'mock', model: 'verifier-c' };
  await f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: check.id } });
  await f.wikiReady(check, 'measurement');
  await assert.rejects(() => f.call(check, 'mi_loop', { action: 'record_evidence', data: {} }), /skill: mi_skill name=rocprof-report/);
  await f.skillsReady(check, ['rocprof-report', 'mi355-profiling']);
  await f.call(a, 'mi_loop', { action: 'handoff', data: { candidate_ids: ['r1'], summary: 'frozen candidate manifests ready' } });
  await f.call(check, 'mi_loop', { action: 'record_evidence', data: withFair({ round: 1, spec_revision: 'spec-r1', golden_revision: 'golden-r1', kernel: { id: 'r1', commit: 'r1-commit', code_object_sha256: 'r1-object' }, correctness: 'PASS', measurement: 'VALID', mechanism: 'confirmed', latency_ns: { small: 800, large: 8000 }, evidence_path: f.files('rot-evidence.json'), profile_path: f.files('rot-candidate-profile.json') }) });
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'settle' }), /optimizer to finish/);
  f.completions.get(a.id)(); await f.tick();
  const next = await f.call(f.root, 'mi_loop', { action: 'settle' });
  const b = f.actors.get(next.next_optimizer.optimizer.session_id);
  assert.equal(next.round, 2); assert.equal(b.options.model, 'model-b'); assert.notEqual(a.id, b.id);
  await assert.rejects(() => f.call(a, 'mi_loop', { action: 'profile', data: {} }), /Only the main loop root/);
  const saved = JSON.parse(readFileSync(loopPath(f.dir, 'main'), 'utf8'));
  assert.equal(saved.objective, f.config.objective); assert.equal(saved.golden_revision, 'golden-r1');
  assert.equal(saved.max_rounds, 5); assert.equal(saved.started_at, JSON.parse(readFileSync(loopPath(f.dir, 'main'), 'utf8')).started_at);
  assert.equal(saved.history[0].optimizer.model, 'model-a');
  assert.match(f.contexts.get(b.id).text(), /\(optimizer\): skill: mi_skill name=kernel-wiki.*analysis:/s);
});


test('old initialized runs pause at the next boundary until intake confirms models without resetting budgets', async t => {
  const f = fixture(t, true); await f.tick();
  const { initLoop, saveLoop } = await import('./round-loop.mjs');
  const legacy = initLoop(f.config, 'main', 'config/spec/plan@r1'); delete legacy.estimate_policy; saveLoop(f.dir, legacy); // a state saved before estimate_policy existed: behaves as optional
  await f.call(f.root, 'mi_loop', { action: 'profile', data: { kernel: f.config.functional_kernel, status: 'observed', path: f.files('legacy-profile.json') } });
  await f.wikiReady(f.root, 'analysis');
  await f.call(f.root, 'mi_loop', { action: 'analyze', data: { summary: 'legacy round', proposals: [{ id: 'legacy', mechanism: 'LDS pad', expected_effect: 'less conflict', falsifier: 'unchanged', wiki_ids: ['mi350-page'] }], profile_directions: testProfileDirections() } });
  const check = await f.child('legacy-check');
  await f.call(f.root, 'mi_loop', { action: 'register_verifier', data: { session_id: check.id } }); await f.wikiReady(check, 'measurement');
  await f.call(check, 'mi_loop', { action: 'record_evidence', data: { round: 1, spec_revision: 'spec-r1', golden_revision: 'golden-r1', kernel: { id: 'legacy', commit: 'l1', code_object_sha256: 'l1' }, correctness: 'PASS', measurement: 'VALID', mechanism: 'inconclusive', latency_ns: { small: 800, large: 8000 }, evidence_path: f.files('legacy-evidence.json'), profile_path: f.files('legacy-new-profile.json') } });
  const paused = await f.call(f.root, 'mi_loop', { action: 'settle' }); assert.equal(paused.status, 'PAUSED'); assert.equal(paused.round, 2);
  const models = [{ provider: 'mock', model: 'model-a' }, { provider: 'mock', model: 'model-b' }];
  await assert.rejects(() => f.call(f.root, 'mi_loop', { action: 'configure_models', data: { optimizer_models: models } }), /Renew human/);
  f.events.push({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'MI-G0G1-APPROVED: config/spec/plan/models@r2' }] } });
  await f.call(f.root, 'mi_loop', { action: 'configure_models', data: { optimizer_models: models } });
  const current = JSON.parse(readFileSync(loopPath(f.dir, 'main'), 'utf8'));
  assert.equal(current.round, 2); assert.equal(current.started_at, legacy.started_at);
  assert.equal(current.objective, legacy.objective); assert.equal(current.golden_revision, legacy.golden_revision);
  assert.equal(current.max_rounds, legacy.max_rounds); assert.equal(current.optimizer.model, 'model-a');
});
test('lost live optimizer after restart is interrupted, never assumed completed or duplicated', async t => {
  const f = fixture(t, true); await f.tick();
  await f.call(f.root, 'mi_loop', { action: 'init', data: { ...f.config, optimizer_models: [{ provider: 'mock', model: 'model-a' }, { provider: 'mock', model: 'model-b' }] } });
  const { loadLoop, saveLoop } = await import('./round-loop.mjs');
  const state = loadLoop(f.dir, 'main'), oldId = state.optimizer.session_id;
  f.actors.delete(oldId);
  const { createOptimizerRuntime } = await import('./optimizer-rotation.mjs');
  const afterRestart = createOptimizerRuntime({ ctx: f.ctx, readState: () => loadLoop(f.dir, 'main'), writeState: (_r, s) => saveLoop(f.dir, s), rootDir: () => f.dir });
  const interrupted = await afterRestart.start(f.root, new AbortController().signal);
  assert.equal(interrupted.status, 'PAUSED'); assert.equal(loadLoop(f.dir, 'main').optimizer.status, 'interrupted');
  const fresh = await afterRestart.start(f.root, new AbortController().signal);
  assert.notEqual(fresh.optimizer.session_id, oldId); assert.equal(loadLoop(f.dir, 'main').started_at, state.started_at);
});

test('loop-root pointer: written to a plugin-owned side file, survives a cwd change, nothing is ever appended to the session log', async t => {
  const f = await fixture(t);
  await f.call(f.root, 'mi_loop', { action: 'init', data: f.config });
  assert.deepEqual(f.appended, []);
  // A fresh plugin instance (restart) with an empty event log finds the state through the pointer file.
  mkdirSync(join(f.dir, 'elsewhere'), { recursive: true });
  f.dirs.set(f.root.session, join(f.dir, 'elsewhere'));
  const status = await f.call(f.root, 'mi_loop', { action: 'status' });
  assert.ok(status.round >= 1, 'state is still found after the cwd changed');
  assert.equal(JSON.parse(readFileSync(join(f.pointerDir, 'main.json'), 'utf8')).directory, f.dir);
  assert.deepEqual(f.appended, [], 'still nothing appended after later calls');
});
