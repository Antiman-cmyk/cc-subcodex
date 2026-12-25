import type { EngineInterface, StreamNext, TurnStepChunk, TurnStepInput, TurnStepResult } from 'claude-code'

import { merged, saidTo, untaken } from './agents'
import { REMIND, toolAnswer } from './bridge'
import { CALL_PREFIX, CHECKPOINT, CLAUDE_TOOL, ENDED_LATER, MORE_WORK, ROW_TOKENS, SUB_TASK } from './config'
import { editCall } from './edits'
import { titleOf } from './events'
import { trace } from './log'
import { LOCAL_MODEL, NO_REPORT, NO_RESULT, channel, mockRequests, type MockRequest } from './model-mock'
import { forCodex, unfinished } from './threads'
import { failedRun, hookSaid, promptFor, startTurn } from './turn'
import type { Agent, Ev, Relay, Run, Tokens } from './types'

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
 * the agent's last message (`last`), and Codex's closing message (`own`): its
 * final answer, else its last message.
 */
export type Ended = { ended: true; block: number; answer: string; last: string; own: string }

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
  let open: 'text' | 'thinking' | undefined
  let answer = ''
  /** What the step itself writes, and the agent's last message so far: that, or a text `say` has shown since. */
  let written = ''
  let last = ''
  const said = run.said
  const enter = (kind: 'text' | 'thinking'): void => {
    if (open !== undefined && open !== kind) block++
    open = kind
  }
  /** The block after what this step has said. */
  const nextBlock = (): number => (open === undefined ? block : block + 1)
  /** The step's end in a row that shows `ev`, for the hook that answers it. */
  const row = (ev: Ev, what: string, name: string, input: Record<string, unknown>) => {
    const id = callId(e, what)
    run.rows.set(id, ev)
    return toolStep(e, nextBlock(), id, name, input, answer, take())
  }

  for (;;) {
    const ev = await run.pull()
    if (ev.t === 'thinking') {
      enter('thinking')
      yield { kind: 'thinking', index: block, text: ev.text }
    }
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
        open = undefined
        last = ev.text
      } else {
        const text = open === 'text' ? `\n\n${ev.text}` : ev.text
        written += added(written)
        last = written
        enter('text')
        yield { kind: 'text', index: block, text }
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
      return { ended: true, block: nextBlock(), answer, last, own: said.closing !== '' ? said.closing : said.last }
    }
  }
}

