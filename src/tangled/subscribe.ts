import type { ForgeEventInput } from '../model.ts'
import type { StreamOptions } from '../provider.ts'
import type { JetstreamCommitEvent, JetstreamEvent } from './types.ts'
import { StreamClosedError } from '../errors.ts'

/** The subset of the WHATWG `WebSocket` the stream uses. */
export interface WebSocketLike {
  /** Registers a listener for a socket event. */
  addEventListener: (type: 'open' | 'message' | 'error' | 'close', listener: (event: { data?: unknown, code?: number, reason?: string }) => void) => void
  /** Closes the socket, optionally with a close code and reason. */
  close: (code?: number, reason?: string) => void
}

/** Opens a WebSocket for a URL, such as `url => new WebSocket(url)`. */
export type WebSocketFactory = (url: string) => WebSocketLike

/** A stream record that could not be translated into an event, as `onSkippedRecord` receives it. */
export interface SkippedRecord {
  /** The position after the record. */
  cursor: string
  /** Why the record could not be translated. */
  error: unknown
  /** The Jetstream message that carried the record. */
  raw: unknown
}

/** How many commits may wait for translation before the stream stops accepting more. */
const MAX_WAITING = 1000

export interface JetstreamSubscriptionOptions extends StreamOptions {
  url: string
  collections: readonly string[]
  createWebSocket: WebSocketFactory
  toEvent: (event: JetstreamCommitEvent, signal?: AbortSignal) => Promise<ForgeEventInput | undefined>
  onSkippedRecord?: (skipped: SkippedRecord) => void
  context: { forge: string, instance: string }
}

export function jetstreamUrl(base: string, collections: readonly string[], cursor?: string): string {
  const url = new URL(base)
  for (const collection of collections) {
    url.searchParams.append('wantedCollections', collection)
  }
  if (cursor) {
    url.searchParams.set('cursor', cursor)
  }
  return url.toString()
}

interface StreamItem {
  event: ForgeEventInput
  cursor: string
}

type Settled = { done: false, value: StreamItem } | { done: true } | { error: unknown }

/**
 * Streams Jetstream commit events as normalised events. Messages are
 * translated strictly in arrival order, so a yielded cursor never skips an
 * earlier event.
 */
export function subscribeJetstream(options: JetstreamSubscriptionOptions): AsyncIterable<StreamItem> {
  return {
    [Symbol.asyncIterator]() {
      const queue: Settled[] = []
      const waiters: Array<(settled: Settled) => void> = []
      let lastCursor = options.cursor
      let finished = false
      let waiting = 0
      let chain = Promise.resolve()

      function settle(settled: Settled): void {
        if (finished) {
          return
        }
        if ('error' in settled || settled.done) {
          finished = true
        }
        const waiter = waiters.shift()
        if (waiter) {
          waiter(settled)
        }
        else {
          queue.push(settled)
        }
      }

      /** Ends the stream once the commits already waiting are delivered. */
      function end(message: string, errorOptions?: ErrorOptions): void {
        chain = chain.then(() => settle({
          error: new StreamClosedError(message, lastCursor, options.context, errorOptions),
        }))
      }

      async function deliver(message: JetstreamCommitEvent, cursor: string): Promise<void> {
        if (finished) {
          return
        }
        let event: ForgeEventInput | undefined
        try {
          event = await options.toEvent(message, options.signal)
        }
        catch (error) {
          if (finished) {
            return
          }
          options.onSkippedRecord?.({ cursor, error, raw: message })
        }
        lastCursor = cursor
        if (event) {
          settle({
            done: false,
            value: { event, cursor },
          })
        }
      }

      const socket = options.createWebSocket(jetstreamUrl(options.url, options.collections, options.cursor))

      function stop(): void {
        if (!finished) {
          settle({ done: true })
        }
        socket.close(1000)
      }

      if (options.signal?.aborted) {
        stop()
      }
      options.signal?.addEventListener('abort', stop, { once: true })

      socket.addEventListener('message', ({ data }) => {
        if (finished) {
          return
        }
        let message: JetstreamEvent
        let cursor: string
        try {
          message = JSON.parse(String(data)) as JetstreamEvent
          cursor = String(message.time_us)
        }
        catch (error) {
          end('Failed to parse a stream message', { cause: error })
          socket.close(1000)
          return
        }
        if (message.kind !== 'commit') {
          // Moving on while a commit waits would lose that commit on resume.
          if (!waiting) {
            lastCursor = cursor
          }
          return
        }
        if (waiting >= MAX_WAITING) {
          end(`Stream closed with ${MAX_WAITING} messages waiting; resume from the cursor`)
          socket.close(1000)
          return
        }
        waiting++
        chain = chain.then(() => deliver(message, cursor)).catch((error: unknown) => {
          settle({
            error: new StreamClosedError('`onSkippedRecord` threw', lastCursor, options.context, { cause: error }),
          })
          socket.close(1000)
        }).finally(() => {
          waiting--
        })
      })
      socket.addEventListener('error', event => end('Stream connection failed', { cause: event }))
      socket.addEventListener('close', ({ code, reason }) => end(`Stream closed (${code ?? 'no code'}${reason
        ? `: ${reason}`
        : ''})`))

      return {
        next(): Promise<IteratorResult<StreamItem>> {
          const settled = queue.shift()
          const resolve = (value: Settled): IteratorResult<StreamItem> => {
            if ('error' in value) {
              throw value.error
            }
            return value.done
              ? { done: true, value: undefined }
              : value
          }
          if (settled) {
            return Promise.resolve().then(() => resolve(settled))
          }
          if (finished) {
            return Promise.resolve({ done: true, value: undefined })
          }
          return new Promise<Settled>(waiter => waiters.push(waiter)).then(resolve)
        },
        return(): Promise<IteratorResult<StreamItem>> {
          options.signal?.removeEventListener('abort', stop)
          stop()
          queue.length = 0
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
}
