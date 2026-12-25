import type { EngineInterface } from 'claude-code'

import { agentOf, agents, showSub } from './agents'
import { send } from './app-server'
import { MESSAGE, RESULT, claudeName, toolAnswer } from './bridge'
import { findCodex, loginOf } from './codex-home'
import { MORE_WORK, SUB_TASK, TYPE } from './config'
import { aside, fromThread, subName, type Item } from './events'
import { trace } from './log'
import { newRun } from './runs'
import type { Agent, Conn, Ev, Rpc, Run, Sub } from './types'

// Codex's own sub-agents. Each is shown by an agent of its own, a child of the
// one that started it: a Codex agent whose turns are the sub-agent's, read from
// the same server. Where none can be started, as agents nest only so deep, the
// transcript of the one that started it says when it ends.

/** Whether a message's thread is the agent's own: that thread, or none (absent, or `null` for one of the whole server). */
export const isOwnThread = (conn: Conn, thread: unknown): boolean => thread == null || thread === conn.thread?.id

/** Whose a thread of the agent's server is, in the lines about what was done on it. */
export const actorOf = (conn: Conn, thread: unknown): string => {
  const sub = conn.subs.get(String(thread))
  return isOwnThread(conn, thread) || sub?.run !== undefined ? 'Codex' : `Sub-agent ${sub?.name ?? 'unnamed'}`
}

/**
 * A sub-agent's activity (`subAgentActivity`) reported on `thread`, one of
 * `agent`'s server: its start or its interruption, as a line, and its end
 * where no agent shows it; none for a message to it or a task given to it
 * (`interacted`). Each activity is reported as it begins and as it completes: a
 * start is taken as it begins, the rest as they complete.
 */
export function activityLine(
  $: EngineInterface,
  conn: Conn,
  message: Rpc,
  item: Item,
  thread: unknown,
  agent: Agent,
): Ev | undefined {
  const id = String(item.agentThreadId)
  // A message of a sub-agent's to the agent itself.
  if (id === conn.thread?.id) return undefined
  const name = subName(item.agentPath)
  const sub: Sub = conn.subs.get(id) ?? {
    id,
    turnId: undefined,
    contextTokens: undefined,
    asked: undefined,
    name,
    from: String(thread),
    settings: { ...agent.settings, model: item.model ?? undefined, effort: item.reasoningEffort ?? undefined },
    run: undefined,
    spent: [],
  }
  conn.subs.set(id, sub)
  const isStart = item.kind === 'started'
  if (message.method !== (isStart ? 'item/started' : 'item/completed')) return undefined
  trace($, `sub-agent ${item.agentPath ?? '?'} ${item.kind ?? '?'}, reported on thread ${String(thread)}`)
  if (isStart) {
    const how = [item.model, item.reasoningEffort].filter(Boolean).join(', ')
    return aside(`${actorOf(conn, thread)} started sub-agent ${name}${how === '' ? '' : ` (${how})`}`)
  }
  if (item.kind === 'interrupted') return aside(`Sub-agent ${name} was interrupted`)
  return item.kind === 'completed' && sub.run === undefined ? aside(`Sub-agent ${name} finished`) : undefined
}

/** What the page of a sub-agent at work ends in as Codex's turn does. */
export const unfinished = (name: string) => aside(`Sub-agent ${name} had not finished when Codex's turn ended`)

/** Has an agent show the turn a sub-agent begins: the one that showed its last, woken, or a new one. */
async function show($: EngineInterface, conn: Conn, sub: Sub): Promise<void> {
  const [agentId, agent] = [...agents].find(([, one]) => one.subName !== undefined && one.threadId === sub.id) ?? []
  if (agentId !== undefined && agent !== undefined) {
    showSub(agent, conn, sub)
    const sent = await $.session.send({ to: { agentId }, text: MORE_WORK })
    if (!sent.isDelivered) throw new Error(sent.reason)
    return
  }
  const under = [...agents].find(([, one]) => one.threadId === sub.from)?.[0]
  if (under === undefined) throw new Error('nor is the one that started it')
  const { model, effort, serviceTier } = sub.settings
  const line = ['@codex', model && `model=${model}`, effort && `effort=${effort}`, serviceTier && 'fast', `thread=${sub.id}`].filter(Boolean).join(' ')
  const begun = await $.agent.spawn({ prompt: `${line}\n${SUB_TASK}`, description: sub.name, subagentType: TYPE, parentAgentId: under })
  if (begun.deny !== undefined) throw new Error(begun.deny)
}

