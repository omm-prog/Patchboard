import crypto from 'node:crypto';

export function sha12(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
}

/**
 * Unquote a git C-style quoted path like "a/foo bar.ts" or "a/caf\303\251.txt".
 */
function unquoteGitPath(raw) {
  const s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"'))) {
    return s;
  }
  const inner = s.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next >= '0' && next <= '7') {
      let oct = next;
      if (i + 1 < inner.length && inner[i + 1] >= '0' && inner[i + 1] <= '7') oct += inner[++i];
      if (i + 1 < inner.length && inner[i + 1] >= '0' && inner[i + 1] <= '7') oct += inner[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else if (next === 't') bytes.push(0x09);
    else if (next === 'n') bytes.push(0x0a);
    else if (next === 'r') bytes.push(0x0d);
    else if (next === 'b') bytes.push(0x08);
    else if (next === 'f') bytes.push(0x0c);
    else if (next === 'v') bytes.push(0x0b);
    else if (next === 'a') bytes.push(0x07);
    else bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffPrefix(p) {
  const unquoted = unquoteGitPath(p);
  if (unquoted === '/dev/null') return null;
  if (unquoted.startsWith('a/') || unquoted.startsWith('b/')) return unquoted.slice(2);
  return unquoted;
}

/**
 * Parse `diff --git ... ...` header line safely even with spaces or quotes.
 */
function parseDiffGitLine(line) {
  const rest = line.slice('diff --git '.length);
  const parts = [];
  let i = 0;
  while (i < rest.length && parts.length < 2) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length) {
        if (rest[j] === '\\') {
          j += 2;
          continue;
        }
        if (rest[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      parts.push(rest.slice(i, j));
      i = j;
    } else {
      let j = rest.indexOf(' b/', i);
      if (parts.length === 0 && j !== -1) {
        parts.push(rest.slice(i, j));
        i = j + 1;
      } else {
        parts.push(rest.slice(i));
        i = rest.length;
      }
    }
  }
  return {
    oldPath: parts[0] ? stripDiffPrefix(parts[0]) : null,
    newPath: parts[1] ? stripDiffPrefix(parts[1]) : null,
  };
}

function tokenizeLine(text) {
  // Split into word runs, whitespace runs, or single punctuation characters.
  return text.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g) ?? [];
}

/**
 * Compute lightweight token-level inline diff spans for a del/add pair.
 * Returns null if lines are too large for fast LCS highlighting.
 */
export function computeWordDiff(oldText, newText) {
  if (oldText === newText) return null;
  if (oldText.length > 360 || newText.length > 360) return null;

  const a = tokenizeLine(oldText);
  const b = tokenizeLine(newText);
  if (a.length > 90 || b.length > 90) return null;

  // Common prefix & suffix trimming cuts DP table size dramatically.
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const aMid = a.slice(prefix, aEnd);
  const bMid = b.slice(prefix, bEnd);

  const m = aMid.length;
  const n = bMid.length;
  const aChanged = new Array(a.length).fill(false);
  const bChanged = new Array(b.length).fill(false);

  if (m === 0) {
    for (let j = prefix; j < bEnd; j++) bChanged[j] = true;
  } else if (n === 0) {
    for (let i = prefix; i < aEnd; i++) aChanged[i] = true;
  } else if (m * n <= 3600) {
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        aChanged[prefix + i] = true;
        i++;
      } else {
        bChanged[prefix + j] = true;
        j++;
      }
    }
    while (i < m) aChanged[prefix + i++] = true;
    while (j < n) bChanged[prefix + j++] = true;
  } else {
    for (let i = prefix; i < aEnd; i++) aChanged[i] = true;
    for (let j = prefix; j < bEnd; j++) bChanged[j] = true;
  }

  const mergeSpans = (tokens, flags) => {
    const out = [];
    for (let k = 0; k < tokens.length; k++) {
      const c = flags[k] ? 1 : 0;
      if (out.length > 0 && out[out.length - 1][0] === c) {
        out[out.length - 1][1] += tokens[k];
      } else {
        out.push([c, tokens[k]]);
      }
    }
    return out;
  };

  return {
    oldSpans: mergeSpans(a, aChanged),
    newSpans: mergeSpans(b, bChanged),
  };
}

