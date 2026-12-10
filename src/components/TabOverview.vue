<script setup lang="ts">
// 标签总览: every open tab as a card, with what the reader last saw on it.
// Opened from the tab bar's button or ⇧⌘\ (Safari's "Show All Tabs"); it takes
// no room while closed. Cards follow the tab strip's order, with each tab group
// as its own section, so a collapsed group's tabs are one click away too.
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Icon } from '@iconify/vue'
import { useReaderStore, tabKind, type Tab, type TabGroup } from '../stores/reader'
import { useLibraryStore } from '../stores/library'
import { useSelectionStore } from '../stores/selection'
import { useCollectionsStore } from '../stores/collections'
import { listById } from '../stores/writing'
import { snippets } from '../stores/snippetLibrary'
import { isEbookFileType, type PaperIndexEntry } from '../types'
import { tabEmoji, tabIcon, tabLabel, TAB_GROUP_HEX } from '../utils/tabDisplay'
import { captureTabSnapshot, ensurePageThumbnail, pruneTabSnapshots, tabSnapshot } from '../utils/tabSnapshots'
import { loadTabPreviews, pruneTabPreviews, tabPreview, type CanvasMiniature, type PreviewRequest } from '../utils/tabPreviews'
import { filterRecentlyRead } from '../utils/recentPapers'
import { titleInitialCaps } from '../utils/text'

const props = defineProps<{ open: boolean; homeTitle: string }>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const reader = useReaderStore()
const library = useLibraryStore()
const selection = useSelectionStore()
const collections = useCollectionsStore()

/** The permanent home tab's card key; no tab key starts with NUL. */
const HOME_KEY = '\u0000home'

interface Card {
  key: string
  tab: Tab | null
  title: string
  icon: string
  emoji: string | null
  /** A PDF, so it can show a page thumbnail. */
  pdf: boolean
}

interface Section {
  key: string
  group: TabGroup | null
  cards: Card[]
}

const query = ref('')
const selectedKey = ref<string>(HOME_KEY)
const inputRef = ref<HTMLInputElement | null>(null)
const overlayRef = ref<HTMLElement | null>(null)
const bodyRef = ref<HTMLElement | null>(null)

const root = computed(() => library.currentPath)

function fileTypeOf(tab: Tab): string {
  return tab.fileType ?? library.papers.find(p => p.slug === tab.slug)?.file_type ?? 'pdf'
}

function isPdfTab(tab: Tab): boolean {
  return tabKind(tab) === 'paper' && !isEbookFileType(fileTypeOf(tab))
}

function isMarkdownTab(tab: Tab): boolean {
  return tabKind(tab) === 'paper' && fileTypeOf(tab) === 'md'
}

function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase()
}

const sections = computed<Section[]>(() => {
  const terms = normalize(query.value).split(/\s+/).filter(Boolean)
  const matches = (text: string) => {
    const haystack = normalize(text)
    return terms.every(term => haystack.includes(term))
  }

  const out: Section[] = [{ key: 'loose:0', group: null, cards: [] }]
  if (matches(props.homeTitle)) {
    out[0].cards.push({
      key: HOME_KEY,
      tab: null,
      title: props.homeTitle,
      icon: 'fluent:grid-24-regular',
      emoji: null,
      pdf: false,
    })
  }

  for (const tab of reader.tabs) {
    const group = tab.groupId ? reader.groupById(tab.groupId) ?? null : null
    let section = out[out.length - 1]
    if (group ? section.group?.id !== group.id : section.group) {
      section = { key: group ? `group:${group.id}` : `loose:${out.length}`, group, cards: [] }
      out.push(section)
    }
    const title = tabLabel(tab)
    // A group's name finds all of its tabs.
    if (!matches(`${title} ${group?.name ?? ''}`)) continue
    section.cards.push({
      key: tab.slug,
      tab,
      title,
      icon: tabIcon(tab),
      emoji: tabEmoji(tab),
      pdf: isPdfTab(tab),
    })
  }
  return out.filter(section => section.cards.length)
})

const cards = computed(() => sections.value.flatMap(section => section.cards))

function isActive(card: Card) {
  return card.key === HOME_KEY ? !reader.activeTab : card.key === reader.activeKey
}

// ── What each card's thumbnail shows ─────────────────────────────────────────

