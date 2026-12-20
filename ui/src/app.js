import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

// Minimal StandardSchemaV1 passthrough for custom host extension requests (e.g. toggle-aux-pane).
const PASSTHROUGH_SCHEMA = {
  '~standard': {
    version: 1,
    vendor: 'patchboard',
    validate: (value) => ({ value }),
  },
};

const app = new App({ name: 'Patchboard', version: '1.0.0' }, {}, { autoResize: true });

const state = {
  loading: true,
  busy: false,
  hasRepo: false,
  repo: null,
  mode: 'unstaged',
  modeLabel: '',
  baseRef: null,
  targetRef: null,
  summary: { fileCount: 0, additions: 0, deletions: 0, reviewedCount: 0, openCommentCount: 0, driftedCommentCount: 0 },
  files: [],
  activeFile: null,
  fileDiffCache: new Map(), // path -> fileDiff
  comments: [],
  commits: [],
  recentRepos: [],
  viewMode: 'unified', // 'unified' | 'split'
  sidebarOpen: true,
  fileFilter: 'all', // 'all' | 'unreviewed' | 'commented' | 'flagged'
  searchQuery: '',
  composer: null, // { file, side, line, endLine, hunkHash, snippet, severity, body, editingId }
  rangeAnchor: null, // { file, side, line, hunkHash }
  modal: null, // { kind: 'repo' | 'confirm-revert' | 'export', ... }
  toast: null, // { text, isError }
  showResolved: false,
  hostCaps: {},
  commitPickerTarget: 'HEAD',
  commitPickerBase: '',
  onboardDraft: '',
  errorMessage: null,
};

let toastTimer = null;
const rootEl = document.getElementById('app');

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'className') node.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') node.value = v;
      else if (k === 'checked') node.checked = Boolean(v);
      else if (k === 'disabled') node.disabled = Boolean(v);
      else if (k === 'placeholder') node.placeholder = v;
      else if (k === 'title') node.title = v;
      else if (k === 'rows') node.rows = v;
      else if (k === 'colSpan') node.colSpan = v;
      else if (k === 'autofocus') {
        if (v) queueMicrotask(() => node.focus());
      } else {
        node.setAttribute(k, v === true ? '' : String(v));
      }
    }
  }
  for (const ch of children.flat()) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
  }
  return node;
}

function showToast(text, isError = false) {
  state.toast = { text, isError };
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toast = null;
    render();
  }, isError ? 4200 : 2400);
  render();
}

function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function getStructured(result) {
  if (result && result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  return null;
}

function ingestReviewState(payload, { preserveFile = false } = {}) {
  state.loading = false;
  state.errorMessage = null;
  if (!payload || payload.hasRepo === false) {
    state.hasRepo = false;
    state.repo = null;
    state.files = [];
    state.comments = [];
    state.recentRepos = payload?.recentRepos || [];
    state.activeFile = null;
    state.fileDiffCache.clear();
    render();
    return;
  }

  const prevFile = preserveFile ? state.activeFile : null;
  state.hasRepo = true;
  state.repo = payload.repo;
  state.mode = payload.mode || 'unstaged';
  state.modeLabel = payload.modeLabel || '';
  state.baseRef = payload.baseRef || null;
  state.targetRef = payload.targetRef || null;
  state.summary = payload.summary || state.summary;
  state.files = payload.files || [];
  state.comments = payload.comments || [];
  state.commits = payload.commits || [];
  state.recentRepos = payload.recentRepos || [];
  state.fileDiffCache.clear();

  if (payload.targetRef) state.commitPickerTarget = payload.targetRef;
  else if (state.commits.length > 0 && !state.commitPickerTarget) state.commitPickerTarget = state.commits[0].short;
  state.commitPickerBase = payload.baseRef || '';

  const targetFile =
    prevFile && state.files.some((f) => f.path === prevFile)
      ? prevFile
      : payload.activeFile && state.files.some((f) => f.path === payload.activeFile)
        ? payload.activeFile
        : state.files[0]?.path || null;

  state.activeFile = targetFile;
  if (payload.initialFileDiff && payload.initialFileDiff.path) {
    state.fileDiffCache.set(payload.initialFileDiff.path, payload.initialFileDiff);
  }
  render();

  if (state.activeFile && !state.fileDiffCache.has(state.activeFile)) {
    fetchFileDiff(state.activeFile);
  }
}

async function callServer(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const msg = res.content?.find((c) => c.type === 'text')?.text || `Tool ${name} failed`;
    throw new Error(msg);
  }
  return res;
}

async function reloadRepo({ repo, mode, baseRef, targetRef, file, preserveFile = true } = {}) {
  const targetRepo = repo !== undefined ? repo : state.repo?.root;
  state.busy = true;
  render();
  try {
    const res = await callServer('app_load_repo', {
      repo: targetRepo || undefined,
      mode: mode || state.mode,
      baseRef: mode === 'commit' ? (baseRef !== undefined ? baseRef : state.baseRef || undefined) : undefined,
      targetRef: mode === 'commit' ? (targetRef !== undefined ? targetRef : state.targetRef || undefined) : undefined,
      file: file || (preserveFile ? state.activeFile : undefined) || undefined,
    });
    const sc = getStructured(res);
    if (sc) ingestReviewState(sc, { preserveFile: preserveFile && !file });
  } catch (err) {
    showToast(err.message || String(err), true);
  } finally {
    state.busy = false;
    render();
  }
}

async function fetchFileDiff(filePath) {
  if (!state.repo?.root || !filePath) return;
  try {
    const res = await callServer('app_get_file_diff', {
      repo: state.repo.root,
      file: filePath,
      mode: state.mode,
      baseRef: state.baseRef || undefined,
      targetRef: state.targetRef || undefined,
    });
    const sc = getStructured(res);
    if (sc?.found && sc.fileDiff) {
      state.fileDiffCache.set(filePath, sc.fileDiff);
      if (state.activeFile === filePath) render();
    }
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

function selectFile(filePath) {
  if (!filePath || filePath === state.activeFile) return;
  state.activeFile = filePath;
  state.rangeAnchor = null;
  render();
  if (!state.fileDiffCache.has(filePath)) {
    fetchFileDiff(filePath);
  }
  const stage = document.querySelector('.pb-stage');
  if (stage) stage.scrollTop = 0;
}

function splitPath(p) {
  const norm = String(p || '').replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: norm };
  return { dir: norm.slice(0, idx), base: norm.slice(idx + 1) };
}

function filteredFiles() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.files.filter((f) => {
    if (q && !f.path.toLowerCase().includes(q)) return false;
    if (state.fileFilter === 'unreviewed') return !f.reviewed;
    if (state.fileFilter === 'commented') return f.openComments > 0;
    if (state.fileFilter === 'flagged') return f.risks?.some((r) => r.level === 'warn' || r.level === 'danger');
    return true;
  });
}

