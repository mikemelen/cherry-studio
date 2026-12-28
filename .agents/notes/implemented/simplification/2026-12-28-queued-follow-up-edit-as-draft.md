# Agent Note: Editing a queued follow-up turns it back into a composer draft

Status: implemented

English | [中文](2026-12-28-queued-follow-up-edit-as-draft.zh.md)

## Problem

A user who clicks Edit on a queued follow-up expects that message to stay unsent until they submit it again. The earlier design could not guarantee that.

Edit kept the item in the main-owned queue under a window-owned edit lock (`editors` in `src/main/ai/ComposerFollowupQueueService.ts`) and copied its content into the composer. The renderer mirrored the lock in volatile refs (`src/renderer/components/composer/useFollowupQueue.ts`). One message therefore existed twice during an edit, and the two copies had different lifetimes. Whenever the lock ended while the composer copy survived, both were sent:

- **Tab hidden.** Tabs are kept alive with React `<Activity>` (`src/renderer/components/layout/KeepAliveActivity.tsx`). Hiding a tab ran the hook's cleanup, which called `ai.followups.release_edit`. Main drained the original as soon as the turn was done, while the hidden composer kept the edited text. Submitting it after returning sent a second message.
- **Conversation switch in Chat.** `applyDraftScopeSwitch` in `ChatComposer.tsx` first persisted the edited text as the conversation's ordinary draft and then released the lock. The same duplicate followed on return.
- **Agent composer.** `queuedEditOwnership` in `AgentComposer.tsx` restored the ordinary draft when the lock ended, so nothing was duplicated, but the edit was lost and the unedited original was sent.

Two older defects came from the same structure. The first Edit in Chat overwrote an unsent composer draft, a gap #21863 left open. An item whose dispatch was already in flight could be both sent and loaded into the composer, because the message-edit branch of `editItem` restored the item before `ai.followups.remove` settled.

## Decision

### Behavior

Edit removes the item from the queue and makes its content the conversation's ordinary composer draft.

1. The renderer calls `ai.followups.remove` and waits for the result. Main removes the item atomically and refuses an item that is being dispatched or is already gone. Until the result arrives, another Edit in the same conversation is ignored.
2. Only after a successful removal does the renderer load the item's text, tokens, attachments, and captured model, knowledge and reasoning selections into the composer. A refused removal changes nothing.
3. From then on the content is an ordinary draft. Tab hiding, conversation switches, input-history preview and sent-message editing treat it under their existing draft rules. Only an explicit submit sends it: a busy conversation enqueues one new item at the tail, an idle conversation sends directly.
4. Edit is refused when the composer holds non-whitespace text, tokens or attachments. A knowledge base selection alone does not count as input. The composer and the queue stay unchanged and a localized notice asks the user to send or clear the current input first.
5. A composer that is editing a sent message keeps its earlier rule: Edit removes the item and replaces the editor content, in the order of steps 1 and 2.
6. If the composer has left the conversation before main confirms the removal, the content becomes that conversation's draft. A composer without draft persistence re-enqueues it instead, so the content is never lost. Draft storage has no reasoning or service-tier fields, so those captured selections are not carried on this path.

`useFollowupQueue` treats a hidden `<Activity>` tab as still owning its editor: a removal confirmed while the tab is hidden restores into that editor, and only a discarded Activity or a conversation switch takes the late-confirmation path of step 6.

### Removed

| Layer | Removed |
|---|---|
| Main service | `editors`, `beginEdit`, `releaseEdit`, the `consumeEditId` input of `enqueue`, the window-destroyed and released-to-pool restore, and the `editing` flag in published snapshots |
| IPC | `ai.followups.begin_edit`, `ai.followups.release_edit`, the `consumeEditId` parameter |
| Shared types | `ComposerFollowupQueueItem.editing` |
| Renderer hook | `FollowupEditLease`, `releaseEdit`, `consumeEdit`, `retainEdit`, `getActiveEditLease`, `settleRetainedEdit`, and the lock cleanup effects |
| Composers | The release, consume and retain call sites in `ChatComposer.tsx`, and `queuedEditOwnership` in `AgentComposer.tsx` |
| Dock | The Editing badge and the disabled steer action on composer queue items. Both stay for Pi Durable native follow-ups, which share the dock |

### Unchanged

The queue stays main-owned and memory-only. Cross-window snapshots, compare-and-swap reorder, pause, steer and draining without a window keep their contracts from #25862. Pi Durable native follow-up editing, owned by [the Pi Durable queue note](../feature/2026-11-26-pi-durable-queue.md), is not touched. A resubmitted message captures its chat target at submission, like every queued payload under [the Cherry Cloud ownership note](../architecture/2026-11-08-cherry-cloud-ownership-convergence.md).

