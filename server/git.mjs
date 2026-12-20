import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSingleHunkPatch,
  buildSyntheticNewFileDiff,
  parseUnifiedDiff,
} from './diff.mjs';

const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_DIFF_BUFFER = 32 * 1024 * 1024;
const MAX_UNTRACKED_BYTES = 512 * 1024;
const MAX_UNTRACKED_LINES = 1500;
const SAFE_REF_RE = /^[A-Za-z0-9._/~^@+-]+$/;

function runGit(args, cwd, { allowExit1 = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        maxBuffer: MAX_DIFF_BUFFER,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        if (err) {
          if (allowExit1 && err.code === 1) {
            resolve({ stdout: stdout || '', stderr: stderr || '', code: 1 });
            return;
          }
          const msg = (stderr || err.message || 'git command failed').trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '', code: 0 });
      },
    );
  });
}

function runGitWithInput(args, cwd, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error((stderr || stdout || `git exited with code ${code}`).trim()));
        return;
      }
      resolve({ stdout, stderr, code });
    });
    child.stdin.on('error', () => {
      // Child may close stdin early on validation failure; stderr explains why.
    });
    child.stdin.end(input, 'utf8');
  });
}

export function validateGitRef(ref) {
  const s = String(ref || '').trim();
  if (!s) throw new Error('Git ref cannot be empty.');
  if (s.startsWith('-')) throw new Error(`Invalid git ref: ${s}`);
  if (!SAFE_REF_RE.test(s) || s.includes('..')) {
    throw new Error(`Invalid git ref: ${s}`);
  }
  return s;
}

