import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { activityLine, actorOf, stillRunning } from '../../hooks/threads'
import type { Conn, Ev, Rpc, Sub } from '../../hooks/types'

// Codex's own sub-agents: the lines that say when each starts and ends. The
// items are as codex-cli 0.170.0 sent them, cut down to what is read.

const $ = { ui: { log: () => undefined } } as unknown as EngineInterface
const text = (ev: Ev | undefined): string | undefined => (ev?.t === 'text' ? ev.text : undefined)
const connOf = () => ({ threadId: 't-root', subs: new Map<string, Sub>() }) as unknown as Conn
const started = { type: 'subAgentActivity', id: 'call_2', kind: 'started', agentThreadId: 't-sub', agentPath: '/root/counter', model: 'gpt-6.1-terra', reasoningEffort: 'low' }
const at = (method: string): Rpc => ({ method })

describe('the lines about a sub-agent', () => {
  test('its start names it by its path below Codex, with its model and effort, and keeps it as running', () => {
    const conn = connOf()
    expect(text(activityLine($, conn, at('item/started'), started, 't-root'))).toBe('[Codex started sub-agent counter (gpt-6.1-terra, low)]')
    expect(conn.subs.get('t-sub')).toEqual({ name: 'counter', isRunning: true })
  })

  test('its end, and its interruption', () => {
    const conn = connOf()
    activityLine($, conn, at('item/started'), started, 't-root')
    expect(text(activityLine($, conn, at('item/completed'), { ...started, kind: 'completed' }, 't-root'))).toBe('[Sub-agent counter finished]')
    expect(conn.subs.get('t-sub')?.isRunning).toBe(false)
    expect(text(activityLine($, conn, at('item/completed'), { ...started, kind: 'interrupted' }, 't-root'))).toBe('[Sub-agent counter was interrupted]')
  })

  test('each is said once, though Codex reports it as it begins and as it completes; a message says nothing', () => {
    const conn = connOf()
    expect(activityLine($, conn, at('item/completed'), started, 't-root')).toBeUndefined()
    expect(activityLine($, conn, at('item/started'), { ...started, kind: 'completed' }, 't-root')).toBeUndefined()
    expect(activityLine($, conn, at('item/completed'), { ...started, kind: 'interacted' }, 't-root')).toBeUndefined()
  })

  test("one a sub-agent starts is said as that sub-agent's", () => {
    const conn = connOf()
    activityLine($, conn, at('item/started'), started, 't-root')
    const inner = { ...started, agentThreadId: 't-x', agentPath: '/root/counter/x', model: null, reasoningEffort: null }
    expect(text(activityLine($, conn, at('item/started'), inner, 't-sub'))).toBe('[Sub-agent counter started sub-agent counter/x]')
    expect(actorOf(conn, undefined)).toBe('Codex')
    expect(actorOf(conn, 't-unknown')).toBe('Sub-agent unnamed')
  })

  test("those still running when Codex's turn ends are said, once", () => {
    const conn = connOf()
    activityLine($, conn, at('item/started'), started, 't-root')
    expect(stillRunning(conn).map(text)).toEqual(["[Sub-agent counter had not finished when Codex's turn ended]"])
    expect(stillRunning(conn)).toEqual([])
  })
})