function commentsForFile(filePath) {
  return state.comments.filter((c) => c.file === filePath && (state.showResolved || c.status === 'open'));
}

function toFileUri(repoRoot, relPath) {
  const abs = `${repoRoot.replace(/[\\/]+$/, '')}/${relPath}`.replace(/\\/g, '/');
  const normalized = /^[A-Za-z]:\//.test(abs) ? `/${abs}` : abs;
  return `file://${normalized.split('/').map((seg, i) => (i === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/')}`;
}

async function openFileInEditor(relPath) {
  if (!state.repo?.root) return;
  const uri = toFileUri(state.repo.root, relPath);
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      PASSTHROUGH_SCHEMA,
    );
    if (res?.isError) {
      showToast('In-pane file view is unavailable on this surface.', true);
    }
  } catch {
    showToast('Host does not support opening files from this view.', true);
  }
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    // Sandboxed iframes sometimes block navigator.clipboard; use fallback selection copy.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      const ok = document.execCommand('copy');
      if (ok) showToast(successMsg);
      else showToast('Clipboard unavailable. Select and copy from Export modal.', true);
    } catch {
      showToast('Clipboard unavailable. Select and copy from Export modal.', true);
    } finally {
      ta.remove();
    }
  }
}

async function sendReviewToChat() {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_export_review', {
      repo: state.repo.root,
      mode: state.mode,
      baseRef: state.baseRef || undefined,
      targetRef: state.targetRef || undefined,
    });
    const sc = getStructured(res);
    const md = sc?.markdown || '';
    if (!sc?.count) {
      showToast('No open comments to send.');
      return;
    }
    const prompt = `Please address these Patchboard review comments:\n\n${md}`;
    if (state.hostCaps?.message) {
      await app.sendMessage({ role: 'user', content: [{ type: 'text', text: prompt }] });
      showToast(`Sent ${sc.count} review note(s) to chat.`);
    } else {
      state.modal = { kind: 'export', markdown: prompt, count: sc.count };
      render();
    }
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function attachReviewContext() {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_export_review', {
      repo: state.repo.root,
      mode: state.mode,
      baseRef: state.baseRef || undefined,
      targetRef: state.targetRef || undefined,
    });
    const sc = getStructured(res);
    if (!sc?.count) {
      showToast('No open comments to attach.');
      return;
    }
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: sc.markdown,
          _meta: {
            'com.google.antigravity/ui': {
              label: `Patchboard review (${sc.count} ${sc.count === 1 ? 'note' : 'notes'})`,
              description: `${state.repo.name} · ${state.modeLabel}`,
            },
          },
        },
      ],
    });
    showToast(`Attached ${sc.count} note(s) to your next message.`);
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function openExportModal() {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_export_review', {
      repo: state.repo.root,
      mode: state.mode,
      baseRef: state.baseRef || undefined,
      targetRef: state.targetRef || undefined,
    });
    const sc = getStructured(res);
    state.modal = { kind: 'export', markdown: sc?.markdown || '', count: sc?.count || 0 };
    render();
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function handleStage(file, action, hunkHash = null) {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_stage_hunk', {
      repo: state.repo.root,
      file,
      mode: state.mode,
      hunkHash: hunkHash || undefined,
      action,
    });
    showToast(res.content?.[0]?.text || 'Updated index.');
    await reloadRepo({ preserveFile: true });
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function handleConfirmRevert() {
  const m = state.modal;
  if (!m || m.kind !== 'confirm-revert' || !state.repo?.root) return;
  state.modal = null;
  render();
  try {
    const res = await callServer('app_revert_hunk', {
      repo: state.repo.root,
      file: m.file,
      hunkHash: m.hunkHash || undefined,
      confirm: true,
    });
    showToast(res.content?.[0]?.text || 'Reverted.');
    await reloadRepo({ preserveFile: true });
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function toggleReviewed(fileSummary) {
  if (!state.repo?.root || !fileSummary) return;
  const next = !fileSummary.reviewed;
  try {
    await callServer('app_set_reviewed', {
      repo: state.repo.root,
      file: fileSummary.path,
      reviewed: next,
      diffHash: fileSummary.diffHash,
    });
    fileSummary.reviewed = next;
    fileSummary.staleReview = false;
    state.summary.reviewedCount = state.files.filter((f) => f.reviewed).length;
    render();
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function copyHunkPatch(filePath, hunkHash) {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_get_hunk_patch', {
      repo: state.repo.root,
      file: filePath,
      hunkHash,
      mode: state.mode,
      baseRef: state.baseRef || undefined,
      targetRef: state.targetRef || undefined,
    });
    const patch = getStructured(res)?.patch || '';
    if (patch) await copyText(patch, 'Copied hunk patch.');
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

function openLineComposer({ file, side, line, hunkHash, snippet, shiftKey }) {
  if (shiftKey && state.rangeAnchor && state.rangeAnchor.file === file && state.rangeAnchor.side === side && state.rangeAnchor.hunkHash === hunkHash) {
    const start = Math.min(state.rangeAnchor.line, line);
    const end = Math.max(state.rangeAnchor.line, line);
    state.composer = {
      file,
      side,
      line: start,
      endLine: end,
      hunkHash,
      snippet,
      severity: 'change',
      body: '',
      editingId: null,
    };
    state.rangeAnchor = null;
  } else {
    state.rangeAnchor = { file, side, line, hunkHash };
    state.composer = {
      file,
      side,
      line,
      endLine: line,
      hunkHash,
      snippet,
      severity: 'change',
      body: '',
      editingId: null,
    };
  }
  render();
}

async function submitComposer() {
  const c = state.composer;
  if (!c || !state.repo?.root) return;
  const body = (c.body || '').trim();
  if (!body) {
    showToast('Comment cannot be empty.', true);
    return;
  }
  try {
    if (c.editingId) {
      const res = await callServer('app_update_comment', {
        repo: state.repo.root,
        id: c.editingId,
        body,
        severity: c.severity,
      });
      const updated = getStructured(res);
      const idx = state.comments.findIndex((item) => item.id === c.editingId);
      if (idx !== -1 && updated?.id) state.comments[idx] = { ...state.comments[idx], ...updated };
      showToast('Updated comment.');
    } else {
      const res = await callServer('app_add_comment', {
        repo: state.repo.root,
        file: c.file,
        side: c.side,
        line: c.line,
        endLine: c.endLine,
        severity: c.severity,
        body,
        hunkHash: c.hunkHash,
        snippet: c.snippet,
      });
      const added = getStructured(res)?.comment;
      if (added) state.comments.push({ ...added, drifted: false });
      showToast(`Pinned note on ${c.file}:${c.line}.`);
    }
    state.composer = null;
    state.rangeAnchor = null;
    recomputeCommentCounts();
    render();
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

async function updateCommentAction(id, patch) {
  if (!state.repo?.root) return;
  try {
    const res = await callServer('app_update_comment', { repo: state.repo.root, id, ...patch });
    const sc = getStructured(res);
    if (patch.delete || sc?.deleted) {
      state.comments = state.comments.filter((c) => c.id !== id);
      showToast('Deleted comment.');
    } else {
      const idx = state.comments.findIndex((c) => c.id === id);
      if (idx !== -1) state.comments[idx] = { ...state.comments[idx], ...sc };
      showToast(patch.status === 'resolved' ? 'Resolved.' : patch.status === 'open' ? 'Reopened.' : 'Saved.');
    }
    recomputeCommentCounts();
    render();
  } catch (err) {
    showToast(err.message || String(err), true);
  }
}

function recomputeCommentCounts() {
  state.summary.openCommentCount = state.comments.filter((c) => c.status === 'open').length;
  state.summary.driftedCommentCount = state.comments.filter((c) => c.status === 'open' && c.drifted).length;
  for (const f of state.files) {
    f.openComments = state.comments.filter((c) => c.file === f.path && c.status === 'open').length;
    f.totalComments = state.comments.filter((c) => c.file === f.path).length;
  }
}

function renderCodeContent(content, spans, kind, noNewline) {
  const frag = document.createDocumentFragment();
  if (Array.isArray(spans) && spans.length > 0) {
    const tokClass = kind === 'add' ? 'pb-tok-add' : 'pb-tok-del';
    for (const [changed, text] of spans) {
      if (changed) {
        frag.appendChild(h('span', { className: tokClass }, text));
      } else {
        frag.appendChild(document.createTextNode(text));
      }
    }
  } else {
    frag.appendChild(document.createTextNode(content || ' '));
  }
  if (noNewline) {
    frag.appendChild(h('span', { className: 'pb-no-nl' }, 'no newline'));
  }
  return frag;
}

function renderCommentCard(c) {
  const lineText = c.endLine && c.endLine !== c.line ? `L${c.line}–${c.endLine}` : `L${c.line}`;
  const isEditing = state.composer && state.composer.editingId === c.id;
  if (isEditing) return renderComposerBox();

  return h(
    'div',
    { className: `pb-comment-card sev-${c.severity} ${c.status === 'resolved' ? 'resolved' : ''}` },
    h(
      'div',
      { className: 'pb-comment-head' },
      h(
        'div',
        { className: 'pb-comment-meta' },
        h('span', { className: `pb-sev pb-sev-${c.severity}` }, c.severity),
        h('span', { style: { fontFamily: 'var(--pb-mono)', color: 'var(--pb-fg-muted)' } }, `${lineText}${c.side === 'old' ? ' (old)' : ''}`),
        c.drifted ? h('span', { className: 'pb-risk-chip pb-risk-warn', title: 'Line or hunk changed since this comment was pinned' }, 'Drifted') : null,
        c.status === 'resolved' ? h('span', { className: 'pb-risk-chip pb-risk-info' }, 'Resolved') : null,
      ),
      h(
        'div',
        { style: { display: 'flex', gap: '3px' } },
        h('button', {
          className: 'pb-btn pb-btn-sm pb-btn-ghost',
          onClick: () => updateCommentAction(c.id, { status: c.status === 'open' ? 'resolved' : 'open' }),
        }, c.status === 'open' ? 'Resolve' : 'Reopen'),
        h('button', {
          className: 'pb-btn pb-btn-sm pb-btn-ghost',
          onClick: () => {
            state.composer = {
              file: c.file,
              side: c.side,
              line: c.line,
              endLine: c.endLine,
              hunkHash: c.hunkHash,
              snippet: c.snippet,
              severity: c.severity,
              body: c.body,
              editingId: c.id,
            };
            render();
          },
        }, 'Edit'),
        h('button', {
          className: 'pb-btn pb-btn-sm pb-btn-ghost',
          style: { color: 'var(--pb-danger-fg)' },
          onClick: () => updateCommentAction(c.id, { delete: true }),
        }, 'Delete'),
      ),
    ),
    h('div', { className: 'pb-comment-body' }, c.body),
    c.resolutionNote ? h('div', { className: 'pb-comment-res' }, `Resolution: ${c.resolutionNote}`) : null,
  );
}

function renderComposerBox() {
  const c = state.composer;
  if (!c) return null;
  const lineLabel = c.endLine && c.endLine !== c.line ? `L${c.line}–${c.endLine}` : `L${c.line}`;
  const severities = ['change', 'blocker', 'question', 'nit'];

  const ta = h('textarea', {
    className: 'pb-textarea',
    rows: 3,
    placeholder: c.editingId ? 'Edit review note…' : 'Write a review note for this line… (Shift+click another line for a range)',
    value: c.body,
    autofocus: true,
    onInput: (e) => {
      c.body = e.target.value;
    },
    onKeydown: (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        submitComposer();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        state.composer = null;
        render();
      }
    },
  });

  return h(
    'div',
    { className: 'pb-composer' },
    h(
      'div',
      { className: 'pb-composer-top' },
      h('span', null, `${c.editingId ? 'Editing' : 'New note on'} ${c.file}:${lineLabel}${c.side === 'old' ? ' (old)' : ''}`),
      h(
        'div',
        { className: 'pb-sev-picker' },
        severities.map((sev) =>
          h('button', {
            className: `pb-sev-opt ${c.severity === sev ? 'active' : ''}`,
            onClick: () => {
              c.severity = sev;
              render();
            },
          }, sev),
        ),
      ),
    ),
    ta,
    h(
      'div',
      { className: 'pb-composer-foot' },
      h('span', { className: 'pb-hint' }, 'Ctrl/Cmd+Enter to save · Esc to cancel'),
      h(
        'div',
        { style: { display: 'flex', gap: '5px' } },
        h('button', {
          className: 'pb-btn pb-btn-sm',
          onClick: () => {
            state.composer = null;
            render();
          },
        }, 'Cancel'),
        h('button', { className: 'pb-btn pb-btn-sm pb-btn-primary', onClick: submitComposer }, c.editingId ? 'Update' : 'Pin Note'),
      ),
    ),
  );
}

function buildSplitRows(hunk) {
  const rows = [];
  const lines = hunk.lines || [];
  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (ln.kind === 'ctx') {
      rows.push({ left: ln, right: ln });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++]);
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++]);
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: dels[k] || null, right: adds[k] || null });
    }
  }
  return rows;
}

