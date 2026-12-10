// A write approval stays with the conversation whose answer asked for it: the
// paper AI sidebar and standalone window, library chat and canvas chat. Real Vue
// components with mocked desktop/provider I/O; localhost only, no library, model
// or clipboard access. Run with ARGUS_TEST_PLAYWRIGHT pointing to a Playwright
// index.mjs (Chrome channel); ARGUS_TEST_OUTPUT_DIR optionally keeps screenshots.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
const { chromium } = await import(process.env.ARGUS_TEST_PLAYWRIGHT || 'playwright')
let server, browser, page, origin
const errors = []
const mocks = {
  '@tauri-apps/api/core': `export const invoke = (command, args) => window.__test?.invoke(command, args) ?? Promise.resolve(null);
    export const convertFileSrc = path => path; export const isTauri = () => false;`,
  '@tauri-apps/api/event': `export const listen = async (name, callback) => {
    if (!window.__test) return () => {};
    const callbacks = window.__test.listeners.get(name) || new Set();
    window.__test.listeners.set(name, callbacks); callbacks.add(callback); return () => callbacks.delete(callback);
  }; export const emit = async (name, payload) => window.__test?.emit(name, payload);
     export const emitTo = async (target, name, payload) => window.__test?.emit(name, payload);`,
  '@tauri-apps/api/window': `export const getCurrentWindow = () => ({ label: 'main',
    onResized: async () => () => {}, onFocusChanged: async () => () => {} });
    export class Window { static async getByLabel() { return null; } }`,
  '@tauri-apps/api/webviewWindow': `export const getCurrentWebviewWindow = () => ({ label: 'main' });
    export class WebviewWindow { static async getByLabel() { return null; } }`,
}