## Alternatives considered

- **Keep the lock and hold it while a tab is hidden.** Rejected: it repairs one path. The conversation-switch duplicate remains, and every future lifecycle path can separate the lock from the copy again.
- **Keep the lock under one hook-owned edit session that stashes the ordinary draft.** Rejected: leaving a conversation must end the session, and ending it sends the original. A lock that never ends implicitly needs sessions that outlive the composer, recovery for orphaned locks and a rule for closed windows.
- **Write the composer content back into the clicked item's slot when the composer is not empty (#21863).** Rejected: content the user never submitted enters the auto-send queue.
- **Stash the ordinary draft and restore it after the edit.** Rejected: the stash is hidden state with its own lifetime, the same shape as the defect being removed.
- **A per-item hold flag that keeps the item queued but never auto-sent.** Not chosen: it survives a closed window but adds queue state and a release control. Revisit it if losing an edited draft on window close proves costly.
- **Inline editing in the queue row.** Rejected: each row would need a second editor for tokens, attachments and model controls.

Codex, Gemini CLI and Zed's move-to-composer action remove the item on edit. Gemini CLI allows it only when the input is empty.

## Consequences

- **Edit-target switching needs a submit.** #21863 let a user click Edit on B while editing A and returned A′ to its slot. Edit on B is now refused until the composer is sent or cleared. A refused Edit discards nothing, which was the complaint in #21855.
- **Window close loses the edited draft.** A message taken out for editing is a memory-only draft. Closing the window or quitting drops it, where the lock returned it to the queue and sent it unedited.
- **Other windows have no marker.** They see the item disappear instead of an Editing badge.
- **Agent deliveries do not wait.** A cross-Session delivery yields only to runnable queued items, so it does not wait for a message that is being edited.
- **One path still sends unedited content.** An Agent launch composer without draft persistence re-enqueues an item whose removal is confirmed after the composer left, and that item is dispatched as queued.
- **Lock tests are gone.** The hook, composer and main-service suites assert removal, refusal and draft recovery, and `tests/e2e/smoke/queuedFollowupEditing.test.ts` covers tab hiding and explicit resubmission where it asserted the #21863 write-back.

## Verification

- AC1 — `npx vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts` and `npx vitest run src/renderer/components/composer/__tests__/useFollowupQueue.test.tsx`: the published snapshot drops the item for every subscriber, and the composer receives text, tokens, attachment bytes and selections only after the removal is confirmed.
- AC2 — `npx vitest run src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`, the same for `AgentComposer.test.tsx`, and `pnpm playwright test tests/e2e/smoke/queuedFollowupEditing.test.ts`: with a real `KeepAliveActivity`, a removal confirmed before hiding, while hidden or after switching conversations dispatches nothing and returns to its own conversation; in Electron the hidden Chat tab drains only the other queued item and keeps the edited draft.
- AC3 — the same composer suites and smoke spec: a busy conversation receives one new tail item and an idle one sends once, and in Electron no request ever contains the original text.
- AC4 — `ComposerFollowupQueueService.test.ts` and `useFollowupQueue.test.tsx`: removal of a dispatching or already removed item returns false and leaves the ordinary editor and the sent-message editor untouched.
- AC5 — `useFollowupQueue.test.tsx`, both composer suites, `pnpm i18n:check` and the smoke spec: text, a token or a file blocks Edit with the notice, a knowledge base selection or whitespace alone does not, and all 18 locale catalogs carry the notice.
- AC6 — `useFollowupQueue.test.tsx` and both composer suites: a removal confirmed after a switch or unmount lands in the origin conversation's draft cache with its files and knowledge selection, and an Agent launch composer without persistence re-enqueues it.
- AC7 — `ComposerFollowupQueueService.test.ts`: releasing or destroying the editing window dispatches nothing, and the remaining item drains through the background listener.
- AC8 — `git grep -nE "begin_edit|release_edit|consumeEditId" -- src tests packages` returns nothing, and scoped `tsc --noEmit` projects over the changed main, shared and renderer files pass.
- AC9 — `npx vitest run src/renderer/components/composer/__tests__/NativeQueuedFollowups.test.tsx`, `npx vitest run packages/agent-runtime-pi-durable/tests/followups.test.ts` and the Work Agent case of the smoke spec: native follow-ups keep the Editing badge, the disabled steer action and save and cancel.