function lineSelected(file, side, lineNum) {
  const c = state.composer;
  if (!c || c.file !== file || c.side !== side) return false;
  return lineNum >= c.line && lineNum <= (c.endLine || c.line);
}

function renderUnifiedHunkTable(fileDiff, hunk, fileComments, placedCommentIds) {
  const tbody = h('tbody');
  for (const ln of hunk.lines || []) {
    const side = ln.kind === 'del' ? 'old' : 'new';
    const lineNum = side === 'old' ? ln.oldLine : ln.newLine;
    const op = ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' ';
    const selected = lineNum !== null && lineSelected(fileDiff.path, side, lineNum);

    tbody.appendChild(
      h(
        'tr',
        { className: `pb-line pb-line-${ln.kind} ${selected ? 'pb-line-selected' : ''}` },
        h('td', { className: 'pb-ln' }, ln.oldLine ?? ''),
        h('td', { className: 'pb-ln' }, ln.newLine ?? ''),
        h(
          'td',
          { className: 'pb-gutter-op' },
          op,
          lineNum !== null
            ? h('button', {
                className: 'pb-add-btn',
                title: 'Add inline comment (Shift+click for range)',
                onClick: (e) =>
                  openLineComposer({
                    file: fileDiff.path,
                    side,
                    line: lineNum,
                    hunkHash: hunk.hunkHash,
                    snippet: ln.content,
                    shiftKey: e.shiftKey,
                  }),
              }, '+')
            : null,
        ),
        h('td', { className: 'pb-code' }, renderCodeContent(ln.content, ln.spans, ln.kind, ln.noNewline)),
      ),
    );

    // Inline comments anchored to this line
    const matching = fileComments.filter((c) => c.side === side && (c.endLine || c.line) === lineNum && !placedCommentIds.has(c.id));
    if (matching.length > 0) {
      for (const c of matching) placedCommentIds.add(c.id);
      tbody.appendChild(
        h(
          'tr',
          { className: 'pb-comment-row' },
          h(
            'td',
            { colSpan: 4 },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, matching.map(renderCommentCard)),
          ),
        ),
      );
    }

    // Active new-comment composer anchored below this line
    if (
      state.composer &&
      !state.composer.editingId &&
      state.composer.file === fileDiff.path &&
      state.composer.side === side &&
      (state.composer.endLine || state.composer.line) === lineNum
    ) {
      tbody.appendChild(h('tr', { className: 'pb-comment-row' }, h('td', { colSpan: 4 }, renderComposerBox())));
    }
  }

  return h(
    'div',
    { className: 'pb-diff-wrap' },
    h(
      'table',
      { className: 'pb-diff-table' },
      h(
        'colgroup',
        null,
        h('col', { style: { width: '44px' } }),
        h('col', { style: { width: '44px' } }),
        h('col', { style: { width: '22px' } }),
        h('col'),
      ),
      tbody,
    ),
  );
}

