// Real tab bar, tab overview and Pinia stores; desktop calls mocked, no library access.
// Run: node --test scripts/test-tab-overview-browser.mjs
// ARGUS_TEST_PLAYWRIGHT may point to a bundled Playwright index.mjs;
// ARGUS_TEST_OUTPUT_DIR optionally keeps screenshots.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import { hasSystemWebView, runInSystemWebView } from './webview-eval.mjs'

const { chromium } = await import(process.env.ARGUS_TEST_PLAYWRIGHT || 'playwright')
let server, browser, page, origin
const errors = []
const HOME = '\u0000home'
const mocks = {
  '@tauri-apps/api/core': 'export const invoke = (command, args) => window.__test.invoke(command, args);',
  '@tauri-apps/api/event': 'export const listen = async () => () => {}; export const emit = async () => {}; export const emitTo = async () => {};',
  '@tauri-apps/api/webviewWindow': `export const getCurrentWebviewWindow = () => ({
    isFullscreen: async () => false, isMaximized: async () => false, onResized: async () => () => {},
    startDragging() {}, minimize: async () => {}, toggleMaximize: async () => {}, close: async () => {}, label: 'main' });`,
}

before(async () => {
  server = await createServer({ configFile: false, root: new URL('../', import.meta.url).pathname, appType: 'custom',
    plugins: [{ name: 'mock-tab-overview-desktop', enforce: 'pre',
      resolveId(source) { if (source in mocks) return '\0tab-overview:' + source },
      load(id) { if (id.startsWith('\0tab-overview:')) return mocks[id.slice('\0tab-overview:'.length)] },
    }, vue()], cacheDir: 'node_modules/.vite-tab-overview-test',
    optimizeDeps: { entries: ['src/components/TabBar.vue'] },
    server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  server.middlewares.use(async (req, res, next) => {
    if (!req.url.startsWith('/__tab-overview')) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(await server.transformIndexHtml(req.url, `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="app"></div>
      <style>html, body, #app { margin: 0; height: 100%; } button { border: 0; background: none; }</style><script type="module">
      import { createApp, h } from 'vue'; import { createPinia } from 'pinia';
      import TabBar from '/src/components/TabBar.vue';
      import { i18n } from '/src/i18n/index.ts';
      import { registerTabSnapshotSource, tabSnapshot } from '/src/utils/tabSnapshots.ts';
      import { useReaderStore } from '/src/stores/reader.ts';
      import { useLibraryStore } from '/src/stores/library.ts';
      import '/src/assets/main.css'; import '/src/assets/themes.css'; import 'katex/dist/katex.min.css';
      const params = new URLSearchParams(location.search);
      const solid = (color, w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h;
        const x = c.getContext('2d'); x.fillStyle = color; x.fillRect(0, 0, w, h); return c };
      const pagePng = solid('rgb(20, 160, 60)', 300, 400).toDataURL('image/png').split(',')[1];
      const test = window.__test = { calls: [], held: [], windowKeys: [], hold: params.has('hold'), tabSnapshot,
        invoke(command, args) {
          test.calls.push({ command, args });
          if (command === 'render_page_png') {
            if (args.slug === 'broken') return Promise.reject('找不到 PDF 文件');
            if (test.hold) return new Promise(resolve => test.held.push(() => resolve(pagePng)));
            return Promise.resolve(pagePng);
          }
          // Notes and canvases a test has put in place; anything else is missing.
          if (command === 'get_library_note') {
            const content = test.notes?.[args.slug];
            return content == null ? Promise.reject('找不到笔记') : Promise.resolve({ slug: args.slug, id: 'note', title: '', content,
              collectionId: null, collectionName: '', createdAt: '' });
          }
          if (command === 'get_canvas') {
            const canvas = test.canvases?.[args.id];
            return canvas ? Promise.resolve({ id: args.id, name: '', viewport: { x: 0, y: 0, zoom: 1 }, created_at: '', updated_at: '', ...canvas })
              : Promise.reject('找不到画布');
          }
          return Promise.resolve(null);
        },
        // What a thumbnail shows, as the colour of its centre pixel.
        thumbColor(key) {
          const card = [...document.querySelectorAll('[data-card-key]')].find(el => el.dataset.cardKey === key);
          const img = card?.querySelector('img');
          if (!img || !img.complete || !img.naturalWidth) return null;
          const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
          const x = c.getContext('2d'); x.drawImage(img, 0, 0);
          return Array.from(x.getImageData(c.width >> 1, c.height >> 1, 1, 1).data.slice(0, 3));
        },
      };
      window.addEventListener('keydown', e => test.windowKeys.push(e.key));
      i18n.global.locale.value = params.get('locale') || 'zh';
      if (params.get('theme')) document.documentElement.dataset.theme = params.get('theme');
      const pinia = createPinia();
      const app = createApp({ render: () => h('div', [h(TabBar), h('div', { class: 'reader-stub' })]) }).use(pinia).use(i18n);
      const reader = test.reader = useReaderStore(pinia);
      const library = test.library = useLibraryStore(pinia);
      library.currentPath = '/mock-library';
      reader.tabGroups = [
        { id: 'g1', name: 'Host+Guest', color: 'purple', collapsed: true },
        { id: 'g2', name: 'EBM', color: 'blue', collapsed: false },
      ];
      reader.tabs = [
        { slug: 'p-probabilistic', title: 'Probabilistic inference for structured prediction' },
        { slug: 'p-host', title: 'Harnessing host-guest chemistry for molecular recognition', groupId: 'g1' },
        { slug: 'p-triplet', title: 'Triplet energy gap prediction with graph networks', groupId: 'g1' },
        { slug: 'p-ems', title: 'Unifying reasoning and planning through energy minimization', groupId: 'g2' },
        { slug: 'b-diary', title: '杜凤治日记', fileType: 'epub' },
        { slug: 'canvas:c1', title: '系统泛化', kind: 'canvas', refId: 'c1' },
        { slug: 'broken', title: 'A paper whose PDF is missing' },
      ];
      reader.activeKey = 'p-ems';
      // The active tab's viewer: what it shows is solid red.
      registerTabSnapshotSource('p-ems', width => solid('rgb(200, 30, 30)', width, 300));
      await (await import('/src/utils/fluentIcons.ts')).ensureFluentUiIcons();
      app.mount('#app');
      test.ready = true;
      </script>`))
  })
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 30_000 })
  page = await browser.newPage({ viewport: { width: 1280, height: 820 } })
  page.setDefaultTimeout(5_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort())
})
after(async () => { await browser?.close(); await server?.close() })