export function validateRepoRelativePath(repoRoot, relPath) {
  const raw = String(relPath || '').trim().replace(/\\/g, '/');
  if (!raw || raw.includes('\0')) throw new Error('Invalid file path.');
  if (path.isAbsolute(raw) || raw.startsWith('/')) {
    throw new Error(`Path must be relative to the repository root: ${raw}`);
  }
  const abs = path.resolve(repoRoot, raw);
  const rel = path.relative(repoRoot, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes repository root: ${raw}`);
  }
  return rel.replace(/\\/g, '/');
}

export async function resolveRepoRoot(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') return null;
  const trimmed = candidatePath.trim();
  if (!trimmed) return null;
  const abs = path.resolve(trimmed);
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  const dir = stat.isDirectory() ? abs : path.dirname(abs);
  try {
    const { stdout } = await runGit(['rev-parse', '--show-toplevel'], dir);
    const top = stdout.trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

export async function hasHeadCommit(repoRoot) {
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    return true;
  } catch {
    return false;
  }
}

export async function getRepoMeta(repoRoot) {
  const hasHead = await hasHeadCommit(repoRoot);
  let branch = '(unborn)';
  let headShort = '';
  let headSubject = '';
  if (hasHead) {
    try {
      const b = await runGit(['symbolic-ref', '--short', '-q', 'HEAD'], repoRoot, { allowExit1: true });
      branch = b.stdout.trim() || 'DETACHED HEAD';
    } catch {
      branch = 'HEAD';
    }
    try {
      const h = await runGit(['log', '-1', '--format=%h%x1f%s'], repoRoot);
      const [hash, subj] = h.stdout.trim().split('\x1f');
      headShort = hash || '';
      headSubject = subj || '';
    } catch {
      // ignore
    }
  }

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let conflictCount = 0;
  let ahead = 0;
  let behind = 0;

  try {
    const { stdout } = await runGit(['status', '--porcelain=v1', '-b', '-z'], repoRoot);
    const parts = stdout.split('\0').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i];
      if (rec.startsWith('## ')) {
        const ab = rec.match(/\[(?:ahead (\d+))?(?:,\s*)?(?:behind (\d+))?\]/);
        if (ab) {
          ahead = ab[1] ? Number(ab[1]) : 0;
          behind = ab[2] ? Number(ab[2]) : 0;
        }
        continue;
      }
      if (rec.length < 3) continue;
      const x = rec[0];
      const y = rec[1];
      if (x === '?' && y === '?') {
        untrackedCount++;
      } else if ((x === 'U' || y === 'U') || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
        conflictCount++;
        unstagedCount++;
      } else {
        if (x !== ' ' && x !== '?') stagedCount++;
        if (y !== ' ' && y !== '?') unstagedCount++;
      }
      if (x === 'R' || x === 'C') i++; // skip original path record in -z format
    }
  } catch {
    // ignore status parse failures
  }

  return {
    root: repoRoot,
    name: path.basename(repoRoot),
    branch,
    hasHead,
    headShort,
    headSubject,
    ahead,
    behind,
    counts: {
      unstaged: unstagedCount,
      staged: stagedCount,
      untracked: untrackedCount,
      conflicts: conflictCount,
      all: stagedCount + unstagedCount + untrackedCount,
    },
  };
}

export async function listRecentCommits(repoRoot, limit = 25) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  if (!(await hasHeadCommit(repoRoot))) return [];
  const { stdout } = await runGit(
    ['log', `-n`, String(safeLimit), '--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s'],
    repoRoot,
  );
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, short, author, relativeDate, subject] = line.split('\x1f');
      return { hash, short, author, relativeDate, subject };
    });
}

async function listUntrackedFiles(repoRoot) {
  const { stdout } = await runGit(['ls-files', '--others', '--exclude-standard', '-z'], repoRoot);
  return stdout.split('\0').filter(Boolean);
}

function readUntrackedFileDiff(repoRoot, relPath) {
  const safeRel = validateRepoRelativePath(repoRoot, relPath);
  const abs = path.resolve(repoRoot, safeRel);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  const fd = fs.openSync(abs, 'r');
  try {
    const readBytes = Math.min(stat.size, MAX_UNTRACKED_BYTES);
    const buf = Buffer.alloc(readBytes);
    fs.readSync(fd, buf, 0, readBytes, 0);
    // Check first 8KB for NUL bytes to classify binary files accurately.
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        return buildSyntheticNewFileDiff(safeRel, '', { isBinary: true });
      }
    }
    const text = buf.toString('utf8');
    const allLines = text.replace(/\r\n/g, '\n').split('\n');
    const truncatedByBytes = stat.size > MAX_UNTRACKED_BYTES;
    const truncatedByLines = allLines.length > MAX_UNTRACKED_LINES;
    if (truncatedByBytes || truncatedByLines) {
      const sliced = allLines.slice(0, MAX_UNTRACKED_LINES).join('\n');
      return buildSyntheticNewFileDiff(safeRel, sliced, {
        truncated: true,
        totalLines: allLines.length,
      });
    }
    return buildSyntheticNewFileDiff(safeRel, text);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Load parsed file diffs for a repo and scope mode.
 */
export async function loadDiff(repoRoot, { mode = 'unstaged', baseRef = null, targetRef = null } = {}) {
  const hasHead = await hasHeadCommit(repoRoot);
  let rawDiff = '';
  let includeUntracked = false;
  let effectiveMode = mode;
  let modeLabel = 'Unstaged working tree';

  if (mode === 'staged') {
    const base = hasHead ? 'HEAD' : EMPTY_TREE_HASH;
    const { stdout } = await runGit(['diff', '--cached', '--no-color', '--no-ext-diff', '-M', '-U3', base], repoRoot);
    rawDiff = stdout;
    modeLabel = 'Staged changes';
  } else if (mode === 'all') {
    const base = hasHead ? 'HEAD' : EMPTY_TREE_HASH;
    const { stdout } = await runGit(['diff', '--no-color', '--no-ext-diff', '-M', '-U3', base], repoRoot);
    rawDiff = stdout;
    includeUntracked = true;
    modeLabel = hasHead ? 'All uncommitted vs HEAD' : 'All files (initial repo)';
  } else if (mode === 'commit') {
    if (!hasHead) {
      return { mode: 'commit', modeLabel: 'No commits yet', files: [], baseRef: null, targetRef: null };
    }
    const target = targetRef ? validateGitRef(targetRef) : 'HEAD';
    let base = baseRef ? validateGitRef(baseRef) : null;
    if (!base) {
      try {
        await runGit(['rev-parse', '--verify', `${target}~1`], repoRoot);
        base = `${target}~1`;
      } catch {
        base = EMPTY_TREE_HASH;
      }
    }
    const { stdout } = await runGit(
      ['diff', '--no-color', '--no-ext-diff', '-M', '-U3', base, target],
      repoRoot,
    );
    rawDiff = stdout;
    modeLabel = base === EMPTY_TREE_HASH ? `Root commit ${target}` : `${base} .. ${target}`;
    return {
      mode: 'commit',
      modeLabel,
      baseRef: base === EMPTY_TREE_HASH ? null : base,
      targetRef: target,
      files: parseUnifiedDiff(rawDiff),
    };
  } else {
    effectiveMode = 'unstaged';
    const { stdout } = await runGit(['diff', '--no-color', '--no-ext-diff', '-M', '-U3'], repoRoot);
    rawDiff = stdout;
    includeUntracked = true;
    modeLabel = 'Unstaged + untracked';
  }

  const files = parseUnifiedDiff(rawDiff);
  if (includeUntracked) {
    const existing = new Set(files.map((f) => f.path));
    const untracked = await listUntrackedFiles(repoRoot);
    for (const rel of untracked) {
      const norm = rel.replace(/\\/g, '/');
      if (existing.has(norm)) continue;
      const synthetic = readUntrackedFileDiff(repoRoot, norm);
      if (synthetic) files.push(synthetic);
    }
  }

  return {
    mode: effectiveMode,
    modeLabel,
    baseRef: null,
    targetRef: null,
    files,
  };
}

/**
 * Safely stage or unstage a single hunk (or entire file if hunkIndex is omitted).
 */
export async function stageTarget(repoRoot, { file, mode = 'unstaged', hunkHash = null, action = 'stage' }) {
  const safeFile = validateRepoRelativePath(repoRoot, file);

  if (!hunkHash) {
    if (action === 'stage') {
      await runGit(['add', '--', safeFile], repoRoot);
      return { ok: true, message: `Staged ${safeFile}` };
    }
    const hasHead = await hasHeadCommit(repoRoot);
    if (hasHead) {
      await runGit(['restore', '--staged', '--', safeFile], repoRoot);
    } else {
      await runGit(['rm', '--cached', '--', safeFile], repoRoot);
    }
    return { ok: true, message: `Unstaged ${safeFile}` };
  }

  const diffMode = action === 'unstage' ? 'staged' : mode === 'staged' ? 'staged' : 'unstaged';
  const { files } = await loadDiff(repoRoot, { mode: diffMode });
  const target = files.find((f) => f.path === safeFile);
  if (!target) throw new Error(`File not found in ${diffMode} diff: ${safeFile}`);
  if (target.isUntracked) {
    if (action === 'stage') {
      await runGit(['add', '--', safeFile], repoRoot);
      return { ok: true, message: `Staged new file ${safeFile}` };
    }
    throw new Error('Untracked files cannot be unstaged.');
  }
  if (target.isNew || target.isDeleted) {
    return stageTarget(repoRoot, { file: safeFile, mode: diffMode, hunkHash: null, action });
  }

  const hunk = target.hunks.find((h) => h.hunkHash === hunkHash);
  if (!hunk) {
    throw new Error('Hunk changed since last load. Refresh and try again.');
  }

  const patch = buildSingleHunkPatch(target, hunk);
  if (action === 'stage') {
    await runGitWithInput(['apply', '--cached', '--whitespace=nowarn', '-'], repoRoot, patch);
    return { ok: true, message: `Staged hunk #${hunk.index + 1} of ${safeFile}` };
  }
  await runGitWithInput(['apply', '--cached', '-R', '--whitespace=nowarn', '-'], repoRoot, patch);
  return { ok: true, message: `Unstaged hunk #${hunk.index + 1} of ${safeFile}` };
}

