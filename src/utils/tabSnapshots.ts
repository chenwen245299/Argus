// Thumbnails for the tab overview (TabOverview.vue).
//
// A PDF tab's thumbnail is what the reader last saw on it. Each mounted
// PdfViewer registers a capture function; it runs when the tab goes to the
// background (while its pages are still laid out) and, for the active tab, when
// the overview opens. A capture only copies page bitmaps already on screen:
// nothing is rendered or read from disk.
//
// Tabs restored at launch and not shown since have no viewer, so nothing to
// capture. For those, page 1 is rendered once through PDFium — a paper's title
// page is what identifies it best anyway.
//
// Images are small JPEG blobs held for this session only, keyed by library root
// and tab key, and dropped when their tab closes or another library opens.

import { reactive } from 'vue'
import { invoke } from '@tauri-apps/api/core'

/** Stored image width: cards are about 240 CSS px wide, so 2x for Retina. */
export const SNAPSHOT_WIDTH = 480

export interface TabSnapshot {
  url: string
  /** `view`: what the reader last saw. `page`: page 1, rendered for a tab not shown yet. */
  kind: 'view' | 'page'
}

type Capture = (width: number) => HTMLCanvasElement | null

const sources = new Map<string, Capture>()
const snapshots = reactive(new Map<string, TabSnapshot>())
// A later capture must win even if an earlier one finishes encoding after it.
const captureSeq = new Map<string, number>()
const failedPages = new Set<string>()
const pendingPages = new Map<string, Promise<void>>()
const pageQueue: (() => Promise<void>)[] = []
let pageWorkers = 0
/** PDFium renders on one thread; two in flight keep it busy without a backlog. */
const PAGE_CONCURRENCY = 2

const keyOf = (root: string, slug: string) => `${root}\n${slug}`

/** A mounted viewer offers its current view. Returns the unregister function. */
export function registerTabSnapshotSource(slug: string, capture: Capture): () => void {
  sources.set(slug, capture)
  return () => {
    if (sources.get(slug) === capture) sources.delete(slug)
  }
}

export function tabSnapshot(root: string | null | undefined, slug: string): TabSnapshot | null {
  return root ? snapshots.get(keyOf(root, slug)) ?? null : null
}

function store(key: string, snapshot: TabSnapshot) {
  const old = snapshots.get(key)
  if (old) URL.revokeObjectURL(old.url)
  snapshots.set(key, snapshot)
}

function drop(key: string) {
  const old = snapshots.get(key)
  if (old) URL.revokeObjectURL(old.url)
  snapshots.delete(key)
  captureSeq.delete(key)
  failedPages.delete(key)
}

function toBlobUrl(canvas: HTMLCanvasElement): Promise<string | null> {
  return new Promise(resolve => {
    try {
      canvas.toBlob(blob => resolve(blob ? URL.createObjectURL(blob) : null), 'image/jpeg', 0.82)
    } catch {
      resolve(null) // a tainted canvas
    }
  })
}

/** Records what a mounted viewer shows now. False when it has nothing to show
 *  (hidden, still loading, or no viewer for this tab). */
export async function captureTabSnapshot(root: string | null | undefined, slug: string): Promise<boolean> {
  const capture = sources.get(slug)
  if (!root || !capture) return false
  let canvas: HTMLCanvasElement | null = null
  try {
    canvas = capture(SNAPSHOT_WIDTH)
  } catch {
    canvas = null
  }
  if (!canvas) return false
  const key = keyOf(root, slug)
  const seq = (captureSeq.get(key) ?? 0) + 1
  captureSeq.set(key, seq)
  const url = await toBlobUrl(canvas)
  if (!url) return false
  if (captureSeq.get(key) !== seq) {
    URL.revokeObjectURL(url)
    return false
  }
  store(key, { url, kind: 'view' })
  return true
}

async function scaledPage(base64Png: string): Promise<HTMLCanvasElement | null> {
  const img = new Image()
  img.src = `data:image/png;base64,${base64Png}`
  await img.decode()
  if (!img.naturalWidth || !img.naturalHeight) return null
  const scale = Math.min(1, SNAPSHOT_WIDTH / img.naturalWidth)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas
}

function pump() {
  while (pageWorkers < PAGE_CONCURRENCY && pageQueue.length) {
    const job = pageQueue.shift()!
    pageWorkers++
    void job().finally(() => {
      pageWorkers--
      pump()
    })
  }
}

