import type { EngineInterface } from 'claude-code'

import { pump, send } from './app-server'
import { LIVE_CHARS } from './config'
import { addOutput } from './live'
import type { Conn, Ev, Run } from './types'

/**
 * A run one agent's transcript reads: the events pushed to it, in order; a
 * pull with none waiting reads the server on, for any thread, until one is
 * pushed. `begin` runs at the first pull; `onEnd` where the server ends before
 * the turn has, and may push what to say of it.
 */
export function newRun(
  $: EngineInterface,
  conn: Conn,
  options: { begin?: () => Promise<void>; onEnd?: (run: Run) => Promise<void> } = {},
): Run {
  const ready: Ev[] = []
  /** Output of commands whose row is not written yet, by Codex item. */
  const early = new Map<string, string>()
  let begin = options.begin
  let isOver = false

  const run: Run = {
    buffered: [],
    tools: new Map(),
    background: new Map(),
    edits: new Map(),
    calls: new Map(),
    said: { closing: '', last: '', lastOwn: undefined, lastText: undefined },
    reply: async (rpc, result) => (rpc === undefined ? undefined : send($, conn, { id: rpc, result })),
    isOver: () => isOver,
    end: () => {
      isOver = true
    },
    push: async ev => {
      if (ev.t === 'cmd_output') {
        // A piece of a running command's output: drawn under its row, with what came before the row.
        const rows = [...run.tools].filter(([, itemId]) => itemId === ev.id).map(([toolUseId]) => toolUseId)
        const text = `${early.get(ev.id) ?? ''}${ev.text}`
        if (rows.length === 0) {
          early.set(ev.id, text.slice(-LIVE_CHARS))
          return
        }
        early.delete(ev.id)
        for (const toolUseId of rows) await addOutput($, toolUseId, text).catch(() => undefined)
        return
      }
      if (ev.t === 'cmd_done') early.delete(ev.id)
      if (ev.t === 'text' && ev.once !== undefined) {
        if (conn.shownOnce.has(ev.once)) return
        conn.shownOnce.add(ev.once)
      }
      ready.push(ev)
      if (ev.t === 'done') isOver = true
    },
    pull: async () => {
      if (begin !== undefined) {
        const first = begin
        begin = undefined
        await first()
      }
      for (;;) {
        const ev = ready.shift()
        if (ev !== undefined) return ev
        if (isOver) return { t: 'done' }
        if (!(await pump(conn))) {
          if (!isOver) await options.onEnd?.(run)
          isOver = true
        }
      }
    },
  }
  return run
}
