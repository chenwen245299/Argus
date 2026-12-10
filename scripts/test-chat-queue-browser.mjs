// Real Vue composers with mocked desktop/provider I/O. No external requests.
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
  }, vue()], optimizeDeps: { entries: ['src/components/tabs/AiTab.vue', 'src/components/LibraryChat.vue'] },
  server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  server.middlewares.use(async (req, res, next) => {
    if (!req.url.startsWith('/__queue-test')) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(await server.transformIndexHtml(req.url, `<!doctype html><html><meta charset="utf-8"><body><div id="app"></div>
      <style>body{margin:0}#app{height:100vh}.test-panel{height:100vh;width:500px}.lc-root{height:100vh}</style>
      <script>
      // Counts component updates (Vue reports them to a devtools hook in development builds).
      if (location.search.includes('count-renders')) {
        window.__renders = {};
        window.__VUE_DEVTOOLS_GLOBAL_HOOK__ = { enabled: true, on() {}, once() {}, off() {}, appRecords: [], emit(event, ...args) {
          const name = event === 'component:updated' && args[3]?.type?.__name;
          if (name) window.__renders[name] = (window.__renders[name] || 0) + 1;
        } };
      }
      </script>
      <script type="module">
      import { createApp, h, ref } from 'vue';
      import { createPinia } from 'pinia';
      import { createI18n } from 'vue-i18n';
      import { addCollection } from '@iconify/vue';
      import fluent from '@iconify-json/fluent/icons.json';
      import AiTab from '/src/components/tabs/AiTab.vue';
      import LibraryChat from '/src/components/LibraryChat.vue';
      import { useAiStore } from '/src/stores/ai.ts';
      import { useSettingsStore } from '/src/stores/settings.ts';
      import { useThinkingStore } from '/src/stores/thinking.ts';
      import { zh, en } from '/src/i18n/locales.ts';
      import '/src/assets/main.css'; import '/src/assets/themes.css';
      addCollection(fluent);
      const mode = new URLSearchParams(location.search).get('mode'), slug = ref('paper');
      const savedReasoning = new URLSearchParams(location.search).has('reasoning-history');
      const test = window.__test = { requests: [], calls: [], listeners: new Map(), saved: [], cancelAuto: true,
        emit(name, payload) { for (const cb of test.listeners.get(name) || []) cb({ payload }); },
        switchPaper: value => slug.value = value,
        finish(index, text='finished') { const r=test.requests[index]; r.finished=true; r.resolve(text); },
        invoke(command, args) {
          test.calls.push({command,args});
          if (command === 'get_current_library') return Promise.resolve('/mock-library');
          if (command === 'get_ai_settings') return Promise.resolve(JSON.parse(JSON.stringify(test.aiSettings)));
          if (command === 'prepare_library_chat_context' && test.costContext) return Promise.resolve({messages:args.messages,compacted:false,usage:{
            usedTokens:6000,contextWindow:100000,remainingTokens:94000,systemTokens:1000,toolsTokens:1000,messageTokens:4000,
            reservedTokens:1000,thresholdTokens:80000,estimated:true,capacityEstimated:false,mediaEstimated:false,canCompact:true,providerId:args.providerId,modelId:args.modelId}});
          if (command === 'get_paper_meta') return Promise.resolve({title:'Example paper',abstract:'A paper'});
          if (new URLSearchParams(location.search).has('replay-steered') && ['get_library_conversations','get_paper_ai_conversations'].includes(command)) return Promise.resolve(JSON.parse(sessionStorage.getItem('steered-conversation')||'[]'));
          const longTurns = Number(new URLSearchParams(location.search).get('long') || 0);
          if (longTurns && ['get_library_conversations','get_paper_ai_conversations'].includes(command)) {
            const createdAt='2026-10-15T00:00:00Z', messages=[], nodes=[];
            for (let i=0;i<longTurns;i++) {
              const user={id:'u'+i,role:'user',content:'问题 '+i,createdAt};
              const answer={id:'a'+i,content:'## 回答 '+i+'\\n\\n公式 $x_'+i+'$ 与 **重点**。',createdAt,
                providerId:'provider',providerName:'Example',modelId:'test-vision',modelName:'Test vision'};
              messages.push(user,{...answer,role:'assistant'});
              nodes.push(user,{id:'g'+i,role:'assistantGroup',promptId:user.id,createdAt,answers:[answer]});
            }
            return Promise.resolve([{id:'long-conversation',slug:'paper',title:'Long',createdAt,updatedAt:createdAt,
              selectedPaperSlugs:[],messages,nodes}]);
          }
          if (savedReasoning && ['get_library_conversations','get_paper_ai_conversations'].includes(command)) {
            const createdAt='2026-10-15T00:00:00Z';
            const user={id:'saved-user',role:'user',content:'Saved question',createdAt};
            const answer={id:'saved-answer',content:'Saved answer',reasoningContent:'Saved reasoning',createdAt,
              providerId:'provider',providerName:'Example',modelId:'test-vision',modelName:'Test vision'};
            return Promise.resolve([{id:'saved-conversation',slug:'paper',title:'Saved conversation',createdAt,updatedAt:createdAt,
              selectedPaperSlugs:[],messages:[user,{...answer,role:'assistant'}],
              nodes:[user,{id:'saved-group',role:'assistantGroup',promptId:user.id,createdAt,answers:[answer]}]}]);
          }
          const paperCount = Number(new URLSearchParams(location.search).get('papers') || 0);
          if (command === 'list_papers' && paperCount) return Promise.resolve(Array.from({ length: paperCount }, (_, i) => ({
            slug: 'paper-' + i, title: (i === 7 ? 'Attention Is All You Need' : 'Library paper ' + i), authors: i === 9 ? ['Yoshua Bengio', 'Ada Lovelace', 'Alan Turing'] : ['Author ' + i],
            year: 2000 + (i % 25), venue: '', tags: [], file_type: 'pdf' })));
          if (['get_paper_ai_conversations','get_paper_chat','get_library_conversations','list_papers'].includes(command)) return Promise.resolve([]);
          if (command.startsWith('save_')) test.saved.push({command,args:JSON.parse(JSON.stringify(args))});
          if (command === 'chat_with_library') return new Promise((resolve,reject) => test.requests.push({args,resolve,reject}));
          if (command === 'cancel_ai_request' && test.cancelAuto) {
            const r = test.requests.find(r => r.args.requestId === args.requestId);
            if (r && !r.finished) { r.finished=true; r.reject('cancelled'); }
          }
          return Promise.resolve(null);
        },
      };
      const app = createApp({setup(){return () => mode === 'library' ? h(LibraryChat)
        : h('div',{class:'test-panel'},[h(AiTab,{slug:slug.value,standalone:mode === 'standalone'})]);}});
      const pinia=createPinia(); app.use(pinia);
      app.use(createI18n({legacy:false,locale:'zh',messages:{zh,en}}));
      const ai=useAiStore(pinia); ai.loaded=true;
      ai.settings={default_provider_id:'provider',default_model_id:'test-vision',providers:[{
        id:'provider',name:'Example',enabled:true,kind:'custom',base_url:'https://example.test/v1',
        models:[{id:'test-vision',display_name:'Test vision',capabilities:['vision','tool_calling']}],
      }]};
      test.aiSettings=JSON.parse(JSON.stringify(ai.settings));
      test.setModelPrices = prices => Object.assign(ai.settings.providers[0].models[0], prices);
      ai.load=async()=>{};
      useSettingsStore(pinia).load=async()=>{};
      test.setThinking = value => useThinkingStore(pinia).useReasoning = value;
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
async function open(mode, reasoningHistory = false) {
  await page.goto(`${origin}/__queue-test?mode=${mode}${reasoningHistory ? '&reasoning-history=1' : ''}`)
  await page.waitForFunction(() => window.__test?.mounted, null, { timeout: 10000 }).catch(async error => {
    console.error(await page.evaluate(() => ({ html: document.body.innerHTML.slice(0, 200), calls: window.__test?.calls, errors: window.__test?.errors })))
    throw error
  })
  await page.locator('.composer textarea').waitFor()
  await page.waitForFunction(() => window.__test.calls.some(c => c.command === 'list_papers' || c.command === 'get_paper_meta'))
}
const composer = () => page.locator('.composer textarea').last()
async function send(text, key = 'Enter') { await composer().fill(text); await composer().press(key) }
const count = n => page.waitForFunction(n => window.__test.requests.length === n, n)
const finish = (index, text) => page.evaluate(({index,text}) => window.__test.finish(index,text), {index,text})
const history = index => page.evaluate(index => window.__test.requests[index].args.messages, index)
const waitForComposerLayout = () => page.waitForFunction(() => {
  const messages = document.querySelector('.messages').getBoundingClientRect()
  const dock = (document.querySelector('.input-area') || document.querySelector('footer.composer')).getBoundingClientRect()
  return messages.bottom <= dock.top + 1
})

for (const mode of ['sidebar', 'standalone', 'library']) {
  test(`${mode}: composer stays below the clipped conversation and queued rows tuck behind the input`, async () => {
    await page.setViewportSize({ width: 1100, height: 840 })
    await open(mode)
    if (mode !== 'library') await page.locator('.test-panel').evaluate((el, width) => el.style.width = width, mode === 'sidebar' ? '350px' : '100%')
    await send('比较这些论文的方法'); await count(1)
    await finish(0, '# 方法对比\n\n' + '先比较研究目标，再检查方法和实验依据。阅读时保留每篇论文的条件、局限和原始结论。\n\n'.repeat(30) + '结尾确认可读')
    const last = page.getByText('结尾确认可读', { exact: true })
    await last.waitFor()
    const dockSelector = mode === 'library' ? '.input-area' : 'footer.composer'
    const boxSelector = mode === 'library' ? '.composer' : '.composer-box'
    const messages = page.locator('.messages')
    await waitForComposerLayout()
    await messages.evaluate(el => el.scrollTop = el.scrollHeight)
    let dock = await page.locator(dockSelector).boundingBox()
    assert.ok((await messages.boundingBox()).y + (await messages.boundingBox()).height <= dock.y + 1, 'conversation viewport ends above the input area')
    const initialBox = await page.locator(boxSelector).boundingBox()
    const viewport = await messages.boundingBox()
    assert.ok(Math.abs(viewport.y+viewport.height-initialBox.y)<1, 'text reaches the input card edge without a blank band')
    assert.ok((await last.boundingBox()).y + (await last.boundingBox()).height < dock.y, 'final answer remains readable above the composer')
    const previousHeight = await messages.evaluate(el => el.clientHeight)
    await composer().fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行')
    await page.waitForFunction(height => document.querySelector('.messages').clientHeight < height - 30, previousHeight)
    await page.waitForFunction(() => { const el=document.querySelector('.messages'); return el.scrollHeight-el.scrollTop-el.clientHeight < 2 })
    await composer().fill('')
    assert.deepEqual(await page.locator(dockSelector).evaluate(el => {
      const style = getComputedStyle(el)
      return [style.borderTopWidth, style.backgroundColor]
    }), ['0px', 'rgba(0, 0, 0, 0)'], 'no full-width divider or footer background')

    await send('继续分析'); await count(2)
    await send('对了，这里先说明假设')
    const queue = await page.locator('.chat-message-queue').boundingBox()
    const box = await page.locator(boxSelector).boundingBox()
    const row = await page.locator('.queue-item').boundingBox()
    assert.ok(queue.x >= box.x + 12 && queue.x + queue.width <= box.x + box.width - 12, 'queued strip is inset behind the input card')
    assert.ok(queue.y < box.y && queue.y + queue.height > box.y, 'input card overlaps the queued strip')
    assert.ok(row.y + row.height <= box.y + 1, 'queued text and all actions stay exposed above the input')
    assert.ok(box.x + box.width <= (mode === 'sidebar' ? 350 : 1100), 'input card stays inside the panel with no clipped right edge')
    await messages.evaluate(el => {
      el.scrollTop = 120
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }))
    })
    const readingPosition = await messages.evaluate(el => el.scrollTop)
    await composer().fill('保留正在写的内容\n第二行\n第三行\n第四行\n第五行\n第六行')
    await waitForComposerLayout()
    await page.waitForFunction(() => {
      const input = document.querySelector('.composer textarea')
      return input.scrollHeight <= input.clientHeight + 2
    })
    assert.ok(Math.abs((await messages.evaluate(el => el.scrollTop)) - readingPosition) < 2, 'growing a draft does not move a reader who has scrolled up')
    assert.equal(await page.locator(dockSelector).evaluate(el => {
      const rect=el.getBoundingClientRect()
      return document.elementsFromPoint(rect.left+4,rect.bottom-2).some(node=>node.closest('.messages'))
    }),false,'scrolled text is clipped throughout the input area, including beside and below the rounded card')

    if (mode !== 'library') {
      const before = await composer().boundingBox()
      const grip = await page.locator('.composer-resizer').boundingBox()
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await page.mouse.down(); await page.mouse.move(grip.x + grip.width / 2, grip.y - 60); await page.mouse.up()
      await page.waitForFunction(height => document.querySelector('.composer-input').getBoundingClientRect().height > height + 40, before.height)
      await page.locator('.composer-resizer').dblclick()
    }

    if (process.env.ARGUS_TEST_OUTPUT_DIR) {
      await composer().fill('保留正在写的内容')
      await messages.evaluate(el => el.scrollTop = 120)
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
      await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
      await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/${mode}-composer-light.png` })
      await page.evaluate(() => document.documentElement.dataset.theme = 'dark')
      await page.locator('.queue-more').click()
      await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/${mode}-composer-menu-dark.png` })
      await page.locator(dockSelector).screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/${mode}-composer-detail.png` })
      await page.keyboard.press('Escape')
    }
    await page.setViewportSize({ width: 1100, height: 520 })
    dock = await page.locator(dockSelector).boundingBox()
    assert.ok(dock.y >= 0 && dock.y + dock.height <= 521, 'queue and composer remain on screen in a shorter window')
    await waitForComposerLayout()
    await page.locator('.stop-btn').click()
  })

  test(`${mode}: normal sends queue, edit preserves draft and FIFO, delete does not send`, async () => {
    await page.setViewportSize({ width: 1100, height: 840 })
    await open(mode); await send('first'); await count(1)
    await send('second'); await send('remove me'); await send('third')
    assert.equal(await page.locator('.queue-item').count(), 3)
    assert.equal(await page.locator('.queue-heading').count(), 0, 'no heading above normal queued rows')
    assert.ok((await page.locator('.queue-item').first().boundingBox()).height <= 40, 'normal messages occupy one compact row')
    await composer().fill('unfinished draft')
    const second = page.locator('.queue-item').first()
    await second.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '编辑消息', exact: true }).click()
    assert.equal(await composer().inputValue(), 'second')
    assert.equal(await page.locator('.chat-message-queue textarea').count(), 0, 'editing reuses the main composer')
    assert.ok(await composer().evaluate(el => document.activeElement === el))
    await composer().fill('edited second')
    await finish(0, 'partial first answer')
    assert.equal(await page.evaluate(() => window.__test.requests.length), 1, 'editing holds the queue on completion')
    if (mode === 'standalone') await page.getByRole('button', { name: '保存编辑', exact: true }).click()
    else await composer().press('Enter')
    await count(2)
    await page.locator('.queue-item').filter({ hasText: 'remove me' }).getByRole('button', { name: '删除' }).click()
    await finish(1, 'second answer'); await count(3)
    assert.equal((await history(1)).at(-1).content, 'edited second')
    assert.equal((await history(2)).at(-1).content, 'third')
    assert.equal(await composer().inputValue(), 'unfinished draft')
    assert.equal(await page.locator('.queue-item').count(), 0)
    await finish(2)
  })

  test(`${mode}: composer edits restore draft attachments on cancel and steer the edited row once`, async () => {
    await open(mode); await send('first'); await count(1)
    await page.locator('input[type=file]').first().setInputFiles({name:'queued.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 mock')})
    await page.locator('.composer .attachment-chip').waitFor()
    await send('queued message')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+afoIAAAAASUVORK5CYII=', 'base64')
    await page.locator('input[type=file]').first().setInputFiles({name:'draft.png',mimeType:'image/png',buffer:png})
    await page.locator('.composer .attachment-chip').filter({hasText:'draft.png'}).waitFor()
    await composer().fill('original unfinished draft')
    await waitForComposerLayout()
    const edit = async () => {
      assert.ok(await page.locator('.queue-list').evaluate(el => el.scrollWidth <= el.clientWidth), 'attachment count and queue actions fit without scrolling sideways')
      await page.locator('.queue-more').click()
      await page.getByRole('menuitem',{name:'编辑消息',exact:true}).click()
      assert.equal(await composer().inputValue(), 'queued message')
      assert.match(await page.locator('.composer .attachment-chip').innerText(), /queued.pdf/)
      assert.equal(await page.locator('.chat-message-queue textarea').count(), 0)
    }
    await edit()
    await page.locator('.composer .attachment-remove').click()
    await composer().fill('cancel this edit')
    await page.getByRole('button',{name:'取消编辑',exact:true}).click()
    assert.equal(await composer().inputValue(), 'original unfinished draft')
    assert.match(await page.locator('.composer .attachment-chip').innerText(), /draft.png/)
    assert.match(await page.locator('.queue-file-count').getAttribute('title'), /queued.pdf/)
    await edit()
    await page.locator('.composer .attachment-remove').click()
    await composer().fill('edited urgent direction')
    await composer().press('Meta+Enter'); await count(2)
    assert.equal((await history(1)).at(-1).content, 'edited urgent direction')
    assert.equal(await page.locator('.queue-item').count(), 0)
    assert.equal(await composer().inputValue(), 'original unfinished draft')
    assert.match(await page.locator('.composer .attachment-chip').innerText(), /draft.png/)
    assert.equal(await page.getByRole('button',{name:'保存编辑',exact:true}).count(), 0)
    await finish(1)
  })

  test(`${mode}: Cmd+Enter and Steer cancel the exact request and preserve partial text and tool results`, async () => {
    await open(mode); await send('research'); await count(1)
    await page.evaluate(() => {
      const r=window.__test.requests[0];
      window.__test.emit(r.args.eventName,{delta:'already written',done:false});
      window.__test.emit(r.args.eventName+'-agent',{phase:'tool',tool:'get_paper',arguments:{slug:'paper'}});
      window.__test.emit(r.args.eventName+'-agent',{phase:'result',tool:'get_paper',ok:true,preview:'cached paper result'});
    })
    await send('later'); await send('change direction','Meta+Enter'); await count(2)
    const messages = await history(1)
    await page.getByText('already written',{exact:true}).waitFor()
    assert.equal(await page.locator(mode==='library'?'.msg-row.assistant':'.answer-card').count(),2)
    assert.ok(messages.some(m => m.role === 'assistant' && m.content === 'already written'))
    assert.ok(messages.some(m => m.role === 'tool' && m.content === 'cached paper result'))
    assert.equal(messages.at(-1).content, 'change direction')
    assert.equal(await page.locator('.queue-item').count(), 1)
    await page.locator('.queue-item').getByRole('button',{name:'引导',exact:true}).click(); await count(3)
    assert.equal((await history(2)).at(-1).content,'later')
    assert.equal(await page.locator(mode==='library'?'.msg-row.assistant':'.answer-card').count(),2,'The blank interrupted continuation must disappear while the partial answer remains')
    const cancellations = await page.evaluate(() => window.__test.calls.filter(c => c.command==='cancel_ai_request').map(c => c.args.requestId))
    assert.deepEqual(cancellations, await page.evaluate(() => window.__test.requests.slice(0,2).map(r=>r.args.requestId)))
    assert.equal(await page.locator('.queue-item').count(),0)
    await finish(2)
  })

  test(`${mode}: stop pauses queued attachments, Ctrl+Enter steers, IME and Shift+Enter do not send`, async () => {
    await open(mode); await send('first'); await count(1)
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+afoIAAAAASUVORK5CYII=', 'base64')
    await page.locator('input[type=file]').first().setInputFiles({name:'diagram.png',mimeType:'image/png',buffer:png})
    await page.locator('.composer .attachment-chip').waitFor()
    await send('with attachment')
    assert.match(await page.locator('.queue-file-count').getAttribute('title'), /diagram.png/)
    assert.equal((await page.locator('.queue-file-count').innerText()).trim(), '1')
    await page.locator('.stop-btn').click()
    await page.getByRole('button',{name:'继续发送',exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>window.__test.requests.length),1)
    await page.getByRole('button',{name:'继续发送',exact:true}).click(); await count(2)
    const parts = (await history(1)).at(-1).content
    assert.ok(parts.some(p=>p.type==='image_url'))
    await send('draft','Shift+Enter')
    assert.equal(await page.evaluate(()=>window.__test.requests.length),2)
    await composer().evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})))
    assert.equal(await page.evaluate(()=>window.__test.requests.length),2)
    await send('urgent','Control+Enter'); await count(3)
    await finish(2)
    assert.deepEqual(errors,[])
  })
}