async function open(params = {}) {
  await page.goto(`${origin}/__tab-overview?${new URLSearchParams(params)}`)
  await page.waitForFunction(() => window.__test?.ready)
  await page.locator('.tab-overview-btn').waitFor()
}
const overview = () => page.locator('.tab-overview')
// Open and done animating, so positions are final.
async function shown() {
  await overview().waitFor()
  await page.waitForFunction(() => !document.querySelector('.tab-overview')?.className.includes('enter'))
}
const cardKeys = () => page.locator('[data-card-key]').evaluateAll(els => els.map(el => el.dataset.cardKey))
const selected = () => page.locator('.tov-card.selected').evaluate(el => el.dataset.cardKey)
// The home card's key starts with NUL, which no selector can name; it is always first.
const card = key => key === HOME ? page.locator('.tov-card').first() : page.locator(`[data-card-key="${key}"]`)
// Thumbnails are JPEG: a channel may be off by a step or two.
const near = (actual, expected) => actual && actual.every((v, i) => Math.abs(v - expected[i]) <= 6)
const search = () => page.locator('.tov-search input')
const activeKey = () => page.evaluate(() => window.__test.reader.activeKey)
const renderCalls = () => page.evaluate(() => window.__test.calls.filter(c => c.command === 'render_page_png').map(c => c.args))
async function shot(name) {
  if (!process.env.ARGUS_TEST_OUTPUT_DIR) return
  await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
  await page.mouse.move(4, 400)
  await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/${name}.png` })
  await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/${name}-titlebar.png`,
    clip: { x: page.viewportSize().width - 420, y: 0, width: 420, height: 40 } })
}