interface ListRow { title: string; meta: string }

/** A card's picture: a page image, a note's opening, a canvas in miniature or
 *  the first rows of a list. Nothing for tabs with none (ebooks): their icon. */
type Visual =
  | { kind: 'image'; url: string }
  | { kind: 'markdown'; html: string }
  | { kind: 'canvas'; canvas: CanvasMiniature }
  | { kind: 'list'; rows: ListRow[] }

const LIST_ROWS = 9

function paperRows(papers: PaperIndexEntry[]): ListRow[] {
  return papers.slice(0, LIST_ROWS).map(paper => ({
    title: titleInitialCaps(paper.title),
    meta: [paper.authors?.[0], paper.year].filter(Boolean).join(' · '),
  }))
}

/** The paper list under the home tab, as PaperList shows it by default. */
function homeRows(): ListRow[] {
  const nav = selection.activeNav
  if (nav === 'inbox' || nav === 'search') return []
  let list = nav === 'recent' ? filterRecentlyRead(library.papers)
    : nav === 'arxiv' ? collections.arxivPapers
    : nav.startsWith('collection:') && selection.activeCollectionId
      ? collections.listAllPapersInTree(selection.activeCollectionId)
      : library.papers
  const tag = selection.tagFilter ?? (nav.startsWith('tag:') ? nav.slice(4) : null)
  if (tag) list = list.filter(paper => paper.tags?.includes(tag))
  if (nav !== 'recent') list = [...list].sort((a, b) => b.added_at.localeCompare(a.added_at))
  return paperRows(list)
}

function featureRows(tab: Tab, papersById: Map<string, PaperIndexEntry>): ListRow[] {
  const kind = tabKind(tab)
  if (kind === 'writing') {
    const ids = listById(tab.refId ?? null)?.paper_ids ?? []
    return paperRows(ids.map(id => papersById.get(id)).filter((p): p is PaperIndexEntry => !!p))
  }
  if (kind === 'snippets') {
    return snippets.value
      .filter(snippet => snippet.libraryId === tab.refId)
      .slice(0, 6)
      .map(snippet => ({ title: snippet.text, meta: snippet.paperTitle }))
  }
  return []
}

/** Worked out once per change, not in the template, which re-renders often. */
const visuals = computed(() => {
  const out = new Map<string, Visual>()
  if (!props.open) return out
  const libraryRoot = root.value ?? ''
  const rows = homeRows()
  if (rows.length) out.set(HOME_KEY, { kind: 'list', rows })
  let papersById: Map<string, PaperIndexEntry> | null = null
  for (const tab of reader.tabs) {
    const kind = tabKind(tab)
    if (kind === 'writing' || kind === 'snippets') {
      papersById ??= new Map(library.papers.map(paper => [paper.id, paper]))
      const list = featureRows(tab, papersById)
      if (list.length) out.set(tab.slug, { kind: 'list', rows: list })
      continue
    }
    if (isPdfTab(tab)) {
      const url = tabSnapshot(libraryRoot, tab.slug)?.url
      if (url) out.set(tab.slug, { kind: 'image', url })
      continue
    }
    const preview = tabPreview(libraryRoot, tab.slug)
    if (preview?.kind === 'markdown') out.set(tab.slug, { kind: 'markdown', html: preview.html })
    else if (preview?.kind === 'canvas') out.set(tab.slug, { kind: 'canvas', canvas: preview.canvas })
  }
  return out
})

/** The card's visual as a list of zero or one, for a v-for that binds it once. */
function visualOf(key: string): Visual[] {
  const visual = visuals.value.get(key)
  return visual ? [visual] : []
}

function groupStyle(group: TabGroup | null) {
  return group ? { '--group-color': TAB_GROUP_HEX[group.color] } : undefined
}

// ── Opening ───────────────────────────────────────────────────────────────────

function previewRequests(): PreviewRequest[] {
  const requests: PreviewRequest[] = []
  for (const tab of reader.tabs) {
    if (tabKind(tab) === 'canvas' && tab.refId) requests.push({ key: tab.slug, kind: 'canvas', id: tab.refId })
    else if (isMarkdownTab(tab)) requests.push({ key: tab.slug, kind: 'markdown', id: tab.slug })
  }
  return requests
}