test('paper switching keeps queued messages with their original paper and leaves the new draft intact', async () => {
  await open('sidebar'); await send('paper one'); await count(1); await send('queued paper one')
  await composer().fill('paper one original draft')
  await page.locator('.queue-more').click()
  await page.getByRole('menuitem',{name:'编辑消息',exact:true}).click()
  await composer().fill('unsaved queued edit')
  await page.evaluate(()=>window.__test.switchPaper('other'))
  await page.waitForFunction(()=>window.__test.calls.some(c=>c.command==='get_paper_meta'&&c.args.slug==='other'))
  await composer().fill('other draft'); await finish(0); await count(2)
  assert.equal(await page.evaluate(()=>window.__test.requests[1].args.paperSlug),'paper')
  assert.equal((await history(1)).at(-1).content, 'queued paper one', 'a paper switch cancels the unsaved edit')
  assert.equal(await composer().inputValue(),'other draft')
  assert.equal(await page.locator('.queue-item').count(),0)
  await page.evaluate(()=>window.__test.switchPaper('paper'))
  await page.waitForFunction(() => document.querySelector('.composer textarea')?.value === 'paper one original draft')
  await finish(1)
})

test('switching libraries clears queued messages and refuses late completion', async () => {
  for (const mode of ['sidebar','library']) {
    await open(mode); await send('old root'); await count(1); await send('must not send')
    await page.evaluate(()=>window.__test.emit('library-changed','/new-library'))
    await page.waitForFunction(()=>window.__test.calls.some(c=>c.command==='cancel_ai_request'))
    assert.equal(await page.locator('.queue-item').count(),0)
    assert.equal(await page.evaluate(()=>window.__test.requests.length),1)
  }
  assert.deepEqual(errors,[])
})