test('the button shows every tab, collapsed groups included, with what each one last showed', async () => {
  await open()
  await page.locator('.tab-overview-btn').click()
  await overview().waitFor()
  assert.deepEqual(await cardKeys(),
    [HOME, 'p-probabilistic', 'p-host', 'p-triplet', 'p-ems', 'b-diary', 'canvas:c1', 'broken'])
  assert.deepEqual(await page.locator('.tov-group-name').allTextContents(), ['Host+Guest', 'EBM'])
  assert.match(await page.locator('.tov-count').textContent(), /7 个标签页/)
  assert.equal(await selected(), 'p-ems')
  assert.equal(await card('p-ems').locator('.tov-current').textContent(), '当前')
  assert.equal(await page.locator('.tov-current').count(), 1)
  assert.equal(await search().evaluate(el => el === document.activeElement), true)
  // Titles are complete (two lines at most), not cut to the tab strip's width.
  assert.match(await card('p-host').locator('.tov-title').textContent(), /Harnessing Host-Guest Chemistry For Molecular Recognition/)

  // The active tab shows its viewer's capture; other PDFs their first page; the rest an icon.
  await page.waitForFunction(() => ['p-ems', 'p-probabilistic', 'p-host', 'p-triplet']
    .every(key => window.__test.thumbColor(key)))
  const red = await page.evaluate(() => window.__test.thumbColor('p-ems'))
  assert.ok(near(red, [200, 30, 30]), String(red))
  for (const key of ['p-probabilistic', 'p-host', 'p-triplet']) {
    const green = await page.evaluate(k => window.__test.thumbColor(k), key)
    assert.ok(near(green, [20, 160, 60]), `${key}: ${green}`)
  }
  const calls = await renderCalls()
  assert.deepEqual(calls.map(c => c.slug).sort(), ['broken', 'p-host', 'p-probabilistic', 'p-triplet'])
  assert.ok(calls.every(c => c.page === 1 && c.dpi === 72))
  for (const key of ['b-diary', 'canvas:c1', 'broken', HOME]) {
    assert.equal(await card(key).locator('img').count(), 0, key)
    assert.equal(await card(key).locator('.tov-thumb-empty').count(), 1, key)
  }
  assert.equal(await page.locator('.tab-overview-btn').evaluate(el => el.classList.contains('active')), true)
  await shot('tab-overview')

  // Reopening reuses the thumbnails it has.
  await page.keyboard.press('Escape')
  await overview().waitFor({ state: 'detached' })
  await page.keyboard.press('Meta+Shift+Backslash')
  await overview().waitFor()
  await page.waitForFunction(() => window.__test.thumbColor('p-host'))
  assert.equal((await renderCalls()).length, calls.length)
  await page.keyboard.press('Meta+Shift+Backslash')
  await overview().waitFor({ state: 'detached' })
  assert.deepEqual(errors, [])
})

test('typing filters by title or group name; keys move the selection and Enter switches', async () => {
  await open()
  await page.keyboard.press('Meta+Shift+Backslash')
  await shown()
  await search().fill('energy')
  assert.deepEqual(await cardKeys(), ['p-triplet', 'p-ems'])
  assert.equal(await selected(), 'p-ems')
  // With a search typed, ←/→ edit it rather than moving the selection.
  await page.keyboard.press('ArrowLeft')
  assert.equal(await selected(), 'p-ems')

  await search().fill('host+guest')
  assert.deepEqual(await cardKeys(), ['p-host', 'p-triplet'])
  assert.equal(await selected(), 'p-host')
  await search().fill('所有')
  assert.deepEqual(await cardKeys(), [HOME])
  await search().fill('nothing like this')
  assert.equal(await page.locator('.tov-empty').textContent(), '没有匹配的标签页')

  await search().fill('')
  assert.equal((await cardKeys()).length, 8)
  assert.equal(await selected(), HOME)
  await page.keyboard.press('ArrowRight')
  assert.equal(await selected(), 'p-probabilistic')
  await page.keyboard.press('Tab')
  assert.equal(await selected(), 'p-host')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await selected(), 'p-probabilistic')
  // ↓ goes to a card in a lower row, ↑ comes back up.
  // Measured in the panel's content, since moving the selection may scroll it.
  const top = key => card(key).evaluate(el => el.getBoundingClientRect().top + el.closest('.tov-body').scrollTop)
  const before = await top('p-probabilistic')
  await page.keyboard.press('ArrowDown')
  const below = await selected()
  assert.ok(await top(below) > before + 4, below)
  await page.keyboard.press('ArrowUp')
  assert.equal(await top(await selected()), before)

  // Plain keys stay in the overview instead of reaching the reader underneath.
  const keys = await page.evaluate(() => window.__test.windowKeys)
  for (const key of ['ArrowDown', 'ArrowUp', 'ArrowRight', 'Tab', 'e']) assert.ok(!keys.includes(key), key)

  await search().fill('triplet')
  await page.keyboard.press('Enter')
  await overview().waitFor({ state: 'detached' })
  assert.equal(await activeKey(), 'p-triplet')
  assert.deepEqual(errors, [])
})

