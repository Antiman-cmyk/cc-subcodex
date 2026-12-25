import type { EngineInterface, TurnStepChunk, TurnStepInput } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { newRun } from '../../hooks/runs'
import { mirror, takeSpent } from '../../hooks/steps'
import type { Conn, Ev, Run, Tokens } from '../../hooks/types'

// One step of the agent's transcript, written from Codex's events.

const STEP = { turnId: 'turn-abcdefgh', index: 0, model: '<synthetic>', messageCount: 1, agentId: 'agent-1' } as TurnStepInput
/** A run with these events to show, and no more to come. */
const runOf = (events: Ev[]): Run => {
  const run = newRun({} as EngineInterface, {} as Conn)
  run.events.push(...events)
  run.isOver = true
  return run
}
type Say = (text: string) => AsyncGenerator<TurnStepChunk, boolean>
async function step(run: Run, commandTool: 'Bash' | 'PowerShell' = 'Bash', take?: () => Tokens | undefined, isDue?: () => boolean, say?: Say) {
  const chunks: TurnStepChunk[] = []
  const walk = mirror(STEP, run, commandTool, take, isDue, say)
  for (;;) {
    const next = await walk.next()
    if (next.done === true) return { chunks, result: next.value }
    chunks.push(next.value)
  }
}

