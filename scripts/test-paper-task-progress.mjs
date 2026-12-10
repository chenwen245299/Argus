// Real paperTasks store: streamed summary characters are batched, never lost.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createPinia, defineStore, setActivePinia } from 'pinia'
import { ref } from 'vue'
import ts from 'typescript'

const source = await readFile(new URL('../src/stores/paperTasks.ts', import.meta.url), 'utf8')
const script = source.replace(/^import .*\n/gm, '').replace(/^export /gm, '')
const code = ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.None } }).outputText

function store() {
  const listen = async () => () => {}
  const factory = new Function('defineStore', 'ref', 'listen', `${code}\nreturn usePaperTasksStore`)
  setActivePinia(createPinia())
  return factory(defineStore, ref, listen)()
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('streamed characters reach the job in batches, and the first one starts the ai stage', async () => {
  const tasks = store()
  tasks.setAiSummaryJob('p', { kind: 'summary', stage: 'queued', generatedChars: 0, reasoningChars: 0 })
  let replacements = 0
  const original = tasks.aiSummaryJobs
  tasks.$subscribe(() => { replacements++ })

  tasks.addAiSummaryChars('p', 0, 7)
  assert.equal(tasks.aiSummaryJobs.p.stage, 'ai')
  assert.equal(tasks.aiSummaryJobs.p.reasoningChars, 7)
  for (let i = 0; i < 200; i++) tasks.addAiSummaryChars('p', 3)
  assert.equal(tasks.aiSummaryJobs.p.generatedChars, 0, 'counts wait for the next flush')
  await wait(300)
  assert.equal(tasks.aiSummaryJobs.p.generatedChars, 600)
  assert.ok(replacements <= 4, `${replacements} store updates for 201 deltas`)
  assert.ok(original)
})

test('a stage change or a reset applies or drops what is pending', async () => {
  const tasks = store()
  tasks.setAiSummaryJob('a', { kind: 'summary', stage: 'ai', generatedChars: 10 })
  tasks.setAiSummaryJob('b', { kind: 'summary', stage: 'ai', generatedChars: 0 })
  tasks.addAiSummaryChars('a', 5)
  tasks.addAiSummaryChars('b', 4, 2)
  // Saving carries the pending count with it.
  tasks.setAiSummaryJob('a', { stage: 'saving' })
  assert.deepEqual([tasks.aiSummaryJobs.a.stage, tasks.aiSummaryJobs.a.generatedChars], ['saving', 15])
  // A restart sets explicit counts: nothing pending may be added on top.
  tasks.setAiSummaryJob('b', { stage: 'queued', generatedChars: 0, reasoningChars: 0 })
  await wait(300)
  assert.deepEqual([tasks.aiSummaryJobs.b.generatedChars, tasks.aiSummaryJobs.b.reasoningChars], [0, 0])
  // A removed job is not brought back by a late flush.
  tasks.addAiSummaryChars('a', 1)
  tasks.removeAiSummaryJob('a')
  await wait(300)
  assert.equal(tasks.aiSummaryJobs.a, undefined)
  // Characters for a job that does not exist are ignored.
  tasks.addAiSummaryChars('missing', 9)
  await wait(300)
  assert.equal(tasks.aiSummaryJobs.missing, undefined)
})
