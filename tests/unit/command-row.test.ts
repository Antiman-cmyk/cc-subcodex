import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { agents, newAgent } from '../../hooks/agents'
import { QUIET_MS, STILL_RUNNING_MS } from '../../hooks/config'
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
  const kept = { value: undefined as unknown, version: 0 }
  const $ = {
    state: { get: async () => ({ ...kept }), set: async (_: unknown, value: unknown) => ({ isSet: true, version: Object.assign(kept, { value, version: kept.version + 1 }).version }) },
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
    taken: 0,
    waiters: [],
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

test('what a command wrote before its row was there is in the row', async () => {
  const { run, answer } = await setUp()
  await run.push({ t: 'cmd_output', id: 'a', text: 'first\n' })
  run.rows.set('toolu_a', { t: 'cmd', id: 'a', command: 'make a' })
  run.mail.abort()
  expect((await answer('a')) as unknown).toMatchObject({ result: { stdout: 'first\n' } })
})

test('the command of a row that shows an end is kept until the row is answered', async () => {
  const { run, answer } = await setUp('a')
  run.background.set('a', 'make a')
  run.rows.set('toolu_a', { t: 'cmd_done', id: 'a', output: 'made', exitCode: 0 })
  expect(await answer('a')).toEqual({ result: { stdout: 'made', stderr: '', interrupted: false } })
  expect(run.background.size).toBe(0)
})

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
    { t: 'text', text: 'It is made.', isClosing: true },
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

test('a command keeps its row while Codex only looks at it again, and gives it up at once for a message to the agent', async () => {
  const { run, say, answer } = await setUp('a')
  let isAnswered = false
  const answered = answer('a').finally(() => (isAnswered = true))
  say({ t: 'responding' })
  say({ t: 'responding' })
  for (let turns = 0; turns < 50; turns++) await Promise.resolve()
  expect(run.responses).toBe(2)
  expect(isAnswered).toBe(false)
  run.mail.abort()
  expect(await answered).toEqual(running(': a message came for Codex'))
  // The engine hands the message over (`hear`). What Codex says next is the next step's.
  run.mail = new AbortController()
  const pulled = run.pull()
  say({ t: 'text', text: 'Noted.' })
  expect(await pulled).toEqual({ t: 'text', text: 'Noted.' })
})

test('a command that runs on with nothing else to show gets a row again, which shows its end', async () => {
  const { run, say, timers, answer } = await setUp('a')
  run.rows.clear()
  run.background.set('a', 'make a')
  const pulled = run.pull()
  const quiet = timers.find(timer => timer.ms === QUIET_MS)
  quiet?.fn()
  const row = await pulled
  expect(row).toEqual({ t: 'cmd', id: 'a', command: 'make a', description: 'Wait for make a' })
  expect(quiet?.isCancelled).toBe(true)
  expect(run.background.size).toBe(0)
  run.rows.set('toolu_a', row)
  const answered = answer('a')
  say({ t: 'cmd_done', id: 'a', output: 'made\n', exitCode: 0 })
  expect(await answered).toEqual({ result: { stdout: 'made\n', stderr: '', interrupted: false } })
  expect(run.events).toEqual([])
})

test('a command still running when Codex asks the agent for something to do is answered as running, and makes way for it', async () => {
  const { say, answer } = await setUp('a')
  const answered = answer('a')
  say({ t: 'ctool', rpc: 7, name: 'mcp__easel__chart', args: { title: 'Halfway' } })
  expect(await answered).toEqual(running(': Codex went on with other work while it runs'))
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
