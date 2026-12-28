import { use, useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { ActivityLifecycleContext } from '@renderer/components/layout/KeepAliveActivity'
import { useSharedCacheValue } from '@renderer/data/hooks/useCache'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { ComposerAttachment } from '@renderer/utils/message/composerAttachment'
import { readComposerFileTokenSourceIdFromTokenId } from '@renderer/utils/message/composerFileTokenSource'
import {
  COMPOSER_FOLLOWUPS_CACHE_KEY,
  type ComposerFollowupDraft,
  type ComposerFollowupQueueItem
} from '@shared/ai/composerFollowups'
import type { ComposerQueuedAttachment, ComposerQueuedMessagePayload } from '@shared/ai/transport'

import { excludeComposerDraftTokens } from './composerDraft'
import type { ComposerSerializedDraft } from './tokens'

export interface FollowupQueueItem {
  id: string
  sending?: true
  /** Serialized draft (text + tokens) — drives the dock preview and edit-restore. */
  draft: ComposerSerializedDraft
  /** Send-ready payload (text + parts + files/models) captured at enqueue time. */
  payload: ComposerQueuedMessagePayload
}

interface UseFollowupQueueParams {
  /** Conversation/dispatch topic owned by the main-process queue. */
  scopeKey: string
  /** Stream-status topic; agent recovery can stream on a context topic distinct from the session topic. */
  statusTopicId?: string
}

export interface FollowupEditOptions {
  editingMessage: boolean
  getDraft: () => ComposerSerializedDraft
  hasFiles: boolean
  restore: (item: FollowupQueueItem) => void
  restoreInactive: (item: FollowupQueueItem) => void
}

export interface FollowupQueueController {
  items: FollowupQueueItem[]
  enqueue: (
    draft: ComposerSerializedDraft,
    payload: ComposerQueuedMessagePayload
  ) => Promise<ComposerFollowupQueueItem | null>
  sendId: (id: string) => Promise<boolean>
  removeId: (id: string) => Promise<boolean>
  reorder: (nextItems: FollowupQueueItem[]) => void
  editItem(id: string, options: FollowupEditOptions): Promise<void>
  paused: boolean
  setPaused: (paused: boolean) => void
}

function bytesToBlob(data: unknown): Blob | undefined {
  if (data instanceof Uint8Array) return new Blob([new Uint8Array(data).buffer])
  if (data instanceof ArrayBuffer) return new Blob([data])
  if (Array.isArray(data)) return new Blob([Uint8Array.from(data).buffer])
  return undefined
}

function materializeItem(item: ComposerFollowupQueueItem): FollowupQueueItem {
  const attachments = (item.payload.attachments ?? []).map((attachment) => ({
    ...attachment,
    blob: bytesToBlob(attachment.data)
  })) as ComposerAttachment[]
  const bySourceId = new Map(attachments.map((attachment) => [attachment.fileTokenSourceId, attachment]))
  const tokens = item.draft.tokens.map((token) => {
    if (token.kind !== 'file') return token
    const payloadRecord =
      typeof token.payload === 'object' && token.payload !== null
        ? (token.payload as { fileTokenSourceId?: unknown })
        : undefined
    const sourceId = payloadRecord?.fileTokenSourceId ?? readComposerFileTokenSourceIdFromTokenId(token.id)
    const attachment = typeof sourceId === 'string' ? bySourceId.get(sourceId) : undefined
    return attachment ? { ...token, payload: attachment } : token
  })
  return {
    ...item,
    draft: { text: item.draft.text, tokens: tokens as ComposerSerializedDraft['tokens'] },
    payload: { ...item.payload, attachments }
  }
}

async function serializeAttachments(
  payload: ComposerQueuedMessagePayload
): Promise<ComposerQueuedAttachment[] | undefined> {
  const attachments: (ComposerAttachment & ComposerQueuedAttachment)[] = payload.attachments ?? []
  if (!attachments.length) return undefined
  return Promise.all(
    attachments.map(async ({ blob, ...attachment }) => {
      // A restored follow-up already carries the bytes needed to enqueue it again.
      if (!blob || attachment.data instanceof Uint8Array) return attachment
      return { ...attachment, data: new Uint8Array(await blob.arrayBuffer()) }
    })
  )
}

async function serializeForMain(
  draft: ComposerSerializedDraft,
  payload: ComposerQueuedMessagePayload
): Promise<{ draft: ComposerFollowupDraft; payload: ComposerQueuedMessagePayload }> {
  const attachments = await serializeAttachments(payload)
  const tokens = draft.tokens.map((token) => {
    if (token.kind !== 'file' || typeof token.payload !== 'object' || token.payload === null) return token
    const sourceId = readComposerFileTokenSourceIdFromTokenId(token.id)
    const attachment = attachments?.find((candidate) => candidate.fileTokenSourceId === sourceId)
    if (!attachment) return token
    const { data, ...displayAttachment } = attachment
    return { ...token, payload: displayAttachment }
  })
  return {
    draft: { text: draft.text, tokens },
    payload: { ...payload, attachments }
  }
}

export function useFollowupQueue({ scopeKey, statusTopicId }: UseFollowupQueueParams): FollowupQueueController {
  const { t } = useTranslation()
  const snapshot = useSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY(scopeKey))
  const items = useMemo(() => (snapshot?.items ?? []).map(materializeItem), [snapshot?.items])
  const pendingRemovalScopesRef = useRef(new Set<string>())
  const activity = use(ActivityLifecycleContext)
  const activeScopeRef = useRef<string | null>(scopeKey)
  const cancelSuspendedRef = useRef<(() => void) | undefined>(undefined)

  useEffect(() => {
    cancelSuspendedRef.current?.()
    activeScopeRef.current = scopeKey
    return () => {
      const leave = () => {
        activeScopeRef.current = null
      }
      // A hidden tab still owns its editor until the Activity is discarded.
      if (activity?.isHidden()) cancelSuspendedRef.current = activity.onSuspendedCleanup(leave)
      else leave()
    }
  }, [activity, scopeKey])

  const enqueue = useCallback(
    async (draft: ComposerSerializedDraft, payload: ComposerQueuedMessagePayload) => {
      try {
        const serialized = await serializeForMain(draft, payload)
        return await ipcApi.request('ai.followups.enqueue', {
          topicId: scopeKey,
          ...(statusTopicId && statusTopicId !== scopeKey ? { statusTopicId } : {}),
          ...serialized
        })
      } catch {
        return null
      }
    },
    [scopeKey, statusTopicId]
  )

  const removeId = useCallback(
    (id: string) => ipcApi.request('ai.followups.remove', { topicId: scopeKey, id }).catch(() => false),
    [scopeKey]
  )

  const sendId = useCallback(
    (id: string) => ipcApi.request('ai.followups.send', { topicId: scopeKey, id }).catch(() => false),
    [scopeKey]
  )

  const reorder = useCallback(
    (nextItems: FollowupQueueItem[]) => {
      void ipcApi
        .request('ai.followups.reorder', {
          topicId: scopeKey,
          before: items.map((item) => item.id),
          after: nextItems.map((item) => item.id)
        })
        .catch(() => false)
    },
    [items, scopeKey]
  )

  const setPaused = useCallback(
    (paused: boolean) => {
      void ipcApi.request('ai.followups.set_paused', { topicId: scopeKey, paused }).catch(() => false)
    },
    [scopeKey]
  )

  const editItem = useCallback<FollowupQueueController['editItem']>(
    async (id, { editingMessage, getDraft, hasFiles, restore, restoreInactive }) => {
      const item = items.find((entry) => entry.id === id)
      if (!item || pendingRemovalScopesRef.current.has(scopeKey)) return
      if (!editingMessage) {
        const draft = excludeComposerDraftTokens(getDraft(), (token) => token.kind === 'knowledge')
        if (draft.text.trim() || draft.tokens.length || hasFiles) {
          toast.warning(t('chat.input.followup_queue.input_not_empty'))
          return
        }
      }
      // A second click can otherwise take two messages into the same empty editor.
      pendingRemovalScopesRef.current.add(scopeKey)
      const removed = await removeId(id)
      pendingRemovalScopesRef.current.delete(scopeKey)
      if (!removed) return
      if (activeScopeRef.current === scopeKey) restore(item)
      else restoreInactive(item)
    },
    [items, removeId, scopeKey, t]
  )

  return {
    items,
    enqueue,
    sendId,
    removeId,
    reorder,
    editItem,
    paused: snapshot?.paused === true,
    setPaused
  }
}