async function prepareThumbnails() {
  const libraryRoot = root.value
  if (!libraryRoot) return
  const openKeys = new Set(reader.tabs.map(tab => tab.slug))
  pruneTabSnapshots(libraryRoot, openKeys)
  pruneTabPreviews(libraryRoot, openKeys)
  // Notes and canvases are read again on each opening: they may have changed.
  const titles = new Map(library.papers.map(paper => [paper.id, titleInitialCaps(paper.title)]))
  void loadTabPreviews(libraryRoot, previewRequests(), id => titles.get(id),
    () => props.open && library.currentPath === libraryRoot)
  // The active tab is on screen under the overview: take it as it is now.
  if (reader.activeKey) await captureTabSnapshot(libraryRoot, reader.activeKey)
  if (!props.open || root.value !== libraryRoot) return
  for (const tab of reader.tabs) {
    if (!isPdfTab(tab) || tabSnapshot(libraryRoot, tab.slug)) continue
    // A card closed while its page renders keeps nothing.
    void ensurePageThumbnail(libraryRoot, tab.slug, () => props.open && library.currentPath === libraryRoot
      && reader.tabs.some(open => open.slug === tab.slug))
  }
}

watch(() => props.open, async open => {
  if (!open) return
  query.value = ''
  selectedKey.value = reader.activeKey ?? HOME_KEY
  await nextTick()
  inputRef.value?.focus()
  scrollSelectedIntoView()
  void prepareThumbnails()
}, { immediate: true })

// Another library's tabs replace these: nothing here refers to them any more.
watch(root, () => {
  if (props.open) emit('close')
})

// Filtering can hide the selected card: move to the first one still shown.
watch(cards, list => {
  if (!list.some(card => card.key === selectedKey.value)) selectedKey.value = list[0]?.key ?? HOME_KEY
})

// ── Actions ───────────────────────────────────────────────────────────────────

function activate(card: Card) {
  if (card.key === HOME_KEY) reader.showList()
  else reader.switchTab(card.key)
  emit('close')
}

function closeCard(card: Card) {
  if (!card.tab) return
  if (selectedKey.value === card.key) {
    const list = cards.value
    const at = list.findIndex(c => c.key === card.key)
    selectedKey.value = (list[at + 1] ?? list[at - 1])?.key ?? HOME_KEY
  }
  reader.closeTab(card.key)
  if (root.value) {
    const openKeys = new Set(reader.tabs.map(tab => tab.slug))
    pruneTabSnapshots(root.value, openKeys)
    pruneTabPreviews(root.value, openKeys)
  }
  inputRef.value?.focus()
}

/**
 * A press on empty space does nothing: it neither closes the overview nor takes
 * focus from the search field, so typing and the arrow keys keep working.
 * Esc, the × button, the title-bar button or choosing a tab close it.
 */
function onBackdropMouseDown(e: MouseEvent) {
  const target = e.target as HTMLElement
  if (target.closest('input, button, .tov-card')) return
  // A press on the list's own scrollbar scrolls it.
  const body = bodyRef.value
  if (target === body && (e.offsetX >= body.clientWidth || e.offsetY >= body.clientHeight)) return
  e.preventDefault()
}

// ── Keyboard ──────────────────────────────────────────────────────────────────

function isEditable(el: HTMLElement): boolean {
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
}

/**
 * A click on the tab strip above (folding a group, a tab's ×) leaves this open
 * but takes the focus with it, and Esc, the arrows and typing would go to the
 * reader underneath. Bring the focus back, unless it went to another field (a
 * dialog over this one, renaming a group) or to another window.
 */
function onFocusOut(e: FocusEvent) {
  const next = e.relatedTarget as Node | null
  if (next && overlayRef.value?.contains(next)) return
  void nextTick(() => {
    if (!props.open || !document.hasFocus()) return
    const active = document.activeElement as HTMLElement | null
    if (active && (overlayRef.value?.contains(active) || (active !== document.body && isEditable(active)))) return
    inputRef.value?.focus({ preventScroll: true })
  })
}

function cardElement(key: string): HTMLElement | null {
  for (const el of bodyRef.value?.querySelectorAll<HTMLElement>('[data-card-key]') ?? []) {
    if (el.dataset.cardKey === key) return el
  }
  return null
}