before(async () => {
  server = await createServer({ configFile: false, root: new URL('../', import.meta.url).pathname, appType: 'custom',
    plugins: [{ name: 'mock-desktop', enforce: 'pre',
      resolveId: source => source in mocks ? '\0mock:' + source : null,
      load: id => id.startsWith('\0mock:') ? mocks[id.slice(6)] : null,
    }, vue()],
    optimizeDeps: { entries: ['src/components/tabs/AiTab.vue', 'src/components/LibraryChat.vue', 'src/components/tabs/CanvasChatTab.vue'] },
    server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  server.middlewares.use(async (req, res, next) => {
    if (!req.url.startsWith('/__write-scope')) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(await server.transformIndexHtml(req.url, `<!doctype html><html><meta charset="utf-8"><link rel="icon" href="data:,"><body><div id="app"></div>
      <style>body{margin:0}#app{height:100vh}.test-panel{height:100vh;width:520px}.lc-root{height:100vh}</style>
      <script type="module">
      import { createApp, h, ref, watch } from 'vue';
      import { createPinia } from 'pinia';
      import { createI18n } from 'vue-i18n';
      import { addCollection } from '@iconify/vue';
      import fluent from '@iconify-json/fluent/icons.json';
      import AiTab from '/src/components/tabs/AiTab.vue';
      import LibraryChat from '/src/components/LibraryChat.vue';
      import CanvasChat from '/src/components/tabs/CanvasChatTab.vue';
      import { useAiStore } from '/src/stores/ai.ts';
      import { useCanvasStore } from '/src/stores/canvas.ts';
      import { useSettingsStore } from '/src/stores/settings.ts';
      import { useLibraryStore } from '/src/stores/library.ts';
      import { zh, en } from '/src/i18n/locales.ts';
      import '/src/assets/main.css'; import '/src/assets/themes.css';
      addCollection(fluent);
      const mode = new URLSearchParams(location.search).get('mode'), slug = ref('paper');
      const test = window.__test = { requests: [], calls: [], listeners: new Map(),
        emit(name, payload) { for (const cb of test.listeners.get(name) || []) cb({ payload }); },
        switchPaper: value => slug.value = value,
        finish(index, text='finished') { const r=test.requests[index]; if (r.finished) return; r.finished=true; r.resolve(text); },
        invoke(command, args) {
          test.calls.push({command,args});
          if (command === 'get_current_library') return Promise.resolve('/mock-library');
          if (command === 'get_ai_settings') return Promise.resolve(JSON.parse(JSON.stringify(test.aiSettings)));
          if (command === 'get_paper_meta') return Promise.resolve({title:'Example paper',abstract:'A paper'});
          if (['get_paper_ai_conversations','get_paper_chat','get_library_conversations','list_papers','get_canvas_ai_conversations'].includes(command)) return Promise.resolve([]);
          if (command === 'chat_with_library') return new Promise((resolve,reject) => test.requests.push({args,resolve,reject}));
          if (command === 'cancel_ai_request') {
            const r = test.requests.find(r => r.args.requestId === args.requestId);
            if (r && !r.finished) { r.finished=true; r.reject('cancelled'); }
          }
          return Promise.resolve(null);
        },
      };
      const panel = child => h('div',{class:'test-panel'},[child]);
      const app = createApp({setup(){return () => mode === 'library' ? h(LibraryChat)
        : mode === 'canvas' ? panel(h(CanvasChat,{canvasId:'canvas'}))
        : panel(h(AiTab,{slug:slug.value,standalone:mode === 'standalone'}));}});
      const pinia=createPinia(); app.use(pinia);
      app.use(createI18n({legacy:false,locale:'zh',messages:{zh,en}}));
      const ai=useAiStore(pinia); ai.loaded=true;
      ai.settings={default_provider_id:'provider',default_model_id:'test-vision',providers:[{
        id:'provider',name:'Example',enabled:true,kind:'custom',base_url:'https://example.test/v1',
        models:[{id:'test-vision',display_name:'Test vision',capabilities:['vision','tool_calling']}],
      }]};
      test.aiSettings=JSON.parse(JSON.stringify(ai.settings));
      ai.load=async()=>{};
      useSettingsStore(pinia).load=async()=>{};
      test.canvas=useCanvasStore(pinia);
      // Every step the canvas panel would see, in order.
      test.canvasSteps=[];
      watch(()=>test.canvas.canvasEditRequest,r=>test.canvasSteps.push(r?r.requestId+':'+r.phase:null),{flush:'sync'});
      useLibraryStore(pinia).papers=[{slug:'paper',id:'id-paper',title:'Example paper',authors:[],tags:[],added_at:'',reading_status:'unread',status:{}}];
      app.mount('#app'); test.mounted=true;
      </script></body></html>`))
  })
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width: 1100, height: 840 } })
  await context.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort())
  page = await context.newPage(); page.on('pageerror', e => { errors.push(e.message); console.error('Browser error:', e.message) })
})
after(async () => { await browser?.close(); await server?.close() })

const composerSelector = mode => mode === 'canvas' ? '.cc-composer textarea' : '.composer textarea'
async function open(mode) {
  await page.goto(`${origin}/__write-scope?mode=${mode}`)
  await page.waitForFunction(() => window.__test?.mounted, null, { timeout: 10000 })
  await page.locator(composerSelector(mode)).last().waitFor()
  await page.waitForFunction(mode => window.__test.calls.some(c => mode === 'canvas'
    ? c.command === 'get_canvas_ai_conversations' : c.command === 'list_papers' || c.command === 'get_paper_meta'), mode)
  await page.waitForFunction(() => window.__test.calls.some(c => c.command === 'get_current_library'))
}
async function send(mode, text) {
  const composer = page.locator(composerSelector(mode)).last()
  await composer.fill(text); await composer.press('Enter')
}
const count = n => page.waitForFunction(n => window.__test.requests.length === n, n)
const finish = index => page.evaluate(index => window.__test.finish(index), index)
const confirm = (index, requestId, preview) => page.evaluate(({index, requestId, preview}) =>
  window.__test.emit(window.__test.requests[index].args.eventName + '-confirm', { requestId, preview }), {index, requestId, preview})
