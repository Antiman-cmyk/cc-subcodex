import type { EngineInterface } from 'claude-code'

import { merged, remember, saidTo, untaken } from './agents'
import { closeConn, newConn, openConn, request, send } from './app-server'
import { CODEX_BRIEF, sessionTools } from './bridge'
import { claudeInstructions, findCodex, newUnmadeNote } from './codex-home'
import { OWN_CODEX_HOME } from './config'
import { HOST_MISSING, codexSearch, isWindows } from './host'
import { aside, fromThread, limitsOf, usageOf, type Item } from './events'
import { NEARLY, limitKey, limitText } from './usage'
import { trace } from './log'
import { newRun } from './runs'
import { activityLine, answerRequest, isOwnThread, onSubThread } from './threads'
import type { Agent, Conn, Rpc, Run, Sub, Thread } from './types'

/** A turn that does not begin: says why, and ends, on no server. */
export function failedRun($: EngineInterface, text: string): Run {
  const run = newRun($, newConn($, ''), () => run.fail(text))
  return run
}

/**
 * Thread settings: requests for leave go to Codex's own reviewer
 * (`auto_review`). The effort is also set on the thread, which Codex's
 * sub-agents run by.
 */
export function policyFor(hasApprovalPolicy: boolean, effort: string | undefined): Record<string, unknown> {
  return {
    ...(hasApprovalPolicy ? {} : { approvalPolicy: 'on-request' }),
    approvalsReviewer: 'auto_review',
    ...(effort === undefined ? {} : { config: { model_reasoning_effort: effort } }),
  }
}

/** A workspace root as roots compare: without a trailing separator; on Windows without case, either slash. */
const rootKey = (path: string, isWin: boolean): string =>
  isWin ? path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : path.replace(/\/+$/, '')

/**
 * The workspace roots a turn gives Codex: its own (`base`), then the
 * directories added to the Claude session (`added`) it lacks; undefined where
 * the thread has those now (`now`).
 */
export function rootsFor(base: string[], now: string[], added: string[], isWin: boolean): string[] | undefined {
  const keyOf = (root: string): string => rootKey(root, isWin)
  const roots = merged(base, added, keyOf)
  return roots.map(keyOf).join('\n') === now.map(keyOf).join('\n') ? undefined : roots
}

/** `roots` without those in `taken`. */
export function rootsWithout(roots: string[], taken: string[], isWin: boolean): string[] {
  const out = new Set(taken.map(root => rootKey(root, isWin)))
  return roots.filter(root => !out.has(rootKey(root, isWin)))
}

/** The directories added to the Claude session: `additionalDirectories`, `--add-dir`, `/add-dir`. */
async function addedDirs($: EngineInterface): Promise<string[]> {
  const rules = await $.state.get({ plugin: 'engine', key: 'rules' }).then(read => read.value, () => undefined)
  return rules?.directories.map(dir => dir.path) ?? []
}

/**
 * The prompt for Codex where it lacks earlier messages: those it has not taken
 * in yet, or (`isLost`) all of them, its thread being gone. Oldest first.
 */
export function afresh(said: string[], isLost: boolean): string {
  const why = isLost
    ? 'The thread you worked in before for this task could not be reopened, so you start afresh: what you did and found there is gone. Say so if what follows depends on it. Here is everything you have been asked in this task, oldest first; the last is what to do now.'
    : 'Messages for you that had not reached you yet, oldest first.'
  return [`(${why})`, ...said].join('\n\n---\n\n')
}

/**
 * What a Codex turn is given: the messages it has not taken in, oldest first.
 * `isCutOff`: the mod was reloaded in the middle of its last turn, of which
 * Codex itself says that it was interrupted on purpose, and that its commands
 * may still run.
 */
export function promptFor(pending: string[], isCutOff = false): string {
  const asked = pending.length > (isCutOff ? 0 : 1) ? afresh(pending, false) : (pending[0] ?? 'Nothing new has been asked of you: go on with the task.')
  return isCutOff
    ? `The program you run in was restarted, which cut your last turn off: nobody interrupted you on purpose. The commands and sub-agents running then were stopped.\n\n${asked}`
    : asked
}

/**
 * What Codex is told when a SubagentStop hook of the session kept the agent
 * from ending: the hook's output.
 */
export const hookSaid = (output: string): string =>
  `A SubagentStop hook of the Claude Code session kept your task from ending. Its output follows; it is not a message from the agent that delegated this task.\n\nStop hook feedback:\n${output}\n\nAddress the hook's output, then end your turn with your full final report again.`

/** A text as app-server takes it, for a turn's start or a steer. */
const inputOf = (text: string): Record<string, unknown>[] => [{ type: 'text', text, text_elements: [] }]

/**
 * A Codex turn on the agent's thread, started on its first pull, on `prompt`.
 * The server's messages come to its route, those of Codex's sub-agents'
 * threads too (threads.ts).
 */