/** Settles a native submission once, including a denial or validation error: Codex is told how it went. */
export async function settle(
  $: EngineInterface,
  agent: Agent,
  relay: Relay,
  isLetThrough: boolean,
  why: string,
): Promise<void> {
  agent.relay = undefined
  if (relay.tool === 'StructuredOutput' && isLetThrough) agent.hasResult = true
  trace($, `${relay.tool}: ${isLetThrough ? 'let through' : `not let through (${why})`}`)
  const told = {
    SendMessage: isLetThrough ? 'Sent. Keep working: a reply, if any, arrives as a new user message.' : `Not sent: ${why}`,
    StructuredOutput: isLetThrough
      ? 'The workflow result was accepted.'
      : `The Claude Code session refused this result: ${why}\n\nAddress that, then submit the workflow result again.`,
  }[relay.tool]
  await agent.run?.reply(relay.rpc, toolAnswer(told, isLetThrough))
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
  const unreported = () => agent.spent.reduce((sum, one) => sum + one.input, 0)
  // More is unreported than the turn's last row can take beside Codex's closing request.
  const isDue = () => agent.spent.length > 0 && unreported() + ((agent.sub ?? agent.conn?.thread)?.contextTokens ?? 0) > ROW_TOKENS
  const mockStep = async function* (request: MockRequest) {
    mockRequests.set(agentId, request)
    try { return yield* next({ ...e, model: LOCAL_MODEL, effort: 'low' }) }
    finally { mockRequests.delete(agentId) }
  }
  // Workflow schemas are on the model request, not on agent.spawn.
  // Read the native StructuredOutput schema locally before Codex starts.
  if (agent.isWorkflow && !agent.isPrepared) return yield* mockStep({ kind: 'prepare' })

  if (agent.run === undefined) {
    if (agent.after === 'echo' || agent.after === 'deliver') {
      // A message came while Codex could not take it: Codex goes on with it first.
      if (untaken(agent).length > 0) agent.after = 'late'
      // Rows of their own take what is left before Codex's closing message is given.
      else if (agent.spent.length > 0) return yield* toolStep(e, 0, callId(e, 'checkpoint'), CHECKPOINT, {}, '', take())
    }
    if (agent.after === 'echo') {
      // Codex's closing message alone, as the agent's last words: its result.
      agent.after = undefined
      const words = agent.turnReport !== '' || agent.hasResult ? agent.turnReport : NO_REPORT
      if (words !== '') yield { kind: 'text', index: 0, text: words }
      return yield* lastStep(e, words, takeAll())
    }
    if (agent.after === 'deliver') {
      agent.after = 'delivered'
      return yield* mockStep(
        agent.outputSchema !== undefined
          ? { kind: 'error', message: NO_RESULT }
          : { kind: 'call', name: 'SubagentHandback', input: { message: agent.turnReport || NO_REPORT } },
      )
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
    const isSameTurn = agent.turnId === e.turnId
    if (!isSameTurn) {
      agent.turnId = e.turnId
      agent.hasResult = false
      agent.isReminded = false
      agent.after = undefined
    }
    const why = agent.after
    agent.after = undefined
    agent.run = await nextRun($, agentId, agent, isSameTurn, why)
    if (agent.run === undefined) {
      return yield* mockStep({ kind: 'error', message: 'subcodex: this turn of the Codex agent is over, and it has nothing more to say.' })
    }
  }
  const run = agent.run
  next.signal.addEventListener('abort', run.stop, { once: true })

  if (agent.relay !== undefined) {
    const relay = agent.relay
    if (!relay.isWritten) {
      relay.isWritten = true
      // Auto mode needs a model response for the call; elsewhere the mod writes it.
      if (agent.mode === 'auto') return yield* mockStep({ kind: 'call', name: relay.tool, input: relay.input })
      return yield* toolStep(e, 0, callId(e, `x_${String(relay.rpc)}`), relay.tool, relay.input, '', take())
    }
    // The call did not reach its tool.call hook (schema validation, a
    // missing tool): Codex gets the native error, to correct it.
    await settle($, agent, relay, false, (await lastError($, agentId)) ?? 'the native tool call did not complete')
  }

  // A text as a response of the engine's own, up to the end of its one block, when the engine shows it. The response
  // is read to its end: of one cut short the engine would guess the tokens, and count them as Claude's.
  const say = async function* (text: string): AsyncGenerator<TurnStepChunk, boolean> {
    if (channel.isOpen !== true || text.trim() === '') return false
    let state: 'before' | 'said' | 'over' = 'before'
    for await (const chunk of mockStep({ kind: 'say', text, model: e.model })) {
      if (state !== 'over') yield chunk
      if (chunk.kind === 'text') state = 'said'
      else if (state === 'said') state = 'over'
    }
    if (state === 'before' && !next.signal.aborted) channel.isOpen = false
    return state !== 'before'
  }
  const shown = yield* mirror(e, run, commandTool, take, isDue, say)
  if (!('ended' in shown)) return shown

  // The Codex turn is over.
  agent.run = undefined
  agent.turnReport = shown.own.trim()
  trace($, `agent ${short}: Codex turn ${agent.turns} done`)
  if (next.signal.aborted) return yield* lastStep(e, shown.answer, takeAll())
  agent.after = followUp(agent, shown.last, agent.spent.length > 1 && unreported() > ROW_TOKENS)
  if (agent.after === 'remind') agent.isReminded = true
  // The streamed work stays in this step; what follows takes the next.
  if (agent.after !== undefined) {
    return yield* toolStep(e, shown.block, callId(e, 'checkpoint'), CHECKPOINT, { turn: agent.turns }, shown.answer, take())
  }
  if (agent.turnReport !== '' || agent.hasResult) return yield* lastStep(e, shown.answer, takeAll())
  yield { kind: 'text', index: shown.block, text: NO_REPORT }
  return yield* lastStep(e, shown.answer === '' ? NO_REPORT : `${shown.answer}\n\n${NO_REPORT}`, takeAll())
}

/**
 * The Codex turn the agent's next steps show: a new one, on what Codex has to
 * be told (`why`: what the last left to do). For an agent that shows a
 * sub-agent of Codex's own, the one that has begun on the server of the agent
 * that started it, else what becomes of a message to it. Undefined where the
 * engine asks for more than there is.
 */
async function nextRun(
  $: EngineInterface,
  agentId: string,
  agent: Agent,
  isSameTurn: boolean,
  why: Agent['after'],
): Promise<Run | undefined> {
  const begun = agent.sub?.run
  if (begun?.hasBegun === false) {
    agent.turns++
    return begun
  }
  const { all, fresh } = await saidTo($, agentId, agent)
  if (agent.subName !== undefined) {
    const said = fresh.filter(text => !text.includes(MORE_WORK) && !text.includes(SUB_TASK))
    // Without `sub`, the mod was reloaded, and the server the sub-agent ran on is gone.
    if (said.length === 0) return agent.sub === undefined ? failedRun($, unfinished(agent.subName).text) : undefined
    const sent = await $.session.send(await forCodex($, agent, said.join('\n\n')))
    return failedRun($, sent.isDelivered ? 'Passed on to Codex, which alone gives its sub-agents work.' : `Codex was not told: ${sent.reason}`)
  }
  // Codex is given the reminder, or the hook's output; else messages: those it
  // has not taken in, and those said since the agent's last reply.
  const instead = why === 'remind' ? REMIND : why === 'hook' ? hookSaid(agent.hookOutput) : undefined
  const told = !isSameTurn && fresh.length === 0 ? all.slice(-1) : fresh
  const pending =
    instead !== undefined ? [] : why === 'late' ? agent.unsent : merged(isSameTurn ? untaken(agent) : agent.unsent, told)
  if (why === undefined && isSameTurn && pending.length === 0) return undefined
  agent.turns++
  trace(
    $,
    `agent ${agentId.slice(-6)}: Codex turn ${agent.turns}${why === undefined ? '' : ` (${why})`}, settings ${JSON.stringify(agent.settings)}, thread ${agent.threadId}`,
  )
  return startTurn($, agent, agentId, all, pending, instead ?? promptFor(pending))
}

/**
 * What follows a Codex turn that is over, `last` the agent's last message in
 * its last step; undefined where that step can end the agent's turn.
 * `isBehind`: more of Codex's requests is unreported than one row takes.
 */
function followUp(agent: Agent, last: string, isBehind: boolean): Agent['after'] {
  // Messages sent during the turn that Codex did not take: it goes on with them.
  if (untaken(agent).length > 0) return 'late'
  if (agent.hasResult) return isBehind ? 'echo' : undefined
  if (agent.outputSchema !== undefined) return agent.isReminded ? 'deliver' : 'remind'
  // A workflow's agent has no hand-back tool: its last words are its result.
  if (agent.mode === 'auto' && !agent.isWorkflow) return 'deliver'
  // Rows of their own take the unreported first; and where the agent's last
  // message is not Codex's closing message alone, that follows.
  return isBehind || (agent.turnReport !== '' && last.trim() !== agent.turnReport) ? 'echo' : undefined
}