function renderSplitHunkTable(fileDiff, hunk, fileComments, placedCommentIds) {
  const tbody = h('tbody');
  const rows = buildSplitRows(hunk);

  for (const row of rows) {
    const l = row.left;
    const r = row.right;
    const lClass = !l ? 'pb-split-cell-empty' : l.kind === 'del' ? 'pb-split-cell-del' : '';
    const rClass = !r ? 'pb-split-cell-empty' : r.kind === 'add' ? 'pb-split-cell-add' : '';
    const lLnClass = l?.kind === 'del' ? 'pb-split-ln-del' : '';
    const rLnClass = r?.kind === 'add' ? 'pb-split-ln-add' : '';

    tbody.appendChild(
      h(
        'tr',
        { className: 'pb-line' },
        h('td', { className: `pb-ln ${lLnClass}` }, l?.oldLine ?? ''),
        h(
          'td',
          { className: `pb-gutter-op ${lClass}` },
          l?.kind === 'del' ? '-' : '',
          l?.oldLine !== null && l?.oldLine !== undefined
            ? h('button', {
                className: 'pb-add-btn',
                title: 'Comment on old line',
                onClick: (e) =>
                  openLineComposer({
                    file: fileDiff.path,
                    side: 'old',
                    line: l.oldLine,
                    hunkHash: hunk.hunkHash,
                    snippet: l.content,
                    shiftKey: e.shiftKey,
                  }),
              }, '+')
            : null,
        ),
        h('td', { className: `pb-code ${lClass}` }, l ? renderCodeContent(l.content, l.kind === 'del' ? l.spans : null, 'del', l.noNewline) : ''),
        h('td', { className: `pb-ln pb-split-divider ${rLnClass}` }, r?.newLine ?? ''),
        h(
          'td',
          { className: `pb-gutter-op ${rClass}` },
          r?.kind === 'add' ? '+' : '',
          r?.newLine !== null && r?.newLine !== undefined
            ? h('button', {
                className: 'pb-add-btn',
                title: 'Comment on new line',
                onClick: (e) =>
                  openLineComposer({
                    file: fileDiff.path,
                    side: 'new',
                    line: r.newLine,
                    hunkHash: hunk.hunkHash,
                    snippet: r.content,
                    shiftKey: e.shiftKey,
                  }),
              }, '+')
            : null,
        ),
        h('td', { className: `pb-code ${rClass}` }, r ? renderCodeContent(r.content, r.kind === 'add' ? r.spans : null, 'add', r.noNewline) : ''),
      ),
    );

    const matching = fileComments.filter(
      (c) =>
        !placedCommentIds.has(c.id) &&
        ((c.side === 'old' && l?.oldLine === (c.endLine || c.line)) ||
          (c.side === 'new' && r?.newLine === (c.endLine || c.line))),
    );
    if (matching.length > 0) {
      for (const c of matching) placedCommentIds.add(c.id);
      tbody.appendChild(
        h(
          'tr',
          { className: 'pb-comment-row' },
          h(
            'td',
            { colSpan: 6 },
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, matching.map(renderCommentCard)),
          ),
        ),
      );
    }

    const comp = state.composer;
    if (
      comp &&
      !comp.editingId &&
      comp.file === fileDiff.path &&
      ((comp.side === 'old' && l?.oldLine === (comp.endLine || comp.line)) ||
        (comp.side === 'new' && r?.newLine === (comp.endLine || comp.line)))
    ) {
      tbody.appendChild(h('tr', { className: 'pb-comment-row' }, h('td', { colSpan: 6 }, renderComposerBox())));
    }
  }

  return h(
    'div',
    { className: 'pb-diff-wrap' },
    h(
      'table',
      { className: 'pb-diff-table' },
      h(
        'colgroup',
        null,
        h('col', { style: { width: '40px' } }),
        h('col', { style: { width: '20px' } }),
        h('col', { style: { width: 'calc(50% - 60px)' } }),
        h('col', { style: { width: '40px' } }),
        h('col', { style: { width: '20px' } }),
        h('col', { style: { width: 'calc(50% - 60px)' } }),
      ),
      tbody,
    ),
  );
}