/**
 * A message of a sub-agent's own thread, for the agent that shows it. Where
 * none can, its tokens are `agent`'s, on whose server it runs.
 */
export async function onSubThread($: EngineInterface, conn: Conn, sub: Sub, message: Rpc, agent: Agent): Promise<void> {
  if (message.method === 'turn/started') {
    sub.turnId = message.params?.turn?.id as string | undefined
    sub.asked = sub.contextTokens
    sub.run = newRun($, conn, undefined, unfinished(sub.name).text)
    // By the agent that started it; where that one's turn is over, by the one it runs under.
    const starter = conn.subs.get(sub.from)?.run
    const by = starter === undefined || starter.isOver ? agent.run : starter
    by?.errands.push(() => show($, conn, sub).catch(error => {
      trace($, `sub-agent ${sub.name} is not shown: ${error instanceof Error ? error.message : String(error)}`)
      sub.run = undefined
      agent.spent.push(...sub.spent.splice(0))
    }))
  }
  if (message.method === 'turn/completed') sub.turnId = undefined
  for (const ev of fromThread(message, sub)) await sub.run?.push(ev)
}

/**
 * Where a message to the agent that shows a sub-agent goes, and as what: Codex
 * alone gives its own sub-agents input, so it is for Codex to pass on.
 */
export async function forCodex($: EngineInterface, agent: Agent, text: string): Promise<{ to: string; text: string }> {
  let to = String(agent.caller)
  for (let one = await agentOf($, to); one?.subName !== undefined; one = await agentOf($, to)) to = String(one.caller)
  return { to, text: `A message for your sub-agent ${agent.subName}, which only you can pass on to it:\n${text}` }
}

/** The answer to a question of Codex's that waits for one. */
const PASSED_ON = 'Passed on to the agent that delegated this task: its answer, if any, arrives as a new user message.'

/** The answer to a server request this client does not otherwise handle. */
function refusalOf(message: Rpc): Pick<Rpc, 'result' | 'error'> {
  const method = message.method ?? ''
  if (method === 'mcpServer/elicitation/request') {
    return { result: { action: 'decline', content: null, _meta: null } }
  }
  return { error: { code: -32601, message: `${method} is not supported by this client` } }
}

/**
 * A server request: answered here, or shown as a row of `target.run`
 * (`ctool`) whose hook answers it. `isOwn` for the agent's own thread, which
 * alone may message or ask its caller, or submit a workflow result.
 */
export async function answerRequest(
  $: EngineInterface,
  conn: Conn,
  message: Rpc & { id: number | string },
  target: { run: Run; isOwn: boolean },
): Promise<void> {
  if (message.method === 'account/chatgptAuthTokens/refresh') {
    const login = await loginOf($, (await findCodex($)).home)
    await send(
      $,
      conn,
      login === undefined
        ? { id: message.id, error: { message: 'no login to refresh from' } }
        : { id: message.id, result: login },
    )
    return
  }
  if (message.method === 'item/tool/call') {
    const asked = (message.params?.arguments ?? {}) as Record<string, unknown>
    const name = claudeName(message.params?.namespace as string | null | undefined, String(message.params?.tool ?? ''))
    if (!target.isOwn && (name === MESSAGE || name === RESULT)) {
      const text = `Not done: ${name} is for the agent's own thread; a sub-agent reports to the thread that started it.`
      await send($, conn, { id: message.id, result: toolAnswer(text, false) })
      return
    }
    await target.run.push({ t: 'ctool', rpc: message.id, name, args: name === MESSAGE ? { message: String(asked.message ?? '') } : asked })
    return
  }
  if (message.method === 'item/tool/requestUserInput' && target.isOwn) {
    // It goes to the caller as message_parent's do, and Codex goes on without waiting.
    const questions = (message.params?.questions ?? []) as { id?: string; question?: string; options?: { label?: string }[] | null }[]
    const text = questions.map(one => [one.question, ...(one.options ?? []).map(option => `- ${option.label}`)].join('\n')).join('\n\n')
    await target.run.push({ t: 'ctool', name: MESSAGE, args: { message: text } })
    const answers = Object.fromEntries(questions.map(one => [String(one.id ?? ''), { answers: [PASSED_ON] }]))
    await send($, conn, { id: message.id, result: { answers } })
    return
  }
  trace($, `app-server asked ${message.method}: not granted`)
  await send($, conn, { id: message.id, ...refusalOf(message) })
}