test('closing tabs keeps the overview open; a click opens a tab or the list, empty space does nothing', async () => {
  await open()
  await page.locator('.tab-overview-btn').click()
  await page.waitForFunction(() => window.__test.thumbColor('p-host'))
  assert.ok(await page.evaluate(() => window.__test.tabSnapshot('/mock-library', 'p-host')))

  await card('p-host').hover()
  await card('p-host').locator('.tov-card-close').click()
  assert.ok(!(await cardKeys()).includes('p-host'))
  assert.ok(await overview().isVisible())
  assert.ok(!(await page.evaluate(() => window.__test.reader.tabs.map(t => t.slug))).includes('p-host'))
  assert.equal(await page.evaluate(() => window.__test.tabSnapshot('/mock-library', 'p-host')), null)
  assert.match(await page.locator('.tov-count').textContent(), /6 个标签页/)

  await card('p-probabilistic').click({ button: 'middle' })
  assert.ok(!(await cardKeys()).includes('p-probabilistic'))
  // Closing the selected card moves the selection along.
  await page.keyboard.press('Tab')
  const sel = await selected()
  await card(sel).locator('.tov-card-close').click()
  assert.notEqual(await selected(), sel)
  assert.equal(await card(HOME).locator('.tov-card-close').count(), 0, 'the list cannot be closed')

  await card(HOME).click()
  await overview().waitFor({ state: 'detached' })
  assert.equal(await activeKey(), null)

  await page.locator('.tab-overview-btn').click()
  await overview().waitFor()
  await shown()
  // Empty space beside the last row of cards, and inside a group's box, leave
  // it open, with the search field still focused so the keys keep working.
  await page.locator('.tov-card').last().scrollIntoViewIfNeeded()
  const last = await page.locator('.tov-card').last().boundingBox()
  const body = await page.locator('.tov-body').boundingBox()
  await page.mouse.click(body.x + body.width - 40, last.y + last.height / 2)
  const group = await page.locator('.tov-group').first().boundingBox()
  await page.mouse.click(group.x + group.width - 6, group.y + 6)
  await page.mouse.click(body.x + body.width / 2, body.y + body.height - 4)
  await page.waitForTimeout(200)
  assert.ok(await overview().isVisible())
  assert.equal(await page.evaluate(() => document.activeElement?.closest('.tov-search') !== null), true)
  const before = await selected()
  await page.keyboard.press(before === HOME ? 'ArrowRight' : 'ArrowLeft')
  assert.notEqual(await selected(), before)
  // Neither do the search bar or the count.
  await page.locator('.tov-count').click()
  await search().click()
  assert.ok(await overview().isVisible())
  await page.keyboard.press('Escape')
  await overview().waitFor({ state: 'detached' })

  await page.locator('.tab-overview-btn').click()
  await card('p-ems').click()
  await overview().waitFor({ state: 'detached' })
  assert.equal(await activeKey(), 'p-ems')
  assert.deepEqual(errors, [])
})

