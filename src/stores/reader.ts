import { defineStore } from 'pinia'
import { ref, computed, shallowRef } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { Highlight, HighlightTombstone, ReadingState } from '../types'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { recordPaperAccess } from '../utils/recentPapers'

/** What a tab shows. Absent on persisted tabs written before feature tabs were
 *  folded in here, which were all papers — hence `paper` as the implied default. */
export type TabKind = 'paper' | 'canvas' | 'snippets' | 'writing'

export interface Tab {
  /** Unique tab key. Papers use the bare paper slug — unchanged, so state
   *  persisted before feature tabs existed still loads — and feature tabs use
   *  `${kind}:${refId}`, which can't collide with a slug. */
  slug: string
  title: string
  /** Absent = 'paper'. See TabKind. */
  kind?: TabKind
  /** Canvas id / snippet-library id / writing-list id. Papers: absent. */
  refId?: string
  /** Main document format (see PaperMeta.file_type). Absent = pdf.
   *  Tabs persisted before this field existed lack it — MainView falls back
   *  to the library index when routing to a viewer. */
  fileType?: string
  /** Chrome-style tab group this tab belongs to. Absent = ungrouped. */
  groupId?: string
}

export function tabKind(tab: Tab): TabKind {
  return tab.kind ?? 'paper'
}

/** The `slug` a feature tab is filed under. */
export function featureTabKey(kind: Exclude<TabKind, 'paper'>, refId: string): string {
  return `${kind}:${refId}`
}

/** Chrome's tab-group palette. */
export const TAB_GROUP_COLORS = [
  'grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange',
] as const
export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number]

export interface TabGroup {
  id: string
  /** Empty name renders as a bare colour dot, like Chrome. */
  name: string
  color: TabGroupColor
  collapsed: boolean
}

interface PersistedTabs {
  tabs: Tab[]
  /** Persisted under the old name; holds the active tab's key, whatever its kind. */
  activeSlug: string | null
  groups: TabGroup[]
}

/** Same JSON content, ignoring key order (local and disk copies build their
 *  objects in different orders). */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return stableJson(a) === stableJson(b)
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, (v as Record<string, unknown>)[k]]))
      : v)
}

