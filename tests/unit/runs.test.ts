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
    next: async () => pieces.shift(),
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
    expect(await run.pull()).toEqual({ t: 'done' })
  })

  test("says what its turn's end could not, where the server ends first", async $ => {
    const run = newRun(engine($), connOf())
    expect(await run.pull()).toEqual({ t: 'text', text: 'Codex app-server ended before the turn did.' })
    expect(await run.pull()).toEqual({ t: 'done' })
  })

  test('says why the connection failed, and is over', async $ => {
    const conn = { ...connOf(), next: async () => Promise.reject(new Error('pipe closed')) } as Conn
    const run = newRun(engine($), conn)
    expect(await run.pull()).toEqual({ t: 'text', text: 'The connection to Codex failed: pipe closed' })
    expect(await run.pull()).toEqual({ t: 'done' })
    expect(conn.hasEnded).toBe(true)
  })

  test("a read cut short with a row's hook leaves the run going; one cut short with a step's ends it", async $ => {
    const conn = { ...connOf(), next: async () => Promise.reject(new Error('The operation was aborted.')) } as Conn
    const run = newRun(engine($), conn)
    expect(await run.readOn()).toBe(false)
    expect([conn.hasEnded, run.isOver]).toEqual([false, false])
    expect(await run.pull()).toEqual({ t: 'done' })
    expect([conn.hasEnded, run.isOver]).toEqual([true, true])
  })

  test("keeps a command's end for its row; where that row has ended, the end is an event, for a row of its own", async $ => {
    const run = newRun(engine($), connOf())
    const end = { t: 'cmd_done', id: 'a', output: '', exitCode: 0 } as const
    await run.push(end)
    expect(run.ends.get('a')).toEqual(end)
    run.background.set('b', 'make b')
    await run.push({ ...end, id: 'b' })
    expect(run.events).toEqual([{ ...end, id: 'b' }])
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
    const run = newRun(engine($), connOf(), async () => {
      begun++
      await run.push({ t: 'done' })
    })
    await run.pull()
    await run.pull()
    expect(begun).toBe(1)
  })
})
