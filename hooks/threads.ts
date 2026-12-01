import type { EngineInterface } from 'claude-code'

import { send } from './app-server'
import { MESSAGE, RESULT, claudeName } from './bridge'
import { findCodex, loginOf } from './codex-home'
import { aside, cut, subName, type Item } from './events'
import { trace } from './log'
import type { Conn, Ev, Rpc, Run } from './types'

// Codex's own sub-agents. Their work is not shown: the agent's transcript
// says when each starts and ends. Requests from their threads are answered
// as the agent's own thread's are, in that transcript.

/**
 * A sub-agent's activity (`subAgentActivity`) reported on `thread`: its start
 * or its end, as a line of the agent's transcript; none for a message between
 * Codex and a sub-agent. Each activity is reported as it begins and as it
 * completes: a start is taken as it begins, the rest as they complete.
 */
export function activityLine($: EngineInterface, conn: Conn, message: Rpc, item: Item, thread: unknown): Ev | undefined {
  const isStart = item.kind === 'started'
  if (message.method !== (isStart ? 'item/started' : 'item/completed')) return undefined
  trace($, `sub-agent ${item.agentPath ?? '?'} ${item.kind ?? '?'}, reported on thread ${String(thread)}`)
  const name = subName(item.agentPath)
  const sub = item.agentThreadId === undefined ? undefined : conn.subs.get(item.agentThreadId)
  if (isStart) {
    if (item.agentThreadId !== undefined) conn.subs.set(item.agentThreadId, { name, isRunning: true })
    const how = [item.model, item.reasoningEffort].filter(Boolean).join(', ')
    return aside(`${actorOf(conn, thread)} started sub-agent ${name}${how === '' ? '' : ` (${how})`}`, item.id)
  }
  if (item.kind !== 'completed' && item.kind !== 'interrupted') return undefined
  if (sub !== undefined) sub.isRunning = false
  return aside(`Sub-agent ${name} ${item.kind === 'completed' ? 'finished' : 'was interrupted'}`, item.id)
}

/** The lines, as Codex's turn ends, for its sub-agents that have not finished. */
export function stillRunning(conn: Conn): Ev[] {
  return [...conn.subs.values()]
    .filter(sub => sub.isRunning)
    .map(sub => {
      sub.isRunning = false
      return aside(`Sub-agent ${sub.name} had not finished when Codex's turn ended`)
    })
}

/** Whether a message's thread is the agent's own: that thread, or none (absent, or `null` for one of the whole server). */
export const isOwnThread = (conn: Conn, thread: unknown): boolean => thread == null || thread === conn.threadId

/** Whose a thread of the agent's server is, in the lines about what was done on it. */
export const actorOf = (conn: Conn, thread: unknown): string =>
  isOwnThread(conn, thread) ? 'Codex' : `Sub-agent ${conn.subs.get(String(thread))?.name ?? 'unnamed'}`

/** A message of a sub-agent's own thread: none of it is shown; its turns say whether the sub-agent runs. */
export function onSubThread(conn: Conn, thread: string, message: Rpc): void {
  const sub = conn.subs.get(thread)
  if (sub !== undefined && (message.method === 'turn/started' || message.method === 'turn/completed')) {
    sub.isRunning = message.method === 'turn/started'
  }
}

/** The answer to a question Codex puts to the person. */
const NO_ONE_TO_ASK =
  'No one can be asked from here. If you cannot go on without this answer, end your turn with the question as your final message: it reaches the agent that delegated the task, and its reply arrives as your next message.'

/** Requests for leave to act outside the sandbox. */
const LEAVE_FOR_COMMAND = 'item/commandExecution/requestApproval'
const LEAVE_FOR_EDIT = 'item/fileChange/requestApproval'
const LEAVE_FOR_MORE = 'item/permissions/requestApproval'

/** The answer to a server request this client does not otherwise handle. */
export function refusalOf(message: Rpc): Pick<Rpc, 'result' | 'error'> {
  const method = message.method ?? ''
  if (method === 'mcpServer/elicitation/request') {
    return { result: { action: 'decline', content: null, _meta: null } }
  }
  if (method === 'item/tool/requestUserInput') {
    const questions = (message.params?.questions ?? []) as { id?: string }[]
    return {
      result: {
        answers: Object.fromEntries(
          questions.map(question => [String(question.id ?? ''), { answers: [NO_ONE_TO_ASK] }]),
        ),
      },
    }
  }
  if (method === 'currentTime/read') {
    return { result: { currentTimeAt: Math.floor(Date.now() / 1000) } }
  }
  return { error: { code: -32601, message: `${method} is not supported by this client` } }
}

/**
 * A server request: answered here, or shown as a row of `target.run`
 * (`ctool`) whose hook answers it. `isOwn` for the agent's own thread, which
 * alone may message its caller or submit a workflow result; `actor` says
 * whose thread it came from, in the lines about it.
 */
export async function answerRequest(
  $: EngineInterface,
  conn: Conn,
  message: Rpc & { id: number | string },
  target: { run: Run; actor: string; mode: string | undefined; isOwn: boolean },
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
      await send($, conn, { id: message.id, result: { contentItems: [{ type: 'inputText', text }], success: false } })
      return
    }
    await target.run.push({ t: 'ctool', rpc: message.id, name, args: name === MESSAGE ? { message: String(asked.message ?? '') } : asked })
    return
  }
  if (message.method === LEAVE_FOR_COMMAND || message.method === LEAVE_FOR_EDIT || message.method === LEAVE_FOR_MORE) {
    // A request for leave that came to this client (plan mode): refused.
    const params = message.params ?? {}
    const isForMore = message.method === LEAVE_FOR_MORE
    // The command inside Codex's shell wrapper.
    const actions = (params.commandActions ?? []) as { command?: string }[]
    const command =
      actions.length === 1 && typeof actions[0]?.command === 'string'
        ? actions[0].command
        : typeof params.command === 'string'
          ? params.command
          : undefined
    const reason = typeof params.reason === 'string' && params.reason !== '' ? ` (${params.reason})` : ''
    const request =
      command !== undefined
        ? `run \`${command}\` outside its sandbox`
        : message.method === LEAVE_FOR_EDIT
          ? 'change files outside the folders its sandbox lets it write to'
          : isForMore
            ? `have more permissions for this turn: ${JSON.stringify(params.permissions ?? {})}`
            : 'reach the network for a command'
    const why = target.mode === 'plan' ? 'as plan mode lets nothing be changed' : "as only Codex's own reviewer answers that"
    trace($, `leave to ${request}: refused (${why})`)
    await target.run.push({ t: 'text', text: `[${target.actor} asked leave to ${request}${reason}: refused, ${why}]`, isAside: true })
    await send($, conn, { id: message.id, result: isForMore ? { permissions: {}, scope: 'turn' } : { decision: 'decline' } })
    return
  }
  trace($, `app-server asked ${message.method}: not granted`)
  if (message.method === 'item/tool/requestUserInput') {
    const asked = ((message.params?.questions ?? []) as { question?: string }[])
      .map(one => one.question ?? '')
      .join(' / ')
    await target.run.push({
      t: 'text',
      text: `[${target.actor} wanted to ask the person: ${cut(asked, 600)} It was told that no one can be asked from here, and to end its turn with the question instead]`,
      isAside: true,
    })
  }
  await send($, conn, { id: message.id, ...refusalOf(message) })
}
