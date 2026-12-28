import { Blob as NodeBlob } from 'node:buffer'

import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { KeepAliveActivity } from '@renderer/components/layout/KeepAliveActivity'
import { toast } from '@renderer/services/toast'
import { COMPOSER_FOLLOWUPS_CACHE_KEY, type ComposerFollowupQueueItem } from '@shared/ai/composerFollowups'

import { useFollowupQueue } from '../useFollowupQueue'

const ipcRequest = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: ipcRequest }
}))

const item: ComposerFollowupQueueItem = {
  id: '11111111-1111-4111-8111-111111111111',
  draft: {
    text: 'check this',
    tokens: [{ id: 'file:pasted', kind: 'file', label: 'shot.png', index: 0, textOffset: 0 }]
  },
  payload: {
    text: 'check this',
    userMessageParts: [{ type: 'text', text: 'check this' }],
    attachments: [
      {
        fileTokenSourceId: 'pasted',
        name: 'shot.png',
        origin_name: 'shot.png',
        type: 'image',
        size: 3,
        ext: '.png',
        data: new Uint8Array([1, 2, 3])
      }
    ]
  }
}

const options = {
  editingMessage: false,
  getDraft: () => ({ text: '', tokens: [] }),
  hasFiles: false,
  restore: vi.fn(),
  restoreInactive: vi.fn()
}

