import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { newRun } from '../../hooks/runs'
import type { Conn, Rpc } from '../../hooks/types'

// The run one agent's transcript reads.

/** The test's engine, as the mod's code takes it. */
const engine = (one: unknown): EngineInterface => one as EngineInterface

/** A server that has written `lines`, then ends. */
function connOf(lines: Rpc[] = []): Conn {
  const pieces = lines.map(line => `${JSON.stringify(line)}\n`)
  return {
    next: async () => {
      const text = pieces.shift()
      return text === undefined ? { done: true } : { value: { stream: 'stdout', text } }
    },
    partial: '',
    held: [],
    reading: undefined,
    waiting: new Map(),
    route: undefined,
    hasEnded: false,
    shownOnce: new Set(),
  } as unknown as Conn
}

describe('a run', () => {
  test('reads the server on until an event is pushed to it, and its end ends it', async $ => {
    const conn = connOf([{ method: 'item/started', params: { threadId: 'root' } }, { method: 'turn/completed', params: { threadId: 'root' } }])
    const run = newRun(engine($), conn)
    conn.route = async message => {
      await run.push(message.method === 'turn/completed' ? { t: 'done' } : { t: 'text', text: 'Working.', id: 'm1' })
    }
    expect(await run.pull()).toEqual({ t: 'text', text: 'Working.', id: 'm1' })
    expect(await run.pull()).toEqual({ t: 'done' })
    expect(run.isOver()).toBe(true)
    expect(await run.pull()).toEqual({ t: 'done' })
  })

  test("says what its turn's end could not, where the server ends first", async $ => {
    const run = newRun(engine($), connOf(), {
      onEnd: async ended => {
        await ended.push({ t: 'text', text: 'Codex app-server ended before the turn did.' })
      },
    })
    expect(await run.pull()).toEqual({ t: 'text', text: 'Codex app-server ended before the turn did.' })
    expect(await run.pull()).toEqual({ t: 'done' })
  })

  test('a line shown once a server is shown once, whichever run of it shows it first', async $ => {
    const conn = connOf()
    const first = newRun(engine($), conn)
    const second = newRun(engine($), conn)
    const warning = { t: 'text', text: '[Codex warning: x]', isAside: true, once: 'x' } as const
    await first.push(warning)
    await second.push(warning)
    await first.push({ t: 'done' })
    await second.push({ t: 'done' })
    expect(await first.pull()).toEqual(warning)
    expect(await second.pull()).toEqual({ t: 'done' })
  })

  test('runs its first step as it is first read', async $ => {
    let begun = 0
    const run = newRun(engine($), connOf(), {
      begin: async () => {
        begun++
        await run.push({ t: 'done' })
      },
    })
    await run.pull()
    await run.pull()
    expect(begun).toBe(1)
  })
})
