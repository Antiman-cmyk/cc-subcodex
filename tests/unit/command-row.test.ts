import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { agents, newAgent } from '../../hooks/agents'
import { STILL_RUNNING_MS } from '../../hooks/config'
import { commandAnswer } from '../../hooks/register'
import type { Ev, Run } from '../../hooks/types'

// A command row of a Codex agent, while Codex's command runs.

/** A Codex agent whose run gives `events`, then nothing more; and a clock whose waits the test fires. */
function setUp(events: Ev[]) {
  const timers: { ms: number; fn: () => void; isCancelled: boolean }[] = []
  const $ = {
    clock: {
      after: (ms: number, fn: () => void) => {
        const timer = { ms, fn, isCancelled: false }
        timers.push(timer)
        return { cancel: () => (timer.isCancelled = true) }
      },
    },
  } as unknown as EngineInterface
  const agent = newAgent({ model: undefined, effort: undefined }, 'default', undefined)
  let isEnded = false
  const run = {
    pull: () => (events.length > 0 ? Promise.resolve(events.shift()) : new Promise(() => undefined)),
    end: () => {
      isEnded = true
    },
    buffered: [],
    tools: new Map([['toolu_row', 'exec-1']]),
    background: new Map(),
  } as unknown as Run
  agent.run = run
  agents.set('agent-long', agent)
  const answered = commandAnswer(
    $,
    { agentId: 'agent-long', tool_use_id: 'toolu_row', command: 'make test' },
    new AbortController().signal,
  )
  return { run, timers, answered, isEnded: () => isEnded }
}

test('a command still running after 19 minutes is answered as running, and the run goes on', async () => {
  const { run, timers, answered, isEnded } = setUp([])
  await Promise.resolve()
  expect(timers.map(timer => timer.ms)).toEqual([STILL_RUNNING_MS])
  timers[0]?.fn()
  expect(await answered).toEqual({
    result: {
      stdout: '',
      stderr: 'Still running after 19 minutes; Codex goes on with it. A later row shows how it ended.',
      interrupted: false,
    },
  })
  expect(run.tools.has('toolu_row')).toBe(false)
  expect([...run.background]).toEqual([['exec-1', 'make test']])
  expect(isEnded()).toBe(false)
  expect(timers[0]?.isCancelled).toBe(true)
  agents.delete('agent-long')
})

test("a command still running when Codex's model answers again is answered as running; what came is kept", async () => {
  const { run, timers, answered } = setUp([
    { t: 'text', text: '[a line]', isAside: true },
    { t: 'responding' },
    { t: 'text', text: 'Still waiting for the build.', id: 'm2' },
  ])
  expect(await answered).toEqual({
    result: {
      stdout: '',
      stderr: 'Still running: Codex went on with other work while it runs. A later row shows how it ended.',
      interrupted: false,
    },
  })
  // The next step draws what was read past: the line, and the response's start, which draws nothing.
  expect(run.buffered).toEqual([{ t: 'text', text: '[a line]', isAside: true }, { t: 'responding' }])
  expect(run.tools.has('toolu_row')).toBe(false)
  expect([...run.background]).toEqual([['exec-1', 'make test']])
  expect(timers[0]?.isCancelled).toBe(true)
  agents.delete('agent-long')
})
