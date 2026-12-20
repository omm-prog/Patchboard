import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSingleHunkPatch,
  buildSyntheticNewFileDiff,
  classifyFileRisks,
  computeWordDiff,
  detectCommentDrift,
  formatReviewMarkdown,
  parseUnifiedDiff,
} from '../server/diff.mjs';

test('parseUnifiedDiff parses modified, renamed, binary, and no-newline diffs', () => {
  const raw = [
    'diff --git a/src/auth/login.ts b/src/auth/login.ts',
    'index 1111111..2222222 100644',
    '--- a/src/auth/login.ts',
    '+++ b/src/auth/login.ts',
    '@@ -1,4 +1,5 @@ export function login()',
    ' const ok = true;',
    '-const mode = "dev";',
    '+const mode = "prod";',
    '+console.log(mode);',
    ' return ok;',
    '\\ No newline at end of file',
    'diff --git "a/docs/my notes.md" "b/docs/our notes.md"',
    'similarity index 100%',
    'rename from "docs/my notes.md"',
    'rename to "docs/our notes.md"',
    'diff --git a/img/icon.png b/img/icon.png',
    'Binary files a/img/icon.png and b/img/icon.png differ',
    '',
  ].join('\n');

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 3);

  const auth = files[0];
  assert.equal(auth.path, 'src/auth/login.ts');
  assert.equal(auth.status, 'M');
  assert.equal(auth.additions, 2);
  assert.equal(auth.deletions, 1);
  assert.equal(auth.hunks.length, 1);
  assert.equal(auth.hunks[0].lines.at(-1).noNewline, true);
  assert.ok(auth.hunks[0].lines[1].spans?.some(([c]) => c === 1));
  assert.ok(auth.hunks[0].lines[2].spans?.some(([c]) => c === 1));
  const riskIds = auth.risks.map((r) => r.id);
  assert.ok(riskIds.includes('auth'));
  assert.ok(riskIds.includes('debug'));

  const renamed = files[1];
  assert.equal(renamed.status, 'R');
  assert.equal(renamed.oldPath, 'docs/my notes.md');
  assert.equal(renamed.newPath, 'docs/our notes.md');

  const bin = files[2];
  assert.equal(bin.isBinary, true);
  assert.ok(bin.risks.some((r) => r.id === 'binary'));

  const patch = buildSingleHunkPatch(auth, auth.hunks[0]);
  assert.match(patch, /^diff --git a\/src\/auth\/login\.ts b\/src\/auth\/login\.ts/m);
  assert.match(patch, /\\ No newline at end of file/);
});

test('computeWordDiff highlights changed tokens and guards huge lines', () => {
  const res = computeWordDiff('const timeout = 1000;', 'const timeout = 2500;');
  assert.ok(res);
  assert.ok(res.oldSpans.some(([c, t]) => c === 1 && t === '1000'));
  assert.ok(res.newSpans.some(([c, t]) => c === 1 && t === '2500'));
  assert.equal(computeWordDiff('a'.repeat(400), 'b'.repeat(400)), null);
});

test('classifyFileRisks flags secrets, conflicts, schemas, config, and todos', () => {
  const sampleSecret = ['password', ' = "', 'superSecretValue1234', '"'].join('');
  const fd = buildSyntheticNewFileDiff('db/migrations/001.sql', [
    'CREATE TABLE users (id int);',
    '-- TODO: add index',
    sampleSecret,
    '<<<<<<< HEAD',
  ].join('\n'));
  const ids = classifyFileRisks(fd).map((r) => r.id);
  assert.ok(ids.includes('schema'));
  assert.ok(ids.includes('todo'));
  assert.ok(ids.includes('secret-like'));
  assert.ok(ids.includes('conflict'));
  assert.ok(ids.includes('untracked'));
});

test('detectCommentDrift and formatReviewMarkdown behave deterministically', () => {
  const fd = buildSyntheticNewFileDiff('app.js', 'const x = 1;\nconst y = 2;\n');
  const fresh = {
    id: 'c_1',
    file: 'app.js',
    side: 'new',
    line: 2,
    endLine: 2,
    severity: 'blocker',
    status: 'open',
    hunkHash: fd.hunks[0].hunkHash,
    snippet: 'const y = 2;',
    body: 'Rename y to something clearer.',
  };
  assert.equal(detectCommentDrift(fresh, fd), false);

  const drifted = { ...fresh, hunkHash: 'deadbeef1234', snippet: 'const z = 99;' };
  assert.equal(detectCommentDrift(drifted, fd), true);

  const md = formatReviewMarkdown({
    repoPath: '/tmp/demo',
    modeLabel: 'Unstaged',
    comments: [{ ...fresh, drifted: false }],
    files: [fd],
  });
  assert.match(md, /\[BLOCKER\] `app\.js:2`/);
  assert.match(md, /patchboard-comment-id: c_1/);
});