function scrollSelectedIntoView() {
  cardElement(selectedKey.value)?.scrollIntoView({ block: 'nearest' })
}

function select(key: string | undefined) {
  if (!key) return
  selectedKey.value = key
  nextTick(scrollSelectedIntoView)
}

function moveInOrder(step: number) {
  const list = cards.value
  const at = list.findIndex(card => card.key === selectedKey.value)
  select(list[Math.min(list.length - 1, Math.max(0, at + step))]?.key)
}

/** ↑/↓: the nearest card in the next row up or down, across section breaks. */
function moveByRow(direction: 1 | -1) {
  const current = cardElement(selectedKey.value)?.getBoundingClientRect()
  if (!current) return moveInOrder(direction)
  const centre = current.left + current.width / 2
  let best: { key: string; dy: number; dx: number } | null = null
  for (const el of bodyRef.value?.querySelectorAll<HTMLElement>('[data-card-key]') ?? []) {
    const box = el.getBoundingClientRect()
    const dy = (box.top - current.top) * direction
    if (dy < 4) continue
    const dx = Math.abs(box.left + box.width / 2 - centre)
    if (!best || dy < best.dy - 4 || (Math.abs(dy - best.dy) <= 4 && dx < best.dx)) {
      best = { key: el.dataset.cardKey!, dy, dx }
    }
  }
  if (best) select(best.key)
}

function onKeydown(e: KeyboardEvent) {
  // ⌘F / ⌘G would open the reader's own search under this panel and take the
  // focus there: here they mean this search field.
  const key = e.key.toLowerCase()
  if ((e.metaKey || e.ctrlKey) && !e.altKey && (key === 'f' || key === 'g')) {
    e.preventDefault()
    e.stopPropagation()
    inputRef.value?.focus()
    inputRef.value?.select()
    return
  }
  // App shortcuts (⇧⌘\ to close this, ⌘, for settings) still reach the window;
  // plain keys are this panel's, not the reader's underneath.
  if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
  // WebKit sends the Enter that confirms an IME candidate after compositionend,
  // with isComposing false but keyCode 229: it must not open a tab.
  if (e.isComposing || e.keyCode === 229) return
  switch (e.key) {
    case 'Escape':
      e.preventDefault()
      emit('close')
      return
    case 'Enter': {
      e.preventDefault()
      const card = cards.value.find(c => c.key === selectedKey.value)
      if (card) activate(card)
      return
    }
    case 'ArrowDown':
    case 'ArrowUp':
      e.preventDefault()
      moveByRow(e.key === 'ArrowDown' ? 1 : -1)
      return
    case 'ArrowLeft':
    case 'ArrowRight':
      // With a search typed, ←/→ move the caret in it.
      if (query.value) return
      e.preventDefault()
      moveInOrder(e.key === 'ArrowRight' ? 1 : -1)
      return
    case 'Tab':
      e.preventDefault()
      moveInOrder(e.shiftKey ? -1 : 1)
  }
}

const total = computed(() => reader.tabs.length)

/** The key legend along the bottom edge. */
const legend = computed(() => [
  { keys: ['↑', '↓', '←', '→'], label: t('tabOverview.hintMove') },
  { keys: ['↩'], label: t('tabOverview.hintOpen') },
  { keys: ['esc'], label: t('tabOverview.hintClose') },
  { keys: [t('tabOverview.middleClick')], label: t('tabOverview.hintCloseTab') },
])
</script>

