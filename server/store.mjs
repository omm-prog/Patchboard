import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VALID_SEVERITIES = new Set(['blocker', 'change', 'question', 'nit']);
const VALID_SIDES = new Set(['new', 'old']);
const VALID_STATUSES = new Set(['open', 'resolved']);
const MAX_RECENT_REPOS = 12;

function normalizeRepoKey(repoPath) {
  const resolved = path.resolve(repoPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function emptyState() {
  return {
    version: 1,
    recentRepos: [],
    lastRepo: null,
    repos: {},
  };
}

/**
 * Atomic JSON store persisted under --data-dir (${PLUGIN_DATA}).
 */
export class ReviewStore {
  constructor(dataDir) {
    this.dataDir = dataDir ? path.resolve(dataDir) : path.join(os.homedir(), '.patchboard-data');
    this.filePath = path.join(this.dataDir, 'state.json');
    this.state = this.#load();
  }

  #load() {
    try {
      if (!fs.existsSync(this.filePath)) return emptyState();
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return emptyState();
      return {
        version: 1,
        recentRepos: Array.isArray(parsed.recentRepos) ? parsed.recentRepos : [],
        lastRepo: typeof parsed.lastRepo === 'string' ? parsed.lastRepo : null,
        repos: parsed.repos && typeof parsed.repos === 'object' ? parsed.repos : {},
      };
    } catch {
      return emptyState();
    }
  }

  #save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  #ensureRepo(repoPath) {
    const key = normalizeRepoKey(repoPath);
    if (!this.state.repos[key]) {
      this.state.repos[key] = {
        path: path.resolve(repoPath),
        comments: [],
        reviewed: {},
      };
    }
    return this.state.repos[key];
  }

  recordRecentRepo(repoPath) {
    const abs = path.resolve(repoPath);
    const key = normalizeRepoKey(abs);
    const next = [abs, ...this.state.recentRepos.filter((p) => normalizeRepoKey(p) !== key)].slice(
      0,
      MAX_RECENT_REPOS,
    );
    this.state.recentRepos = next;
    this.state.lastRepo = abs;
    this.#save();
  }

  getRecentRepos() {
    return [...this.state.recentRepos];
  }

  getLastRepo() {
    return this.state.lastRepo;
  }

  getComments(repoPath, { status = 'all', file = null } = {}) {
    const entry = this.state.repos[normalizeRepoKey(repoPath)];
    if (!entry) return [];
    return entry.comments
      .filter((c) => (status === 'all' ? true : c.status === status))
      .filter((c) => (file ? c.file === file : true))
      .map((c) => ({ ...c }));
  }

  addComment(repoPath, input) {
    const file = String(input.file || '').trim().replace(/\\/g, '/');
    const body = String(input.body || '').trim();
    const line = Number(input.line);
    const endLine = input.endLine !== undefined && input.endLine !== null ? Number(input.endLine) : line;
    if (!file) throw new Error('Comment file is required.');
    if (!body) throw new Error('Comment body cannot be empty.');
    if (!Number.isInteger(line) || line < 0) throw new Error('Comment line must be a non-negative integer.');
    const safeEnd = Number.isInteger(endLine) && endLine >= line ? endLine : line;

    const severity = VALID_SEVERITIES.has(input.severity) ? input.severity : 'change';
    const side = VALID_SIDES.has(input.side) ? input.side : 'new';
    const now = new Date().toISOString();

    const comment = {
      id: `c_${crypto.randomBytes(5).toString('hex')}`,
      file,
      side,
      line,
      endLine: safeEnd,
      severity,
      body: body.slice(0, 4000),
      hunkHash: input.hunkHash ? String(input.hunkHash) : '',
      snippet: input.snippet ? String(input.snippet).slice(0, 400) : '',
      status: 'open',
      resolutionNote: '',
      createdAt: now,
      updatedAt: now,
    };

    const entry = this.#ensureRepo(repoPath);
    entry.comments.push(comment);
    this.#save();
    return { ...comment };
  }

  updateComment(repoPath, id, patch = {}) {
    const entry = this.state.repos[normalizeRepoKey(repoPath)];
    if (!entry) throw new Error(`No review data for repository: ${repoPath}`);
    const idx = entry.comments.findIndex((c) => c.id === id);
    if (idx === -1) throw new Error(`Comment not found: ${id}`);

    if (patch.delete) {
      const [removed] = entry.comments.splice(idx, 1);
      this.#save();
      return { deleted: true, comment: removed };
    }

    const target = entry.comments[idx];
    if (typeof patch.body === 'string') {
      const trimmed = patch.body.trim();
      if (!trimmed) throw new Error('Comment body cannot be empty.');
      target.body = trimmed.slice(0, 4000);
    }
    if (patch.severity && VALID_SEVERITIES.has(patch.severity)) {
      target.severity = patch.severity;
    }
    if (patch.status && VALID_STATUSES.has(patch.status)) {
      target.status = patch.status;
    }
    if (typeof patch.resolutionNote === 'string') {
      target.resolutionNote = patch.resolutionNote.trim().slice(0, 1000);
    }
    target.updatedAt = new Date().toISOString();
    this.#save();
    return { ...target };
  }

  getReviewedMap(repoPath) {
    const entry = this.state.repos[normalizeRepoKey(repoPath)];
    return entry ? { ...entry.reviewed } : {};
  }

  setReviewed(repoPath, filePath, reviewed, diffHash = '') {
    const norm = String(filePath || '').trim().replace(/\\/g, '/');
    if (!norm) throw new Error('File path is required.');
    const entry = this.#ensureRepo(repoPath);
    if (reviewed) {
      entry.reviewed[norm] = {
        diffHash: String(diffHash || ''),
        reviewedAt: new Date().toISOString(),
      };
    } else {
      delete entry.reviewed[norm];
    }
    this.#save();
    return { ...entry.reviewed };
  }
}