describe('editing a queued follow-up as a draft', () => {
  let removal: PromiseWithResolvers<boolean>

  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a'), { items: [item], paused: false })
    vi.clearAllMocks()
    removal = Promise.withResolvers<boolean>()
    ipcRequest.mockImplementation(async (route: string) => (route === 'ai.followups.remove' ? removal.promise : item))
  })

  it.each([false, true])(
    'waits for removal before restoring the file and token (sent message edit %s)',
    async (editingMessage) => {
      const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
      const pending = result.current.editItem(item.id, { ...options, editingMessage })

      expect(options.restore).not.toHaveBeenCalled()
      expect(ipcRequest).toHaveBeenCalledExactlyOnceWith('ai.followups.remove', { topicId: 'topic-a', id: item.id })
      act(() => MockUseCacheUtils.deleteSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a')))
      removal.resolve(true)
      await pending

      expect(options.restore).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          draft: {
            text: item.draft.text,
            tokens: [expect.objectContaining({ payload: expect.objectContaining({ blob: expect.any(Blob) }) })]
          },
          payload: expect.objectContaining({
            attachments: [expect.objectContaining({ blob: expect.objectContaining({ size: 3 }) })]
          })
        })
      )
      expect(options.restoreInactive).not.toHaveBeenCalled()
    }
  )

  it('serializes a new attachment alongside the restored bytes on resubmission', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const { draft, payload } = result.current.items[0]
    const [restored] = payload.attachments!
    const data = new Uint8Array([4, 5, 6])
    const added = { ...restored, fileTokenSourceId: 'added', data: undefined, blob: new NodeBlob([data]) }
    const addedToken = { ...draft.tokens[0], id: 'file:added', payload: added, index: 1 }
    await result.current.enqueue(
      { ...draft, tokens: [...draft.tokens, addedToken] },
      { ...payload, attachments: [restored, added] }
    )

    const [original] = item.payload.attachments!
    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith(
      'ai.followups.enqueue',
      expect.objectContaining({
        topicId: 'topic-a',
        payload: { ...item.payload, attachments: [original, { ...original, fileTokenSourceId: 'added', data }] }
      })
    )
  })

  it.each([false, true])(
    'leaves the editor untouched on refused removal (sent message edit %s)',
    async (editingMessage) => {
      const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
      removal.resolve(false)
      await result.current.editItem(item.id, { ...options, editingMessage })

      expect(options.restore).not.toHaveBeenCalled()
      expect(options.restoreInactive).not.toHaveBeenCalled()
      expect(result.current.items.map(({ id }) => id)).toEqual([item.id])
    }
  )

  it('does not remove a second item while the first Edit is waiting for confirmation', async () => {
    const second = { ...item, id: '22222222-2222-4222-8222-222222222222' }
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-a'), {
      items: [item, second],
      paused: false
    })
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    const firstEdit = result.current.editItem(item.id, options)
    const secondEdit = result.current.editItem(second.id, options)
    removal.resolve(true)
    await Promise.all([firstEdit, secondEdit])

    expect(ipcRequest).toHaveBeenCalledExactlyOnceWith('ai.followups.remove', { topicId: 'topic-a', id: item.id })
    expect(options.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }))
  })

  it('allows an Edit in the next conversation while the first removal is still pending', async () => {
    const other = { ...item, id: '22222222-2222-4222-8222-222222222222' }
    MockUseCacheUtils.setSharedCacheValue(COMPOSER_FOLLOWUPS_CACHE_KEY('topic-b'), { items: [other], paused: false })
    const { result, rerender } = renderHook((scopeKey) => useFollowupQueue({ scopeKey }), { initialProps: 'topic-a' })
    const first = result.current.editItem(item.id, options)
    rerender('topic-b')
    ipcRequest.mockResolvedValueOnce(true)
    await result.current.editItem(other.id, options)
    removal.resolve(true)
    await first

    expect(options.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: other.id }))
    expect(options.restoreInactive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }))
  })

  it.each(['switch', 'unmount'])('saves a late removal to the original draft after %s', async (action) => {
    const { result, rerender, unmount } = renderHook((scopeKey) => useFollowupQueue({ scopeKey }), {
      initialProps: 'topic-a'
    })
    const pending = result.current.editItem(item.id, options)
    if (action === 'switch') rerender('topic-b')
    else unmount()
    removal.resolve(true)
    await pending

    expect(options.restore).not.toHaveBeenCalled()
    expect(options.restoreInactive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }))
  })

  it.each(['token', 'file'])('refuses to overwrite a standalone %s even with blank text', async (content) => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    removal.resolve(true)
    await result.current.editItem(item.id, {
      ...options,
      hasFiles: content === 'file',
      getDraft: () => ({
        text: '   ',
        tokens: content === 'token' ? [{ id: 'quote:1', kind: 'quote', label: 'Quote', index: 0, textOffset: 0 }] : []
      })
    })

    expect(toast.warning).toHaveBeenCalled()
    expect(ipcRequest).not.toHaveBeenCalled()
    expect(options.restore).not.toHaveBeenCalled()
  })

  it('allows a knowledge selection and whitespace with no other input', async () => {
    const { result } = renderHook(() => useFollowupQueue({ scopeKey: 'topic-a' }))
    removal.resolve(true)
    await result.current.editItem(item.id, {
      ...options,
      getDraft: () => ({
        text: 'Use Notes.  ',
        tokens: [
          {
            id: 'knowledge:notes',
            kind: 'knowledge',
            label: 'Notes',
            promptText: 'Use Notes.',
            index: 0,
            textOffset: 0
          }
        ]
      })
    })

    expect(ipcRequest).toHaveBeenCalledWith('ai.followups.remove', { topicId: 'topic-a', id: item.id })
    expect(options.restore).toHaveBeenCalledOnce()
  })

  function Composer() {
    const queue = useFollowupQueue({ scopeKey: 'topic-a' })
    const [text, setText] = useState('')
    return (
      <>
        <button
          type="button"
          onClick={() => void queue.editItem(item.id, { ...options, restore: (entry) => setText(entry.draft.text) })}>
          Edit
        </button>
        <output>{text}</output>
      </>
    )
  }

  const tab = (mode: 'visible' | 'hidden') => (
    <KeepAliveActivity mode={mode}>
      <Composer />
    </KeepAliveActivity>
  )

  it.each(['before', 'during'])(
    'keeps a removal confirmed %s tab suspension without any further IPC',
    async (timing) => {
      const view = render(tab('visible'))
      if (timing === 'before') removal.resolve(true)
      await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }))
      view.rerender(tab('hidden'))
      if (timing === 'during') await act(async () => removal.resolve(true))
      view.rerender(tab('visible'))

      expect(screen.getByRole('status')).toHaveTextContent(item.draft.text)
      expect(ipcRequest).toHaveBeenCalledExactlyOnceWith('ai.followups.remove', { topicId: 'topic-a', id: item.id })
      expect(options.restoreInactive).not.toHaveBeenCalled()
    }
  )

  it('uses the fallback if the suspended tab closes before confirmation', async () => {
    const view = render(tab('visible'))
    await userEvent.setup().click(screen.getByRole('button', { name: 'Edit' }))
    view.rerender(tab('hidden'))
    view.unmount()
    await act(async () => removal.resolve(true))
    expect(options.restoreInactive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }))
  })
})
