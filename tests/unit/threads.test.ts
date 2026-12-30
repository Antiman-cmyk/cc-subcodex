import type { AgentSpawnInput, EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { agents, newAgent } from '../../hooks/agents'
import { SUB_TASK } from '../../hooks/config'
import { register } from '../../hooks/register'
import { newRun } from '../../hooks/runs'
import { activityLine, actorOf, forCodex, isOwnThread, onSubThread, stopSub } from '../../hooks/threads'
import { startTurn } from '../../hooks/turn'
import type { Agent, Conn, Ev, Rpc, Run, Sub } from '../../hooks/types'

// Codex's own sub-agents: the lines that say when each starts and ends, and the
// agent that shows each. The items are as codex-cli 0.170.0 sent them, cut down to
// what is read.

type Spawn = { prompt: string; description: string; subagentType: string; parentAgentId: string }
const text = (ev: Ev | undefined): string | undefined => (ev?.t === 'text' ? ev.text : undefined)
const at = (method: string, params?: Rpc['params']): Rpc => ({ method, params })
const started = { type: 'subAgentActivity', id: 'call_2', kind: 'started', agentThreadId: 't-sub', agentPath: '/root/counter', model: 'gpt-6.1-terra', reasoningEffort: 'low' }

/** A Codex agent at work on a server, and what the mod asked the engine for. */
function setUp(answer: { agentId?: string; deny?: string } = { agentId: 'child' }) {
  const spawned: Spawn[] = []
  const sent: { to: { agentId: string }; text: string }[] = []
  const $ = {
    ui: { log: () => undefined },
    plugin: { root: '/mod' },
    env: { get: async () => '/home/p' },
    agent: { spawn: async (asked: Spawn) => { spawned.push(asked); return answer } },
    session: { cwd: async () => '/w', send: async (asked: (typeof sent)[number]) => { sent.push(asked); return { isDelivered: true } } },
  } as unknown as EngineInterface
  const conn = { thread: { id: 't-root' }, subs: new Map<string, Sub>() } as unknown as Conn
  const agent = newAgent({ model: 'gpt-6.1-terra', effort: 'low', serviceTier: 'priority' }, undefined, undefined)
  agent.conn = conn
  agent.run = newRun($, conn)
  agent.threadId = 't-root'
  agents.set('root', agent)
  const line = (method: string, item: typeof started | Record<string, unknown>, thread: unknown = 't-root') => text(activityLine($, conn, at(method), item, thread, agent))
  const begin = async (id = 't-sub') => {
    await onSubThread($, conn, conn.subs.get(id) as Sub, at('turn/started', { turn: { id: 'u1' } }), agent)
    await Promise.all((agent.run as Run).errands.splice(0).map(errand => errand()))
  }
  return { $, conn, agent, spawned, sent, line, begin }
}

describe('the lines about a sub-agent', () => {
  test('its start names it by its path below Codex, with its model and effort', () => {
    const { conn, line } = setUp()
    expect(line('item/started', started)).toBe('[Codex started sub-agent counter (gpt-6.1-terra, low)]')
    expect(conn.subs.get('t-sub')).toMatchObject({ id: 't-sub', name: 'counter', from: 't-root', settings: { model: 'gpt-6.1-terra', effort: 'low', serviceTier: 'priority' } })
  })

  test('its interruption and its end, whether an agent shows it or none does', async () => {
    const { line, begin } = setUp()
    line('item/started', started)
    const both = (): void => {
      expect(line('item/completed', { ...started, kind: 'completed' })).toBe('[Sub-agent counter finished]')
      expect(line('item/completed', { ...started, kind: 'interrupted' })).toBe('[Sub-agent counter was interrupted]')
    }
    both()
    await begin()
    both()
  })

  test('each is said once, though Codex reports it as it begins and as it completes; a message says nothing', () => {
    const { line } = setUp()
    expect(line('item/completed', started)).toBeUndefined()
    expect(line('item/started', { ...started, kind: 'completed' })).toBeUndefined()
    expect(line('item/completed', { ...started, kind: 'interacted' })).toBeUndefined()
  })

  test("a sub-agent's message to the agent itself makes that one no sub-agent", () => {
    const { conn, line } = setUp()
    line('item/started', started)
    expect(line('item/completed', { ...started, kind: 'interacted', agentThreadId: 't-root', agentPath: '/root' }, 't-sub')).toBeUndefined()
    expect([...conn.subs.keys()]).toEqual(['t-sub'])
  })

  test("one a sub-agent starts is said as that sub-agent's, on its own page as Codex's", async () => {
    const { conn, line, begin } = setUp()
    line('item/started', started)
    const inner = { ...started, agentThreadId: 't-x', agentPath: '/root/counter/x', model: null, reasoningEffort: null }
    expect(line('item/started', inner, 't-sub')).toBe('[Sub-agent counter started sub-agent counter/x]')
    await begin()
    expect(line('item/started', inner, 't-sub')).toBe('[Codex started sub-agent counter/x]')
    expect(actorOf(conn, 't-unknown')).toBe('Sub-agent unnamed')
  })
})

describe('the agent that shows a sub-agent', () => {
  test('runs in the background, whatever the engine was to do; any other agent as it was asked to', async () => {
    const { $, line, begin, spawned } = setUp()
    line('item/started', started)
    await begin()
    type Hook = (engine: EngineInterface, e: AgentSpawnInput, next: (e: AgentSpawnInput) => Promise<unknown>) => Promise<unknown>
    let spawn!: Hook
    register(((event: string, _filter: unknown, hook: Hook) => {
      if (event === 'agent.spawn') spawn = hook
      return { catch: () => undefined }
    }) as never, {} as never)
    const seen: AgentSpawnInput[] = []
    const next = async (e: AgentSpawnInput) => { seen.push(e); return { deny: 'test' } }
    const asked = { ...spawned[0], background: false } as AgentSpawnInput
    await spawn($, asked, next)
    await spawn($, { ...asked, prompt: 'Count.' }, next)
    expect(seen).toMatchObject([{ parentAgentId: 'root', background: true, prompt: SUB_TASK }, { background: false, prompt: 'Count.' }])
  })

  test('stopped, it ends its thread\'s turn and commands; Codex is told once none of its sub-agents is at work', async () => {
    const { $, conn, agent, line, begin } = setUp()
    const requests: Rpc[] = []
    Object.assign(conn, { child: 'test', sending: Promise.resolve(), nextId: 1 })
    Object.assign(conn.thread as object, { turnId: 'u0' })
    Object.assign($, { process: { send: async ({ text }: { text: string }) => requests.push(JSON.parse(text)) } })
    for (const id of ['t-sub', 't-two']) {
      line('item/started', { ...started, agentThreadId: id, agentPath: `/root/${id}` })
      await begin(id)
    }
    const stop = async (id: string): Promise<unknown[]> => {
      const one = conn.subs.get(id) as Sub
      await stopSub($, conn, one, Object.assign(newAgent(one.settings, undefined, undefined), { caller: 'root' }))
      return requests.splice(0).map(({ method, params }) => [method, params?.threadId])
    }
    expect(await stop('t-sub')).toEqual([['turn/interrupt', 't-sub'], ['thread/backgroundTerminals/clean', 't-sub']])
    expect(await stop('t-two')).toEqual([['turn/interrupt', 't-two'], ['thread/backgroundTerminals/clean', 't-two'], ['turn/steer', 't-root']])
    expect(agent.run?.events.map(text)).toEqual(['[Sub-agent t-sub was interrupted]', '[Sub-agent t-two was interrupted]'])
  })

  test("is started as the sub-agent's first turn begins, by the hooks of the one that started it, and shows its thread", async () => {
    const { $, conn, agent, spawned, line, begin } = setUp()
    line('item/started', started)
    await begin()
    expect(spawned).toHaveLength(1)
    expect(spawned[0]).toMatchObject({ description: 'counter', subagentType: 'subcodex:codex', parentAgentId: 'root' })
    expect(spawned[0]?.prompt.split('\n')[0]).toBe('@codex thread=t-sub')
    const sub = conn.subs.get('t-sub') as Sub
    await onSubThread($, conn, sub, at('item/completed', { item: { type: 'agentMessage', text: 'Counting.' } }), agent)
    await onSubThread($, conn, sub, at('turn/completed', { turn: { status: 'completed' } }), agent)
    expect(sub.run?.events).toEqual([{ t: 'text', text: 'Counting.' }, { t: 'done' }])
    expect(sub.turnId).toBeUndefined()
  })

  test("is started though the sub-agent's first turn begins before Codex names it; a thread it never names gets none", async () => {
    const { $, conn, agent, spawned } = setUp()
    const run = agent.run = await startTurn($, agent, 'root', ['Count.'], 'Count.')
    const turn = (threadId: string): Rpc => at('turn/started', { threadId, turn: { id: 'u1' } })
    for (const message of [turn('t-review'), turn('t-sub'), at('item/started', { threadId: 't-root', item: started }), at('item/completed', { threadId: 't-root', item: started })]) {
      await conn.route?.(message)
    }
    expect(run.events.map(text)).toEqual(['[Codex started sub-agent counter (gpt-6.1-terra, low)]'])
    expect(run.errands).toHaveLength(1)
    await run.errands[0]?.()
    expect(spawned.map(one => [one.description, one.parentAgentId])).toEqual([['counter', 'root']])
    expect(conn.subs.get('t-sub')).toMatchObject({ turnId: 'u1', run: { isOver: false } })
  })

  test('is woken for a later turn, with that turn to show', async () => {
    const { conn, spawned, sent, line, begin } = setUp()
    line('item/started', started)
    const child: Agent = { ...newAgent({ model: undefined, effort: undefined }, undefined, undefined), subName: 'counter', threadId: 't-sub' }
    agents.set('child', child)
    await begin()
    agents.delete('child')
    expect(spawned).toEqual([])
    expect(sent).toEqual([{ to: { agentId: 'child' }, text: 'Codex gave this sub-agent more to do.' }])
    expect(child.sub).toBe(conn.subs.get('t-sub'))
    expect(child.conn).toBe(conn)
  })

  test('is started by the one that started it, under it, though that one is itself only being started', async () => {
    const { $, conn, agent, spawned, line } = setUp()
    const turn = at('turn/started', { turn: { id: 'u1' } })
    line('item/started', started)
    await onSubThread($, conn, conn.subs.get('t-sub') as Sub, turn, agent)
    line('item/started', { ...started, agentThreadId: 't-deep', agentPath: '/root/counter/reader' }, 't-sub')
    await onSubThread($, conn, conn.subs.get('t-deep') as Sub, turn, agent)
    expect((agent.run as Run).errands).toHaveLength(1)
    agents.set('child', { ...newAgent({ model: undefined, effort: undefined }, undefined, undefined), threadId: 't-sub' })
    await Promise.all((conn.subs.get('t-sub')?.run as Run).errands.splice(0).map(errand => errand()))
    agents.delete('child')
    expect(spawned.map(one => [one.description, one.parentAgentId])).toEqual([['counter/reader', 'child']])
  })

  test('is not started where the one that started it has none', async () => {
    const { conn, spawned, line, begin } = setUp()
    line('item/started', { ...started, agentThreadId: 't-deep', agentPath: '/root/counter/reader' }, 't-sub')
    await begin('t-deep')
    expect(spawned).toEqual([])
    expect(conn.subs.get('t-deep')?.run).toBeUndefined()
  })

  test("where the engine refuses one, the sub-agent's tokens go to the agent that started it", async () => {
    const { conn, agent, line, begin } = setUp({ deny: 'Subagent nesting limit reached' })
    line('item/started', started)
    const used = { input: 5, cached: 0, cacheWrite: 0, output: 1 }
    conn.subs.get('t-sub')?.spent.push(used)
    await begin()
    expect(conn.subs.get('t-sub')).toMatchObject({ run: undefined, spent: [] })
    expect(agent.spent).toEqual([used])
  })
})

describe('a message to a sub-agent', () => {
  test('goes to the agent Codex itself runs in, however deep the sub-agent, and names it', async () => {
    const { $ } = setUp()
    const child = (subName: string, caller: string): Agent => ({ ...newAgent({ model: undefined, effort: undefined }, undefined, undefined), subName, caller })
    agents.set('one', child('one', 'root'))
    const sent = await forCodex($, child('one/two', 'one'), 'Say BANANA.')
    agents.delete('one')
    expect(sent).toEqual({ to: 'root', text: 'A message for your sub-agent one/two, which only you can pass on to it:\nSay BANANA.' })
  })
})

describe("whose a thread is", () => {
  test("a message of no thread is the agent's own: Codex 0.170 says null for one of the whole server", () => {
    const { conn } = setUp()
    for (const thread of [undefined, null, 't-root']) {
      expect(isOwnThread(conn, thread)).toBe(true)
      expect(actorOf(conn, thread)).toBe('Codex')
    }
    expect(isOwnThread(conn, 't-sub')).toBe(false)
  })
})