test('notes, canvases and lists show a drawn preview; edits show on the next opening', async () => {
  await open()
  await page.evaluate(async () => {
    const t = window.__test
    const paper = (id, title, author, year, added) => ({ id, slug: id, title, authors: [author], year, added_at: added, tags: [], file_type: 'pdf' })
    t.library.papers = [
      paper('id-a', 'an older paper on phosphors', 'Ada Li', 2021, '2024-01-01T00:00:00Z'),
      paper('id-b', 'energy-based models for planning', 'Bo Chen', 2025, '2025-06-01T00:00:00Z'),
    ]
    t.notes = { 'n-notes': '# 阅读笔记\n\nThe **key idea** of the paper.\n\n![figure](assets/fig.png)\n\n- first point\n- second point' }
    t.canvases = { c1: {
      nodes: [
        { node_id: 'n1', paper_id: 'id-a', x: 0, y: 0 },
        { node_id: 'n2', paper_id: 'id-b', x: 420, y: 260 },
        { node_id: 'n3', paper_id: '', node_type: 'text', x: 0, y: 200, content: '待读', font_size: 18 },
        { node_id: 'n4', paper_id: '', node_type: 'shape', shape_kind: 'ellipse', x: 600, y: -40, width: 120, height: 80, fill_color: '#ffd', color: 'javascript:alert(1)' },
      ],
      edges: [{ edge_id: 'e1', from_node_id: 'n1', to_node_id: 'n2' }, { edge_id: 'e2', from_node_id: 'n1', to_node_id: 'gone' }],
    } }
    const { snippets } = await import('/src/stores/snippetLibrary.ts')
    snippets.value = [{ id: 's1', libraryId: 'L1', text: 'Energy minimisation unifies reasoning and planning.', tags: [], note: '', paperId: 'id-b',
      paperTitle: 'Energy-based models for planning', page: 3, createdAt: '' }]
    t.reader.tabs.push({ slug: 'n-notes', title: '阅读笔记', fileType: 'md' }, { slug: 'snippets:L1', title: '摘录', kind: 'snippets', refId: 'L1' })
  })
  await page.locator('.tab-overview-btn').click()
  await shown()

  const note = card('n-notes')
  await note.locator('.tov-mini-doc h1').waitFor()
  assert.equal(await note.locator('.tov-mini-doc h1').textContent(), '阅读笔记')
  assert.match(await note.locator('.tov-mini-doc').textContent(), /key idea[\s\S]*second point/)
  assert.equal(await note.locator('img').count(), 0, 'note images are left out')

  const canvas = card('canvas:c1')
  await canvas.locator('svg .mini-card').first().waitFor()
  assert.equal(await canvas.locator('svg .mini-card').count(), 2)
  assert.equal(await canvas.locator('svg path.mini-edge').count(), 1, 'an edge to a missing node is dropped')
  assert.match(await canvas.locator('svg.tov-mini-canvas').textContent(), /Energy-Based Models For Planning[\s\S]*待读/)
  assert.equal(await canvas.locator('ellipse').evaluate(el => el.style.stroke), '', 'only colour values reach a style')

  const homeRows = await card(HOME).locator('.tov-mini-row-title').allTextContents()
  assert.deepEqual(homeRows, ['Energy-Based Models For Planning', 'An Older Paper On Phosphors'])
  assert.match(await card(HOME).locator('.tov-mini-row-meta').first().textContent(), /Bo Chen · 2025/)
  assert.match(await card('snippets:L1').locator('.tov-mini-row-title').textContent(), /Energy minimisation/)
  // Ebooks have nothing to draw yet.
  assert.equal(await card('b-diary').locator('.tov-thumb-empty').count(), 1)
  const reads = await page.evaluate(() => window.__test.calls.filter(c => c.command === 'get_library_note' || c.command === 'get_canvas'))
  assert.deepEqual(reads.map(c => c.args), [{ id: 'c1' }, { slug: 'n-notes', expectedRoot: '/mock-library' }])
  await shot('tab-overview-previews')

  // The note is read again next time, so an edit shows.
  await page.keyboard.press('Escape')
  await page.evaluate(() => { window.__test.notes['n-notes'] = '# Revised notes' })
  await page.locator('.tab-overview-btn').click()
  await page.waitForFunction(() => document.querySelector('[data-card-key="n-notes"] h1')?.textContent === 'Revised notes')
  assert.deepEqual(errors, [])
})

