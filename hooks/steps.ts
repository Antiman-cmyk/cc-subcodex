import type { EngineInterface, StreamNext, TurnStepChunk, TurnStepInput, TurnStepResult } from 'claude-code'

import { untaken } from './agents'
import { MESSAGE } from './bridge'
import { CALL_PREFIX, CHECKPOINT, CLAUDE_TOOL, ENDED_LATER, ROW_TOKENS } from './config'
import { editCall } from './edits'
import { titleOf } from './events'
import { trace } from './log'
import { LOCAL_MODEL, NO_REPORT, channel, mockRequests, type MockRequest } from './model-mock'
import { unfinished } from './threads'
import { failedRun, hookSaid, promptFor, startTurn } from './turn'
import type { Agent, Ev, Run, Tokens } from './types'

/** The start of the id of every row the mod writes for an agent. */
export const rowPrefix = (agentId: string | undefined): string => `${CALL_PREFIX}${String(agentId).slice(-6)}_`

/** A tool-call id for a row the mod writes, unique in the agent's conversation. */
export const callId = (e: TurnStepInput, what: string): string =>
  `${rowPrefix(e.agentId)}${e.turnId.slice(-8)}_${e.index}_${what}`.replace(/[^a-zA-Z0-9_-]/g, '')

/**
 * The usage of a step the mod wrote: the tokens of Codex's requests it
 * reports, the cached parts apart from the input as Claude counts them; else
 * zero. The agent's model (`codexModel`) names whose they are.
 */
function usageOf(e: TurnStepInput, spent: Tokens | undefined): NonNullable<TurnStepResult['usage']> {
  return {
    model: e.model,
    input_tokens: spent === undefined ? 0 : Math.max(0, spent.input - spent.cached - spent.cacheWrite),
    output_tokens: spent?.output ?? 0,
    cache_read_input_tokens: spent?.cached ?? 0,
    cache_creation_input_tokens: spent?.cacheWrite ?? 0,
  }
}

/**
 * Takes the tokens of Codex's requests that no row has reported, summed, for
 * the next row: the oldest first, at least one, and no more than fit in
 * `limit` prompt tokens together.
 */
export function takeSpent(pending: Tokens[], limit = Number.POSITIVE_INFINITY): Tokens | undefined {
  let count = 0
  let prompt = 0
  for (const one of pending) {
    if (count > 0 && prompt + one.input > limit) break
    prompt += one.input
    count++
  }
  const taken = pending.splice(0, count)
  if (taken.length === 0) return undefined
  const sum = (key: keyof Tokens): number => taken.reduce((all, one) => all + one[key], 0)
  return { input: sum('input'), cached: sum('cached'), cacheWrite: sum('cacheWrite'), output: sum('output') }
}

/** One step that ends in a single tool call. */
export function* toolStep(
  e: TurnStepInput,
  block: number,
  id: string,
  name: string,
  input: Record<string, unknown>,
  answer: string,
  spent?: Tokens,
): Generator<TurnStepChunk, TurnStepResult> {
  const usage = usageOf(e, spent)
  yield { kind: 'tool', index: block, id, name }
  yield { kind: 'input', index: block, json: JSON.stringify(input) }
  yield { kind: 'stop', stopReason: 'tool_use', usage }
  return {
    turnId: e.turnId,
    index: e.index,
    answer,
    toolUses: [{ name, input }],
    stopReason: 'tool_use',
    usage,
  }
}

/** One step that ends the agent's turn with what it has said. */
export function* lastStep(
  e: TurnStepInput,
  answer: string,
  spent?: Tokens,
): Generator<TurnStepChunk, TurnStepResult> {
  const usage = usageOf(e, spent)
  yield { kind: 'stop', stopReason: 'end_turn', usage }
  return {
    turnId: e.turnId,
    index: e.index,
    answer,
    toolUses: [],
    stopReason: 'end_turn',
    usage,
  }
}

/**
 * A Codex turn that ended inside a step: the next block, all the step's text,
 * and Codex's closing message (`own`): its final answer, else its last message.
 */
export type Ended = { ended: true; block: number; answer: string; own: string }

/**
 * Writes one step of the agent's transcript from Codex's events, up to the
 * first row (a command, an edit, a tool of the session's). Returns that step, or
 * `Ended` where Codex's turn ended first. A command is a row of `commandTool`;
 * `take` gives the tokens of Codex's requests the step reports. While `isDue`,
 * Codex's closing message waits: the step ends before it in a checkpoint.
 * `say` shows a text at once, or answers false: what the mod writes itself, the
 * engine shows only when the step ends, with the next row.
 */
