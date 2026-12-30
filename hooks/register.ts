import type { EngineInterface, Register } from 'claude-code'

import {
  agentOf,
  agents,
  isSaid,
  merged,
  newAgent,
  readDirective,
  remember,
  rowText,
  settingsFor,
  showSub,
} from './agents'
import { closeConn, steer } from './app-server'
import { MESSAGE, runForCodex, toolAnswer } from './bridge'
import { findCodex, keepInstructions } from './codex-home'
import {
  CHECKPOINT,
  CLAUDE_TOOL,
  COMPACT_MARK,
  MORE_WORK,
  NAME,
  OWN_CALL,
  OWN_MODEL,
  ROW_OUTPUT_HEAD,
  ROW_OUTPUT_TAIL,
  STILL_RUNNING_MS,
  SUB_TASK,
  SYNTHETIC,
  TYPE,
  codexModel,
} from './config'
import { editResult } from './edits'
import { addOutput, dropOutput, liveOutput, registerLive } from './live'
import { trace } from './log'
import { mockRequests, registerModelMock } from './model-mock'
import { agentStep, lastStep, messageFor, rowPrefix } from './steps'
import { forCodex, stopSub } from './threads'
import type { Agent, Ev } from './types'
import { COMMAND, keepLimits, upkeep } from './upkeep'
import { commandTool, isAbsolute, learnSystem } from './host'

// The mod's hooks. Each names what it is for outright wherever it can (a tool,
// the agent type, an agent at all): the engine then hands the mod nothing else
// of Claude's own work. Codex supplies every step of its agents (steps.ts).
// What an agent says to the session goes through the engine's own tools, which
// keep delivery, permissions and task state: called by a local model response
// in auto mode (model-mock.ts), by a step the mod writes in the others.

/**
 * Something said to an agent, as the engine words it for any agent: kept in its
 * record until Codex takes it, and passed into Codex's turn if one is in flight.
 * A message for a sub-agent of Codex's own is sent on (`forCodex`).
 */
async function hear($: EngineInterface, agentId: string, agent: Agent, text: string): Promise<void> {
  if (agent.run !== undefined) {
    agent.run.mail = new AbortController()
    // A row the engine passed over, as the message came before it began, is written again.
    agent.run.events.unshift(...agent.run.rows.values())
    agent.run.rows.clear()
  }
  if (agent.subName !== undefined) {
    // What starts and wakes it is the mod's own.
    if (!text.includes(SUB_TASK) && !text.includes(MORE_WORK)) await $.session.send(await forCodex($, agent, text))
    return
  }
  agent.unsent = merged(agent.unsent, [text])
  await remember($, agentId, agent)
  const isPassed = agent.run !== undefined && (await steer($, agent.conn, agent.conn?.thread, text).catch(() => false))
  trace($, `a message for agent ${agentId.slice(-6)} ${isPassed ? 'passed on to Codex' : 'kept for its next Codex turn'}`)
}

/** The answer to an Edit or Write row: the edit Codex made, never a run of the tool. */
function editAnswer(agentId: string, toolUseId: string) {
  const run = agents.get(agentId)?.run
  const edit = run?.rows.get(toolUseId)
  if (run === undefined || edit?.t !== 'edit') return { deny: "subcodex: this call mirrors no edit of Codex's." }
  run.rows.delete(toolUseId)
  return { result: editResult(edit) as never }
}