/**
 * Annotate del/add pairs inside a hunk with compact inline word-diff spans.
 */
export function annotateHunkWordDiffs(hunk) {
  const lines = hunk.lines;
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === 'del') i++;
    const delEnd = i;
    const addStart = i;
    while (i < lines.length && lines[i].kind === 'add') i++;
    const addEnd = i;

    const pairs = Math.min(delEnd - delStart, addEnd - addStart);
    for (let k = 0; k < pairs; k++) {
      const d = lines[delStart + k];
      const a = lines[addStart + k];
      const wd = computeWordDiff(d.content, a.content);
      if (wd) {
        d.spans = wd.oldSpans;
        a.spans = wd.newSpans;
      }
    }
  }
}

/**
 * Parse a complete unified `git diff` string into structured file diffs and hunks.
 */
export function parseUnifiedDiff(rawText) {
  if (!rawText || !rawText.trim()) return [];
  const normalized = rawText.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  // Trim trailing empty line caused by final newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const files = [];
  let current = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;

  const finalizeHunk = () => {
    if (!current || !currentHunk) return;
    currentHunk.hunkHash = sha12(
      [currentHunk.header, ...currentHunk.lines.map((l) => `${l.kind}:${l.content}`)].join('\n'),
    );
    annotateHunkWordDiffs(currentHunk);
    current.hunks.push(currentHunk);
    currentHunk = null;
  };

  const finalizeFile = () => {
    if (!current) return;
    finalizeHunk();
    current.path = current.newPath || current.oldPath || '';
    if (!current.status) {
      if (current.isNew) current.status = 'A';
      else if (current.isDeleted) current.status = 'D';
      else if (current.isRenamed) current.status = 'R';
      else if (current.isCopied) current.status = 'C';
      else current.status = 'M';
    }
    current.diffHash = sha12(current._rawLines.join('\n'));
    delete current._rawLines;
    current.risks = classifyFileRisks(current);
    files.push(current);
    current = null;
  };

  const hunkHeaderRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      finalizeFile();
      const { oldPath, newPath } = parseDiffGitLine(line);
      current = {
        oldPath,
        newPath,
        path: newPath || oldPath || '',
        status: '',
        isNew: false,
        isDeleted: false,
        isRenamed: false,
        isCopied: false,
        isBinary: false,
        oldMode: null,
        newMode: null,
        similarity: null,
        headerLines: [line],
        hunks: [],
        additions: 0,
        deletions: 0,
        diffHash: '',
        risks: [],
        _rawLines: [line],
      };
      continue;
    }

    if (!current) continue;
    current._rawLines.push(line);

    const hm = line.match(hunkHeaderRe);
    if (hm) {
      finalizeHunk();
      oldLine = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      newLine = Number(hm[3]);
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      currentHunk = {
        index: current.hunks.length,
        header: line,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        section: hm[5].trim(),
        lines: [],
        rawLines: [line],
        hunkHash: '',
      };
      continue;
    }

    if (!currentHunk) {
      current.headerLines.push(line);
      if (line.startsWith('new file mode ')) {
        current.isNew = true;
        current.newMode = line.slice('new file mode '.length).trim();
      } else if (line.startsWith('deleted file mode ')) {
        current.isDeleted = true;
        current.oldMode = line.slice('deleted file mode '.length).trim();
      } else if (line.startsWith('old mode ')) {
        current.oldMode = line.slice('old mode '.length).trim();
      } else if (line.startsWith('new mode ')) {
        current.newMode = line.slice('new mode '.length).trim();
      } else if (line.startsWith('rename from ')) {
        current.isRenamed = true;
        current.oldPath = unquoteGitPath(line.slice('rename from '.length));
      } else if (line.startsWith('rename to ')) {
        current.isRenamed = true;
        current.newPath = unquoteGitPath(line.slice('rename to '.length));
      } else if (line.startsWith('copy from ')) {
        current.isCopied = true;
        current.oldPath = unquoteGitPath(line.slice('copy from '.length));
      } else if (line.startsWith('copy to ')) {
        current.isCopied = true;
        current.newPath = unquoteGitPath(line.slice('copy to '.length));
      } else if (line.startsWith('similarity index ')) {
        current.similarity = line.slice('similarity index '.length).trim();
      } else if (line.startsWith('--- ')) {
        const p = stripDiffPrefix(line.slice(4));
        if (p === null) current.isNew = true;
        else current.oldPath = p;
      } else if (line.startsWith('+++ ')) {
        const p = stripDiffPrefix(line.slice(4));
        if (p === null) current.isDeleted = true;
        else current.newPath = p;
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        current.isBinary = true;
      }
      continue;
    }

    // Inside a hunk
    currentHunk.rawLines.push(line);
    if (line === '\\ No newline at end of file') {
      const prev = currentHunk.lines[currentHunk.lines.length - 1];
      if (prev) prev.noNewline = true;
    } else if (line.startsWith('+')) {
      current.additions++;
      currentHunk.lines.push({
        kind: 'add',
        oldLine: null,
        newLine: newLine++,
        content: line.slice(1),
      });
    } else if (line.startsWith('-')) {
      current.deletions++;
      currentHunk.lines.push({
        kind: 'del',
        oldLine: oldLine++,
        newLine: null,
        content: line.slice(1),
      });
    } else if (line.startsWith(' ') || line === '') {
      currentHunk.lines.push({
        kind: 'ctx',
        oldLine: oldLine++,
        newLine: newLine++,
        content: line.startsWith(' ') ? line.slice(1) : '',
      });
    }
  }

  finalizeFile();
  return files;
}

