# Patchboard

A zero-runtime-dependency, local-first **PR-style Git diff and hunk review workbench** for **Google Antigravity** (Desktop 2.0, IDE, and `agy` CLI).

Inspect uncommitted, staged, `All vs HEAD`, or commit diffs inside the **Auxiliary Pane** or **Global Sidebar**, pin inline `file:line` review comments with automatic drift detection, stage/unstage/revert individual hunks safely, and send structured review notes straight back to the active agent conversation.

## Features

- **Unified & Split Diff Views**: Side-by-side and unified diff rendering with token-level inline word-diff highlights, untracked text file preview, and rename/binary/no-newline support.
- **Inline PR-Style Review Comments**: Hover any diff line (`+` gutter button) to pin `change`, `blocker`, `question`, or `nit` notes. Hold `Shift+click` on a second line in the same hunk for multi-line ranges (`L12–L18`). Notes persist locally under `${PLUGIN_DATA}/state.json`.
- **Automatic Drift Detection**: Each comment stores its hunk hash and line snippet. If a file changes later, Patchboard marks stale notes `Drifted` and keeps off-hunk notes visible in a dedicated banner so feedback never silently disappears.
- **Safe Hunk Operations**: Stage or unstage individual hunks (`git apply --cached`) or whole files, copy single-hunk patches, and revert unstaged hunks/files behind an explicit confirmation modal (`confirm=true`). Patchboard never runs `git reset --hard` or deletes untracked files automatically.
- **Reviewed Progress & Hygiene Flags**: Track reviewed files keyed to each file's diff hash (showing `Changed since review` if edited again) and scan diffs locally for `Auth / Security`, `Schema / API`, `Config`, `Conflict marker`, `Possible secret`, `Debug log`, `TODO/FIXME`, and `Large diff` signals.
- **Closed-Loop Agent Integration**:
  - **Send Review** sends formatted open comments straight to the owning conversation via `app.sendMessage()`.
  - **Attach** attaches open notes as a labeled context pill via `app.updateModelContext()`.
  - **Open File** jumps to any file in Antigravity's native editor tab via `com.google.antigravity/toggle-aux-pane`.
  - Model-callable tools (`open_review`, `diff_summary`, `get_review_comments`, `resolve_comment`) let the agent summarize risks and close the loop after applying fixes, while UI-only tools stay hidden from the model prompt (`visibility: ["app"]`).
- **Keyboard Shortcuts**: `j`/`k` next/prev file, `]`/`[` next/prev hunk, `s` toggle Unified/Split, `r` toggle Reviewed, `/` filter files, `g` refresh, `Esc` close dialog.

## Requirements

- **Node.js** `>= 20`
- **Git** on `PATH`
- **Zero runtime npm dependencies** (`ui/dist/index.html` is pre-built as a single self-contained HTML file using `@modelcontextprotocol/ext-apps` at build time only).

## Installation

Clone the repository first:

```bash
git clone https://github.com/omm-prog/Patchboard.git
cd Patchboard
```

### macOS / Linux

```bash
chmod +x ./install.sh && ./install.sh
```

Options: `./install.sh --copy` (copy instead of symlink), `./install.sh --workspace /path/to/repo` (project-local `.agents/plugins/patchboard`), `./install.sh --uninstall`.

### Windows (PowerShell)

```powershell
.\install.ps1
```

Options: `.\install.ps1 -Link` (use a junction instead of copying — note some Antigravity builds skip NTFS junctions), `.\install.ps1 -Workspace C:\path\to\repo`, `.\install.ps1 -Uninstall`.

No restart is required for the MCP server to be discovered; launch **Patchboard** from the Auxiliary Pane **`+`** menu, the left sidebar, or ask the agent to open Patchboard.

## Security & Privacy Disclosure

- **Trust Tier**: `🟢` Standard Sandboxed — uses only official Antigravity extension surfaces (`plugin.json`, `mcp_config.json`, MCP Apps `ui://`, and `SKILL.md`). Zero client `.asar` patching, zero CDP injection, zero precompiled native binaries, and zero network requests.
- **Local Processes**: Runs `node server/index.mjs --data-dir ${PLUGIN_DATA}` over stdio, invoking `git` exclusively via argument arrays (`execFile` / `spawn`, `shell: false`) with repository-root path validation and ref validation.
- **Local Storage**: Reads/writes only `${PLUGIN_DATA}/state.json` (inline comments, reviewed hashes, and recent repo paths). No telemetry, no external endpoints, no credential/keychain access.
- **Destructive Action Guard**: Reverting a hunk or file requires explicit `confirm: true` from the in-app confirmation modal; untracked files are never auto-deleted.

## Development & Tests

```bash
# Run unit, real-Git integration, and MCP stdio protocol tests
node --test test/*.test.mjs

# Rebuild the single-file MCP App HTML (build-only devDependencies)
npm --prefix ui install
npm --prefix ui run build
```

## License

[MIT](./LICENSE)