<template>
  <Teleport to="body">
    <Transition name="tab-overview">
      <div
        v-if="props.open"
        ref="overlayRef"
        class="tab-overview"
        role="dialog"
        aria-modal="true"
        :aria-label="t('tabOverview.title')"
        @keydown="onKeydown"
        @focusout="onFocusOut"
        @mousedown="onBackdropMouseDown"
      >
        <div class="tov-header">
          <label class="tov-search">
            <Icon icon="fluent:search-24-regular" width="16" height="16" />
            <input
              ref="inputRef"
              v-model="query"
              type="text"
              spellcheck="false"
              autocomplete="off"
              :placeholder="t('tabOverview.search')"
            />
            <span class="tov-count">{{ t('tabOverview.count', { n: total }, total) }}</span>
          </label>
          <button class="tov-close" :title="t('tabOverview.closeOverview')" @click="emit('close')">
            <Icon icon="fluent:dismiss-24-regular" width="16" height="16" />
          </button>
        </div>

        <svg class="tov-defs" aria-hidden="true">
          <defs>
            <marker id="tov-mini-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" class="mini-arrow-head" />
            </marker>
          </defs>
        </svg>

        <div ref="bodyRef" class="tov-body">
          <div class="tov-sections">
            <section
              v-for="section in sections"
              :key="section.key"
              class="tov-section"
              :class="{ 'tov-group': section.group }"
              :style="groupStyle(section.group)"
            >
              <header v-if="section.group" class="tov-group-head">
                <span class="tov-group-chip">
                  <span v-if="section.group.name" class="tov-group-name">{{ section.group.name }}</span>
                  <span v-else class="tov-group-name tov-group-unnamed">{{ t('tabOverview.unnamedGroup') }}</span>
                  <span class="tov-group-count">{{ section.cards.length }}</span>
                </span>
              </header>
              <div class="tov-grid">
                <div
                  v-for="card in section.cards"
                  :key="card.key"
                  class="tov-card"
                  :class="{ active: isActive(card), selected: card.key === selectedKey }"
                  :data-card-key="card.key"
                  :title="card.title"
                  role="button"
                  @mousedown.prevent
                  @click="activate(card)"
                  @click.middle.prevent="closeCard(card)"
                >
                  <div class="tov-thumb" :data-visual="visuals.get(card.key)?.kind">
                    <template v-for="visual in visualOf(card.key)" :key="visual.kind">
                      <img
                        v-if="visual.kind === 'image'"
                        class="tab-overview-page"
                        :src="visual.url"
                        alt=""
                        draggable="false"
                      />
                      <div v-else-if="visual.kind === 'markdown'" class="tov-mini tov-mini-doc">
                        <div class="tov-mini-zoom markdown-body" v-html="visual.html" />
                      </div>
                      <svg
                        v-else-if="visual.kind === 'canvas'"
                        class="tov-mini-canvas"
                        :viewBox="visual.canvas.viewBox"
                        preserveAspectRatio="xMidYMid meet"
                      >
                        <path
                          v-for="(edge, i) in visual.canvas.edges"
                          :key="'e' + i"
                          class="mini-edge"
                          :d="edge.d"
                          :style="edge.color ? { stroke: edge.color } : undefined"
                        />
                        <template v-for="(item, i) in visual.canvas.items" :key="i">
                          <g v-if="item.type === 'card'">
                            <rect
                              class="mini-card"
                              :x="item.x" :y="item.y" :width="item.w" :height="item.h" rx="10"
                              :style="item.color ? { stroke: item.color } : undefined"
                            />
                            <text class="mini-card-title" :x="item.x + 12" :y="item.y + 24">
                              <tspan v-for="(line, j) in item.lines" :key="j" :x="item.x + 12" :dy="j ? 17 : 0">{{ line }}</tspan>
                            </text>
                          </g>
                          <text
                            v-else-if="item.type === 'text'"
                            class="mini-text"
                            :x="item.x" :y="item.y + item.size"
                            :font-size="item.size"
                            :font-weight="item.bold ? 700 : 400"
                            :style="item.color ? { fill: item.color } : undefined"
                          >
                            <tspan v-for="(line, j) in item.lines" :key="j" :x="item.x" :dy="j ? item.size * 1.35 : 0">{{ line }}</tspan>
                          </text>
                          <g v-else-if="item.type === 'shape'">
                            <ellipse
                              v-if="item.kind === 'ellipse'"
                              class="mini-shape"
                              :cx="item.x + item.w / 2" :cy="item.y + item.h / 2" :rx="item.w / 2" :ry="item.h / 2"
                              :style="{ fill: item.fill, stroke: item.stroke }"
                            />
                            <polygon
                              v-else-if="item.kind === 'diamond'"
                              class="mini-shape"
                              :points="`${item.x + item.w / 2},${item.y} ${item.x + item.w},${item.y + item.h / 2} ${item.x + item.w / 2},${item.y + item.h} ${item.x},${item.y + item.h / 2}`"
                              :style="{ fill: item.fill, stroke: item.stroke }"
                            />
                            <rect
                              v-else
                              class="mini-shape"
                              :x="item.x" :y="item.y" :width="item.w" :height="item.h" rx="6"
                              :style="{ fill: item.fill, stroke: item.stroke }"
                            />
                            <text class="mini-text" text-anchor="middle" font-size="14" :x="item.x + item.w / 2" :y="item.y + item.h / 2 - (item.lines.length - 1) * 9 + 5">
                              <tspan v-for="(line, j) in item.lines" :key="j" :x="item.x + item.w / 2" :dy="j ? 18 : 0">{{ line }}</tspan>
                            </text>
                          </g>
                          <polyline
                            v-else-if="item.type === 'line'"
                            class="mini-edge"
                            :points="item.points"
                            :marker-end="item.arrow ? 'url(#tov-mini-arrow)' : undefined"
                            :style="item.color ? { stroke: item.color } : undefined"
                          />
                          <image
                            v-else-if="item.type === 'image' && item.href"
                            :href="item.href"
                            :x="item.x" :y="item.y" :width="item.w" :height="item.h"
                            preserveAspectRatio="xMidYMid slice"
                          />
                          <rect
                            v-else-if="item.type === 'image'"
                            class="mini-image"
                            :x="item.x" :y="item.y" :width="item.w" :height="item.h" rx="6"
                          />
                        </template>
                      </svg>
                      <div v-else class="tov-mini tov-mini-list">
                        <div class="tov-mini-zoom">
                          <div v-for="(row, i) in visual.rows" :key="i" class="tov-mini-row">
                            <span class="tov-mini-row-title">{{ row.title }}</span>
                            <span v-if="row.meta" class="tov-mini-row-meta">{{ row.meta }}</span>
                          </div>
                        </div>
                      </div>
                    </template>
                    <div v-if="!visuals.has(card.key)" class="tov-thumb-empty">
                      <span v-if="card.emoji" class="tov-thumb-emoji">{{ card.emoji }}</span>
                      <Icon v-else :icon="card.icon" width="30" height="30" />
                    </div>
                    <span v-if="isActive(card)" class="tov-current">{{ t('tabOverview.current') }}</span>
                    <button
                      v-if="card.tab"
                      class="tov-card-close"
                      :title="t('tabOverview.closeTab')"
                      @click.stop="closeCard(card)"
                    >
                      <Icon icon="fluent:dismiss-24-regular" width="12" height="12" />
                    </button>
                  </div>
                  <div class="tov-meta">
                    <span v-if="card.emoji" class="tov-meta-emoji">{{ card.emoji }}</span>
                    <Icon v-else :icon="card.icon" class="tov-meta-icon" width="14" height="14" />
                    <span class="tov-title">{{ card.title }}</span>
                  </div>
                </div>
              </div>
            </section>
            <p v-if="!sections.length" class="tov-empty">{{ t('tabOverview.empty') }}</p>
          </div>
        </div>

        <footer class="tov-footer" aria-hidden="true">
          <span v-for="item in legend" :key="item.label" class="tov-legend">
            <kbd v-for="key in item.keys" :key="key">{{ key }}</kbd>
            <span>{{ item.label }}</span>
          </span>
        </footer>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
