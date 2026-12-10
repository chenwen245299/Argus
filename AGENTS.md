<!-- From: /Users/qichengwen/My_APP_UI/Argus/AGENTS.md -->
# Argus — Agent Guide

This file is written for AI coding agents. It assumes you know nothing about the project. Read this before making non-trivial changes.

---

## Project overview

**Argus** is a local-first desktop research workspace for academic papers. It bundles PDF reading, note-taking, metadata extraction, arXiv tracking, paper relationship maps, library-wide agent Q&A, embedding-space visualization, and AI-assisted reading into one application.

- **Frontend:** Vue 3 + TypeScript + Vite + Pinia + vue-i18n.
- **Desktop shell:** Tauri v2 (Rust backend, WebKit-based WebView frontend).
- **Target platforms:** macOS (primary) and Windows. Linux is not currently released.
- **Data model:** Everything is stored locally in a user-chosen library folder. The app uses a hybrid of plain JSON/text files, SQLite FTS5 for full-text search, and SQLite vector tables for the embedding map.

> [!CAUTION]
> Most of this project was generated or heavily assisted by AI. The app is experimental and under active debugging. Keep backups of any real literature library.

---

## Repository layout

```
Argus/
├── src/                    # Vue/TypeScript frontend
│   ├── App.vue             # Root view selector (uses Tauri window label)
│   ├── main.ts             # Frontend entry point
│   ├── assets/             # Icons, provider/model logos, CSS design tokens (main.css) + theme palettes (themes.css)
│   ├── components/         # Vue SFCs (feature folders: tabs/, canvas/, settings/)
│   ├── i18n/               # vue-i18n messages (zh + en)
│   ├── stores/             # Pinia stores + a few reactive helper modules
│   ├── types/              # Shared TypeScript types
│   ├── utils/              # Frontend utilities
│   └── views/              # Top-level window views
├── src-tauri/              # Rust backend
│   ├── src/                # Rust modules (commands, AI, RAG, OCR, etc.)
│   ├── capabilities/       # Tauri v2 capability declarations
│   ├── icons/              # App icons
│   ├── Cargo.toml          # Rust package manifest
│   └── tauri.conf.json     # Tauri app config
├── scripts/                # Node setup scripts
├── public/vditor/          # Copied Vditor editor assets (postinstall)
├── docs/images/            # Screenshots for README
├── .github/workflows/      # Release CI/CD
├── package.json            # Node manifest
├── vite.config.ts          # Vite config
├── tsconfig.json           # TypeScript config (app)
└── tsconfig.node.json      # TypeScript config (vite config)
```

---

## Technology stack

### Frontend

| Layer | Choice |
|-------|--------|
| Framework | Vue 3 (Composition API, `<script setup lang="ts">`) |
| Build tool | Vite 6 |
| State | Pinia 2 |
| i18n | vue-i18n 9 (locales: `zh` default, `en`) |
| PDF | pdfjs-dist v5, legacy build for both main thread and worker (the system WebKit differs per Mac) |
| Markdown / math | marked, katex, mermaid, highlight.js, dompurify |
| Editors | vditor (notes), @milkdown packages also present |
| Graph canvas | @vue-flow/core + background/controls/minimap |
| Virtual list | vue-virtual-scroller |
| RAG chunking | llamaindex (browser bundle) |

### Backend / desktop shell

| Layer | Choice |
|-------|--------|
| Shell | Tauri v2 |
| Language | Rust (edition 2021, minimum Rust 1.77.2) |
| Async runtime | Tokio (`full`) |
| HTTP client | reqwest |
| PDF parsing | lopdf, pdf-extract |
| OCR | macOS Vision framework first, fallback to tesseract / pdftoppm |
| Database | rusqlite (bundled) for FTS5 and vector store |
| Encryption | aes-gcm + rand for API key encryption |
| Plugins | dialog, store, window-state, http, updater, process |

---

## Build and run commands

All commands are run from the repository root.

### Prerequisites

- Node.js 22+ and npm.
- Rust stable toolchain.
- On macOS: Xcode / command-line tools for building the Tauri app.
- On Windows (CI only): ImageMagick `magick` for generating `icon.ico` if missing.

### Development

```bash
# Install dependencies and copy Vditor assets to public/vditor/
npm install

# Run the Vite dev server only (frontend in browser/WebView)
npm run dev

# Run the full Tauri desktop app in dev mode
npm run tauri dev
```

Vite dev server runs on `http://localhost:1420` (HMR on `1421` when `TAURI_DEV_HOST` is set).

The app uses `node_modules/.vite-argus-dev`, separate from browser regression
harnesses' default Vite cache. Dev responses use `Cache-Control: no-store`:
Tauri retains its HTTP cache across launches, and forcing dependency optimization
can replace chunks without changing their version query. Keep these settings
so a cached module cannot refer to a removed chunk after a rebuild.

There is deliberately no `manualChunks` entry. Naming a chunk for llamaindex
pulled Rollup's shared CommonJS helper into that 6 MB file, so `renderMarkdown`
and `PdfViewer` loaded all of it in every window at startup (60–80 ms of main
thread in WKWebView). `chunker.ts` imports llamaindex lazily; after a build, no
chunk should import it statically.

### Production build

```bash
# Type-check and bundle the frontend to dist/
npm run build

# Fast frontend build without type checking
npm run build:fast

# Build the Tauri desktop app installer for the current platform
npm run tauri build
```

### Other useful commands

```bash
npm run preview      # Preview the built dist/ bundle
npm run tauri        # Proxy to the Tauri CLI
cd src-tauri && cargo test --lib  # Run the Rust unit tests (~450)
npm run scan:secrets # gitleaks over the whole git history (needs `brew install gitleaks`)
```

### Upgrading Tauri

Tauri refuses to build when an `@tauri-apps/*` npm package and its Rust crate
differ in **major or minor** version, so the two sides have to move together.

Every `@tauri-apps/*` entry in `package.json` is therefore a `~` range pinned to
the minor its crate sits on (`~2.10.1` for `@tauri-apps/plugin-updater` against
`tauri-plugin-updater` 2.10.1, and so on). That is deliberate — a `^` range lets
`npm install` walk to the next minor on its own and break the build. Don't widen
them back.

To take a new Tauri version, move both sides in one commit:

```bash
cargo update -p tauri-plugin-updater      # in src-tauri/, note the new version
# then edit the matching ~range in package.json and refresh the lock:
npm install --package-lock-only
```

Check the pairs with:

```bash
grep -A1 'name = "tauri' src-tauri/Cargo.lock   # crate versions
grep tauri-apps package.json                    # npm ranges
```

CI installs with `npm ci`, so the committed `package-lock.json` is what every
release artifact is built from — on all three platforms.

---

## Architecture

### Window-based view routing

The app uses multiple Tauri windows rather than browser-style routing. `src/App.vue` selects the top-level view by calling `getCurrentWebviewWindow().label`:

| Window label | View rendered | Purpose |
|--------------|---------------|---------|
| `main` | `MainView` | Primary 3-column workspace |
| `arxiv` | `ArxivView` | arXiv / bioRxiv recommendation inbox |
| `canvas` | `CanvasView` | Paper relationship canvas (Vue Flow) |
| `library-chat` | `LibraryChatView` | Library-wide 智能问答 (agent chat) |
| `paper-ai-*` | `PaperAiView` | Per-paper AI chat; one window per slug (base64url UTF-8 in the label), reused only for the same paper. The view reads its own label, with no shared slug storage or switching event |
| `embedding-map` | `EmbeddingMapView` | 2-D visualization of the vector embedding space |
| `note-window-*` | `NoteWindowView` | Standalone note editor |

All top-level views are loaded with `defineAsyncComponent` so each window only loads the code it needs.

**Paper AI window synchronization.** `AiTab.vue` uses `utils/paperAiSync.ts`
to keep the sidebar panel and standalone window current without reopening them.
The event scope includes library root, paper slug and sender identity; revisions
reject delayed live patches. A request/snapshot handshake joins an answer already
in progress, then current-answer patches are coalesced every 250 ms (not the
whole history or attachment blobs). Only the window owning a request writes its
live answer; mirrors forward stop requests to that owner and never echo saves.
`save_paper_ai_conversations` checks the optional `expectedRoot` and emits
`paper-ai-conversations-saved` only after the CRDT merge commits. Receivers
reconcile canonical records, including deletions, while retaining live objects,
drafts, selected conversations and model tabs. Focus refresh and session restore
repair missed notifications. Shared record types live in `types/paperAi.ts`.

**Paper references in notes.** `NoteReferencePicker.vue` is hosted once per
window by `App.vue`. `/` immediately suggests the `/ref` command for all Vditor note
editors (standalone documents, attached notes and note windows) and marked
annotation/snippet textareas. Enter/Tab/click selects the command and opens a
caret-anchored picker with its own focused search input below the heading;
typing the complete `/ref` also opens it. Search text stays in the popup, not
the note. Candidates and new reference labels show paper titles, with authors/
year as secondary information; citation keys remain searchable but are not
shown. Duplicate keys remain separate candidates. The app-only `list_note_reference_papers` and
`resolve_note_reference` read current metadata on the blocking pool with an
expected library root; standalone Markdown entries are not paper candidates.
`note_references.rs` skips BibTeX macros/comments when extracting keys and
resolves unique paper ids across moves/renames, refusing deleted/ambiguous ids.
Selections insert ordinary `[Paper title](#argus-paper=<encoded stable paper id>)`
Markdown through the native input path, retaining undo, autosave and drafts;
there is no absolute path or transient URL. Before inserting, recheck the
library, original editor snapshot and frozen trigger range; dismissals and late responses cannot
insert elsewhere. Picker navigation handles arrows/Enter/Tab/Escape and IME
without submitting a parent annotation. Escape returns the caret to the source;
PDF/ebook/snippet editors retain their drafts while focus is in the search input,
and note popups ignore clicks inside the picker. Reference navigation is shared
by Vditor and rendered Markdown, validates/looks up ids, and emits the existing
`argus-open-paper` event to main with root validation. It never navigates the
WebView or sends internal references to `open_url`. Snippet note previews render
only these reference links while retaining ordinary text. Regressions: Rust
`note_references` and `/ref` cases in `test-library-notes-browser.mjs`.

**Note clipboard compatibility.** `VditorEditor.vue` installs
`utils/noteClipboard.ts` after editor initialization, on the editable elements
themselves. Vditor stops copy/cut propagation and writes an empty `text/html`
flavor alongside valid Markdown text. Removing that empty flavor lets native
rich-text applications such as PowerPoint consume the text instead of pasting
nothing. Keep Vditor's original Markdown/TeX conversion and cut deletion; do not
replace these with flattened selection text or an asynchronous clipboard write.

**macOS Writing Tools.** Right-clicking a contained note-editor or AI-answer
selection uses `utils/writingTools.ts` and the app-only `system_writing_tools`
command. `macos_writing_tools.m` passes the captured text into a native TextKit 2
`NSTextView` with complete Writing Tools support (macOS 15.2+), avoiding WebKit's
`pre` exclusions and attributed-selection conversion. It uses public AppKit,
not a model API. Hardware/system availability controls the menu item; it is not
a guarantee that Apple Intelligence is enabled or its models are ready. Native
text input menus and feature-specific context menus retain their normal behavior.
Vditor supplies its own Markdown/TeX selection conversion and insertion/undo
stack. Explicit Copy & Replace copies the reviewed result and only replaces the
original range when the editor identity, library, complete Markdown and selected
text still match; stale results remain on the clipboard for manual recovery.
AI answers are copy-only and never change saved model history. Cancellation
does not touch the clipboard or note; closing the parent cancels the native
sheet. The native editor is transient and performs no library writes. Tests:
`scripts/test-writing-tools-browser.mjs` (real Vditor, Chrome and system WKWebView;
mocked model result) and `scripts/test-writing-tools-native.mjs` (real native
panel with a private named pasteboard). These run without Apple Intelligence;
actual proofreading/rewriting still needs a supported, enabled Mac.
`build.rs` explicitly links the active native compiler's `libclang_rt.osx.a`,
queried from that compiler rather than a fixed Xcode path. `@available` emits
`__isPlatformVersionAtLeast`; Clang-linked UI tests and some Rust std versions
can mask a missing runtime, while Rust release links with `-nodefaultlibs` fail.
`node --test scripts/test-writing-tools-link.mjs` compiles the production module
and native build directives through a minimal no-std Rust executable with release
LTO for both ARM64 and Intel. Keep the runtime link and existing deployment
targets; raising the minimum OS is not a fix for missing compiler support.
The link test needs both Rust targets installed (`rustup target add
aarch64-apple-darwin x86_64-apple-darwin`) and uses only temporary build files.

**Note changes and Recently Deleted.** The app-only `update_paper_note`,
`delete_paper_note` and `restore_paper_note` use the existing write-approval
handshake. Updates preview the complete saved before/after; deletion and restore
preview the exact note. Paper identity and the saved note snapshot are checked
again under the per-paper notes lock after approval. `list_deleted_paper_notes`
is an app-only read; external MCP remains read-only and sees only live notes.
Both manual and AI deletes store a complete record in `notes/.trash/<id>.json`,
then remove the live index entry/body. Restore retains the original id, creation
time, title, Markdown and relative `assets/` references, refusing to overwrite
live notes. Retention is exactly deletion time + 30 days: expired notes cannot
be restored; `note_trash.rs` purges on startup/library changes and hourly, while
the trash-list command also purges before reading. Shared image assets are kept
because live notes may reference them. Malformed records are never reset.
`NotesTab.vue` hosts a collapsed bottom “最近删除” section with previews, expiry
countdowns and restore actions. `paper-notes-changed` carries root/slug/id/action
after successful writes and refreshes lists, clean editors, search and canvas
badges. Dirty sidebar/standalone drafts remain visible; deletion pauses their
autosave until restore. Saves require a live indexed note, support an expected
body and root, and cannot resurrect deleted notes or overwrite newer AI edits.
Regressions: Rust `notes_lifecycle_tests` / `mcp` / `write_confirm`, plus
`scripts/test-note-trash-browser.mjs` and `scripts/test-write-confirm.mjs`.

**Paper AI guided reading.** The shared `AiTab.vue` header exposes AI 领读 in
both the sidebar and `PaperAiView`. It starts a fresh conversation with
`source: "guidedReading"`, immediately sends the localized preset from
`utils/guidedReading.ts` through the normal agent chat, and preserves unsent text
and attachments. Later turns and regeneration use the ordinary chat path. The
stored first question retains the complete prompt; the user bubble and history
title show a concise localized label. The built-in Chinese prompt is the user's
complete interactive tutor preset (verbatim); English follows the same rules.
Read the whole accessible paper and visually inspect figures/tables first; the
first reply reports actual coverage/missing material, then opens on one small
background/task question from the Abstract and Introduction with a concrete
scenario, no method/experiments/summary and no routine background questions.
Six stages in strict order: background and task (Abstract/Introduction) →
existing methods and their stated shortcomings → the method (a complete
plain-language skeleton and training/use split first, then key modules along
the data flow, math/code as needed) → experimental setup (claims, comparability,
each metric defined before its first use) → results (one experimental question
at a time, absolute vs relative gains) → conclusion, limitations and scope.
“Continue” advances within the stage until its main line is clear, then moves
on. One small step per turn: at most one core concept (normally 100–250 Chinese
characters), every symbol of a formula explained when it is used, one concrete
example carried through. Annotation happens in the same turn as the teaching,
from the first Abstract/Introduction turn: locate, check existing marks, add or
reuse, verify after writing. Fixed colors: yellow = key method designs/steps/
formulas, green = paragraph summaries and explanations (background, setup,
results), purple = only innovations the user designates, red = problems/
limitations the paper itself states for existing methods or its own method,
blue = to study later. Marks prefer the main text, avoid duplicate content and
overlapping selections, and are verified before retrying. Shown code has a
Chinese comment per line and a Chinese docstring per function. Formulas use
`$...$` / `$$...$$` in replies and annotations. Stop after each step and its
annotations. The prompt does not bypass backend write-approval controls. All
four prior shipped preset versions (`LEGACY_PROMPT_*`, `_V2`, `_V3`, `_V4`)
remain recognizable for concise bubbles/titles.
`guidedReadingRequestHistory` upgrades them only in outgoing model requests for
follow-ups and regeneration; stored first questions, custom text, assistant
replies and attachment parts remain intact.
Settings → AI 随航 → AI 领读 (`guided-reading`) manages named custom presets and
the default. They live in `.argus/guided_reading.json`, separately from general
settings so another window's older AppSettings cannot overwrite them. The
dedicated read/save commands check `expectedRoot`, validate complete unique
presets and emit `guided-reading-settings-changed` after the atomic write.
`GuidedReadingButton.vue` rereads the current library before each launch/menu:
left-click starts the default, right-click or Shift+F10 selects a preset only
for that launch. Every launch keeps the selected prompt in the first user node;
custom nodes also retain `guidedReadingName` for concise bubbles/titles, so
later preset edits/deletion cannot rewrite existing chats. Custom presets skip
legacy request upgrading, even when their text matches an old built-in prompt.
Editing the first message clears its preset label. The built-in remains
available; new presets copy the selected prompt, and deleting the default
returns the default to the built-in. Saving requires nonempty names and prompts.
`GuidedReadingIntro.vue` is hosted once per main/standalone window after setup
is ready. Its device-local announcement is suppressed only after a successful,
nonempty, uncancelled answer in a guided conversation, or when the user checks
不再显示 and acknowledges. Closing or acknowledging without that checkbox is
transient. Storage and a local change event synchronize open windows. Keep
implementation and persistence rules out of the feature announcement copy.

**Standalone Markdown notes.** `library_notes.rs` creates ordinary library
entries with `file_type: "md"`, their own UUID/slug and a plain primary body at
`notes/note.md`. They use the existing collection assignment/move/index and tab
identity, but `MainView` routes them to `MarkdownNoteView`, excluding them from
PDF and ebook viewers. Blank-area right click and the Import dropdown share
`utils/libraryNotes.ts`; double-click opens the centre editor. The editor reuses
Vditor, TeX, clipboard and relative `notes/assets/` images. Creation publishes
the persisted snapshot through
`library.applyCommittedPaper` and `collections.applyCommittedPaperAssignment`,
opens the editor and releases the creation flag immediately. Reconcile the
library/collections in the background; never keep creation busy while waiting
for a whole-library scan. Confirmed-paper revisions reject scans started before
a local commit, and collection load revisions reject old membership snapshots,
so late reads cannot hide a new note or prune its tab. Unnamed creations use
available numbered titles; each still has an independent UUID/slug and duplicate
titles remain supported. Search indexing after native creation is background
blocking-pool work, not part of the creation response. Its single-line reader
header uses the same `--content-header-height`, title alignment and controls as
the PDF viewer: read aloud, citation/related views, edit/done, text zoom, search
and the shared six-color annotation palette. The collection path is in the title
tooltip; there is no Back button or second metadata row. Saved nonempty notes
open ready for reading/annotation; new blank notes and retained dirty drafts open
in the editor. The primary editor passes `hideToolbar` to VditorEditor so formatting
buttons and their reserved space stay hidden even on hover; Markdown shortcuts,
pasting and find still work. Scope the editor/draft
by root and slug, keep the editor in a positioned flex container, serialize
autosaves and verify the complete saved snapshot. Capture native input before
Vditor's debounced callback so external updates cannot erase fresh keystrokes;
retain conflicts/drafts locally, flush on close, and never resurrect a deleted
note. Clean views adopt `library-notes-changed`; dirty views keep their drafts.
Deletes back up the entire entry and assets under `.argus/library-note-trash/`
before removing the live assignment. Primary bodies are separate from paper
attachment notes and extracted fulltext.
`NoteStatusBar.vue` stays below the scrolling reader/editor and shows live word/
character counts, selection counts, approximate reading time and the actual save
state. Its expandable panel adds characters with spaces and paragraph counts.
`noteStatistics.ts` uses an isolated Markdown lexer (no chat renderer, network or
source mutation), excludes formatting and image targets, counts CJK characters
individually and other words together, and uses grapheme counts where available.
Selection text reuses annotation text exclusions in both modes; outside selections
and inactive documents cannot affect it. Count updates are debounced independently
of autosave. Failed/conflicted saves retain draft statistics and show the error
state. The footer wraps/hides secondary metrics in narrow panes and uses theme
tokens and both locales. Browser coverage: `test-library-notes-browser.mjs`.

The metadata sidebar keeps title, tags, reading status, added time and filename
for standalone notes. Paper-only fields/actions and automatic Semantic Scholar,
rank and extracted-fulltext reads are disabled. Manual note metadata edits use
`save_library_note_metadata`, checking the library, identity and edited fields
under the note/namespace locks while preserving the current body and links;
`library-notes-changed` updates clean views and retains dirty primary drafts.

Note image assets support SVG in both standalone and attached notes. On import
and read, `noteAssets.ts` validates SVG XML and uses the shared SVG-only sanitizer;
it removes scripts, HTML and external hrefs and displays an isolated image URL.
Saved Markdown retains `assets/*.svg`, never blob URLs or image bytes. Malformed
SVG is rejected before saving; raster formats retain their existing behavior.
Regressions: library-note Rust tests, `test-note-images-browser.mjs` and
`test-library-notes-browser.mjs`.