for (const mode of ['sidebar','standalone','library']) {
  test(`${mode}: approval breathing dots are orange per conversation and recover after approval, rejection, timeout and stop`, async () => {
    await open(mode); await send('awaiting conversation'); await count(1)
    const confirm = async (index,id,annotation=false) => page.evaluate(({index,id,annotation}) => {
      const preview={tool:annotation?'create_paper_annotations':'create_paper_note',slug:'paper',paperTitle:'Paper',noteTitle:'Review',content:'Body',duplicateTitle:false,
        ...(annotation?{passages:[{page:1,text:'Exact source text',note:'解释',color:'#FFEB3B',style:'highlight'}]}:{})}
      window.__test.emit(window.__test.requests[index].args.eventName+'-confirm',{requestId:id,preview})
    }, {index,id,annotation})
    const showHistory=async()=>{if(mode==='sidebar')await page.getByTitle('对话历史',{exact:true}).click()}
    const hideHistory=async()=>{if(mode==='sidebar')await page.locator('.history-head .icon-btn').click()}
    const openConversation=async title=>{await showHistory();await page.locator(mode==='library'?'.conv-item':'.history-item').filter({hasText:title}).click()}
    const colors=()=>page.locator('.conv-pulse').evaluateAll(dots=>dots.map(dot=>({color:getComputedStyle(dot).backgroundColor,title:dot.title})))
    await confirm(0,'first-note'); await confirm(0,'second-annotation',true)
    // A different conversation remains green while the first waits for approval.
    await page.locator('.composer .toolbar-btn[title="新建对话"]').click()
    await send('still generating'); await count(2)
    // The approvals wait in the conversation that asked for them.
    assert.equal(await page.locator('.write-confirm').count(),0)
    await showHistory()
    await page.locator('.conv-pulse.awaiting-approval').waitFor()
    let dots=await colors()
    assert.equal(dots.filter(dot=>dot.color==='rgb(249, 115, 22)'&&dot.title==='等待批准').length,1)
    assert.equal(dots.filter(dot=>dot.color==='rgb(34, 197, 94)'&&dot.title==='正在生成').length,1)
    if(process.env.ARGUS_TEST_OUTPUT_DIR){await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR,{recursive:true});await page.screenshot({path:process.env.ARGUS_TEST_OUTPUT_DIR+'/approval-status-'+mode+'.png'})}
    await hideHistory()
    await openConversation('awaiting conversation')
    await page.locator('.write-confirm .wc-actions .primary').click()
    await showHistory(); assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(),1); await hideHistory()
    await page.locator('.write-confirm .wc-actions .wc-btn:not(.primary)').click()
    await showHistory(); assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(),0)
    assert.equal((await colors()).filter(dot=>dot.color==='rgb(34, 197, 94)').length,2); await hideHistory()
    await openConversation('still generating')
    await confirm(1,'timed-out')
    await showHistory(); assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(),1); await hideHistory()
    await page.evaluate(()=>window.__test.emit(window.__test.requests[1].args.eventName+'-confirm-close',{requestId:'timed-out'}))
    await showHistory(); assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(),0); await hideHistory()
    await confirm(1,'stopped')
    await page.locator('.stop-btn').click()
    await showHistory(); assert.equal(await page.locator('.conv-pulse.awaiting-approval').count(),0)
    assert.equal(await page.locator('.conv-pulse').count(),1); await hideHistory()
    await finish(0)
    assert.deepEqual(await page.evaluate(()=>window.__test.calls.filter(c=>c.command==='resolve_agent_write').map(c=>({id:c.args.requestId,approved:c.args.approved}))),[
      {id:'first-note',approved:true},{id:'second-annotation',approved:false},{id:'stopped',approved:false},
    ])
  })
}

