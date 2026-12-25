import type { EngineInterface, Register } from 'claude-code'

import {
  agentOf,
  agents,
  isCodexAgent,
  merged,
  newAgent,
  noteType,
  readDirective,
  recordOf,
  remember,
  rowText,
  settingsFor,
  showSub,
  tagOf,
} from './agents'
import { closeConn, interrupt } from './app-server'
import { MESSAGE, RESULT, runForCodex, toolAnswer } from './bridge'
import { findCodex, keepInstructions } from './codex-home'
import {
  CHECKPOINT,
  CLAUDE_TOOL,
  COMPACT_MARK,
  MORE_WORK,
  NAME,
  OWN_CALL,
  PLUGIN,
  ROW_OUTPUT_HEAD,
  ROW_OUTPUT_TAIL,
  STILL_RUNNING_MS,
  SYNTHETIC,
  TYPE,
  codexModel,
} from './config'
import { editResult } from './edits'
import { dropOutput, liveOutput, registerLive } from './live'
import { trace } from './log'
import { mockRequests, registerModelMock } from './model-mock'
import { agentStep, lastStep, rowPrefix, settle } from './steps'
import { forCodex } from './threads'
import { steer } from './turn'
import type { Agent, Ev } from './types'
import { COMMAND, keepLimits, upkeep } from './upkeep'
import { commandTool, isAbsolute, learnSystem } from './host'

// The mod's hooks. Codex supplies every step of its agents (steps.ts). What an
// agent says to the session goes through the engine's own tools, which keep
// delivery, permissions and task state: called by a local model response in
// auto mode (model-mock.ts), by a step the mod writes in the others.

/**
 * A message for an agent in its turn: kept in its record until Codex takes
 * it, and passed into Codex's turn if one is in flight. `isFramed`: the text
 * says who sent it. One for a sub-agent of Codex's own is sent on (`forCodex`).
 */