export async function* mirror(
  e: TurnStepInput,
  run: Run,
  commandTool: 'Bash' | 'PowerShell' = 'Bash',
  take: () => Tokens | undefined = () => undefined,
  isDue: () => boolean = () => false,
  say: (text: string) => AsyncGenerator<TurnStepChunk, boolean> = async function* () { return false },
): AsyncGenerator<TurnStepChunk, TurnStepResult | Ended> {
  let block = 0
  let open = false
  let answer = ''
  const said = run.said
  /** The block after what this step has said. */
  const nextBlock = (): number => (open ? block + 1 : block)
  /** The step's end in a row that shows `ev`, for the hook that answers it. */
  const row = (ev: Ev, what: string, name: string, input: Record<string, unknown>) => {
    const id = callId(e, what)
    run.rows.set(id, ev)
    return toolStep(e, nextBlock(), id, name, input, answer, take())
  }

  for (;;) {
    const ev = await run.pull()
    if (ev.t === 'text') {
      if (ev.isClosing === true && said.closing === '' && isDue()) {
        run.events.unshift(ev)
        return yield* toolStep(e, nextBlock(), callId(e, 'checkpoint'), CHECKPOINT, {}, answer, take())
      }
      const added = (before: string): string => (before === '' ? ev.text : `\n\n${ev.text}`)
      if (ev.isAside !== true) said.last = ev.text
      if (ev.isClosing === true) said.closing += added(said.closing)
      answer += added(answer)
      // What comes next may be minutes away: this is shown now, as a message of its own.
      if (ev.isClosing !== true && run.events.length === 0 && (yield* say(ev.text))) {
        block = nextBlock() + 1
        open = false
      } else {
        yield { kind: 'text', index: block, text: open ? `\n\n${ev.text}` : ev.text }
        open = true
      }
    }
    if (ev.t === 'cmd') {
      return yield* row(ev, ev.id, commandTool, { command: ev.command, description: ev.description ?? titleOf(ev.command) })
    }
    if (ev.t === 'cmd_done') {
      // A command whose row ended while it ran: its end is a row of its own.
      const command = run.background.get(ev.id) ?? ''
      run.background.delete(ev.id)
      return yield* row(ev, `${ev.id}_end`, commandTool, { command, description: ENDED_LATER })
    }
    if (ev.t === 'edit') {
      const { name, input } = editCall(ev)
      return yield* row(ev, ev.id, name, input)
    }
    if (ev.t === 'ctool') return yield* row(ev, `c_${String(ev.rpc)}`, CLAUDE_TOOL, { name: ev.name, arguments: ev.args })
    if (ev.t === 'done') {
      return { ended: true, block: nextBlock(), answer, own: said.closing !== '' ? said.closing : said.last }
    }
  }
}

/** A message of Codex's to the agent's caller, as the native tool takes it. */
export const messageFor = (agent: Agent, message: string): Agent['message'] => ({ to: agent.caller ?? 'main', summary: 'Message from Codex', message })

/** The message Codex was sending as the mod was reloaded: the last call in the agent's transcript asks for it, and none sends it. */
export async function unsentMessage($: EngineInterface, agentId: string, agent: Agent): Promise<Agent['message']> {
  const rows = await $.session.messages({ agentId }).catch(() => undefined)
  const last = Array.isArray(rows) ? rows.flatMap(row => row.toolUses).findLast(use => use.tool !== CHECKPOINT) : undefined
  const asked = last?.input as { name?: string; arguments?: { message?: string } } | undefined
  const message = last?.tool === CLAUDE_TOOL && asked?.name === MESSAGE ? asked.arguments?.message?.trim() : undefined
  return message === undefined || message === '' ? undefined : messageFor(agent, message)
}

/** The error text of the agent's latest tool result, where it is one. */
async function lastError($: EngineInterface, agentId: string): Promise<string | undefined> {
  const rows = await $.session.messages({ agentId }).catch(() => undefined)
  return Array.isArray(rows) ? rows.at(-1)?.toolResults?.find(result => result.isError)?.text : undefined
}

/**
 * One step of a Codex agent, written by the mod: its Codex turn as far as the
 * next row, or what follows that turn (`agent.after`). A step the engine must
 * make itself goes to `next` as a local protocol request (model-mock.ts).
 */
