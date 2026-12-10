// Previews for the tab overview's cards that are not PDF pages: the opening of
// a Markdown note, and a miniature of a canvas. Both are read from the saved
// files when the overview opens, so a tab not shown this session has one too,
// and they are drawn with the theme's own colours (no image, nothing to invert).
// Session-only, keyed by library root + tab key, like tabSnapshots.ts.
import { reactive } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import type { Canvas, LibraryNoteSnapshot } from '../types'
import { renderMarkdown } from './renderMarkdown'

// ── Canvas miniature ──────────────────────────────────────────────────────────

export type MiniItem =
  | { type: 'card'; x: number; y: number; w: number; h: number; lines: string[]; color?: string }
  | { type: 'text'; x: number; y: number; size: number; lines: string[]; color?: string; bold: boolean }
  | { type: 'shape'; kind: 'rect' | 'ellipse' | 'diamond'; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; lines: string[] }
  | { type: 'line'; points: string; arrow: boolean; color?: string }
  | { type: 'image'; x: number; y: number; w: number; h: number; href?: string }

export interface CanvasMiniature {
  viewBox: string
  /** Connections between nodes, drawn first so the nodes sit on top. */
  edges: { d: string; color?: string }[]
  items: MiniItem[]
}

/** Matches the canvas's own sizes (PaperNode.vue, CanvasPanel.vue). */
const PAPER_W = 200
const PAPER_H = 84
const SHAPE_W = 160
const SHAPE_H = 100
const IMAGE_W = 420
const IMAGE_H = 320
const TEXT_SIZE = 14
/** A canvas with one card should not fill the thumbnail with it. */
const MIN_VIEW_W = 900
const MIN_VIEW_H = 600
const PAD = 40

/** Approximate advance of one character, in em. */
function charWidth(ch: string): number {
  return /[⺀-鿿가-힯豈-﫿＀-￯]/.test(ch) ? 1 : 0.56
}

function textWidth(text: string, size: number): number {
  let em = 0
  for (const ch of text) em += charWidth(ch)
  return em * size
}

/** Breaks text into at most `maxLines` lines no wider than `width`; "…" marks a cut. */
export function wrapText(text: string, width: number, size: number, maxLines: number): string[] {
  const lines: string[] = []
  const paragraphs = text.split('\n')
  for (let p = 0; p < paragraphs.length; p++) {
    let line = ''
    let used = 0
    for (const ch of paragraphs[p]) {
      const w = charWidth(ch) * size
      if (used + w > width && line) {
        lines.push(line)
        if (lines.length === maxLines) return ellipsize(lines)
        line = ch === ' ' ? '' : ch
        used = ch === ' ' ? 0 : w
        continue
      }
      line += ch
      used += w
    }
    lines.push(line)
    if (lines.length === maxLines) return p < paragraphs.length - 1 ? ellipsize(lines) : lines
  }
  return lines
}

function ellipsize(lines: string[]): string[] {
  lines[lines.length - 1] = lines[lines.length - 1].replace(/.$/u, '…')
  return lines
}

/** Only colour values, so nothing else ends up in a style. */
function safeColor(value: string | undefined): string | undefined {
  if (!value) return undefined
  return /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]+)$/i.test(value.trim()) ? value.trim() : undefined
}

function safeImage(src: string | undefined): string | undefined {
  return src && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src) ? src : undefined
}

interface Box { x: number; y: number; w: number; h: number }

export function canvasMiniature(canvas: Pick<Canvas, 'nodes' | 'edges'>, paperTitle: (paperId: string) => string | undefined): CanvasMiniature | null {
  const items: MiniItem[] = []
  const boxes = new Map<string, Box>()
  const nodes = [...canvas.nodes].sort((a, b) => (a.z_index ?? 0) - (b.z_index ?? 0))

  for (const node of nodes) {
    const type = node.node_type ?? 'paper'
    const at = { x: Number(node.x) || 0, y: Number(node.y) || 0 }
    if (type === 'paper') {
      if (!node.paper_id) continue
      const box = { ...at, w: PAPER_W, h: PAPER_H }
      boxes.set(node.node_id, box)
      const title = paperTitle(node.paper_id) ?? '???'
      items.push({ type: 'card', ...box, lines: wrapText(title, PAPER_W - 24, 13, 3), color: safeColor(node.color) })
    } else if (type === 'text') {
      const size = node.font_size || TEXT_SIZE
      const lines = (node.content ?? '').split('\n').slice(0, 12)
      const w = Math.max(20, ...lines.map(line => textWidth(line, size)))
      const box = { ...at, w, h: lines.length * size * 1.35 }
      boxes.set(node.node_id, box)
      items.push({ type: 'text', x: at.x, y: at.y, size, lines, color: safeColor(node.color), bold: !!node.font_bold })
    } else if (type === 'shape') {
      const box = { ...at, w: node.width ?? SHAPE_W, h: node.height ?? SHAPE_H }
      boxes.set(node.node_id, box)
      items.push({
        type: 'shape', kind: node.shape_kind ?? 'rect', ...box,
        fill: safeColor(node.fill_color), stroke: safeColor(node.color),
        lines: wrapText(node.content ?? '', box.w - 16, 14, 3),
      })
    } else if (type === 'line') {
      const [p0, p1] = node.line_points ?? []
      const x1 = at.x + (p0?.x ?? 0)
      const y1 = at.y + (p0?.y ?? 0)
      const x2 = at.x + (p1?.x ?? node.width ?? 0)
      const y2 = at.y + (p1?.y ?? node.height ?? 0)
      boxes.set(node.node_id, { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) })
      items.push({ type: 'line', points: `${x1},${y1} ${x2},${y2}`, arrow: (node.line_kind ?? 'arrow') === 'arrow', color: safeColor(node.color) })
    } else if (type === 'image') {
      const box = { ...at, w: node.width ?? IMAGE_W, h: node.height ?? IMAGE_H }
      boxes.set(node.node_id, box)
      items.push({ type: 'image', ...box, href: safeImage(node.image_src ?? node.content) })
    }
  }
  if (!boxes.size) return null

  const edges: CanvasMiniature['edges'] = []
  for (const edge of canvas.edges) {
    const from = boxes.get(edge.from_node_id)
    const to = boxes.get(edge.to_node_id)
    if (!from || !to) continue
    edges.push({ d: edgePath(from, to, edge.control_points), color: safeColor(edge.color) })
  }

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const box of boxes.values()) {
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.w)
    maxY = Math.max(maxY, box.y + box.h)
  }
  const w = Math.max(MIN_VIEW_W, maxX - minX + PAD * 2)
  const h = Math.max(MIN_VIEW_H, maxY - minY + PAD * 2)
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  return { viewBox: `${cx - w / 2} ${cy - h / 2} ${w} ${h}`, edges, items }
}