function renderHeader() {
  const { reviewedCount, fileCount, additions, deletions, openCommentCount } = state.summary;
  const pct = fileCount > 0 ? Math.round((reviewedCount / fileCount) * 100) : 0;

  return h(
    'header',
    { className: 'pb-header' },
    h(
      'div',
      { className: 'pb-header-left' },
      h(
        'button',
        {
          className: 'pb-btn pb-btn-sm pb-btn-ghost',
          title: 'Toggle file list',
          onClick: () => {
            state.sidebarOpen = !state.sidebarOpen;
            render();
          },
        },
        state.sidebarOpen ? '◧' : '☰',
      ),
      h('span', { className: 'pb-brand' }, 'Patchboard'),
      state.hasRepo
        ? h(
            'button',
            {
              className: 'pb-repo-btn',
              title: state.repo?.root || '',
              onClick: () => {
                state.modal = { kind: 'repo', draft: state.repo?.root || '' };
                render();
              },
            },
            h('span', { className: 'pb-repo-name' }, state.repo?.name || 'Repo'),
            h('span', { className: 'pb-branch' }, state.repo?.branch || ''),
          )
        : null,
      state.hasRepo && fileCount > 0
        ? h(
            'span',
            { className: 'pb-progress-pill', title: `${reviewedCount} of ${fileCount} files reviewed` },
            h('span', { className: 'pb-progress-bar' }, h('span', { className: 'pb-progress-fill', style: { width: `${pct}%` } })),
            h('span', null, `${reviewedCount}/${fileCount}`),
          )
        : null,
      state.hasRepo && fileCount > 0
        ? h(
            'span',
            { style: { display: 'inline-flex', gap: '5px', alignItems: 'center' } },
            h('span', { className: 'pb-stat-add' }, `+${additions}`),
            h('span', { className: 'pb-stat-del' }, `-${deletions}`),
          )
        : null,
    ),
    h(
      'div',
      { className: 'pb-header-right' },
      state.hasRepo
        ? h(
            'div',
            { className: 'pb-seg', title: 'Diff layout (shortcut: s)' },
            h('button', { className: state.viewMode === 'unified' ? 'active' : '', onClick: () => { state.viewMode = 'unified'; render(); } }, 'Unified'),
            h('button', { className: state.viewMode === 'split' ? 'active' : '', onClick: () => { state.viewMode = 'split'; render(); } }, 'Split'),
          )
        : null,
      state.hasRepo
        ? h('button', {
            className: 'pb-btn pb-btn-sm',
            disabled: state.busy,
            title: 'Refresh diff (shortcut: g)',
            onClick: () => reloadRepo({ preserveFile: true }),
          }, state.busy ? 'Syncing…' : 'Refresh')
        : null,
      state.hasRepo && state.hostCaps?.updateModelContext
        ? h('button', {
            className: 'pb-btn pb-btn-sm',
            disabled: openCommentCount === 0,
            title: 'Attach open review comments as context pill on next message',
            onClick: attachReviewContext,
          }, 'Attach')
        : null,
      state.hasRepo
        ? h('button', {
            className: 'pb-btn pb-btn-sm',
            disabled: openCommentCount === 0,
            title: 'Preview or copy Markdown review notes',
            onClick: openExportModal,
          }, 'Export')
        : null,
      state.hasRepo && state.hostCaps?.message
        ? h('button', {
            className: 'pb-btn pb-btn-sm pb-btn-primary',
            disabled: openCommentCount === 0,
            onClick: sendReviewToChat,
          }, openCommentCount > 0 ? `Send Review (${openCommentCount})` : 'Send Review')
        : null,
    ),
  );
}

function renderSubbar() {
  if (!state.hasRepo) return null;
  const counts = state.repo?.counts || { unstaged: 0, staged: 0, untracked: 0, all: 0 };
  const unstagedTotal = (counts.unstaged || 0) + (counts.untracked || 0);

  const modes = [
    { id: 'unstaged', label: 'Unstaged', count: unstagedTotal },
    { id: 'staged', label: 'Staged', count: counts.staged || 0 },
    { id: 'all', label: 'All vs HEAD', count: counts.all || 0 },
    { id: 'commit', label: 'Commits', count: null },
  ];

  const commitControls =
    state.mode === 'commit' && state.commits.length > 0
      ? h(
          'div',
          { className: 'pb-commit-strip' },
          h(
            'select',
            {
              className: 'pb-select',
              style: { width: 'auto', maxWidth: '250px', padding: '3px 6px', fontSize: '11.5px' },
              value: state.commitPickerTarget || state.commits[0].short,
              onChange: (e) => {
                state.commitPickerTarget = e.target.value;
                state.commitPickerBase = '';
                reloadRepo({ mode: 'commit', baseRef: '', targetRef: e.target.value, preserveFile: false });
              },
            },
            state.commits.map((c) =>
              h('option', { value: c.short }, `${c.short} — ${c.subject.slice(0, 44)}`),
            ),
          ),
          h('input', {
            className: 'pb-input',
            style: { width: '110px', padding: '3px 6px', fontSize: '11.5px' },
            placeholder: 'Base ref (opt)',
            value: state.commitPickerBase,
            onInput: (e) => { state.commitPickerBase = e.target.value; },
            onKeydown: (e) => {
              if (e.key === 'Enter') {
                reloadRepo({
                  mode: 'commit',
                  baseRef: state.commitPickerBase.trim() || null,
                  targetRef: state.commitPickerTarget || 'HEAD',
                  preserveFile: false,
                });
              }
            },
          }),
          h('button', {
            className: 'pb-btn pb-btn-sm',
            onClick: () =>
              reloadRepo({
                mode: 'commit',
                baseRef: state.commitPickerBase.trim() || null,
                targetRef: state.commitPickerTarget || 'HEAD',
                preserveFile: false,
              }),
          }, 'Compare'),
        )
      : null;

  return h(
    'div',
    { className: 'pb-subbar' },
    h(
      'div',
      { className: 'pb-seg' },
      modes.map((m) =>
        h(
          'button',
          {
            className: state.mode === m.id ? 'active' : '',
            onClick: () =>
              reloadRepo({
                mode: m.id,
                baseRef: m.id === 'commit' ? null : undefined,
                targetRef: m.id === 'commit' ? state.commits[0]?.short || 'HEAD' : undefined,
                preserveFile: false,
              }),
          },
          m.label,
          m.count !== null ? h('span', { className: 'pb-count' }, m.count) : null,
        ),
      ),
    ),
    commitControls || h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', color: 'var(--pb-fg-soft)' } },
      state.comments.some((c) => c.status === 'resolved')
        ? h('button', {
            className: 'pb-btn pb-btn-sm pb-btn-ghost',
            onClick: () => { state.showResolved = !state.showResolved; render(); },
          }, state.showResolved ? 'Hide resolved' : 'Show resolved')
        : null,
      h('span', null, state.modeLabel),
    ),
  );
}