test('steering refuses only approvals belonging to the stopped conversation', async () => {
  for (const mode of ['sidebar','library']) {
    await open(mode); await send('first conversation'); await count(1)
    await page.locator('.composer .toolbar-btn[title="新建对话"]').click()
    await send('second conversation'); await count(2)
    await page.evaluate(() => {
      for (let i=0;i<2;i++) window.__test.emit(window.__test.requests[i].args.eventName+'-confirm',{
        requestId:'approval-'+i,preview:{tool:'create_paper_note',slug:'paper',paperTitle:'Paper',noteTitle:'Review',content:'Body',duplicateTitle:false},
      });
    })
    await page.locator('.write-confirm').waitFor()
    await send('steer second','Meta+Enter'); await count(3)
    const decisions=await page.evaluate(()=>window.__test.calls.filter(c=>c.command==='resolve_agent_write').map(c=>c.args))
    assert.deepEqual(decisions,[{requestId:'approval-1',approved:false}])
    assert.equal(await page.locator('.write-confirm').count(),0,'the first conversation\'s approval is not shown here')
    if (mode==='sidebar') await page.getByTitle('对话历史',{exact:true}).click()
    await page.locator(mode==='library'?'.conv-item':'.history-item').filter({hasText:'first conversation'}).click()
    assert.equal(await page.locator('.write-confirm').count(),1,'the other conversation still requires its own approval')
    await finish(0); await finish(2)
  }
})

test('queue controls fit a narrow sidebar, and attachment-only messages can be queued', async () => {
  await open('sidebar')
  await page.locator('.test-panel').evaluate(el=>el.style.width='350px')
  await send('first'); await count(1)
  await page.locator('input[type=file]').first().setInputFiles({name:'paper.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 mock')})
  await page.locator('.composer .attachment-chip').waitFor()
  await composer().press('Enter')
  assert.match(await page.locator('.queue-item').textContent(),/paper.pdf/)
  await page.locator('.queue-item').getByRole('button',{name:'更多操作',exact:true}).click()
  await page.getByRole('menuitem',{name:'编辑消息',exact:true}).click()
  assert.ok(await composer().evaluate(el=>document.activeElement===el))
  assert.match(await page.locator('.composer .attachment-chip').innerText(), /paper.pdf/)
  assert.equal(await page.locator('.chat-message-queue textarea').count(),0)
  await composer().press('Escape')
  const fits=await page.locator('.composer').evaluate(el=>{
    const right=el.getBoundingClientRect().right;
    return [...el.querySelectorAll('button,textarea')].every(child=>child.getBoundingClientRect().right<=right+1);
  })
  assert.ok(fits,'queue and toolbar controls stay within the sidebar')
  await page.screenshot({path:'/tmp/argus-chat-queue-sidebar.png'})
  await page.locator('.stop-btn').click()
  assert.deepEqual(errors,[])
})

test('compact queue menu supports keyboard, dismissal and removes only its own row', async () => {
  await open('sidebar')
  await page.locator('.test-panel').evaluate(el=>el.style.width='350px')
  await page.evaluate(()=>document.documentElement.dataset.theme='midnight')
  await send('first'); await count(1)
  await send('这条消息用于引导当前回答，长内容保持单行，不挤占阅读区域。'.repeat(3))
  await send('keep this queued')
  const row=page.locator('.queue-item').first(), more=row.getByRole('button',{name:'更多操作',exact:true})
  await more.focus(); await more.press('Enter')
  assert.ok(await page.getByRole('menuitem',{name:'编辑消息',exact:true}).evaluate(el=>document.activeElement===el))
  await page.keyboard.press('ArrowDown')
  assert.ok(await page.getByRole('menuitem',{name:'取消排队',exact:true}).evaluate(el=>document.activeElement===el))
  const menu=await page.locator('.queue-menu').boundingBox()
  assert.ok(menu.x>=0&&menu.y>=0&&menu.x+menu.width<=1100&&menu.y+menu.height<=840)
  await page.screenshot({path:'/tmp/argus-chat-queue-menu.png'})
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.queue-menu').count(),0)
  assert.ok(await more.evaluate(el=>document.activeElement===el))
  await more.click(); await composer().click({ position: { x: 8, y: 10 } })
  assert.equal(await page.locator('.queue-menu').count(),0)
  await more.click(); await page.getByRole('menuitem',{name:'取消排队',exact:true}).click()
  assert.equal(await page.locator('.queue-item').count(),1)
  assert.match(await page.locator('.queue-item').innerText(),/keep this queued/)
  assert.equal(await page.evaluate(()=>window.__test.requests.length),1)
  await finish(0); await count(2)
  assert.equal((await history(1)).at(-1).content,'keep this queued')
  await finish(1)
  assert.deepEqual(errors,[])
})

