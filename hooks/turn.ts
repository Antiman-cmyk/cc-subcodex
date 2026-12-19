import type { EngineInterface } from 'claude-code'

import { merged, remember, untaken } from './agents'
import { closeConn, isAbort, openConn, request, send } from './app-server'
import { CODEX_BRIEF, RESULT, toolsFor } from './bridge'
import { claudeInstructions, findCodex } from './codex-home'
import { OWN_CODEX_HOME } from './config'
import { HOST_MISSING, codexSearch, isWindows } from './host'
import { fromServer, fromThread, newSeen, usageOf, type Item } from './events'
import { NEARLY, limitKey, limitText } from './usage'
import { trace } from './log'
import { newRun } from './runs'
import { activityLine, actorOf, answerRequest, isOwnThread, onSubThread, stillRunning } from './threads'
import type { Agent, Conn, Ev, Rpc, Run } from './types'
import { newUnmadeNote } from './codex-home'

/** A turn that could not begin: says why, and ends. */
function failedRun(text: string): Run {
  const ready: Ev[] = [{ t: 'text', text }, { t: 'done' }]
  return {
    pull: async () => ready.shift() ?? { t: 'done' },
    push: async () => undefined,
    isOver: () => ready.length === 0,
    end: () => undefined,
    buffered: [],
    tools: new Map(),
    background: new Map(),
    edits: new Map(),
    calls: new Map(),
    reply: async () => undefined,
    said: { closing: '', last: '', lastOwn: undefined, lastText: undefined },
  }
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
  const roots = [...base]
  const seen = new Set(base.map(root => rootKey(root, isWin)))
  for (const dir of added) {
    if (seen.has(rootKey(dir, isWin))) continue
    seen.add(rootKey(dir, isWin))
    roots.push(dir)
  }
  const same = roots.map(root => rootKey(root, isWin)).join('\n') === now.map(root => rootKey(root, isWin)).join('\n')
  return same ? undefined : roots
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

/** Item kinds that get no line of their own (shown otherwise, or not at all). */
const SILENT = [
  'userMessage',
  'hookPrompt',
  'reasoning',
  'agentMessage',
  'collabAgentToolCall',
  'dynamicToolCall',
]

/**
 * The prompt for Codex where it lacks earlier messages: those it has not taken
 * in yet, or (`isLost`) all of them, its thread being gone. Oldest first.
 */
export function afresh(said: string[], isLost: boolean): string {
  const why = isLost
    ? 'The thread you worked in before for this task could not be reopened, so you start afresh: what you did and found there is gone. Say so if what follows depends on it. Here is everything you have been asked in this task'
    : 'Messages for you that had not reached you yet'
  return [`(${why}, oldest first; the last is what to do now.)`, ...said].join('\n\n---\n\n')
}

/**
 * What a Codex turn is given: the messages it has not taken in, oldest first;
 * `isLate` for those sent as its last turn was ending.
 */
export function promptFor(pending: string[], isLate: boolean): string {
  if (isLate) {
    return `Messages from the agent that delegated this task, sent as you were finishing, which you had not seen:\n\n${pending.join('\n\n---\n\n')}`
  }
  return pending.length > 1 ? afresh(pending, false) : (pending[0] ?? '')
}

/**
 * What Codex is told when a SubagentStop hook of the session kept the agent
 * from ending: the hook's output, and `then`, what it does after.
 */
export const hookSaid = (output: string, then: string): string =>
  `A SubagentStop hook of the Claude Code session kept your task from ending. Its output follows; it is not a message from the agent that delegated this task.\n\nStop hook feedback:\n${output}\n\nAddress the hook's output, then ${then}.`

/**
 * A Codex turn on the agent's thread, started on its first pull, on
 * `prompt`. `said` is all the agent was told, oldest first.
 * The server's messages come to its route, those of Codex's sub-agents'
 * threads too (threads.ts).
 */
function codexRun(
  $: EngineInterface,
  agent: Agent,
  agentId: string,
  conn: Conn,
  cwd: string,
  said: string[],
  prompt: string,
): Run {
  const seen = newSeen()
  /** True once this turn has started; earlier token counts are a resumed thread's. */
  let isUnderWay = false
  /** The tokens Codex's context held at its latest request to its model: the size a compaction starts from. */
  let asked = conn.contextTokens

  const fail = async (text: string): Promise<void> => {
    await run.push({ t: 'text', text })
    await run.push({ t: 'done' })
  }
  /** Says in the agent's transcript, once a session, which of the mod's links could not be made. */
  const tellUnmade = async (): Promise<void> => {
    if (run.isOver()) return
    const note = newUnmadeNote($)
    if (note !== undefined) await run.push({ t: 'text', text: `[${note}]`, isAside: true })
  }

  /** A notification about the agent's own thread, or about none. */
  const onOwn = async (message: Rpc, item: Item | undefined): Promise<void> => {
    if (message.method === 'turn/started') isUnderWay = true
    // Codex's first item of the turn: it has taken in what it was given.
    if (isUnderWay && item !== undefined && agent.unsent.some(text => agent.given.includes(text))) {
      agent.unsent = untaken(agent)
      await remember($, agentId, agent)
    }
    if (message.method === 'turn/completed') conn.turnId = undefined
    const events = [...fromServer(message), ...fromThread(message, seen)]
    for (const ev of events) {
      if (ev.t === 'usage') {
        if (!isUnderWay) continue
        if (ev.tokens > 0) {
          conn.contextTokens = ev.tokens
          agent.spent.push(ev.used)
          // A count with no input is Codex's compacted context, sent before the compaction's item.
          if (ev.used.input > 0) asked = ev.tokens
        }
      }
      await run.push(ev.t === 'compacted' ? { ...ev, tokens: asked } : ev)
      if (ev.t !== 'limits') continue
      // A limit nearly used up gets a line, once per server.
      for (const limit of ev.limits) {
        if (limit.used < NEARLY || conn.warned.has(limitKey(limit))) continue
        conn.warned.add(limitKey(limit))
        await run.push({ t: 'text', text: `[Codex usage limit nearly used up: ${limitText(limit)}]`, isAside: true })
      }
    }
    if (message.method === 'item/completed' && events.length === 0 && !SILENT.includes(item?.type ?? '')) {
      trace($, `not shown: a ${item?.type} item of Codex's`)
    }
  }

  /** Every message of the server: of the agent's own thread, of no thread, and of Codex's sub-agents' threads. */
  const route = async (message: Rpc): Promise<void> => {
    const thread = message.params?.threadId as string | null | undefined
    const isOwn = isOwnThread(conn, thread)
    const item = message.params?.item as Item | undefined
    if (message.id !== undefined && message.method !== undefined) {
      await answerRequest($, conn, { ...message, id: message.id }, { run, actor: actorOf(conn, thread), isOwn })
      return
    }
    if (item?.type === 'subAgentActivity') {
      const line = activityLine($, conn, message, item, thread)
      if (line !== undefined) await run.push(line)
      return
    }
    if (!isOwn) {
      // A sub-agent's request: its tokens are reported as the agent's.
      if (message.method === 'thread/tokenUsage/updated') {
        const { tokens, used } = usageOf(message.params ?? {})
        if (tokens > 0) agent.spent.push(used)
      }
      onSubThread(conn, String(thread), message)
      return
    }
    if (message.method === 'turn/completed') {
      for (const line of stillRunning(conn)) await run.push(line)
    }
    if (message.id !== undefined) {
      // A steer's answer: a message Codex took is no longer pending.
      const text = conn.steers.get(Number(message.id))
      conn.steers.delete(Number(message.id))
      if (message.error === undefined && text !== undefined) {
        agent.unsent = agent.unsent.filter(one => one !== text)
        await remember($, agentId, agent)
      }
      return
    }
    await onOwn(message, item)
  }

  const begin = async (): Promise<void> => {
    const { bin, home, hasApprovalPolicy, isHostMissing } = await findCodex($)
    const { model, effort, serviceTier } = agent.settings
    if (conn.isStopped) {
      run.end()
      return
    }
    if (!conn.isUp && isHostMissing) {
      await fail(`Codex did not start. ${HOST_MISSING}`)
      return
    }
    if (!conn.isUp) {
      await fail(
        `Codex did not start. The subcodex mod runs \`${bin} app-server\`, and that server gave no answer: check that the Codex CLI is installed, on ${codexSearch($).where}, and recent enough to have \`app-server\`.`,
      )
      return
    }
    if (!conn.isLoggedIn) {
      await fail(
        `Codex could not be logged in for this run. The subcodex mod uses the login of your own Codex (${home}/${OWN_CODEX_HOME}/auth.json), and that login is missing or no longer accepted${conn.loginError === undefined ? '' : ` (Codex: ${conn.loginError})`}. Open Codex, or run \`codex login\`, then try again.`,
      )
      return
    }
    await tellUnmade()
    let asked = prompt
    if (conn.threadId === undefined) {
      const policy = policyFor(hasApprovalPolicy, effort)
      let id: string | undefined
      let opened: Rpc | undefined
      if (agent.threadId !== undefined) {
        opened = await request($, conn, 'thread/resume', {
          threadId: agent.threadId,
          ...policy,
          ...(model === undefined ? {} : { model }),
          ...(serviceTier === undefined ? {} : { serviceTier }),
        })
        id = opened.result?.thread?.id as string | undefined
        trace($, `resume ${agent.threadId}: ${id === undefined ? `failed (${opened.error?.message})` : 'ok'}`)
      }
      if (id === undefined) {
        opened = await request($, conn, 'thread/start', {
          cwd,
          ...policy,
          dynamicTools: toolsFor(agent.outputSchema, await $.tool.list()),
          developerInstructions: [CODEX_BRIEF, ...(await claudeInstructions($, home)), ...(agent.outputSchema === undefined ? [] : [`This workflow requires a structured result. Complete the task, then call ${RESULT} with the result, instead of ending with a prose report. The native workflow validates it; correct any errors returned by that tool.`])].join('\n\n'),
          ...(model === undefined ? {} : { model }),
          ...(serviceTier === undefined ? {} : { serviceTier }),
        })
        id = opened.result?.thread?.id as string | undefined
        if (id === undefined) {
          await fail(`Codex could not open a thread: ${opened.error?.message ?? 'no thread in the answer'}`)
          return
        }
        agent.roots = []
        // The earlier thread is gone: the new one gets every message.
        if (agent.threadId !== undefined) {
          await run.push({
            t: 'text',
            text: "[Codex could not reopen this agent's earlier thread: it goes on in a new one, with what it was asked but without what it did]",
            isAside: true,
          })
          asked = afresh(said, true)
        }
      }
      conn.threadId = id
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
      threadId: conn.threadId,
      input: [{ type: 'text', text: asked, text_elements: [] }],
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      ...(roots === undefined ? {} : { runtimeWorkspaceRoots: roots }),
    })
    if (begun.error !== undefined) {
      await fail(`Codex could not start the turn: ${begun.error.message ?? 'unknown error'}`)
      return
    }
    conn.turnId = begun.result?.turn?.id as string | undefined
    if (roots !== undefined && conn.roots !== undefined) {
      conn.roots.now = roots
      agent.roots = rootsWithout(roots, conn.roots.base, isWindows($))
      await remember($, agentId, agent)
    }
  }

  const run = newRun($, conn, {
    begin,
    onEnd: async () => fail('Codex app-server ended before the turn did.'),
  })
  // This turn's run takes the thread's messages from here, a later turn's after it.
  if (conn.threadId !== undefined) conn.route = route

  const pull = run.pull
  run.pull = async isCuttable => {
    try {
      return await pull()
    } catch (error) {
      // A read cut short takes nothing from the server: a later pull reads on.
      if (isCuttable === true && isAbort(error)) throw error
      conn.hasEnded = true
      if (!isAbort(error)) await fail(`The connection to Codex failed: ${error instanceof Error ? error.message : String(error)}`)
      run.end()
      const ev = await pull().catch(() => undefined)
      return ev ?? { t: 'done' }
    }
  }
  return run
}