/** An orthogonal route between the facing sides of two boxes, like the canvas draws. */
function edgePath(from: Box, to: Box, through?: { x: number; y: number }[]): string {
  const a = { x: from.x + from.w / 2, y: from.y + from.h / 2 }
  const b = { x: to.x + to.w / 2, y: to.y + to.h / 2 }
  if (through?.length) return `M${a.x},${a.y} ${through.map(p => `L${p.x},${p.y}`).join(' ')} L${b.x},${b.y}`
  if (Math.abs(b.x - a.x) >= Math.abs(b.y - a.y)) {
    const sx = b.x > a.x ? from.x + from.w : from.x
    const tx = b.x > a.x ? to.x : to.x + to.w
    const mid = (sx + tx) / 2
    return `M${sx},${a.y} H${mid} V${b.y} H${tx}`
  }
  const sy = b.y > a.y ? from.y + from.h : from.y
  const ty = b.y > a.y ? to.y : to.y + to.h
  const mid = (sy + ty) / 2
  return `M${a.x},${sy} V${mid} H${b.x} V${ty}`
}

// ── Markdown excerpt ──────────────────────────────────────────────────────────

const EXCERPT_CHARS = 1600

/** The note's opening as HTML, without images (their files are not loaded here). */
export function markdownExcerpt(content: string): string {
  let text = content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, '')
  if (text.length > EXCERPT_CHARS) {
    const cut = text.lastIndexOf('\n\n', EXCERPT_CHARS)
    text = text.slice(0, cut > EXCERPT_CHARS / 2 ? cut : EXCERPT_CHARS)
  }
  return renderMarkdown(text.trim())
}

// ── Cache ─────────────────────────────────────────────────────────────────────

export type TabPreview =
  | { kind: 'markdown'; html: string }
  | { kind: 'canvas'; canvas: CanvasMiniature }

export interface PreviewRequest {
  key: string
  kind: 'markdown' | 'canvas'
  /** Note slug or canvas id. */
  id: string
}

const previews = reactive(new Map<string, TabPreview>())
const cacheKey = (root: string, key: string) => `${root}\n${key}`

export function tabPreview(root: string, key: string): TabPreview | undefined {
  return previews.get(cacheKey(root, key))
}

export function pruneTabPreviews(root: string, openKeys: Set<string>) {
  for (const key of [...previews.keys()]) {
    const [entryRoot, tabKey] = key.split('\n')
    if (entryRoot !== root || !openKeys.has(tabKey)) previews.delete(key)
  }
}

const CONCURRENCY = 3

/**
 * Reads each requested note or canvas again (they may have changed since the
 * last look) and stores its preview. A failed read keeps what was there.
 */
export async function loadTabPreviews(
  root: string,
  requests: PreviewRequest[],
  paperTitle: (paperId: string) => string | undefined,
  isCurrent: () => boolean,
) {
  const queue = [...requests]
  const worker = async () => {
    for (let request = queue.shift(); request; request = queue.shift()) {
      if (!isCurrent()) return
      try {
        let preview: TabPreview | null = null
        if (request.kind === 'markdown') {
          const note = await invoke<LibraryNoteSnapshot>('get_library_note', { slug: request.id, expectedRoot: root })
          if (note?.content?.trim()) preview = { kind: 'markdown', html: markdownExcerpt(note.content) }
        } else {
          const canvas = await invoke<Canvas>('get_canvas', { id: request.id })
          const miniature = canvas ? canvasMiniature(canvas, paperTitle) : null
          if (miniature) preview = { kind: 'canvas', canvas: miniature }
        }
        if (!isCurrent()) return
        if (preview) previews.set(cacheKey(root, request.key), preview)
        else previews.delete(cacheKey(root, request.key))
      } catch {
        // Unreadable now: the card keeps its last preview, or its icon.
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker))
}