for (const mode of ['sidebar', 'standalone', 'library']) {
  test(`${mode}: reasoning stays collapsed during streaming and resets on regeneration`, async () => {
    await open(mode)
    await page.evaluate(() => window.__test.setThinking(true))
    await send('Reasoning disclosure regression'); await count(1)
    const emitReasoning = (index, delta) => page.evaluate(({index,delta}) => {
      const t=window.__test;t.emit(t.requests[index].args.eventName+'-reasoning',{delta,done:false})
    }, {index,delta})
    const waitText = text => page.waitForFunction(text => document.querySelector('.reasoning-section:last-of-type .reasoning-body')?.textContent.includes(text)
      || [...document.querySelectorAll('.reasoning-body')].some(el=>el.textContent.includes(text)), text)
    await emitReasoning(0, 'Initial reasoning')
    const section=page.locator('.reasoning-section').last(), body=section.locator('.reasoning-body'), summary=section.locator('.reasoning-summary')
    await section.waitFor()
    assert.equal(await body.isVisible(), false, 'new reasoning starts collapsed')
    if(mode==='library')assert.equal(await summary.getAttribute('aria-expanded'),'false')
    await emitReasoning(0, ' streamed while collapsed'); await waitText('streamed while collapsed')
    assert.equal(await body.isVisible(), false, 'streaming never opens it')
    await summary.click(); assert.equal(await body.isVisible(), true)
    await emitReasoning(0, ' streamed while open'); await waitText('streamed while open')
    assert.equal(await body.isVisible(), true, 'streaming respects a manual expansion')
    await summary.click(); assert.equal(await body.isVisible(), false)
    await emitReasoning(0, ' remains folded'); await waitText('remains folded')
    await finish(0,'Completed answer')
    await page.getByText('Completed answer',{exact:true}).waitFor()
    assert.equal(await body.isVisible(), false, 'completion does not expand it')
    await summary.click(); assert.equal(await body.isVisible(), true)
    await page.getByRole('button',{name:'重新生成',exact:true}).last().click(); await count(2)
    await emitReasoning(1,'Fresh regenerated reasoning'); await waitText('Fresh regenerated reasoning')
    assert.equal(await page.locator('.reasoning-body').last().isVisible(),false,'regenerating the same answer resets manual expansion')
    await finish(1,'Regenerated answer')
  })

  test(`${mode}: saved reasoning starts collapsed every time the panel is reopened`, async () => {
    await open(mode,true)
    const body=page.locator('.reasoning-body').last()
    await page.locator('.reasoning-section').last().waitFor()
    assert.equal((await body.textContent()).trim(),'Saved reasoning')
    assert.equal(await body.isVisible(),false)
    await page.locator('.reasoning-summary').last().click()
    assert.equal(await body.isVisible(),true)
    await open(mode,true)
    await page.locator('.reasoning-section').last().waitFor()
    assert.equal(await page.locator('.reasoning-body').last().isVisible(),false)
    assert.deepEqual(errors,[])
  })
}

for (const mode of ['standalone','library']) {
  test(`${mode}: conversation cost sits before the context ring and retains paid regeneration and compaction`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    if(mode==='standalone')await page.locator('.test-panel').evaluate(el=>el.style.width='100%')
    await page.evaluate(()=>window.__test.costContext=true)
    const cost=page.locator('.run-cost')
    assert.equal((await cost.innerText()).trim(),'¥0.00')
    await send('Account for this conversation');await count(1)
    await page.evaluate(()=>{const t=window.__test,e=t.requests[0].args.eventName;
      t.emit(e+'-run-usage',{input_tokens:1000,output_tokens:100,cost_usd:0.1});
      t.emit(e+'-run-usage',{input_tokens:2000,output_tokens:200,cost_usd:0.2});
      t.emit(e+'-compaction-usage',{id:'cost-batch',input_tokens:500,output_tokens:50,cost_usd:0.05});
    })
    await page.waitForFunction(()=>document.querySelector('.run-cost')?.textContent.trim()==='¥1.8')
    await finish(0,'First paid answer')
    await page.getByText('First paid answer',{exact:true}).waitFor()
    await page.getByText('First paid answer',{exact:true}).hover()
    await page.getByRole('button',{name:'重新生成',exact:true}).last().click();await count(2)
    await page.evaluate(()=>{const t=window.__test;t.emit(t.requests[1].args.eventName+'-run-usage',{input_tokens:1000,output_tokens:100,cost_usd:0.1})})
    await page.waitForFunction(()=>document.querySelector('.run-cost')?.textContent.trim()==='¥2.52')
    await finish(1,'Regenerated answer')
    for(const width of [1100,420]){
      await page.setViewportSize({width,height:840})
      const bill=await cost.boundingBox(),ring=await page.locator('.context-trigger').boundingBox(),stats=await page.locator('.composer').last().boundingBox()
      if(process.env.ARGUS_TEST_OUTPUT_DIR)await page.locator('.composer').last().screenshot({path:process.env.ARGUS_TEST_OUTPUT_DIR+'/'+mode+'-cost-layout-'+width+'.png'})
      assert(bill.x+bill.width<=ring.x+1,JSON.stringify({mode,width,bill,ring,stats}))
      assert(bill.x>=stats.x-1&&bill.x+bill.width<=stats.x+stats.width+1,'Cost must stay visible in narrow toolbars')
      assert(Math.abs(bill.y+bill.height/2-ring.y-ring.height/2)<3)
    }
    assert.deepEqual(errors,[])
  })
  test(`${mode}: conversation cost distinguishes zero bills, unavailable prices and configured cache-aware estimates`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    if(mode==='standalone')await page.locator('.test-panel').evaluate(el=>el.style.width='100%')
    await page.evaluate(()=>window.__test.costContext=true)
    await send('Check zero and estimated costs');await count(1)
    await page.evaluate(()=>{const t=window.__test;t.emit(t.requests[0].args.eventName+'-run-usage',{input_tokens:1000000,output_tokens:500000,cache_hit_tokens:800000,cache_reported:true,cost_usd:0})})
    await page.waitForFunction(()=>document.querySelector('.run-cost')?.textContent.trim()==='¥0.00')
    await page.evaluate(()=>{const t=window.__test;t.emit(t.requests[0].args.eventName+'-run-usage',{input_tokens:1000000,output_tokens:500000,cache_hit_tokens:800000,cache_reported:true,cost_usd:null})})
    await page.waitForFunction(()=>document.querySelector('.run-cost')?.textContent.trim()==='¥—')
    await page.evaluate(()=>window.__test.setModelPrices({input_price_per_million:10,output_price_per_million:20,cache_hit_input_price_per_million:1}))
    await page.waitForFunction(()=>document.querySelector('.run-cost')?.textContent.trim()==='≈¥12.8')
    assert.match(await page.locator('.run-cost').getAttribute('title'),/估算/)
    if(process.env.ARGUS_TEST_OUTPUT_DIR)await page.locator('.composer').last().screenshot({path:process.env.ARGUS_TEST_OUTPUT_DIR+'/'+mode+'-conversation-cost.png'})
    await finish(0,'An estimated answer')
    assert.deepEqual(errors,[])
  })
}