/**
 * Quote a git path for patch headers when it contains whitespace or special chars.
 */
function formatPatchPath(prefix, relPath) {
  const safe = `${prefix}/${relPath.replace(/\\/g, '/')}`;
  if (/[\s"\\]/.test(safe)) {
    return `"${safe.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return safe;
}

/**
 * Build a minimal, valid unified patch containing a single hunk for `git apply`.
 */
export function buildSingleHunkPatch(fileDiff, hunk) {
  const oldRef = fileDiff.isNew
    ? '/dev/null'
    : formatPatchPath('a', fileDiff.oldPath || fileDiff.path);
  const newRef = fileDiff.isDeleted
    ? '/dev/null'
    : formatPatchPath('b', fileDiff.newPath || fileDiff.path);

  const headers = [
    `diff --git ${formatPatchPath('a', fileDiff.oldPath || fileDiff.path)} ${formatPatchPath('b', fileDiff.newPath || fileDiff.path)}`,
  ];
  if (fileDiff.isNew && fileDiff.newMode) headers.push(`new file mode ${fileDiff.newMode}`);
  if (fileDiff.isDeleted && fileDiff.oldMode) headers.push(`deleted file mode ${fileDiff.oldMode}`);
  headers.push(`--- ${oldRef}`);
  headers.push(`+++ ${newRef}`);

  return `${[...headers, ...hunk.rawLines].join('\n')}\n`;
}

/**
 * Convert an untracked text file into a synthetic FileDiff so it can be reviewed inline.
 */
export function buildSyntheticNewFileDiff(relPath, content, { isBinary = false, truncated = false, totalLines = 0 } = {}) {
  const normPath = relPath.replace(/\\/g, '/');
  if (isBinary) {
    return {
      oldPath: null,
      newPath: normPath,
      path: normPath,
      status: '?',
      isNew: true,
      isDeleted: false,
      isRenamed: false,
      isCopied: false,
      isBinary: true,
      isUntracked: true,
      oldMode: null,
      newMode: '100644',
      similarity: null,
      headerLines: [`diff --git a/${normPath} b/${normPath}`, 'new file mode 100644'],
      hunks: [],
      additions: 0,
      deletions: 0,
      diffHash: sha12(`untracked-binary:${normPath}`),
      risks: classifyFileRisks({ path: normPath, isBinary: true, isUntracked: true, additions: 0, deletions: 0, hunks: [] }),
    };
  }

  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const hunkLines = lines.map((text, idx) => ({
    kind: 'add',
    oldLine: null,
    newLine: idx + 1,
    content: text,
  }));

  const header = `@@ -0,0 +1,${lines.length} @@${truncated ? ` (showing first ${lines.length} of ${totalLines} lines)` : ''}`;
  const hunk = {
    index: 0,
    header,
    oldStart: 0,
    oldCount: 0,
    newStart: 1,
    newCount: lines.length,
    section: truncated ? `truncated (${lines.length}/${totalLines} lines)` : 'new file',
    lines: hunkLines,
    rawLines: [header, ...lines.map((l) => `+${l}`)],
    hunkHash: sha12(`${normPath}:${header}:${normalized.slice(0, 4096)}`),
  };

  const fileDiff = {
    oldPath: null,
    newPath: normPath,
    path: normPath,
    status: '?',
    isNew: true,
    isDeleted: false,
    isRenamed: false,
    isCopied: false,
    isBinary: false,
    isUntracked: true,
    truncated,
    oldMode: null,
    newMode: '100644',
    similarity: null,
    headerLines: [
      `diff --git a/${normPath} b/${normPath}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${normPath}`,
    ],
    hunks: lines.length > 0 ? [hunk] : [],
    additions: lines.length,
    deletions: 0,
    diffHash: sha12(`untracked:${normPath}:${normalized}`),
    risks: [],
  };
  fileDiff.risks = classifyFileRisks(fileDiff);
  return fileDiff;
}

// Built without vendor-specific literal key prefixes to avoid static secret-scanner false positives.
const SECRET_ASSIGN_RE =
  /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret|password|passwd)\b\s*[:=]\s*['"][A-Za-z0-9_/+=-]{12,}['"]/i;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const CONFLICT_MARKER_RE = /^(?:<{7}|>{7})\s|^={7}$/;
const DEBUG_CALL_RE = /\b(?:console\.log\s*\(|debugger\s*;|binding\.pry|pdb\.set_trace\s*\(|fmt\.Print(?:ln|f)?\s*\()/;
const TODO_RE = /\b(?:TODO|FIXME|HACK|XXX)\b/;

/**
 * Compute lightweight, objective risk and hygiene tags for a parsed file diff.
 */
export function classifyFileRisks(fileDiff) {
  const tags = [];
  const p = (fileDiff.path || fileDiff.newPath || fileDiff.oldPath || '').toLowerCase().replace(/\\/g, '/');
  const base = p.split('/').pop() || p;

  const isTest =
    /(?:^|\/)(?:__tests__|tests?|spec|e2e)(?:\/|$)/.test(p) ||
    /\.(?:test|spec)\.[a-z0-9]+$/.test(base) ||
    /_test\.(?:go|py)$/.test(base);

  const isLockfile =
    /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|go\.sum|poetry\.lock|uv\.lock|gemfile\.lock|composer\.lock)$/.test(
      base,
    );

  if (fileDiff.isBinary) tags.push({ id: 'binary', level: 'info', label: 'Binary' });
  if (fileDiff.isUntracked || fileDiff.status === '?') tags.push({ id: 'untracked', level: 'info', label: 'Untracked' });
  if (isLockfile) tags.push({ id: 'lockfile', level: 'info', label: 'Lockfile' });
  if (isTest) tags.push({ id: 'tests', level: 'info', label: 'Tests' });

  if (/(?:^|\/)(?:auth|oauth|session|login|jwt|crypto|security|rbac|acl|permissions?|secret|token)(?:\/|[._-]|$)/.test(p)) {
    tags.push({ id: 'auth', level: 'warn', label: 'Auth / Security' });
  }
  if (
    /(?:^|\/)(?:\.github\/workflows|hooks\.json|mcp_config\.json|dockerfile|docker-compose|tsconfig|package\.json|\.env)/.test(p) ||
    /\.(?:ya?ml|toml|ini)$/.test(base)
  ) {
    tags.push({ id: 'config', level: 'info', label: 'Config' });
  }
  if (/(?:^|\/)(?:migrations?|schema)(?:\/|[._-]|$)/.test(p) || /\.(?:sql|prisma|proto|graphql|gql)$/.test(base)) {
    tags.push({ id: 'schema', level: 'warn', label: 'Schema / API' });
  }

  if ((fileDiff.additions || 0) + (fileDiff.deletions || 0) >= 250) {
    tags.push({ id: 'large-diff', level: 'warn', label: 'Large diff' });
  }

  let hasSecret = false;
  let hasConflict = false;
  let hasDebug = false;
  let hasTodo = false;

  for (const hunk of fileDiff.hunks || []) {
    for (const line of hunk.lines || []) {
      const content = line.content || '';
      if (CONFLICT_MARKER_RE.test(content)) {
        hasConflict = true;
      }
      if (line.kind !== 'add') continue;
      if (!isTest && !isLockfile) {
        if (PRIVATE_KEY_HEADER_RE.test(content) || SECRET_ASSIGN_RE.test(content)) {
          hasSecret = true;
        }
        if (DEBUG_CALL_RE.test(content)) {
          hasDebug = true;
        }
      }
      if (!isLockfile && TODO_RE.test(content)) {
        hasTodo = true;
      }
    }
  }

  if (hasConflict) tags.push({ id: 'conflict', level: 'danger', label: 'Conflict marker' });
  if (hasSecret) tags.push({ id: 'secret-like', level: 'danger', label: 'Possible secret' });
  if (hasDebug) tags.push({ id: 'debug', level: 'warn', label: 'Debug log' });
  if (hasTodo) tags.push({ id: 'todo', level: 'info', label: 'TODO/FIXME' });

  return tags;
}

/**
 * Strip heavy raw patch lines when sending compact summaries to the model or UI list.
 */
export function summarizeFileDiff(fileDiff) {
  return {
    path: fileDiff.path,
    oldPath: fileDiff.oldPath,
    newPath: fileDiff.newPath,
    status: fileDiff.status,
    isBinary: Boolean(fileDiff.isBinary),
    isUntracked: Boolean(fileDiff.isUntracked),
    isRenamed: Boolean(fileDiff.isRenamed),
    additions: fileDiff.additions,
    deletions: fileDiff.deletions,
    hunkCount: (fileDiff.hunks || []).length,
    diffHash: fileDiff.diffHash,
    risks: fileDiff.risks || [],
  };
}

/**
 * Compute whether a pinned comment's original hunk/snippet still matches current file diff.
 */
export function detectCommentDrift(comment, fileDiff) {
  if (!fileDiff) return true;
  if (!fileDiff.hunks || fileDiff.hunks.length === 0) return true;

  // Exact hunk hash match -> definitely fresh.
  if (comment.hunkHash && fileDiff.hunks.some((h) => h.hunkHash === comment.hunkHash)) {
    return false;
  }

  // Fallback: check whether the referenced line number still exists with matching snippet.
  const sideKey = comment.side === 'old' ? 'oldLine' : 'newLine';
  for (const hunk of fileDiff.hunks) {
    for (const line of hunk.lines) {
      if (line[sideKey] === comment.line) {
        if (!comment.snippet) return false;
        if (line.content.trim() === String(comment.snippet).trim()) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Format open review comments into crisp, agent-ready Markdown.
 */
export function formatReviewMarkdown({ repoPath, modeLabel, comments, files = [] }) {
  const open = comments.filter((c) => c.status === 'open');
  const lines = [
    `## Patchboard Review Notes`,
    `- **Repo:** \`${repoPath}\``,
    modeLabel ? `- **Scope:** ${modeLabel}` : null,
    `- **Open comments:** ${open.length}`,
  ].filter(Boolean);

  if (open.length === 0) {
    lines.push('', 'No open review comments.');
    return lines.join('\n');
  }

  const fileMap = new Map(files.map((f) => [f.path, f]));
  const severityBadge = {
    blocker: '[BLOCKER]',
    change: '[CHANGE]',
    question: '[QUESTION]',
    nit: '[NIT]',
  };

  lines.push('');
  for (const c of open) {
    const lineLabel = c.endLine && c.endLine !== c.line ? `${c.line}-${c.endLine}` : `${c.line}`;
    const sideNote = c.side === 'old' ? ' (old line)' : '';
    const drifted = c.drifted ? ' [DRIFTED]' : '';
    const badge = severityBadge[c.severity] || '[CHANGE]';
    lines.push(`### ${badge} \`${c.file}:${lineLabel}\`${sideNote}${drifted}`);
    if (c.snippet) {
      lines.push('```', String(c.snippet).slice(0, 260), '```');
    }
    lines.push(c.body.trim());
    lines.push(`<!-- patchboard-comment-id: ${c.id} -->`);
    const meta = fileMap.get(c.file);
    if (meta && meta.risks?.length) {
      lines.push(`_File tags: ${meta.risks.map((r) => r.label).join(', ')}_`);
    }
    lines.push('');
  }
  return lines.join('\n').trim();
}