/**
 * Renders page 1 of a PDF tab that has no thumbnail yet. `isCurrent` says the
 * library is still the one asked about; a result for another library is dropped.
 * A capture of the real view always wins over this.
 */
export function ensurePageThumbnail(root: string, slug: string, isCurrent: () => boolean): Promise<void> {
  const key = keyOf(root, slug)
  if (snapshots.has(key) || failedPages.has(key)) return Promise.resolve()
  const pending = pendingPages.get(key)
  if (pending) return pending
  const job = new Promise<void>(resolve => {
    pageQueue.push(async () => {
      try {
        if (!isCurrent() || snapshots.has(key)) return
        const png = await invoke<string>('render_page_png', { slug, page: 1, dpi: 72 })
        if (!isCurrent() || snapshots.has(key)) return
        const canvas = await scaledPage(png)
        const url = canvas ? await toBlobUrl(canvas) : null
        if (!url) {
          failedPages.add(key)
          return
        }
        if (!isCurrent() || snapshots.has(key)) {
          URL.revokeObjectURL(url)
          return
        }
        store(key, { url, kind: 'page' })
      } catch {
        // No PDF on disk, a damaged file, or no PDFium: the card shows its icon.
        if (isCurrent()) failedPages.add(key)
      } finally {
        pendingPages.delete(key)
        resolve()
      }
    })
    pump()
  })
  pendingPages.set(key, job)
  return job
}

/** Keeps only the thumbnails of `root`'s open tabs. */
export function pruneTabSnapshots(root: string, openSlugs: ReadonlySet<string>) {
  const prefix = `${root}\n`
  const keys = new Set([...snapshots.keys(), ...failedPages, ...captureSeq.keys()])
  for (const key of keys) {
    if (!key.startsWith(prefix) || !openSlugs.has(key.slice(prefix.length))) drop(key)
  }
}

/**
 * Draws the visible part of a scrolling page view into a canvas at most `width`
 * pixels wide: blank paper for each page box, then the page bitmaps on top.
 * Returns null when the view is hidden or shows no bitmap yet.
 */
export function drawViewportSnapshot(
  container: HTMLElement,
  selectors: { paper: string; bitmap: string },
  width: number,
): HTMLCanvasElement | null {
  const view = container.getBoundingClientRect()
  if (view.width < 1 || view.height < 1) return null
  const scale = Math.min(1, width / view.width)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(view.width * scale))
  canvas.height = Math.max(1, Math.round(view.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null

  // Light gaps and white paper, like the light theme. Dark themes invert the
  // finished image with the same filter they put on page bitmaps (themes.css).
  ctx.fillStyle = '#e9e9ec'
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  const clip = (box: DOMRect) => {
    const left = Math.max(box.left, view.left)
    const right = Math.min(box.right, view.right)
    const top = Math.max(box.top, view.top)
    const bottom = Math.min(box.bottom, view.bottom)
    return right > left && bottom > top ? { left, right, top, bottom } : null
  }

  ctx.fillStyle = '#ffffff'
  for (const el of container.querySelectorAll<HTMLElement>(selectors.paper)) {
    const part = clip(el.getBoundingClientRect())
    if (!part) continue
    ctx.fillRect(
      (part.left - view.left) * scale, (part.top - view.top) * scale,
      (part.right - part.left) * scale, (part.bottom - part.top) * scale,
    )
  }

  let drawn = 0
  for (const el of container.querySelectorAll<HTMLCanvasElement | HTMLImageElement>(selectors.bitmap)) {
    const naturalW = el instanceof HTMLCanvasElement ? el.width : el.naturalWidth
    const naturalH = el instanceof HTMLCanvasElement ? el.height : el.naturalHeight
    const box = el.getBoundingClientRect()
    if (!naturalW || !naturalH || box.width < 1 || box.height < 1) continue
    const part = clip(box)
    if (!part) continue
    const sx = naturalW / box.width
    const sy = naturalH / box.height
    try {
      ctx.drawImage(
        el,
        (part.left - box.left) * sx, (part.top - box.top) * sy,
        (part.right - part.left) * sx, (part.bottom - part.top) * sy,
        (part.left - view.left) * scale, (part.top - view.top) * scale,
        (part.right - part.left) * scale, (part.bottom - part.top) * scale,
      )
      drawn++
    } catch {
      // An image that failed to decode: leave its paper blank.
    }
  }
  return drawn ? canvas : null
}