/**
 * Passes a message for the agent into Codex's turn in flight, and keeps it in
 * `conn.steers` until Codex answers. `isFramed`: the text says who sent it;
 * otherwise it is said to be from the agent's caller. Returns whether there
 * was a turn to pass it to.
 */
export async function steer(
  $: EngineInterface,
  conn: Conn,
  text: string,
  isFramed = false,
): Promise<boolean> {
  const id = conn.nextId++
  if (conn.threadId === undefined || conn.turnId === undefined || conn.hasEnded) return false
  conn.steers.set(id, text)
  // The response is read by whichever reader is reading the server.
  await send($, conn, {
    id,
    method: 'turn/steer',
    params: {
      threadId: conn.threadId,
      expectedTurnId: conn.turnId,
      input: [
        {
          type: 'text',
          text: isFramed ? text : `A message from the agent that delegated this task, sent while you were working:\n${text}`,
          text_elements: [],
        },
      ],
    },
  })
  return true
}

/**
 * Starts the agent's next Codex turn on its server, opening one if none is up.
 * `said` is all the agent was told, oldest first; `pending` the messages the
 * turn gives Codex, as `prompt`.
 */
export async function startTurn(
  $: EngineInterface,
  agent: Agent,
  agentId: string,
  said: string[],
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
    return failedRun(
      `Codex could not be started: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const run = codexRun($, agent, agentId, agent.conn, cwd, said, prompt)
  const pull = run.pull
  run.pull = async isCuttable => {
    const ev = await pull(isCuttable)
    if (ev.t === 'limits') for (const limit of ev.limits) agent.limits.set(limitKey(limit), limit)
    return ev
  }
  return run
}