/* Below the title bar, which keeps its tabs and the overview button. Above the
   reader, under the read-aloud player (900) and selection popups (1000). */
.tab-overview {
  --tov-card-w: 212px;
  --tov-gap: 14px;
  position: fixed;
  top: 38px;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 850;
  display: flex;
  flex-direction: column;
  /* Opaque: a backdrop blur behind a 92% fill was barely visible but WebKit
     recomputed it over the whole window during the fade and whenever anything
     underneath (a streaming answer, a PDF render) repainted. */
  background: var(--bg-secondary);
  border-top: 1px solid var(--divider);
}

/* ── Header: a centred search field, the close button at the far right ── */
.tov-header {
  display: grid;
  grid-template-columns: 1fr minmax(0, 520px) 1fr;
  align-items: center;
  gap: 12px;
  padding: 16px 20px 10px;
}

.tov-search {
  grid-column: 2;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 12px;
  border-radius: 10px;
  background: var(--bg-primary);
  border: 1px solid var(--border-default);
  box-shadow: var(--shadow-sm);
  color: var(--text-tertiary);
  cursor: text;
  transition: border-color 0.12s, box-shadow 0.12s;
}
.tov-search:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-light);
}
.tov-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 14px;
}
.tov-search input::placeholder { color: var(--text-tertiary); }