const decisions = () => page.evaluate(() => window.__test.calls.filter(c => c.command === 'resolve_agent_write')
  .map(c => ({ requestId: c.args.requestId, approved: c.args.approved, colors: c.args.passageColors ?? null })))
const card = () => page.locator('.write-confirm, .ce-confirm')
const markPreview = text => ({ tool: 'create_paper_annotations', slug: 'paper', paperTitle: 'Example paper', noteTitle: '', content: '',
  duplicateTitle: false, passages: [{ page: 1, text, note: '解释', color: '#FFEB3B', style: 'highlight' }] })
const notePreview = title => ({ tool: 'create_paper_note', slug: 'paper', paperTitle: 'Example paper', noteTitle: title,
  content: 'Body of ' + title, duplicateTitle: false })
const canvasPreview = { tool: 'edit_canvas', canvasId: 'canvas', canvasName: 'Canvas', ops: [],
  summary: { addedNodes: 1, addedEdges: 0, updatedNodes: 0, updatedEdges: 0, removedNodes: 0, removedEdges: 0, lines: ['＋ Node A'] } }

async function newConversation(mode) {
  if (mode === 'canvas') await page.locator('.cc-header-actions').getByTitle('新建对话', { exact: true }).click()
  else await page.locator('.composer .toolbar-btn[title="新建对话"]').click()
}
async function showHistory(mode) {
  if (mode === 'sidebar') await page.getByTitle('对话历史', { exact: true }).click()
  if (mode === 'canvas' && !await page.locator('.cc-history').count()) await page.getByTitle('历史对话', { exact: true }).click()
}
const historyRow = (mode, title) => page.locator(mode === 'library' ? '.conv-item' : mode === 'canvas' ? '.cc-history-item' : '.history-item').filter({ hasText: title })
const clickRow = (mode, title) => historyRow(mode, title).click()

test('writeApprovals: filtering and removal are by conversation and request id', async () => {
  const { writesForConversation, withoutWrite, awaitingApprovalElsewhere } = await server.ssrLoadModule('/src/utils/writeApprovals.ts')
  const writes = [{ requestId: 'a1', convId: 'A' }, { requestId: 'b1', convId: 'B' }, { requestId: 'a2', convId: 'A' }]
  assert.deepEqual(writesForConversation(writes, 'A').map(w => w.requestId), ['a1', 'a2'])
  assert.deepEqual(writesForConversation(writes, 'B').map(w => w.requestId), ['b1'])
  assert.deepEqual(writesForConversation(writes, null), [])
  assert.deepEqual(writesForConversation(writes, undefined), [])
  assert.deepEqual(withoutWrite(writes, 'b1').map(w => w.requestId), ['a1', 'a2'])
  assert.deepEqual(withoutWrite(writes, 'missing'), writes)
  assert.equal(awaitingApprovalElsewhere(['A'], 'A'), false)
  assert.equal(awaitingApprovalElsewhere(['A', 'B'], 'A'), true)
  assert.equal(awaitingApprovalElsewhere(['A'], null), true)
  assert.equal(awaitingApprovalElsewhere(['C'], 'A', new Set(['A', 'B'])), false, 'only conversations listed in this view')
  assert.equal(awaitingApprovalElsewhere(['B'], 'A', new Set(['A', 'B'])), true)
})

