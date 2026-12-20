import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getRepoMeta,
  listRecentCommits,
  loadDiff,
  resolveRepoRoot,
  revertTarget,
  stageTarget,
  validateGitRef,
  validateRepoRelativePath,
} from '../server/git.mjs';
import { ReviewStore } from '../server/store.mjs';

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchboard-git-'));
  git(['init'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Patchboard Test'], dir);

  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(dir, 'notes.txt'), `${lines.join('\n')}\n`, 'utf8');
  git(['add', 'notes.txt'], dir);
  git(['commit', '-m', 'Initial commit'], dir);

  return dir;
}

test('validateGitRef and validateRepoRelativePath block unsafe inputs', () => {
  assert.equal(validateGitRef('HEAD~1'), 'HEAD~1');
  assert.throws(() => validateGitRef('--upload-pack=evil'));
  assert.throws(() => validateGitRef('main..evil'));
  assert.throws(() => validateGitRef('a b'));

  const root = path.resolve(os.tmpdir(), 'pb-root');
  assert.equal(validateRepoRelativePath(root, 'src/index.js'), 'src/index.js');
  assert.throws(() => validateRepoRelativePath(root, '../escape.txt'));
  assert.throws(() => validateRepoRelativePath(root, path.join(root, 'abs.txt')));
});

test('single-hunk stage, unstage, revert, untracked diff, and commit mode work on a real git repo', async () => {
  const dir = makeTempRepo();
  try {
    const resolved = await resolveRepoRoot(dir);
    assert.ok(resolved);

    // Edit two far-apart hunks in notes.txt + add untracked text & binary files.
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    lines[1] = 'line 2 EDITED';
    lines[27] = 'line 28 EDITED';
    fs.writeFileSync(path.join(dir, 'notes.txt'), `${lines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'newfile.js'), 'export const answer = 42;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const meta = await getRepoMeta(resolved);
    assert.equal(meta.counts.unstaged, 1);
    assert.equal(meta.counts.untracked, 2);

    const unstaged = await loadDiff(resolved, { mode: 'unstaged' });
    const notes = unstaged.files.find((f) => f.path === 'notes.txt');
    assert.ok(notes);
    assert.equal(notes.hunks.length, 2);
    assert.ok(unstaged.files.some((f) => f.path === 'newfile.js' && f.status === '?'));
    assert.ok(unstaged.files.some((f) => f.path === 'blob.bin' && f.isBinary));

    // Stage ONLY hunk #1
    await stageTarget(resolved, {
      file: 'notes.txt',
      mode: 'unstaged',
      hunkHash: notes.hunks[0].hunkHash,
      action: 'stage',
    });

    const stagedAfter = await loadDiff(resolved, { mode: 'staged' });
    const unstagedAfter = await loadDiff(resolved, { mode: 'unstaged' });
    assert.equal(stagedAfter.files.find((f) => f.path === 'notes.txt').hunks.length, 1);
    assert.equal(unstagedAfter.files.find((f) => f.path === 'notes.txt').hunks.length, 1);

    // Unstage hunk #1
    await stageTarget(resolved, {
      file: 'notes.txt',
      mode: 'staged',
      hunkHash: stagedAfter.files.find((f) => f.path === 'notes.txt').hunks[0].hunkHash,
      action: 'unstage',
    });

    const backToTwo = await loadDiff(resolved, { mode: 'unstaged' });
    assert.equal(backToTwo.files.find((f) => f.path === 'notes.txt').hunks.length, 2);

    // Revert requires confirm=true and refuses untracked files
    await assert.rejects(() =>
      revertTarget(resolved, { file: 'notes.txt', hunkHash: backToTwo.files[0].hunks[0].hunkHash, confirm: false }),
    );
    await assert.rejects(() =>
      revertTarget(resolved, { file: 'newfile.js', confirm: true }),
    );

    // Revert ONLY hunk #2
    const targetHunk2 = backToTwo.files.find((f) => f.path === 'notes.txt').hunks[1];
    await revertTarget(resolved, { file: 'notes.txt', hunkHash: targetHunk2.hunkHash, confirm: true });
    const afterRevert = await loadDiff(resolved, { mode: 'unstaged' });
    const remainingNotes = afterRevert.files.find((f) => f.path === 'notes.txt');
    assert.equal(remainingNotes.hunks.length, 1);
    assert.ok(remainingNotes.hunks[0].lines.some((l) => l.content.includes('line 2 EDITED')));

    const commits = await listRecentCommits(resolved, 5);
    assert.equal(commits.length, 1);
    const rootCommitDiff = await loadDiff(resolved, { mode: 'commit', targetRef: commits[0].short });
    assert.equal(rootCommitDiff.files.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ReviewStore persists comments, edits, resolutions, and reviewed hashes atomically', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patchboard-store-'));
  try {
    const store1 = new ReviewStore(dataDir);
    store1.recordRecentRepo(dataDir);
    const c = store1.addComment(dataDir, {
      file: 'src/a.ts',
      side: 'new',
      line: 12,
      endLine: 14,
      severity: 'change',
      body: 'Check null guard.',
      hunkHash: 'abc123',
      snippet: 'const v = x.y;',
    });
    store1.setReviewed(dataDir, 'src/a.ts', true, 'hash_v1');

    // Reload from disk to confirm persistence
    const store2 = new ReviewStore(dataDir);
    assert.equal(store2.getRecentRepos().length, 1);
    const comments = store2.getComments(dataDir, { status: 'open' });
    assert.equal(comments.length, 1);
    assert.equal(comments[0].id, c.id);
    assert.equal(comments[0].endLine, 14);
    assert.equal(store2.getReviewedMap(dataDir)['src/a.ts'].diffHash, 'hash_v1');

    store2.updateComment(dataDir, c.id, { status: 'resolved', resolutionNote: 'Added optional chaining.' });
    assert.equal(store2.getComments(dataDir, { status: 'open' }).length, 0);
    assert.equal(store2.getComments(dataDir, { status: 'resolved' })[0].resolutionNote, 'Added optional chaining.');

    store2.updateComment(dataDir, c.id, { delete: true });
    assert.equal(store2.getComments(dataDir, { status: 'all' }).length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