test('clicking a tab in the strip above goes straight to it', async () => {
  await open()
  await page.locator('.tab-overview-btn').click()
  await shown()
  await page.locator('.tabs-scroll .tab', { hasText: 'Probabilistic' }).click()
  await overview().waitFor({ state: 'detached' })
  assert.equal(await activeKey(), 'p-probabilistic')
  // The home tab too.
  await page.locator('.tab-overview-btn').click()
  await shown()
  await page.locator('.tabs-scroll .tab').first().click()
  await overview().waitFor({ state: 'detached' })
  assert.equal(await activeKey(), null)
  assert.deepEqual(errors, [])
})

test('English, a dark theme and a narrow window', async () => {
  await page.setViewportSize({ width: 560, height: 720 })
  try {
    await open({ locale: 'en', theme: 'dark' })
    assert.match(await page.locator('.tab-overview-btn').getAttribute('title'), /All tabs \(⇧⌘\\\)/)
    await page.locator('.tab-overview-btn').click()
    await overview().waitFor()
    assert.equal(await page.locator('.tov-count').textContent(), '7 tabs open')
    assert.equal(await search().getAttribute('placeholder'), 'Search tabs')
    assert.equal(await card('p-ems').locator('.tov-current').textContent(), 'Current')
    await page.waitForFunction(() => window.__test.thumbColor('p-host'))
    // Page copies are inverted like the pages themselves in dark themes.
    assert.match(await card('p-host').locator('img').evaluate(el => getComputedStyle(el).filter), /invert/)
    const layout = await page.locator('.tov-body').evaluate(el => ({
      overflow: el.scrollWidth - el.clientWidth,
      widths: [...el.querySelectorAll('.tov-card')].map(c => c.getBoundingClientRect().width),
    }))
    assert.ok(layout.overflow <= 0, JSON.stringify(layout))
    assert.ok(layout.widths.every(w => w >= 180), JSON.stringify(layout))
    await search().fill('zzz')
    assert.equal(await page.locator('.tov-empty').textContent(), 'No tabs match')
    await search().fill('')
    await shot('tab-overview-narrow-dark-en')
  } finally {
    await page.setViewportSize({ width: 1280, height: 820 })
  }
  assert.deepEqual(errors, [])
})

test('switching library closes the overview and drops page renders that finish late', async () => {
  await open({ hold: '1' })
  await page.locator('.tab-overview-btn').click()
  await page.waitForFunction(() => window.__test.held.length === 2)
  await page.evaluate(() => { window.__test.library.currentPath = '/other-library' })
  await overview().waitFor({ state: 'detached' })
  await page.evaluate(() => { for (const release of window.__test.held) release() })
  await page.waitForTimeout(150)
  const stored = await page.evaluate(() => ['p-probabilistic', 'p-host', 'p-triplet']
    .map(slug => window.__test.tabSnapshot('/mock-library', slug)))
  assert.deepEqual(stored, [null, null, null])
  // The queued renders for the old library never start.
  assert.equal((await renderCalls()).length, 2)
  assert.deepEqual(errors, [])
})

// ── The tab strip itself ──────────────────────────────────────────────────────

// Enough tabs that the strip scrolls well past both of its ends.
const ADD_TABS = `for (let i = 1; i <= 10; i++) window.__test.reader.tabs.push({ slug: 'extra-' + i, title: 'Extra paper number ' + i })`
// Waits until the strip has stopped moving; returns how many positions it passed through.
const SETTLE_STRIP = `new Promise(resolve => {
  const el = document.querySelector('.tabs-scroll'), seen = new Set([el.scrollLeft]); let last = el.scrollLeft, still = 0
  const tick = () => {
    if (Math.abs(el.scrollLeft - last) < 0.5) still++; else { still = 0; last = el.scrollLeft; seen.add(last) }
    if (still >= 8) resolve(seen.size); else requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
})`
// The active tab's centre minus the strip's centre, and whether the strip is at an end.
const ACTIVE_OFFSET = `(() => {
  const el = document.querySelector('.tabs-scroll'), strip = el.getBoundingClientRect()
  const tab = el.querySelector('.tab.active').getBoundingClientRect()
  return { offset: tab.left + tab.width / 2 - (strip.left + strip.width / 2), scrollLeft: el.scrollLeft,
    max: el.scrollWidth - el.clientWidth, visible: tab.left >= strip.left - 1 && tab.right <= strip.right + 1 }
})()`