export const useReaderStore = defineStore('reader', () => {
  const tabs      = ref<Tab[]>([])
  const tabGroups = ref<TabGroup[]>([])

  // The active tab's key, of any kind — null means the permanent home tab.
  const activeKey = ref<string | null>(null)
  const activeTab = computed<Tab | null>(() =>
    tabs.value.find(t => t.slug === activeKey.value) ?? null)

  // The active PAPER's slug, or null when a feature tab (or home) is active.
  // Everything that asks "is a paper open?" reads this, so feature tabs joining
  // the same list stayed invisible to those checks.
  const activeSlug = computed<string | null>(() => {
    const tab = activeTab.value
    return tab && tabKind(tab) === 'paper' ? tab.slug : null
  })

  // Backward-compat computed props (PdfViewer uses these)
  const openSlug  = computed(() => activeSlug.value)
  const openTitle = computed(() => activeTab.value?.title ?? '')

  // Per-slug state, keyed by slug and kept across tab switches. This lets each
  // tab's PdfViewer be preserved (via <KeepAlive>) and switched to instantly:
  // its highlights/reading-state are still here, so nothing reloads from disk.
  const pdfDoc              = shallowRef<PDFDocumentProxy | null>(null) // active tab's doc
  const highlightsBySlug    = ref<Record<string, Highlight[]>>({})
  // Deletes made this session, sent with every save so the backend can propagate
  // them across a synced library (union-by-id merge would otherwise resurrect a
  // highlight another machine still has). Cleared when the tab's state is freed.
  const highlightTombstones = ref<Record<string, HighlightTombstone[]>>({})
  const highlightRoots = new Map<string, string>()
  const readingStateBySlug  = ref<Record<string, ReadingState | null>>({})
  // Transient commands aimed at the currently-active viewer.
  const scrollToHighlightId = ref<string | null>(null)
  const pendingPageJump     = ref<number | null>(null)
  let tabSaveChain: Promise<unknown> = Promise.resolve()

  const EMPTY_HIGHLIGHTS: Highlight[] = []
  // Active-tab views — the right sidebar / highlights tab read these.
  const highlights = computed<Highlight[]>(() =>
    activeSlug.value ? (highlightsBySlug.value[activeSlug.value] ?? EMPTY_HIGHLIGHTS) : EMPTY_HIGHLIGHTS)
  const readingState = computed<ReadingState | null>(() =>
    activeSlug.value ? (readingStateBySlug.value[activeSlug.value] ?? null) : null)

  // Per-slug accessors — each PdfViewer reads its OWN tab's data (not the active
  // tab's) so a backgrounded viewer keeps showing the right highlights.
  function highlightsFor(slug: string): Highlight[] {
    return highlightsBySlug.value[slug] ?? EMPTY_HIGHLIGHTS
  }
  function readingStateFor(slug: string): ReadingState | null {
    return readingStateBySlug.value[slug] ?? null
  }

  // Free a tab's cached per-slug state. Called when the viewer instance is
  // actually destroyed (evicted from KeepAlive / closed) or its paper is gone.
  function discardTabState(slug: string) {
    highlightRoots.delete(slug)
    if (slug in highlightsBySlug.value) {
      const next = { ...highlightsBySlug.value }; delete next[slug]; highlightsBySlug.value = next
    }
    if (slug in highlightTombstones.value) {
      const next = { ...highlightTombstones.value }; delete next[slug]; highlightTombstones.value = next
    }
    if (slug in readingStateBySlug.value) {
      const next = { ...readingStateBySlug.value }; delete next[slug]; readingStateBySlug.value = next
    }
  }

  // ── Tab groups ──────────────────────────────────────────────────────────────
  // Two invariants, both borrowed from Chrome, are maintained by
  // `normalizeGroups()` after every mutation:
  //   1. a group's members are contiguous in `tabs`, anchored where its first
  //      member sits — so a group can be drawn as one continuous sleeve;
  //   2. a group with no members ceases to exist.

  function groupById(id: string | null | undefined): TabGroup | null {
    return id ? tabGroups.value.find(g => g.id === id) ?? null : null
  }

  function tabsInGroup(id: string): Tab[] {
    return tabs.value.filter(t => t.groupId === id)
  }

  function normalizeGroups() {
    const known = new Set(tabGroups.value.map(g => g.id))
    // A groupId with no group behind it (stale persisted state) means ungrouped.
    for (const tab of tabs.value) {
      if (tab.groupId && !known.has(tab.groupId)) delete tab.groupId
    }
    const emitted = new Set<string>()
    const ordered: Tab[] = []
    for (const tab of tabs.value) {
      if (!tab.groupId) { ordered.push(tab); continue }
      if (emitted.has(tab.groupId)) continue  // already pulled in with its group
      emitted.add(tab.groupId)
      ordered.push(...tabs.value.filter(t => t.groupId === tab.groupId))
    }
    if (ordered.some((t, i) => t !== tabs.value[i])) tabs.value = ordered
    if (tabGroups.value.some(g => !emitted.has(g.id))) {
      tabGroups.value = tabGroups.value.filter(g => emitted.has(g.id))
    }
  }

  /** Cycle the palette so consecutive new groups don't land on the same colour. */
  function nextGroupColor(): TabGroupColor {
    const used = new Set(tabGroups.value.map(g => g.color))
    return TAB_GROUP_COLORS.find(c => !used.has(c)) ?? TAB_GROUP_COLORS[tabGroups.value.length % TAB_GROUP_COLORS.length]
  }

  function createTabGroup(slugs: string[], name = '', color?: TabGroupColor): string | null {
    const members = slugs.filter(s => tabs.value.some(t => t.slug === s))
    if (!members.length) return null
    const group: TabGroup = {
      id: `tg_${crypto.randomUUID()}`,
      name,
      color: color ?? nextGroupColor(),
      collapsed: false,
    }
    tabGroups.value = [...tabGroups.value, group]
    for (const tab of tabs.value) {
      if (members.includes(tab.slug)) tab.groupId = group.id
    }
    normalizeGroups()
    return group.id
  }

  function setTabGroup(slug: string, groupId: string | null) {
    const tab = tabs.value.find(t => t.slug === slug)
    if (!tab) return
    if (groupId && !groupById(groupId)) return
    if (groupId) {
      tab.groupId = groupId
      // Joining a collapsed group would make the tab vanish; open it instead.
      const group = groupById(groupId)
      if (group?.collapsed && activeKey.value === slug) group.collapsed = false
    } else {
      delete tab.groupId
    }
    normalizeGroups()
  }

  function renameTabGroup(id: string, name: string) {
    const group = groupById(id)
    if (group) group.name = name
  }

  function setTabGroupColor(id: string, color: TabGroupColor) {
    const group = groupById(id)
    if (group) group.color = color
  }

  function setTabGroupCollapsed(id: string, collapsed: boolean) {
    const group = groupById(id)
    if (!group || group.collapsed === collapsed) return
    group.collapsed = collapsed
    // Collapsing the group holding the active tab would hide what's on screen,
    // so hand activation to the nearest tab outside it (Chrome does the same).
    if (collapsed && activeTab.value) {
      const active = activeTab.value
      if (active.groupId === id) {
        const idx = tabs.value.indexOf(active)
        const outside = [...tabs.value.slice(idx + 1), ...tabs.value.slice(0, idx).reverse()]
          .find(t => t.groupId !== id)
        activeKey.value = outside?.slug ?? null
      }
    }
  }

  function toggleTabGroupCollapsed(id: string) {
    setTabGroupCollapsed(id, !groupById(id)?.collapsed)
  }

  /** Dissolve the group, keeping its tabs open and in place. */
  function ungroupTabs(id: string) {
    for (const tab of tabs.value) {
      if (tab.groupId === id) delete tab.groupId
    }
    tabGroups.value = tabGroups.value.filter(g => g.id !== id)
    normalizeGroups()
  }

  function closeTabGroup(id: string) {
    for (const tab of tabsInGroup(id)) closeTab(tab.slug)
    normalizeGroups()
  }

  /** A tab becoming active must be visible, so open its group if collapsed. */
  function revealTab(slug: string) {
    const group = groupById(tabs.value.find(t => t.slug === slug)?.groupId)
    if (group?.collapsed) group.collapsed = false
  }

  function openPaper(slug: string, title: string, fileType?: string) {
    recordPaperAccess(slug)
    const existing = tabs.value.find(t => t.slug === slug)
    if (!existing) {
      tabs.value.push({ slug, title, fileType })
    } else {
      existing.title = title  // update title in case it changed
      if (fileType && !existing.fileType) existing.fileType = fileType
    }
    activeKey.value = slug
    revealTab(slug)
  }

  /**
   * Open (or re-focus) a canvas / snippet-library / writing tab. These live in
   * the same list as paper tabs so they inherit ordering, grouping and
   * persistence — the whole point of keying them into `tabs`.
   */
  function openFeatureTab(kind: Exclude<TabKind, 'paper'>, refId: string, title: string) {
    const key = featureTabKey(kind, refId)
    const existing = tabs.value.find(t => t.slug === key)
    if (!existing) tabs.value.push({ slug: key, title, kind, refId })
    else existing.title = title   // the canvas/list may have been renamed
    activeKey.value = key
    revealTab(key)
  }

  /** Tabs of one feature kind, in tab-bar order. */
  function featureTabs(kind: Exclude<TabKind, 'paper'>): Tab[] {
    return tabs.value.filter(t => t.kind === kind)
  }

  function replacePaperSlug(oldSlug: string, newSlug: string, title?: string) {
    const existing = tabs.value.find(t => t.slug === oldSlug)
    if (existing) {
      existing.slug = newSlug
      if (title) existing.title = title
    }
    if (activeKey.value === oldSlug) {
      activeKey.value = newSlug
    }
  }

  function switchTab(slug: string) {
    if (activeKey.value === slug) return
    if (!tabs.value.find(t => t.slug === slug)) return
    // Note: switching to an already-open tab is NOT a new "open" — recency is
    // recorded only in openPaper, so "最近阅读" stays ordered by open order.
    activeKey.value = slug
    revealTab(slug)
  }

  function closeTab(slug: string) {
    const idx = tabs.value.findIndex(t => t.slug === slug)
    if (idx === -1) return
    tabs.value.splice(idx, 1)
    if (activeKey.value === slug) {
      // The neighbour taking over may be a feature tab; MainView follows
      // `activeTab`, so the centre pane switches workspace along with it.
      const next = tabs.value[Math.min(idx, tabs.value.length - 1)]
      activeKey.value = next?.slug ?? null
      if (activeKey.value) revealTab(activeKey.value)
    }
    // Closing the last member retires the group.
    normalizeGroups()
    // Note: per-slug state is freed when the viewer instance is actually
    // destroyed (see PdfViewer's discardTabState on unmount), NOT here — the
    // KeepAlive'd instance may linger in cache and be reused if reopened.
  }

  function closePaper() {
    if (activeSlug.value) closeTab(activeSlug.value)
  }

  /** Hand activation back to the permanent home tab. */
  function showList() {
    activeKey.value = null
  }

  function reorderTabs(fromIdx: number, insertBefore: number) {
    if (fromIdx === insertBefore || fromIdx + 1 === insertBefore) return
    const arr = [...tabs.value]
    const [item] = arr.splice(fromIdx, 1)
    const adjusted = fromIdx < insertBefore ? insertBefore - 1 : insertBefore
    arr.splice(adjusted, 0, item)
    // Where a tab lands decides its group, as in Chrome: dropped between two
    // members of the same group it joins them; dropped anywhere else it comes
    // out — except when nudged around inside the group it already belongs to.
    const prev = arr[adjusted - 1]
    const next = arr[adjusted + 1]
    const between = prev?.groupId && prev.groupId === next?.groupId ? prev.groupId : undefined
    const stayingHome = item.groupId && (prev?.groupId === item.groupId || next?.groupId === item.groupId)
      ? item.groupId
      : undefined
    const target = between ?? stayingHome
    if (target) item.groupId = target
    else delete item.groupId
    tabs.value = arr
    normalizeGroups()
  }

  /** Move a whole group (chip + members) so it starts at `insertBefore`. */
  function reorderTabGroup(groupId: string, insertBefore: number) {
    const members = tabsInGroup(groupId)
    if (!members.length) return
    const rest = tabs.value.filter(t => t.groupId !== groupId)
    // `insertBefore` indexes the full list; translate it to the list without
    // the group by discounting the members that sit before it.
    const removedBefore = tabs.value.slice(0, insertBefore).filter(t => t.groupId === groupId).length
    const at = Math.max(0, Math.min(rest.length, insertBefore - removedBefore))
    rest.splice(at, 0, ...members)
    tabs.value = rest
    normalizeGroups()
  }

  /** Remove any PAPER tabs whose slugs are no longer in the library paper list.
   *  Feature tabs are deliberately untouched — they aren't papers, and this runs
   *  on every library load, so including them would wipe them all. They get
   *  pruned against their own targets by `pruneFeatureTabs`. */
  function pruneStaleTabs(validSlugs: Set<string>) {
    const isStale = (t: Tab) => tabKind(t) === 'paper' && !validSlugs.has(t.slug)
    const removed = tabs.value.filter(isStale)
    if (!removed.length) return
    tabs.value = tabs.value.filter(t => !isStale(t))
    removed.forEach(t => discardTabState(t.slug))
    if (removed.some(t => t.slug === activeKey.value)) {
      activeKey.value = tabs.value[0]?.slug ?? null
    }
    normalizeGroups()
  }

  /** Drop feature tabs whose target is gone (canvas / library / list deleted). */
  function pruneFeatureTabs(kind: Exclude<TabKind, 'paper'>, validIds: Set<string>) {
    const isStale = (t: Tab) => t.kind === kind && !validIds.has(t.refId ?? '')
    const removed = tabs.value.filter(isStale)
    if (!removed.length) return
    tabs.value = tabs.value.filter(t => !isStale(t))
    if (removed.some(t => t.slug === activeKey.value)) {
      activeKey.value = tabs.value[0]?.slug ?? null
    }
    normalizeGroups()
  }

  function _tabKey(libraryPath: string) {
    return `argus:tabs:${libraryPath}`
  }

  function saveTabs(libraryPath: string) {
    try {
      const snapshot = JSON.parse(JSON.stringify({
        tabs: tabs.value,
        activeSlug: activeKey.value,
        groups: tabGroups.value,
      })) as PersistedTabs
      localStorage.setItem(_tabKey(libraryPath), JSON.stringify(snapshot))
      tabSaveChain = tabSaveChain
        .catch(() => undefined)
        .then(() => invoke('patch_library_ui_state', {
          root: libraryPath,
          patch: { version: 1, tabs: snapshot },
        }))
        .catch(e => console.error('[reader] save ui_state tabs failed:', e))
    } catch {}
  }

  /** `groups` is absent in state written before tab groups existed. */
  function normalizePersistedGroups(value: unknown): TabGroup[] {
    if (!Array.isArray(value)) return []
    return value
      .filter((g): g is TabGroup => !!g && typeof g === 'object' && typeof (g as TabGroup).id === 'string')
      .map(g => ({
        id: g.id,
        name: typeof g.name === 'string' ? g.name : '',
        color: TAB_GROUP_COLORS.includes(g.color) ? g.color : 'grey',
        collapsed: !!g.collapsed,
      }))
  }

  /** A `kind` we don't recognise (hand-edited or newer state) would render as a
   *  tab nothing can show, so it falls back to a paper tab. */
  function normalizePersistedTabs(value: unknown): Tab[] {
    if (!Array.isArray(value)) return []
    const kinds: TabKind[] = ['paper', 'canvas', 'snippets', 'writing']
    return value
      .filter((t): t is Tab => !!t && typeof t === 'object' && typeof (t as Tab).slug === 'string')
      .map(t => {
        const kind = t.kind && kinds.includes(t.kind) ? t.kind : 'paper'
        // A feature tab with no target can't be routed anywhere — demote it too.
        return kind === 'paper' || !t.refId
          ? { ...t, kind: undefined, refId: undefined }
          : { ...t, kind }
      })
  }

  function applyPersisted(state: PersistedTabs) {
    tabs.value = state.tabs
    activeKey.value = state.activeSlug
    tabGroups.value = state.groups
    // Drops dangling groupIds and restores contiguity, so hand-edited or
    // pre-groups state still lands in a consistent shape.
    normalizeGroups()
    if (activeKey.value) revealTab(activeKey.value)
  }

  async function loadTabs(libraryPath: string) {
    let legacyState: PersistedTabs | null = null
    try {
      const raw = localStorage.getItem(_tabKey(libraryPath))
      if (raw) {
        const state = JSON.parse(raw) as Partial<PersistedTabs>
        legacyState = {
          tabs: normalizePersistedTabs(state.tabs),
          activeSlug: typeof state.activeSlug === 'string' ? state.activeSlug : null,
          groups: normalizePersistedGroups(state.groups),
        }
      }
    } catch {}

    try {
      const uiState = await invoke<Record<string, unknown>>('get_library_ui_state', { root: libraryPath })
      const state = uiState.tabs as Partial<PersistedTabs> | undefined
      if (state && Array.isArray(state.tabs)) {
        applyPersisted({
          tabs: normalizePersistedTabs(state.tabs),
          activeSlug: typeof state.activeSlug === 'string' ? state.activeSlug : null,
          groups: normalizePersistedGroups(state.groups),
        })
        return
      }
      if (legacyState) {
        applyPersisted(legacyState)
        saveTabs(libraryPath)
        return
      }
    } catch (e) {
      console.error('[reader] load ui_state tabs failed:', e)
      if (legacyState) {
        applyPersisted(legacyState)
        return
      }
    }
    tabs.value = []
    activeKey.value = null
    tabGroups.value = []
  }

  function setPdfDoc(doc: PDFDocumentProxy, slug?: string) {
    // Guard against a slow async PDF load for a now-inactive tab clobbering the
    // freshly-switched tab's document. Only apply when the load's slug (if
    // provided) still matches the active tab.
    if (slug !== undefined && slug !== activeSlug.value) return
    pdfDoc.value = doc
  }

  function setHighlights(slug: string, hl: Highlight[]) {
    highlightsBySlug.value = { ...highlightsBySlug.value, [slug]: hl }
  }

  /** Fold records an approved agent write already saved (new, changed or
   *  retracted marks) into an open reader. Same rule as the disk merge: a
   *  local copy edited later than the agent's write wins, a pending local
   *  delete stays deleted, and a retraction loses only to a later local edit,
   *  so nothing unsaved is overwritten. Closed papers load from disk instead. */
  function mergeAgentHighlights(slug: string, incoming: Highlight[], removed: readonly HighlightTombstone[] = []) {
    if (!tabs.value.some(t => t.slug === slug)) return
    const deleted = new Set((highlightTombstones.value[slug] ?? []).map(t => t.id))
    const merged = new Map((highlightsBySlug.value[slug] ?? []).map(h => [h.id, h]))
    for (const h of incoming) {
      const local = merged.get(h.id)
      if (!deleted.has(h.id) && (!local || (h.updated_at ?? h.created_at) > (local.updated_at ?? local.created_at))) {
        merged.set(h.id, h)
      }
    }
    const retracted = removed.filter(t => {
      const local = merged.get(t.id)
      return !local || (local.updated_at ?? local.created_at) <= t.deleted_at
    })
    if (retracted.length) {
      const ids = new Set(retracted.map(t => t.id))
      for (const id of ids) merged.delete(id)
      highlightTombstones.value = {
        ...highlightTombstones.value,
        [slug]: [...(highlightTombstones.value[slug] ?? []).filter(t => !ids.has(t.id)), ...retracted],
      }
    }
    setHighlights(slug, [...merged.values()])
  }

  function setReadingState(slug: string, rs: ReadingState | null) {
    readingStateBySlug.value = { ...readingStateBySlug.value, [slug]: rs }
  }

  async function saveHighlights() {
    const slug = activeSlug.value
    if (!slug) return
    try {
      await invoke('save_highlights', {
        slug,
        highlights: highlightsBySlug.value[slug] ?? [],
        tombstones: highlightTombstones.value[slug] ?? [],
        expectedRoot: highlightRoots.get(slug),
      })
    } catch (e) {
      console.error('Failed to save highlights:', e)
    }
  }

  // add/update/remove act on the active tab — only the visible viewer and the
  // sidebar (which mirror the active tab) ever mutate highlights.
  //
  // A selection across a page break is several records (see utils/highlightGroups),
  // so every mutation has a batch form: ONE in-memory swap, ONE save, ONE shared
  // timestamp. Looping the single-record versions would save N times and leave a
  // half-applied group on disk (and synced to another machine) between the calls.
  function addHighlights(list: Highlight[]) {
    const slug = activeSlug.value
    if (!slug || list.length === 0) return
    setHighlights(slug, [...(highlightsBySlug.value[slug] ?? []), ...list])
    saveHighlights()
  }

  function addHighlight(h: Highlight) {
    addHighlights([h])
  }

  function updateHighlights(
    ids: readonly string[],
    changes: Partial<Pick<Highlight, 'note' | 'color' | 'style' | 'keep_line_breaks' | 'start_offset' | 'end_offset'>>,
  ) {
    const slug = activeSlug.value
    if (!slug || ids.length === 0) return
    const target = new Set(ids)
    // Stamp the edit time so a concurrent edit on another machine resolves
    // last-writer-wins (and a re-edit can beat an older delete).
    const edited = { ...changes, updated_at: new Date().toISOString() }
    setHighlights(slug, (highlightsBySlug.value[slug] ?? []).map(h => target.has(h.id) ? { ...h, ...edited } : h))
    saveHighlights()
  }

  function updateHighlight(
    id: string,
    changes: Partial<Pick<Highlight, 'note' | 'color' | 'style' | 'keep_line_breaks' | 'start_offset' | 'end_offset'>>,
  ) {
    updateHighlights([id], changes)
  }

  function removeHighlights(ids: readonly string[]) {
    const slug = activeSlug.value
    if (!slug || ids.length === 0) return
    const target = new Set(ids)
    // Record a tombstone per id so the delete survives the cross-machine union merge.
    const deleted_at = new Date().toISOString()
    highlightTombstones.value = {
      ...highlightTombstones.value,
      [slug]: [
        ...(highlightTombstones.value[slug] ?? []).filter(t => !target.has(t.id)),
        ...ids.map((id): HighlightTombstone => ({ id, deleted_at })),
      ],
    }
    setHighlights(slug, (highlightsBySlug.value[slug] ?? []).filter(h => !target.has(h.id)))
    saveHighlights()
  }

  function removeHighlight(id: string) {
    removeHighlights([id])
  }

  function jumpToHighlight(id: string) {
    scrollToHighlightId.value = id
  }

  /**
   * Re-read a paper's disk-backed state after it changed outside this app
   * (typically synced in from another machine).
   *
   * Only papers with an open tab are refreshed — everything else is read fresh
   * when its tab opens anyway. Highlights and reading state are both written
   * whole-file, so the sync already resolved them last-writer-wins on disk;
   * picking up the winner is strictly better than showing a version that no
   * longer exists anywhere. Notes are deliberately NOT touched: they can be open
   * in an editor with unsaved keystrokes, and clobbering those loses work that
   * was never on disk to begin with.
   */
  async function reloadFromDisk(slug: string, expectedRoot?: string) {
    if (!tabs.value.some(t => t.slug === slug)) return
    if (expectedRoot) highlightRoots.set(slug, expectedRoot)
    try {
      const [hl, rs] = await Promise.all([
        invoke<Highlight[]>('get_highlights', { slug, expectedRoot }),
        invoke<ReadingState | null>('get_reading_state', { slug }),
      ])
      // Keep local deletes whose tombstone may not have landed on disk yet, so a
      // sync-in from another machine can't momentarily resurrect them here.
      const pending = new Set((highlightTombstones.value[slug] ?? []).map(t => t.id))
      const highlights = pending.size ? hl.filter(h => !pending.has(h.id)) : hl
      // Every window focus reloads every open tab. Replacing unchanged data made
      // each open viewer rebuild the highlight layers of all its pages.
      if (!sameData(highlightsBySlug.value[slug], highlights)) setHighlights(slug, highlights)
      if (!sameData(readingStateBySlug.value[slug], rs)) setReadingState(slug, rs)
    } catch (e) {
      console.error(`[reader] reload ${slug} after external change failed:`, e)
    }
  }

  // `slug` names whose position it is, and it is required on purpose. A viewer that is being
  // backgrounded runs after the active tab already changed, so a default of "the active tab" would
  // file its position under the tab being switched TO (EbookViewer did exactly that). Making the
  // caller say whose position this is turns a forgotten argument into a type error.
  async function persistReadingState(rs: ReadingState, slug: string) {
    if (!slug) return
    setReadingState(slug, rs)
    try {
      await invoke('update_reading_state', { slug, readingState: rs })
    } catch (e) {
      console.error('Failed to save reading state:', e)
    }
  }

  return {
    tabs,
    activeSlug,
    activeKey,
    activeTab,
    tabGroups,
    groupById,
    tabsInGroup,
    createTabGroup,
    setTabGroup,
    renameTabGroup,
    setTabGroupColor,
    setTabGroupCollapsed,
    toggleTabGroupCollapsed,
    ungroupTabs,
    closeTabGroup,
    reorderTabGroup,
    openSlug,
    openTitle,
    pdfDoc,
    highlights,
    readingState,
    highlightsFor,
    readingStateFor,
    discardTabState,
    scrollToHighlightId,
    pendingPageJump,
    openPaper,
    openFeatureTab,
    featureTabs,
    replacePaperSlug,
    pruneStaleTabs,
    pruneFeatureTabs,
    switchTab,
    closeTab,
    closePaper,
    showList,
    reorderTabs,
    saveTabs,
    loadTabs,
    setPdfDoc,
    setHighlights,
    setReadingState,
    saveHighlights,
    addHighlight,
    addHighlights,
    updateHighlight,
    updateHighlights,
    removeHighlight,
    removeHighlights,
    jumpToHighlight,
    persistReadingState,
    reloadFromDisk,
    mergeAgentHighlights,
  }
})