for(const mode of ['sidebar','standalone','library']){
  test(`${mode}: steering removes empty stopped cards while retaining questions, spend and saved history`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    const cards=()=>page.locator(mode==='library'?'.msg-row.assistant':'.answer-card')
    await send('Original question');await count(1)
    assert.equal(await cards().count(),1,'A pending answer must still be visible')
    await page.evaluate(()=>{const t=window.__test,e=t.requests[0].args.eventName;
      t.emit(e,{delta:'\n \n',done:false});
      t.emit(e+'-run-usage',{input_tokens:1000,output_tokens:10,cost_usd:0.1});
    })
    await send('New direction');await page.locator('.queue-item').getByRole('button',{name:'引导',exact:true}).click();await count(2)
    assert.equal(await cards().count(),1,'Only the new pending answer should be displayed')
    assert.equal(await page.locator('.answer-group:empty').count(),0,'No empty group should leave a layout gap')
    await page.evaluate(()=>{const t=window.__test;t.emit(t.requests[0].args.eventName,{delta:'Late cancelled text',done:false})})
    assert.equal(await page.getByText('Late cancelled text',{exact:true}).count(),0)
    await finish(1,'Steered response')
    await page.getByText('Steered response',{exact:true}).waitFor()
    assert.equal(await cards().count(),1)
    if(mode!=='sidebar')assert.equal((await page.locator('.run-cost').innerText()).trim(),'¥0.72')
    await page.waitForFunction(()=>window.__test.saved.some(s=>['save_library_conversation','save_paper_ai_conversations'].includes(s.command)&&JSON.stringify(s.args).includes('Steered response')))
    const original=await page.evaluate(mode=>{
      const saves=window.__test.saved.filter(s=>s.command===(mode==='library'?'save_library_conversation':'save_paper_ai_conversations'))
      const saved=[...saves].reverse().find(s=>JSON.stringify(s.args).includes('Steered response'))
      const conversations=mode==='library'?[saved.args.conversation]:saved.args.conversations
      sessionStorage.setItem('steered-conversation',JSON.stringify(conversations))
      const conv=conversations[0],users=(mode==='library'?conv.messages:conv.nodes).filter(n=>n.role==='user')
      return {questions:users.map(n=>n.content),cost:Object.values(conv.usageRuns||{}).reduce((n,r)=>n+(r.costUsd||0),0)}
    },mode)
    assert.deepEqual(original.questions,['Original question','New direction']);assert.equal(original.cost,0.1)
    await page.goto(`${origin}/__queue-test?mode=${mode}&replay-steered=1`)
    await page.getByText('Steered response',{exact:true}).waitFor()
    assert.equal(await cards().count(),1,'Saved empty placeholders must remain hidden after reopening')
    if(mode!=='sidebar')assert.equal((await page.locator('.run-cost').innerText()).trim(),'¥0.72')
    assert.deepEqual(errors,[])
  })
}

for (const mode of ['sidebar', 'standalone', 'library']) {
  test(`${mode}: PDF attachments stay on the local-tool path through queue, follow-up and regeneration`, async () => {
    await page.setViewportSize({width:1100,height:840}); await open(mode)
    await send('First question'); await count(1)
    await page.locator('input[type=file]').first().setInputFiles({
      name:'supplement.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 local fixture'),
    })
    await page.locator('.composer .attachment-chip').waitFor()
    await send('Read this supplement')
    assert.equal(await page.locator('.queue-item').count(),1)
    await finish(0,'First response'); await count(2)
    const parts=(await history(1)).at(-1).content
    const pdf=parts.find(p=>p.type==='local_pdf')
    assert.equal(pdf.filename,'supplement.pdf')
    assert.match(pdf.data_url,/^data:application\/pdf;base64,/)
    assert(!parts.some(p=>p.type==='file'))
    await finish(1,'Supplement response')
    await page.getByText('Supplement response',{exact:true}).waitFor()
    await send('Continue with page 2'); await count(3)
    const followup=(await history(2)).flatMap(m=>Array.isArray(m.content)?m.content:[])
    assert.deepEqual(followup.find(p=>p.type==='local_pdf'),pdf)
    await finish(2,'Page two response')
    await page.getByText('Page two response',{exact:true}).waitFor()
    await page.getByText('Page two response',{exact:true}).hover()
    await page.getByRole('button',{name:'重新生成',exact:true}).last().click(); await count(4)
    const regenerated=(await history(3)).flatMap(m=>Array.isArray(m.content)?m.content:[])
    assert.deepEqual(regenerated.find(p=>p.type==='local_pdf'),pdf)
    assert(!regenerated.some(p=>p.type==='file'))
    await finish(3,'Regenerated PDF response')
    assert.deepEqual(errors,[])
  })
}