for (const mode of ['sidebar', 'standalone', 'library']) {
  test(`${mode}: a write approval stays in the conversation whose answer asked for it`, async () => {
    await open(mode)
    await send(mode, 'guided reading'); await count(1)
    await confirm(0, 'a-mark', markPreview('First passage'))
    await card().waitFor()
    assert.match(await card().innerText(), /First passage/)

    // The user opens another conversation of the same paper while A waits.
    await newConversation(mode)
    assert.equal(await card().count(), 0, "A's approval is not shown in B")
    assert.equal(await page.locator('.other-paper-approval').count(), 0, 'the history marks it; no other-paper notice')
    if (mode === 'sidebar') {
      const dot = page.locator('.history-btn .history-approval-dot')
      await dot.waitFor()
      assert.equal(await dot.getAttribute('title'), '等待批准')
      if (process.env.ARGUS_TEST_OUTPUT_DIR) {
        await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
        await page.locator('.test-panel').screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/write-scope-sidebar-button.png` })
      }
    }
    await send(mode, 'another question'); await count(2)
    await confirm(1, 'b-note', notePreview('Note for B'))
    await confirm(0, 'a-mark-2', markPreview('Second passage'))
    await card().waitFor()
    const inB = await card().innerText()
    assert.match(inB, /Note for B/)
    assert.doesNotMatch(inB, /First passage|Second passage/)
    assert.equal(await card().locator('.wc-queued').count(), 0, "A's requests are not counted as queued in B")
    await showHistory(mode)
    assert.equal(await historyRow(mode, 'guided reading').locator('.conv-pulse.awaiting-approval').count(), 1)
    assert.equal(await historyRow(mode, 'another question').locator('.conv-pulse.awaiting-approval').count(), 1)
    if (process.env.ARGUS_TEST_OUTPUT_DIR) {
      await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
      await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/write-scope-${mode}.png` })
    }
    if (mode === 'sidebar') await page.locator('.history-head .icon-btn').click()

    // Refusing in B answers B's own request and nothing else.
    await card().locator('.wc-actions .wc-btn:not(.primary)').click()
    assert.deepEqual(await decisions(), [{ requestId: 'b-note', approved: false, colors: null }])
    assert.equal(await card().count(), 0)
    await showHistory(mode)
    assert.equal(await historyRow(mode, 'another question').locator('.conv-pulse.awaiting-approval').count(), 0)
    assert.equal(await historyRow(mode, 'guided reading').locator('.conv-pulse.awaiting-approval').count(), 1)

    // Back in A both of its requests are there, in order, and can be answered.
    await clickRow(mode, 'guided reading')
    await card().waitFor()
    assert.match(await card().innerText(), /First passage/)
    assert.match(await card().locator('.wc-queued').innerText(), /1/)
    if (mode === 'sidebar') assert.equal(await page.locator('.history-approval-dot').count(), 0, 'nothing waits elsewhere now')
    await card().locator('.wc-actions .primary').click()
    await page.locator('.write-confirm').filter({ hasText: 'Second passage' }).waitFor()
    assert.equal(await card().locator('.wc-queued').count(), 0)
    await card().locator('.wc-actions .primary').click()
    assert.equal(await card().count(), 0)
    assert.deepEqual(await decisions(), [
      { requestId: 'b-note', approved: false, colors: null },
      { requestId: 'a-mark', approved: true, colors: ['#FFEB3B'] },
      { requestId: 'a-mark-2', approved: true, colors: ['#FFEB3B'] },
    ])
    await showHistory(mode)
    assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(), 0)
    if (mode === 'sidebar') await page.locator('.history-head .icon-btn').click()
    await finish(0); await finish(1)
    assert.deepEqual(errors, [])
  })
}

test('library: a request in a folded branch unfolds it, so its waiting dot shows', async () => {
  await open('library')
  await send('library', 'parent question'); await count(1); await finish(0)
  await page.locator('.msg-row.assistant').first().hover()
  await page.locator('.branch-action').first().click()
  await page.locator('.conv-item.is-branch').waitFor()
  await send('library', 'branch question'); await count(2)
  // Back on the parent, with its branch folded away.
  await page.locator('.conv-item:not(.is-branch)').filter({ hasText: 'parent question' }).click()
  await page.locator('.conv-item:not(.is-branch) .chat-branch-toggle').click()
  assert.equal(await page.locator('.conv-item.is-branch').count(), 0)
  await confirm(1, 'branch-mark', markPreview('Branch passage'))
  const branchRow = page.locator('.conv-item.is-branch')
  await branchRow.waitFor()
  assert.equal(await branchRow.locator('.conv-pulse.awaiting-approval').count(), 1)
  assert.equal(await card().count(), 0, 'its card waits in the branch itself')
  await branchRow.click()
  await card().waitFor()
  await card().locator('.wc-actions .wc-btn:not(.primary)').click()
  await finish(1)
  assert.deepEqual(errors, [])
})