/**
 * Safely revert a single unstaged hunk or discard changes in a tracked unstaged file.
 * Always requires explicit `confirm === true`.
 */
export async function revertTarget(repoRoot, { file, hunkHash = null, confirm = false }) {
  if (confirm !== true) {
    throw new Error('Revert requires explicit confirm=true.');
  }
  const safeFile = validateRepoRelativePath(repoRoot, file);
  const { files } = await loadDiff(repoRoot, { mode: 'unstaged' });
  const target = files.find((f) => f.path === safeFile);
  if (!target) {
    throw new Error(`No unstaged changes found for ${safeFile}.`);
  }
  if (target.isUntracked) {
    throw new Error('Refusing to delete untracked file automatically. Delete it manually if intended.');
  }

  if (!hunkHash) {
    await runGit(['checkout', '--', safeFile], repoRoot);
    return { ok: true, message: `Reverted all unstaged changes in ${safeFile}` };
  }

  const hunk = target.hunks.find((h) => h.hunkHash === hunkHash);
  if (!hunk) {
    throw new Error('Hunk changed since last load. Refresh and try again.');
  }
  const patch = buildSingleHunkPatch(target, hunk);
  await runGitWithInput(['apply', '-R', '--whitespace=nowarn', '-'], repoRoot, patch);
  return { ok: true, message: `Reverted hunk #${hunk.index + 1} of ${safeFile}` };
}

export async function runQuickStatus(repoRoot) {
  const meta = await getRepoMeta(repoRoot);
  const { stdout } = await runGit(['status', '--short'], repoRoot);
  return {
    meta,
    shortStatus: stdout.trim(),
  };
}
