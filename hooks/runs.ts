import type { EngineInterface } from 'claude-code'

import { isAbort, isReloaded, pump, send } from './app-server'
import { LIVE_CHARS, QUIET_MS } from './config'
import { titleOf } from './events'
import { addOutput } from './live'
import type { Conn, Ev, Run } from './types'

/**
 * A Codex turn as one agent's transcript reads it: the events pushed to it,
 * which the agent's steps take in order (`pull`), and what is known of its
 * commands, which their rows wait for (`readOn`). Both read the server on, for
 * any thread. `begin` runs at the first pull; `ended` is said where the server
 * ends before the turn does.
 */
export function newRun(
  $: EngineInterface,
  conn: Conn,
  begin?: () => Promise<void>,
  ended = 'Codex app-server ended before the turn did.',
): Run {
  /** Output of commands whose row is not written yet, by Codex item. */
  const early = new Map<string, string>()
  /** Ends the wait of a pull. */
  let wake = (): void => undefined

  const reader = {}
  /** Reads the server on by one message, which its route takes. */
  const read = async (): Promise<void> => {
    if (!(await pump(conn, reader)) && !run.isOver) await run.fail(ended)
    for (const errand of run.errands.splice(0)) void errand()
  }
  /** Ends the run after a read that failed: the agent was stopped, the mod was reloaded, or the connection is gone. */
  const cut = async (error: unknown): Promise<void> => {
    // The server is another agent's, and ended with it; one that was stopped alone waits no more (`stop`).
    if (begin === undefined) return run.isOver ? undefined : run.fail(ended)
    conn.hasEnded = true
    run.isCut = isReloaded(error) || isAbort(error)
    if (run.isCut) await run.push({ t: 'done' })
    else await run.fail(`The connection to Codex failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  const run: Run = {
    events: [],
    hasBegun: false,
    errands: [],
    isOver: false,
    isCut: false,
    rows: new Map(),
    early,
    responses: 0,
    mail: new AbortController(),
    ends: new Map(),
    background: new Map(),
    said: { closing: '', last: '' },
    reply: async (rpc, result) => (rpc === undefined ? undefined : send($, conn, { id: rpc, result })),
    fail: async text => {
      await run.push({ t: 'text', text })
      await run.push({ t: 'done' })
    },
    stop: () => {
      run.isOver = true
      wake()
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
      if (ev.t === 'responding') {
        run.responses++
        return
      }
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
      // A command that runs on though its row has ended gets a row again, when nothing else comes for a while.
      const left = run.events.length === 0 ? [...run.background].at(-1) : undefined
      const timer = left === undefined ? undefined : $.clock.after(QUIET_MS, () => {
        if (run.events.length > 0 || run.isOver) return
        const [id, command] = left
        run.background.delete(id)
        run.events.push({ t: 'cmd', id, command, description: titleOf(command).replace(/^Run /, 'Wait for ') })
        wake()
      })
      try {
        if (!run.hasBegun) {
          run.hasBegun = true
          await begin?.()
        }
        while (run.events.length === 0 && !run.isOver) {
          await new Promise<void>((resolve, reject) => {
            wake = resolve
            read().then(resolve, reject)
          })
        }
      } catch (error) {
        await cut(error)
      } finally {
        timer?.cancel()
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