test('sidebar: a paper switch leaves the approval with its own paper and conversation', async () => {
  await open('sidebar')
  await send('sidebar', 'mark this paper'); await count(1)
  await confirm(0, 'paper-mark', markPreview('Paper passage'))
  await card().waitFor()
  // Left for a fresh conversation, then another paper: the card stays behind.
  await newConversation('sidebar')
  await page.evaluate(() => window.__test.switchPaper('other-paper'))
  await page.waitForFunction(() => window.__test.calls.some(c => c.command === 'get_paper_ai_conversations' && c.args?.slug === 'other-paper'))
  assert.equal(await card().count(), 0, 'not shown on another paper')
  // This paper's history has no dot for it, so a notice says where it waits.
  const notice = page.locator('.other-paper-approval')
  await notice.waitFor()
  assert.match(await notice.innerText(), /Example paper/)
  assert.equal(await page.locator('.history-approval-dot').count(), 0)
  // Its button opens that paper (MainView's listener, simulated) and the very
  // conversation that waits, not the one last open there.
  await page.evaluate(() => window.__test.listeners.set('argus-open-paper', new Set([({ payload }) => {
    window.__test.opened = payload; window.__test.switchPaper(payload.slug)
  }])))
  await notice.locator('button').click()
  assert.deepEqual(await page.evaluate(() => window.__test.opened), { slug: 'paper', title: 'Example paper', root: '/mock-library' })
  // The card shows only in its own conversation, so that one is open now.
  await card().waitFor()
  assert.equal(await notice.count(), 0)
  assert.match(await card().innerText(), /Paper passage/)
  await card().locator('.wc-actions .primary').click()
  assert.deepEqual(await decisions(), [{ requestId: 'paper-mark', approved: true, colors: ['#FFEB3B'] }])
  await finish(0)
  assert.deepEqual(errors, [])
})

test('canvas: edits and notes wait in their own conversation; deleting it refuses them', async () => {
  await open('canvas')
  await send('canvas', 'canvas question A'); await count(1)
  await confirm(0, 'canvas-edit', canvasPreview)
  await page.locator('.ce-confirm').waitFor()
  assert.equal(await page.evaluate(() => window.__test.canvas.canvasEditRequest?.requestId), 'canvas-edit')

  await newConversation('canvas')
  assert.equal(await card().count(), 0, "A's canvas edit is not shown in B")
  assert.equal(await page.evaluate(() => window.__test.canvas.canvasEditRequest), null, 'nor drawn on the canvas')
  const buttonDot = page.locator('.cc-history-btn .cc-approval-dot')
  await buttonDot.waitFor()
  assert.equal(await buttonDot.getAttribute('title'), '等待批准')
  await showHistory('canvas')
  assert.equal(await historyRow('canvas', 'canvas question A').locator('.cc-approval-dot').count(), 1)
  await clickRow('canvas', 'canvas question A')
  await page.locator('.ce-confirm').waitFor()
  assert.equal(await buttonDot.count(), 0)
  assert.equal(await page.evaluate(() => window.__test.canvas.canvasEditRequest?.phase), 'preview', 'drawn again on return')
  // A second edit queued behind it is drawn only once the first is answered,
  // and answering the first applies the first.
  await confirm(0, 'canvas-edit-2', canvasPreview)
  assert.equal(await page.evaluate(() => window.__test.canvas.canvasEditRequest?.requestId), 'canvas-edit')
  await page.evaluate(() => { window.__test.canvasSteps = [] })
  await page.locator('.ce-confirm .ce-actions .primary').click()
  await page.waitForFunction(() => window.__test.canvas.canvasEditRequest?.requestId === 'canvas-edit-2')
  assert.deepEqual(await page.evaluate(() => window.__test.canvasSteps), ['canvas-edit:apply', 'canvas-edit-2:preview'])
  await page.locator('.ce-confirm .ce-actions .primary').click()
  assert.deepEqual(await decisions(), [
    { requestId: 'canvas-edit', approved: true, colors: null },
    { requestId: 'canvas-edit-2', approved: true, colors: null },
  ])
  assert.equal(await page.evaluate(() => window.__test.canvas.canvasEditRequest?.phase), 'apply')

  // A note request waits in A; deleting A from B refuses it, and a request that
  // arrives for the deleted conversation is refused at once.
  await confirm(0, 'canvas-note', notePreview('Canvas note'))
  await page.locator('.write-confirm').waitFor()
  await newConversation('canvas')
  assert.equal(await card().count(), 0)
  await showHistory('canvas')
  await historyRow('canvas', 'canvas question A').locator('.cc-icon-btn.tiny').click()
  assert.deepEqual((await decisions()).at(-1), { requestId: 'canvas-note', approved: false, colors: null })
  await confirm(0, 'late-edit', canvasPreview)
  assert.deepEqual((await decisions()).at(-1), { requestId: 'late-edit', approved: false, colors: null })
  assert.notEqual(await page.evaluate(() => window.__test.canvas.canvasEditRequest?.requestId), 'late-edit', 'nothing is drawn for it')
  assert.equal(await card().count(), 0)
  assert.equal(await page.locator('.cc-approval-dot').count(), 0)
  await finish(0)
  assert.deepEqual(errors, [])
})