test('clicking a tab at either edge of the strip brings it to the middle', async () => {
  await open()
  await page.evaluate(ADD_TABS)
  await page.evaluate(() => { document.querySelector('.tabs-scroll').scrollLeft = 0 })
  // A tab cut off by the right edge, clicked on its visible part.
  const edgeTab = side => page.evaluate(side => {
    const strip = document.querySelector('.tabs-scroll').getBoundingClientRect()
    const tab = [...document.querySelectorAll('.tabs-scroll .tab')].find(el => {
      const r = el.getBoundingClientRect()
      return side === 'right' ? r.left < strip.right - 30 && r.right > strip.right : r.right > strip.left + 30 && r.left < strip.left
    })
    const r = tab.getBoundingClientRect()
    return { title: tab.title, x: side === 'right' ? (r.left + strip.right) / 2 : (strip.left + r.right) / 2, y: r.top + r.height / 2 }
  }, side)

  const right = await edgeTab('right')
  await page.mouse.click(right.x, right.y)
  const passed = await page.evaluate(SETTLE_STRIP)
  let state = await page.evaluate(ACTIVE_OFFSET)
  assert.match(await page.evaluate(() => window.__test.reader.activeTab.title), new RegExp(right.title, 'i'))
  assert.ok(Math.abs(state.offset) <= 2, JSON.stringify(state))
  assert.ok(passed > 2, 'the strip glides rather than jumps')

  // Now one cut off on the left.
  await page.evaluate(() => { const el = document.querySelector('.tabs-scroll'); el.scrollLeft = el.scrollWidth })
  const left = await edgeTab('left')
  await page.mouse.click(left.x, left.y)
  await page.evaluate(SETTLE_STRIP)
  state = await page.evaluate(ACTIVE_OFFSET)
  assert.ok(Math.abs(state.offset) <= 2, JSON.stringify(state))

  // Switching any other way (the overview, a link) centres it too; the ends stop at the edge.
  await page.evaluate(() => window.__test.reader.switchTab('extra-10'))
  await page.evaluate(SETTLE_STRIP)
  state = await page.evaluate(ACTIVE_OFFSET)
  assert.ok(state.visible && Math.abs(state.scrollLeft - state.max) <= 1, JSON.stringify(state))
  await page.evaluate(() => window.__test.reader.showList())
  await page.evaluate(SETTLE_STRIP)
  state = await page.evaluate(ACTIVE_OFFSET)
  assert.ok(state.visible && state.scrollLeft === 0, JSON.stringify(state))

  // A tab inside a collapsed group: the group opens and the tab comes into view.
  await page.evaluate(() => { document.querySelector('.tabs-scroll').scrollLeft = 99999; window.__test.reader.switchTab('p-triplet') })
  await page.waitForFunction(() => document.querySelector('.tabs-scroll .tab.active'))
  await page.waitForTimeout(400)
  await page.evaluate(SETTLE_STRIP)
  state = await page.evaluate(ACTIVE_OFFSET)
  assert.ok(state.visible && (Math.abs(state.offset) <= 2 || state.scrollLeft === 0), JSON.stringify(state))
  assert.deepEqual(errors, [])
})