function codexRun(
  $: EngineInterface,
  agent: Agent,
  agentId: string,
  conn: Conn,
  cwd: string,
  prompt: string,
): Run {
  if (conn.thread !== undefined) conn.thread.asked = conn.thread.contextTokens
  /** True once this turn has started; earlier token counts are a resumed thread's. */
  let isUnderWay = false

  /** A notification about the agent's own thread, or about none. */
  const onOwn = async (message: Rpc, item: Item | undefined, own: Thread): Promise<void> => {
    if (message.method === 'turn/started') isUnderWay = true
    // Codex's first item of the turn: it has taken in what it was given.
    if (isUnderWay && item !== undefined && agent.unsent.some(text => agent.given.includes(text))) {
      agent.unsent = untaken(agent)
      await remember($, agentId, agent)
    }
    if (message.method === 'turn/completed') own.turnId = undefined
    for (const ev of fromThread(message, own)) await run.push(ev)
  }

  /** The tokens of a request of Codex's, or of a sub-agent's: reported by the agent that shows it, else by this one. */
  const onTokens = (message: Rpc, isOwn: boolean, sub: Sub | undefined): void => {
    const { tokens, used } = usageOf(message.params ?? {})
    if (tokens === 0 || (isOwn && !isUnderWay)) return
    const { spent } = sub?.run === undefined ? agent : sub
    spent.push(used)
    const thread = isOwn ? conn.thread : sub
    if (thread === undefined) return
    thread.contextTokens = tokens
    // A count with no input is Codex's compacted context, sent before the compaction's item.
    if (used.input > 0) thread.asked = tokens
  }

  /** The person's usage limits: kept for /subcodex; one nearly used up gets a line, once per server. */
  const onLimits = async (message: Rpc): Promise<void> => {
    for (const limit of limitsOf(message.params ?? {})) {
      agent.limits.set(limitKey(limit), limit)
      if (limit.used >= NEARLY) await run.push({ ...aside(`Codex usage limit nearly used up: ${limitText(limit)}`), once: limitKey(limit) })
    }
  }

  /** The turns begun on threads Codex has not named: its reviewer's, or a sub-agent's, which it may name only after. */
  const unnamed = new Map<string, Rpc>()

  /** Every message of the server no request waits for: of the agent's own thread, of no thread, and of Codex's sub-agents' threads. */
  const route = async (message: Rpc): Promise<void> => {
    const id = message.params?.threadId as string | null | undefined
    const isOwn = isOwnThread(conn, id)
    const sub = isOwn ? undefined : conn.subs.get(String(id))
    const item = message.params?.item as Item | undefined
    // What a sub-agent does shows where the sub-agent is shown.
    const shown = sub?.run ?? run
    if (message.id !== undefined && message.method !== undefined) {
      await answerRequest($, conn, { ...message, id: message.id }, { run: shown, isOwn })
      return
    }
    if (item?.type === 'subAgentActivity') {
      const line = activityLine($, conn, message, item, id, agent)
      if (line !== undefined) await shown.push(line)
      const thread = String(item.agentThreadId)
      const begun = unnamed.get(thread)
      unnamed.delete(thread)
      return begun === undefined ? undefined : route(begun)
    }
    if (message.method === 'thread/tokenUsage/updated') return onTokens(message, isOwn, sub)
    if (message.method === 'account/rateLimits/updated') return onLimits(message)
    if (sub !== undefined) return onSubThread($, conn, sub, message, agent)
    if (!isOwn && message.method === 'turn/started') unnamed.set(String(id), message)
    if (isOwn && conn.thread !== undefined) await onOwn(message, item, conn.thread)
  }

  const begin = async (): Promise<void> => {
    const { bin, home, hasApprovalPolicy, isHostMissing } = await findCodex($)
    const { model, effort, serviceTier } = agent.settings
    run.isCut = conn.isStopped
    if (run.isCut) return run.push({ t: 'done' })
    if (!conn.isUp) {
      return run.fail(
        `Codex did not start. ${isHostMissing ? HOST_MISSING : `The subcodex mod runs \`${bin} app-server\`, and that server gave no answer: check that the Codex CLI is installed, on ${codexSearch($).where}, and recent enough to have \`app-server\`.`}`,
      )
    }
    if (!conn.isLoggedIn) {
      return run.fail(
        `Codex could not be logged in for this run. The subcodex mod uses the login of your own Codex (${home}/${OWN_CODEX_HOME}/auth.json), and that login is missing or no longer accepted${conn.loginError === undefined ? '' : ` (Codex: ${conn.loginError})`}. Open Codex, or run \`codex login\`, then try again.`,
      )
    }
    // Said once a session: which of the mod's links could not be made.
    const unmade = newUnmadeNote($)
    if (unmade !== undefined) await run.push(aside(unmade))
    let asked = prompt
    if (conn.thread === undefined) {
      const settings = { ...policyFor(hasApprovalPolicy, effort), model, serviceTier }
      let id: string | undefined
      let opened: Rpc | undefined
      if (agent.threadId !== undefined) {
        opened = await request($, conn, 'thread/resume', {
          threadId: agent.threadId,
          // The thread's earlier turns stay with Codex: the mod reads none of them.
          excludeTurns: true,
          ...settings,
        })
        id = opened.result?.thread?.id as string | undefined
        trace($, `resume ${agent.threadId}: ${id === undefined ? `failed (${opened.error?.message})` : 'ok'}`)
      }
      if (id === undefined) {
        opened = await request($, conn, 'thread/start', {
          cwd,
          ...settings,
          dynamicTools: sessionTools(await $.tool.list()),
          developerInstructions: [CODEX_BRIEF, ...(await claudeInstructions($))].join('\n\n'),
        })
        id = opened.result?.thread?.id as string | undefined
        if (id === undefined) return run.fail(`Codex could not open a thread: ${opened.error?.message ?? 'no thread in the answer'}`)
        agent.roots = []
        // The earlier thread is gone: the new one gets every message.
        if (agent.threadId !== undefined) {
          await run.push(aside("Codex could not reopen this agent's earlier thread: it goes on in a new one, with what it was asked but without what it did"))
          const said = await saidTo($, agentId)
          asked = afresh([...said, ...agent.given.filter(text => !said.some(one => text.includes(one)))], true)
        }
      }
      conn.thread = { id, turnId: undefined, contextTokens: undefined, asked: undefined }
      conn.route = route
      // A reopened thread's roots hold those the mod added (`agent.roots`): Codex's own are the rest.
      const given = opened?.result?.runtimeWorkspaceRoots
      conn.roots = Array.isArray(given) ? { base: rootsWithout(given, agent.roots, isWindows($)), now: given } : undefined
      agent.threadId = id
      await remember($, agentId, agent)
      trace(
        $,
        `thread ${id}: model ${opened?.result?.model}, service tier ${opened?.result?.serviceTier}, approvals ${opened?.result?.approvalPolicy}/${opened?.result?.approvalsReviewer}, sandbox ${JSON.stringify(opened?.result?.sandbox?.type ?? opened?.result?.sandbox)}`,
      )
    }
    const roots = conn.roots === undefined ? undefined : rootsFor(conn.roots.base, conn.roots.now, await addedDirs($), isWindows($))
    if (roots !== undefined) trace($, `workspace roots ${JSON.stringify(roots)}`)
    const begun = await request($, conn, 'turn/start', {
      threadId: conn.thread.id,
      input: inputOf(asked),
      model,
      effort,
      serviceTier,
      runtimeWorkspaceRoots: roots,
    })
    if (begun.error !== undefined) return run.fail(`Codex could not start the turn: ${begun.error.message ?? 'unknown error'}`)
    conn.thread.turnId = begun.result?.turn?.id as string | undefined
    if (roots !== undefined && conn.roots !== undefined) {
      conn.roots.now = roots
      agent.roots = rootsWithout(roots, conn.roots.base, isWindows($))
      await remember($, agentId, agent)
    }
  }

  const run = newRun($, conn, begin)
  // This turn's run takes the thread's messages from here, a later turn's after it.
  if (conn.thread !== undefined) conn.route = route
  return run
}

