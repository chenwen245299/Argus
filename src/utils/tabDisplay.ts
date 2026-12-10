// How a tab presents itself — icon, emoji and label — shared by the tab strip
// (TabBar.vue) and the tab overview (TabOverview.vue), so the two never disagree.
import { tabKind, type Tab, type TabGroupColor } from '../stores/reader'
import { libraries as snippetLibraries } from '../stores/snippetLibrary'
import { titleInitialCaps } from './text'

/** Per-kind tab icon. Feature tabs render through the same path as papers, so
 *  this is the only place their appearance differs. */
const TAB_ICONS: Record<string, string> = {
  paper: 'fluent:document-24-regular',
  canvas: 'fluent:share-android-24-regular',
  snippets: 'fluent:folder-24-regular',
  writing: 'fluent:document-text-24-regular',
}

export function tabIcon(tab: Tab): string {
  return TAB_ICONS[tabKind(tab)] ?? TAB_ICONS.paper
}

/** A snippet library with a custom emoji shows it in place of the folder icon. */
export function tabEmoji(tab: Tab): string | null {
  if (tabKind(tab) !== 'snippets') return null
  return snippetLibraries.value.find(lib => lib.id === tab.refId)?.emoji ?? null
}

export function tabLabel(tab: Tab): string {
  return tabKind(tab) === 'paper' ? titleInitialCaps(tab.title) : tab.title
}

/** Chrome's tab-group colours. TabBar's `.group-*` rules use the same values. */
export const TAB_GROUP_HEX: Record<TabGroupColor, string> = {
  grey: '#7a8290',
  blue: '#2b7de9',
  red: '#e0402f',
  yellow: '#e0a112',
  green: '#1ea44b',
  pink: '#dc2b83',
  purple: '#9a45e8',
  cyan: '#0e9aa7',
  orange: '#f2802e',
}