test('the overview keeps the keyboard: ⌘F, an IME Enter, and clicks on the strip above', async () => {
  await open()
  await page.locator('.tab-overview-btn').click()
  await shown()
  const searchFocused = () => page.evaluate(() => !!document.activeElement?.closest('.tov-search'))

  // ⌘F / Ctrl+F select this search; the reader underneath never sees them.
  await search().fill('energy')
  await page.keyboard.press('ControlOrMeta+f')
  assert.equal(await searchFocused(), true)
  assert.deepEqual(await search().evaluate(input => [input.selectionStart, input.selectionEnd]), [0, 6])
  assert.ok(!(await page.evaluate(() => window.__test.windowKeys)).includes('f'))

  // WebKit sends the Enter that confirms an IME candidate with keyCode 229 and
  // isComposing false: it must not open the selected card.
  const before = await activeKey()
  await search().evaluate(input => input.dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Enter', keyCode: 229, which: 229, bubbles: true, cancelable: true })))
  await page.waitForTimeout(150)
  assert.equal(await overview().count(), 1)
  assert.equal(await activeKey(), before)
  await search().fill('')

  // Folding a group or closing a tab in the strip keeps the overview open and
  // its keys working: Esc still closes it rather than reaching the reader.
  await page.locator('[data-group-chip="g1"]').click()
  await page.waitForFunction(() => !!document.activeElement?.closest('.tov-search'))
  const strip = page.locator('.tab.tab-paper', { hasText: 'Probabilistic' })
  await strip.hover()
  await strip.locator('.tab-close').click()
  await page.waitForFunction(() => !!document.activeElement?.closest('.tov-search'))
  assert.equal(await overview().count(), 1)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Escape')
  await overview().waitFor({ state: 'detached' })
  const keys = await page.evaluate(() => window.__test.windowKeys)
  assert.ok(!keys.includes('Escape') && !keys.includes('ArrowRight'), JSON.stringify(keys))
  assert.deepEqual(errors, [])
})

test('a page render that finishes after its card was closed keeps nothing', async () => {
  await open({ hold: '1' })
  await page.locator('.tab-overview-btn').click()
  await shown()
  await page.waitForFunction(() => window.__test.held.length >= 1)
  const slug = (await renderCalls())[0].slug
  await card(slug).hover()
  await card(slug).locator('.tov-card-close').click()
  await page.evaluate(() => { for (const release of window.__test.held) release() })
  await page.waitForTimeout(300)
  assert.equal(await page.evaluate(s => window.__test.reader.tabs.some(t => t.slug === s), slug), false)
  assert.equal(await page.evaluate(s => !!window.__test.tabSnapshot('/mock-library', s), slug), false)
})

test('in the system WKWebView, a clicked edge tab glides to the middle of the strip', { skip: !hasSystemWebView }, async () => {
  const result = await runInSystemWebView(`${origin}/__tab-overview`, '!!window.__test?.ready', `
    ${ADD_TABS};
    await new Promise(r => setTimeout(r, 100));
    const el = document.querySelector('.tabs-scroll'), strip = el.getBoundingClientRect();
    el.scrollLeft = 0;
    const tab = [...el.querySelectorAll('.tab')].find(t => { const r = t.getBoundingClientRect(); return r.left < strip.right - 30 && r.right > strip.right });
    tab.click();
    const passed = await ${SETTLE_STRIP};
    return { passed, ...${ACTIVE_OFFSET} };`)
  assert.ok(Math.abs(result.offset) <= 2, JSON.stringify(result))
  assert.ok(result.passed > 2, JSON.stringify(result))
})

test('in the system WKWebView: the shortcut opens it, page thumbnails decode and the search has focus', { skip: !hasSystemWebView }, async () => {
  const snapshot = process.env.ARGUS_TEST_OUTPUT_DIR && `${process.env.ARGUS_TEST_OUTPUT_DIR}/tab-overview-webkit.png`
  if (snapshot) await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
  const result = await runInSystemWebView(`${origin}/__tab-overview`, '!!window.__test?.ready', `
    const t = window.__test, sleep = ms => new Promise(r => setTimeout(r, ms));
    dispatchEvent(new KeyboardEvent('keydown', { key: '|', code: 'Backslash', metaKey: true, shiftKey: true, bubbles: true }));
    while (!document.querySelector('.tab-overview')) await sleep(20);
    const keys = ['p-ems', 'p-probabilistic', 'p-host', 'p-triplet'];
    while (!keys.every(k => t.thumbColor(k))) await sleep(30);
    await sleep(300);
    return {
      cards: document.querySelectorAll('[data-card-key]').length,
      colours: keys.map(k => t.thumbColor(k)),
      focused: !!document.activeElement?.closest('.tov-search'),
      renders: t.calls.filter(c => c.command === 'render_page_png').length,
    };`, { snapshot })
  const near = (actual, expected) => actual.every((v, i) => Math.abs(v - expected[i]) <= 6)
  assert.equal(result.cards, 8)
  assert.ok(near(result.colours[0], [200, 30, 30]), JSON.stringify(result))
  for (const colour of result.colours.slice(1)) assert.ok(near(colour, [20, 160, 60]), JSON.stringify(result))
  assert.equal(result.focused, true)
  assert.equal(result.renders, 4)
})