test('canvas: the floating model picker sits below an open history list, not over its rows', async () => {
  await open('canvas')
  const box = selector => page.locator(selector).boundingBox()
  const header = await box('.cc-header')
  // History closed: the same slot as before (and as the paper AI tab's pill).
  assert.equal((await box('.cc-model-picker')).y, header.y + header.height + 18)

  // Enough conversations to fill the list to its maximum height.
  for (let i = 0; i < 8; i++) {
    if (i) await newConversation('canvas')
    await send('canvas', `canvas history ${i}`); await count(i + 1); await finish(i)
  }
  await showHistory('canvas')
  const history = await box('.cc-history')
  const picker = await box('.cc-model-picker')
  assert.ok(picker.y >= history.y + history.height, `picker top ${picker.y} is below the history list's bottom ${history.y + history.height}`)
  assert.equal(picker.y, history.y + history.height + 18)

  // Every visible row takes a click at its middle, where the pill used to sit.
  const rows = page.locator('.cc-history-item')
  for (let i = 0; i < await rows.count(); i++) {
    const row = rows.nth(i)
    const rect = await row.boundingBox()
    if (rect.y + rect.height > history.y + history.height) break
    const hit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest('.cc-history-item'),
      { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })
    assert.ok(hit, `row ${i} is not covered`)
  }
  if (process.env.ARGUS_TEST_OUTPUT_DIR) await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/canvas-history-picker.png` })

  // The model menu still opens from the moved pill and closes again.
  await page.locator('.cc-model-trigger').click()
  await page.locator('.cc-model-menu').waitFor()
  const menu = await box('.cc-model-menu')
  assert.ok(menu.y >= (await box('.cc-model-picker')).y, 'the menu hangs below the pill')
  await page.locator('.cc-model-trigger').click()
  assert.equal(await page.locator('.cc-model-menu').count(), 0)

  // Closing the list returns the pill to its slot under the header.
  await page.getByTitle('历史对话', { exact: true }).click()
  assert.equal(await page.locator('.cc-history').count(), 0)
  assert.equal((await box('.cc-model-picker')).y, header.y + header.height + 18)

  // Opening a conversation from the middle of its row closes the list too.
  await showHistory('canvas')
  await historyRow('canvas', 'canvas history 0').click()
  assert.equal(await page.locator('.cc-user-bubble').first().textContent(), 'canvas history 0')
  assert.equal(await page.locator('.cc-history').count(), 0)
  assert.equal((await box('.cc-model-picker')).y, header.y + header.height + 18)
  assert.deepEqual(errors, [])
})