function renderSidebar() {
  if (!state.hasRepo) return null;
  const visible = filteredFiles();
  const filters = [
    { id: 'all', label: 'All' },
    { id: 'unreviewed', label: 'Left' },
    { id: 'commented', label: 'Notes' },
    { id: 'flagged', label: 'Risks' },
  ];

  return h(
    'aside',
    { className: `pb-sidebar ${state.sidebarOpen ? '' : 'collapsed'}` },
    h(
      'div',
      { className: 'pb-sidebar-top' },
      h('input', {
        id: 'pb-file-search',
        className: 'pb-input',
        placeholder: 'Filter files… (/)',
        value: state.searchQuery,
        onInput: (e) => {
          state.searchQuery = e.target.value;
          render();
          const el = document.getElementById('pb-file-search');
          if (el) {
            el.focus();
            el.setSelectionRange(state.searchQuery.length, state.searchQuery.length);
          }
        },
      }),
      h(
        'div',
        { className: 'pb-filter-row' },
        filters.map((flt) =>
          h('button', {
            className: `pb-filter-chip ${state.fileFilter === flt.id ? 'active' : ''}`,
            onClick: () => { state.fileFilter = flt.id; render(); },
          }, flt.label),
        ),
      ),
    ),
    h(
      'div',
      { className: 'pb-file-list' },
      visible.length === 0
        ? h('div', { style: { padding: '14px 10px', color: 'var(--pb-fg-soft)', fontSize: '11.5px', textAlign: 'center' } }, state.files.length === 0 ? 'No changed files.' : 'No files match filter.')
        : visible.map((f) => {
            const { dir, base } = splitPath(f.path);
            const hasDanger = f.risks?.some((r) => r.level === 'danger');
            const hasWarn = f.risks?.some((r) => r.level === 'warn');
            return h(
              'button',
              {
                className: `pb-file-item ${state.activeFile === f.path ? 'active' : ''}`,
                title: f.path,
                onClick: () => selectFile(f.path),
              },
              h(
                'div',
                { className: 'pb-file-row' },
                h('span', { className: `pb-status pb-status-${f.status}` }, f.status),
                h('span', { className: 'pb-file-base' }, base),
                f.reviewed ? h('span', { className: 'pb-check', title: 'Reviewed' }, '✓') : null,
                f.staleReview ? h('span', { className: 'pb-stale-dot', title: 'Changed since last review' }) : null,
              ),
              dir ? h('div', { className: 'pb-file-dir' }, dir) : null,
              h(
                'div',
                { className: 'pb-file-meta' },
                h('span', { className: 'pb-stat-add' }, `+${f.additions}`),
                h('span', { className: 'pb-stat-del' }, `-${f.deletions}`),
                f.openComments > 0 ? h('span', { className: 'pb-comment-badge' }, `${f.openComments} note${f.openComments === 1 ? '' : 's'}`) : null,
                hasDanger
                  ? h('span', { className: 'pb-risk-chip pb-risk-danger' }, '!')
                  : hasWarn
                    ? h('span', { className: 'pb-risk-chip pb-risk-warn' }, 'risk')
                    : null,
              ),
            );
          }),
    ),
  );
}

