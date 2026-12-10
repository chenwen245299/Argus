import { defineStore } from 'pinia'
import { ref } from 'vue'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export type AiMetaStage = 'text' | 'ai'

export type AiSummaryStage =
  | 'queued'
  | 'fulltext'
  | 'text'
  | 'fulltext_ready'
  | 'preparing'
  | 'ai'
  | 'saving'
  | 'done'
  | 'error'

export type PaperTaskKind = 'summary' | 'extract'

export interface AiSummaryJob {
  kind: PaperTaskKind
  stage: AiSummaryStage
  generatedChars: number
  // Characters emitted on the model's reasoning/thinking channel (e.g. Kimi K2
  // with thinking enabled). Tracked separately so we can show live "thinking …"
  // progress before the answer (content) starts streaming.
  reasoningChars?: number
  fulltextChars?: number
  contextChars?: number
  provider?: string
  model?: string
  elapsedSeconds?: number
  truncated?: boolean
  message?: string
  // Set when the configured provider was stale (disabled/deleted) and the backend
  // fell back to the default model. Informational, not an error.
  notice?: string
}

export interface AiSummaryProgressEvent {
  slug: string
  stage: AiSummaryStage
  fulltext_chars?: number
  context_chars?: number
  provider?: string
  model?: string
  elapsed_seconds?: number
  truncated?: boolean
  notice?: string
}

export const usePaperTasksStore = defineStore('paperTasks', () => {
  const aiSummaryJobs = ref<Record<string, AiSummaryJob>>({})
  const aiMetaSlug = ref<string | null>(null)
  const aiMetaStage = ref<AiMetaStage | null>(null)
  const abstractSlug = ref<string | null>(null)

  let progressUnlisten: UnlistenFn | null = null
  let progressListening = false

  // Streamed characters not yet shown. A batch streams several summaries at
  // once, and replacing the job map per token re-ran every progress computed
  // (and the toolbar's library-wide ones) hundreds of times a second.
  const pendingChars = new Map<string, { generated: number; reasoning: number }>()
  let pendingCharsTimer: ReturnType<typeof setTimeout> | null = null
  const CHAR_FLUSH_MS = 250

  function mergedJob(slug: string, patch: Partial<AiSummaryJob>): AiSummaryJob {
    const existing = aiSummaryJobs.value[slug]
    const pending = pendingChars.get(slug)
    pendingChars.delete(slug)
    return {
      ...existing,
      ...patch,
      kind: patch.kind ?? existing?.kind ?? 'summary',
      stage: patch.stage ?? existing?.stage ?? 'queued',
      // An explicit count (a reset) replaces whatever was still pending.
      generatedChars: patch.generatedChars ?? (existing?.generatedChars ?? 0) + (pending?.generated ?? 0),
      ...(patch.reasoningChars === undefined && pending?.reasoning
        ? { reasoningChars: (existing?.reasoningChars ?? 0) + pending.reasoning }
        : {}),
    }
  }

  function setAiSummaryJob(slug: string, patch: Partial<AiSummaryJob>) {
    aiSummaryJobs.value = { ...aiSummaryJobs.value, [slug]: mergedJob(slug, patch) }
  }

  /** Count streamed characters. The first one moves the job to `ai` at once;
   *  the running totals follow at most four times a second. */
  function addAiSummaryChars(slug: string, generated: number, reasoning = 0) {
    const job = aiSummaryJobs.value[slug]
    if (!job) return
    const pending = pendingChars.get(slug) ?? { generated: 0, reasoning: 0 }
    pending.generated += generated
    pending.reasoning += reasoning
    pendingChars.set(slug, pending)
    if (job.stage !== 'ai') {
      setAiSummaryJob(slug, { stage: 'ai' })
      return
    }
    pendingCharsTimer ??= setTimeout(flushAiSummaryChars, CHAR_FLUSH_MS)
  }

  function flushAiSummaryChars() {
    pendingCharsTimer = null
    if (!pendingChars.size) return
    const next = { ...aiSummaryJobs.value }
    for (const slug of [...pendingChars.keys()]) {
      if (next[slug]) next[slug] = mergedJob(slug, {})
      else pendingChars.delete(slug)
    }
    aiSummaryJobs.value = next
  }

  function removeAiSummaryJob(slug: string) {
    pendingChars.delete(slug)
    const { [slug]: _removed, ...rest } = aiSummaryJobs.value
    aiSummaryJobs.value = rest
  }

  function isAiSummaryActive(slug: string) {
    const stage = aiSummaryJobs.value[slug]?.stage
    return !!stage && stage !== 'done' && stage !== 'error'
  }

  function setAiMetaTask(slug: string, stage: AiMetaStage | null = null) {
    aiMetaSlug.value = slug
    aiMetaStage.value = stage
  }

  function clearAiMetaTask() {
    aiMetaSlug.value = null
    aiMetaStage.value = null
  }

  function setAbstractTask(slug: string | null) {
    abstractSlug.value = slug
  }

  async function startListening() {
    if (progressListening) return
    progressListening = true
    progressUnlisten = await listen<AiSummaryProgressEvent>('ai-summary-progress', (ev) => {
      const payload = ev.payload
      if (!payload?.slug) return
      const existing = aiSummaryJobs.value[payload.slug]
      if (!existing && (payload.stage === 'done' || payload.stage === 'error')) return
      setAiSummaryJob(payload.slug, {
        stage: payload.stage,
        fulltextChars: payload.fulltext_chars ?? existing?.fulltextChars,
        contextChars: payload.context_chars ?? existing?.contextChars,
        provider: payload.provider ?? existing?.provider,
        model: payload.model ?? existing?.model,
        elapsedSeconds: payload.elapsed_seconds ?? existing?.elapsedSeconds,
        truncated: payload.truncated ?? existing?.truncated,
        notice: payload.notice ?? existing?.notice,
      })
    })
  }

  function stopListening() {
    progressUnlisten?.()
    progressUnlisten = null
    progressListening = false
  }

  return {
    aiSummaryJobs,
    aiMetaSlug,
    aiMetaStage,
    abstractSlug,
    setAiSummaryJob,
    addAiSummaryChars,
    removeAiSummaryJob,
    isAiSummaryActive,
    setAiMetaTask,
    clearAiMetaTask,
    setAbstractTask,
    startListening,
    stopListening,
  }
})
