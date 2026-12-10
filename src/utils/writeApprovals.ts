// Agent write approvals, bound to the conversation that asked for them.
//
// A writing tool (notes, PDF marks, canvas edits, arXiv imports …) parks its
// request in the backend (`write_confirm.rs`) and the chat surface that started
// the answer shows a WriteConfirmCard. Several conversations can be generating at
// once, so a request belongs to the conversation whose answer emitted it — never
// to whichever conversation happens to be open when it arrives. Each surface
// keeps one queue for the whole view and shows (and answers) only the open
// conversation's part of it; the rest wait, marked by the history dot, until the
// user returns to their conversation. Conversation ids are UUID-based, so one id
// cannot name conversations of two different papers or canvases.

export interface ConversationWrite {
  requestId: string
  convId: string
}

/** The open conversation's requests, oldest first. Nothing when none is open. */
export function writesForConversation<T extends ConversationWrite>(
  writes: readonly T[],
  convId: string | null | undefined,
): T[] {
  if (!convId) return []
  return writes.filter(write => write.convId === convId)
}

/** The queue without one request. Removal is by id, never by position: the card
 *  shows the first entry of a filtered view, not of the whole queue. */
export function withoutWrite<T extends { requestId: string }>(writes: readonly T[], requestId: string): T[] {
  return writes.filter(write => write.requestId !== requestId)
}

/** Whether a conversation other than the open one has a request waiting — for
 *  surfaces whose history list is not always on screen. */
export function awaitingApprovalElsewhere(
  awaitingConvIds: Iterable<string>,
  openConvId: string | null | undefined,
  listedConvIds?: ReadonlySet<string>,
): boolean {
  for (const id of awaitingConvIds) {
    if (id !== openConvId && (!listedConvIds || listedConvIds.has(id))) return true
  }
  return false
}
