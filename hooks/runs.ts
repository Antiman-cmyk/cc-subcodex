import type { EngineInterface } from 'claude-code'

import { isAbort, pump, send } from './app-server'
import { LIVE_CHARS } from './config'
import { addOutput } from './live'
import type { Conn, Ev, Run } from './types'

/**
 * Whether an event comes from a new response of Codex's model (its reasoning,
 * or its own message, which has an item id): Codex no longer waits on the tool
 * calls before it.
 */
const isResponse = (ev: Ev): boolean =>
  ev.t === 'responding' || ev.t === 'thinking' || (ev.t === 'text' && ev.isAside !== true && ev.id !== undefined)

/**
 * A Codex turn as one agent's transcript reads it: the events pushed to it,
 * which the agent's steps take in order (`pull`), and what is known of its
 * commands, which their rows wait for (`readOn`). Both read the server on, for
 * any thread. `begin` runs at the first pull.
 */
export function newRun($: EngineInterface, conn: Conn, begin?: () => Promise<void>): Run {
  /** Output of commands whose row is not written yet, by Codex item. */
  const early = new Map<string, string>()
  let hasBegun = false

  /** Reads the server on by one message, which its route takes. */
  const read = async (): Promise<void> => {
    if (!(await pump(conn)) && !run.isOver) await run.fail('Codex app-server ended before the turn did.')
  }
  /** Ends the run after a read that failed: the agent was stopped, or the connection is gone. */
  const cut = async (error: unknown): Promise<void> => {
    conn.hasEnded = true
    if (isAbort(error)) await run.push({ t: 'done' })
    else await run.fail(`The connection to Codex failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const run: Run = {
    events: [],
    isOver: false,
    rows: new Map(),
    responses: 0,
    ends: new Map(),
    background: new Map(),
    said: { closing: '', last: '', lastOwn: undefined },
    reply: async (rpc, result) => (rpc === undefined ? undefined : send($, conn, { id: rpc, result })),
    fail: async text => {
      await run.push({ t: 'text', text })
      await run.push({ t: 'done' })
    },
    push: async ev => {
      if (ev.t === 'cmd_output') {
        // A piece of a running command's output: drawn under its row, with what came before the row.
        const rows = [...run.rows].filter(([, shown]) => shown.t === 'cmd' && shown.id === ev.id)
        const text = `${early.get(ev.id) ?? ''}${ev.text}`
        if (rows.length === 0) {
          early.set(ev.id, text.slice(-LIVE_CHARS))
          return
        }
        early.delete(ev.id)
        for (const [toolUseId] of rows) await addOutput($, toolUseId, text).catch(() => undefined)
        return
      }
      if (isResponse(ev)) run.responses++
      if (ev.t === 'responding') return
      if (ev.t === 'cmd_done') {
        early.delete(ev.id)
        // The command's row shows its end; where that row has ended, a row of its own does.
        if (!run.background.has(ev.id)) {
          run.ends.set(ev.id, ev)
          return
        }
      }
      if (ev.t === 'text' && ev.once !== undefined) {
        if (conn.shownOnce.has(ev.once)) return
        conn.shownOnce.add(ev.once)
      }
      run.events.push(ev)
      if (ev.t === 'done') run.isOver = true
    },
    pull: async () => {
      try {
        if (!hasBegun) {
          hasBegun = true
          await begin?.()
        }
        while (run.events.length === 0 && !run.isOver) await read()
      } catch (error) {
        await cut(error)
      }
      return run.events.shift() ?? { t: 'done' }
    },
    readOn: async () => {
      try {
        await read()
      } catch (error) {
        // A read cut short takes nothing from the server: a later one reads on.
        if (isAbort(error)) return false
        await cut(error)
      }
      return true
    },
  }
  return run
}
