// Regression: a handoff whose manifest_path is a non-JSON narrative (found in a real Claude Code trial)
// must not make frozenCandidates discard the inline candidates it was given.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { frozenCandidates } from './loop-automation.mjs';

const K = { id: 'cand-a', commit: 'c0ffee', code_object_sha256: 'beef' };
const state = (handoff) => ({ round: 1, optimizer: { handoff }, analysis: { proposals: [{ id: 'cand-a' }] } });
const registry = { branches: {} };

function root() { const r = mkdtempSync(join(tmpdir(), 'frozen-')); mkdirSync(join(r, 'records'), { recursive: true }); return r; }

test('markdown manifest + inline candidates: inline candidates are kept', () => {
  const r = root(); writeFileSync(join(r, 'records', 'note.md'), '# narrative, not JSON\n');
  const out = frozenCandidates(state({ candidate_ids: ['cand-a'], summary: 's', manifest_path: join(r, 'records', 'note.md'), candidates: [{ id: 'cand-a', status: 'FROZEN', kernel: K, worktree: r }] }), registry, r);
  assert.deepEqual(out.incomplete, []); assert.equal(out.frozen.length, 1); assert.equal(out.frozen[0].kernel.commit, 'c0ffee');
});

test('JSON manifest with candidates wins; an empty JSON manifest falls back to inline', () => {
  const r = root();
  writeFileSync(join(r, 'records', 'm.json'), JSON.stringify({ candidates: [{ id: 'cand-a', status: 'FROZEN', kernel: { ...K, commit: 'from-manifest' } }] }));
  let out = frozenCandidates(state({ candidate_ids: ['cand-a'], summary: 's', manifest_path: join(r, 'records', 'm.json'), candidates: [{ id: 'cand-a', status: 'FROZEN', kernel: K }] }), registry, r);
  assert.equal(out.frozen[0].kernel.commit, 'from-manifest');
  writeFileSync(join(r, 'records', 'empty.json'), JSON.stringify({ candidates: [] }));
  out = frozenCandidates(state({ candidate_ids: ['cand-a'], summary: 's', manifest_path: join(r, 'records', 'empty.json'), candidates: [{ id: 'cand-a', status: 'FROZEN', kernel: K }] }), registry, r);
  assert.equal(out.frozen[0].kernel.commit, 'c0ffee');
});

test('no manifest, no inline candidate and no registry entry stays incomplete (no fabrication)', () => {
  const r = root();
  const out = frozenCandidates(state({ candidate_ids: ['cand-a'], summary: 's' }), registry, r);
  assert.deepEqual(out.incomplete, ['cand-a']); assert.equal(out.frozen.length, 0);
});