/**
 * Passes a message for the agent into Codex's turn in flight; once Codex
 * answers that it took it, it is no longer pending. Returns whether there was
 * a turn to pass it to.
 */
export async function steer($: EngineInterface, agentId: string, agent: Agent, text: string): Promise<boolean> {
  const { conn } = agent
  const thread = conn?.thread
  if (conn === undefined || thread?.turnId === undefined || conn.hasEnded) return false
  const id = conn.nextId++
  // The answer is read by whichever reader is reading the server.
  conn.waiting.set(id, async answer => {
    if (answer.error !== undefined) return
    agent.unsent = agent.unsent.filter(one => one !== text)
    await remember($, agentId, agent)
  })
  await send($, conn, { id, method: 'turn/steer', params: { threadId: thread.id, expectedTurnId: thread.turnId, input: inputOf(text) } })
  return true
}

/**
 * Starts the agent's next Codex turn on its server, opening one if none is up.
 * `pending`: the messages the turn gives Codex, as `prompt`.
 */
export async function startTurn(
  $: EngineInterface,
  agent: Agent,
  agentId: string,
  pending: string[],
  prompt: string,
): Promise<Run> {
  agent.limits.clear()
  agent.unsent = merged(agent.unsent, pending)
  agent.given = pending
  await remember($, agentId, agent)
  const { bin, home } = await findCodex($)
  // The call's directory, else the agent's own (its worktree, where isolated).
  const cwd = agent.cwd ?? (await $.session.cwd())
  if (agent.conn?.hasEnded === true) {
    await closeConn($, agent.conn, false)
    agent.conn = undefined
  }
  try {
    agent.conn ??= await openConn($, bin, home)
  } catch (error) {
    return failedRun($, `Codex could not be started: ${error instanceof Error ? error.message : String(error)}`)
  }
  return codexRun($, agent, agentId, agent.conn, cwd, prompt)
}