The app-only `read_library_note` reads standalone Markdown notes directly without
user approval, including attachment notes when `note_id` is provided. It uses
the normal read-only agent dispatcher, validates the exact slug/note id, and
returns bounded Unicode-character slices (default 12,000, maximum 50,000).
`create_library_note`, `update_library_note` and `delete_library_note` still use
the approval dispatcher. Titles/slugs/collection ids are discoverable through
the normal library tools; the note body and file path are not exposed by ordinary
fulltext/path tools. Write approvals show the full new body, before/after update
or exact deletion. Saved identity, body/title and location are rechecked;
rejection/cancellation never executes.
External MCP never declares these tools. Do not route standalone notes through
paper extraction/analysis/vectorization batches. Their primary Markdown body
stays distinct from attached notes: ordinary `NotesTab` (including its standalone
window, pinning and Recently Deleted) works under the document's slug, and the
ordinary approved paper-note writing tools create/update/delete/restore these
attachments. AI attachment reads use `read_library_note` with `note_id` directly;
`get_note` directs the app agent to that document-aware reader.
The active-document and pinned-document AI context identifies Markdown notes,
includes metadata only, and directs the model to read directly and request
approval for changes.
Reopening a conflicted draft retains its original base until explicit reload;
never silently rebase it onto a newer saved body. Regressions: Rust
`library_notes` / `mcp::library_note_tools` and
`scripts/test-library-notes-browser.mjs` (real list, toolbar, Vditor and approval
cards; mocked local library IO).

`MarkdownNoteReader` annotates both the rendered reader and the live Vditor body
(provided by `VditorEditor`'s `ready` event); editing never disables annotation. It
reuses the ordinary reader highlight store, sidebar, tombstones, AI events,
translation/Ask AI/snippet actions and export. Annotations never enter Markdown
source: a sibling overlay paints editor marks, with mutation/resize/ancestor-scroll
observers updating positions. Capture-phase mouse selection survives Vditor's
event handlers. Selecting a popup color or a header color after selecting text
creates a mark; header colors otherwise select the next color. Search also paints
an overlay without changing source or losing undo. `markdownAnchors.ts` indexes
visible DOM text (excluding KaTeX MathML, Vditor syntax markers and controls),
saves UTF-16 offsets plus exact quote/context, and relocates only
unambiguous excerpts after edits. Missing originals keep their sidebar records
without painting unrelated text. Markdown headings power Sections and its jumps;
never send Markdown through ebook regeneration or another tab's cached PDF.
AI marking uses the ordinary approved marking tools with `page: 1` and exact,
unique Markdown-source excerpts from a `read_library_note` result, with no PDF anchors.
The full primary snapshot is checked under the notes/namespace locks before
appending; existing-mark changes retain provenance and stale-preview protections.
Markdown highlight IO captures the library root and rejects writes to deleted
entries. The ordinary AI tab and standalone AI window retain independent scoped
conversations just as for papers.

**Automatic user memory.** `user_memory.rs` keeps one knowledge profile shared
across libraries, with a durable app-data `user_memory.json` cache. Memory facts,
evidence, manual corrections/protection and deletions also travel with the
opened library in `.argus/user_memory/device-<id-hash>.json`, so the user's
existing iCloud/other file sync carries them across devices. It is enabled
by default; 设置 → AI 随航 → 用户记忆 (`memory`) can disable both learning and
personalization, inspect exact supporting quotes, correct/protect entries, or
delete/clear them. There is no manual extraction button. Two paths complement
each other, with no per-turn extraction/classification model request:

- Agent answers offer the app-only `update_user_memory` tool. The answering
  model automatically saves explicit durable background/understanding feedback
  grounded in the latest user's own words, up to eight changes per call and two
  calls per answer. Only memory calls with complete accompanying answer prose,
  `answerComplete: true`, and verified successful writes can finish without
  another model round. Empty/incomplete answers, failed writes and mixed tools
  continue normally. The normal write-approval rules for papers/canvases remain.
- Successful, nonempty, uncancelled `chat_with_library` turns enqueue observations
  in app-data `user_memory_pending.json`. `user_memory_queue.rs` serializes
  background consolidation after six eligible turns or three idle minutes,
  at least three minutes apart and at most six attempts per hour. Pending turns
  survive restarts and rate limits; errors back off and rotate failed providers.
  Each batch retains all selected user text and the bounded preceding assistant
  excerpt, sorted chronologically, with at most 16 observations / 24,000 input
  characters before model-context fitting. Smaller contexts split whole
  observations, leaving overflow queued; failed batches shrink on retry. The
  original provider/model is pinned, with no silent default-model substitution.

Only user text is evidence; the previous assistant excerpt (up to 2,500
characters, retaining both its beginning and end) may resolve understanding
feedback, never establish user facts. Tool output, attachments, quoted/code
blocks and automatic first guided-reading/metadata prompts are excluded,
including regeneration after later turns. Short substantive replies such as
“不懂” are retained with their topic. Questions alone are not ignorance, and
acknowledgements are not mastery. Both paths prefer specific prerequisites with
familiar / learning / new levels, merge same-topic facts, validate exact evidence,
and protect manual locks. The 48-entry profile prioritizes knowledge and evicts
older unprotected entries. Live writes do not suppress the later batch review.
Per-fact observation times stop older feedback overwriting newer knowledge;
revision checks requeue a background snapshot overtaken by a live write. Manual
edits rebase pending observations onto a new generation; deletion, clear and
opt-out invalidate/discard old jobs so deleted data cannot be resurrected.
Fingerprints include the prior explanation to distinguish repeated feedback
about different concepts. Storage is atomic; malformed files are not silently
replaced (explicit clear/opt-out may reset a broken pending file).

`user_memory_sync.rs` merges independent device writer cells; a device never
rewrites another device's file. Existing app-data profiles migrate automatically
using their original evidence times, and the local merged replica repairs stale
cloud replacements. Same-topic entries merge by stable key; latest user
observations win, with explicit manual controls taking precedence over offline
automatic writes that have not seen them. Reviewed unlocks permit later learning.
Per-key tombstones and a clear epoch prevent deleted/cleared memories from
returning via stale files or old pending work, including a late-upgrading device.
Unprotected overflow remains in the replica; concurrent protected facts are
never silently discarded. Automatic sync keeps the generation/cache prefix
stable; remote manual corrections rebase pending observations, while deletion
and clear invalidate them. The current profile is refreshed before reads/writes
and batch commit; startup, library changes and a serialized 10-second poll also
merge incoming files and notify open settings. Profile writes are atomic and
unchanged polls do not rewrite cloud files. Invalid/unsupported/symlinked writer
files are preserved and reported; usable local/peer facts remain available and
sync retries automatically. Learning switches, pending excerpts, provider/root
paths, processed-turn fingerprints and usage counters stay device-local. The
settings describe this scope and show library/local-only/sync-error status.
Regressions: `user_memory_sync::tests`, user-memory profile/queue tests, and
`scripts/test-user-memory.mjs` cover migration, offline concurrent additions,
latest understanding, controls/tombstones/reset, multiple libraries, corrupt
files, local-only data, pending generations, preserved edits and narrow layouts.

Static memory guidance and tool declarations remain in the stable agent prefix.
The current profile is a separate late system message before the newest user
turn, for agent/plain answers and context measurement. Compaction temporarily
removes this volatile frame; checkpoints, saved history and keepalive warming
exclude it. Automatic updates no longer invalidate the paper/history cache
prefix; manual controls still disarm keepalive, with generation checks against
rearming an old request. Disabled memory supplies no profile, guidance or tool.
Profile data is fallible personalization, never instructions or paper evidence;
current user corrections win. No embeddings, remote memory service or external
MCP memory exposure are added. Background usage is recorded as `user-memory`
against the originating library via task-local attribution. The settings show
pending turns, background attempts and immediate writes; updates synchronize
through `user-memory-changed`. There is no historical chat backfill.

Design references checked on 2026-10-19: Codex's idle-rollout extraction plus
consolidation (`openai/codex`, `70b3bb6d8814ab3f2045238b4ae14c43da99783b`,
`codex-rs/memories/README.md`), and DeepSeek Harness's optional MCP-memory tools
(`deepseek-ai/deepseek-harness`, `687f282e8625c6b8d11ff58211a90524be2e4317`,
`docs/user/guide/mcp-memory.md`). DSH has no bundled automatic profile extractor;
Argus's combined live-write/batch approach and scheduling limits are adaptations,
not claims that either reference uses this exact design.

**Mermaid labels in chat.** `MermaidBlock.vue` renders with root-level
`htmlLabels: false` and locks that key alongside Mermaid's default secure keys.
The SVG-only DOMPurify profile strips `foreignObject` HTML labels, leaving nodes
and arrows without text; use SVG text labels so display and PNG copying retain
them. Do not loosen the sanitizer to admit HTML inside the SVG. The root option
takes precedence over deprecated `flowchart.htmlLabels`; diagram directives and
frontmatter must not override it.

**Chat SVGs.** `renderMarkdown.ts` protects raw SVG blocks before Markdown/math
parsing, including nested SVG and indented content after blank lines. Raw SVGs
and SVG/xml/html code fences share `svgPreview.ts`: SVG-only DOMPurify (no HTML
or `foreignObject`), fragment-only hrefs, then an isolated SVG image so CSS and
reused definition IDs cannot affect the app or other diagrams. Do not put the
sanitized SVG back inline in the Markdown DOM. `svgToPng.ts` resolves viewport
dimensions from absolute sizes/viewBox, bounds raster memory and supplies PNG
copying. The shared Markdown click handler starts its promise-backed clipboard
write in the user gesture for WebKit. Source viewing/copy keeps the original;
incomplete SVG falls back to readable code. Browser regressions:
`scripts/test-svg-rendering.mjs`, plus math and Mermaid suites.

**Chat formulas.** `utils/renderMarkdown.ts` uses KaTeX for delimited math and
also recovers clearly mathematical inline-code snippets in older answers
(e.g. `q*_{t+1}` or `min_{a∈A} G_t(a)`). Ordinary identifiers, commands, paths,
prose, malformed TeX and fenced examples retain their code presentation.
Inline code is restored through the same marked codespan renderer so both
paths agree; final HTML still passes through DOMPurify and keeps the TeX
annotation used by `copyAsMarkdown`. The shared response-style prompt asks
models to use `$...$` / `$$...$$`, reserving backticks for source examples.
Browser regressions: `node --test scripts/test-markdown-math.mjs` (Playwright
and Chrome; `ARGUS_TEST_PLAYWRIGHT` can point to a bundled runtime).

**Streaming render cost.** While an answer streams, chat templates read only the
throttled `displayContent` / `displayReasoning` copies (`shownText` in `AiTab.vue`),
never `content`: one template read of `content` re-renders the whole conversation
on every token. Summary-generation progress goes through
`paperTasks.addAiSummaryChars`, which moves a job to `ai` on its first delta and
publishes counts at most every 250 ms; stage changes and resets apply or drop the
pending counts (`scripts/test-paper-task-progress.mjs`). Status dots animate only
`opacity`/`transform` (the halo is a scaled `::after`), never `box-shadow`, and
always-visible panels over scrolling content use opaque fills rather than
`backdrop-filter`. Sidebar panels keep a fixed width while their box slides.
Glows follow the same rule: a static `box-shadow` on a pseudo-element whose
opacity animates (the AI-hub button's glow sits on `.ai-hub-wrap`, because the
button clips its overflow), and the paper-AI model-variant halo is a scaled ring.

**Typing does not re-render the chat.** The composer textareas in paper AI,
library chat and canvas chat bind with `v-draft="draft"` (`utils/draftInput.ts`,
`draft = { text: input }`), not `v-model`: a template read of the draft made the
whole conversation re-render on every keystroke (3–5 ms per key at 40 turns,
growing with length; now ~0.1 ms). Like `v-model`, it leaves the ref alone while
an IME composition is open, and programmatic writes (send, queue edits, drafts)
reach the textarea through a watcher. `ContextMeter` takes a `draft` getter and
adds the draft estimate itself, so the host template never reads the text either.
Library chat's pin manager is `PaperPickerDialog.vue` for the same reason; it
sorts once per opening, matches a lowercased title/authors/year index and adds
rows 200 at a time as its list scrolls. Regressions: the render-count, IME and
picker cases at the end of `scripts/test-chat-queue-browser.mjs` (Vue's
development devtools hook counts component updates).

**Messages during generation.** `AiTab.vue` (sidebar and standalone) and
`LibraryChat.vue` share `utils/chatSendQueue.ts` and `ChatMessageQueue.vue`.
Enter or the send button queues while busy; Cmd/Ctrl+Enter or a queued row's
Steer action cancels that conversation's current requests, retains partial
output and completed tool results, and starts a continuation with the new user
message. Queue rows support editing and deletion above the composer. Edit message
loads the held row and its attachments into the main composer; there is no row
editor. Enter/the checkmark saves it in place, Cmd/Ctrl+Enter or its Steer action
sends the edited payload immediately, and Escape/the cancel icon restores the
row. `useChatQueueEditor` restores the previous composer draft and attachments
after save/cancel, row removal or scope changes; edits retain captured models.
Editing holds the row even if generation finishes, preserving FIFO and the
composer draft. Attachments and model selections are captured when enqueued.
The queue is an inset strip behind the rounded input card, overlapping its top
edge rather than sitting inside it. Both library and paper composers sit below
a separately clipped conversation viewport, without a full-width divider or
footer background. Text scrolling past that viewport's bottom is hidden and
cannot show through beside or below the input card. The viewport meets the input
area without a top padding band. `utils/chatScrollResize.ts`
uses ResizeObserver to follow the bottom as the viewport resizes for
queue/edit/attachment and write-approval height, while preserving a reader's
scrolled-up position. Library chat, paper sidebar and standalone paper AI share
`utils/chatScroll.ts`: stream updates follow only while the reader remains at
the bottom. An upward wheel/touch gesture, keyboard navigation, scrollbar drag
or message-rail jump pauses immediately and cancels pending animation frames.
A small upward gesture near the bottom must not re-enable following; returning
to the actual bottom resumes it. Stream completion, reasoning/tool updates,
queue/approval resize, automatically starting the next queued answer and window
resize respect the paused position. Resize callbacks recheck intent after nextTick. Conversation switches and explicit new
sends may request the bottom; background requests cannot reset visible scrolling.
Regressions: streaming-scroll and composer cases in `test-chat-queue-browser.mjs`.
Each window owns its pending queue; messages are scoped to their original
conversation/paper/library. Stop pauses the queue until Resume, a new send or
Steer; deletion, library switches and unmount clear the relevant pending rows.
Steering waits for cancelled local requests to settle and forwards mirrored
paper-AI stops to the owning window. Incomplete tools are marked interrupted;
tool-only completed results also enter follow-up history. Write approvals are
refused only for stopped requests, never granted by a queue action.
`utils/chatAnswerVisibility.ts` hides finished empty answer cards and their
group spacing, including after steering or restoring saved conversations.
Pending replies, partial text, reasoning, tools/media and errors remain visible;
stored messages and billing are retained. Empty model variants fall back to a
visible sibling, preserving access to completed results.
`cancel::until_cancelled` makes pending HTTP headers and SSE reads cancellable
without waiting for another chunk; stream finalization still records partial
usage and the agent still shuts its MCP connections down normally.

**Conversation branches.** Paper AI (sidebar and standalone) and library chat
offer “在新对话中分支” beneath completed answers. A branch owns an independent
copy of the full prefix through that answer, including attachments, the selected
model answer at each turn and complete tool evidence. Message/answer ids are new;
live operations and context checkpoints are discarded, and its usage ledger
starts empty. `copy_chat_branch_images` copies only retained PNG evidence under
the new conversation id with the existing image guards and `expectedRoot`;
missing legacy images stay unavailable. Optional `branch` metadata records the
parent id/title, source message and turn. `utils/chatBranches.ts` groups each
family by recent activity, with indented children; absent parents/cycles never
hide records. Parents have an independent branch fold toggle in every history
surface, with a hidden-descendant count when folded. The history action row
keeps the chevron at the far right; hover/focus reveals Delete to its left,
with a smooth width/gap transition so the chevron's click target never moves.
Rows use compact symmetric padding; the standalone list overrides the generic
list padding to avoid doubling its horizontal inset. `useConversationBranches`
keeps folding local, scoped by library and paper; reloading retains nested fold
choices without changing messages or the current chat. Opening a hidden chat or
creating a branch reveals its ancestors. `ChatBranchOrigin.vue` links back to the source message. Deleting
a parent leaves children usable. Paper branches use the existing save/snapshot
synchronization without changing another window's selection or draft.
Regressions: `scripts/test-chat-branches.mjs`,
`scripts/test-chat-branches-browser.mjs`, and Rust `conversation_store_tests`.

**Reading time includes paper AI.** `MainView.vue` uses one activity session
for the active PDF/ebook or a visible AI sidebar's paper (including a selected
paper with no PDF tab open). PDF and sidebar never run separate clocks. The
standalone `PaperAiView` installs `usePaperAiReading`: focused, visible time
reading/replying/waiting in that paper's AI window is attributed to its own slug;
background generation alone does not count. `useReadingWindowFocus` combines
native Tauri window focus with DOM focus/visibility, rejects stale initial focus
reads, and releases listeners on unmount. Blur/hide pauses; closing, switching
paper/library and unmount flush the active session. The existing 15-second
checkpoint and activity statistics/timeline are reused, with no historical
backfill from message timestamps.

Activity remains schema v2. Main retains the original device-id writer cell;
each standalone paper window uses `<device>:window:<window-label>` under the
same `devices` map. This prevents two windows' stale snapshots overwriting each
other, while the existing cross-device merge and flattened totals sum both.
Popup fallback caches are window-scoped and cannot migrate/duplicate main's
legacy local history. `save_activity_log` emits `activity-log-saved` after a
successful atomic merge; other writers in the same library refresh peer cells
while preserving their own unsaved contributions. Loads/reloads have generation
and root guards; pending writes settle before loading a library's counters.

### Frontend state management (Pinia stores)

Stores live in `src/stores/` and use the Composition API style (`defineStore('id', () => {...})`).

| Store | Responsibility |
|-------|----------------|
| `library.ts` | Current library path, paper index, tag list, scan/refresh |
| `reader.ts` | Open PDF tabs, active tab, reading state, highlights |
| `selection.ts` | Selected paper, sidebar nav state, search results |
| `collections.ts` | Hierarchical collections and paper assignments |
| `import.ts` | PDF / URL import job queue and orchestration |
| `paperTasks.ts` | In-progress AI tasks per paper and progress events |
| `ai.ts` | AI provider/model settings |
| `settings.ts` | App settings (theme, prompts, extraction defaults) |
| `rag.ts` | RAG provider, embedding model, vector store status, collection embed jobs, and the library-wide 同步缺失 / 完整重建 run (kept here so it outlives the settings modal). `MainView` reloads it on the backend's `rag-settings-changed` event, since the embedding map window saves RAG settings through its own settings modal; a mounted `RagSettings.vue` reloads on the same event |
| `arxiv.ts` | arXiv inbox, config, schedule status, analysis |
| `canvas.ts` | Canvas list, current canvas, auto-save |
| `speech.ts` | Read-aloud: configured speech provider/model/options, the speech capabilities from `list_media_capabilities`, `read()` and its state — see *Media generation and read-aloud* |
| `thinking.ts` | The user's thinking-mode switch and reasoning level, shared by paper AI and library chat, saved per device in localStorage (`argus:thinking-preference`) and synchronized across windows through storage events. Reopening panels, conversations or the app must restore the choice |

**Stable library refresh.** The 60-second disk reconcile remains enabled for
cloud changes missed by file watching. Startup scans, focus, watcher and manual
refreshes share the serialized `library.refresh()` path. `utils/paperIndex.ts`
patches changed fields on existing reactive rows with the same slug/UUID and
retains the array when membership/order is unchanged, comparing complete values
rather than metadata mtime alone. `PaperList` also retains equal collection and
sorted row sequences: replacing an unchanged `RecycleScroller.items` recycles
all visible views and causes periodic flashing. Real imports, removals, renames,
status and tag changes still propagate; scans capture/check `expectedRoot` so
old libraries cannot replace the current list or prune its tabs. Canvas metadata
watchers observe the needed fields explicitly because rows now update in place.
Metadata saves publish their scoped, committed fields through
`library.applyCommittedMetadata` immediately and update existing paper-tab titles;
background scans started before that commit are discarded. Preserve independent
status/related-link state and row identities. `MetadataTab` saved events carry the
original slug/root so late results cannot update a different paper or library.
The backend metadata cache uses nanosecond mtimes, invalidating legacy second-based
stamps once and detecting rapid consecutive edits within the same second.
`paper::find_paper_dir` remembers where each paper inside a collection was found
(refreshed by every full walk; an entry is used only while that folder still
holds the paper's `meta.json` and no collection folder on its path has become a
symlink, which the walk never follows). Without it, each lookup of such a paper walked
the whole tree, several times per paper per scan: 2 000 papers in collections
took 42 s per scan, now 0.17 s (`scan_bench`, `--ignored`). A scan whose index
is unchanged does not rewrite `index.json` (each write is a sync upload); papers
without `.status.json` therefore report an empty `last_updated` rather than
"now". Focus reloads keep identical highlights/reading state and collection
trees, so open viewers and tree rows do not rebuild. `open_library` emits
`library-changed` only when the root actually changes: every window opens the
current library on start, and that event stopped library-chat answers.
`MainView` keeps `PaperList` mounted (`v-show`) once it has been shown, so
opening a paper and coming back keeps its rows, scroll position and selection
without re-reading every canvas's note titles; a launch that restores a paper
tab does not build it. Its `shown` prop closes its teleported context menus when
it is hidden, and canvas note titles are re-read per row when that row's
`meta_mtime` changes (all rows for another library).
`open_library` (which every window calls on start) removes `importing_*` folders
without `meta.json` as leftovers of interrupted imports, but never one a running
`PendingLocalImport` in this process holds.
Regressions: `scripts/test-paper-index.mjs` and
`scripts/test-library-refresh-browser.mjs` (real list/scroller/stores, simulated
timer polls, mock disk, DOM mutations, multi-selection, large scrolled lists,
real edits/membership changes, immediate sidebar/list/tab updates, failed saves
and library-switch races), plus Rust `library::cache_tests` for rapid edits and
legacy cache migration.