export async function* agentStep(
  $: EngineInterface,
  e: TurnStepInput,
  next: StreamNext<'turn.step'>,
  agentId: string,
  agent: Agent,
  commandTool: 'Bash' | 'PowerShell',
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const short = agentId.slice(-6)
  // The tokens of Codex's requests that this step reports: a row's worth, or
  // on the last row of Codex's turn all that is left.
  const take = () => takeSpent(agent.spent, ROW_TOKENS)
  const takeAll = () => takeSpent(agent.spent)
  // More is unreported than the turn's last row can take beside Codex's closing request.
  const isDue = () => agent.spent.length > 0 && agent.spent.reduce((sum, one) => sum + one.input, (agent.sub ?? agent.conn?.thread)?.contextTokens ?? 0) > ROW_TOKENS
  const mockStep = async function* (request: MockRequest) {
    mockRequests.set(agentId, request)
    try { return yield* next({ ...e, model: LOCAL_MODEL, effort: 'low' }) }
    finally { mockRequests.delete(agentId) }
  }

  if (agent.run === undefined) {
    // A message came while Codex could not take it: Codex goes on with it first.
    if (agent.after === 'deliver' && untaken(agent).length > 0) agent.after = 'late'
    if (agent.after === 'deliver') {
      // Rows of their own take what is left: the hand-back's row reports nothing.
      if (agent.spent.length > 0) return yield* toolStep(e, 0, callId(e, 'checkpoint'), CHECKPOINT, {}, '', take())
      agent.after = 'delivered'
      return yield* mockStep({ kind: 'call', name: 'SubagentHandback', input: { message: agent.turnReport || NO_REPORT } })
    }
    if (agent.after === 'delivered') {
      // The closing call did not end the turn: it was refused.
      agent.after = undefined
      const why = await lastError($, agentId)
      return yield* mockStep({
        kind: 'error',
        message: `subcodex: Codex's result could not be handed back${why === undefined ? '.' : `: ${why}`}`,
      })
    }
    // This copy of the mod did not hear the turn begin: it was loaded in the middle of it.
    const isCutOff = agent.turnId !== e.turnId && agent.threadId !== undefined
    if (isCutOff) agent.message = await unsentMessage($, agentId, agent)
    agent.turnId = e.turnId
    const why = agent.after
    agent.after = undefined
    if (agent.subName !== undefined) {
      // Where no turn of the sub-agent's has begun, the mod was reloaded, and the server it ran on is gone, or a message woke the agent (`hear`).
      const text = agent.sub === undefined ? unfinished(agent.subName).text : 'Passed on to Codex, which alone gives its sub-agents work.'
      agent.run = agent.sub?.run?.hasBegun === false ? agent.sub.run : failedRun($, text)
    } else {
      // Codex is given the hook's output; else the messages it has not taken in.
      const pending = why === 'hook' ? [] : why === 'late' ? agent.unsent : untaken(agent)
      if (why === undefined && !isCutOff && pending.length === 0) {
        // The engine asks for more in a turn whose result has been given.
        return yield* mockStep({ kind: 'error', message: 'subcodex: this turn of the Codex agent is over, and it has nothing more to say.' })
      }
      agent.turns++
      trace(
        $,
        `agent ${short}: Codex turn ${agent.turns}${why === undefined ? '' : ` (${why})`}, settings ${JSON.stringify(agent.settings)}, thread ${agent.threadId}`,
      )
      agent.run = await startTurn($, agent, agentId, pending, why === 'hook' ? hookSaid(agent.hookOutput) : promptFor(pending, isCutOff))
    }
  }
  const run = agent.run
  next.signal.addEventListener('abort', run.stop, { once: true })

  if (agent.message !== undefined) {
    const input = agent.message
    agent.message = undefined
    // Auto mode needs a model response for the call; elsewhere the mod writes it.
    if (agent.mode === 'auto') return yield* mockStep({ kind: 'call', name: 'SendMessage', input })
    return yield* toolStep(e, 0, callId(e, 'message'), 'SendMessage', input, '', take())
  }

  // A text as a response of the engine's own, up to the end of its one block, when the engine shows it. The response
  // is read to its end: of one cut short the engine would guess the tokens, and count them as Claude's.
  const say = async function* (text: string): AsyncGenerator<TurnStepChunk, boolean> {
    if (!channel.isOpen || text.trim() === '') return false
    let isSaid = false
    let isOver = false
    for await (const chunk of mockStep({ kind: 'say', text, model: e.model })) {
      // A call is the answer of a copy of the mod that has replaced this one.
      isOver ||= chunk.kind === 'tool'
      if (!isOver) yield chunk
      if (chunk.kind === 'text') isSaid = true
      else if (isSaid) isOver = true
    }
    if (!isSaid && !next.signal.aborted) channel.isOpen = false
    return isSaid
  }
  const shown = yield* mirror(e, run, commandTool, take, isDue, say)
  if (!('ended' in shown)) return shown

  // The Codex turn is over.
  agent.run = undefined
  agent.turnReport = shown.own.trim()
  trace($, `agent ${short}: Codex turn ${agent.turns} done`)
  if (next.signal.aborted) return yield* lastStep(e, shown.answer, takeAll())
  // The mod was reloaded: the step ends in a row, and the new copy, asked for the next step, has Codex go on.
  if (run.isCut) return yield* toolStep(e, shown.block, callId(e, 'checkpoint'), CHECKPOINT, {}, shown.answer, take())
  // Messages sent during the turn that Codex did not take: it goes on with them. In auto mode its result is handed back.
  agent.after = untaken(agent).length > 0 ? 'late' : agent.mode === 'auto' ? 'deliver' : undefined
  // The streamed work stays in this step; what follows takes the next.
  if (agent.after !== undefined) {
    return yield* toolStep(e, shown.block, callId(e, 'checkpoint'), CHECKPOINT, { turn: agent.turns }, shown.answer, take())
  }
  if (agent.turnReport !== '') return yield* lastStep(e, shown.answer, takeAll())
  yield { kind: 'text', index: shown.block, text: NO_REPORT }
  return yield* lastStep(e, shown.answer === '' ? NO_REPORT : `${shown.answer}\n\n${NO_REPORT}`, takeAll())
}
