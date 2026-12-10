<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Icon } from '@iconify/vue'
import type { PaperIndexEntry } from '../types'
import { sortPapersByRecentAccess } from '../utils/recentPapers'

// 固定文献: library chat's pin manager. Its own component so that typing a
// query re-renders only this dialog; mounted on each opening, so it always
// starts on 未固定 with an empty search.
const props = defineProps<{
  papers: PaperIndexEntry[]
  /** The stored pins, dead ones included. */
  selectedSlugs: string[]
  /** Pins whose paper is still in the library. */
  livePinCount: number
  stalePinCount: number
  pinLimitReached: boolean
  pinLimitNotice: string
}>()
const emit = defineEmits<{ close: []; toggle: [paper: PaperIndexEntry]; clear: []; removeStale: [] }>()

// The picker used to interleave chosen and unchosen papers, so finding what was
// already in the context meant scanning the whole list for badges. They're two
// tabs now — with hundreds of papers, stacked sections still meant scrolling
// past the whole library to reach the other group.
type PickerTab = 'available' | 'added'
const tab = ref<PickerTab>('available')
const search = ref('')

// Sorted and lowercased once per opening (or library change), not per keystroke.
const indexed = computed(() => sortPapersByRecentAccess(props.papers).map(paper => ({
  paper,
  // Fields are joined by a newline, which a one-line query cannot contain, so
  // a match never spans two of them.
  text: [paper.title, ...paper.authors, String(paper.year ?? '')].join('\n').toLowerCase(),
})))
const matching = computed(() => {
  const q = search.value.trim().toLowerCase()
  return q ? indexed.value.filter(e => e.text.includes(q)).map(e => e.paper) : indexed.value.map(e => e.paper)
})
const pinned = computed(() => new Set(props.selectedSlugs))
const selectedPapers = computed(() => matching.value.filter(p => pinned.value.has(p.slug)))
const unselectedPapers = computed(() => matching.value.filter(p => !pinned.value.has(p.slug)))
const visiblePapers = computed(() => tab.value === 'added' ? selectedPapers.value : unselectedPapers.value)
const capped = computed(() => tab.value === 'available' && props.pinLimitReached)