for(const mode of ['sidebar','standalone','library']){
  test(`${mode}: new and legacy Office attachments preview locally and survive queues, follow-ups, regeneration and reload`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    await send('First question');await count(1)
    const files=[['report.doc','application/msword'],['report.docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['slides.ppt','application/vnd.ms-powerpoint'],['slides.pptx','application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['values.xls','application/vnd.ms-excel'],['values.xlsx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],['values.csv','text/csv']]
    await page.locator('input[type=file]').first().setInputFiles(files.map(([name,mimeType])=>({name,mimeType,buffer:Buffer.from('local test '+name)})))
    await page.waitForFunction(()=>document.querySelectorAll('.composer .attachment-chip').length===7)
    await page.evaluate(()=>{const t=window.__test,original=t.invoke;t.invoke=(command,args)=>command==='read_office_attachment_preview'?Promise.resolve({text:'Local document preview 中文 <script>literal</script>'}):original(command,args)})
    await page.locator('.office-attachment-open').first().click()
    await page.getByRole('dialog',{name:'report.doc',exact:true}).waitFor()
    await page.getByText('Local document preview 中文 <script>literal</script>',{exact:true}).waitFor()
    assert.equal(await page.locator('.office-preview script').count(),0)
    await page.locator('.office-preview').getByRole('button',{name:'关闭',exact:true}).click()
    await send('Read these documents');assert.equal(await page.locator('.queue-item').count(),1)
    await finish(0,'First response');await count(2)
    const parts=(await history(1)).at(-1).content.filter(p=>p.type==='local_document')
    assert.deepEqual(parts.map(p=>p.format),['doc','docx','ppt','pptx','xls','xlsx','csv'])
    assert(parts.every(p=>p.data_url.startsWith('data:')))
    await finish(1,'Office response');await page.getByText('Office response',{exact:true}).waitFor()
    await send('Continue reading');await count(3)
    assert.deepEqual((await history(2)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(2,'Office followup');await page.getByText('Office followup',{exact:true}).waitFor()
    await page.getByText('Office followup',{exact:true}).hover();await page.getByRole('button',{name:'重新生成',exact:true}).last().click();await count(4)
    assert.deepEqual((await history(3)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(3,'Regenerated office response');await page.getByText('Regenerated office response',{exact:true}).waitFor()
    await page.waitForFunction(()=>window.__test.saved.some(s=>JSON.stringify(s.args).includes('Regenerated office response')))
    await page.evaluate(mode=>{const saves=window.__test.saved.filter(s=>s.command===(mode==='library'?'save_library_conversation':'save_paper_ai_conversations'));const save=[...saves].reverse().find(s=>JSON.stringify(s.args).includes('Regenerated office response'));sessionStorage.setItem('steered-conversation',JSON.stringify(mode==='library'?[save.args.conversation]:save.args.conversations))},mode)
    await page.goto(`${origin}/__queue-test?mode=${mode}&replay-steered=1`)
    await page.getByText('Regenerated office response',{exact:true}).waitFor()
    assert.equal(await page.locator('.user-attachment').count(),7)
    await send('Read the saved files');await count(1)
    assert.deepEqual((await history(0)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(0,'Reopened files response')
    assert.deepEqual(errors,[])
  })
}

test('Office spreadsheet preview selects worksheets, pages the grid and closes on a library switch',async()=>{
  await page.setViewportSize({width:420,height:640});await open('library')
  await page.locator('input[type=file]').first().setInputFiles({name:'values.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:Buffer.from('mock workbook')})
  await page.locator('.office-attachment-open').waitFor()
  await page.evaluate(()=>{const t=window.__test,original=t.invoke;t.invoke=(command,args)=>{
    if(command!=='read_office_attachment_preview')return original(command,args)
    if(args.view==='overview')return Promise.resolve({sheets:[{name:'Data'},{name:'Other'}]})
    t.previewArgs=args
    return Promise.resolve({text:JSON.stringify({cell:'A'+args.startRow,value:args.sheet+' row '+args.startRow})+'\n',range:'A'+args.startRow+':T'+(args.startRow+49),next_row:args.startRow===1?51:null,next_column:null})
  }})
  await page.locator('.office-attachment-open').click()
  await page.getByRole('dialog',{name:'values.xlsx',exact:true}).waitFor()
  await page.getByText('A1: Data row 1',{exact:true}).waitFor()
  await page.getByLabel('工作表',{exact:true}).selectOption('Other')
  await page.getByText('A1: Other row 1',{exact:true}).waitFor()
  await page.getByRole('button',{name:'下一组行',exact:true}).click()
  await page.getByText('A51: Other row 51',{exact:true}).waitFor()
  const box=await page.locator('.office-preview').boundingBox();assert(box.x>=0&&box.x+box.width<=421)
  const args=await page.evaluate(()=>window.__test.previewArgs);assert.equal(args.sheet,'Other');assert.equal(args.startRow,51);assert.equal(args.expectedRoot,'/mock-library')
  await page.evaluate(()=>window.__test.emit('library-changed','/different-library'))
  await page.getByRole('dialog').waitFor({state:'detached'})
})

for(const mode of ['sidebar','standalone','library']){
  test(`${mode}: JSON and CSV attachments preview locally and survive queue, follow-up, regeneration and reload`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    await send('Original question');await count(1)
    const jsonSource='{"precise":123456789012345678901234567890,"中文":"<script>literal</script>"}'
    await page.locator('input[type=file]').first().setInputFiles([
      {name:'data.JSON',mimeType:'application/json',buffer:Buffer.from(jsonSource)},
      {name:'table.csv',mimeType:'application/csv',buffer:Buffer.from('name,value\n"中文, test",000123\n')},
    ])
    await page.waitForFunction(()=>document.querySelectorAll('.composer .attachment-chip').length===2)
    await page.evaluate(source=>{const t=window.__test,original=t.invoke;t.invoke=(command,args)=>command==='read_office_attachment_preview'?Promise.resolve({text:source,next_offset:null}):original(command,args)},jsonSource)
    await page.locator('.office-attachment-open').filter({hasText:'data.JSON'}).click()
    const dialog=page.getByRole('dialog',{name:'data.JSON',exact:true});await dialog.waitFor()
    assert.equal(await dialog.locator('pre').innerText(),jsonSource)
    assert.equal(await dialog.locator('script').count(),0)
    assert.equal(await dialog.locator('select').count(),0)
    await dialog.getByRole('button',{name:'关闭',exact:true}).click()
    await send('Read these JSON and CSV files');assert.equal(await page.locator('.queue-item').count(),1)
    await finish(0,'First answer');await count(2)
    const parts=(await history(1)).at(-1).content.filter(p=>p.type==='local_document')
    assert.deepEqual(parts.map(p=>p.format),['json','csv'])
    assert.equal(Buffer.from(parts[0].data_url.split(',')[1],'base64').toString(),jsonSource)
    await finish(1,'Data response');await page.getByText('Data response',{exact:true}).waitFor()
    await send('Continue reading');await count(3)
    assert.deepEqual((await history(2)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(2,'Data followup');await page.getByText('Data followup',{exact:true}).waitFor()
    await page.getByText('Data followup',{exact:true}).hover();await page.getByRole('button',{name:'重新生成',exact:true}).last().click();await count(4)
    assert.deepEqual((await history(3)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(3,'Regenerated data response');await page.getByText('Regenerated data response',{exact:true}).waitFor()
    await page.waitForFunction(()=>window.__test.saved.some(s=>JSON.stringify(s.args).includes('Regenerated data response')))
    await page.evaluate(mode=>{const saves=window.__test.saved.filter(s=>s.command===(mode==='library'?'save_library_conversation':'save_paper_ai_conversations'));const save=[...saves].reverse().find(s=>JSON.stringify(s.args).includes('Regenerated data response'));sessionStorage.setItem('steered-conversation',JSON.stringify(mode==='library'?[save.args.conversation]:save.args.conversations))},mode)
    await page.goto(`${origin}/__queue-test?mode=${mode}&replay-steered=1`)
    await page.getByText('Regenerated data response',{exact:true}).waitFor();assert.equal(await page.locator('.user-attachment').count(),2)
    await send('Read the saved data');await count(1)
    assert.deepEqual((await history(0)).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(p=>p.type==='local_document'),parts)
    await finish(0,'Saved data response');assert.deepEqual(errors,[])
  })
}

const scrollFrames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
async function streamText(index, text) {
  await page.evaluate(({index,text}) => {const t=window.__test;t.emit(t.requests[index].args.eventName,{delta:text,done:false})}, {index,text})
  await page.waitForFunction(text => document.querySelector('.messages')?.textContent.includes(text), text.trim())
  await scrollFrames()
}
async function isAtBottom() {
  await page.waitForFunction(() => {const el=document.querySelector('.messages');return el.scrollHeight-el.scrollTop-el.clientHeight<=2})
}
for (const mode of ['library','sidebar','standalone']) {
  test(`${mode}: streaming respects manual scrolling, pending frames and resize, then resumes at bottom`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    if(mode==='standalone')await page.locator('.test-panel').evaluate(el=>el.style.width='100%')
    await send('先保留一段长历史');await count(1)
    await finish(0,'# 历史答案\n\n'+Array.from({length:35},(_,i)=>`历史段落 ${i}：这些内容需要在生成下一条答案时自由查看。`).join('\n\n'))
    await page.getByText('历史段落 34：这些内容需要在生成下一条答案时自由查看。',{exact:true}).waitFor()
    await send('继续生成，请保留滚动位置');await count(2)
    await streamText(1,Array.from({length:25},(_,i)=>`生成段落 ${i}：这是不断增加的新内容。`).join('\n\n'))
    const messages=page.locator('.messages')
    await isAtBottom()
    const before=await messages.evaluate(el=>el.scrollTop)
    await messages.hover({position:{x:100,y:100}});await page.mouse.wheel(0,-24)
    await page.waitForFunction(before=>document.querySelector('.messages').scrollTop<before-10,before)
    await scrollFrames()
    const nearBottom=await messages.evaluate(el=>({top:el.scrollTop,gap:el.scrollHeight-el.scrollTop-el.clientHeight}))
    assert(nearBottom.gap<120,'a small upward gesture must release following even inside the old bottom threshold')
    await streamText(1,'\n\n小幅向上滚动后继续生成。\n\n'+ '新增段落。\n\n'.repeat(15))
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-nearBottom.top)<2,'new streamed text must not pull a reader back to bottom')

    // Already queued stream rAF work must also respect input arriving in the
    // same event turn, before the browser has emitted a scroll event.
    await messages.evaluate(el=>el.scrollTop=el.scrollHeight);await isAtBottom();await scrollFrames()
    const beforePending=await messages.evaluate(el=>el.scrollTop)
    await page.evaluate(()=>{
      const t=window.__test;t.emit(t.requests[1].args.eventName,{delta:'\n\n待执行滚动回归。\n\n'+'排队的新内容。\n\n'.repeat(15),done:false})
      document.querySelector('.messages').dispatchEvent(new WheelEvent('wheel',{deltaY:-1,bubbles:true}))
    })
    await page.waitForFunction(()=>document.querySelector('.messages').textContent.includes('待执行滚动回归。'));await scrollFrames()
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-beforePending)<2,'an upward intent cancels queued scrolling before native movement')

    await messages.evaluate(el=>el.scrollTop=120);await scrollFrames()
    const readingTop=await messages.evaluate(el=>el.scrollTop)
    await page.evaluate(()=>{
      const t=window.__test,e=t.requests[1].args.eventName;
      t.emit(e+'-reasoning',{delta:'后台仍在推理。',done:false})
      t.emit(e+'-agent',{phase:'tool',tool:'get_paper',arguments:{slug:'paper'}})
      t.emit(e+'-agent',{phase:'result',tool:'get_paper',ok:true,preview:'工具结果已完成'})
      t.emit(e+'-confirm',{requestId:'scroll-approval',preview:{tool:'create_paper_note',slug:'paper',paperTitle:'论文',noteTitle:'滚动测试',content:'审批高度变化不应拉动历史。',duplicateTitle:false}})
    })
    await page.locator('.write-confirm').waitFor();await scrollFrames()
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-readingTop)<2,'reasoning, tools and approval resizing preserve history position')
    await page.setViewportSize({width:1100,height:720});await scrollFrames()
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-readingTop)<2,'window resizing preserves history position')
    await page.evaluate(()=>{const t=window.__test;t.emit(t.requests[1].args.eventName+'-confirm-close',{requestId:'scroll-approval'})})
    await page.locator('.write-confirm').waitFor({state:'hidden'})
    await streamText(1,'\n\n窗口缩放后仍在生成。')
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-readingTop)<2)

    await messages.focus();await page.keyboard.press('Home');
    await page.waitForFunction(()=>document.querySelector('.messages').scrollTop<=1,null,{timeout:3000});await scrollFrames()
    const keyboardTop=await messages.evaluate(el=>el.scrollTop)
    await streamText(1,'\n\n键盘翻阅历史时仍在生成。')
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-keyboardTop)<2,'keyboard navigation pauses following')
    await page.keyboard.press('End');await isAtBottom();await scrollFrames()
    await streamText(1,'\n\n手动回到底部后继续跟随。\n\n'+'底部新增内容。\n\n'.repeat(12));await isAtBottom()

    await messages.evaluate(el=>el.scrollTop=120);await scrollFrames()
    const beforeFinish=await messages.evaluate(el=>el.scrollTop)
    await streamText(1,'\n\n# 最终答案\n\n'+'生成完成后也不能改变用户的位置。\n\n'.repeat(50));await finish(1)
    await page.getByText('最终答案',{exact:true}).waitFor();await scrollFrames()
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-beforeFinish)<2,'final Markdown rendering never forces a scrolled-up reader to bottom')
    assert.deepEqual(errors,[])
    if(process.env.ARGUS_TEST_OUTPUT_DIR){await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR,{recursive:true});await page.screenshot({path:process.env.ARGUS_TEST_OUTPUT_DIR+`/${mode}-stream-scroll.png`})}
  })
}

