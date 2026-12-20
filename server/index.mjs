#!/usr/bin/env node
/**
 * Patchboard MCP stdio server (zero runtime dependencies).
 * Serves interactive PR-style Git diff review tools and the bundled ui://patchboard/app.html MCP App.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  buildSingleHunkPatch,
  detectCommentDrift,
  formatReviewMarkdown,
  summarizeFileDiff,
} from './diff.mjs';
import {
  getRepoMeta,
  listRecentCommits,
  loadDiff,
  resolveRepoRoot,
  revertTarget,
  runQuickStatus,
  stageTarget,
  validateRepoRelativePath,
} from './git.mjs';
import { ReviewStore } from './store.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://patchboard/app.html';
const SERVER_INFO = { name: 'patchboard', version: '1.0.0' };
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INLINE_PAYLOAD_BYTE_BUDGET = 260 * 1024;

function parseArgs(argv) {
  let dataDir = process.env.PLUGIN_DATA || '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (a.startsWith('--data-dir=')) {
      dataDir = a.slice('--data-dir='.length);
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const store = new ReviewStore(dataDir);

let clientRoots = [];
let clientSupportsRoots = false;
let nextServerReqId = 1;
const pendingServerRequests = new Map();

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResponse(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  writeMessage({ jsonrpc: '2.0', id, error: err });
}

function requestClient(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = `pb-srv-${nextServerReqId++}`;
    const timer = setTimeout(() => {
      pendingServerRequests.delete(id);
      reject(new Error(`Timed out waiting for client ${method}`));
    }, 4000);
    pendingServerRequests.set(id, { resolve, reject, timer });
    writeMessage({ jsonrpc: '2.0', id, method, params });
  });
}

function fileUriToPath(uri) {
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

async function refreshClientRoots() {
  if (!clientSupportsRoots) return;
  try {
    const res = await requestClient('roots/list', {});
    if (res && Array.isArray(res.roots)) {
      clientRoots = res.roots
        .map((r) => (r && typeof r.uri === 'string' && r.uri.startsWith('file:') ? fileUriToPath(r.uri) : null))
        .filter(Boolean);
    }
  } catch {
    // Client may reject roots/list on surfaces without workspace roots.
  }
}

async function findRepoRoot(explicitRepo) {
  if (explicitRepo) {
    const root = await resolveRepoRoot(explicitRepo);
    if (!root) {
      throw new Error(`Not a valid Git repository: ${explicitRepo}`);
    }
    store.recordRecentRepo(root);
    return root;
  }

  const candidates = [
    process.env.PATCHBOARD_DEFAULT_REPO,
    ...clientRoots,
    process.cwd(),
    store.getLastRepo(),
    ...store.getRecentRepos(),
  ].filter(Boolean);

  for (const c of candidates) {
    const root = await resolveRepoRoot(c);
    if (root) {
      store.recordRecentRepo(root);
      return root;
    }
  }
  return null;
}

function enrichComments(comments, files) {
  const fileMap = new Map(files.map((f) => [f.path, f]));
  return comments.map((c) => {
    const f = fileMap.get(c.file);
    return {
      ...c,
      drifted: c.status === 'open' ? detectCommentDrift(c, f) : false,
    };
  });
}

function buildReviewState({ meta, diff, comments, reviewedMap, recentRepos, commits, selectedFile, inlineBudget }) {
  const enriched = enrichComments(comments, diff.files);
  const openByFile = new Map();
  const totalByFile = new Map();
  for (const c of enriched) {
    totalByFile.set(c.file, (totalByFile.get(c.file) || 0) + 1);
    if (c.status === 'open') {
      openByFile.set(c.file, (openByFile.get(c.file) || 0) + 1);
    }
  }

  const files = diff.files.map((f) => {
    const rev = reviewedMap[f.path];
    const reviewed = Boolean(rev && rev.diffHash === f.diffHash);
    const staleReview = Boolean(rev && rev.diffHash !== f.diffHash);
    return {
      ...summarizeFileDiff(f),
      reviewed,
      staleReview,
      openComments: openByFile.get(f.path) || 0,
      totalComments: totalByFile.get(f.path) || 0,
    };
  });

  let activeFile = null;
  if (selectedFile && diff.files.some((f) => f.path === selectedFile)) {
    activeFile = selectedFile;
  } else if (files.length > 0) {
    activeFile = files[0].path;
  }

  let initialFileDiff = null;
  if (activeFile) {
    const full = diff.files.find((f) => f.path === activeFile);
    if (full) {
      const compact = stripRawLines(full);
      if (Buffer.byteLength(JSON.stringify(compact), 'utf8') <= inlineBudget) {
        initialFileDiff = compact;
      }
    }
  }

  const additions = files.reduce((s, f) => s + (f.additions || 0), 0);
  const deletions = files.reduce((s, f) => s + (f.deletions || 0), 0);
  const reviewedCount = files.filter((f) => f.reviewed).length;
  const openCommentCount = enriched.filter((c) => c.status === 'open').length;
  const driftedCommentCount = enriched.filter((c) => c.status === 'open' && c.drifted).length;

  return {
    hasRepo: true,
    repo: meta,
    mode: diff.mode,
    modeLabel: diff.modeLabel,
    baseRef: diff.baseRef,
    targetRef: diff.targetRef,
    summary: {
      fileCount: files.length,
      additions,
      deletions,
      reviewedCount,
      openCommentCount,
      driftedCommentCount,
    },
    files,
    activeFile,
    initialFileDiff,
    comments: enriched,
    commits: commits || [],
    recentRepos,
  };
}

function stripRawLines(fileDiff) {
  return {
    ...fileDiff,
    hunks: (fileDiff.hunks || []).map(({ rawLines, ...rest }) => rest),
  };
}

function readAppHtml() {
  const override = process.env.PATCHBOARD_APP_HTML;
  const htmlPath = override
    ? path.resolve(override)
    : path.resolve(__dirname, '..', 'ui', 'dist', 'index.html');
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`Patchboard UI bundle not found at ${htmlPath}. Run "npm run build" in ui/.`);
  }
  return fs.readFileSync(htmlPath, 'utf8');
}

const TOOLS = [
  {
    name: 'open_review',
    title: 'Patchboard',
    description:
      'Open or refresh Patchboard, an interactive PR-style Git diff and hunk review workbench in the Auxiliary Pane. Use after editing files or when the user asks to review changes or commits.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to a Git repository. Defaults to the active workspace.' },
        mode: {
          type: 'string',
          enum: ['unstaged', 'staged', 'all', 'commit'],
          description: 'Diff scope: unstaged (+ untracked), staged, all vs HEAD, or commit range.',
        },
        baseRef: { type: 'string', description: 'Optional base ref for commit mode (e.g. HEAD~1 or main).' },
        targetRef: { type: 'string', description: 'Optional target ref for commit mode (defaults to HEAD).' },
        file: { type: 'string', description: 'Optional relative file path to focus initially.' },
      },
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Patchboard', hideFloatingComposer: true },
          { type: 'global', title: 'Patchboard' },
        ],
      },
    },
  },
  {
    name: 'diff_summary',
    title: 'Diff Summary',
    description:
      'Return a compact summary of changed files, line stats, hygiene/risk flags (auth, schema, config, debug log, conflict marker, possible secret, large diff), and open review comment counts without dumping raw diffs into context.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to a Git repository.' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'] },
        baseRef: { type: 'string' },
        targetRef: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'get_review_comments',
    title: 'Get Review Comments',
    description:
      'Fetch inline file:line review comments pinned in Patchboard, automatically checked for hunk drift against the current diff.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to a Git repository.' },
        status: { type: 'string', enum: ['open', 'resolved', 'all'], description: 'Filter by comment status (default: open).' },
        file: { type: 'string', description: 'Optional repo-relative file path filter.' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'], description: 'Diff scope used for drift checks (default: all).' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'resolve_comment',
    title: 'Resolve Review Comment',
    description: 'Mark one or more Patchboard inline review comments as resolved (or reopen them) with an optional short resolution note.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to a Git repository.' },
        id: { type: 'string', description: 'Comment ID to update.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Multiple comment IDs to update at once.' },
        status: { type: 'string', enum: ['resolved', 'open'], description: 'Target status (default: resolved).' },
        resolutionNote: { type: 'string', description: 'Optional concise note describing how it was addressed.' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  // App-only tools (zero model context overhead)
  {
    name: 'app_load_repo',
    title: 'Load Repository',
    description: 'Load or switch the active repository and diff mode inside Patchboard.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'] },
        baseRef: { type: 'string' },
        targetRef: { type: 'string' },
        file: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_get_file_diff',
    title: 'Get File Diff',
    description: 'Fetch parsed hunks and word-level inline diff spans for a single file.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'] },
        baseRef: { type: 'string' },
        targetRef: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_stage_hunk',
    title: 'Stage or Unstage Hunk',
    description: 'Stage or unstage a single hunk or an entire file.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file', 'action'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all'] },
        hunkHash: { type: 'string' },
        action: { type: 'string', enum: ['stage', 'unstage'] },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_revert_hunk',
    title: 'Revert Hunk or File',
    description: 'Revert an unstaged hunk or discard unstaged changes in a tracked file (requires confirm=true).',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file', 'confirm'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        hunkHash: { type: 'string' },
        confirm: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_add_comment',
    title: 'Add Review Comment',
    description: 'Pin an inline file:line review comment in Patchboard.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file', 'line', 'body'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        side: { type: 'string', enum: ['new', 'old'] },
        line: { type: 'integer' },
        endLine: { type: 'integer' },
        severity: { type: 'string', enum: ['blocker', 'change', 'question', 'nit'] },
        body: { type: 'string' },
        hunkHash: { type: 'string' },
        snippet: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_comment',
    title: 'Update Review Comment',
    description: 'Edit, resolve, reopen, or delete a review comment.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'id'],
      properties: {
        repo: { type: 'string' },
        id: { type: 'string' },
        body: { type: 'string' },
        severity: { type: 'string', enum: ['blocker', 'change', 'question', 'nit'] },
        status: { type: 'string', enum: ['open', 'resolved'] },
        resolutionNote: { type: 'string' },
        delete: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_set_reviewed',
    title: 'Set File Reviewed',
    description: 'Toggle reviewed status for a file keyed to its current diff hash.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file', 'reviewed'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        reviewed: { type: 'boolean' },
        diffHash: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_export_review',
    title: 'Export Review Notes',
    description: 'Format open review comments as agent-ready Markdown.',
    inputSchema: {
      type: 'object',
      required: ['repo'],
      properties: {
        repo: { type: 'string' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'] },
        baseRef: { type: 'string' },
        targetRef: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_git_status',
    title: 'Git Status',
    description: 'Return quick read-only git status output.',
    inputSchema: {
      type: 'object',
      required: ['repo'],
      properties: { repo: { type: 'string' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_get_hunk_patch',
    title: 'Get Hunk Patch',
    description: 'Return the raw unified patch text for a single hunk so it can be copied cleanly.',
    inputSchema: {
      type: 'object',
      required: ['repo', 'file', 'hunkHash'],
      properties: {
        repo: { type: 'string' },
        file: { type: 'string' },
        hunkHash: { type: 'string' },
        mode: { type: 'string', enum: ['unstaged', 'staged', 'all', 'commit'] },
        baseRef: { type: 'string' },
        targetRef: { type: 'string' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

async function handleLoadState(args = {}, { isOpenTool = false } = {}) {
  const repoRoot = await findRepoRoot(args.repo);
  if (!repoRoot) {
    return {
      content: [{ type: 'text', text: 'No Git repository detected yet. Open a repository path inside Patchboard or pass `repo`.' }],
      structuredContent: {
        hasRepo: false,
        recentRepos: store.getRecentRepos(),
        message: 'Enter a local Git repository path to start reviewing diffs.',
      },
    };
  }

  const meta = await getRepoMeta(repoRoot);
  let mode = args.mode;
  if (!mode) {
    if (meta.counts.unstaged > 0 || meta.counts.untracked > 0) mode = 'unstaged';
    else if (meta.counts.staged > 0) mode = 'staged';
    else mode = 'all';
  }

  const [diff, commits] = await Promise.all([
    loadDiff(repoRoot, { mode, baseRef: args.baseRef || null, targetRef: args.targetRef || null }),
    listRecentCommits(repoRoot, 25),
  ]);
  const comments = store.getComments(repoRoot, { status: 'all' });
  const reviewedMap = store.getReviewedMap(repoRoot);
  const state = buildReviewState({
    meta,
    diff,
    comments,
    reviewedMap,
    recentRepos: store.getRecentRepos(),
    commits,
    selectedFile: args.file || null,
    inlineBudget: isOpenTool ? INLINE_PAYLOAD_BYTE_BUDGET : 700 * 1024,
  });

  const summaryText =
    state.summary.fileCount === 0
      ? `Patchboard opened for ${meta.name} (${meta.branch}) — ${diff.modeLabel}: no changes (${state.summary.openCommentCount} open comments).`
      : `Patchboard opened for ${meta.name} (${meta.branch}) — ${diff.modeLabel}: ${state.summary.fileCount} file(s), +${state.summary.additions} -${state.summary.deletions}, ${state.summary.openCommentCount} open comment(s).`;

  return {
    content: [{ type: 'text', text: summaryText }],
    structuredContent: state,
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'open_review':
      return handleLoadState(args, { isOpenTool: true });

    case 'app_load_repo':
      return handleLoadState(args, { isOpenTool: false });

    case 'diff_summary': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error('No Git repository found. Pass `repo`.');
      const meta = await getRepoMeta(repoRoot);
      const mode = args.mode || (meta.counts.all > 0 ? 'all' : 'commit');
      const diff = await loadDiff(repoRoot, { mode, baseRef: args.baseRef || null, targetRef: args.targetRef || null });
      const comments = enrichComments(store.getComments(repoRoot, { status: 'open' }), diff.files);
      const reviewedMap = store.getReviewedMap(repoRoot);

      const files = diff.files.map((f) => ({
        ...summarizeFileDiff(f),
        reviewed: Boolean(reviewedMap[f.path]?.diffHash === f.diffHash),
        openComments: comments.filter((c) => c.file === f.path).length,
      }));
      const additions = files.reduce((s, f) => s + f.additions, 0);
      const deletions = files.reduce((s, f) => s + f.deletions, 0);

      const lines = [
        `Repo: ${meta.name} (${meta.branch})`,
        `Scope: ${diff.modeLabel}`,
        `Totals: ${files.length} file(s), +${additions} -${deletions}, ${comments.length} open comment(s)`,
      ];
      for (const f of files) {
        const flags = f.risks.map((r) => r.label).join(', ');
        const rev = f.reviewed ? ' [reviewed]' : '';
        const cCount = f.openComments ? ` (${f.openComments} comment${f.openComments === 1 ? '' : 's'})` : '';
        lines.push(`- ${f.status} ${f.path} (+${f.additions}/-${f.deletions})${rev}${cCount}${flags ? ` [${flags}]` : ''}`);
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          repo: meta,
          mode: diff.mode,
          modeLabel: diff.modeLabel,
          fileCount: files.length,
          additions,
          deletions,
          openCommentCount: comments.length,
          files,
        },
      };
    }

    case 'get_review_comments': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error('No Git repository found. Pass `repo`.');
      const mode = args.mode || 'all';
      const diff = await loadDiff(repoRoot, { mode });
      const status = args.status || 'open';
      const rawComments = store.getComments(repoRoot, { status, file: args.file || null });
      const comments = enrichComments(rawComments, diff.files);
      const md = formatReviewMarkdown({
        repoPath: repoRoot,
        modeLabel: diff.modeLabel,
        comments: status === 'open' ? comments : comments.filter((c) => c.status === 'open'),
        files: diff.files,
      });

      const text =
        status === 'open'
          ? md
          : JSON.stringify(comments, null, 2);

      return {
        content: [{ type: 'text', text }],
        structuredContent: { repo: repoRoot, status, count: comments.length, comments },
      };
    }

    case 'resolve_comment': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error('No Git repository found. Pass `repo`.');
      const targetIds = [];
      if (args.id) targetIds.push(args.id);
      if (Array.isArray(args.ids)) targetIds.push(...args.ids);
      if (targetIds.length === 0) throw new Error('Provide `id` or `ids`.');
      const status = args.status || 'resolved';
      const updated = targetIds.map((id) =>
        store.updateComment(repoRoot, String(id), { status, resolutionNote: args.resolutionNote || '' }),
      );
      return {
        content: [{ type: 'text', text: `Updated ${updated.length} comment(s) to ${status}.` }],
        structuredContent: { updated },
      };
    }

    case 'app_get_file_diff': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const safeFile = validateRepoRelativePath(repoRoot, args.file);
      const diff = await loadDiff(repoRoot, {
        mode: args.mode || 'unstaged',
        baseRef: args.baseRef || null,
        targetRef: args.targetRef || null,
      });
      const fileDiff = diff.files.find((f) => f.path === safeFile);
      if (!fileDiff) {
        return {
          content: [{ type: 'text', text: `No diff found for ${safeFile}.` }],
          structuredContent: { found: false, file: safeFile, fileDiff: null },
        };
      }
      return {
        content: [{ type: 'text', text: `Loaded diff for ${safeFile}.` }],
        structuredContent: { found: true, file: safeFile, fileDiff: stripRawLines(fileDiff) },
      };
    }

    case 'app_stage_hunk': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const res = await stageTarget(repoRoot, {
        file: args.file,
        mode: args.mode || 'unstaged',
        hunkHash: args.hunkHash || null,
        action: args.action,
      });
      return { content: [{ type: 'text', text: res.message }], structuredContent: res };
    }

    case 'app_revert_hunk': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const res = await revertTarget(repoRoot, {
        file: args.file,
        hunkHash: args.hunkHash || null,
        confirm: args.confirm === true,
      });
      return { content: [{ type: 'text', text: res.message }], structuredContent: res };
    }

    case 'app_add_comment': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const safeFile = validateRepoRelativePath(repoRoot, args.file);
      const comment = store.addComment(repoRoot, { ...args, file: safeFile });
      return {
        content: [{ type: 'text', text: `Added comment ${comment.id} on ${safeFile}:${comment.line}.` }],
        structuredContent: { comment },
      };
    }

    case 'app_update_comment': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const res = store.updateComment(repoRoot, args.id, {
        body: args.body,
        severity: args.severity,
        status: args.status,
        resolutionNote: args.resolutionNote,
        delete: args.delete === true,
      });
      return {
        content: [{ type: 'text', text: res.deleted ? `Deleted comment ${args.id}.` : `Updated comment ${args.id}.` }],
        structuredContent: res,
      };
    }

    case 'app_set_reviewed': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const safeFile = validateRepoRelativePath(repoRoot, args.file);
      store.setReviewed(repoRoot, safeFile, Boolean(args.reviewed), args.diffHash || '');
      return {
        content: [{ type: 'text', text: `${safeFile} marked ${args.reviewed ? 'reviewed' : 'unreviewed'}.` }],
        structuredContent: { file: safeFile, reviewed: Boolean(args.reviewed), diffHash: args.diffHash || '' },
      };
    }

    case 'app_export_review': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const diff = await loadDiff(repoRoot, {
        mode: args.mode || 'unstaged',
        baseRef: args.baseRef || null,
        targetRef: args.targetRef || null,
      });
      const comments = enrichComments(store.getComments(repoRoot, { status: 'open' }), diff.files);
      const markdown = formatReviewMarkdown({
        repoPath: repoRoot,
        modeLabel: diff.modeLabel,
        comments,
        files: diff.files,
      });
      return {
        content: [{ type: 'text', text: markdown }],
        structuredContent: { markdown, count: comments.length },
      };
    }

    case 'app_git_status': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const res = await runQuickStatus(repoRoot);
      return {
        content: [{ type: 'text', text: res.shortStatus || 'Working tree clean.' }],
        structuredContent: res,
      };
    }

    case 'app_get_hunk_patch': {
      const repoRoot = await findRepoRoot(args.repo);
      if (!repoRoot) throw new Error(`Invalid repository: ${args.repo}`);
      const safeFile = validateRepoRelativePath(repoRoot, args.file);
      const diff = await loadDiff(repoRoot, {
        mode: args.mode || 'unstaged',
        baseRef: args.baseRef || null,
        targetRef: args.targetRef || null,
      });
      const f = diff.files.find((item) => item.path === safeFile);
      const h = f?.hunks.find((item) => item.hunkHash === args.hunkHash);
      if (!h) throw new Error('Hunk not found. Refresh and try again.');
      const patch = buildSingleHunkPatch(f, h);
      return {
        content: [{ type: 'text', text: patch }],
        structuredContent: { patch },
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(msg) {
  // Response to a server-initiated request (e.g. roots/list).
  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingServerRequests.get(msg.id);
    if (pending) {
      pendingServerRequests.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message || 'Client request error'));
      else pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  // Notifications (no id)
  if (id === undefined) {
    if (method === 'notifications/initialized') {
      await refreshClientRoots();
    } else if (method === 'notifications/roots/list_changed') {
      await refreshClientRoots();
    }
    return;
  }

  try {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        clientSupportsRoots = Boolean(params?.capabilities?.roots);
        sendResponse(id, {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }

      case 'ping':
        sendResponse(id, {});
        return;

      case 'tools/list':
        sendResponse(id, { tools: TOOLS });
        return;

      case 'tools/call': {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          sendResponse(id, result);
        } catch (err) {
          sendResponse(id, {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          });
        }
        return;
      }

      case 'resources/list':
        sendResponse(id, {
          resources: [
            {
              uri: APP_URI,
              name: 'Patchboard UI',
              description: 'Interactive PR-style Git diff and hunk review MCP App',
              mimeType: 'text/html;profile=mcp-app',
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
        return;

      case 'resources/read': {
        if (params?.uri !== APP_URI) {
          sendError(id, -32002, `Resource not found: ${params?.uri}`);
          return;
        }
        const html = readAppHtml();
        sendResponse(id, {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        });
        return;
      }

      case 'prompts/list':
        sendResponse(id, { prompts: [] });
        return;

      default:
        sendError(id, -32601, `Method not found: ${method}`);
        return;
    }
  } catch (err) {
    sendError(id, -32603, err instanceof Error ? err.message : String(err));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
    return;
  }
  handleMessage(parsed).catch((err) => {
    process.stderr.write(`[patchboard] unhandled error: ${err.stack || err.message}\n`);
  });
});

rl.on('close', () => {
  for (const pending of pendingServerRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(new Error('Server closing'));
  }
  pendingServerRequests.clear();
  process.exit(0);
});