// Rows are added a page at a time as the list scrolls: building and diffing a
// whole library's rows made opening the dialog, and each keystroke, cost tens
// of milliseconds with a few thousand papers.
const PAGE = 200
const rowLimit = ref(PAGE)
const shownPapers = computed(() => visiblePapers.value.slice(0, rowLimit.value))
const list = ref<HTMLElement | null>(null)
watch([search, tab], () => {
  rowLimit.value = PAGE
  if (list.value) list.value.scrollTop = 0
})
function onListScroll() {
  const el = list.value
  if (el && rowLimit.value < visiblePapers.value.length && el.scrollTop + el.clientHeight > el.scrollHeight - 600) {
    rowLimit.value += PAGE
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="paper-picker-overlay" @click.self="emit('close')">
      <div class="paper-picker-dialog">
        <div class="paper-picker-header">
          <span class="paper-picker-title">固定文献</span>
          <button class="paper-picker-close" @click="emit('close')">
            <Icon icon="fluent:dismiss-24-regular" width="14" height="14" />
          </button>
        </div>
        <input v-model="search" class="paper-picker-search" placeholder="搜索标题、作者、年份..." autofocus />
        <div class="paper-picker-tabs">
          <button
            class="paper-picker-tab"
            :class="{ active: tab === 'available' }"
            @click="tab = 'available'"
          >
            未固定
            <span class="paper-picker-tab-count">{{ unselectedPapers.length }}</span>
          </button>
          <button
            class="paper-picker-tab"
            :class="{ active: tab === 'added' }"
            @click="tab = 'added'"
          >
            已固定
            <span class="paper-picker-tab-count">{{ selectedPapers.length }}</span>
          </button>
          <!-- Keyed on the stored list, not the visible one: pins whose paper
               is gone are invisible here and must still be clearable. -->
          <button
            v-if="tab === 'added' && selectedSlugs.length"
            class="paper-picker-clear"
            @click="emit('clear')"
          >全部取消</button>
        </div>

        <div ref="list" class="paper-picker-list" @scroll.passive="onListScroll">
          <div v-if="capped" class="paper-picker-limit">
            {{ pinLimitNotice }}
          </div>
          <div v-if="tab === 'added' && stalePinCount > 0" class="paper-picker-stale">
            <!-- 「另有」 only reads right with live pins listed below it. -->
            <span>{{ selectedPapers.length ? '另有' : '有' }} {{ stalePinCount }} 篇固定的文献已不在文献库里（可能被删除或改名），提问时不会发给模型。</span>
            <button class="paper-picker-stale-btn" @click="emit('removeStale')">移除这 {{ stalePinCount }} 篇</button>
          </div>
          <div
            v-if="visiblePapers.length === 0 && !(tab === 'added' && stalePinCount > 0 && !livePinCount)"
            class="paper-picker-empty"
          >
            {{ tab === 'added' && !livePinCount ? '还没有固定任何文献' : '暂无匹配文献' }}
          </div>
          <button
            v-for="paper in shownPapers"
            :key="paper.slug"
            class="paper-picker-item"
            :class="{ 'is-capped': capped }"
            :aria-disabled="capped ? 'true' : undefined"
            :title="capped ? pinLimitNotice : undefined"
            @click="emit('toggle', paper)"
          >
            <span class="paper-picker-item-title">{{ paper.title }}</span>
            <span class="paper-picker-item-meta">
              {{ paper.authors.slice(0, 2).join(', ') }}{{ paper.authors.length > 2 ? ' 等' : '' }}
              <template v-if="paper.year"> · {{ paper.year }}</template>
            </span>
            <span v-if="tab === 'added'" class="paper-picker-badge">点击取消</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.paper-picker-overlay {
  position: fixed;
  inset: 0;
  z-index: 9500;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.22);
}
.paper-picker-dialog {
  width: min(520px, calc(100vw - 40px));
  /* Fixed, not max-height: with max-height the box sizes to its content, so
     switching from 未添加 (hundreds) to 已添加 (a handful) collapsed the whole
     dialog. The list inside scrolls, so the frame has no reason to move. */
  height: min(620px, calc(100vh - 80px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  background: var(--bg-primary);
  box-shadow: 0 24px 70px rgba(15, 23, 42, 0.22);
}
.paper-picker-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px 10px;
}
.paper-picker-title {
  font-size: 14px;
  font-weight: 650;
  color: var(--text-primary);
}
.paper-picker-close {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  color: var(--text-tertiary);
}
.paper-picker-close:hover { background: var(--bg-hover); color: var(--text-primary); }
.paper-picker-search {
  margin: 0 16px 10px;
  padding: 8px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 13px;
}
.paper-picker-search:focus {
  outline: none;
  border-color: var(--accent);
  background: var(--bg-primary);
}
.paper-picker-list {
  /* flex:1 so a short list still fills the fixed-height dialog instead of
     leaving the scroll area collapsed at the top. */
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px 12px;
}
.paper-picker-empty {
  padding: 24px;
  color: var(--text-tertiary);
  font-size: 13px;
  text-align: center;
}
/* Chosen vs. unchosen as tabs — one list on screen at a time. */
.paper-picker-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin: 0 16px 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-subtle);
}
.paper-picker-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: none;
  border-radius: var(--radius-md);
  background: none;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  transition: background .12s ease, color .12s ease;
}
.paper-picker-tab:hover { background: var(--bg-hover); }
.paper-picker-tab.active {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}
.paper-picker-tab-count {
  padding: 0 5px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--text-primary) 8%, transparent);
  font-size: 11px;
  font-weight: 500;
}
.paper-picker-tab.active .paper-picker-tab-count {
  background: color-mix(in srgb, var(--accent) 18%, transparent);
}
.paper-picker-clear {
  margin-left: auto;
  border: none;
  background: none;
  padding: 4px 6px;
  font-size: 11.5px;
  color: var(--text-tertiary);
  cursor: pointer;
}
.paper-picker-clear:hover { color: #dc2626; }
.paper-picker-stale {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 4px 2px 8px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
}
.paper-picker-stale span { flex: 1; min-width: 0; }
.paper-picker-stale-btn {
  flex-shrink: 0;
  border: none;
  background: none;
  padding: 2px 4px;
  font-size: 12px;
  color: var(--accent);
  cursor: pointer;
}
.paper-picker-stale-btn:hover { text-decoration: underline; }
.paper-picker-item {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 100%;
  padding: 10px 78px 10px 10px;
  border-radius: var(--radius-md);
  text-align: left;
  color: var(--text-primary);
}
.paper-picker-item:hover { background: var(--bg-hover); }
/* At the pin cap the 未固定 rows cannot be pinned. They stay readable (see
   below); the cursor, and the notice above the list, say why a click does
   nothing. */
.paper-picker-item.is-capped { cursor: not-allowed; }
.paper-picker-item.is-capped:hover { background: none; }
.paper-picker-limit {
  margin: 4px 2px 8px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: 12px;
  line-height: 1.5;
}
/* No dimmed "already added" state any more — the 已添加 tab is what says so, and
   greying a whole tab's worth of rows only made them hard to read. */
.paper-picker-item-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.35;
}
.paper-picker-item-meta {
  font-size: 11px;
  color: var(--text-tertiary);
}
.paper-picker-badge {
  position: absolute;
  right: 10px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 11px;
  color: var(--accent);
  font-weight: 650;
}
</style>