.tov-count {
  flex-shrink: 0;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
  white-space: nowrap;
}

.tov-close {
  grid-column: 3;
  justify-self: end;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
}
.tov-close:hover { background: var(--bg-hover); color: var(--text-primary); }

/* ── Sections ── */
.tov-body {
  flex: 1;
  overflow-y: auto;
  padding: 10px 16px 18px;
  /* Cards fade out under the header and footer instead of being cut. */
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 12px, #000 calc(100% - 12px), transparent);
  mask-image: linear-gradient(to bottom, transparent, #000 12px, #000 calc(100% - 12px), transparent);
}

/* Each section is as wide as its cards, so small groups sit side by side; a
   row's sections line up along their cards. */
.tov-sections {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--tov-gap);
  max-width: 1720px;
  margin: 0 auto;
}

.tov-section {
  flex: 0 1 auto;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 10px;
  border-radius: 16px;
}

.tov-group {
  background: color-mix(in srgb, var(--group-color) 7%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--group-color) 20%, transparent);
}

/* The group's label, drawn like its chip in the tab strip. */
.tov-group-head {
  display: flex;
  padding: 0 0 10px;
}
.tov-group-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  height: 22px;
  padding: 0 4px 0 9px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 650;
  color: color-mix(in srgb, var(--group-color) 68%, var(--text-primary));
  background: color-mix(in srgb, var(--group-color) 20%, transparent);
}
.tov-group-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tov-group-unnamed { font-weight: 500; font-style: italic; }
.tov-group-count {
  flex-shrink: 0;
  min-width: 16px;
  padding: 0 5px;
  border-radius: 5px;
  box-sizing: border-box;
  text-align: center;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  background: color-mix(in srgb, var(--group-color) 30%, transparent);
}

.tov-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
}

/* ── Cards: every card is the same size, wherever it sits ── */
.tov-card {
  /* A fixed width (not min(…, 100%)), or the section would size itself to the
     cards' one-line titles when measuring how wide it wants to be. */
  flex: 0 0 auto;
  width: var(--tov-card-w);
  max-width: 100%;
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: var(--bg-primary);
  box-shadow: 0 0 0 1px var(--border-subtle), var(--shadow-sm);
  cursor: pointer;
  overflow: hidden;
  transition: box-shadow 0.14s ease;
}
.tov-card:hover { box-shadow: 0 0 0 1px var(--border-default), var(--shadow-md); }
.tov-card.selected { box-shadow: 0 0 0 2px var(--accent), 0 0 0 5px var(--accent-light), var(--shadow-md); }

.tov-thumb {
  position: relative;
  aspect-ratio: 4 / 3;
  background: var(--bg-tertiary);
  border-bottom: 1px solid var(--border-subtle);
  overflow: hidden;
}
.tov-thumb img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top center;
}
.tov-thumb-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: var(--text-tertiary);
  background: color-mix(in srgb, var(--bg-tertiary) 60%, var(--bg-primary));
}
.tov-thumb-empty :deep(svg) { opacity: 0.75; }
.tov-thumb-emoji { font-size: 32px; line-height: 1; }

/* ── Drawn previews: a note's opening, a list, a canvas ──
   Laid out at twice the card's width and zoomed to half, so the type is small
   but sharp, like a page seen from a distance. */
.tov-mini {
  height: 100%;
  overflow: hidden;
  background: var(--bg-primary);
  pointer-events: none;
}
.tov-mini-zoom {
  width: calc(var(--tov-card-w) * 2);
  box-sizing: border-box;
  zoom: 0.5;
}
.tov-mini-doc .tov-mini-zoom {
  padding: 26px 30px;
  font-size: 15px;
  line-height: 1.6;
  color: var(--text-primary);
}
.tov-mini-doc :deep(h1) { font-size: 1.7em; margin: 0 0 10px; }
.tov-mini-doc :deep(h2) { font-size: 1.4em; margin: 14px 0 8px; }
.tov-mini-doc :deep(h3) { font-size: 1.2em; margin: 12px 0 6px; }
.tov-mini-doc :deep(:first-child) { margin-top: 0; }
.tov-mini-doc :deep(pre) { white-space: pre-wrap; }