export const register: Register = on => {
  registerModelMock(on)
  registerLive(on)
  /** The tool of the rows that mirror Codex's commands (`commandTool`), set as the session starts. */
  let commandRow: 'Bash' | 'PowerShell' = 'Bash'
  on('session.start', async ($, e, next) => {
    await learnSystem($)
    const { defaults, models, persistentModels } = await findCodex($)
    const model = defaults.model ?? 'its own default model'
    const effort = defaults.effort ?? 'its own default effort'
    commandRow = await commandTool($)
    // Written only by the mod; offered to Codex agents alone (`tool.offer` below).
    await $.tool.register({
      name: 'checkpoint',
      description:
        'Marks a local protocol boundary inside a Codex agent. Raised by the subcodex mod itself: never call it.',
      inputSchema: { type: 'object', properties: { turn: { type: 'number' } } },
      isDeferred: true,
    })
    await $.tool.register({
      name: 'claude_tool',
      description:
        'Raised by the subcodex mod when Codex, inside a Codex agent, uses a tool of this Claude session: never call it.',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, arguments: { type: 'object' } },
        required: ['name'],
      },
      isDeferred: true,
    })
    await $.command.register({
      name: COMMAND,
      description: 'Shows how the subcodex mod stands (Codex, its login, your usage limits) and what it keeps on disk, and cleans that up.',
      argumentHint: '[clean <days> | clean all]',
    })
    await $.agent.register({
      name: NAME,
      description:
        "Has OpenAI Codex (a different model family) do any task a general-purpose agent would: research a question, search and read code, carry out multi-step work, write and edit code, review. Use it only when the user asks for it: for Codex, OpenAI or GPT by name, or for another model's view; otherwise choose another agent. The result is Codex's own closing message, as it wrote it; where it ends on a question for you, answer with a message to this agent and Codex goes on. " +
        `Unless the call says otherwise Codex runs as it is configured: model ${model}, reasoning effort ${effort}. ` +
        'A `model` or `effort` set on the Agent tool does not apply here; to choose them, begin the prompt with a Markdown quote of its own, `> @codex <id> <level>`, both optional, and leave a blank line after it, where ' +
        (models.length > 0 ? `<id> is one of ${models.join(', ')} and ` : '') +
        '<level> is one of low, medium, high, xhigh, max, ultra. ' +
        'The quote is read by this agent and cut from the task before Codex sees it. Its first line also takes ' +
        "`fast`, for Codex's Fast mode, which answers faster and for most models uses more of the usage limits: add it only when the user asks for it. " +
        "Its second line, `> <path>`, is the task's project directory, such as a git worktree, when it is not this session's: Codex works there instead. Write the path in full, with `~` for the home folder. " +
        (persistentModels.length > 0
          ? `The level \`persistent\`, on ${persistentModels.join(', ')}, has Codex work through one large task on its own, thoroughly and for a long time, hours if it needs. ` +
            'Do not dispatch such a task at once: first agree with the user on the overall goal, what Codex is to deliver, and the criteria the delivery must meet; ' +
            'then give Codex the whole task, with all three in the prompt. '
          : '') +
        'The agent can be sent a later message: Codex goes on in the same thread.',
      prompt: 'OpenAI Codex performs this task. The subcodex mod supplies its steps and native tool calls locally. No Claude model is needed.',
      // Command, Edit and Write rows mirror Codex's commands and edits: the tools never run.
      tools: [commandRow, 'Edit', 'Write', CHECKPOINT, CLAUDE_TOOL, 'SendMessage'],
      model: SYNTHETIC,
      omitClaudeMd: true,
    })
    return next(e)
  })

  // `/subcodex` (upkeep.ts): shown to the person, sent to no model.
  on('command.run', { command: COMMAND }, async ($, e) => ({ text: await upkeep($, e.args), isTextDisplayOnly: true }))

  // Keeps the instruction files the engine loaded, for Codex's threads.
  on('prompt.context', async ($, e, next) => {
    if (e.instructionFiles !== undefined) await keepInstructions($, e.instructionFiles)
    return next(e)
  })

  on('agent.spawn', { subagentType: TYPE }, async ($, e, next) => {
    // A message resumes an agent: it keeps its settings; its mode is refreshed.
    if (e.resume !== undefined) {
      const resumed = await agentOf($, e.resume.agentId, codexModel(undefined))
      if (resumed !== undefined) resumed.mode = e.permissionMode ?? resumed.mode
      return next(e)
    }
    const { rest: task, cwd: named, thread } = readDirective(e.prompt)
    const cwd = named?.replace(/^~(?=[\\/]|$)/, (await findCodex($)).home)
    if (cwd !== undefined && !(isAbsolute(cwd) && (await $.fs.stat(cwd).then(found => found.kind === 'dir', () => false)))) {
      return { deny: `The @codex quote names no directory, or not by its full path: ${named}` }
    }
    // One the mod starts for a sub-agent of Codex's own (threads.ts).
    const conn = agents.get(String(e.parentAgentId))?.conn
    const sub = conn?.subs.get(String(thread))
    const settings = sub?.settings ?? (await settingsFor($, e.prompt))
    const mode = e.permissionMode
    trace($, `spawn: settings ${JSON.stringify(settings)}, mode ${mode}${cwd === undefined ? '' : `, cwd ${cwd}`}`)
    // The quote stays in the agent's own first message, as in Claude's call, and is cut as Codex is given the task.
    // A sub-agent's runs in the background: of a nested agent in the foreground, the app is given no rows.
    const begun = await next({ ...e, model: codexModel(settings.model), ...(sub === undefined ? {} : { prompt: task, background: true }) })
    if (begun.agentId !== undefined) {
      const agent = newAgent(settings, mode, cwd ?? e.cwd)
      agent.caller = e.parentAgentId
      if (conn !== undefined && sub !== undefined) showSub(agent, conn, sub)
      agents.set(begun.agentId, agent)
      await remember($, begun.agentId, agent)
    }
    return begun
  })

  // What begins a turn of an agent: its task, or the message that woke it.
  on('turn.start', { agentId: /./ }, async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : await agentOf($, e.agentId)
    const said = readDirective(e.text).rest
    if (e.agentId !== undefined && agent !== undefined && said.trim() !== '') {
      agent.turnId = e.turnId
      await hear($, e.agentId, agent, said)
    }
    return next(e)
  })

  // The mod writes every step of a Codex agent. Heard for agents alone: the
  // main loop's responses do not stream through the mod.
  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    const agentId = String(e.agentId)
    const agent = OWN_MODEL.test(e.model) ? await agentOf($, agentId, e.model) : agents.get(agentId)
    if (agent === undefined) return yield* next(e)
    try {
      return yield* agentStep($, e, next, agentId, agent, commandRow)
    } catch (error) {
      // A stopped agent: engine calls fail from then on.
      if (next.signal.aborted) return yield* lastStep(e, '')
      throw error
    }
  })

  // The mod's own tools are in a Codex agent's tool list alone.
  on('tool.offer', { tool: [CHECKPOINT, CLAUDE_TOOL] }, (_$, e) => ({ isOffered: e.subagentType === TYPE }))

  // A local boundary between mirrored work and native protocol steps.
  on('tool.call', { tool: CHECKPOINT }, (_$, e) =>
    OWN_CALL.test(e.tool_use_id)
      ? { result: 'Codex protocol checkpoint.' }
      : { deny: 'subcodex: only the mod raises a checkpoint, inside a Codex agent.' },
  )

  // A checkpoint's row and its result are drawn as nothing, unless it failed or was cut.
  on('ui.render', { component: ['ToolUse', 'ToolResult'], props: { tool: CHECKPOINT } }, ($, e, next) =>
    e.props.isErrored || ('isInterrupted' in e.props && e.props.isInterrupted) ? next(e) : $.ui.resolve(e).Box({}),
  )

  // A message to the caller is sent by the next step; connected tools run now.
  on('tool.call', { tool: CLAUDE_TOOL }, async ($, e) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    const run = agent?.run
    const asked = run?.rows.get(e.tool_use_id)
    if (agent === undefined || run === undefined || asked?.t !== 'ctool') {
      return { deny: 'subcodex: only the mod raises this, for something Codex asked.' }
    }
    run.rows.delete(e.tool_use_id)
    const { rpc, name, args } = asked
    if (name === MESSAGE) {
      const message = String(args.message ?? '').trim()
      if (message === '') return { result: 'Codex asked to send an empty message; nothing was sent.' }
      agent.message = messageFor(agent, message)
      return { result: 'Codex queued a message to its caller; the next native call delivers it.' }
    }
    // Run as asked.
    const { text, images, isDone } = await runForCodex($, name, args)
    trace($, `claude tool ${name}: ${isDone ? 'ok' : 'failed'}, ${text.length} chars, ${images.length} images`)
    await run.reply(rpc, toolAnswer(text, isDone, images))
    return { result: images.length === 0 ? text : `${text}\n[${images.length === 1 ? 'An image' : `${images.length} images`} went to Codex with this result]` }
  })

  // A message to the agent that shows a sub-agent of Codex's own: only Codex can pass it on.
  on('session.send', async ($, e, next) => {
    const agent = await agentOf($, e.to)
    if (e.text === MORE_WORK) return next(e)
    const passed = agent?.subName === undefined ? undefined : await forCodex($, agent, e.text)
    const sent = await (passed === undefined ? next(e) : $.session.send(passed))
    // Queued now, so the row that ends for it hands it over.
    if (sent.isDelivered) agents.get(passed?.to ?? e.to)?.run?.mail.abort()
    return sent
  })

  // A message to an agent during its turn, from its caller, another agent or the person, comes as a row of its transcript.
  // One of no known origin is a note of the engine's own.
  on('session.append', { agentId: /./, message: { name: 'queued_command' } }, async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : await agentOf($, e.agentId)
    const text = rowText(e.message.content)
    if (e.agentId !== undefined && agent !== undefined && e.origin.kind !== 'unclassified' && isSaid(text)) await hear($, e.agentId, agent, text)
    return next(e)
  })

  // No hand-back while Codex is still at work. The types do not name the tool.
  on('tool.call', { agentId: /./, tool: 'SubagentHandback' as unknown as RegExp, tool_use_id: OWN_CALL }, (_$, e, next) =>
    agents.get(String(e.agentId))?.run === undefined ? next(e) : { deny: 'subcodex: Codex is still at work; the result is handed back after its turn.' },
  )

  on('agent.report', { subagentType: TYPE }, (_$, e, next) => {
    const agent = agents.get(e.agentId)
    // Codex has its sub-agents' results itself.
    if (agent?.subName !== undefined) return { consumed: 'Codex has the result of its own sub-agent' }
    // Codex's closing message is the result, whatever it said after it.
    return next(e.status === 'completed' && agent !== undefined && agent.turnReport !== '' ? { ...e, text: agent.turnReport } : e)
  })

  // A SubagentStop hook that keeps a Codex agent from ending: Codex is given
  // the hook's output in another turn of its thread, and then ends again.
  // Codex alone says when its own sub-agents end.
  on('classic.SubagentStop', { agent_type: TYPE }, async ($, e, next) => {
    const decided = await next(e)
    const agent = agents.get(e.agent_id)
    if (agent?.subName !== undefined) return { ...decided, block: undefined }
    if (agent?.turnId === undefined || decided.block === undefined) return decided
    trace($, `agent ${e.agent_id.slice(-6)}: a SubagentStop hook kept it from ending`)
    agent.after = 'hook'
    agent.hookOutput = decided.block
    return decided
  })

  // Compacts a Codex agent's context without a model: one line in place of
  // its rows. The saved transcript is whole; Codex compacts its own context.
  on('session.compact', { agentId: /./ }, async ($, e, next) => {
    if (e.agentId === undefined || (await agentOf($, e.agentId)) === undefined) return next(e)
    if (e.trigger === 'precompute') return { skip: 'subcodex cuts a Codex agent\'s context when it is due' }
    trace($, `agent ${String(e.agentId).slice(-6)}: context cut down, ${e.messages.length} rows to 1`)
    const text = `${COMPACT_MARK} The earlier rows of this agent's transcript are left out of this context. They were Codex at work: what it said, the commands it ran and their output. Codex itself still has all of it, and the saved transcript is whole. Nothing is asked of you by this line.`
    return { messages: [{ role: 'user', text, toolUses: [] }] }
  })

  // The agent's turn is over: interrupt a Codex turn still in flight, close the server.
  on('turn.complete', { agentId: /./ }, async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    if (agent !== undefined) {
      const isMidTurn = agent.run !== undefined
      const { conn, sub } = agent
      if (sub === undefined) agent.conn = undefined
      agent.run = undefined
      agent.message = undefined
      mockRequests.delete(String(e.agentId))
      agent.after = undefined
      agent.hookOutput = ''
      agent.turnId = undefined
      agent.given = []
      trace(
        $,
        `agent ${String(e.agentId).slice(-6)}: turn over (${e.reason})${isMidTurn ? ', Codex interrupted' : ''}`,
      )
      await keepLimits($, agent.limits).catch(() => undefined)
      await dropOutput($, rowPrefix(e.agentId)).catch(() => undefined)
      if (conn !== undefined && sub === undefined) await closeConn($, conn, isMidTurn)
      // A sub-agent's server is that of another agent, which goes on. What the sub-agent still does in the turn shown is not shown.
      if (conn !== undefined && sub?.turnId !== undefined && sub.run?.hasBegun === true) {
        if (e.reason === 'aborted') await stopSub($, conn, sub, agent)
        sub.run = undefined
      }
    }
    return next(e)
  })

  // Edit and Write rows show edits Codex has made: the tools never run.
  on('tool.call', { agentId: /./, tool: ['Edit', 'Write'], tool_use_id: OWN_CALL }, (_$, e) => editAnswer(String(e.agentId), e.tool_use_id))
    .catch(() => ({ deny: 'subcodex: mirroring this edit failed.' }))

  // Command rows (`commandRow`) show commands Codex has run: the tools never run.
  on('tool.call', { agentId: /./, tool: ['Bash', 'PowerShell'], tool_use_id: OWN_CALL }, ($, e, next) => commandAnswer($, e, next.signal))
    .catch(() => ({ deny: 'subcodex: mirroring this command failed.' }))
}