function renderDiffStage() {
  if (!state.hasRepo) {
    return renderOnboarding();
  }

  if (state.files.length === 0) {
    return h(
      'main',
      { className: 'pb-stage' },
      h(
        'div',
        { className: 'pb-empty' },
        h('h2', null, state.mode === 'unstaged' ? 'Working tree is clean' : state.mode === 'staged' ? 'No staged changes' : 'No diff in this scope'),
        h('p', null, state.commits.length > 0 ? 'Inspect the latest commit or pick any commit below to review its hunks.' : 'Make edits in your repository and hit Refresh.'),
        state.commits.length > 0
          ? h(
              'button',
              {
                className: 'pb-btn pb-btn-primary',
                onClick: () => reloadRepo({ mode: 'commit', baseRef: null, targetRef: state.commits[0].short, preserveFile: false }),
              },
              `Inspect latest commit (${state.commits[0].short})`,
            )
          : null,
        state.commits.length > 0
          ? h(
              'div',
              { className: 'pb-commit-list' },
              state.commits.slice(0, 8).map((c) =>
                h(
                  'button',
                  {
                    className: 'pb-commit-row',
                    onClick: () => reloadRepo({ mode: 'commit', baseRef: null, targetRef: c.short, preserveFile: false }),
                  },
                  h('span', { className: 'pb-commit-sha' }, c.short),
                  h('span', { className: 'pb-commit-subj' }, c.subject),
                  h('span', { className: 'pb-commit-date' }, c.relativeDate),
                ),
              ),
            )
          : null,
      ),
    );
  }

  const fileSummary = state.files.find((f) => f.path === state.activeFile) || state.files[0];
  const fileDiff = state.fileDiffCache.get(fileSummary.path);
  const fileComments = commentsForFile(fileSummary.path);
  const placedCommentIds = new Set();

  const canStage = state.mode === 'unstaged';
  const canUnstage = state.mode === 'staged';
  const canRevert = state.mode === 'unstaged' && !fileSummary.isUntracked;

  const header = h(
    'div',
    { className: 'pb-file-header' },
    h(
      'div',
      { className: 'pb-file-header-top' },
      h(
        'div',
        { className: 'pb-file-title' },
        h('span', { className: `pb-status pb-status-${fileSummary.status}` }, fileSummary.status),
        h('span', { className: 'pb-file-title-path', title: fileSummary.path }, fileSummary.isRenamed && fileSummary.oldPath ? `${fileSummary.oldPath} → ${fileSummary.path}` : fileSummary.path),
        h('span', { className: 'pb-stat-add' }, `+${fileSummary.additions}`),
        h('span', { className: 'pb-stat-del' }, `-${fileSummary.deletions}`),
      ),
      h(
        'div',
        { className: 'pb-file-actions' },
        h('button', { className: 'pb-btn pb-btn-sm', onClick: () => openFileInEditor(fileSummary.path) }, 'Open File'),
        canStage
          ? h('button', { className: 'pb-btn pb-btn-sm', onClick: () => handleStage(fileSummary.path, 'stage') }, 'Stage File')
          : null,
        canUnstage
          ? h('button', { className: 'pb-btn pb-btn-sm', onClick: () => handleStage(fileSummary.path, 'unstage') }, 'Unstage File')
          : null,
        canRevert
          ? h('button', {
              className: 'pb-btn pb-btn-sm pb-btn-danger',
              onClick: () => {
                state.modal = { kind: 'confirm-revert', file: fileSummary.path, hunkHash: null, label: `all unstaged changes in ${fileSummary.path}` };
                render();
              },
            }, 'Revert File')
          : null,
        h(
          'button',
          {
            className: `pb-btn pb-btn-sm ${fileSummary.reviewed ? 'pb-btn-good' : ''}`,
            title: 'Toggle reviewed (shortcut: r)',
            onClick: () => toggleReviewed(fileSummary),
          },
          fileSummary.reviewed ? '✓ Reviewed' : 'Mark Reviewed',
        ),
      ),
    ),
    fileSummary.risks?.length > 0 || fileSummary.staleReview
      ? h(
          'div',
          { style: { display: 'flex', gap: '5px', flexWrap: 'wrap', alignItems: 'center' } },
          fileSummary.staleReview ? h('span', { className: 'pb-risk-chip pb-risk-warn' }, 'Changed since review') : null,
          fileSummary.risks.map((r) => h('span', { className: `pb-risk-chip pb-risk-${r.level}` }, r.label)),
        )
      : null,
  );

  let body;
  if (!fileDiff) {
    body = h('div', { className: 'pb-empty' }, h('p', null, 'Loading file diff…'));
  } else if (fileDiff.isBinary) {
    body = h('div', { className: 'pb-empty' }, h('h2', null, 'Binary file'), h('p', null, 'Patchboard skips inline text diffing for binary assets.'));
  } else if (!fileDiff.hunks || fileDiff.hunks.length === 0) {
    body = h('div', { className: 'pb-empty' }, h('p', null, 'Mode/rename change with no textual hunk changes.'));
  } else {
    const hunkCards = fileDiff.hunks.map((hk) => {
      const canHunkStage = canStage && !fileDiff.isUntracked && !fileDiff.isNew && !fileDiff.isDeleted;
      const canHunkUnstage = canUnstage && !fileDiff.isNew && !fileDiff.isDeleted;
      const canHunkRevert = canRevert && !fileDiff.isNew && !fileDiff.isDeleted;

      return h(
        'section',
        { className: 'pb-hunk', 'data-hunk-index': hk.index },
        h(
          'div',
          { className: 'pb-hunk-head' },
          h('span', { className: 'pb-hunk-range', title: hk.header }, hk.header),
          h(
            'div',
            { className: 'pb-hunk-actions' },
            h('button', { className: 'pb-btn pb-btn-sm pb-btn-ghost', onClick: () => copyHunkPatch(fileDiff.path, hk.hunkHash) }, 'Copy patch'),
            canHunkStage
              ? h('button', { className: 'pb-btn pb-btn-sm', onClick: () => handleStage(fileDiff.path, 'stage', hk.hunkHash) }, 'Stage hunk')
              : null,
            canHunkUnstage
              ? h('button', { className: 'pb-btn pb-btn-sm', onClick: () => handleStage(fileDiff.path, 'unstage', hk.hunkHash) }, 'Unstage hunk')
              : null,
            canHunkRevert
              ? h('button', {
                  className: 'pb-btn pb-btn-sm pb-btn-danger',
                  onClick: () => {
                    state.modal = { kind: 'confirm-revert', file: fileDiff.path, hunkHash: hk.hunkHash, label: `hunk #${hk.index + 1} of ${fileDiff.path}` };
                    render();
                  },
                }, 'Revert hunk')
              : null,
          ),
        ),
        state.viewMode === 'split'
          ? renderSplitHunkTable(fileDiff, hk, fileComments, placedCommentIds)
          : renderUnifiedHunkTable(fileDiff, hk, fileComments, placedCommentIds),
      );
    });

    const orphanComments = fileComments.filter((c) => !placedCommentIds.has(c.id));
    const orphanBox =
      orphanComments.length > 0
        ? h(
            'div',
            { className: 'pb-orphan-box' },
            h('div', { className: 'pb-orphan-title' }, `${orphanComments.length} note(s) outside visible hunks or drifted`),
            orphanComments.map(renderCommentCard),
          )
        : null;

    body = h('div', { className: 'pb-hunks' }, orphanBox, hunkCards);
  }

  return h('main', { className: 'pb-stage' }, header, body);
}

function renderOnboarding() {
  const input = h('input', {
    className: 'pb-input',
    value: state.onboardDraft || '',
    placeholder: 'e.g. C:\\projects\\my-app or /Users/you/code/my-app',
    autofocus: true,
    onInput: (e) => { state.onboardDraft = e.target.value; },
    onKeydown: (e) => {
      if (e.key === 'Enter' && state.onboardDraft.trim()) reloadRepo({ repo: state.onboardDraft.trim(), preserveFile: false });
    },
  });

  return h(
    'main',
    { className: 'pb-stage' },
    h(
      'div',
      { className: 'pb-empty' },
      h('h2', null, 'Open a Git repository'),
      h('p', null, 'Inspect diffs, pin inline file:line review comments, stage or revert hunks, and send structured feedback back to the agent.'),
      state.errorMessage ? h('p', { style: { color: 'var(--pb-danger-fg)' } }, state.errorMessage) : null,
      h(
        'div',
        { className: 'pb-onboard-card' },
        h('label', { style: { fontSize: '11.5px', fontWeight: 600 } }, 'Repository path'),
        h(
          'div',
          { style: { display: 'flex', gap: '6px' } },
          input,
          h('button', {
            className: 'pb-btn pb-btn-primary',
            onClick: () => {
              if (state.onboardDraft.trim()) reloadRepo({ repo: state.onboardDraft.trim(), preserveFile: false });
            },
          }, 'Open'),
        ),
        state.recentRepos.length > 0
          ? h(
              'div',
              { className: 'pb-recent-list' },
              h('span', { style: { fontSize: '11px', color: 'var(--pb-fg-soft)', marginTop: '4px' } }, 'Recent repositories'),
              state.recentRepos.map((p) =>
                h('button', { className: 'pb-recent-item', title: p, onClick: () => reloadRepo({ repo: p, preserveFile: false }) }, p),
              ),
            )
          : null,
      ),
    ),
  );
}

