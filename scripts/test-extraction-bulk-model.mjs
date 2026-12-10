// Real 论文分析 settings panel, local desktop mocks, no library or provider access.
// Run: node --test scripts/test-extraction-bulk-model.mjs
// ARGUS_TEST_PLAYWRIGHT may point to a bundled Playwright index.mjs;
// ARGUS_TEST_OUTPUT_DIR optionally keeps a screenshot.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const { chromium } = await import(process.env.ARGUS_TEST_PLAYWRIGHT || 'playwright')
let server, browser, page, origin
const errors = []
const TASKS = ['translate_ai', 'title_ai', 'metadata_ai', 'abstract_ai', 'ai_summary', 'sections_ai']
before(async () => {
  server = await createServer({ configFile: false, root: new URL('../', import.meta.url).pathname, appType: 'custom',
    plugins: [{ name: 'mock-extraction-desktop', enforce: 'pre',
      resolveId(source) {
        if (source === '@tauri-apps/api/core') return '\0desktop'
        if (source === '@tauri-apps/api/event') return '\0events'
      },
      load(id) {
        if (id === '\0desktop') return 'export const invoke = (command, args) => window.__test.invoke(command, args);'
        if (id === '\0events') return 'export const listen = async () => () => {}; export const emit = async () => {}; export const emitTo = async () => {};'
      },
    }, vue()], optimizeDeps: { entries: ['src/components/settings/ExtractionSettings.vue'] },
    server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' })
  server.middlewares.use(async (req, res, next) => {
    if (!req.url.startsWith('/__extraction-test')) return next()
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(await server.transformIndexHtml(req.url, `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="app"></div>
      <style>body { margin: 0; } button { border: 0; } </style><script type="module">
      import { createApp } from 'vue'; import { createPinia } from 'pinia';
      import ExtractionSettings from '/src/components/settings/ExtractionSettings.vue';
      import { i18n } from '/src/i18n/index.ts';
      import '/src/assets/main.css'; import '/src/assets/themes.css';
      const params = new URLSearchParams(location.search);
      const model = (id, display_name) => ({ id, display_name, capabilities: [] });
      const test = window.__test = { calls: [], saves: [], fail: '',
        settings: JSON.parse(params.get('settings') || '{}'),
        ai: { providers: [
          { id: 'soc', name: 'SoCLaaS', enabled: true, models: [model('ds-flash', 'DeepSeek V4.1 Flash'), model('ds-pro', 'DeepSeek V4.1 Pro')] },
          { id: 'mm', name: 'MiniMax', enabled: true, models: [model('m3', 'MiniMax-M3')] },
          { id: 'off', name: 'Disabled', enabled: false, models: [model('x', 'X')] },
        ] },
        invoke(command, args) {
          test.calls.push({ command, args });
          if (command === 'get_settings') return Promise.resolve({ appearance: 'light', ...test.settings });
          if (command === 'easyscholar_key_status' || command === 'semantic_scholar_key_status') return Promise.resolve(false);
          if (command === 'get_current_library') return Promise.resolve('/mock-library');
          if (command === 'get_ai_settings') return Promise.resolve(structuredClone(test.ai));
          if (command === 'fetch_provider_balances') return Promise.resolve([]);
          if (command === 'save_settings') {
            if (test.fail) return Promise.reject(test.fail);
            // Serialized as Tauri would: a reactive proxy, with undefined keys dropped.
            test.settings = JSON.parse(JSON.stringify(args.settingsData));
            test.saves.push(JSON.parse(JSON.stringify(test.settings)));
            return Promise.resolve(null);
          }
          return Promise.reject(new Error('Unexpected command ' + command));
        },
      };
      i18n.global.locale.value = params.get('locale') || 'zh';
      const pinia = createPinia();
      const app = createApp(ExtractionSettings).use(pinia).use(i18n);
      const { useSettingsStore } = await import('/src/stores/settings.ts');
      await useSettingsStore(pinia).load();
      app.mount('#app');
      </script>`))
  })
  await server.listen(); origin = `http://127.0.0.1:${server.httpServer.address().port}`
  browser = await chromium.launch({ channel: 'chrome', headless: true, timeout: 30_000 })
  page = await browser.newPage({ viewport: { width: 900, height: 900 } })
  page.setDefaultTimeout(5_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => route.request().url().startsWith(origin) ? route.continue() : route.abort())
})
after(async () => { await browser?.close(); await server?.close() })

async function open(settings = {}, locale = 'zh') {
  const query = new URLSearchParams({ settings: JSON.stringify(settings), locale })
  await page.goto(`${origin}/__extraction-test?${query}`)
  await page.waitForFunction(() => window.__test?.calls.some(call => call.command === 'get_ai_settings'))
  await page.locator('.bulk-group select').first().waitFor()
}
const bulk = () => page.locator('.bulk-group')
const bulkProvider = () => bulk().locator('select').nth(0)
const bulkModel = () => bulk().locator('select').nth(1)
const taskSelects = () => page.locator('.setting-group:not(.bulk-group) select')
const pairs = settings => TASKS.map(task => [settings[`${task}_provider_id`], settings[`${task}_model_id`]])
// Runs an action and returns the settings it saved (exactly one save expected).
async function saving(action) {
  const before = await page.evaluate(() => window.__test.saves.length)
  await action()
  await page.waitForFunction(n => window.__test.saves.length > n, before)
  assert.equal(await page.evaluate(() => window.__test.saves.length), before + 1)
  return page.evaluate(() => window.__test.saves.at(-1))
}

test('the top selector sets every task to one provider and model in a single save', async () => {
  await open({ translate_ai_provider_id: 'mm', translate_ai_model_id: 'm3', title_ai_provider_id: 'soc' })
  assert.equal(await bulkProvider().inputValue(), '__mixed__')
  assert.match(await bulkProvider().locator('option:checked').textContent(), /各项不同/)
  assert.equal(await bulk().locator('select').count(), 1, 'no model choice until one provider is shared')
  assert.deepEqual(await bulkProvider().locator('option').allTextContents(),
    ['— 各项不同 —', '— 使用默认模型 —', 'SoCLaaS', 'MiniMax'])

  let saved = await saving(() => bulkProvider().selectOption('soc'))
  assert.deepEqual(pairs(saved), TASKS.map(() => ['soc', undefined]))
  assert.equal(await bulkModel().inputValue(), '')
  saved = await saving(() => bulkModel().selectOption('ds-flash'))
  assert.deepEqual(pairs(saved), TASKS.map(() => ['soc', 'ds-flash']))
  await page.locator('.bulk-group .saved-pill').waitFor()
  assert.match(await page.locator('.bulk-group .saved-pill').textContent(), /已应用到全部 6 项/)
  // Every per-task selector below follows.
  const values = await taskSelects().evaluateAll(selects => selects.map(s => s.value))
  assert.deepEqual(values, TASKS.flatMap(() => ['soc', 'ds-flash']))
  // Unrelated settings are kept.
  assert.equal(saved.appearance, 'light')

  if (process.env.ARGUS_TEST_OUTPUT_DIR) {
    await mkdir(process.env.ARGUS_TEST_OUTPUT_DIR, { recursive: true })
    await page.screenshot({ path: `${process.env.ARGUS_TEST_OUTPUT_DIR}/extraction-bulk-model.png` })
  }

  // Changing one task afterwards leaves the others and shows the model as mixed.
  saved = await saving(() => taskSelects().nth(3).selectOption('ds-pro'))  // title model
  assert.equal(await bulkProvider().inputValue(), 'soc')
  assert.equal(await bulkModel().inputValue(), '__mixed__')
  assert.deepEqual(pairs(saved)[1], ['soc', 'ds-pro'])
  assert.deepEqual(pairs(saved)[0], ['soc', 'ds-flash'])

  // Back to the default for everything clears every pair.
  saved = await saving(() => bulkProvider().selectOption(''))
  assert.deepEqual(pairs(saved), TASKS.map(() => [undefined, undefined]))
  assert.equal(await bulk().locator('select').count(), 1)
  assert.deepEqual(errors, [])
})

test('a failed save keeps the previous choices and shows no confirmation', async () => {
  await open({})
  assert.equal(await bulkProvider().inputValue(), '')
  await page.evaluate(() => { window.__test.fail = 'disk full' })
  await bulkProvider().selectOption('mm')
  await page.waitForFunction(() => window.__test.calls.filter(c => c.command === 'save_settings').length === 1)
  assert.equal(await bulkProvider().inputValue(), '')
  assert.equal(await page.locator('.bulk-group .saved-pill').count(), 0)
  assert.deepEqual(await taskSelects().evaluateAll(selects => selects.map(s => s.value)), TASKS.map(() => ''))
})

test('English labels and a narrow pane', async () => {
  await page.setViewportSize({ width: 420, height: 800 })
  await open({ ...Object.fromEntries(TASKS.flatMap(task => [[`${task}_provider_id`, 'mm'], [`${task}_model_id`, 'm3']])) }, 'en')
  assert.equal(await bulkProvider().inputValue(), 'mm')
  assert.equal(await bulkModel().inputValue(), 'm3')
  assert.match(await bulk().textContent(), /Set for all/)
  assert.match(await bulk().textContent(), /all 6 tasks/)
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  assert.ok(overflow <= 0, `no horizontal scroll (${overflow}px)`)
  await page.setViewportSize({ width: 900, height: 900 })
  assert.deepEqual(errors, [])
})