describe('a step written from what Codex does', () => {
  test('text up to a command, then the command as a Bash call that waits for its output', async () => {
    const run = runOf([{ t: 'text', text: 'Running it.' }, { t: 'cmd', id: 'exec-1', command: 'echo hi' }, { t: 'text', text: 'never reached in this step' }])
    const { chunks, result } = await step(run)
    expect(chunks[0]).toEqual({ kind: 'text', index: 0, text: 'Running it.' })
    expect('ended' in result).toBe(false)
    if ('ended' in result) return
    expect(result.stopReason).toBe('tool_use')
    expect(result.toolUses).toEqual([{ name: 'Bash', input: { command: 'echo hi', description: 'Run echo hi' } }])
    // The row is remembered with what it shows, for the hook that answers it.
    expect([...run.rows.values()]).toEqual([{ t: 'cmd', id: 'exec-1', command: 'echo hi' }])
    // A step the mod wrote costs no Claude tokens, and says so.
    expect(result.usage).toEqual({ model: '<synthetic>', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  })

  test('on Windows, where the session has PowerShell, the command is a PowerShell call', async () => {
    const { result } = await step(runOf([{ t: 'cmd', id: 'exec-1', command: 'Get-Content notes.txt' }]), 'PowerShell')
    expect('ended' in result ? [] : result.toolUses).toEqual([{ name: 'PowerShell', input: { command: 'Get-Content notes.txt', description: 'Run Get-Content notes.txt' } }])
  })

  test("the end of a command whose row ended while it ran is a row of its own, answered with that end", async () => {
    const end: Ev = { t: 'cmd_done', id: 'exec-1', output: 'done\n', exitCode: 0 }
    const run = runOf([end])
    run.background.set('exec-1', 'make test')
    const { chunks, result } = await step(run)
    expect(chunks.filter(chunk => chunk.kind === 'text')).toEqual([])
    expect('ended' in result ? [] : result.toolUses).toEqual([{ name: 'Bash', input: { command: 'make test', description: "How Codex's command ended" } }])
    expect([...run.rows.values()]).toEqual([end])
    expect(run.background.size).toBe(0)
  })

  test('a command is described as Codex read it, where it could tell', async () => {
    const read = await step(runOf([{ t: 'cmd', id: 'exec-1', command: 'cat notes.txt', description: 'Read notes.txt' }]))
    expect('ended' in read.result ? undefined : read.result.toolUses[0]?.input).toEqual({ command: 'cat notes.txt', description: 'Read notes.txt' })
  })

  test("the closing message is the one Codex marked final: not what it said along the way, or a line of the mod's", async () => {
    const { result } = await step(
      runOf([
        { t: 'text', text: 'I will look.' },
        { t: 'text', text: '[Codex looked at the image red.png]', isAside: true },
        { t: 'text', text: 'It is red.', isClosing: true },
        { t: 'done' },
      ]),
    )
    expect('ended' in result && result.own).toBe('It is red.')
    expect('ended' in result && result.answer).toContain('I will look.')
    expect('ended' in result && result.answer).toContain('[Codex looked at the image red.png]')
  })

  test('two closing messages with a row between them are one in the step that ends the turn', async () => {
    const run = runOf([
      { t: 'text', text: 'It is red.', isClosing: true },
      { t: 'cmd', id: 'exec-9', command: 'wc -l notes.txt' },
      { t: 'text', text: 'And round.', isClosing: true },
      { t: 'done' },
    ])
    const first = await step(run)
    expect('ended' in first.result).toBe(false)
    const second = await step(run)
    expect('ended' in second.result && second.result.own).toBe('It is red.\n\nAnd round.')
    expect('ended' in second.result && second.result.answer).toBe('And round.')
  })

  test('where Codex marks no final message, the last message of its own is the closing one', async () => {
    const { result } = await step(runOf([{ t: 'text', text: 'First.' }, { t: 'text', text: 'Review comment: one finding.' }, { t: 'done' }]))
    expect('ended' in result && result.own).toBe('Review comment: one finding.')
  })

  test("the mod's own lines are paragraphs of their own, and no closing message", async () => {
    const { result } = await step(runOf([{ t: 'text', text: '[Codex compacted its own context]', isAside: true }, { t: 'text', text: '[Codex waited 2 s]', isAside: true }, { t: 'done' }]))
    expect('ended' in result && result.answer).toBe('[Codex compacted its own context]\n\n[Codex waited 2 s]')
    expect('ended' in result && result.own).toBe('')
  })

  test('a text with nothing behind it yet is shown at once, as a block before what follows', async () => {
    const shown: string[] = []
    const run = runOf([{ t: 'text', text: '[Codex waited 2 s]', isAside: true }, { t: 'text', text: 'First I look.' }])
    const { chunks, result } = await step(run, 'Bash', undefined, undefined, async function* (text) {
      shown.push(text)
      run.events.push({ t: 'cmd', id: 'exec-1', command: 'ls' })
      return true
    })
    expect(shown).toEqual(['First I look.'])
    expect(chunks.map(chunk => ('index' in chunk ? [chunk.kind, chunk.index] : [chunk.kind]))).toEqual([['text', 0], ['tool', 2], ['input', 2], ['stop']])
    expect('ended' in result ? '' : result.answer).toBe('[Codex waited 2 s]\n\nFirst I look.')
  })

  test("the agent's last message is what the step itself writes, or a text shown at once since", async () => {
    const closing: Ev = { t: 'text', text: 'All done.', isClosing: true }
    const line: Ev = { t: 'text', text: '[Codex waited 2 s]', isAside: true }
    const lastOf = async (events: Ev[], then: Ev[] = []) => {
      const run = runOf(events)
      const { result } = await step(run, 'Bash', undefined, undefined, async function* () {
        run.events.push(...then.splice(0))
        return true
      })
      return 'ended' in result ? [result.last, result.own] : undefined
    }
    expect(await lastOf([line], [closing])).toEqual(['All done.', 'All done.'])
    expect(await lastOf([closing, line])).toEqual(['[Codex waited 2 s]', 'All done.'])
    expect(await lastOf([line, closing])).toEqual(['[Codex waited 2 s]\n\nAll done.', 'All done.'])
    expect(await lastOf([{ t: 'text', text: 'Only this.' }])).toEqual(['Only this.', 'Only this.'])
  })

  test('where that cannot be done, and for the closing message, the text is in the step itself', async () => {
    const asked: string[] = []
    const { chunks } = await step(runOf([{ t: 'text', text: 'First I look.' }]), 'Bash', undefined, undefined, async function* (text) {
      asked.push(text)
      return false
    })
    expect(chunks).toEqual([{ kind: 'text', index: 0, text: 'First I look.' }])
    const last = await step(runOf([{ t: 'text', text: 'All done.', isClosing: true }]), 'Bash', undefined, undefined, async function* (text) {
      asked.push(text)
      return true
    })
    expect(last.chunks).toEqual([{ kind: 'text', index: 0, text: 'All done.' }])
    expect(asked).toEqual(['First I look.'])
  })

  test("something Codex asks of the session is a row of the mod's own tool, remembered with the request to answer", async () => {
    const asked: Ev = { t: 'ctool', rpc: 7, name: 'message_parent', args: { message: 'halfway there' } }
    const run = runOf([asked])
    const { result } = await step(run)
    expect('ended' in result).toBe(false)
    if ('ended' in result) return
    expect(result.toolUses[0]?.name).toBe('mcp__subcodex__claude_tool')
    expect(result.toolUses[0]?.input).toEqual({ name: 'message_parent', arguments: { message: 'halfway there' } })
    expect([...run.rows.values()]).toEqual([asked])
  })
})

describe("the tokens of Codex's requests", () => {
  const spent = (input: number, output: number): Tokens => ({ input, cached: 30, cacheWrite: 10, output })

  test('a row reports them, under the agent\'s model, with the cached parts apart from the input', async () => {
    const { result } = await step(runOf([{ t: 'cmd', id: 'c1', command: 'ls' }]), 'Bash', () => spent(100, 7))
    expect(!('ended' in result) && result.usage).toEqual({
      model: '<synthetic>',
      input_tokens: 60,
      output_tokens: 7,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 10,
    })
  })

  test('a row with none to report has zero tokens', async () => {
    const { result } = await step(runOf([{ t: 'cmd', id: 'c1', command: 'ls' }]), 'Bash', () => undefined)
    expect(!('ended' in result) && result.usage).toEqual({ model: '<synthetic>', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  })

  test('all that no row has reported goes to the next, summed', () => {
    const pending = [spent(100, 1), spent(200, 2)]
    expect(takeSpent(pending)).toEqual({ input: 300, cached: 60, cacheWrite: 20, output: 3 })
    expect(pending).toEqual([])
    expect(takeSpent(pending)).toBe(undefined)
  })

  test('with a limit, the oldest that fit in it go to the next row, and a larger one alone', () => {
    const pending = [spent(100, 1), spent(150, 2), spent(400, 3), spent(50, 4)]
    expect(takeSpent(pending, 250)?.input).toBe(250)
    expect(takeSpent(pending, 250)?.input).toBe(400)
    expect(takeSpent(pending, 250)?.input).toBe(50)
    expect(pending).toEqual([])
  })

  test("while more is due, Codex's closing message waits: the step ends before it in a checkpoint", async () => {
    const run = runOf([{ t: 'text', text: '[Sub-agent counter finished]', isAside: true }, { t: 'text', text: 'All done.', isClosing: true }])
    const pending = [spent(100, 1), spent(100, 1)]
    const take = () => takeSpent(pending, 100)
    const isDue = () => pending.length > 0
    const first = (await step(run, 'Bash', take, isDue)).result
    expect(first).toMatchObject({ answer: '[Sub-agent counter finished]', toolUses: [{ name: 'mcp__subcodex__checkpoint', input: {} }] })
    expect(first).toMatchObject({ usage: { input_tokens: 60 } })
    expect((await step(run, 'Bash', take, isDue)).result).toMatchObject({ answer: '', toolUses: [{ name: 'mcp__subcodex__checkpoint' }] })
    const last = (await step(run, 'Bash', take, isDue)).result
    expect('ended' in last && last.answer).toBe('All done.')
    expect(pending).toEqual([])
  })
})
