---
name: patchboard-review
description: >-
  Review uncommitted changes, staged diffs, or commits using Patchboard's interactive
  PR-style diff workbench in the Auxiliary Pane. Use when finishing multi-file edits,
  summarizing diff risk hotspots, or addressing pinned inline file:line review comments.
---

# Patchboard Diff Review

Patchboard provides a local, zero-token PR-style Git diff and hunk review workbench inside Antigravity (`aux_pane` and `global` sidebar) backed by `open_review`, `diff_summary`, `get_review_comments`, and `resolve_comment`.

## When to use

- After finishing a multi-file change when the user wants to inspect or approve edits.
- When the user asks to review uncommitted changes, staged changes, or a commit/branch range.
- When the user sends Patchboard review notes or asks you to address pinned inline comments.

## Workflow

### 1. Open and summarize changes

1. Call `diff_summary` with the workspace `repo` path (and optional `mode`: `"unstaged"`, `"staged"`, `"all"`, or `"commit"`) to get compact file counts, line deltas, and objective hygiene flags (`Auth / Security`, `Schema / API`, `Config`, `Conflict marker`, `Possible secret`, `Debug log`, `TODO/FIXME`, `Large diff`) without dumping raw diffs into context.
2. Call `open_review` with the same `repo` (and optional `mode`, `baseRef`, `targetRef`, or `file`) so the user can inspect unified or split diffs, stage/unstage/revert individual hunks, mark files reviewed, and pin inline comments in the Auxiliary Pane.
3. Report a short summary highlighting any flagged files (`Conflict marker`, `Possible secret`, `Auth / Security`, `Schema / API`, `Debug log`) and open comment counts.

### 2. Address pinned review comments

1. Call `get_review_comments` with `repo` and `status: "open"` (or use the `patchboard-comment-id` markers if the user sent formatted review notes from Patchboard).
2. Check each comment's `drifted` field:
   - If `drifted` is `false`, apply the requested change at the referenced `file:line`.
   - If `drifted` is `true`, re-read the file around the comment's `snippet` to confirm the target moved before editing, and mention it clearly if the target no longer exists.
3. Verify edits with relevant tests or checks.
4. Call `resolve_comment` with the addressed comment `id` (or `ids`) and a concise `resolutionNote` summarizing what changed.
5. Call `open_review` again to refresh the side pane so the user sees the updated diff and resolved comments.

## Safety rules

- Never run destructive `git reset --hard` or discard untracked files unless explicitly asked.
- Leave selective hunk staging/unstaging and revert confirmations to the user inside Patchboard unless explicitly instructed.