function renderModal() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'repo') {
    const input = h('input', {
      className: 'pb-input',
      value: m.draft || '',
      placeholder: 'Enter local Git repository path…',
      autofocus: true,
      onInput: (e) => { m.draft = e.target.value; },
      onKeydown: (e) => {
        if (e.key === 'Enter' && m.draft.trim()) {
          const pathVal = m.draft.trim();
          state.modal = null;
          reloadRepo({ repo: pathVal, preserveFile: false });
        } else if (e.key === 'Escape') {
          state.modal = null;
          render();
        }
      },
    });

    return h(
      'div',
      { className: 'pb-backdrop', onClick: (e) => { if (e.target === e.currentTarget) { state.modal = null; render(); } } },
      h(
        'div',
        { className: 'pb-modal' },
        h('h3', null, 'Switch repository'),
        input,
        state.recentRepos.length > 0
          ? h(
              'div',
              { className: 'pb-recent-list' },
              state.recentRepos.map((p) =>
                h('button', {
                  className: 'pb-recent-item',
                  title: p,
                  onClick: () => {
                    state.modal = null;
                    reloadRepo({ repo: p, preserveFile: false });
                  },
                }, p),
              ),
            )
          : null,
        h(
          'div',
          { className: 'pb-modal-actions' },
          h('button', { className: 'pb-btn', onClick: () => { state.modal = null; render(); } }, 'Cancel'),
          h('button', {
            className: 'pb-btn pb-btn-primary',
            onClick: () => {
              if (!m.draft?.trim()) return;
              const pathVal = m.draft.trim();
              state.modal = null;
              reloadRepo({ repo: pathVal, preserveFile: false });
            },
          }, 'Open Repo'),
        ),
      ),
    );
  }

  if (m.kind === 'confirm-revert') {
    return h(
      'div',
      { className: 'pb-backdrop', onClick: (e) => { if (e.target === e.currentTarget) { state.modal = null; render(); } } },
      h(
        'div',
        { className: 'pb-modal' },
        h('h3', null, 'Revert unstaged changes?'),
        h('p', null, `This runs git apply -R / checkout on ${m.label}. Uncommitted edits in this selection will be discarded.`),
        h(
          'div',
          { className: 'pb-modal-actions' },
          h('button', { className: 'pb-btn', onClick: () => { state.modal = null; render(); } }, 'Cancel'),
          h('button', { className: 'pb-btn pb-btn-danger', onClick: handleConfirmRevert }, 'Revert Now'),
        ),
      ),
    );
  }

  if (m.kind === 'export') {
    return h(
      'div',
      { className: 'pb-backdrop', onClick: (e) => { if (e.target === e.currentTarget) { state.modal = null; render(); } } },
      h(
        'div',
        { className: 'pb-modal', style: { maxWidth: '580px' } },
        h('h3', null, `Review notes (${m.count} open)`),
        h('textarea', {
          className: 'pb-textarea',
          rows: 12,
          style: { fontFamily: 'var(--pb-mono)', fontSize: '11.5px' },
          value: m.markdown,
          readOnly: true,
        }),
        h(
          'div',
          { className: 'pb-modal-actions' },
          h('button', { className: 'pb-btn', onClick: () => { state.modal = null; render(); } }, 'Close'),
          h('button', { className: 'pb-btn pb-btn-primary', onClick: () => copyText(m.markdown, 'Copied review Markdown.') }, 'Copy Markdown'),
        ),
      ),
    );
  }

  return null;
}

function render() {
  rootEl.textContent = '';
  if (state.loading) {
    rootEl.appendChild(h('div', { className: 'pb-loading' }, 'Connecting to Patchboard…'));
    return;
  }
  rootEl.appendChild(renderHeader());
  const sub = renderSubbar();
  if (sub) rootEl.appendChild(sub);
  rootEl.appendChild(h('div', { className: 'pb-body' }, renderSidebar(), renderDiffStage()));
  const modal = renderModal();
  if (modal) rootEl.appendChild(modal);
  if (state.toast) {
    rootEl.appendChild(h('div', { className: `pb-toast ${state.toast.isError ? 'error' : ''}` }, state.toast.text));
  }
}

// Keyboard shortcuts (ignored while editing text fields)
window.addEventListener('keydown', (e) => {
  const tag = e.target?.tagName?.toLowerCase();
  if (e.key === 'Escape' && state.modal) {
    state.modal = null;
    render();
    return;
  }
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.ctrlKey || e.metaKey || e.altKey) {
    return;
  }
  if (!state.hasRepo) return;

  if (e.key === 'j' || e.key === 'k') {
    const list = filteredFiles();
    if (list.length === 0) return;
    const idx = Math.max(0, list.findIndex((f) => f.path === state.activeFile));
    const next = e.key === 'j' ? Math.min(list.length - 1, idx + 1) : Math.max(0, idx - 1);
    selectFile(list[next].path);
  } else if (e.key === 's') {
    state.viewMode = state.viewMode === 'unified' ? 'split' : 'unified';
    render();
  } else if (e.key === 'r') {
    const f = state.files.find((item) => item.path === state.activeFile);
    if (f) toggleReviewed(f);
  } else if (e.key === 'g') {
    reloadRepo({ preserveFile: true });
  } else if (e.key === '/') {
    e.preventDefault();
    state.sidebarOpen = true;
    render();
    queueMicrotask(() => document.getElementById('pb-file-search')?.focus());
  } else if (e.key === ']' || e.key === '[') {
    const hunks = Array.from(document.querySelectorAll('.pb-hunk'));
    if (hunks.length === 0) return;
    const stage = document.querySelector('.pb-stage');
    if (!stage) return;
    const top = stage.scrollTop + 90;
    if (e.key === ']') {
      const target = hunks.find((el) => el.offsetTop > top);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else {
      const prev = [...hunks].reverse().find((el) => el.offsetTop < top - 110);
      if (prev) prev.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
});

// Register all handlers BEFORE calling app.connect() so no notification is missed.
app.ontoolinput = () => {
  if (!state.hasRepo) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  const sc = getStructured(result);
  if (sc) {
    ingestReviewState(sc, { preserveFile: false });
  } else if (result?.isError) {
    state.loading = false;
    state.hasRepo = false;
    state.errorMessage = result.content?.find((c) => c.type === 'text')?.text || 'Failed to load repository.';
    render();
  }
};

app.ontoolcancelled = () => {
  state.busy = false;
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function boot() {
  render();
  try {
    await app.connect();
    state.hostCaps = app.getHostCapabilities() || {};
    applyHostContext(app.getHostContext());
    render();
  } catch (err) {
    state.loading = false;
    state.errorMessage = `Failed to connect to host: ${err.message || err}`;
    render();
  }
}

boot();
