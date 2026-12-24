import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { agents, newAgent } from '../../hooks/agents'
import { STILL_RUNNING_MS } from '../../hooks/config'
import { commandAnswer } from '../../hooks/register'
import { newRun } from '../../hooks/runs'
import type { Conn, Ev, Rpc } from '../../hooks/types'

// The command rows of a Codex agent, while Codex's commands run.

/**
 * A Codex agent with a row for each of `commands`, all running. The test is
 * its server (`say`: one message, with the events it brings) and its clock.
 */
async function setUp(...commands: string[]) {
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
  const pieces: string[] = []
  let read = (): void => undefined
  const conn = {
    next: async () => {
      if (pieces.length === 0) await new Promise<void>(resolve => (read = resolve))
      return pieces.shift()
    },
    partial: '',
    held: [],
    waiting: new Map(),
    shownOnce: new Set(),
    route: async (message: Rpc) => {
      for (const ev of message.params?.events as Ev[]) await run.push(ev)
    },
  } as unknown as Conn
  const run = newRun($, conn)
  const say = (...events: Ev[]): void => {
    pieces.push(`${JSON.stringify({ method: 'said', params: { events } })}\n`)
    read()
  }
  agents.set('agent-long', { ...newAgent({ model: undefined, effort: undefined }, 'default', undefined), run })
  say(...commands.map((id): Ev => ({ t: 'cmd', id, command: `make ${id}` })))
  for (const id of commands) run.rows.set(`toolu_${id}`, await run.pull())
  const answer = (id: string) => commandAnswer($, { agentId: 'agent-long', tool_use_id: `toolu_${id}` }, new AbortController().signal)
  return { run, say, timers, answer }
}

const running = (why: string) => ({ result: { stdout: '', stderr: `Still running${why}. A later row shows how it ended.`, interrupted: false } })

test('a command that ends is answered with its output, and its exit code where it failed', async () => {
  const { run, say, answer } = await setUp('a', 'b')
  const first = answer('a')
  say({ t: 'cmd_done', id: 'b', output: 'no\n', exitCode: 2 })
  say({ t: 'cmd_done', id: 'a', output: 'x'.repeat(9_000), exitCode: 0 })
  expect(await first).toEqual({
    result: { stdout: `${'x'.repeat(2_000)}\n[... 1000 characters left out here, which Codex has ...]\n${'x'.repeat(6_000)}`, stderr: '', interrupted: false },
  })
  // The other command, run beside it, ended while the first row waited.
  expect(await answer('b')).toEqual({ result: { stdout: 'no\n', stderr: 'Exit code 2', interrupted: false } })
  expect(run.rows.size).toBe(0)
  expect(run.events).toEqual([])
})

test('a command still running after 19 minutes is answered as running; what Codex does next is shown whole, in order', async () => {
  const { run, say, timers, answer } = await setUp('a')
  const answered = answer('a')
  await Promise.resolve()
  expect(timers.map(timer => timer.ms)).toEqual([STILL_RUNNING_MS])
  timers[0]?.fn()
  expect(await answered).toEqual(running(' after 19 minutes; Codex goes on with it'))
  expect(run.rows.has('toolu_a')).toBe(false)
  expect([...run.background]).toEqual([['a', 'make a']])
  expect(run.isOver).toBe(false)
  expect(timers[0]?.isCancelled).toBe(true)
  // The read the row had begun goes on after it: what it brings is the next step's.
  const next: Ev[] = [
    { t: 'cmd_done', id: 'a', output: 'made\n', exitCode: 0 },
    { t: 'text', text: 'It is made.', id: 'm2', isClosing: true },
    { t: 'done' },
  ]
  const pulled = run.pull()
  for (const ev of next) say(ev)
  expect([await pulled, await run.pull(), await run.pull()]).toEqual(next)
})

test("a command still running when Codex's model answers again is answered as running; what came is kept", async () => {
  const { run, say, timers, answer } = await setUp('a')
  const answered = answer('a')
  say({ t: 'text', text: '[a line]', isAside: true })
  say({ t: 'responding' })
  expect(await answered).toEqual(running(': Codex went on with other work while it runs'))
  // The next step draws the line; the response's start draws nothing.
  expect(run.events).toEqual([{ t: 'text', text: '[a line]', isAside: true }])
  expect([...run.background]).toEqual([['a', 'make a']])
  expect(timers[0]?.isCancelled).toBe(true)
})

test('a command still running when Codex asks the agent for something to do is answered as running, and makes way for it', async () => {
  const { say, answer } = await setUp('a', 'b')
  const first = answer('a')
  say({ t: 'responding' })
  expect(await first).toEqual(running(': Codex went on with other work while it runs'))
  const second = answer('b')
  say({ t: 'ctool', rpc: 7, name: 'message_parent', args: { message: 'halfway' } })
  expect(await second).toEqual(running(': Codex went on with other work while it runs'))
})

test("a command whose turn ends first, and a call that mirrors no command, are answered so", async () => {
  const { say, answer } = await setUp('a')
  const answered = answer('a')
  say({ t: 'done' })
  expect(await answered).toEqual({ result: { stdout: '', stderr: 'Codex ended before this command reported its output.', interrupted: true } })
  const refused = { deny: 'subcodex: this call mirrors no Codex command.' }
  expect(await answer('a')).toEqual(refused)
  // Nor is a row whose agent the mod does not know, as after a reload, passed on to run.
  expect(await commandAnswer({} as EngineInterface, { agentId: 'unknown', tool_use_id: 'toolu_a' }, new AbortController().signal)).toEqual(refused)
})