.tov-mini-list .tov-mini-zoom { padding: 14px 0; }
.tov-mini-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 24px;
  border-bottom: 1px solid var(--border-subtle);
}
.tov-mini-row-title {
  font-size: 15px;
  font-weight: 550;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tov-mini-row-meta {
  font-size: 13px;
  color: var(--text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tov-defs { position: absolute; width: 0; height: 0; overflow: hidden; }
.tov-mini-canvas {
  display: block;
  width: 100%;
  height: 100%;
  background: var(--bg-secondary);
  pointer-events: none;
}
.tov-mini-canvas .mini-edge {
  fill: none;
  stroke: var(--text-tertiary);
  stroke-width: 1.2;
  vector-effect: non-scaling-stroke;
}
.tov-mini-canvas .mini-card {
  fill: var(--bg-primary);
  stroke: var(--border-default);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.tov-mini-canvas .mini-card-title {
  fill: var(--text-primary);
  font-size: 13px;
  font-weight: 600;
}
.tov-mini-canvas .mini-text { fill: var(--text-primary); }
.tov-mini-canvas .mini-shape {
  fill: var(--bg-primary);
  stroke: var(--text-tertiary);
  stroke-width: 1;
  vector-effect: non-scaling-stroke;
}
.tov-mini-canvas .mini-image { fill: var(--bg-tertiary); }
.mini-arrow-head { fill: var(--text-tertiary); }

.tov-current {
  position: absolute;
  top: 7px;
  left: 7px;
  padding: 0 8px;
  border-radius: var(--radius-pill);
  background: var(--accent);
  color: #fff;
  font-size: 11px;
  font-weight: 600;
  line-height: 19px;
  box-shadow: var(--shadow-sm);
}

/* Over the thumbnail's corner, shown on hover and on the selected card. */
.tov-card-close {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 50%;
  background: var(--bg-primary);
  box-shadow: 0 0 0 1px var(--border-subtle), var(--shadow-sm);
  color: var(--text-secondary);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s;
}
.tov-card:hover .tov-card-close,
.tov-card.selected .tov-card-close,
.tov-card-close:focus-visible { opacity: 1; }
.tov-card-close:hover { background: var(--bg-primary); color: var(--text-primary); }

.tov-meta {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 9px 11px 10px;
  color: var(--text-primary);
}
.tov-meta-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--text-tertiary);
}
.tov-card.active .tov-meta-icon { color: var(--accent); }
.tov-meta-emoji { flex-shrink: 0; font-size: 13px; line-height: 18px; }
/* Always two lines tall, so every card in a row has the same height. */
.tov-title {
  flex: 1;
  min-width: 0;
  min-height: 36px;
  font-size: 12.5px;
  line-height: 18px;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
.tov-card.active .tov-title { font-weight: 600; }

.tov-empty {
  flex-basis: 100%;
  margin: 56px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-tertiary);
}

/* ── Key legend ── */
.tov-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px 18px;
  padding: 8px 20px 12px;
  font-size: 11.5px;
  color: var(--text-tertiary);
}
.tov-legend {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.tov-legend span { margin-left: 3px; }
.tov-legend kbd {
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  box-sizing: border-box;
  border-radius: 5px;
  border: 1px solid var(--border-default);
  border-bottom-width: 2px;
  background: var(--bg-primary);
  color: var(--text-secondary);
  font: 500 10.5px/15px var(--font-sans, inherit);
  text-align: center;
}

@media (max-width: 640px) {
  .tab-overview { --tov-card-w: 188px; }
  .tov-footer { display: none; }
}

.tab-overview-enter-active,
.tab-overview-leave-active { transition: opacity 0.16s ease; }
.tab-overview-enter-active .tov-sections,
.tab-overview-leave-active .tov-sections { transition: transform 0.16s ease; }
.tab-overview-enter-from,
.tab-overview-leave-to { opacity: 0; }
.tab-overview-enter-from .tov-sections,
.tab-overview-leave-to .tov-sections { transform: translateY(8px); }

@media (prefers-reduced-motion: reduce) {
  .tab-overview-enter-active,
  .tab-overview-leave-active,
  .tab-overview-enter-active .tov-sections,
  .tab-overview-leave-active .tov-sections { transition: none; }
}
</style>
