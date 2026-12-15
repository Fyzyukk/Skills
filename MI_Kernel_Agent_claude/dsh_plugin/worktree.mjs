// Candidate worktrees for the MI team plugin.
//
// Creation prefers DSH's own worktree service (`ctx.worktrees`, package
// @deepseek-ai/dsh-experimental-worktree): it runs git through DSH's
// subprocess service under the caller's sandbox policy, with repository hooks
// and clean/smudge/process filters disabled. That service:
//   - changes the CALLER's working directory  → we restore the Lead's afterwards;
//   - refuses an existing branch/checkout     → we reuse an existing candidate worktree first;
//   - has no list/remove                      → read-only `git worktree list` here; cleanup stays manual;
//   - does not touch .git/info/exclude        → we exclude the nested pool directory.
// Without the service we fall back to git in this process with the same
// safety: empty hooks directory, fsmonitor off, filters overridden.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const NO_HOOKS = join(tmpdir(), 'mi-kernel-team-no-hooks');

/** git with repository hooks and fsmonitor disabled (never run repository code in this process). */
export function gitSafe(cwd, args, env = {}) {
  mkdirSync(NO_HOOKS, { recursive: true });
  return execFileSync('git', ['-C', cwd, '-c', `core.hooksPath=${NO_HOOKS.replace(/\\/g, '/')}`, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 60_000, env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const same = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));

export function repositoryRoot(repoDir) {
  return realpathSync.native(resolve(gitSafe(repoDir, ['rev-parse', '--show-toplevel'])));
}

/** Parse `git worktree list --porcelain` into [{ path, branch }]. */
export function listWorktrees(root) {
  const out = [];
  let current;
  for (const line of gitSafe(root, ['worktree', 'list', '--porcelain']).split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { current = { path: resolve(line.slice(9)) }; out.push(current); }
    else if (line.startsWith('branch ') && current) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return out;
}

function branchExists(root, branch) {
  try { gitSafe(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]); return true; } catch { return false; }
}

/** Overrides that neutralize every configured clean/smudge/process filter for one command. */
function filterOverrides(path) {
  let configured = '';
  try { configured = gitSafe(path, ['config', '--null', '--name-only', '--get-regexp', '^filter\\.']); } catch { configured = ''; }
  const drivers = new Set();
  for (const key of configured.split('\0')) {
    const dot = key.lastIndexOf('.');
    if (dot > 'filter.'.length && ['clean', 'smudge', 'process', 'required'].includes(key.slice(dot + 1))) drivers.add(key.slice(7, dot));
  }
  const env = { GIT_CONFIG_COUNT: String(drivers.size * 4) };
  let i = 0;
  for (const driver of drivers) {
    for (const attribute of ['clean', 'smudge', 'process', 'required']) {
      env[`GIT_CONFIG_KEY_${i}`] = `filter.${driver}.${attribute}`;
      env[`GIT_CONFIG_VALUE_${i}`] = attribute === 'required' ? 'false' : '';
      i += 1;
    }
  }
  return env;
}

/** Fallback creation: no checkout during `worktree add`, then a filter-free reset. */
export function createWithGit({ root, path, branch, base }) {
  if (existsSync(path)) throw new Error(`worktree path exists but is not a git worktree: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const existing = branchExists(root, branch);
  gitSafe(root, existing
    ? ['worktree', 'add', '--no-checkout', '--', path, branch]
    : ['worktree', 'add', '--no-checkout', '-b', branch, '--', path, base]);
  const commit = gitSafe(path, ['rev-parse', '--verify', 'HEAD^{commit}']);
  gitSafe(path, ['reset', '--hard', '--no-recurse-submodules', commit], filterOverrides(path));
  return { path: realpathSync.native(path), branch, baseCommit: commit };
}

/** Keep a nested worktree pool out of the main checkout's untracked files. */
export function excludeNested(root, path) {
  const inside = relative(root, realpathSync.native(path));
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) return;
  const rel = `/${inside.split(/[\\/]/)[0]}/`;
  const exclude = join(resolve(root, gitSafe(root, ['rev-parse', '--git-common-dir'])), 'info', 'exclude');
  if (existsSync(exclude) && readFileSync(exclude, 'utf8').split(/\r?\n/).includes(rel)) return;
  mkdirSync(dirname(exclude), { recursive: true });
  appendFileSync(exclude, `\n${rel}\n`);
}

/**
 * Reuse or create the worktree of one candidate on branch `mi/<candidate>`.
 * @param service - ctx.worktrees (DSH) or undefined.
 * @param workingDirectory - ctx.workingDirectory, needed to point/restore the Lead for the service.
 * @param lead - the Lead Agent (the service's caller).
 * @param directory - fallback pool directory relative to the repository root.
 * @returns { path, branch, created, via: 'existing' | 'dsh-worktrees' | 'git' }
 */
export async function ensureCandidateWorktree({ repoDir, candidateId, base = 'HEAD', directory = 'worktrees',
  service, workingDirectory, lead, signal }) {
  const root = repositoryRoot(repoDir);
  const branch = `mi/${candidateId}`;
  const found = listWorktrees(root).find(w => w.branch === branch);
  if (found) return { path: found.path, branch, created: false, via: 'existing', root };
  let made;
  let via;
  if (service?.create && workingDirectory?.set && lead && !branchExists(root, branch)) {
    const previous = workingDirectory.get(lead.session);
    try {
      if (same(previous) !== same(root)) await workingDirectory.set(lead, root, signal);
      made = await service.create(lead, { name: branch, from: base }, signal);
    } finally {
      // The DSH service moves its caller into the new checkout; the Lead stays where it was.
      await workingDirectory.set(lead, previous, signal);
    }
    via = 'dsh-worktrees';
  } else {
    made = createWithGit({ root, path: join(root, directory, ...branch.split('/')), branch, base });
    via = 'git';
  }
  excludeNested(root, made.path);
  return { path: realpathSync.native(made.path), branch, created: true, via, root };
}

export { same as samePath };
