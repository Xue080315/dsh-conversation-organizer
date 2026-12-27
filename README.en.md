<div align="center">

<img src="icon.svg" width="72" alt="logo" />

# dsh-harbor

**A DeepSeek Harness host plugin for conversation workspace organization**

One folder per conversation · automatic file categorization · archive-aware · rename anytime · full conversation deletion · safety-first journaling

[中文说明](README.md) · [English](#english)

[![DSH Plugin](https://img.shields.io/badge/DSH-Host%20Plugin-4d6bfe)](https://github.com/deepseek-ai)
[![Version](https://img.shields.io/badge/version-1.2.0-2ea44f)](package.json)
[![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-c0392b)](LICENSE)
[![No network](https://img.shields.io/badge/network-none-8e44ad)](#data-safety)
[![Delete with confirm](https://img.shields.io/badge/delete-confirm%20gated-16a085)](#delete-conversations)

</div>

<a name="english"></a>

A DeepSeek Harness (DSH) host plugin that gives every conversation its own dedicated folder in the workspace. Files created during a conversation are automatically collected into that folder and sorted into functional subfolders (code / docs / images / data / slides / archives / media / fonts / misc). The folder follows the conversation title, follows DSH archiving (moves between `对话/` and `对话归档/`), and can be renamed on demand, and conversations can be **deleted completely** (`conv_delete`, confirmation-gated). Safety-first design: moves never overwrite, and every move/deletion is journaled — non-commercial use only (PolyForm Noncommercial 1.0.0).

## Table of contents

- [Features](#features)
- [Example layout](#example-layout)
- [Quick start](#quick-start)
- [Tools](#tools)
- [Delete conversations](#delete-conversations)
- [Installation](#installation)
- [Configuration](#configuration)
- [Data safety](#data-safety)
- [How it works](#how-it-works)
- [FAQ](#faq)
- [Development](#development)
- [License](#license)

## Features

| | |
| --- | --- |
| 📁 **One folder per conversation** | Every conversation gets its own folder automatically; files created during the conversation are collected into it instead of piling up at the workspace top level |
| 🗂 **Automatic categorization** | Files are sorted into `代码(code) / 文档(docs) / 图片(images) / 数据(data) / 演示(slides) / 压缩包(archives) / 音视频(media) / 字体(fonts) / 其他(misc)` by extension |
| 🏷 **Follows user renames** | The folder is renamed after the conversation title (`Title-MM-DD`); a timestamp placeholder is used before a title exists, with automatic suffixes on collisions |
| 📦 **Archive-aware** | Archiving a conversation in DSH moves its folder into `对话归档/`; unarchiving moves it back. The real DSH archive state is always respected |
| 🗑 **Full conversation deletion** | `conv_delete` removes session storage, workspace accounting, archive/pin records, and the dedicated folder after a confirmation prompt. An opened-but-idle conversation can be deleted directly and is dropped from DSH's in-memory store — no restart needed; only the current or actively-replying conversation is refused |
| ✏️ **Rename anytime** | The `conv_rename` tool renames/moves any file on request; manual renames in Explorer work fine too |
| 🔍 **Inspect anytime** | `conv_status` shows the current conversation folder path and layout |
| 🧾 **Auditable moves** | Every move appends a line to an append-only log (`.dsh-moves.jsonl`) |
| 🌏 **Bilingual** | Tool descriptions, system prompt, and notifications are available in Chinese and English |

## Example layout

After installation, your workspace looks like this:

```
workspace/
├── 对话/                              ← active conversations
│   ├── write-a-plugin-11-21/
│   │   ├── 代码/   (js ts py ...)
│   │   ├── 文档/   (md txt pdf ...)
│   │   ├── 图片/   (png jpg svg ...)
│   │   └── README.md                ← maintained by the plugin: rules + move log
│   └── fix-a-bug-11-22/
│       └── ...
└── 对话归档/                          ← archived conversations
    └── file-organizer-notes-11-21/
        └── ...
```

## Quick start

1. Install the plugin (see [Installation](#installation)).
2. Start a new conversation — the plugin creates its folder automatically.
3. Create files as usual; at the end of each turn they are collected and categorized, and the agent is notified.

## Tools

| Tool | Purpose |
| --- | --- |
| `conv_status` | Show the current conversation's folder path, category rules, and layout |
| `conv_organize` | Organize manually: sort loose files at the folder root; `scope=workspace` also collects new top-level workspace files; `dryRun=true` prints a plan without moving anything |
| `conv_rename` | Rename or move any file/folder inside the workspace on request (escape protection, no-overwrite, collision suffixing built in) |
| `conv_list` | List every conversation in the current workspace: session id, title, archived/pinned/live status, folder presence, deletability |
| `conv_delete` | Delete a conversation completely: session storage, workspace accounting, archive/pin records, and the dedicated folder with all its files. Requires preview + explicit user confirmation; a prompt is shown before executing. The current conversation and an actively-replying conversation are refused; an opened-but-idle conversation can be deleted directly (no restart) |

## Delete conversations

Just tell the agent “delete conversation XXX” (or use `conv_list` first to find the id), or right-click a conversation in the sidebar and choose **Delete conversation**. Deletion runs in three mandatory steps:

1. **Preview** — `conv_delete` without `confirm` only returns the deletion scope (session id, title, folder, file count/size, archive status, subagent sessions, whether it is loaded in memory) and deletes nothing.
2. **Confirmation prompt** — with `confirm=true`, a confirmation card is shown (**Confirm** / **Delete conversation only, keep the folder** / **Cancel**). Only an explicit choice proceeds.
3. **Full cleanup** — remove the session from DSH's in-memory store (through the normal disposal path) → delete the session storage directory (all session log files) → workspace accounting → archive/pin records → dedicated conversation folder → deletion audit log.

**Safety limits:**

- The current conversation (the one executing the deletion) **cannot be deleted** — switch to another conversation first.
- Conversations that are actively generating a reply **cannot be deleted** — stop the reply first.
- **A conversation that was merely opened (loaded in memory) CAN be deleted**: it disappears from the list immediately, is dropped from DSH's in-memory store (it will not reappear after a page refresh), and its storage is removed — **no DSH restart required**.
- If the storage is briefly locked by the OS, the plugin retries, then moves it to `<DSH_HOME>/conversation-organizer/trash/` and deletes it automatically on the next DSH start (the conversation is already gone from the list — nothing for you to do).
- **Automatic orphan-folder sweep**: at DSH startup the plugin deletes any stray folder whose marker points to a session that no longer exists (no matter how it was deleted), so empty shells don't linger in Explorer.
- Deletion cascades to all subagent sessions of that conversation.
- `keepFolder=true` deletes only the session itself and keeps the folder's files (the confirmation card also offers **Delete conversation only, keep the folder**).
- Every deletion writes an audit entry to `<DSH_HOME>/conversation-organizer/deletions.jsonl` (metadata only, not deleted content).

## Installation

> Requires [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness). The plugin only moves local files — **no build step, no network access**.

**Option 1 — local directory (recommended)**

```bash
git clone https://github.com/Xue080315/dsh-conversation-organizer.git
```

Then install from the cloned directory in DSH's plugin manager, or tell the agent:

> Install `link:<cloned-directory-path>` with plugin_manager.

**Option 2 — plugin market**

If this plugin is listed in a plugin-market index you have configured, search for `dsh-harbor` and install with one click.

**Option 3 — development mode (linked install)**

Source changes take effect immediately; ideal for contributors:

> Install `link:<source-directory>` with plugin_manager install_bundle.

New conversations (or the next turn of existing ones) pick it up immediately; no restart needed.

## Configuration

Configuration lives in the `config` block of `cordis.patch.yml`; edit it before installing:

> **Want to change config after installing?** Edit the `config` block of `cordis.patch.yml` and reinstall the plugin (for source/link installs, edit the file in the directory — changes take effect immediately, no restart needed).

| Key | Default | Meaning |
| --- | --- | --- |
| `rootDir` | `对话` | Root directory for active conversations (relative to the workspace root) |
| `archiveDir` | `对话归档` | Root directory for archived conversations (relative to the workspace root) |
| `autoCollect` | `true` | Auto-collect new top-level workspace files at the end of each turn |
| `autoOrganize` | `true` | Auto-sort loose files into subfolders by extension |
| `autoRename` | `true` | Auto-rename the folder when a title is generated or changed |
| `collectGraceMs` | `5000` | Guard window: skip files modified within the last few seconds |
| `categories` | built-in map | Category → extension list; replaces the built-in map wholesale |

## Data safety

This is where the plugin is most careful:

- **Deletion has exactly one door**: `conv_delete` (confirmation-gated) is the only deletion entry point — preview, user confirmation, and audit logging all apply; apart from it the code contains no delete or truncate calls, and files are only ever moved.
- **Never overwrites**: every move checks that the target does not exist first. Note: Node on Windows implements `rename` via `MoveFileExW(REPLACE_EXISTING)`, which silently replaces an existing target — so the plugin enforces the pre-check on **all platforms**, refusing or suffixing with `(2)` instead.
- **Auditable moves**: every move appends a line to the conversation folder's `.dsh-moves.jsonl` (time, source, destination, reason); when the log exceeds ~1 MB it is trimmed automatically to keep the latest 4000 entries, so it never grows without bound.
- **Auditable deletions**: every deletion appends an entry to `<DSH_HOME>/dsh-harbor/deletions.jsonl` (session id, title, scope, failures) without deleted content. (The old `conversation-organizer` data directory is migrated automatically at startup.)
- **Symlink/junction escape protection**: `conv_rename` resolves real paths; any source or target escaping the workspace through a symlink or directory junction is rejected.
- **Archive truth**: folder placement always follows DSH's own persisted archive list, re-checked at startup; folders of archived conversations are never wrongly moved back.
- **Ownership protection**: when several conversations share one workspace, only files explicitly created by this conversation's tools are auto-collected.
- **Runs no commands, no network**: the plugin only moves local files, deletes through `conv_delete`, and writes its README.
- **Honest boundary**: this is a guardrail against mistakes, not a security sandbox — the agent itself has shell access; the plugin guarantees that *it* performs no dangerous operations and that everything is traceable.

## How it works

```
session created ──► folder "对话-MM-DD-HHmm" created (random suffix on collision)
title generated ──► folder renamed to "Title-MM-DD", agent notified
each turn end ────► new top-level files collected → categorized → logged
conversation archived ──► folder moved to "对话归档"; unarchived ──► moved back
conversation deleted ──► preview → user confirms → removed from DSH's in-memory store → storage/accounting/archive records/folder removed → audit log
plugin startup ───► all folder placements re-checked against DSH's archive list; session storage left from previous runs (trash) purged
```

Folders are identified by a hidden marker file (`.dsh-conversation.json`), so the original folder is always found again after plugin reloads or DSH restarts — never duplicated.

## FAQ

<details>
<summary><b>Will it collect files from other conversations?</b></summary>
No. With parallel conversations it only auto-collects files explicitly created by this conversation's tools (write/edit/conv_rename); a sweep fallback runs only when the workspace is exclusively used by one conversation. Dotfiles and files that existed before the conversation started are never touched.
</details>

<details>
<summary><b>Where does the folder go when I archive a conversation?</b></summary>
Archiving in DSH moves the folder from <code>对话/</code> to <code>对话归档/</code>; unarchiving moves it back. Even if you archived while the plugin was stopped, the next startup reconciles against DSH's real archive list.
</details>

<details>
<summary><b>Can files get lost?</b></summary>
Normally no: the plugin never overwrites an existing file, journals every move, and the worst case is a skipped move because the target exists (picked up next turn). The only deletion entry point is <code>conv_delete</code>, which requires explicit user confirmation and writes the scope to the audit log.
</details>

<details>
<summary><b>How do I delete a conversation?</b></summary>
Tell the agent “delete conversation XXX”, use <code>conv_list</code> first to find the id, or right-click the conversation in the sidebar and choose <b>Delete conversation</b>. A confirmation card is shown; after confirming, session storage, workspace accounting, archive/pin records, and the dedicated folder are removed. The current conversation and an actively-replying conversation cannot be deleted; an opened-but-idle conversation can be deleted directly and does not come back after a page refresh — no DSH restart needed.
</details>

<details>
<summary><b>How do I change the category rules?</b></summary>
Edit <code>categories</code> in <code>cordis.patch.yml</code>, e.g. move <code>sql</code> from code to data. Unrecognized extensions always land in <code>其他</code> — nothing is lost.
</details>

<details>
<summary><b>Can I turn off auto-organization?</b></summary>
Yes. Set <code>autoCollect</code>/<code>autoOrganize</code> to <code>false</code> and use <code>conv_organize</code> when needed.
</details>

<details>
<summary><b>What are README.md and .dsh-moves.jsonl inside the folder?</b></summary>
Both are plugin-maintained: README.md holds the category rules and the organization log (please don't edit), and .dsh-moves.jsonl is the move journal (auto-trimmed to the latest entries beyond ~1 MB). Neither takes part in organization.
</details>

<details>
<summary><b>After deleting a conversation, why is its sub-agent still in the sidebar?</b></summary>
Deletion removes the session storage, the folder, and the workspace/archive records, but an already-running sub-agent process lingers until DSH restarts (DSH exposes no public process-disposal API). This does not affect the deletion result; after a restart everything is clean.
</details>

<details>
<summary><b>What if a conversation folder is suddenly no longer recognized?</b></summary>
In rare cases the hidden marker (<code>.dsh-conversation.json</code>) inside the folder is lost (e.g. deleted by antivirus or sync tools), and the plugin treats the folder as an ordinary one, no longer following archive/rename. Your files are safe and stay where they are: move them back under <code>对话/</code>, or ask the plugin author to help restore the marker.
</details>

## Development

```bash
git clone https://github.com/Xue080315/dsh-conversation-organizer.git
cd dsh-conversation-organizer
```

- No dependencies, no build step: Host-side logic and tools live in `index.js`, the Web context-menu half in `client.js`; `cordis.patch.yml` declares plugin metadata and defaults.
- Syntax check after edits: `node --check index.js`
- Regression tests (33 cases covering no-overwrite, case-only renames, symlink escape, archive behavior, startup reconciliation, delete preview/confirm, keep-folder option, opened-conversation deletion with in-memory removal, fallback notification, the session command, cross-workspace deletion, ancestor-session protection, no folder recreation after deletion, orphan-folder sweep, the Web context menu, startup purge, data-directory migration, log trimming): `node --test --test-isolation=none safety.test.mjs`
- Hot reload: `remove_bundle` then `install_bundle` on this directory via plugin_manager.

## License

[PolyForm Noncommercial License 1.0.0](LICENSE) — free for personal, educational, and public-interest **non-commercial** use; **commercial use is prohibited**. See [LICENSE](LICENSE). Copyright notice: [NOTICE](NOTICE).

## Credits

- [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) plugin system
- [PolyForm Project](https://polyformproject.org) license text