async function hear($: EngineInterface, agentId: string, agent: Agent, text: string, isFramed: boolean): Promise<void> {
  if (agent.subName !== undefined) return void (await $.session.send(await forCodex($, agent, text)))
  agent.unsent = merged(agent.unsent, [text])
  await remember($, agentId, agent)
  const isPassed = agent.run !== undefined && (await steer($, agentId, agent, text, isFramed).catch(() => false))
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
        'A `model` or `effort` set on the Agent tool or in a workflow script does not apply here; to choose them, make the first line of the prompt `@codex model=<id> effort=<level>`, either or both, where ' +
        (models.length > 0 ? `<id> is one of ${models.join(', ')} and ` : '') +
        '<level> is one of low, medium, high, xhigh, max, ultra. ' +
        'That line is read by this agent and cut from the task before Codex sees it. It also takes ' +
        "`fast`, for Codex's Fast mode, which answers faster and for most models uses more of the usage limits: add it only when the user asks for it; " +
        "and `cwd=<absolute path>`: the task's project directory, such as a git worktree, when it is not this session's; Codex works there instead. Quote a path with spaces. " +
        (persistentModels.length > 0
          ? `\`effort=persistent\`, on ${persistentModels.join(', ')}, has Codex work through one large task on its own, thoroughly and for a long time, hours if it needs. ` +
            'Do not dispatch such a task at once: first agree with the user on the overall goal, what Codex is to deliver, and the criteria the delivery must meet; ' +
            'then give Codex the whole task, with all three in the prompt. '
          : '') +
        'The agent can be sent a later message: Codex goes on in the same thread.',
      prompt: 'OpenAI Codex performs this task. The subcodex mod supplies its steps and native tool calls locally. No Claude model is needed.',
      // Command, Edit and Write rows mirror Codex's commands and edits: the tools never run.
      tools: [commandRow, 'Edit', 'Write', CHECKPOINT, CLAUDE_TOOL, 'SendMessage', 'StructuredOutput'],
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

  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType !== TYPE) {
      const other = await next(e)
      if (other.agentId !== undefined) noteType(other.agentId, e.subagentType)
      return other
    }
    // A message resumes an agent: it keeps its settings; its mode is refreshed.
    if (e.resume !== undefined) {
      const resumed = await agentOf($, e.resume.agentId)
      if (resumed !== undefined) resumed.mode = e.permissionMode ?? resumed.mode
      return next(e)
    }
    const { rest: task, cwd, thread } = readDirective(e.prompt)
    if (cwd !== undefined && !(isAbsolute(cwd) && (await $.fs.stat(cwd).then(found => found.kind === 'dir', () => false)))) {
      return { deny: `The @codex line's cwd is not the absolute path of a directory: ${cwd}` }
    }
    const settings = await settingsFor($, e.prompt)
    const mode = e.permissionMode
    trace($, `spawn: settings ${JSON.stringify(settings)}, mode ${mode}${cwd === undefined ? '' : `, cwd ${cwd}`}`)
    const begun = await next({ ...e, prompt: task, model: codexModel(settings.model) })
    if (begun.agentId !== undefined) {
      noteType(begun.agentId, TYPE)
      const agent = newAgent(settings, mode, cwd ?? e.cwd)
      agent.caller = e.parentAgentId
      agent.task = task
      agent.isWorkflow = e.workflow !== undefined
      // One the mod started for a sub-agent of Codex's own (threads.ts).
      const conn = agents.get(String(e.parentAgentId))?.conn
      const sub = conn?.subs.get(String(thread))
      if (conn !== undefined && sub !== undefined) showSub(agent, conn, sub)
      agents.set(begun.agentId, agent)
      await remember($, begun.agentId, agent)
    }
    return begun
  })

  // The agent's row among the background tasks shows the Codex model and
  // effort, and Fast; a workflow's agent's does not. Its description, which
  // the main agent reads, is as written. Drawing only reads: an agent not in
  // memory is restored by its own turn alone.
  on('ui.render', { component: 'AgentRow', props: { type: TYPE } }, async ($, e, next) => {
    const agent = agents.get(e.props.id) ?? (await recordOf($, e.props.id))
    const tag = agent?.settings === undefined || agent.isWorkflow === true ? '' : tagOf(agent.settings)
    return next(tag === '' ? e : { ...e, props: { ...e.props, label: `${e.props.label} · ${tag}` } })
  })

  // The mod writes every step of a Codex agent. Heard for agents alone: the
  // main loop's responses do not stream through the mod.
  on('turn.step', { agentId: /./ }, async function* ($, e, next) {
    const agentId = String(e.agentId)
    const agent = await agentOf($, agentId)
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
  on('tool.call', { tool: CHECKPOINT }, async (_$, e) => {
    if (e.agentId === undefined || !agents.has(e.agentId)) {
      return { deny: 'subcodex: only the mod raises a checkpoint, inside a Codex agent.' }
    }
    return { result: 'Codex protocol checkpoint.' }
  })

  // A checkpoint's row and its result are drawn as nothing, unless it failed or was cut.
  on('ui.render', { component: ['ToolUse', 'ToolResult'], props: { tool: CHECKPOINT } }, ($, e, next) =>
    e.props.isErrored || ('isInterrupted' in e.props && e.props.isInterrupted) ? next(e) : $.ui.resolve(e).Box({}),
  )

  // Native communication is relayed by the next step; connected tools run now.
  on('tool.call', { tool: CLAUDE_TOOL }, async ($, e) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    const run = agent?.run
    const asked = run?.rows.get(e.tool_use_id)
    if (agent === undefined || run === undefined || asked?.t !== 'ctool') {
      return { deny: 'subcodex: only the mod raises this, for something Codex asked.' }
    }
    run.rows.delete(e.tool_use_id)
    const { rpc, name, args } = asked
    if (name === RESULT && agent.outputSchema !== undefined) {
      agent.relay = { rpc, tool: 'StructuredOutput', input: args, isWritten: false }
      return { result: 'Codex submitted its workflow result for native validation.' }
    }
    if (name === MESSAGE) {
      const message = String(args.message ?? '').trim()
      if (message === '') {
        await run.reply(rpc, toolAnswer('Not sent: the message is empty.', false))
        return { result: 'Codex asked to send an empty message; nothing was sent.' }
      }
      const input = { to: agent.caller ?? 'main', summary: 'Message from Codex', message }
      agent.relay = { rpc, tool: 'SendMessage', input, isWritten: false }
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
    const agent = agents.get(e.to)
    return agent?.subName === undefined || e.text === MORE_WORK ? next(e) : $.session.send(await forCodex($, agent, e.text))
  })

  // A message to an agent during its turn, from its caller or another agent.
  on('session.receive', async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    if (e.agentId !== undefined && agent?.turnId !== undefined && e.text.trim() !== '') {
      agent.received.push(e.text)
      // The mod's own says who it is from (`hear`), or only wakes the agent.
      const isOwn = 'plugin' in e.origin && e.origin.plugin === PLUGIN
      if (e.origin.kind !== 'task-notification' && e.text !== MORE_WORK) await hear($, e.agentId, agent, e.text, isOwn)
    }
    return next(e)
  })

  // Every message to an agent during its turn also comes as a row of its
  // transcript; one `session.receive` did not bring (the person's own) is
  // passed on as the row frames it, naming who sent it.
  on('session.append', { message: { name: 'queued_command' } }, async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    if (e.agentId !== undefined && agent?.turnId !== undefined) {
      const text = rowText(e.message.content)
      const at = agent.received.findIndex(one => text.includes(one))
      if (at >= 0) agent.received.splice(at, 1)
      else if (text !== '') await hear($, e.agentId, agent, text, true)
    }
    return next(e)
  })

  // Handle native submissions and guard against a premature handback. A
  // pattern, as the types do not name all three tools.
  on('tool.call', { tool: /^(SendMessage|StructuredOutput|SubagentHandback)$/, tool_use_id: OWN_CALL }, async ($, e, next) => {
    const tool = e.tool as string
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    const relay = agent?.relay
    if (agent !== undefined && relay !== undefined && tool === relay.tool && agent.run !== undefined) {
      const ran = await next(e)
      const ok = ran.deny === undefined && ran.isError !== true
      await settle($, agent, relay, ok, ran.deny ?? ran.text ?? 'the session refused it')
      return ran
    }
    // No hand-back while Codex is still at work.
    if (tool === 'SubagentHandback' && agent?.run !== undefined) {
      return {
        deny: 'subcodex: Codex is still at work; the result is handed back after its turn.',
      }
    }
    return next(e)
  })

  // Codex has its sub-agents' results itself.
  on('agent.report', (_$, e, next) => (agents.get(e.agentId)?.subName !== undefined ? { consumed: 'Codex has the result of its own sub-agent' } : next(e)))

  // A SubagentStop hook that keeps a Codex agent from ending: Codex is given
  // the hook's output in another turn of its thread, and then ends again.
  // The engine ends an agent with a workflow result whatever the hook says, and
  // Codex alone says when its own sub-agents end.
  on('classic.SubagentStop', async ($, e, next) => {
    const decided = await next(e)
    const agent = agents.get(e.agent_id)
    if (agent?.subName !== undefined) return { ...decided, block: undefined }
    if (agent?.turnId === undefined || agent.outputSchema !== undefined || decided.block === undefined) return decided
    trace($, `agent ${e.agent_id.slice(-6)}: a SubagentStop hook kept it from ending`)
    agent.after = 'hook'
    agent.hookOutput = decided.block
    return decided
  })

  // Compacts a Codex agent's context without a model: one line in place of
  // its rows. The saved transcript is whole; Codex compacts its own context.
  on('session.compact', async ($, e, next) => {
    if (!(await isCodexAgent($, e.agentId))) return next(e)
    if (e.trigger === 'precompute') return { skip: 'subcodex cuts a Codex agent\'s context when it is due' }
    trace($, `agent ${String(e.agentId).slice(-6)}: context cut down, ${e.messages.length} rows to 1`)
    const text = `${COMPACT_MARK} The earlier rows of this agent's transcript are left out of this context. They were Codex at work: what it said, the commands it ran and their output. Codex itself still has all of it, and the saved transcript is whole. Nothing is asked of you by this line.`
    return { messages: [{ role: 'user', text, toolUses: [] }] }
  })

  // The agent's turn is over: interrupt a Codex turn still in flight, close the server.
  on('turn.complete', async ($, e, next) => {
    const agent = e.agentId === undefined ? undefined : agents.get(e.agentId)
    if (agent !== undefined) {
      const isMidTurn = agent.run !== undefined
      const { conn, sub } = agent
      if (sub === undefined) agent.conn = undefined
      agent.run = undefined
      agent.relay = undefined
      mockRequests.delete(String(e.agentId))
      agent.after = undefined
      agent.hookOutput = ''
      agent.turnId = undefined
      agent.received = []
      trace(
        $,
        `agent ${String(e.agentId).slice(-6)}: turn over (${e.reason})${isMidTurn ? ', Codex interrupted' : ''}`,
      )
      await keepLimits($, agent.limits).catch(() => undefined)
      await dropOutput($, rowPrefix(e.agentId)).catch(() => undefined)
      if (conn !== undefined && sub === undefined) await closeConn($, conn, isMidTurn)
      // A sub-agent's server is that of another agent, which goes on. What the sub-agent still does in the turn shown is not shown.
      if (conn !== undefined && sub?.turnId !== undefined && sub.run?.hasBegun === true) {
        if (e.reason === 'aborted') await interrupt($, conn, sub)
        sub.run = undefined
      }
    }
    return next(e)
  })

  // Edit and Write rows show edits Codex has made: the tools never run.
  on('tool.call', { tool: /^(Edit|Write)$/, tool_use_id: OWN_CALL }, (_$, e) => editAnswer(String(e.agentId), e.tool_use_id))
    .catch(() => ({ deny: 'subcodex: mirroring this edit failed.' }))

  // Command rows (`commandRow`) show commands Codex has run: the tools never run.
  on('tool.call', { tool: /^(Bash|PowerShell)$/, tool_use_id: OWN_CALL }, ($, e, next) => commandAnswer($, e, next.signal))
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
  if (shown.t === 'cmd_done') return ended(shown)
  // Answered as running, with its output so far; Codex keeps the command running, and its end is a row of its own.
  const running = async (note: string) => {
    run.background.set(shown.id, shown.command)
    return answer(await liveOutput($, e.tool_use_id).catch(() => ''), `Still running${note}. A later row shows how it ended.`)
  }
  const responses = run.responses
  const long = new AbortController()
  const timer = $.clock.after(STILL_RUNNING_MS, () => long.abort())
  const woken = new Promise<boolean>(resolve => {
    AbortSignal.any([signal, long.signal]).addEventListener('abort', () => resolve(true), { once: true })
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
      // The row only watches: it makes way once Codex's model answers again, or asks the agent for something to do.
      if (run.responses > responses || run.events.some(ev => ev.t === 'ctool')) return running(': Codex went on with other work while it runs')
    }
  } finally {
    timer.cancel()
  }
}