/** The answer to a command row: the output of the command Codex ran, never a run of the tool. */
export async function commandAnswer(
  $: EngineInterface,
  e: { agentId?: string; tool_use_id: string },
  signal: AbortSignal,
): Promise<{ deny: string } | { result: { stdout: string; stderr: string; interrupted: boolean } }> {
  const run = agents.get(String(e.agentId))?.run
  const shown = run?.rows.get(e.tool_use_id)
  if (run === undefined || (shown?.t !== 'cmd' && shown?.t !== 'cmd_done')) {
    return { deny: 'subcodex: this call mirrors no Codex command.' }
  }
  // The row stays in `run.rows` until it is answered, for the output drawn under it while its command runs.
  const answer = async (stdout: string, stderr: string, interrupted = false) => {
    run.rows.delete(e.tool_use_id)
    await dropOutput($, e.tool_use_id).catch(() => undefined)
    return { result: { stdout, stderr, interrupted } }
  }
  const ended = ({ output, exitCode }: Extract<Ev, { t: 'cmd_done' }>) => {
    const left = output.length - ROW_OUTPUT_HEAD - ROW_OUTPUT_TAIL
    return answer(
      left > 0 ? `${output.slice(0, ROW_OUTPUT_HEAD)}\n[... ${left} characters left out here, which Codex has ...]\n${output.slice(-ROW_OUTPUT_TAIL)}` : output,
      exitCode !== null && exitCode !== 0 ? `Exit code ${exitCode}` : '',
    )
  }
  if (shown.t === 'cmd_done') {
    run.background.delete(shown.id)
    return ended(shown)
  }
  const early = run.early.get(shown.id)
  if (early !== undefined) {
    run.early.delete(shown.id)
    await addOutput($, e.tool_use_id, early).catch(() => undefined)
  }
  // Answered as running, with its output so far; Codex keeps the command running, and its end is a row of its own.
  const running = async (note: string) => {
    run.background.set(shown.id, shown.command)
    return answer(await liveOutput($, e.tool_use_id).catch(() => ''), `Still running${note}. A later row shows how it ended.`)
  }
  const responses = run.responses
  const long = new AbortController()
  const timer = $.clock.after(STILL_RUNNING_MS, () => long.abort())
  const woken = new Promise<boolean>(resolve => {
    AbortSignal.any([signal, long.signal, run.mail.signal]).addEventListener('abort', () => resolve(true), { once: true })
  })
  try {
    // Each message read may bring what the row waits for; the events it brings are for the steps after this row.
    for (let isRead = true; ; isRead = await Promise.race([run.readOn(), woken])) {
      const end = run.ends.get(shown.id)
      if (end !== undefined) {
        run.ends.delete(shown.id)
        return ended(end)
      }
      if (long.signal.aborted && !signal.aborted) return running(` after ${STILL_RUNNING_MS / 60_000} minutes; Codex goes on with it`)
      // The agent was stopped: its turn's end closes Codex.
      if (signal.aborted || !isRead) return answer('', 'Stopped.', true)
      if (run.isOver) return answer('', 'Codex ended before this command reported its output.', true)
      if (run.mail.signal.aborted) return running(': a message came for Codex')
      // The row only watches: it makes way for something Codex asks the agent to do, and, once Codex's model has
      // answered again, for whatever else there is to show.
      if (run.events.some(ev => ev.t === 'ctool' || run.responses > responses)) return running(': Codex went on with other work while it runs')
    }
  } finally {
    timer.cancel()
  }
}
