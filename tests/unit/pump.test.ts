import { describe, expect, test } from 'claude-code/testing'

import { pump } from '../../hooks/app-server'
import type { Conn, Rpc } from '../../hooks/types'

// The server's messages, read one at a time and taken to where they go.

/** A server that has written `lines`, then ends; `reads` counts the pieces read. */
function connOf(lines: Rpc[]) {
  const pieces = lines.map(line => `${JSON.stringify(line)}\n`)
  const state = { reads: 0 }
  const conn = {
    next: async () => {
      state.reads++
      const text = pieces.shift()
      return text === undefined ? { done: true } : { value: { stream: 'stdout', text } }
    },
    partial: '',
    held: [] as Rpc[],
    reading: undefined,
    waiting: new Map<number | string, (response: Rpc) => void>(),
    route: undefined as ((message: Rpc) => Promise<void>) | undefined,
    hasEnded: false,
  } as unknown as Conn
  return { conn, state }
}

const note = (method: string, threadId?: string): Rpc => ({ method, params: threadId === undefined ? {} : { threadId } })

describe("the server's messages", () => {
  test('are kept until a route takes them, then taken in the order they came', async () => {
    const { conn } = connOf([note('turn/started', 'root'), note('account/rateLimits/updated'), note('item/started', 'root')])
    expect(await pump(conn)).toBe(true)
    expect(await pump(conn)).toBe(true)
    expect(conn.held.map(m => m.method)).toEqual(['turn/started', 'account/rateLimits/updated'])
    const taken: string[] = []
    conn.route = async m => {
      taken.push(String(m.method))
    }
    while (await pump(conn)) {
      // Each pump takes one message.
    }
    expect(taken).toEqual(['turn/started', 'account/rateLimits/updated', 'item/started'])
    expect(conn.held).toEqual([])
  })

  test('a response goes to the request that waits for it', async () => {
    const { conn } = connOf([{ id: 3, result: { ok: true } }, { id: 4, result: {} }])
    let answered: Rpc | undefined
    conn.waiting.set(3, response => {
      answered = response
    })
    await pump(conn)
    expect(answered).toEqual({ id: 3, result: { ok: true } })
    expect(conn.waiting.size).toBe(0)
    // One no request waits for is kept, as any other message.
    await pump(conn)
    expect(conn.held).toEqual([{ id: 4, result: {} }])
  })

  test('readers at the same time share one read', async () => {
    const { conn, state } = connOf([note('item/started', 'root')])
    conn.route = async () => undefined
    await Promise.all([pump(conn), pump(conn), pump(conn)])
    expect(state.reads).toBe(1)
  })

  test('a read cut short fails its own reader; one who joined it reads anew, and nothing is lost', async () => {
    const { conn, state } = connOf([note('item/started', 'root')])
    const next = conn.next
    let cut = (): void => undefined
    conn.next = async () => {
      conn.next = next
      state.reads++
      await new Promise<void>(resolve => {
        cut = resolve
      })
      throw new Error('The operation was aborted.')
    }
    const taken: string[] = []
    conn.route = async m => {
      taken.push(String(m.method))
    }
    const own = pump(conn)
    const joined = pump(conn)
    cut()
    expect(await own.then(() => 'read', error => String(error))).toBe('Error: The operation was aborted.')
    expect(await joined).toBe(true)
    expect(taken).toEqual(['item/started'])
    expect(state.reads).toBe(2)
  })

  test('once the server has ended, a pump says so', async () => {
    const { conn } = connOf([])
    expect(await pump(conn)).toBe(false)
    expect(conn.hasEnded).toBe(true)
  })
})