for(const mode of ['library','sidebar','standalone']) {
  test(`${mode}: starting the next queued answer preserves a reader's paused position`,async()=>{
    await page.setViewportSize({width:1100,height:840});await open(mode)
    if(mode==='standalone')await page.locator('.test-panel').evaluate(el=>el.style.width='100%')
    await send('长历史');await count(1)
    await finish(0,Array.from({length:40},(_,i)=>`已保存的历史第 ${i} 段。`).join('\n\n'))
    await page.getByText('已保存的历史第 39 段。',{exact:true}).waitFor()
    await send('正在生成');await count(2);await streamText(1,'生成中的内容。\n\n'.repeat(20));await isAtBottom()
    await send('排队的下一条');await page.locator('.queue-item').waitFor()
    const messages=page.locator('.messages')
    await messages.evaluate(el=>{el.dispatchEvent(new WheelEvent('wheel',{deltaY:-40,bubbles:true}));el.scrollTop=120});await scrollFrames()
    const before=await messages.evaluate(el=>el.scrollTop)
    await finish(1);await count(3);await page.locator('.queue-item').waitFor({state:'hidden'});await scrollFrames()
    assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-before)<2,'automatically draining the queue must not reset manual scrolling')
    await streamText(2,'排队的回答继续增加。\n\n'.repeat(15));assert(Math.abs(await messages.evaluate(el=>el.scrollTop)-before)<2)
    await finish(2);assert.deepEqual(errors,[])
  })
}

for (const mode of ['standalone', 'library']) {
  test(`${mode}: typing re-renders only the composer, and an open IME composition leaves the draft alone`, async () => {
    await page.goto(`${origin}/__queue-test?mode=${mode}&long=12&count-renders=1`)
    await page.waitForFunction(() => window.__test?.mounted)
    await page.getByText('回答 11', { exact: true }).waitFor()
    const host = mode === 'library' ? 'LibraryChat' : 'AiTab'
    const send = page.locator('.send-btn:not(.stop-btn)').last()
    assert.equal(await send.isDisabled(), true)
    // A composition in progress is not the draft yet.
    await composer().evaluate(el => {
      el.focus(); el.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }))
      el.value = 'bi'; el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, data: 'bi' }))
    })
    assert.equal(await send.isDisabled(), true)
    await composer().evaluate(el => {
      el.value = '比较'; el.dispatchEvent(new CompositionEvent('compositionend', { data: '比较' }))
    })
    await page.waitForFunction(() => !document.querySelectorAll('.send-btn:not(.stop-btn)')[document.querySelectorAll('.send-btn:not(.stop-btn)').length - 1].disabled)
    await page.waitForTimeout(300)
    const before = await page.evaluate(() => ({ ...window.__renders }))
    await composer().pressSequentially('这些论文的方法', { delay: 5 })
    await page.waitForTimeout(300)
    const after = await page.evaluate(() => ({ ...window.__renders }))
    assert.equal((after[host] || 0) - (before[host] || 0), 0, JSON.stringify({ before, after }))
    assert.equal(await composer().inputValue(), '比较这些论文的方法')
    // The text typed this way is what gets sent, and clearing it reaches the textarea.
    await composer().press('Enter'); await count(1)
    const sent = (await history(0)).filter(m => m.role === 'user').pop()
    assert.match(JSON.stringify(sent.content), /比较这些论文的方法/)
    assert.equal(await composer().inputValue(), '')
    await finish(0, '好的')
    assert.deepEqual(errors, [])
  })
}

test('library: the pin picker filters by title, author and year without re-rendering the chat, and pins move between its tabs', async () => {
  await page.goto(`${origin}/__queue-test?mode=library&long=6&papers=400&count-renders=1`)
  await page.waitForFunction(() => window.__test?.mounted)
  await page.getByText('回答 5', { exact: true }).waitFor()
  await page.locator('.add-paper-context-btn').click()
  const search = page.locator('.paper-picker-search'), items = page.locator('.paper-picker-item')
  await search.waitFor()
  assert.equal(await page.locator('.paper-picker-tab.active').innerText().then(t => t.replace(/\s+/g, ' ').trim()), '未固定 400')
  // Rows arrive a page at a time as the list scrolls.
  assert.equal(await items.count(), 200)
  await page.locator('.paper-picker-list').evaluate(el => { el.scrollTop = el.scrollHeight })
  await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 400)
  const before = await page.evaluate(() => ({ ...window.__renders }))
  await search.pressSequentially('attention', { delay: 5 })
  await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 1)
  const after = await page.evaluate(() => ({ ...window.__renders }))
  assert.equal((after.LibraryChat || 0) - (before.LibraryChat || 0), 0, JSON.stringify({ before, after }))
  assert.equal(await items.first().locator('.paper-picker-item-title').innerText(), 'Attention Is All You Need')
  // Authors (any of them, case-insensitive) and years match too; a query never spans two fields.
  await search.fill('ALAN TURING'); await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 1)
  assert.match(await items.first().locator('.paper-picker-item-meta').innerText(), /Yoshua Bengio, Ada Lovelace 等/)
  await search.fill('2024'); await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 16)
  await search.fill('paper 1author'); await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 0)
  await page.getByText('暂无匹配文献').waitFor()
  // Pinning moves a paper to 已固定; clicking it there unpins it.
  await search.fill('attention'); await items.first().click()
  await page.waitForFunction(() => document.querySelectorAll('.paper-picker-item').length === 0)
  await page.locator('.paper-picker-tab', { hasText: '已固定' }).click()
  assert.equal(await items.count(), 1); await page.getByText('点击取消').waitFor()
  await page.locator('.paper-picker-close').click()
  assert.equal(await page.locator('.paper-picker-overlay').count(), 0)
  // Reopened: an empty search on 未固定, with the pin kept.
  await page.locator('.add-paper-context-btn').click()
  assert.equal(await search.inputValue(), '')
  assert.equal(await page.locator('.paper-picker-tab.active').innerText().then(t => t.replace(/\s+/g, ' ').trim()), '未固定 399')
  await page.locator('.paper-picker-tab', { hasText: '已固定' }).click()
  await items.first().click()
  await page.getByText('还没有固定任何文献').waitFor()
  assert.deepEqual(errors, [])
})