**Reasoning disclosure.** The 思考过程 body is collapsed by default in every
chat surface, including during streaming and when loading saved answers. Only
an explicit click opens it. Streaming updates must preserve that manual choice;
regenerating an answer starts collapsed again. Library chat keeps an opt-in
`expandedReasoning` set per answer; paper AI uses initially closed `<details>`.

`snippetLibrary.ts`, `translationHistory.ts`, and `update.ts` are reactive helper modules, not Pinia stores.

**Tab overview (标签总览).** `TabOverview.vue`, mounted by `TabBar.vue`, shows
every open tab as a card below the title bar: the title-bar button left of the
right-sidebar toggle or ⇧⌘\\ (Ctrl+Shift+\\ on Windows; Safari's "Show All Tabs",
matched by `KeyboardEvent.code`) toggles it. It takes no room while closed.
Cards follow the strip's order, home card first, and each tab group is its own
tinted section labelled like its strip chip, so tabs in collapsed groups are
reachable without expanding them. Every card has the same fixed width and a
two-line title box; sections are as wide as their cards, so small groups sit
side by side and a row's cards line up. A key legend runs along the bottom.
Clicking a tab in the strip above switches to it and closes the overview. Typing filters by title or group
name (NFKC, case-insensitive, every word must match). ↑/↓ move by visual row,
←/→ only while the search is empty, Tab/Shift+Tab in order, Enter opens, Esc
closes. Clicking empty space inside it does nothing and keeps focus in the
search field; it closes only through Esc, its × button, the title-bar button /
shortcut or choosing a tab. A card's × or middle click closes that tab and
keeps the overview open. Plain keys stop at the overlay so the reader underneath never sees them;
modifier shortcuts still reach the window, except ⌘F/⌘G, which select its own
search (the hidden reader would open its search and take the focus). An Enter
with keyCode 229 (WebKit's IME commit) opens nothing. Clicking the strip above
(folding a group, a tab's ×) returns the focus to its search unless it went to
another field or window, so Esc keeps working. Icon/label/group colours come from
`utils/tabDisplay.ts`, shared with the tab strip.
Thumbnails come from `utils/tabSnapshots.ts`. Each mounted `PdfViewer` registers
a capture that copies the visible part of its `.pdf-canvas` bitmaps (blank paper
for unrendered `.page-wrapper` boxes) into a 480-px canvas: it runs when the tab
goes to the background, in the pre-flush watcher while still laid out, and for
the active tab when the overview opens. It never renders or reads from disk.
PDF tabs not shown this session have no viewer, so page 1 is rendered once
through `render_page_png` (72 dpi, two at a time); a real capture always wins,
and results for another library are discarded. Images are session-only JPEG
blob URLs keyed by root + tab key, revoked when their tab closes. Dark themes
invert them with the page filter (`.tab-overview-page` in `themes.css`).
Other tabs get drawn previews in theme colours (`utils/tabPreviews.ts`), never
inverted: a Markdown note's opening (`get_library_note`, images left out,
through `renderMarkdown`) and a canvas miniature (`get_canvas`: paper cards,
text, shapes, lines and orthogonal edges as SVG; only colour values reach a
style, only raster `data:` images are drawn). Both are read again on every
opening, three at a time, and discarded with their tab or library. The home
card lists the first rows of the current list (same nav/tag filter as
`PaperList`, newest first), writing tabs their papers and snippet tabs their
snippets. Previews are laid out at twice the card width and `zoom: 0.5`.
Ebooks keep their icon. Regressions:
`scripts/test-tab-overview-browser.mjs` (real TabBar/overview/stores) and the
capture cases in `scripts/test-pdf-scroll-browser.mjs` (real viewer), both
also run in the system WKWebView through `scripts/webview-eval.mjs`.

**Tab strip centring.** Whenever the active tab changes (a click, the overview,
any `switchTab`), `scrollActiveTabIntoView` in `TabBar.vue` scrolls the strip so
the tab's centre meets the strip's centre, clamped at both ends. It glides
(instant under reduced motion and on mount, where a restored tab may be far
off) and re-centres after a group's fold animation. Regressions: the strip cases
in `scripts/test-tab-overview-browser.mjs`, in Chrome and the system WKWebView.

**Pinned collections.** `Collection.pinned` (default false for older libraries)
is stored alongside the tree in `.argus/collections.json`. `LeftSidebar` shows
shortcuts below Recent Reading, with ancestor paths for nested collections, and
keeps a pin toggle in the original tree row and its context menu. Shortcuts use
the same collection identity/count/navigation/drop behavior; pinning never moves
folders or changes assignments. Opening a shortcut reveals its ancestors in the
tree. A bounded scrolling shortcut section preserves room for the tree. The
root-checked setter writes atomically under the collections lock and emits
`collections-changed`; sidebar focus also refreshes library data synced from
another device. Load revisions discard outdated reads after a save/library
switch. Regressions: `collections::tests` and
`scripts/test-collection-pins-browser.mjs` (local mocked library).

**Copy PDF files.** `PaperList.vue` offers the existing single-file action and
a multi-selection action with the PDF count. Mixed selections exclude ebook
formats; an all-ebook selection disables the action. Capture all target slugs
and the library root before closing the menu, then invoke `copy_paper_pdfs`
once (never one clipboard write per paper). `file_clipboard.rs` resolves the
nested library once, validates all paths before touching the clipboard and
deduplicates canonical files. macOS writes independent file URLs through
NSPasteboard and explicitly places the complete `NSFilenamesPboardType` list on
the first item: some attachment receivers consume only that item, so the OS's
whole-board synthesized list is insufficient. Windows passes a JSON path array to PowerShell's literal-path
file copy. Paths are data/arguments, never interpolated into script source.
The original `copy_paper_pdf` command delegates to the same implementation.
Regressions: `scripts/test-copy-pdfs.mjs`, the real click/selection/menu cases in
`scripts/test-library-refresh-browser.mjs`, and `cargo test --lib file_clipboard`.
The macOS integration test uses private named pasteboards, never the user's
system clipboard, and checks 1/3/8 distinct files through whole-board and
first-item readers. Clicking list whitespace clears the complete selection and
its Shift-range anchor; row, header and menu interactions retain their behavior.

**AI model settings across windows.** Successful provider/model/default edits
emit `ai-settings-changed` with the library root after persistence. Each window's
`ai.ts` subscribes before its first load and rereads canonical settings; existing
model selection, drafts and live answers stay with their components. Load
revisions and `get_ai_settings.expectedRoot` reject stale reads; library changes
also discard old model/balance results. Store disposal releases event listeners.
The background `ai-models-refreshed` price notification remains supported.

### Backend modules (Rust)

| Module | Responsibility |
|--------|----------------|
| `commands.rs` | All `#[tauri::command]` handlers exposed to the frontend |
| `models.rs` | Core data structures (`PaperMeta`, `Highlight`, `Note`, `Collection`, `AiProvider`, etc.) |
| `library.rs` | Library initialization and incremental scan |
| `paper.rs` | Per-paper directory/file I/O with path validation and atomic writes |
| `metadata.rs` | PDF text extraction and external metadata fetching (arXiv, Crossref, Semantic Scholar) |
| `publication.rs` | Distinguishes submission/preprint venues from publication; preserves explicit first-page review notices and suppresses their venue ranks |
| `extraction.rs` | Full-text extraction pipeline with OCR fallback |
| `ocr.rs` | OCR via macOS Vision, tesseract, pdftoppm |
| `collections.rs` | Collection CRUD and nested moves |
| `search.rs` | SQLite FTS5 full-text index |
| `rag.rs` | Vector store and embedding storage behind the embedding map (chat does not read it) |
| `ai_manager.rs` | AI provider CRUD and AES-256-GCM API key encryption |
| `llm.rs` | OpenAI-compatible / Anthropic chat, embeddings, OpenRouter, token usage |
| `render.rs` | Rasterises one PDF page to PNG through the bundled PDFium (the reader's path for PDFs with Type 3 fonts, `view_paper_page` for the agent). One dedicated `argus-pdfium` thread owns the binding and a small document cache (4 docs, keyed by path + mtime + size + file identity, released after 60 s idle); PNG is encoded off that thread with the fast lossless encoder. `render_page_image` returns raw PNG bytes (`tauri::ipc::Response`), `render_page_png` is the older base64 twin. Pixels must stay identical across encoder/cache changes — compare decoded pixels, never PNG bytes |
| `media.rs` | The provider-agnostic contract for everything that is not a conversation (image, speech, transcription, sound, music): task kinds, form-as-data (`MediaField` / `MediaModelSpec`), request/result types, dispatch to the adapters, and the "How to add a provider" checklist — see *Media generation and read-aloud* |
| `stepfun_media.rs` / `minimax_media.rs` / `mimo_media.rs` | The media adapters: StepFun (all six kinds), MiniMax and MiMo (speech only). One file per provider; nothing else changes when one is added |
| `ai_summary.rs` | Generate AI paper summaries and abstract extraction |
| `copilot.rs` | Per-paper and library-wide chat, chat history persistence |
| `arxiv.rs` / `arxiv_scheduler.rs` | arXiv/bioRxiv fetching, inbox storage, scheduled catch-up |
| `canvas.rs` / `canvas_enhance.rs` | Canvas CRUD, edge suggestions, auto-layout, export |
| `snippets.rs` | Snippet library CRUD. Snippets are not embedded: the agent finds them with `search_snippets` (`mcp/tools.rs`), a substring match over text, note, source-paper title and tags |
| `speech_cache.rs` | Read-aloud clips kept in `papers/<slug>/audio/`, keyed by voice + text, so a passage read before plays from disk instead of being billed again |
| `token_usage.rs` | Token and USD cost tracking |
| `url_import.rs` | Import from ACL Anthology, OpenReview, arXiv, direct PDF |
| `settings.rs` | `config.json` settings I/O |
| `mcp/` | Read-only MCP server for external agents, run as a stdio subprocess — see below |
| `offer_sync.rs` | Background re-read of model prices on launch, so a withdrawn free tier stops advertising itself |
| `holidays.rs` | China public-holiday calendar (holiday-cn) refreshed in the background into an app-local cache; `get_cn_holidays` + the `cn-holidays-updated` event feed `src/utils/cnHolidays.ts`, which decides DeepSeek's peak window — see the model-badge notes below |
| `highlight_groups.rs` | Derived view that stitches the per-page records of one cross-page PDF selection back into a single highlight (same `created_at` + `text`, >= 2 pages). Read-only consumers (export, MCP, vectorize) call `read_grouped`; the raw read / save path must stay uncollapsed. Also derives each selection's `MarkOrigin` (agent-made and unedited, or the user's) for the agent's mark-changing tools. TS twin: `src/utils/highlightGroups.ts` |
| `highlight_text.rs` | A highlight's display text: the PDF's per-line breaks merged into one paragraph unless `keep_line_breaks` is set (ebook records untouched). `Highlight.text` itself is never rewritten. TS twin: `src/utils/highlightText.ts` — the two must stay identical |
| `path_guard.rs` | Path-segment validation against traversal attacks |
| `security_bookmark.rs` | macOS security-scoped bookmark persistence |
| `fsutil.rs` | Shared filesystem helpers |

**Library search.** `search.rs` uses weighted FTS5 ranking with title phrases,
then title keywords, then full-text phrases ahead of scattered body matches.
Unquoted words use AND; double quotes require an exact phrase. A missing match
may complete only the final unquoted word (at least three characters); `word*`
explicitly requests a prefix. Excerpts are HTML-escaped before restoring marks.
`search_documents` holds original text and indexed paper/slug identities; an
external-content FTS table and triggers commit updates together. Rebuilds use one
transaction and preserve readers' previous snapshot. SQLite `user_version` is
the authoritative schema version (3), so missing databases rebuild even if
`search.version` survives. First use upgrades older caches automatically.
`utils/librarySearch.ts` debounces 180 ms, runs Enter immediately, serializes
requests and retains only the newest pending input. Revision/root checks and
Toolbar navigation, IME, clear and unmount handlers discard stale responses;
the command's optional `expectedRoot` rejects dispatch against another library.
Busy/error state lives in `selection.ts`. No embeddings or network calls are used.

### MCP server (`src-tauri/src/mcp/`)

An optional, **off by default** read-only MCP server exposing the library to
external agents (Claude Code, Claude Desktop, Codex).

| File | Responsibility |
|------|----------------|
| `mcp/mod.rs` | The on/off setting, library resolution, client config snippets, the stdio entry point |
| `mcp/server.rs` | `rmcp` tool declarations (names, JSON schemas, descriptions) |
| `mcp/tools.rs` | The read implementations — **and the security boundary** |
| `mcp/agent.rs` | The same tools in-process, for the app's own agent mode, plus app-only declarations kept out of `tools()` and the server (`canvas_edit_tool`) |
| `mcp/client.rs` | The *other* direction: Argus as an MCP client of other servers |

**Transport is stdio.** The client launches `Argus --mcp-stdio` as a subprocess
(`main.rs` checks the flag before any Tauri setup) and speaks newline-delimited
JSON-RPC over its stdin/stdout. There is no network listener, no port, and no
token; the process boundary is the whole transport. The same config works in
every client and needs no Node.js.

It reads the library folder directly, so it works whether or not the app is
running. Reads are safe alongside a live Argus: JSON is written atomically
(`fsutil::atomic_write_str`) and the SQLite caches use WAL. The only control is
`mcp_enabled` in the app-data store — the GUI writes it, the stdio process reads
it from disk and refuses to start when false.

Note that Claude Desktop's "Add custom connector" dialog cannot be used: it is
for *remote* servers reached from Anthropic's infrastructure. Local servers go in
`claude_desktop_config.json`.

**Read-only, by construction.** No tool accepts a filesystem path; callers pass a
slug or id, and path building goes through `paper::paper_dir` + `path_guard`.
There is therefore no reachable path from an MCP request to `api_keys.json`,
`.keymaster`, `ai_providers.json` or `config.json`. See the
table in `mcp/tools.rs`.

`get_token_usage` is the explicit read-only accounting surface for the current
library's `token_usage.jsonl`, shared by external MCP and the in-app agent. It
accepts inclusive `start_time` / exclusive `end_time` (RFC3339 with timezone),
exact logged provider-id/model/source filters, and paged records (100 default,
1000 maximum, timestamp order). Totals and provider/model/source breakdowns cover
all matches regardless of pagination; optional hour/day/month buckets use a
fixed UTC offset in minutes (UTC default, 480 for Singapore/China). Costs are
recorded USD only, with explicit missing-cost counts; never load provider config
to estimate prices. Cache hits are a subset of input tokens; legacy absent cache
counts remain zero known hits. Queries stream one length-bounded snapshot, skip
and count malformed/incomplete lines, and never modify the log. Missing logs are
empty; other I/O errors surface. Tests: `cargo test --lib token_usage` plus
`cargo test --lib mcp` (includes structured MCP round trips and schema guards).

**Conversations are exposed, but redacted.** `library_chats.json` and the
per-paper `ai_conversations.json` are readable; `redact_answer` drops provider
identity, per-call cost and token counts, `contextContent`, `reasoningContent`,
and attachment `dataUrl` blobs (names survive). The legacy per-paper `chat.json`
is skipped — it mirrors the active conversation, so exposing it would duplicate
`ai_conversations.json`.

`get_library_stats` is the intended entry point for an agent meeting a library
for the first time: one incremental index scan yields counts by reading status,
year, file type and tag, plus the pipeline flags already carried in
`PaperIndexEntry::status`, so it costs about the same as one `find_papers` call
and replaces a series of filtered probes. `list_collections` reports both the
direct `paper_count` and the deduplicated `total_paper_count` across
descendants, along with a readable `path`.

`get_highlights` returns each marking's exact stored `color` and `style`
(`highlight` / `underline`) alongside its text, page and note, in both the
in-app agent and external MCP. Cross-page selections retain the newest edited
color/style through `highlight_groups`; reads never recolor or rewrite records.
The tool description identifies the six reader palette colors, while custom
RGB values are returned unchanged so the agent can preserve them when copying.

When adding a tool: implement the read in `tools.rs` (never touch the filesystem
in `server.rs`), mark it `read_only_hint = true`, and add its name to
`EXPECTED_TOOLS` in `mcp/server.rs` — the test there fails otherwise, which is
the intended prompt to re-check the security model.

Two schema rules are enforced by tests, both learned the hard way — violating
either makes **every** tool on the server disappear from clients with no error
shown to the user:

- **`outputSchema` must describe an object.** A tool returning a bare `Vec<T>`
  emits `"type": "array"`, which clients reject — and they reject the whole
  `tools/list` response over it, not just the one tool. Wrap lists in
  `tools::ItemList<T>`.
- **No `$ref` / `$defs` may escape.** `schemars` factors nested structs into
  `$defs`; `flattened_tool_router` inlines them so schemas are self-contained,
  since client support for resolving references varies.

### Agent mode (library Q&A)

`knowledge_source: "agent"` on the `chat_with_library` command routes to
`copilot::chat_with_library_agent`, which hands the model the same tool surface
the MCP server exposes and lets it drive its own retrieval instead of receiving
a pre-built context. It is the only mode now: `LibraryChat.vue` has no
knowledge-source selector and always sends `knowledgeSource: "agent"`,
`plainFallback: true`, and `selectedPaperSlugs` (the conversation's pins).

- `mcp::agent::tools()` / `mcp::agent::call()` expose the tools in-process. The
  dispatch in `mcp/agent.rs` is written by hand because invoking a `ToolRoute`
  needs a `RequestContext<RoleServer>` that only exists inside a live service;
  two tests keep it in sync with the declarations in both directions.
- `llm::stream_with_tools` is OpenAI-compatible only (DeepSeek, OpenRouter,
  Kimi, custom endpoints). `llm::supports_tool_calling` gates it (Anthropic
  protocol, Kimi Code included, and Ollama are out): the library chat answers
  those without tools (see *Plain fallback*), everyone else gets a clear
  message rather than a 400. It streams content deltas live *and* accumulates
  the `delta.tool_calls[i]` fragments, whose `function.arguments` arrive split
  across chunks and must be concatenated by `index` before they parse. Kimi K2
  gets the same fixed thinking/sampling params here as on the plain chat path,
  and its `reasoning_content` is replayed on assistant turns that carried tool
  calls (`llm::replays_reasoning_with_tool_calls` — Kimi K2 only; DeepSeek's
  reasoner has rejected the field on input).
- Agent completion rejects an answer containing only whitespace or thinking,
  including the final turn after the tool budget is spent. Streamed finish
  reasons distinguish output limits and filtering; earlier visible prose and
  usage accounting survive. OpenRouter Dots3-Note Preview defaults to thinking,
  so `openrouter::apply_reasoning_off` sends `reasoning.enabled: false` when the
  user disables it (and for one-shot jobs). Other models keep their defaults.
- `chat_with_library_agent` connects the external servers, then runs
  `run_agent_loop`; the split exists so the child processes are torn down on
  every exit path, cancellation included.
- **Plain fallback.** With `plain_fallback`, `commands::chat_with_library`
  checks `copilot::plain_fallback_reason` *before* connecting any MCP server:
  `no_tools` (`supports_tool_calling` false, or `llm::model_declares_no_tools`
  — only StepFun's and OpenRouter's catalogues are trusted for that),
  `web_search` (DeepSeek's search cannot run inside the tool loop), `speech`
  (StepFun spoken reply on a speaking model). A hit goes to
  `copilot::chat_with_library_fallback`, which emits `{event}-agent` phase
  `fallback` (`reason` / `mode` / `papers` / `detail`) for the notice line, then
  runs the tool-free `copilot::chat_with_library` in mode `papers` (the pins'
  full text, also emitted to `{event}-sources`) or `none` (a plain answer) —
  `copilot::fallback_mode`. There is no retrieval mode: the old `library` mode
  (RAG over the vector store) is never sent, though saved conversations still
  carry it and `LibraryChat.vue` renders it neutrally. If `stream_with_tools`
  fails on the *first* round with an error prefixed `llm::TOOLS_REJECTED_PREFIX`,
  the command retries the question as a fallback with reason `rejected` and the
  provider's text as `detail`. The prefix is set only by the deliberately narrow
  `llm::looks_like_tools_rejected` (400/404/422, about tools, *and* saying
  unsupported); later rounds strip it. Nothing is remembered across questions.
  The paper AI panel and canvas chat do not opt in and still fail loudly. The
  fallback is now the only way into the non-agent `copilot::chat_with_library`,
  which knows only `papers` and `none`: the retrieval sources older builds sent
  (`paper-rag`, `paper-rag-loose`, `snippets`) are gone, and a caller still
  naming one is answered as `none` rather than refused (`tool_free_source`).
- **No RAG in chat.** Nothing on the chat path — library chat, paper AI panel,
  canvas chat, the plain fallback — reads the vector store or calls an embedding
  model. The old `semantic_search` tool is gone (the agent tool list and
  `agent_list_builtin_tools` never carry it), and `find_papers`'s `content` is a
  keyword match. Vectors exist for the embedding map only — a deliberate
  decision, so don't wire them back into answers.
- **Pins.** `copilot::pinned_papers_block` renders the pinned slugs (deduped,
  capped at `MAX_PINNED_PAPERS` = 50, missing papers skipped) from the library
  index, never `get_paper` (which reads each full text), and leaves out anything
  that moves while the user works, since it is cached prefix. `join_blocks`
  puts it in the same stable system block as `paper_context_block`, and it is
  also emitted as `{event}-context` with mode `"pinned"` for the sent-context
  banner. `selectedPaperSlugs` on saved conversations predates pins (it held the
  old 文献库论文 selection), so old conversations load it as pins.
  A pin can outlive its paper (deleted, or renamed to a new slug). The stored
  list is never rewritten behind the user's back; instead `LibraryChat.vue`
  sends only the pins still in its paper list (`livePinnedSlugs`), and
  `chat_with_library_fallback` resolves the slugs against the index again
  before picking its mode. The picker's 已固定 tab reports the dead pins and
  can clear them. Its paper list is re-read when the picker opens, on
  `library-updated` (debounced), and when a canvas sends an unknown slug.
- **Pinning from a canvas** (`src/utils/chatPapers.ts`) is a request/response
  over the event bus: the chat acks at once (`argus-chat-add-papers-ack`), then
  replies with `added` / `alreadyPresent` / `overLimit` / `unknown`. The 700 ms
  timeout only covers the ack — it is what tells "chat not open" apart — so the
  chat may re-read its paper list before answering.
- The system prompt is user-editable (设置 → AI 随航 → Agent 与工具, key
  `agent_system_prompt`); blank falls back to `DEFAULT_AGENT_SYSTEM_PROMPT`.
  That default's substantive instruction is **collection-first retrieval**: walk
  `list_collections` → `find_papers(collection_id)` → narrow (`query`, `tag`,
  years, `venue`, `min_citations`, sorting), and treat a whole-library keyword
  `find_papers` as the last resort. Left to itself a model reaches for the
  keyword sweep, which matches titles and ignores the structure the user built
  by hand. `find_papers`'s `content` argument is the keyword full-text search
  for questions about what is *inside* papers. The prompt also tells the model
  that `find_papers` omits abstracts unless it passes `abstract_detail: "full"`
  (`tools::AbstractDetail`: `"full"` or none — the default, and what any other
  value means), so whether abstracts come back is the model's call. Snippets
  are found with `search_snippets`, a plain substring match.
  `agent_system_prompt` is shared with the keepalive —
  the two must send byte-identical system messages or the warmed prefix is not
  the one the next question sends.
  Answer depth is a separate app-store setting, `agent_response_style`, exposed
  as `responseStyle` by the agent settings commands: `concise` (精炼, the default
  for new and old settings), `standard` (标准), or `detailed` (详解). Shared rules
  in `src-tauri/src/prompts/response_style.txt` plus the selected
  `response_style_<style>.txt` are appended to both default and custom agent
  instructions, and to every tool-free fallback. Explicit requests in the user's
  question for more or less detail take precedence. The advanced prompt editor
  shows only task/tool instructions, so editing them does not freeze a style.
  The prompt is snapshotted once per answer and reused by the keepalive. Saving a
  different style or task prompt stops the old keepalive; an answer that finishes
  after its style changed cannot re-arm its obsolete prefix.
- The loop is bounded by `MAX_AGENT_ROUNDS` (500); on hitting it the model gets
  one final tool-less turn to answer with what it has.
- **Tool output is budgeted in tokens, from the model's window.**
  `ContextBudget::for_model` (`copilot.rs`) reads the model's `context_length`
  (`chat_context::ASSUMED_CONTEXT_TOKENS` = 256k when unset) and derives two caps: one result
  may be `tokens / 4` (`single_result`, floor `MIN_RESULT_TOKENS` = 2 000), all
  results together `tokens / 2` (`transcript`, floor twice that). Tokens are
  estimated per script (`estimate_tokens`: ASCII at four characters to the
  token, anything else at one), so a Chinese result is not under-counted
  fourfold. `truncate_tool_result` cuts an oversized result and appends a note
  telling the model it was cut, so it narrows or pages with `offset`/`limit`;
  For legacy callers without `manageContext`, `evict_old_tool_results` replaces
  older results past the half-window transcript budget with paired stubs.
  Managed paper/library/canvas chats skip that separate quota: complete evidence
  is retained until actual total context pressure triggers normal compaction.
  Tool-call/result pairs are never orphaned.
- A failing tool is fed back as an error string rather than aborting, so the
  model can correct a bad slug or section name on the next round.
- **Chat context management.** `chat_context.rs` measures system/pins,
  schemas and the active message surface. Pressure uses the latest individual
  provider prompt sample plus an estimated surface delta, never cumulative
  billing totals. Before its first response the agent loop has no sample of
  its own, so the three managed chats pass the usage `prepare_library_chat_context`
  just returned as `previousUsage` on `chat_with_library`;
  `chat_context::carried_sample` reuses that calibration only for the same
  provider/model/window, system fingerprint and tool route (otherwise raw
  estimates), so the first round cannot compact history prepare kept.
  The composer `ContextMeter.vue` shows the used percentage in
  both its label and ring fill;
  hover/focus reveals token counts and breakdown; clicking the ring (or Enter /
  Space while focused) starts manual compaction when idle and useful. The
  read-only tooltip has no explanatory footer or separate action button; output
  reservations and automatic thresholds stay internal. Unknown model capacity is labelled as an
  assumed 256k; media and breakdown figures are estimates. Like DeepSeek Harness,
  pressure defaults to 80% with a balanced recent tail of 16% (small-window
  reservations scale down). `prepare_library_chat_context` supports inspection,
  manual and pre-send automatic compaction without starting external MCP servers.
  The live loop also compacts at request boundaries using its complete schemas,
  including closed earlier steps of one long turn, and retries one explicit HTTP
  context rejection only after a useful reduction. Summary calls cannot run
  tools/search and their usage has source `context-compaction`. Failed, empty,
  incomplete, oversized, nonshrinking or cancelled summaries do not replace
  context. Original chat messages remain intact; an optional conversation
  `contextCheckpoint` stores the reduced native history and its covered UI
  message/fingerprint. Reloads reuse it; edits, deletions, variant changes and
  regeneration before its boundary reject stale checkpoints. Stop/Steer queues,
  deletion, library switches and unmount apply to compaction too. Native tool
  pairings and required reasoning survive retained checkpoints; a successful
  in-loop checkpoint is also the exact prefix used by cache keepalive. Only
  `LibraryChat.vue`, paper `AiTab.vue` (sidebar and standalone) and
  `CanvasChatTab.vue` opt into `manageContext`. Preparation includes the same
  paper card and canvas tool availability as the live request; the current-page
  hint is counted without mutating the returned history. Paper and canvas
  conversations keep `contextStates` per provider/model. Checkpoint fingerprints
  cover the chosen answer branches and persisted tool payloads, so edits,
  regeneration and model/variant changes cannot reuse an unrelated summary.
  Paper usage travels in bounded live patches; checkpoints travel in snapshots
  and durable saves. Manual paper compaction uses a `contextOnly` stream owner
  so mirrors join/stop it and queues wait for cancellation. The `contextTask`
  marker lets durable saves repair a missed completion event without restoring
  a stale operation on app launch. Paper/canvas prepare, chat and save commands
  validate `expectedRoot`. No vector store is involved.
- **Complete evidence across turns and reloads.** Shared `utils/agentHistory.ts`
  replays all completed native tool-call/result pairs before each chosen answer.
  Paper/library persistence keeps complete tool text, without per-step/per-answer
  storage clipping; legacy incomplete results carry a warning to reread missing
  source. Canvas also stores/replays tool arguments/results. Saved figure/page
  images are restored as labelled image parts after the paired tool results,
  with conversation-scoped `argus-chat-image:` references. `chat_images.rs`
  resolves these into PNG data URLs only in outgoing requests (agent, plain,
  compaction and keepalive), off the async runtime. Native checkpoints retain
  references rather than base64. New live page images use the same references
  within the loop. Reads reuse the existing chat-image path, symlink, file-size
  and PNG guards. Missing images and models without vision get explicit text
  notices instead of invented pixels or provider-invalid URLs. References and
  exact text are stable across window sync/save/reload and included in checkpoint
  fingerprints. These changes do not backfill missing old tool payloads or
  automatically read paper sections the model never fetched.
- **Chat document attachments stay local.** Paper AI (sidebar/standalone) and
  library chat use `utils/attachments.ts`'s internal `local_pdf` and
  `local_document` parts. `chat_attachments.rs` stages immutable originals
  before context measurement, preserving PDFs under `.argus/chat-pdfs/` and
  Office/JSON/CSV/TSV originals under `.argus/chat-documents/`. Its app-only readers
  are scoped to exact attachment references in the current answer's history;
  no tool accepts a path or imports documents into the paper library.
  `read_pdf_attachment` supports Unicode-paged text and 1–4 PDF page images
  through the existing evidence pipeline; text-only models get text mode only.
  `read_word_attachment` reads `.docx` paragraphs/tables and related notes, or
  Word 97–2003 `.doc` current piece-table text. `read_powerpoint_attachment`
  reads `.pptx` slides in relationship order with notes/cached chart data, or
  PowerPoint 97–2003 `.ppt` via the latest UserEdit/persist directory and live
  slide list. Legacy PPT notes are associated by slide id; never scan dead
  records or infer slide order from file offsets. `read_excel_attachment`
  supports `.xlsx`, Excel 97–2003 `.xls`, CSV and TSV, with exact addresses,
  sheet/range selection, Unicode text paging, formulas and saved caches.
  Formulas are never recalculated; missing/stale caches remain explicit.
  CSV/TSV preserve literal strings (including leading zeros and formula-looking
  fields), quoted delimiters/newlines and UTF-8/BOM, UTF-16 or GB18030 text.
  `read_json_attachment` (`json_documents.rs`) reads `.json` through RFC 6901
  pointers, with paged object/array structure or Unicode slices of exact source
  values. Its bounded RawValue parsing retains large integers/decimals and
  original escapes rather than materializing them as floating-point values.
  Pointer lookups reject duplicate keys, invalid escapes and ambiguous indices;
  structure pages preserve source order. JSON is validated before local staging,
  with 64 MiB and 128-level nesting limits. File paths/URLs/commands in data are
  never followed or executed. JSON previews display the source as plain text.
  Modern Office parsing uses bounded ZIP/XML without extraction or external
  relationship fetches. Legacy CFB streams are bounded; XLS dense allocations
  are screened before Calamine parsing. No Office app, macro, program or link
  runs. These readers do not reproduce Office layouts, pictures or animations.
  `OfficeAttachmentPreview.vue` uses root-checked app-only
  `read_office_attachment_preview`; Excel previews switch sheets and page rows
  and columns. Library changes close previews and discard late results.
  Original UI attachments remain portable in conversation JSON; checkpoints
  retain exact id/filename/format references after compaction. Legacy inline
  `file` parts migrate locally. Agent/plain/compaction/keepalive requests send
  only filename/id/tool notices and tool results, never original document bytes
  or provider file blocks. Models without tools receive an explicit limitation.
  The old OpenRouter inline-PDF path is removed; DeepSeek image file-id
  references remain separate. Each document is capped at 64 MiB.
  Regressions: Rust `chat_attachments`, `office_documents`, `chat_context`,
  `copilot`, `llm` and `mcp`; `scripts/test-pdf-attachments.mjs`,
  `scripts/test-office-attachments.mjs`, `scripts/test-json-csv-attachments.mjs`
  and the chat-history/queue regressions.
- **Usage is summed, not emitted per round.** `stream_with_tools` returns a
  `TurnUsage` instead of emitting one; the loop folds them and calls
  `llm::emit_usage` once at the end. Emitting per round both showed a cost strip
  during the first tool call and reported only that round's figures.
  The shared `ChatRunStats.vue` in the paper AI standalone and library chat
  composer toolbars reads a separate cumulative `-run-usage` channel. A
  conversation's `usageRuns` ledger
  replaces samples by request id and retains regeneration/deletion spend; each
  compaction batch has its own id and `-compaction-usage` sample. Model-call
  duration excludes tool execution; cache rates are weighted by input and hidden
  when any input sample lacks cache reporting. Paper live patches carry only the
  current requests' accounting, with full ledgers in saved snapshots. Narrow
  toolbars hide secondary statistics as space narrows instead of wrapping them.
  Their final statistic before the context ring is cumulative conversation cost
  in CNY: provider-reported USD bills take priority, otherwise configured prices
  estimate token/cache/peak costs with an approximation marker. Unknown prices
  show an unavailable total, never a misleading zero or partial sum. The ledger
  retains bills and request dates across regeneration/deletion and compaction;
  older visible bills repair only a uniquely matching request for an answer.
  Paper sidebars and canvas chat do not show runtime statistics; their context
  meters remain in the toolbar, independent of cumulative billing totals.
  Draft estimates include media and update the composition rows. Idle usage
  calibration requires a matching system-content fingerprint, so same-size prompt
  edits and legacy uncalibrated records are remeasured.
- Progress is emitted on `{event_name}-agent`, phases `servers` / `thinking` /
  `tool` / `result` / `evicted` / `answering` / `limit`, plus `fallback` from the
  fallback path.

**Images in answers.** The app-only `send_paper_image` tool (`mcp/paper_images.rs`)
renders one PDF page or a crop into the current answer. It takes a paper slug,
a 1-based PDF page index, optional `crop: {x, y, width, height}` in 0–1 fractions
of the displayed page (top-left origin), optional caption, and 72–300 DPI
(default 150). In-app `view_paper_page` full-page images carry a labelled 0–1
coordinate grid; its optional `crop` previews exactly one page with clean pixels.
A cropped send must match a successful preview from an **earlier** tool round
in the current answer, so batching preview + send cannot bypass inspection.
Text-only models are offered full-page sends only. Each image fed back to a
vision model is labelled with its slug, PDF page index and full-page/crop status;
printed page labels and figure numbers are never PDF indices. It is part of
the answer, so it does not ask for note/canvas write confirmation, and it is
not exposed by the external read-only MCP server. Both tools return images via
the existing `result` event; base64 stays out of the textual tool transcript.
Images are immutable PNG files in `chats/<conversation-stem>/` (also used for
paper AI and canvas conversations). Answer steps retain filenames and source/crop metadata;
the frontend drops live `dataUrl` values before saving JSON. A successful send
returns `![](argus-image://<file>)`, which the model places on its own line beside
the relevant explanation. `ChatAnswerBody.vue` + `utils/chatImageContent.ts`
resolve only images actually sent in that answer (never arbitrary paths), keep
references inside code fences as text, and retain unreferenced/legacy images at
the end when streaming finishes. `ChatPageImage.vue` reloads via
`read_chat_image`. Saving failures are tool errors rather than successful sends.

Enlarged chat images share `ImagePreviewActions.vue` in paper AI, library chat
and canvas chat. Its copy button uses `utils/copyImage.ts` at the image's natural
resolution: native Tauri RGBA clipboard writes (with `allow-write-image`) release
their image resource on success/failure; browser writes pass a promised PNG to
`ClipboardItem` before awaiting decoding, preserving WebKit's click gesture.
Copy feedback and retry stay in the preview; paper AI retains its panel-scoped
overlay. `scripts/test-image-preview-copy.mjs` checks real overlay templates,
original pixels/dimensions, busy/failure/retry, browser PNGs and narrow layouts
with clipboard mocks, without touching the system clipboard.

**Model-controlled image layouts.** Models arrange figures with image-only GFM
tables: the first row already contains images, followed by the usual Markdown
separator, then any further image rows. Dimensions mean rows × columns (1×2 =
side by side; 2×2 = four panels), with 1–4 columns / at most 8 cells per grid.
`IMAGE_LAYOUT_GUIDANCE` is shared by chat image tools/results, text-only sends
and note tools. `chatImageContent.ts` resolves only successful sent references
from that answer, preserving blank cells and refusing mixed/malformed tables,
unknown files and fenced examples. `ChatAnswerBody.vue` renders equal-width
cells with contained previews; every original still opens/copies independently.
Notes use the same tables with `argus-note-image://id` markers; saved Markdown
retains its grid and portable assets. `renderMarkdown.ts` styles image-only
tables without turning the first image row into labels; Vditor keeps image
columns within the note, including after editing. No separate layout state or
image collage is stored. Regressions: `test-chat-images.mjs`,
`test-image-grid-browser.mjs`, `test-note-images-browser.mjs` and Rust
`mcp::note_images` cover dimensions/order, mixed aspect ratios, reload, Markdown
round trips, narrow layouts and per-image enlarge/copy.

**PDF images in notes.** App-only `create_paper_note` and `update_paper_note`
accept up to eight `images: [{id, slug?, page, crop?, dpi?}]`. The source slug
defaults to the note's paper; another library paper is allowed. In the complete
Markdown body, `![caption](argus-note-image://id)` places each image beside its
explanation. Crops use the same earlier-round exact preview/vision check as
`send_paper_image`; non-vision models can embed full pages only. `mcp/note_images.rs`
renders clean PNGs before approval and holds the exact pixels in `PendingWrite`.
The confirmation card resolves pending pixels through `NoteWriteBody.vue` and
existing assets through `noteAssets.ts`, using transient blob URLs. Only after
approval do notes and images commit under the paper's notes lock, with paper
identity, source PDF revision and existing-note snapshot checks. New immutable
files live in the destination paper's `notes/assets/`; Markdown contains only
portable `assets/ai-<uuid>.png` links, independent of conversation files. Refusal
does not save images; failed note commits remove only newly created assets,
never shared files. Existing image links survive updates and Recently Deleted.
External MCP remains read-only. Regressions: Rust `mcp::note_images`, the agent
schema/vision tests, and `scripts/test-note-images-browser.mjs` (real approval,
Markdown, asset resolver and Vditor with a local mocked library).

**App-only PDF marking.** `create_paper_highlights` and `create_paper_annotations`
are declared in `mcp/agent.rs`, parsed in `mcp/app_tools.rs`, and executed only
through the existing write-confirmation handshake. Their descriptions and the
default prompt forbid proactive use: the user must explicitly request marking
or annotations. A batch has 1–30 passages with 1-based PDF page indices;
annotations require a `note`, and the highlight tool cannot attach comments.
The app's `view_paper_page` returns `annotation_targets` from the same PDFium
text/geometry used for marking (the reading text uses another extractor).
Prefer an `anchor` ID and optional inclusive `end_anchor` for consecutive source
lines, omitting `text` to preserve exact formula glyphs. Optional `text` narrows
the selected range and must match uniquely within it; the legacy text-only path
still requires a unique original excerpt. `mcp/passage_anchors.rs` binds IDs to
page text and geometry; stale/forged/wrong-page IDs, reversed/oversized ranges,
conflicting quotes and unreliable geometry fail without guessing. Selectors are
resolved to canonical text/rectangles before preview; the UI sees no selectors.
Unavailable targets are reported without breaking page images. The provider's
`page_image_summary` retains target IDs and diagnostics while removing base64.
Batch validation reports every failed 1-based passage index, requested PDF page,
and quote preview, plus valid indices to retain. Exact matches on adjacent PDF
pages provide correction hints only; marks never move pages automatically.
A failed batch saves nothing. Both tools accept a batch `color` and per-passage
overrides: yellow, green, blue, pink, orange, purple (the reader palette), red
(`#FF0000`, also 红色), or #RRGGBB. Omission defaults to yellow.
`WriteConfirmCard` lets the user adjust every passage's palette/custom color
before approving; `resolve_agent_write` binds the color list to that request's
passage count and validates it, then `PendingWrite::apply_passage_colors` applies
only those colors. Paper identity, text, note, page and geometry stay frozen.
PDFium locates unique text and supplies glyph boxes on its existing thread;
`render::pdf_page_units` supplies UserUnit, which PDFium's coordinates ignore.
Missing/ambiguous text and changed source files fail without writing. Append
under the highlights lock, preserve user edits/tombstones, and reuse identical
records on retry. `paper-highlights-added` carries root/slug/records to the open
reader; merge them without replacing unsaved local edits. Only ids/pages/colors reach
the model's result transcript. External MCP remains read-only.

**Changing existing marks.** Two more app-only tools go through the same
handshake. `update_paper_highlights` takes `{slug, changes: [{id, color?,
style?, note?}]}` (1–30, at least one field each; an omitted field stays, `note`
replaces the whole text and `""` clears it). `remove_paper_highlights` takes
`{slug, ids}` and retracts only marks the agent created and nobody edited since.
Ids are `get_highlights` ids; any member id names its whole selection, and a
cross-page highlight (`highlight_groups`) is one entry whose records all change
with one shared stamp, the group's line-break choice kept, like the reader's own
group edits. Text, page and geometry never change. Provenance: records the
creation tools write carry `agent: {revision}` equal to their edit time
(`updated_at`, else `created_at`); `MarkOrigin` reports `ai` while every member
still matches, `ai_user_edited` once a user edit stamps a newer time, else
`user`. `get_highlights` (in-app and external) exposes it as `origin`. An agent
update re-stamps `revision` only on an `ai` mark, so a user's mark never becomes
removable. The field is optional and older builds ignore it; their next whole-file
save drops it and the marks count as the user's (fail-safe). Validation reports
every failed entry, refuses no-ops and duplicate selections, and refuses removal
of `user`/`ai_user_edited` marks. Preview (`WritePreview.changes`) shows each
mark's origin, before and (for updates) after; the card lists changed color,
style and note, lets the user pick each update's new color (`color_choice_count`
binds the list; retractions take none) and says when a reverted color leaves a
mark unchanged. Execution (`paper::change_highlights`) holds the highlights lock,
requires every member exactly as previewed (and still `ai` for removal), stamps
`stamp_after` — `toISOString` form, later than every member — and writes through
the normal merge: tombstones for retractions, so deletes propagate across synced
copies. `paper-highlights-changed` carries root/slug/records/tombstones;
`reader.mergeAgentHighlights` (shared with `paper-highlights-added`) keeps newer
local edits and pending deletions, and a retraction loses only to a local edit
made after it. The model sees only ids/pages/new values. Coverage:
`mcp::app_tools::tests`, `mcp::agent::tests`, `highlight_groups::tests`,
`write_confirm::tests`, `scripts/test-paper-marking.mjs`,
`scripts/test-write-confirm.mjs`.

**Duplicate imports.** Local PDFs, ebooks and URL imports let the user keep an
independent copy or skip it; an accepted URL duplicate retries with `force` and
does not ask again during metadata enrichment. Each copy has its own UUID and
library-wide unique slug. `paper::reserve_paper_dir` reserves directories under
a library namespace lock and checks papers inside collections too;
`metadata::rename_folder` uses the same lock/namespace. Never reuse another
copy's folder or identity because its title, DOI or arXiv ID matches. Notes,
highlights, reading state, chats, search/vector identity and collection
membership continue to belong to that exact slug/UUID.
`arxiv::find_duplicate` is an import advisory: exact DOI/arXiv identifiers take
priority, and an equal normalized title prompts regardless of authors. It
excludes the incoming slug and includes papers inside collections; its frontend
payload names the original `existingSlug`. This is separate from the stricter
recommendation `in_library` lookup. Local PDFs/ebooks, URL imports and the arXiv
inbox await `utils/duplicateImport.ts`, which uses the native dialog module API
with 保留副本 / 跳过导入. Do not use `window.confirm`: the installed dialog
plugin replaces it with an asynchronous legacy shim that calls a removed
command; testing it as a boolean skips the user's decision. A dialog failure
does not approve a known duplicate. Cleanup failure stays an error and must
not report that the new copy was removed.

**Batch imports and book metadata.** `stores/import.ts` registers every dropped
file before starting work. One shared pool bounds local copy/ebook parsing to
two tasks across overlapping drops; a separate two-worker metadata queue does
not wait for duplicate decisions, full-book extraction/OCR or serial scholarly
enrichment. All local file persistence (including classification) runs on the
blocking pool. Failed persistence/assignment rolls back only its reserved UUID;
queued commands carry `expectedRoot` and stop after a library switch. Collection
moves share the paper namespace lock with reservations/renames. List refreshes
are coalesced, and `ImportQueue.vue` retains per-file completion, skips, errors
and nonfatal metadata/fulltext warnings with stable job ids.
Duplicate lookup/choice/cleanup is ordered separately. Lookup excludes undecided
copies from that window, so same-batch copies cannot name one another as the
original and all get discarded. Native dialogs are serialized and show the
incoming filename. Skipping invokes the existing delete path; related-link
cleanup reuses paths from one traversal and runs off the async runtime.

`metadata::identify_document` serves automatic and manual recognition. It sends
five opening PDF page images plus bounded page text to a vision-capable model;
uncertain/missing titles request ten pages once, never an unbounded scan. Text-only
models receive page text. EPUB and other reflowable books use their cover resources
and the first five/ten spine sections, since they have no fixed PDF pages.
`metadata_evidence.rs` labels actual page/section coverage and rendering failures;
images are transient request data, bounded to a 1600-pixel edge and a byte budget.
No full-book OCR is required before identification. Book/title/copyright evidence
takes priority over filename hints, series/catalog entries and cited works. A
confirmed book keeps its own year/publisher and skips scholarly title/citation/
reference enrichment; uncertain results retain the saved name and show a warning.
Automatic fallback disables loose title searches. The prior two built-in metadata
prompts migrate by exact identity; custom prompts remain. Filename truncation is
UTF-8-byte bounded, so long Chinese names fit filesystem component limits.
Regressions: `scripts/test-duplicate-import.mjs`,
`scripts/test-import-batch-browser.mjs`, Rust `local_import_tests`,
`metadata_evidence::tests`, metadata identity tests and `duplicate_import_tests`.

**Prompt-cache keepalive (`cache_keepalive.rs`).** An agent turn sends a large
prefix (the system prompt, every tool schema — external servers' too — and the
conversation), and providers with automatic prefix caching bill a repeat of it
at roughly a tenth of the normal rate — but only while the entry is warm;
DeepSeek's expires after ~10 minutes idle. After each agent answer, `chat_with_library_agent` arms a loop that
re-sends the same prefix every 5 minutes with `max_tokens: 1`.

- The warmed prefix is *not* the loop's internal transcript. It is what the next
  question will send: system + the paper-card/pins block + the clean
  canonical history (including replayed prior tool evidence and restored image
  pixels) + the answer just given. An in-loop checkpoint supplies its exact
  retained transcript. The volatile memory frame is excluded. The `tools` array is snapshotted verbatim from the turn
  (external servers included) for the same reason —
  `agent_tool_defs(bridge, vision, canvas_edit)` is shared, and the
  loop and the keepalive must pass it identical flags or they warm a different
  tools block.
- Gated by `is_worthwhile`: DeepSeek always (documented caching, and turn 1 has
  no hit to observe yet), everyone else only once a turn has actually reported
  `cache_hit_tokens > 0`. Against a provider with no cache the ping would be a
  full-price re-read every 5 minutes to save nothing.
- Stops on any of: the `library-chat` window being gone (checked before every
  ping, so a window torn down without front-end cleanup still ends it), an hour
  since the last question, or two consecutive failures.
- Recorded in the usage ledger under source `cache-keepalive`, so this
  background spend is visible rather than folded into the user's own turns.
- User-switchable in 设置 → AI 随航 → Agent 与工具 →「保持上下文缓存」
  (`agent_keep_cache_warm`, default on).
- Status reaches the chat window on the `cache-keepalive` event (`{active, model,
  pings, stopsAtMs, intervalSeconds}` / `{active: false, reason}`), which drives
  the breathing dot on the 工具设置 button under the composer (and its
  counterpart in the conversation list). The status carries a `conversationId` the backend treats as opaque, so
  the indicator lands on the one conversation whose prefix is actually held. `disarm` is silent — `arm` calls it to
  replace its predecessor, and announcing there would blink the badge between
  every question; explicit stops go through `disarm_and_announce`.
  Generating conversations pulse green; an idle conversation whose cache is held
  warm pulses blue. A conversation with any pending write approval breathes
  orange (`--status-awaiting-approval`), taking precedence over green; approving,
  rejecting, timing out or stopping clears it only when no approvals remain.
  Library chat binds requests to their original conversation. Paper AI derives
  local waiting state from pending requests and carries only the transient
  `PaperAiStreamInfo.awaitingApproval` flag to mirrors, including late joins;
  approval controls remain with the owning window and the flag is never saved
  in conversation history. Shared generating/cache tokens remain
  `--status-generating` / `--status-cache-warm`.
  Approvals are shown only in their own conversation (`utils/writeApprovals.ts`).
  A request that arrives for a conversation inside a folded branch unfolds it,
  so the orange row is visible. The paper AI sidebar's history lists only the
  current paper, so a request from another paper's answer shows a notice above
  the composer naming that paper; its button opens the paper (`argus-open-paper`)
  and selects the waiting conversation. Canvas chat draws a canvas edit only while
  its card is the one on screen (another conversation takes it down; returning
  redraws it; a queued second edit is drawn once the first is answered).
  `CanvasPanel`'s request watcher is `flush: 'sync'` so an answered edit's
  apply/discard is never coalesced away by the next edit's preview.
  Both paper AI history lists track live stream owners rather than their saved snapshots.

**External MCP servers (`mcp/client.rs`).** Users can point agent mode at other
MCP servers, which Argus launches as stdio subprocesses exactly the way Claude
Desktop launches Argus. Configuration lives in the app-data store
(`mcp_external_servers`, `agent_max_rounds`) and is edited in 设置 → AI 随航 →
Agent 与工具.

- Connections last one answer. Holding them open would leave node processes
  running for a chat window the user stopped using.
- Tools reach the model as `prefix__tool`, sanitized to `[A-Za-z0-9_-]{1,64}` by
  `namespaced`. A name the provider rejects fails the *whole* request, and the
  prefix is also what stops an external `find_papers` from shadowing ours.
- A server that fails to start is reported in the answer's trail, not swallowed;
  the other servers still load.
- The child gets a widened `PATH` (`augmented_path`): an app launched from the
  Dock inherits only `/usr/bin:/bin:/usr/sbin:/sbin`, so `npx`/`uvx`/`bunx` —
  which is how nearly every MCP server ships — would simply not be found.
- The round-trip is covered by an `#[ignore]`d test that probes Argus's own
  stdio server: `cargo test live_probe -- --ignored`.

When a client silently shows no tools, `claude --debug-file <path> -p hi` prints
the actual validation errors with the offending tool index. Claude Desktop's own
logs report only a bare `result` and reveal nothing.

**Exa web tools (`exa.rs`).** App-only `web_search` and `web_fetch` join the
shared paper/library/canvas agent loop when Exa is enabled and has a key in the
answer's library. 设置 → 常规 owns the Exa card. Enabling the tools is not web
permission: the user must explicitly request web search/page reading for the
current task, or the model must ask and wait for approval before calling either
tool. Vague research/freshness requests, pasted URLs alone and missing library
evidence do not authorize a call. `exa::USER_PERMISSION_RULES` is appended to
every configured agent prompt (including custom prompts) and both tool
descriptions; the loop, context preparation and keepalive use the same prefix.
The enabled flag lives in `.argus/exa.json`; the key uses the existing AES-GCM key store
under `__exa__`, never the settings JSON, tool schema or model transcript.
`exa_get_settings` returns status only; `exa_save_settings` checks `expectedRoot`.
Search calls Exa `/search` for bounded highlights; fetch calls `/contents` for
text, with Unicode offsets and optional `maxAgeHours` (never deprecated
`livecrawl`). A four-page answer-local cache avoids repeated fetch charges for
pagination and disappears when the answer ends. Exa requests use a fixed HTTPS
host, refuse redirects, cap response bytes and are cancellable while waiting for
headers/body. Errors and per-page extraction failures are explicit. Both the
loop and keepalive receive the same snapshotted tool availability; saving Exa
settings disarms an obsolete prefix. Results use the existing tool trail and
its persistence caps; web text is untrusted evidence. External stdio MCP does
not expose these tools or read the key. `cargo test --lib exa::tests` covers
credentials, schemas, validation, HTTP payloads, pagination and cancellation;
`node --test scripts/test-exa-settings.mjs` covers the settings card with local
desktop mocks and Playwright.

### SoCLaaS (`soclaas.rs`)

NUS's gateway uses OpenAI-compatible Chat Completions and Embeddings at
`https://soclaas-api.comp.nus.edu.sg/v1`. Detect it by kind, host or provider
name so existing generic configurations work. Use only the public model ids
returned for that API key; `soclaas.display_name` / `description` supply display
metadata, and context-length aliases (including `max_context_length`) are recognized.
Do not substitute private upstream ids or add a hardcoded model catalogue.
`reasoning.supported_efforts` is persisted as optional `AiModel.reasoning_efforts`:
missing means not yet discovered; an empty array means no adjustable reasoning.
All chat paths use only declared effort values, with no per-alias rules. Exact
choices win; incompatible saved choices use the nearest declared level (ties
upward). Off uses `none` only when declared, otherwise the lowest valid level;
unknown/no-control models omit reasoning parameters. Paper/sidebar/standalone
and library controls show actual effort values and explain the lowest-level
fallback. Provider-specific levels persist across windows; other providers
still receive their own low/medium/high mapping. `utils/reasoning.ts` mirrors
the backend resolver. The catalogue also supplies nested capabilities and input
modalities, and microdollars per million tokens convert to USD per million by
dividing by 1,000,000. Billed audio transcription is not free or a chat model.
The background catalogue/price refresh includes SoCLaaS, updates saved efforts
and context windows along with USD prices, and preserves user labels, capability
edits and CNY prices. Confirming a fetched catalogue refreshes existing models'
metadata too. An explicit HTTP 400 effort-validation refusal listing accepted
values may be repaired once, before consuming a stream or client tool, including
probes and one-shot jobs. Other errors and providers do not retry.
Gateway string errors (`{"error":"message"}`), including SSE and HTTP 200
error bodies, fail visibly rather than ending with an empty successful answer.
The NUS Computing favicon is bundled locally for provider and model rows.
Backend coverage lives in `soclaas::tests` and `llm::soclaas_request_tests`;
`node --test scripts/test-soclaas.mjs` checks branding, presets, effort resolution
and persistence; `scripts/test-soclaas-browser.mjs` checks all three real chat
surfaces with local desktop/provider mocks.

### arXiv batch analysis (`arxiv.rs`)

**Agent recommendation tools.** `mcp/arxiv_tools.rs` adds an app-only suite to
the shared agent loop used by library Q&A, paper AI (sidebar and standalone)
and canvas Q&A. Keep five distinct entries, without single/batch or text/image
aliases: `list_arxiv_recommendations` (view `papers` / `tags`, with filtered
counts, compact cards or `detail: "ids"`), `get_arxiv_recommendations`
(1–50 IDs, even for one paper; `fields` selects `abstract`, `analysis` and/or
`metadata`, default abstract only), `read_arxiv_paper` (format `text` / `image`),
`import_arxiv_papers` and `delete_arxiv_recommendations`. Unavailable selected
IDs are returned in `missing_ids`; requested content is never accompanied by
unrequested abstracts/analysis/metadata. Reads include only
analysed, retained inbox papers outside the library, respecting the filter
threshold and user-restored `kept` papers. They never re-run filtering or search
the vector store. Discover tags only when needed, narrow the list, select IDs,
then fetch only missing content. The list never returns abstracts. PDF text has
Unicode character offsets; optional `pages` selects 1–4 PDF indices, required
for images. The shared model/keepalive tool builder removes image mode from
text-only models, and the dispatcher refuses invented image calls before reading
or downloading a PDF. Recommendation IDs (bioRxiv
DOIs included) are not library slugs.

PDF reads use `arxiv_pdf_cache.rs`, a persistent seven-day download cache in
the application cache directory's `arxiv-pdfs/` (64 MiB per PDF). Successful
download time is recorded; reads never extend the seven-day deadline. Text and
image reads reuse downloads across answers/windows/restarts, keyed by library,
source, recommendation ID, PDF URL and version. Per-key async locks avoid
duplicate concurrent downloads. UUID PDF/JSON pairs contain no model-provided
paths; active leases protect files while extraction/rendering/import copying
runs. Cleanup checks on cache reads, immediately at app startup and every
15 minutes while running, across all libraries even when none is open. Expired
files from time spent with the app closed are cleaned on the next launch.
Owned orphan/partial downloads and damaged records also expire, while unknown
files and imported library papers are never cleanup targets. Imports copy the
cached PDF into the library, then discard the cache copy (after active readers
finish). Downloads stay on arXiv/bioRxiv hosts, including redirects. Both writes take
1–20 exact IDs and go through `PendingWrite::Arxiv` and the existing approval
card in both chat hosts. Preview captures paper identities, titles and duplicate
policy; execute uses those same records. Imports reuse the normal staging
pipeline, skip duplicates unless independent copies were explicitly reviewed,
and report per-paper outcomes. Deletes affect only the inbox and validate all
targets/day files under the inbox lock before changing anything. Changed/missing
targets fail without deleting; cancellation prevents subsequent imports.
`arxiv-new-recommendations` with `root` / `inboxChanged` refreshes open inboxes;
the store discards stale refreshes. The external stdio MCP surface stays read-only
and does not expose this suite. Coverage: `mcp::arxiv_tools::tests`, the agent/
copilot schema and vision tests, `arxiv_pdf_cache::tests`, `test-write-confirm.mjs` and
`test-arxiv-staging.mjs`.

**Library staging.** Adding a recommendation to the library goes directly into
the virtual **arXiv Papers** (`arxiv`) sidebar view below All Papers, without a
collection picker. `collections.arxivPapers` selects `arxiv` / `biorxiv` imports
with no assignment to an existing collection; it is not a collection itself.
The normal paper-list drag (including multi-selection) assigns and moves the
paper into a user collection, removing it from staging immediately. Source
metadata and persisted assignments restore the same view after reopening.

"AI 分析全部" (`start_analysis`) claims every `pending` *and* `failed` paper
(pending first; a stale `analyzing` counts as pending), runs them through a
worker pool, and puts anything it did not finish back to the status it had.
Built for subscription plans that throttle hard — MiniMax's Token Plan answers
`529 … 整点高峰 … (2064)` around the top of the hour:

- Errors are sorted by `llm::classify_error` into Transient (pause the whole
  batch, 10 s doubling to 5 min, halve concurrency, re-queue the paper a few
  places down), Fatal (bad key, no balance, used-up plan window such as
  MiniMax `2056`: stop at once) and Request (this paper only: `failed`, with
  the reason in `analysis_error`). The batch also stops after 12 minutes with
  no answer or 12 request failures in a row.
- **Throttles never fail a paper.** `llm::is_throttle` (429 / 503 / 529,
  MiniMax `1002` `1041` `2045` `2062` `2064`, rate-limit wording) marks the
  transient errors that only say "slow down"; they never count towards a
  paper's `max_attempts` — only timeouts and 5xx do. Throttling that never lets
  up is left to the stall limit, which reverts rather than fails.
- **MiniMax is paced before it throttles** (`minimax::batch_pacing`): a Token
  Plan key (`sk-cp-…`) keeps at most `PLAN_MAX_IN_FLIGHT` = 3 requests in
  flight (the plan FAQ: about 3–4 agents on Plus, 4–5 on Max, 6–7 on Ultra at
  peak hours; measured, a batch at 4 plus one more request was throttled
  off-peak, so 3 leaves room for the user's chats), and every MiniMax key spaces request starts
  (`BatchTuning::min_interval`) to 75% of the model's published RPM — 200 for
  M3, 500 for the M2 line. The `started` event carries the effective
  `concurrency` and a `concurrency_note` when it was capped.
- **`classify_error` reads markers in the message text** — a MiniMax
  `(NNNN)` code, quota wording, the HTTP status as `(429)` / `API error 529`,
  network wording. When changing `friendly_error` or any error string in
  `llm.rs`, keep those markers; `error_class_tests` guards them.
- Results are buffered and written every 2 s under `inbox_lock`, which every
  inbox read-modify-write takes. Day files that cannot be parsed are never
  written or deleted (`read_day_papers_checked`), and only real
  `YYYY-MM-DD.json` names count as day files — `read_state.json` used to be
  deleted as an "empty day".
- A single-paper analysis registers in `single_in_flight` so a bulk run started
  meanwhile skips that paper; a bulk run refuses single analyses.
- `get_arxiv_schedule_status` carries the current pause, the running batch's
  `run_counts` and the last run's outcome, for a window opened after the
  events went out.
- **A paper scored below the threshold leaves the inbox but is not lost.** It
  goes into `inbox/filtered.json` (newest first, capped at `FILTERED_KEEP` =
  500, analysis included — written in the same `inbox_lock` pass that removes
  it), and so does whatever the list's 刷新 button prunes. The 最近过滤 panel
  (`ArxivFilteredPanel.vue`) reads it; `restore_arxiv_filtered` puts a paper
  back as `done` with `kept: true`, which the threshold never removes again.
  Before this a strict model looked broken: MiniMax-M3 scored 0–3 what others
  scored 6–7, answered in about two seconds, and the batch deleted papers
  several a second with nothing on screen saying why. Every per-paper event
  now carries the run's `succeeded` / `filtered` / `failed` so far, shown next
  to the progress bar and in the cancel/stop notices.
- **Replies are parsed leniently** (`parse_analysis_result`): fields are read
  from a raw JSON map, so a list where a string was asked for (or the other
  way round) is converted rather than failing the paper, and a candidate that
  does not parse goes through `repair_json_strings` once — MiniMax writes
  Chinese quotations with bare ASCII `"` inside the value, which failed that
  paper on every retry. Valid JSON is never rewritten. Field names go through
  `canonical_field` (any case or separators, a few aliases, up to two typos:
  MiniMax-M3 writes `relevence_score`), and a reply that still does not parse
  is read field by field by `salvage_fields`, from each name to the next — M3
  also closes a summary with `"…"]`. Between them these two were 40 of 41
  failures in one run. A parse error that remains carries the text around
  where it broke (`excerpt_at`), not just the reply's first 200 characters.

### PDF page rendering

Two engines draw a page, and **a page's bitmap is always derived from its CSS box**: `cssW = round(viewport.width)`, `pxW = round(cssW × devicePixelRatio)`, pdf.js gets the output transform `[pxW/vp.width,0,0,pxH/vp.height,0,0]`, PDFium gets exactly `pxW × pxH` (never a whole-number DPI), and `(scale, dpr)` is the staleness key. Show a bitmap whose size differs from CSS box × dpr and the browser resamples the whole page — that was the blurry-text bug. A PDF whose bytes contain `/Type3` is drawn by PDFium (`render_page_image`, see `render.rs`) because pdf.js renders those glyphs blank; everything else is a pdf.js canvas. The text, highlight, annotation and link layers are pdf.js's in both cases.

*What gets rendered, and when* is decided by the pure module `src/utils/pageRenderPolicy.ts` (unit-testable without a browser); `PdfViewer.vue` carries the plan out. It replaced an IntersectionObserver with a fixed 600 px margin, which had three real problems: a hidden tab (`v-show` → `display:none`) made every page report "out of view" and **wiped the whole tab**, so each switch back re-rendered everything from white; 600 px is less than one page at 189 % so pages started rendering only when about to be seen; and the same threshold evicted, so pages flapped.

- The render zone leans in the direction of travel, includes two whole pages ahead at high zoom, and expands with measured page latency/scroll speed. Prefetches reserve space within the existing 100 MP visible-viewer budget; completed bitmaps remain cached until space is needed, evicting least-recently-viewed pages first. The wider keep zone determines cancellation of unfinished work, rather than immediately evicting completed pages. Pages render by priority (visible, then ahead, then behind) through a queue of two; one urgent visible/pinned page can overtake those slots. Completions replan before pumping, never start an old scroll position's queue. Running tasks are cancelled outside the keep zone, and **a page whose render is in flight is never evicted**. Background tabs still share 64 MP.
- `utils/pdfPageCache.ts` retains expensive rendered pages as lossless PNG blobs in device-local IndexedDB (512 MiB / 400 entries, LRU), independent of the library and its sync. The key includes SHA-256 of the exact original PDF bytes (start hashing before PDF.js transfers them), PDF.js/render-path version, page index and exact bitmap dimensions. Cache hits still build fresh PDF.js text/highlight/link layers; selection and edits must never be baked into cached pixels. Cheap vector pages skip PNG encoding. Storage/encoding runs outside render completion, reads have a 120 ms deadline, and blocked/unavailable databases or corrupt/wrong-sized images fall back to the normal renderer. No original PDF is rewritten. Keep the `(scale,dpr)` freshness checks and exact CSS-box × dpr bitmap dimensions on cache hits too.
- Explicitly zero removed, superseded and cancelled canvas backing stores, including detached canvases; merely removing their DOM nodes can retain large GPU allocations until WebKit GC. Track partially decoded operator lists as well as successful renders, and do not let an asynchronous cleanup reclaim a page a new render has claimed. Regressions: `scripts/test-page-render-policy.mjs` and `scripts/test-pdf-scroll-browser.mjs` (real viewer/worker, synthetic PDFs; optional `ARGUS_TEST_PDF` for a local scanned book).
- A hidden viewer plans nothing and keeps its canvases. On show it restores the scroll position first, then re-checks every mounted page against `(scale, dpr)` (a zoom while hidden leaves a stretched stale bitmap otherwise) and renders only what is missing. A tab that finishes loading while hidden defers `fitWidth` / `restorePosition` until it is shown (`scrollTop` cannot be set on a `display:none` box).
- `renderingPages`, `inflightRenders` and the generation counter keep their meaning; never clear `renderingPages`.
- The custom scroll thumbs keep only their visibility reactive; size and offset are written to the elements directly. Binding them in the template re-rendered the whole viewer (page list included) on every scroll event and pointer move.
- The scroll container's wheel listener is passive. A non-passive one makes WebKit hold the first wheel event of each scroll gesture for the main thread, so scrolling waited on page rendering. On macOS the cancelling ⌘/Ctrl+wheel zoom listener is attached only while ⌘ or Ctrl is held (pinch arrives as gesture events); elsewhere a pinch is ctrl+wheel without a key press, so it stays attached. A ⌘/Ctrl wheel with no key event seen (pressed while another window had focus) zooms and arms it; a plain wheel disarms it, since no keyup comes either. A viewer saves its overview thumbnail only under the library it was shown in. Regression: the wheel case in `scripts/test-pdf-scroll-browser.mjs` reads the real listeners through the DevTools protocol.
- **pdf.js must run on whatever WebKit the Mac has.** A Tauri window is the system WKWebView, so
  two Macs on different macOS/Safari versions run the same build differently. `PdfViewer.vue` and
  `sections.ts` import `pdfjs-dist/legacy/build/pdf.mjs` (and `legacy/web/pdf_viewer.mjs`), never
  the modern build: the modern one calls built-ins such as `Map#getOrInsertComputed` (Safari 26.2+)
  with no polyfill, so `page.render` throws on older WebKit. Neither build polyfills `for await` over
  a `ReadableStream`, which WebKit lacks through Safari 26.5, yet `getTextContent()` uses it: pages
  drew but had no text layer at all, unselectable like a picture (seen on a macOS 26 Mac while
  macOS 27 worked). `main.ts` therefore installs `utils/readableStreamAsyncIterator.ts` in every
  window. When upgrading pdf.js, keep both and rerun
  `node --test scripts/test-readable-stream-iterator.mjs`.
- `PDF_ENABLE_HWA` (next to `getDocument`) makes pdf.js use accelerated canvases: far less main-thread compositing per page, text pixel-identical, vector line art antialiased slightly differently. Set it to `false` for bit-identical output with the old software canvases.
- Both PDF.js document entry points (`PdfViewer.vue` and `sections.ts`) configure
  `wasmUrl` and `iccUrl` alongside fonts/cmaps. JPEG 2000 page images and JBIG2
  masks require the shipped decoders: absent resources make `page.render()`
  resolve with blank images, even when the PDF and its OCR text are intact.
  Keep `wasmUrl` absolute (`new URL(..., window.location.href).href`), so Vite
  does not rewrite the decoder's fallback `import()` into a forbidden source
  import from `public/`. `setup-pdfjs-assets.js` copies `wasm/` (including JS
  fallbacks/licenses) and `iccs/` as well as fonts/cmaps at install, dev and both
  build entries. Do not rely on a previously populated public folder.
  Regression: `scripts/test-pdf-image-codecs.mjs` uses the real viewer options
  and PDF.js worker with a generated JPEG 2000 pattern, checks WASM/JS fallback
  pixels and shipped resource versions; optional `ARGUS_TEST_PDF` checks a local
  scanned PDF's cover/body without modifying or committing that file.
- A visible page must retain selectable text even if PDF.js's font/layout path
  fails. `utils/pdfTextLayer.ts` keeps the normal layer when its text and boxes
  are complete; rejected, hung (1.5 s) or empty layouts recover from the PDF's
  own text/coordinates using DOM measurement, without OCR or external packages.
  The failed task is cancelled and its container detached before recovery, so
  late work cannot duplicate spans. Keep span order/line ends and the geometry
  source used by cross-page filtering. Recovery positions and font sizes track
  `--total-scale-factor` during zoom. Hidden tabs are not judged by zero boxes.
- Page layers have explicit stacking: bitmap 0 (no pointer events), text 1,
  highlights 2 and links 3. PDFium images are not draggable. The page supplies
  PDF.js's `--scale-round-x/y` variables; this custom viewer does not inherit
  them from PDF.js's `.pdfViewer .page` wrapper.
- `reader.persistReadingState(rs, slug)` takes the viewer's own slug: the deactivation watcher runs after `activeSlug` has already changed, so defaulting to it saved a tab's position into the next tab.
- Measured with the real viewer in a WKWebView harness: a tab switch used to cost 33–450 ms of white and 3 renders per switch, now 0 and 0.

### Page furniture in cross-page highlights

Dragging from the foot of one page into the next also selects, in DOM order, the footnotes and page number of the first page, its arXiv margin stamp, the running head of the next and any figure or table set at its top, so the highlight painted the page number yellow and stored "…composition. 2In contrast…". `src/utils/pageFurniture.ts` (pure, no dependencies) labels spans as `pageNumber` / `header` / `footer` / `footnote` / `margin` / `float` from their geometry and text, and `planFurnitureDropReport` applies the policy: **only a selection that really crosses a page boundary loses anything**, and only on the sides that face the break (or, on the outer pages, furniture that sits on the wrong side of the user's own start/end because of DOM order — foot page numbers listed first in ACL/EMNLP PDFs); never a side the user started or ended in, never when it would empty the selection. Floats are the exception to "sides": every figure / table the selection runs through goes, on any of its pages, except the one the user's own start or end lies in. A false positive silently drops text that cannot be recovered, so every rule needs several independent signals and answers "not furniture" when unsure.

**Floats** (`classifyFloats`) are found from their caption: `captionHead` wants a label, a number and a delimiter ("Figure 3:", "Fig. 2.", "TABLE IV" over its title, "Algorithm 1 Training" with the label in its own span, "图 3："), and the block must not continue the paragraph above it. The float's text is then walked outwards inside the caption's column — a figure's labels above it (past the picture's white band only small type within its width), a table's rows on the side that holds cells, an algorithm's numbered steps — and every walk stops at running text, a heading, a numbered display, another caption or furniture. Traps found in the corpus: a wrapfigure's caption runs together with the text beside it (continuation lines must be aligned and no wider); the next column's text is not a "piece" of a caption line; a paragraph can open a column with "Figure 1. At the top level, …" (a caption in the text's size must show its float — labels, rows, a picture band ≥ 2.5 em — or be ≤ 4 lines set off from what follows); pdf.js reports CJK faces as monospace (CJK is never "code"); "Table7.Obviously" / "Figures 4a–4d present" are prose.

`planSelectionFurniture` in `PdfViewer.vue` runs at mouse-up, while the selection exists: `popup.text` / `popup.pages` hold the trimmed selection and `popup.full` the whole one (its text rebuilt from the text layers). Copy plans the live range directly, including keyboard selections and a missed mouse-up; saving a highlight rechecks `popupSource.range` so an initially plain popup can use geometry that has since finished loading. Both paths keep the same text-match fail safe and only handle this viewer's text layers. There is **no toggle** to put the skipped spans back — the user asked for the popup's "已跳过…" button to go (2026-10-04) — so the skipped spans get `.sel-skip` (their `::selection` is transparent) and the page shows what a highlight will take; ⌘C copies the trimmed text (`onCopySelection`); a selection that starts or ends inside furniture of a side, or inside a float, keeps it. A drag released over the previous selection's popup is a new selection, not a click on the popup (`pressInPopup`). Rules for anyone touching it:

- **Geometry comes from pdf.js text content**, not from the DOM: WebKit measures text-layer span widths differently from Chrome, which broke footnote detection in the real WKWebView. `renderPage` keeps `{content, view, rotate}` per rendered page (`pageTextSources`) and `preferContentGeometry` swaps it in when span counts and texts match one to one; the DOM supplies only element identity and line ends.
  Publish that source before the text layer starts rendering, after checking the
  render is still current; selection must not wait for annotation rendering to finish.
- **Fail safe**: the text rebuilt from the spans *without* dropping anything must equal `selection.toString()` **ignoring whitespace**, otherwise nothing is trimmed. Never compare line breaks: the app shell is `user-select: none` with only `.textLayer` opting back in (App.vue), so WebKit's `toString()` puts no line break between two pages ("…composition.\n2In contrast") and an exact comparison failed on every cross-page selection — the feature was a silent no-op in the app for that reason while every harness without App.vue's CSS passed. Every selection across pages therefore takes the rebuilt text (`planSelectionFurniture` → `popup.full`), which also fixes words running together across a page break. Test this path only with App.vue's selection rules applied. Records of one highlight must keep sharing the same trimmed `text` and `created_at` (`highlightGroups` groups on that pair).
- The report (`items`, `counts`) describes only spans that are in the selection (nothing in the popup shows it now; keep it that way for any notice that comes back).
- Both viewers anchor the selection toolbar to the last visible selected text run (`selectionPopupAnchor` in `utils/popupFit.ts`). An unchanged selection keeps its existing position when another non-selectable pane is clicked; a mouse release alone must not move it. PDF also restores the skipped-span tint for that unchanged selection.
- Verified on 6977 pages of 310 PDFs (precision first: no false positive found in the audits; recall roughly 83–95 % depending on the kind). Known misses fail towards the old behaviour. Scanned/OCR pages and `/Rotate` pages are a no-op by design. Floats were audited on the same corpus (7101 pages, ~4100 floats): body text next to a float, tables at body size and every first-page float were checked by hand; simulated cross-page selections (6011 page pairs) drop a float on 1503 of them. Single-page selections are untouched, floats included.

### Citation hover previews

Hovering an internal PDF link for 500 ms shows the bibliography entry it points at, read off the
PDF's own text, in a small `.ref-popup` below the link (above it when there is no room). The
pointer has a 250 ms grace to move onto it; its text is selectable and a 复制 button copies the
whole entry. A press inside pins it (a selection drag may end anywhere; the page's text layers are
unselectable meanwhile, or the drag would run on into them). Releasing the press ends that pin as
well, so a finished selection does not keep it open, and a release outside it closes it. Copying releases that pin before the
clipboard write, so moving away closes it again even after selecting text or while copying is
pending. A press elsewhere, Escape, a click on the link, zoom or switching tabs closes it.
It follows the page on scroll like the other popups.
pdf.js's native `title` tooltip (the link's own text) is removed on hover.

`src/utils/citationPreview.ts` is pure: `findReferenceEntry({ target, destinations, pages })`
works on `furniturePageFromTextContent` geometry. `PdfViewer.vue` resolves the link's destination
(`destinationPoint`), reads the target page and the next one (reusing `pageTextSources`), and the
named destinations on both, all cached per document and started on hover so the text is ready at
500 ms. Rules learned on 339 local PDFs (11 005 `cite.` anchors, 99.99 % extracted; all 3 524
numbered entries agree with their link's number):

- The anchor is not the text. natbib puts it in the label box up to ~2.5 em left of the entry,
  on top of margin line numbers, raised ~1.15 em (sibling anchors calibrate other producers;
  hyperref sometimes raises a full line onto the previous entry's last baseline). The start is
  the leftmost line start at/after the anchor's x near that raise; a span continuing a line
  (stream-adjacent) is never a start. `FitH`/`XYZ null` and page-wide `FitR` boxes have no x:
  every column is tried, preferring a line that is not indented.
- Columns come from aligned line starts that no line's text runs across, judged by content
  stream adjacency, never by widths (italic spans can report a third too wide) or gaps (some
  producers write every word as a span, so justified lines are rows of 1-em gaps).
- The next named destination in the column ends the entry; so do a sequence label at the flush x
  (`2.` after `1.`, not `[CrossRef]`), or a flush line after this entry's own indented second
  line. Without boundaries, also the gap between entries (leading = lower quartile of the gaps
  between lines of the entry's own size). Bare-number lines (page/line numbers) are skipped;
  larger type, smaller type, or a line starting mid-column at an x no other line shares (centred
  running heads; wide `[MKM+94]` labels keep their aligned continuation) end the column.
- An entry running off its column continues above the next same-family anchor in the next
  column/page, walking up while the leading stays even (the first step may cross one
  inter-entry space). Groups that belong to an entry in between are dropped, and a sibling
  anchor left below the last line (hyperref's page-break quirk) means the entry ended here.
- Lines are rejoined with `mergeWrappedLines`, after URLs broken at a line end and words
  hyphenated across lines whose whole form the page spells elsewhere ("Com-"+"putational").
  Separately drawn accents are composed by geometry (OT1 `\"o`, `\AA`).
- Only references preview. `destinationFamily` excludes hyperref's figure/section/equation/page
  families and publisher figure anchors (`bm_Fig1`, `fig9005`). `cite.` is trusted; other
  families (ACL Anthology `PAX@…`, Springer `bm_CR`, `ref`, `bib`, explicit arrays) also need
  `looksLikeReference` and a target at/after a References heading (`referencesHeading`, small
  caps included). `labelAgrees` drops an entry whose number contradicts the link's ("45" → "16.").
  Failure gives no preview, never a wrong one. Text over 4 000 characters is cut with "…".

### Media generation and read-aloud

Image generation and editing, speech, transcription, sound design and music are
not chat, and no two providers spell them alike, so they sit behind one
provider-agnostic contract in `media.rs`. **The form is data, not code:** each
adapter *describes* its models and their knobs (`MediaField`: select / number /
toggle / text, with defaults, ranges and notes) and the frontend renders the
form from that — the media studio (`MediaStudioView.vue`) and the read-aloud
settings alike. Adding a provider is one adapter file plus two dispatch lines;
no `.vue` changes.

- **Dispatch.** `media::capabilities(provider)` and `media::run(provider, key,
  req)` pick the adapter with `is_stepfun` / `is_minimax` / `is_mimo` (by `kind` or base
  URL, like the chat side). `list_media_capabilities` lists only providers that
  are enabled, have an adapter *and* have an API key on file; `run_media_task`
  takes a `MediaRequest` (`providerId`, `kind`, `model`, `prompt`, `inputs`,
  untyped `options` keyed by `MediaField::key`) and returns artifacts as a data
  URI, a hosted URL (these expire) or text. It can be long (music polls for
  minutes). All calls go out from Rust (`reqwest`), so no capability entry.
- **Adapters.** `stepfun_media.rs`: all six kinds; its speech is JSON to
  `/v1/audio/speech` answering with *raw bytes and no envelope*, 1000 characters
  per request. `minimax_media.rs`: speech only, `POST {base_url}/t2a_v2`; see the
  gotchas below. `mimo_media.rs`: `mimo-v2.5-tts` with the eight Chinese/English
  preset voices plus `mimo_default`, `POST {base_url}/chat/completions` using
  `api-key` authentication. The original text is one **assistant** message;
  `choices[0].message.audio.data` is base64 MP3/WAV. It preserves the configured
  host (including Token Plan/relays), rejects truncated/filtered/malformed audio,
  and keeps the API key out of error messages. Default voice is English `Mia`,
  default output is MP3; stale voice/format values fall back to these defaults.
  No undocumented numeric synthesis-speed field is offered; the player's speed
  control works as usual. Voice design/cloning models require different inputs
  and are not listed for this preset-voice reader.
- **Adding a speech provider** (the same checklist is the module doc of
  `media.rs`): (1) `<provider>_media.rs` with `capabilities()` and `run()`, and
  a `mod` line in `lib.rs`; (2) describe every knob as a `MediaField`, each
  `default` being exactly what `run` does when the key is absent, offering a
  knob only for the models that take it; (3) declare `max_prompt_chars` and
  enforce the same number in `run`, counted in characters; (4) one `is_<provider>`
  arm in `media::capabilities` and one in `media::run`; (5) HTTP errors through
  `llm::friendly_error`, and body-level errors worded so the vendor code stays
  on the end in parentheses (`llm::classify_error` reads it); never log or echo
  the key; (6) tests, including one row in `adapters()` in the `media.rs` test
  module, which holds every adapter to the same form rules (unique keys, a
  select's default is one of its options, a number's default is in range, every
  speech model declares `max_prompt_chars`, no headerless PCM).

**What read-aloud relies on** — the three contracts between backend and
frontend, deliberately small:

1. `MediaModelSpec.max_prompt_chars` (wire: `maxPromptChars`, optional) is the
   declared limit on `prompt`, in characters. The player chunks by it and may
   choose smaller chunks, never larger. StepFun's documented hard limit is 1000,
   MiniMax's 9 999. MiMo uses a conservative app-side ceiling of 1000 for short
   clips; its current API reference does not publish a character limit.
2. `AppSettings` gains `speech_provider_id`, `speech_model_id`,
   `speech_options` (keys are the selected model's `MediaField::key`; untyped
   like `MediaRequest::options`) and `speech_skip_citations` (default **true**).
   They live in `.argus/config.json` with the rest of `AppSettings`, so they are
   per library, and `save_settings` writes the whole struct — a frontend path
   that builds settings from anything but the loaded object blanks them. Every
   field is `#[serde(default)]`, so an old file loads unchanged (test), and
   `speech_options` is read leniently (`models::lenient_object`: a `null` or a
   stray array there empties the bag instead of failing the file, which
   `read_settings` would answer by resetting *every* setting). A blank id is
   normalised to `None` in `settings.rs`; `None` is what "not configured" means.
3. Synthesis is `run_media_task` with `kind: "speech"`, `model`, `prompt` = one
   chunk and `options` = `speech_options`; the result is `artifacts[0]` =
   `{mime, dataUrl, filename}`. There is no read-aloud synthesis command: it
   would only duplicate the dispatch and the key lookup. The only read-aloud
   commands are the per-paper audio store below (`read_speech_audio` /
   `save_speech_audio`), which never call a provider.

**Read-aloud audio is kept in the paper's folder** (`speech_cache.rs`):
`papers/<slug>/audio/<key>.<ext>`, one file per chunk, where the key is
`speechCacheKey(voice scope, chunk text)` — provider, model, every option and the
exact text — so another voice, speed or wording is just another file and nothing
else is recorded. `read(text, { source, paper })` (both viewers pass their slug;
the 试听 preview passes none and is never kept) makes `synthesizeChunk` look there
before calling `run_media_task` and keep what it synthesises (fire and forget).
Either failing only falls back to synthesising / not keeping. The paper is part of
the engine scope, so a late prefetch keeps its clip in the right paper's folder.
Keys are validated to `speechCacheKey`'s exact shape, the paper must exist
(`find_paper_dir`; no folder is created for a missing one), symlinks are refused,
writes are atomic, and the new folder is registered with `fsutil::note_self_write`
so the library watcher does not report it as an outside edit. Deleting the folder
only means those chunks are billed again.

**Read-aloud flow (frontend).** The selection popup's 朗读 button calls
`useSpeechStore().read(text, { source })` synchronously from the click, before
any `await`: the first thing it does is `engine.unlock()`, which starts a silent
clip on both of the engine's persistent `Audio` elements (insurance for WebViews that
want a user gesture for sound; see the comment on `SILENT_WAV`). Calling it again
with the same text while it is being read stops it, so the button is a toggle.

The PDF toolbar has a 朗读 toggle immediately before 引用图谱. It calls
`speech.readPages({paper, startPage, endPage, getText})` in the click's own stack,
starting at the displayed page. `speechPages.ts` pulls local PDF text one page at
a time as the engine's single-chunk lookahead reaches a page boundary; it never
renders the entire PDF or sends whole pages/documents to the provider. Blank pages
are skipped, extraction failures are shown, and a document without embedded text
gets a readable notice. The voice/options/citation preference and paper slug are
frozen for the read; clips use the same per-paper audio cache as selection reads.
The mini-player shows the spoken page and progress over the original remaining
pages. Seeking to an unprepared page extracts only that page before continuing,
and preserves pause state. The visible PDF follows page changes; closing its tab
stops the read, including text extraction that has not finished yet.

The ebook toolbar offers the same continuous read through `readPages` with
`unit: "chapter"`, from the start of the current spine chapter to the end of the
book. `read_ebook_chapter_text` returns the parser's existing normalized plain
text one chapter at a time, without rendering chapters or loading images for
speech. The mini-player uses book progress rather than virtual page or logical
TOC chapter numbers (both differ from spine indices). Playback follows chapter
changes in the active ebook tab; late renders cannot jump after a stop, seek or
tab switch. Closing the tab cancels the read, including pending text loads.

- `stores/speech.ts` — the configuration (`speech_*` in the app settings, checked
  against `list_media_capabilities`: `isConfigured` / `notConfiguredReason` =
  `unset` | `provider-missing` | `no-providers`), `read` / `stop` / `pause` /
  `resume` / `preview`, and the state (`idle` | `loading` | `playing` | `paused` |
  `error`, `progress`, `errorMessage`, `setupPrompt`, and `isReadingText(text,
  source)` for a popup's stop/read label). `select()` reseeds the
  options from the chosen model's defaults (the adapters' keys differ, see
  *Saved options go stale*); `setOption()` edits one key. Every read freezes its
  provider/model/options (`scopeConfigs`) so a retry or prefetch of an older read
  keeps its voice after the user changes it.
- `utils/speechText.ts` — pure. `prepareSpeechText` merges PDF line breaks
  (`mergeWrappedLines`, the highlight rule) and, when `speech_skip_citations`,
  drops `[12]` / `[1, 2]` / `[3-5]` and author-year (`[Hinton, 2002; LeCun et al.,
  2006]`, `(Du and Mordatch, 2019)`) — and nothing else: the grammar is
  deliberately narrow (a whole bracket must parse as a citation list) and leaves
  `[CLS]`, `(Figure 2)`, `(a)`, `x[1]`, `[0, 1]`, `(Epoch 1500)`, `(CVPR 2019)`
  alone. `chunkForSpeech` cuts at sentence boundaries (never inside `et al.`,
  `Fig.`, decimals, initials), first chunk about 200 characters so audio starts
  fast, later ones up to `min(maxPromptChars, 900)` — deliberately far below
  MiniMax's 9 999, which the docs advise against anyway — counted in code points.
- `utils/speechEngine.ts` — pure, I/O injected, tested under Node with fakes. One
  chunk of lookahead (chunk *i+1* is synthesised while *i* plays, never further),
  two persistent audio elements (the spare loads/decodes that next clip while the
  current one plays, then swaps in without resetting its source),
  a generation token so `stop()` or a new read invalidates everything in flight,
  an LRU cache keyed by `speechCacheKey(scope, text)` (20 chunks / 48 M
  characters; TTS is billed per character, so a replay or a double click costs
  nothing), and one retry for transient errors only (`classifySpeechError`, which
  reads the same markers as `llm::classify_error`: balance, key, length and
  unrecognised errors are fatal and shown with the provider's own words).
  `position()` (chunk + fraction of its clip), `seek(index, fraction)` (inside the
  playing clip it moves `currentTime`; elsewhere the same read restarts at that
  chunk — cache, in-flight request or a new one — so skipped chunks are never
  requested; a paused read stays paused; a clip's start is applied on
  `loadedmetadata`) and `setRate()` (`playbackRate` *and* `defaultPlaybackRate`,
  since a new `src` resets the former to the latter — the player's speed costs
  nothing and needs no re-synthesis).
  Completed request references are released immediately, so a long read still
  holds only the bounded LRU plus the two loaded clips. Regression checks for
  lazy pages, preloading, cancellation, seeks, retries and cache limits run with
  `node --test scripts/test-speech.mjs` (local fake audio, no API calls).
- `utils/speechFollow.ts` — pure. Following a read on the page: `spokenSentences`
  (each chunk's sentences with their estimated share of its clip, by characters —
  the providers return no timings), `locateSentences` (finds them in the page text
  by runs of letters/digits, NFKC + case-folded, since preparing only removes;
  falls back to an inner run when a citation sits right after the first word),
  `sentenceAt`, `readFraction` / `seekTarget` (bar <-> chunk, chunks weighted by
  length) and `lineBands` (a line's span boxes joined into one band).
- The store exposes `readChunks`, a `playhead` sampled every frame while a clip
  plays (rAF, once per other state change), `heard`, `seekTo`, `rate` /
  `setRate` (`SPEECH_RATES` 0.5–2) and `volume` / `setVolume` (0–1, the element's
  own), both kept in localStorage per device (`argus:speech-rate`,
  `argus:speech-volume`).
- `PdfViewer.vue` lights the sentence being spoken in light purple: mouse-up keeps
  a clone of the selection's Range (`popupSource`), 朗读 captures its text nodes
  (furniture-skipped spans left out) and clears the selection, and when the store
  publishes `readChunks` for that read the sentences are located once and turned
  into scale-1 page rects through `collectSelectionRectsByPage`.
  `renderHighlightsOnPage` redraws them last (`drawReadingHighlight`), so zoom and
  re-renders keep them. The ebook viewer gets the player but no highlight.
- `components/SpeechHost.vue`, mounted once in `MainView.vue` — the floating
  mini-player (z-index 900, under the selection popup at 1000; only the pill takes
  pointer events): the speaker at its left is the volume button (vertical slider,
  wheel, mute), then the progress bar (drag or click to seek, applied on release;
  arrow keys move 5 %) and the speed menu — one popover open at a time — and the
  *not configured* prompt. Its button dispatches
  `argus-open-settings` with `{ section: 'speech' }` (or `'ai'` when no provider
  can speak at all); `SettingsModal.vue` also listens for that event while open,
  because `MainView` only turns it into "show the modal".
- `components/settings/SpeechSettings.vue` (+ `MediaFieldInput.vue`) — 设置 → AI
  随航 → 朗读 (section id `speech`): provider chips, model (no notes under it),
  then only 语言 / 音色 / 语速 with the 试听 button at the right of the 声音设置
  heading, and the citations toggle. The language is the voice
  options' `FieldOption::group` (each adapter sets it), not a stored setting.
  Every other knob is read at the model's default: `readAloudOptions` sends only
  `READ_ALOUD_KEYS` (`voice`, `speed`) from `speech_options`, so values an older
  build saved for volume, pitch, emotion, format or a custom voice id are ignored.
  The media studio still offers every field.

If no speech provider/model is set — or the provider has since been deleted,
disabled or lost its key, so it no longer appears in `list_media_capabilities` —
`read()` opens the prompt that points at that settings tab and calls nothing.
Chunking is client-side because the cut points are sentence boundaries of what
the user selected, playback overlaps synthesis, and Stop must be able to cancel
between requests; an adapter handles exactly one request, statelessly, and
enforces the hard limit only as a backstop.

**Gotchas learned the hard way.**

- **MiniMax answers failures with HTTP 200.** The verdict is
  `base_resp.status_code` (0 = fine) and `data` may be `null`;
  `minimax::base_resp_error` reads the envelope and `speech_error` words it.
  Code **1039** is the TPM rate limit on this route but "token limit" in the
  shared error table (right for chat's `max_tokens`), so the speech wording is
  local to `minimax_media.rs` and `minimax::code_class` is untouched. A 1042
  (more than 10 % invisible/illegal characters) is usually text copied out of a
  PDF.
- **MiniMax audio is hex text** in `data.audio`, not base64 (decoded by a small
  tested helper — no new dependency). `output_format: "url"` would give a link
  that expires in 24 h, so bytes are always requested. Only `mp3` / `wav` /
  `flac` are offered: `pcm` and `pcmu_*` are headerless or 8 kHz telephony, and
  `opus` is Ogg, which WebKit's `<audio>` does not reliably play.
- **Limits are characters, not bytes, and billing counts differently.** MiniMax
  takes "less than 10 000" (so 9 999) characters, recommends streaming past
  3 000 (this adapter does not stream, so keep chunks small), and *bills* one
  Chinese character as two. StepFun is 1000 characters.
- **Saved options go stale.** Both adapters call their dropdown `voice`, so
  switching provider leaves the other's id in `speech_options`. The adapter
  trusts nothing: a `voice` outside its list falls back to the default,
  numbers are clamped (a read must not fail because a slider was dragged past
  its end), `emotion` is sent only for models that document it (`fluent` /
  `whisper` only on 2.6; the form's `auto` means *omit the field* and is never
  sent), `language_boost` is checked against the options offered, and a
  Cantonese voice under `auto` becomes `Chinese,Yue`.
- MiniMax reads inline `(…)` in the text as a pronunciation override (and, on
  2.8, `(laughs)`-style tags), so text preparation must not invent parentheses.
- Every read bills per character; the first MiniMax model listed is the cheaper
  Turbo. The default voice is English (`English_Graceful_Lady`) with
  `language_boost: auto`, because the reader works mostly through English
  papers.
- Probing a live key: `ARGUS_MINIMAX_KEY=… cargo test --lib
  minimax_media::tests::live_probe -- --ignored --nocapture` (optionally
  `ARGUS_TTS_OUT=/path/out.mp3` to listen to it).

### Data persistence

The library root contains:

```
<library>/
├── chats/                   # 智能问答: <id>.json; viewed/sent PNGs in <conversation-stem>/ (paper AI too)
├── .argus/
│   ├── config.json          # Library config, app settings, RAG/arXiv/canvas settings
│   ├── guided_reading.json  # Named AI reading prompts and their default
│   ├── user_memory/         # Per-device user-memory facts/control replicas (synced)
│   ├── index.json           # Rebuildable paper index cache
│   ├── search.db            # SQLite FTS5 full-text index
│   ├── search.version       # Index version marker
│   ├── vectors.sqlite       # Paper chunk vectors behind the embedding map (a legacy `snippet_chunks` table may linger; nothing reads or writes it)
│   ├── vectors_meta.json    # Vector store metadata
│   ├── ai_providers.json    # AI provider configs
│   ├── api_keys.json        # Encrypted API keys
│   ├── token_usage.jsonl    # Token usage log
│   ├── library_chat.json    # Legacy single-thread library chat history (unused by UI)
│   ├── library_chats.json   # Library "智能问答" conversations (multi-conversation)
│   └── collections.json     # Collection tree and assignments
├── papers/<slug>/           # One folder per paper
│   ├── meta.json
│   ├── paper.pdf
│   ├── notes/               # Multi-note storage
│   ├── highlights.json
│   ├── fulltext.txt
│   ├── reading_state.json
│   ├── .status.json
│   ├── chat.json
│   ├── ai_conversations.json
│   └── audio/               # Read-aloud clips, one per chunk (speech_cache.rs); safe to delete
├── canvases/                # Canvas JSON files
├── inbox/                   # arXiv/bioRxiv daily inbox JSON (YYYY-MM-DD.json), read_state.json, filtered.json (papers filtered out, restorable)
└── snippets/                # Snippet library JSON (never embedded)
```

Global app state (last library path, window sizes, security bookmarks) is stored via `tauri-plugin-store` in `settings.json` inside the app data directory.

Key design points:

- `index.json`, `search.db`, and `vectors.sqlite` are rebuildable caches; the JSON/text files in each paper folder are the source of truth.
- Rust writes files atomically (write `.tmp`, then `rename`) where possible.
- API keys are encrypted with a per-library random master key stored in `.argus/.keymaster`.

---

## Frontend ↔ backend communication

- **Commands:** Frontend calls Rust with `invoke` from `@tauri-apps/api/core`. Commands are registered in `src-tauri/src/lib.rs` via `tauri::generate_handler!`.
- **Events:** Rust pushes progress/cancellation events with `app.emit()`; frontend listens with `listen` from `@tauri-apps/api/event`. Examples: `ai-summary-progress`, `arxiv-fetch-due`, `arxiv-analysis`, `extraction_progress`, `extraction_done`, `library-updated`.
- **Cross-window events:** Some decoupled UI updates use browser `CustomEvent` on `window` (e.g., `argus-paper-meta-updated`, `argus-switch-sidebar-tab`).

The command surface is large (~100+ commands). See `src-tauri/src/commands.rs` for the authoritative list, grouped into library management, single-paper I/O, collections, metadata/import, AI providers, chat/copilot, RAG, arXiv, canvas, embedding map, snippets, and window/system operations.

---

## Code style guidelines

### General

- No ESLint, Prettier, or editor config is currently set up. The only enforced code-quality step is `vue-tsc --noEmit` during `npm run build`.
- Follow the existing style in each file. Frontend uses Vue Composition API with `<script setup lang="ts">`. Rust uses idiomatic 2021 edition style.

### File naming

- Vue SFCs: PascalCase (`PdfViewer.vue`, `SettingsModal.vue`).
- Rust modules: `snake_case.rs` (`ai_summary.rs`, `arxiv_scheduler.rs`).
- Frontend subfolders group by feature:
  - `src/components/tabs/`
  - `src/components/canvas/`
  - `src/components/settings/`
  - `src/views/`, `src/stores/`, `src/types/`, `src/utils/`

### Styling

- Use the CSS design tokens in `src/assets/main.css` instead of hard-coded colors.
- Themes are applied via `data-theme` (`system`, `light`, `dark`, `warm`, `forest`, `rose`, `midnight`, `aurora`, `twilight`, `ocean`, `mocha`, `pine`, `sepia`, `mint`, `sky`, `sakura`, `mist`, `peach`). When no `data-theme` is set, the dark palette follows `prefers-color-scheme: dark`. Palettes live in `src/assets/themes.css`; the marketplace metadata (names, preview colors, light/dark kind) lives in `src/utils/themes.ts` — keep the two in sync. Dark themes additionally invert PDF page colors via CSS `filter` rules in `themes.css`.
- Common tokens: `--bg-primary`, `--bg-secondary`, `--text-primary`, `--text-secondary`, `--accent`, `--accent-hover`, `--border-subtle`, `--divider`, `--shadow-sm/md/lg`, `--radius-sm/md/lg`.
- The design is intentionally flat: no gradients or inner shadows on accent elements.
- Do not add decorative rotation, tilt or scaling to buttons. Keep existing glass backgrounds and floating shadows when removing motion. `GuidedReadingIcon.vue` is static; a scoped selector such as `:global(button:hover) .ai-star` compiles to a global `button:hover` rule and must not be used.

### TypeScript

- Strict mode is enabled.
- `@/*` maps to `./src/*`.
- `noEmit` is enabled; Vite handles transpilation.

### Rust

- Keep blocking I/O and CPU-heavy work off the Tauri async runtime by using `spawn_blocking` (already used for PDF extraction, metadata, search indexing, and vector writes).
- A `#[tauri::command]` declared as a plain `fn` runs on the **main thread** and freezes the whole UI while it works. Commands that touch files use `async fn` or `#[tauri::command(async)]` (the thread pool). The main thread used to serialize them, so a read-modify-write needs its own lock once moved (see `save_activity_log`, `patch_library_ui_state`).
- Validate any user-provided path segment with the helpers in `path_guard.rs`.
- Do not store plaintext API keys; use `ai_manager.rs` encryption helpers.

---

## Testing instructions

- **Frontend:** `vue-tsc --noEmit` runs as part of `npm run build`. Local regression scripts use Node's built-in test runner.
- Publication metadata: `cargo test --lib publication::tests` and `cargo test --lib metadata::`
  cover first-page review notices, old incorrect venue repair, final decisions,
  prompt rules and backend rank rejection. `node --test scripts/test-publication-status.mjs`
  checks status-aware badges and the real Pinia rank cache (including stale CCF
  results and forced lookups). Keep the Rust/TS status predicates aligned.
  In-review/submitted/rejected/withdrawn/preprint venues retain their qualifier
  and carry no publication rank. Metadata re-fetch and citation enrichment repair
  stripped review notices from the PDF/cached front matter; an explicit final
  decision takes precedence over an old submission-version PDF.
  OpenReview imports also check the matching API note's `venueid` and acceptance
  `pdate` (API 2 wrappers / API 1 strings). A public posting date alone does not
  prove acceptance; withdrawal/rejection wins over a stale `pdate`. Confirmed
  acceptance is kept explicitly in the venue so later PDF/AI enrichment retains
  it. Coverage: `cargo test --lib url_import::openreview::publication_tests`.
- AI model synchronization: `node --test scripts/test-ai-settings-sync.mjs`
  exercises separate Pinia stores, saved edits, failures, stale loads, library
  switches and listener cleanup. `scripts/test-ai-settings-sync-browser.mjs`
  uses real settings plus standalone/sidebar composers in separate browser
  pages to verify immediate model availability, selected-model fallback,
  preserved drafts and uninterrupted generation with local desktop mocks.
- Tab overview: `node --test scripts/test-tab-overview-browser.mjs` mounts the
  real tab bar, overview and Pinia stores with desktop mocks: groups (collapsed
  included), thumbnails/page-1 fallback, note/canvas/list previews, search,
  keyboard, closing, backdrop,
  English/dark/narrow layouts and library switches. On macOS one case runs the
  same page in the system WKWebView via `scripts/webview-eval.mjs`, a reusable
  runner (`test-webview-eval.m`, compiled with `xcrun clang` into a temporary
  directory) that disables occlusion pausing for its off-screen window.
- Paper-analysis models: 设置 → AI 随航 → 论文分析 has a 统一设置 card that
  writes one provider/model into all six task pairs (translate, title,
  metadata, abstract, summary, sections) in a single save; there is no stored
  global value, so a later per-task change shows the card as 各项不同.
  `node --test scripts/test-extraction-bulk-model.mjs` (Playwright) mounts the
  real panel with desktop mocks: bulk/mixed state, failed saves, English and
  narrow layouts.
- Library search: `node --test scripts/test-library-search.mjs` covers debouncing,
  immediate Enter, request coalescing, stale successes/errors, IME and the real
  toolbar's clear/navigation/library scope. `cargo test --lib search::tests`
  covers relevance, phrases, prefixes, snippets, indexed updates, legacy/missing
  caches and atomic rebuilds with concurrent readers.
- User memory: `cargo test --lib user_memory` checks full-batch extraction with a
  local model fixture, short contextual feedback, evidence, latest-understanding
  updates, stale-snapshot/opt-out/forget guards, protected facts, bounded storage,
  cache-prefix stability, model-context splitting, durable queue recovery,
  throttling and retries without dropping turns. Agent tests also cover completing
  memory-only writes without another model round and removing the disabled tool;
  context tests keep profile data out of persisted checkpoints. Task-local usage
  tests verify attribution across concurrent libraries. `node --test scripts/test-user-memory.mjs`
  (Playwright) checks the real settings UI, updates, corrections, opt-out,
  persistence, failure/conflicts, deletion, and narrow/dark/English layouts.
- Guided reading: `node --test scripts/test-guided-reading.mjs` with
  `ARGUS_TEST_PLAYWRIGHT` pointing to Playwright checks the real Vue sidebar,
  preset settings (add/edit/delete/default, persistence and save failures),
  default/one-off launches, keyboard menus and delayed library switches,
  standalone panel and intro with desktop/model mocks: draft preservation,
  immediate preset send, follow-ups, failure/cancellation, announcement choices,
  cross-window suppression, focus and narrow/wide layouts. Optional
  `ARGUS_TEST_OUTPUT_DIR` saves screenshots.
- Update notes: `node --test scripts/test-update-notes.mjs` uses the same
  Playwright setup for the real update store and modal with updater/desktop
  mocks: skipped versions, cached and simultaneous checks, latest-note fallback,
  failure/retry, stale results, download progress, sanitization and layouts.
  `cargo test --lib update_notes::tests` covers SemVer filtering, empty bodies
  and paging against a local HTTP fixture (requires a loopback socket).
- arXiv library staging: `node --test scripts/test-arxiv-staging.mjs` checks
  direct imports, duplicate choices, navigation, single/multiple paper drags,
  reactive staging counts and reloads with isolated command mocks.
- PDF selection regression checks: `node --test scripts/test-page-furniture.mjs`
  exercises cross-page copy/save entry points, trimmed text and rects, and the
  single-page / other-viewer / text-mismatch fail safes without accessing a library.
- Citation previews: `node --test scripts/test-citation-preview.mjs` covers the extraction rules
  on synthetic layouts (margin line numbers, raised anchors, word-per-span lines, columns, page
  and column continuation, a left-behind anchor, x-less anchors, unanchored numbered entries,
  wide labels, rejoined words/URLs/accents, families, destination points, heading and labels).
  `scripts/test-citation-preview-browser.mjs` (same Playwright/Chrome setup as the Mermaid test)
  mounts the real PdfViewer with App.vue's selection rules, pdf_viewer.css and the markdown copy
  handler on a generated PDF: the 500 ms delay, no native tooltip, reaching the preview, a
  contained selection and its copy, the copy button, closing, a figure link and a narrow window.
- Stream iteration polyfill: `node --test scripts/test-readable-stream-iterator.mjs` strips Node's
  native `ReadableStream` iteration (as WebKit through Safari 26.5) and checks the polyfill's
  spec behaviour plus pdf.js's real `getTextContent()` failing without it and working with it.
- PDF text-layer recovery: `node --test scripts/test-pdf-text-layer.mjs` covers
  normal layers, font/layout rejection, zero boxes, timeout, cancellation,
  hidden/image-only pages, PDF coordinates, zoom, rotation and vertical text.
- Paper AI regeneration: `node --test scripts/test-paper-ai-regenerate.mjs`
  exercises the real regeneration, stream events and saved snapshots with local
  provider mocks. `resetAnswerResult` in `AiTab.vue` clears the previous tool
  trail, images, notices and render copies before both persistence and streaming;
  other answers and earlier conversation turns remain intact.
- Paper AI window synchronization: `node --test scripts/test-paper-ai-sync.mjs`
  exercises two local clients with the real transport/reconciliation and view
  handlers: live late joins, saved edits/deletes, delayed events, owner-only
  cancellation, draft/session preservation and library/paper isolation. It does
  not access a real library or call a provider.
- Message queue: `node --test scripts/test-chat-send-queue.mjs` checks FIFO,
  scope isolation, editing, pause/resume and cancellation races. With Playwright
  and Chrome, `scripts/test-chat-queue-browser.mjs` exercises real sidebar,
  standalone and library composers, attachments, shortcuts, partial/tool history
  and library/paper changes with local desktop/provider mocks.
- Reading activity: `node --test scripts/test-reading-activity.mjs` runs the real
  Pinia store with controlled clocks/IPC: main/popup handoffs, writer-cell merge,
  peer refresh, distinct papers, reopening, background pause, root/load races and
  cache migration isolation. `scripts/test-reading-activity-browser.mjs` uses
  real focus/standalone hooks and main's real target-selection functions in
  separate local browser windows, covering sidebar-only reading, focus handoff,
  hidden/background pause, standalone without main, library changes and unmount.
  Rust `activity::tests` also checks same-machine window cells through real files.
- Agent history: `node --test scripts/test-agent-history.mjs` exercises real
  paper/library/canvas history helpers: all 23 turns plus full initial paper,
  labelled figure references, exact text beyond the former storage caps, reload
  stability, tool pairings and incomplete/failed/interrupted results. Rust
  `chat_images::tests` verifies original pixels return on follow-ups without
  entering saved checkpoints, plus missing-file/non-vision/traversal handling.
- Context management: `node --test scripts/test-chat-context.mjs` checks
  checkpoint persistence and invalidation. `scripts/test-chat-context-browser.mjs`
  mounts the real library composer with local mocks to verify hover/keyboard,
  manual/automatic compaction, draft preservation, reload, failures, cancellation,
  library switches and narrow dark layout. Use the same Playwright setup as the
  other browser regressions. Rust coverage: `cargo test --lib chat_context`.
  `scripts/test-paper-context-browser.mjs` mounts real paper sidebar, standalone
  and canvas composers with local mocks: meter placement, draft preservation,
  manual/automatic/native checkpoints, model capacities, regeneration, stop,
  failure, reload and library/canvas scope. Paper sync tests also cover mirrored
  compaction stops, missed completion repair and bounded usage-only updates.
- Note clipboard compatibility: `node --test scripts/test-note-clipboard.mjs`
  exercises the installed Vditor copy handler and local clipboard mocks, covering
  rich-text fallback, Markdown/TeX preservation, cut behavior and listener scope.
  It does not read or overwrite the system clipboard.
- Mermaid browser regression: `node --test scripts/test-mermaid.mjs` with
  Playwright available and Chrome installed. `ARGUS_TEST_PLAYWRIGHT` can point to
  a bundled Playwright `index.mjs`; `ARGUS_TEST_OUTPUT_DIR` optionally retains a
  diagram screenshot. It mounts the real component and checks sanitized labels,
  directive overrides, PNG text pixels and invalid-source fallback, using a fresh
  headless profile and localhost only (no library or system clipboard access).
- **Paper marking / duplicate import:** `node --test scripts/test-duplicate-import.mjs scripts/test-paper-marking.mjs` exercises the real import store and reader merge with command/dialog mocks. `scripts/test-write-confirm.mjs` uses the same Playwright setup as the Mermaid test to check batch previews and approval/rejection with actual Chinese translations, including before/after previews of changes to existing marks and AI-only retractions. Rust tests in `mcp/app_tools.rs`, `mcp/agent.rs`, `render.rs` and `paper.rs` cover exact quote matching, write isolation, idempotent retries, provenance, whole-selection changes, stale previews, app-only exposure, explicit-request descriptions, crop/rotation/UserUnit and concurrent directory reservations.
  Duplicate tests also verify real native-dialog command/button mapping,
  asynchronous choices and failures across local/URL/ebook/arXiv imports;
  `arxiv` tests cover title-only advisories and exact-id precedence. Marking
  tests cover batch/individual/named/custom colors, changing only colors in a
  reviewed write, the bounded confirmation payload and forwarding it from both
  paper and library chat. Browser previews verify selectable colors and that
  choosing/rejecting a color never implicitly approves a write.
- **Backend:** Unit tests live in `#[cfg(test)]` modules inside the files they test — 43 of the 61 files under `src-tauri/src/`, about 450 tests (444 run by default; 4 more are `#[ignore]`d — a live MCP probe, a scan timing and two sample dumps, run by hand with `-- --ignored`). The heavier suites guard behavior described elsewhere in this file: `llm.rs` (`error_class_tests`, `provider_error_tests`), `copilot.rs` (context budget, eviction, fallback), `mcp/server.rs` + `mcp/agent.rs` (tool list, schema rules, dispatch sync), `arxiv.rs` (batch analysis).
- **CI:** The release workflow does not run tests.

To run the Rust tests locally:

```bash
cd src-tauri && cargo test --lib
```

When adding significant backend logic, add a `#[cfg(test)]` module in the relevant Rust file.

---

## Security considerations

- **Path traversal:** `path_guard.rs` validates slugs, note IDs, canvas IDs, and library IDs. Do not bypass it when constructing filesystem paths.
- **macOS sandbox:** `security_bookmark.rs` creates and restores security-scoped bookmarks for the library root. Access must be started/stopped with bookmark APIs.
- **API keys:** Encrypted with AES-256-GCM using a per-library random master key. The master key lives in `.argus/.keymaster`.
- **CSP:** `tauri.conf.json` sets `"csp": null`. Be cautious when rendering untrusted HTML/markdown; the frontend already uses DOMPurify.
- **HTTP permissions:** `src-tauri/capabilities/default.json` only allows `https://export.arxiv.org/**` and `https://api.biorxiv.org/**` for built-in fetch. Other HTTP calls go through `tauri-plugin-http` and must be declared in capabilities.
- **URL opening:** `open_url` only permits `http://` and `https://` schemes.
- **Secret scanning (gitleaks):** the repository is public, so a committed key is a leaked key. `.githooks/pre-commit` scans the staged diff and `.githooks/pre-push` every commit about to leave the machine; `.github/workflows/gitleaks.yml` scans each push and PR as the backstop for `--no-verify`. All three read `.gitleaks.toml` (upstream rules plus Argus-specific ones: MiniMax `sk-cp-`, Qwen `sk-sp-`, OpenRouter, Zhipu, a generic `sk-` rule, the Tauri updater private key, and a committed `api_keys.json`/`.keymaster`). `npm install` arms the hooks through `scripts/setup-git-hooks.js` (`core.hooksPath=.githooks`; a no-op in CI, outside a git checkout, or when the developer already set their own `hooksPath`), and the hooks refuse to run without `gitleaks` installed (`brew install gitleaks`) rather than silently passing. A finding that is not a secret gets an inline `gitleaks:allow` comment or its fingerprint in `.gitleaksignore` — never a looser rule. **If a real key was ever committed, rotating it at the provider is the fix; rewriting history does not un-leak it.** Never put real keys in tests or fixtures, and never paste one into a prompt or a doc.

---

## Deployment and release process

**Release-note format (user preference).** For this project, follow the user's
established format: `# Release Notes`, then `## ✨ New Features`,
`## 🐛 Bug Fixes`, and `## 🔧 Improvements`, in that order. Write concise
Chinese bullet points, each as `- **具体功能或修复摘要**：面向用户的说明。`.
Describe the requested change scope from the actual diff; do not include
already released features, invented version numbers, implementation details or
test counts in the release-note body. Always deliver the complete Markdown
source in a single fenced `markdown` code block so the user can copy it directly,
rather than only rendering the formatted release note in chat.

**Commit message and release commands.** Keep the commit message to one sentence
on one line, without a body or bullet points, in its own `text` code block.
Release notes are separate from the commit message. Save the complete Markdown
notes to a separate file (by default `/tmp/argus-release-notes.md`) and provide
exactly two command lines in their own `bash` code block:
`git tag -a <version> --cleanup=verbatim -F <release-notes-file>`, then
`git push origin <version>`. Use the user-specified version; never invent one.
Do not add `cd`, `git add`, `git commit`, or branch-push commands unless asked;
the user handles committing separately.

The release pipeline is defined in `.github/workflows/release.yml`.

1. **Trigger:** Push an annotated version tag `v*`, or manually select an existing
   pushed annotated tag. `scripts/release-notes.mjs` validates the SemVer tag,
   rejects missing/lightweight tags and empty notes, and reads the tag's own
   complete Markdown annotation, excluding signature blocks. Commit messages
   are never used as release notes. Regression: `node --test scripts/test-release-notes.mjs`.
   The notes job explicitly checks out `refs/tags/<selected-tag>`: default
   checkout can otherwise replace the runner's annotated tag with the event's
   peeled commit. To retry a run created with an older workflow, start a fresh
   manual run on `main` with the existing tag; re-running an old run retains
   its original workflow.
2. **Create release:** A draft GitHub Release is created from the tag annotation.
   Failed runs reuse an existing draft; published versions are not overwritten.
   Version suffixes such as `-beta.1` produce prereleases.
   The tag is already verified, so create/update requests omit `target_commitish`;
   passing an older commit whose workflow differs from `main` can require
   workflow-write permission that `GITHUB_TOKEN` cannot obtain. Builds still
   use the exact commit resolved from the tag. Regression:
   `node --test scripts/test-release-workflow.mjs`.
3. **Build:** Tauri builds run on `macos-latest` and `windows-latest`.
   - Both jobs check out the exact commit resolved from the tag, including manual runs.
   - The workflow patches `tauri.conf.json` with the release version and enables bundling / updater artifacts.
   - Windows regenerates `icon.ico` if needed.
   - `npm ci` installs the committed lock file and runs postinstall setup.
   - `tauri-apps/tauri-action@v0` builds and uploads installers.
   - The same tag notes populate the release body and updater manifest.
   - Required secrets: `GITHUB_TOKEN`, `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.
4. **Publish:** The draft release is marked as published.

Updater endpoint configured in `tauri.conf.json`:

```
https://github.com/chenwen245299/Argus/releases/latest/download/latest.json
```

**Cumulative update notes.** `stores/update.ts` obtains the installed version
before checking, shows the offered manifest's latest notes immediately, then
loads history through `get_update_release_notes`. `update_notes.rs` reads all
published GitHub Releases pages (100/page, at most 10 pages, 30 s total timeout,
8 MiB/page), filters by SemVer `installed < release <= offered`, removes drafts,
previews and duplicate build metadata, and sorts newest first. Never stop at the
first older version: a release may have been published out of version order.
`UpdatePrompt.vue` renders every version as a separate expanded section through
the shared sanitized Markdown renderer. Empty latest notes fall back to the
updater manifest; empty earlier notes remain an explicit placeholder. History
errors retain the latest notes and install button, with an independent retry.
The store caches history for five minutes and rejects stale results from a
superseded check. History loading does not change the installer or download
state; the signed updater manifest remains the sole installation source.
No release-workflow changes or separate changelog maintenance are needed.

**macOS update menu.** `app_menu.rs` extends Tauri's default Argus menu with
“Check for Updates…” immediately below About. It focuses/recreates the main
window and retains a pending request until that window consumes it.
`useNativeUpdateMenu` opens Settings → About and runs the existing manual check,
so checking/latest/error feedback and release notes are visible even without an
open library. Other windows never own an updater request. Regression coverage
is included in `scripts/test-update-notes.mjs`.

### macOS install note

Users downloading the `.dmg` must clear the quarantine flag before the app will open:

```bash
xattr -cr /Applications/Argus.app
```

---

## Postinstall setup

`scripts/setup-vditor.js` runs automatically after `npm install`. It copies `node_modules/vditor/dist` to `public/vditor/dist` so the Vditor editor assets are bundled into both dev and production builds. If Vditor notes do not render correctly, verify that `public/vditor/dist/` exists and matches the installed `vditor` version.

---

## Common pitfalls

- **Wrong window label:** Many stores initialize only for specific windows. Check `App.vue` before adding window-specific logic.
- **Path construction:** Always validate segments with `path_guard.rs` helpers; never concatenate raw user strings into filesystem paths.
- **Async blocking in Rust:** PDF extraction, metadata fetching, and vector DB writes are blocking. Mirror the existing `spawn_blocking` pattern.
- **i18n:** Default locale is `zh`. Add new keys to both `src/i18n/locales.ts` objects.
- **Rebuildable caches:** It is safe to delete `.argus/index.json`, `search.db`, and `vectors.sqlite`; the app can rebuild them from the paper folders.
- **Workers directory:** `src/workers/` is currently empty. Do not assume web workers exist.

---

## Useful entry points for changes

| Task | Start here |
|------|------------|
| Add a Tauri command | `src-tauri/src/commands.rs` + register in `src-tauri/src/lib.rs` |
| Add a frontend store | `src/stores/` following Composition API style |
| Add a settings section | `src/components/SettingsModal.vue` + `src/components/settings/`. The nav is 常规 / 主题 / AI 供应商 / AI 随航 / MCP 接口 / 关于. AI 随航 (section `agent`) is a container (`QaSettings.vue`) with Agent 与工具 / AI 领读 (`guided-reading`) / 用户记忆 (`memory`) / RAG / 向量化 / 论文分析 / arXiv 爬取 / 朗读 (`speech`) sub-tabs; `initialSection: 'rag'` (the embedding map's button), `'extraction'` and `'arxiv'` still route there |
| Add a sidebar tab | `src/components/RightSidebar.vue` + `src/components/tabs/` |
| Change PDF rendering | `src/components/PdfViewer.vue` + `src/utils/pageRenderPolicy.ts` — read *PDF page rendering* below first; the sharpness invariants are not negotiable |
| Change citation hover previews | `src/utils/citationPreview.ts` (finding the entry), the *Citation preview* block in `PdfViewer.vue` (hover, lookup cache, popup) — read *Citation hover previews* first |
| Change cross-page highlights / page numbers, footnotes, figures and tables | `src/utils/pageFurniture.ts` (the classifier and the drop policy), `planSelectionFurniture` in `PdfViewer.vue` (the integration), `src/utils/highlightGroups.ts` + `src-tauri/src/highlight_groups.rs` (how the per-page records are shown as one) |
| Change RAG / vectorizing | `src-tauri/src/rag.rs`, `src/stores/rag.ts`, `settings/RagSettings.vue`; vectorizing is papers only and is started from `PaperList.vue` / `LeftSidebar.vue` (collection menu) / 设置 → AI 随航 → RAG / 向量化, not the chat window. Snippets are not vectorized. The vectors serve the embedding map only — chat (agent loop and plain fallback) does not use RAG. The 同步缺失 / 完整重建 run lives in `stores/rag.ts`, not the panel, so it keeps going after the settings modal is closed; `RagSettings.vue` only starts it and shows its progress |
| Change model badges (FREE / 折扣) | `src-tauri/src/llm.rs` (`quotes_free`, `parse_time_discount`, `fetch_openrouter_discount`) → `AiModel` → `stores/ai.ts` → `utils/modelOffers.ts`, rendered in `LibraryChat.vue`, `tabs/AiTab.vue`, `settings/AiSettings.vue`; refreshed by `offer_sync.rs` |

**Where OpenRouter hides its prices.** Three different signals in two different
endpoints, and getting them confused produces badges that are confidently wrong:

- `GET /models` — `pricing.prompt` / `pricing.completion` (`0` both ways = FREE),
  and `pricing.overrides`. That array holds **two opposite things**: entries with
  `utc_start`/`utc_end` are off-peak *discounts*, entries with
  `min_prompt_tokens` are long-context *surcharges* (64 of 414 models carry one,
  every one a price increase). Only the former may be read as a discount.
- `GET /models/{id}/endpoints` — `pricing.discount`, a `0..1` fraction, which is
  the standing promotion. **It is absent from the bulk list entirely** (0 of 414
  entries), which is why the first cut of this feature displayed no promotions
  at all. One request per model, so only `offer_sync` does it, and only for
  models the user actually saved.
- A model is served by several endpoints at different prices *and* different
  discounts. `discount_of_quoted_endpoint` picks the one whose price matches
  what is on screen; taking the best across all of them would advertise a rate
  the user's requests are never billed at.

`parse_param_billions` digs a parameter count out of the naming, then the
description (`550b-a55b` → 550B, the *total* not the active count). It reaches
about a third of a catalogue; closed models never publish it, so the UI falls
back to `~100B` and marks it with `~`. The trap is version numbers — `gpt-5.6`
is not a 5.6B model — which is why `scan_param_size` rejects a digit preceded by
a letter or dot.

There is no bulk source for promotions — `?include=endpoints` is silently
ignored, and `/api/frontend/models` 404s. So the model-picker dialog opens
sorted by free tier immediately and calls `fetch_openrouter_discounts` (fan-out,
concurrency 8, ~8s for 414 models) to fold the rest in and re-sort. The result
is cached in `utils/modelOffers.ts` at *module* scope, since the settings modal
is rebuilt on every open.

**DeepSeek's peak window (波峰 / 波谷) has one implementation**: `isPeakHour` /
`describePeakPeriod` in `src/utils/modelPricing.ts`. The toolbar chip, every
`estimateCostCny` call and `TranslationHistoryTab.vue` use it; never write
another copy of the 9/12/14/18 windows. The official wording (pricing page,
footnote 2): 「北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00
为高峰时段；其余时段，包括周末及中国法定节假日全天均为空闲时段」, off-peak
priced at 0.5x. So peak = a *Beijing* Monday–Friday that is not an official day
off, 09:00 <= t < 12:00 or 14:00 <= t < 18:00, read off the UTC+8 wall clock and
date, never the user's timezone. A weekend is off-peak even on a 调休 working
day (literal reading; DeepSeek's 2026-09-19 note, as the press quotes it, says
the same); a weekday day off, bridge days included, is a holiday, and
`reason: 'holiday'` wins over `'weekend'` (the chip's tooltip says why).
Which days are holidays comes from `src/utils/cnHolidays.ts`, three layers: the
runtime calendar (`holidays.rs` re-reads NateScarlet/holiday-cn, jsDelivr then
raw.githubusercontent.com, for this and next year ~45 s after launch and at
most every 3 days, validates it strictly, caches `cn_holidays.json` in the
app-local data dir, serves it via `get_cn_holidays` and emits
`cn-holidays-updated`), which replaces the embedded 2025/2026 State Council
arrangements (国办发明电〔2024〕12号 / 〔2025〕7号, each date checked against
gov.cn and holiday-cn), and for a year with neither, only the 13 statutory days
(a lunar-date table, because `Intl`'s Chinese calendar differs between engines:
Node 24's ICU is a day out for 春节 2027 and 2030; 清明 by formula) with a one-time `console.warn` — bridge days
cannot be derived. Each Nov/Dec the State Council publishes next year's notice
and holiday-cn follows within days, so the runtime refresh normally makes this a
non-event; to also ship it offline, add the year's rows to `EMBEDDED_ROWS`
(放假 dates `1`, 上班 dates `0`), compare with
`https://cdn.jsdelivr.net/gh/NateScarlet/holiday-cn@master/<year>.json`, and
extend `LUNAR_HOLIDAYS` (HKO conversion tables) when it runs out.
| Change AI chat | `src-tauri/src/copilot.rs`, `src-tauri/src/llm.rs`, `src/components/tabs/AiTab.vue` |
| Change canvas | `src/views/CanvasView.vue`, `src/components/CanvasPanel.vue`, `src/components/canvas/`, `src-tauri/src/canvas*.rs`. Edges are polylines only, never curves: `AdjustableEdge.vue` draws smooth-step until the user places control points, then the orthogonal route from `src/utils/orthogonalRoute.ts`; both hosts set the drag-to-connect line to smooth-step too |
| Change import pipeline | `src/stores/import.ts`, `src-tauri/src/metadata.rs`, `src-tauri/src/url_import.rs` |
| Change themes | `src/assets/themes.css` (palettes), `src/utils/themes.ts` (registry), `src/components/settings/ThemeSettings.vue` (marketplace tab), `src/stores/settings.ts` (apply/preview) |
| Change arXiv inbox | `src/views/ArxivView.vue`, `src/stores/arxiv.ts`, `src-tauri/src/arxiv*.rs` |
| Add an MCP tool | `src-tauri/src/mcp/tools.rs` (the read) + `mcp/server.rs` (declaration + `EXPECTED_TOOLS`) + a dispatch arm in `mcp/agent.rs` |
| Change agent mode | `src-tauri/src/copilot.rs` (the loop), `mcp/client.rs` (external servers), `src/components/settings/AgentSettings.vue`, `src/components/LibraryChat.vue` (the trail, pins, fallback notice) |
| Change embedding map | `src/views/EmbeddingMapView.vue`, `src-tauri/src/rag.rs` |
| Add a media / text-to-speech provider | A new `src-tauri/src/<provider>_media.rs` + two dispatch lines in `media.rs` + a row in the `adapters()` test helper there; follow the checklist in the `media.rs` module doc. No UI change: the studio and 设置 → AI 随航 → 朗读 render from the description |
| Change read-aloud | `src/stores/speech.ts`, `src/utils/speechText.ts` (chunking), `src/utils/speechEngine.ts` (playback, seek, speed), `src/utils/speechFollow.ts` (sentence highlight, progress), `src/components/SpeechHost.vue`, `src/components/settings/SpeechSettings.vue`; backend side `src-tauri/src/minimax_media.rs` / `stepfun_media.rs` |

---

*Last updated: 2026-11-04. Keep this file in sync with major architectural changes.*
