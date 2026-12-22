import { MESSAGE } from './bridge'
import { isEditable } from './edits'
import type { Ev, Limit, Rpc, Tokens } from './types'

/** Per thread: messages that were streamed, and those marked as the final answer. */
export type Seen = { streamed: Set<string>; closing: Set<string> }

export const newSeen = (): Seen => ({ streamed: new Set(), closing: new Set() })

/** One of Codex's parsed reads of a command: what it reads, lists or searches. */
export type CommandAction = { type?: string; command?: string; name?: string; path?: string | null; query?: string | null }

export type Item = {
  id?: string
  type?: string
  text?: string
  // Whether a message is said along the way or is the final answer: `agentMessage`.
  // `delivery` is `async` for one Codex sent while it works (a message, a question it does not wait on).
  phase?: string | null
  delivery?: string | null
  command?: string
  commandActions?: CommandAction[] | null
  aggregatedOutput?: string | null
  exitCode?: number | null
  changes?: { path?: string; kind?: { type?: string; move_path?: string | null }; diff?: string }[]
  // A tool of Codex's own (an MCP server's): `mcpToolCall`.
  server?: string
  tool?: string
  status?: string
  arguments?: unknown
  error?: { message?: string } | null
  // A web search of Codex's: `webSearch`, with what it found.
  query?: string
  action?: { type?: string; url?: string; pattern?: string } | null
  results?: { title?: string; url?: string }[] | null
  // A sub-agent of Codex's own started, ended, or messaged: `subAgentActivity`.
  kind?: string
  agentThreadId?: string
  agentPath?: string
  model?: string | null
  reasoningEffort?: string | null
  // An image Codex looked at (`imageView`) or made (`imageGeneration`).
  path?: string
  savedPath?: string | null
  revisedPrompt?: string | null
  // How long Codex waited: `sleep`.
  durationMs?: number
}

/** A bracketed line about what Codex did; not Codex's own words. */
export const aside = (text: string, id?: string): Ev => ({ t: 'text', text: `[${text}]`, id, isAside: true })

export const cut = (text: string, most: number): string =>
  text.length > most ? `${text.slice(0, most)}…` : text

/** How many results of a web search are named. */
const RESULTS = 5

/** The action Codex's reviewer judged, in a few words. */
function actionText(action: Record<string, unknown> | undefined): string {
  switch (action?.type) {
    case 'command':
      return `the command \`${cut(String(action.command ?? ''), 200)}\``
    case 'execve':
      return `running \`${cut([action.program, ...((action.argv as unknown[] | undefined) ?? [])].join(' '), 200)}\``
    case 'applyPatch':
      return `an edit of ${((action.files as unknown[] | undefined) ?? []).join(', ')}`
    case 'networkAccess':
      return `network access to ${String(action.host ?? action.target ?? '?')}`
    case 'mcpToolCall':
      return `its tool ${String(action.server ?? '?')}.${String(action.toolName ?? '?')}`
    case 'writeStdin':
      return 'input to a running command'
    case 'requestPermissions':
      return `more permissions${action.reason == null ? '' : ` (${String(action.reason)})`}`
    default:
      return 'an action'
  }
}

/** What Codex made of a command: what it reads, lists or searches; undefined where it could not tell. */
export function actionsText(actions: readonly CommandAction[] | null | undefined): string | undefined {
  if (actions == null || actions.length === 0) return undefined
  const parts: string[] = []
  for (const action of actions) {
    if (action.type === 'read' && (action.name ?? action.path) != null) parts.push(`Read ${action.name ?? action.path}`)
    else if (action.type === 'listFiles') parts.push(`List ${action.path ?? 'files'}`)
    else if (action.type === 'search' && action.query != null) parts.push(`Search ${action.query}${action.path == null ? '' : ` in ${action.path}`}`)
    else return undefined
  }
  return cut(parts.join(', '), 120)
}

/** One app-server notification about the agent's own thread -> its events. */
export function fromThread(message: Rpc, seen: Seen): Ev[] {
  const params = message.params ?? {}
  const item = params.item as Item | undefined
  const { streamed, closing } = seen

  if (message.method === 'item/started' && item?.type === 'agentMessage') {
    if (item.phase === 'final_answer' && item.delivery !== 'async' && item.id !== undefined) closing.add(item.id)
    return []
  }
  if (message.method === 'item/agentMessage/delta') {
    const id = String(params.itemId)
    streamed.add(id)
    return [{ t: 'text', text: String(params.delta ?? ''), id, ...(closing.has(id) ? { isClosing: true } : {}) }]
  }
  if (
    message.method === 'item/reasoning/summaryTextDelta' ||
    message.method === 'item/reasoning/textDelta'
  ) {
    return [{ t: 'thinking', text: String(params.delta ?? ''), id: String(params.itemId) }]
  }
  if (message.method === 'item/started' && item?.type === 'reasoning') return [{ t: 'responding' }]
  if (message.method === 'item/started' && item?.type === 'commandExecution') {
    const description = actionsText(item.commandActions)
    return [{ t: 'cmd', id: item.id ?? '', command: item.command ?? '', ...(description === undefined ? {} : { description }) }]
  }
  if (message.method === 'item/completed' && item !== undefined) return completedItem(item, streamed)
  if (message.method === 'item/commandExecution/outputDelta') {
    return [{ t: 'cmd_output', id: String(params.itemId ?? ''), text: String(params.delta ?? '') }]
  }
  if (message.method === 'thread/tokenUsage/updated') {
    const { tokens, used } = usageOf(params)
    return [{ t: 'usage', tokens, used }]
  }
  if (message.method === 'turn/plan/updated') {
    const steps = (params.plan ?? []) as { step?: string; status?: string }[]
    if (steps.length === 0) return []
    const lines = steps.map(
      one =>
        `- [${one.status === 'completed' ? 'x' : ' '}] ${one.step ?? ''}${one.status === 'inProgress' ? ' (in progress)' : ''}`,
    )
    const why = params.explanation == null || params.explanation === '' ? '' : ` ${String(params.explanation)}`
    return [{ t: 'text', text: `[Codex's plan]${why}\n${lines.join('\n')}`, isAside: true }]
  }
  if (message.method === 'item/autoApprovalReview/completed') {
    // Codex's reviewer judged a request for leave. (`guardianWarning` repeats it.)
    const review = (params.review ?? {}) as { status?: string; riskLevel?: string | null; rationale?: string | null }
    const verdict =
      review.status === 'approved'
        ? 'allowed'
        : review.status === 'denied'
          ? 'refused'
          : review.status === 'timedOut'
            ? 'did not answer in time on'
            : undefined
    if (verdict === undefined) return []
    const risk = review.riskLevel == null ? '' : ` (risk ${review.riskLevel})`
    const why = review.rationale == null || review.rationale === '' ? '' : `: ${cut(review.rationale, 300)}`
    return [aside(`Codex's own reviewer ${verdict} ${actionText(params.action as Record<string, unknown>)}${risk}${why}`)]
  }
  if (message.method === 'hook/completed') {
    // A hook of Codex's config ran: how it ended, and what it said.
    const hook = (params.run ?? {}) as {
      id?: string
      eventName?: string
      status?: string
      statusMessage?: string | null
      entries?: { kind?: string; text?: string }[] | null
    }
    const name = (hook.eventName ?? '').replace(/^./, first => first.toUpperCase())
    const label = hook.statusMessage == null || hook.statusMessage === '' ? '' : ` (${hook.statusMessage})`
    const ended = hook.status === 'completed' ? 'ran' : (hook.status ?? 'ended')
    const said = (hook.entries ?? [])
      .filter(entry => (entry.text ?? '') !== '')
      .map(entry => `\n- ${entry.kind ?? 'output'}: ${cut(entry.text ?? '', 300)}`)
    if (hook.status === 'completed' && said.length === 0) return []
    return [aside(`Codex's ${name} hook${label} ${ended}${said.join('')}`, hook.id)]
  }
  if (message.method === 'model/rerouted') {
    return [
      aside(
        `Codex's service moved this turn from ${String(params.fromModel)} to ${String(params.toModel)} (${String(params.reason ?? 'no reason given')})`,
      ),
    ]
  }
  if (message.method === 'model/safetyBuffering/updated') {
    // The service holds a response back for a safety check, and later lets it go.
    const model = String(params.model ?? 'the model')
    if (params.showBufferingUi !== true) return [aside(`Codex's service released the response of ${model}`)]
    const named = (label: string, values: unknown): string[] =>
      Array.isArray(values) && values.length > 0 ? [`${label}: ${values.map(String).join(', ')}`] : []
    const about = [...named('use cases', params.useCases), ...named('reasons', params.reasons)]
    const faster = params.fasterModel == null ? '' : `; it names ${String(params.fasterModel)} as a faster model to retry with`
    return [
      aside(`Codex's service is holding back the response of ${model} for a safety check${about.length === 0 ? '' : ` (${about.join('; ')})`}${faster}`),
    ]
  }
  if (message.method === 'warning') {
    const said = String(params.message ?? '')
    return [{ t: 'text', text: `[Codex warning: ${said}]`, isAside: true, once: said }]
  }
  if (message.method === 'error') {
    // Errors the server retries itself are not shown.
    if (params.willRetry === true) return []
    return [{ t: 'text', text: `Codex error: ${String(params.error?.message ?? 'unknown')}` }]
  }
  if (message.method === 'turn/completed') {
    const turn = params.turn as { status?: string; error?: { message?: string } } | undefined
    return turn?.status === 'failed'
      ? [
          { t: 'text', text: `Codex turn failed: ${turn.error?.message ?? 'unknown error'}` },
          { t: 'done' },
        ]
      : [{ t: 'done' }]
  }
  return []
}

/**
 * A completed item of the agent's own thread -> its events. Every kind of item
 * Codex's server reports (the 19 of Codex 0.179) is named here.
 */
function completedItem(item: Item, streamed: Set<string>): Ev[] {
  switch (item.type) {
    // Shown otherwise: the task as the agent was given it, context a hook of
    // Codex's added, thinking as it streamed, a tool of the mod's (as Codex
    // asked for it), and sub-agents' starts, ends and the waits for them
    // (threads.ts).
    case 'userMessage':
    case 'hookPrompt':
    case 'reasoning':
    case 'dynamicToolCall':
    case 'subAgentActivity':
    case 'collabAgentToolCall':
      return []
    case 'agentMessage':
      // A message Codex sent while it works goes to the agent's caller, as message_parent's do.
      if (item.delivery === 'async') return [{ t: 'ctool', name: MESSAGE, args: { message: item.text ?? '' } }]
      return streamed.has(item.id ?? '')
        ? []
        : [{ t: 'text', text: item.text ?? '', id: item.id, ...(item.phase === 'final_answer' ? { isClosing: true } : {}) }]
    case 'commandExecution':
      return [{ t: 'cmd_done', id: item.id ?? '', output: item.aggregatedOutput ?? '', exitCode: item.exitCode ?? null }]
    case 'fileChange': {
      const changes = item.changes ?? []
      const id = item.id ?? ''
      const isApplied = item.status !== 'failed' && item.status !== 'declined'
      // Applied updates in place and new files are edit rows, one per file.
      if (isApplied && changes.length > 0 && changes.every(isEditable)) {
        return changes.map((change, at): Ev => ({
          t: 'edit',
          id: changes.length === 1 ? id : `${id}_${at}`,
          path: change.path ?? '',
          kind: change.kind?.type === 'add' ? 'add' : 'update',
          diff: change.diff ?? '',
        }))
      }
      // Anything else (a delete, a move, a failure) is a command row whose output is the diff.
      const diff = changes
        .map(change => `${change.kind?.type ?? 'update'} ${change.path}\n${change.diff ?? ''}`)
        .join('\n')
        .slice(0, 8000)
      return [
        { t: 'cmd', id, command: `apply_patch  # ${changes.map(change => change.path).join(', ')}` },
        {
          t: 'cmd_done',
          id,
          output: isApplied ? diff : `The edit was ${item.status === 'declined' ? 'declined' : 'not applied'}.\n${diff}`,
          exitCode: isApplied ? 0 : 1,
        },
      ]
    }
    // The rest, one line each.
    case 'mcpToolCall': {
      const asked = cut(JSON.stringify(item.arguments ?? {}), 300)
      const failed = item.status === 'failed' ? ` failed: ${item.error?.message ?? 'no reason given'}` : ''
      return [aside(`Codex used its own tool ${item.server ?? '?'}.${item.tool ?? '?'} ${asked}${failed}`, item.id)]
    }
    case 'webSearch': {
      const what =
        item.action?.type === 'open_page'
          ? `opened ${item.action.url ?? 'a page'}`
          : item.action?.type === 'find_in_page'
            ? `looked for "${item.action.pattern ?? ''}" in ${item.action.url ?? 'a page'}`
            : `searched the web: ${item.query ?? ''}`
      const found = (item.results ?? [])
        .filter(one => typeof one.url === 'string')
        .slice(0, RESULTS)
        .map(one => `\n- ${one.title ?? one.url} ${one.title === undefined ? '' : `(${one.url})`}`.trimEnd())
      const more = (item.results ?? []).length - found.length
      return [aside(`Codex ${what}${found.length === 0 ? '' : `; it found:${found.join('')}${more > 0 ? `\n- and ${more} more` : ''}`}`, item.id)]
    }
    case 'plan':
      return (item.text ?? '') === '' ? [] : [{ t: 'text', text: `[Codex's plan]\n${item.text}`, id: item.id, isAside: true }]
    case 'imageView':
      return [aside(`Codex looked at the image ${item.path ?? '?'}`, item.id)]
    case 'imageGeneration': {
      const about = item.revisedPrompt == null ? '' : `: ${cut(item.revisedPrompt, 200)}`
      return [aside(item.savedPath == null ? `Codex generated an image${about}` : `Codex generated an image, saved at ${item.savedPath}${about}`, item.id)]
    }
    case 'sleep':
      return [aside(`Codex waited ${Math.round((item.durationMs ?? 0) / 1000)} s`, item.id)]
    case 'contextCompaction':
      return [{ t: 'compacted' }]
    // Never seen on the mod's threads (it starts no review, and Codex reports
    // the output of its tools otherwise), and kinds a later Codex adds: nothing.
    case 'functionCallOutput':
    case 'enteredReviewMode':
    case 'exitedReviewMode':
    default:
      return []
  }
}

/**
 * A thread's latest request to its model (`thread/tokenUsage/updated`): the
 * tokens it held (`totalTokens`), and what it used. Codex counts the cached
 * parts within the input, and reasoning within the output.
 */
export function usageOf(params: Record<string, unknown>): { tokens: number; used: Tokens } {
  const last = ((params.tokenUsage as { last?: unknown } | undefined)?.last ?? {}) as Record<string, unknown>
  const count = (key: string): number => (typeof last[key] === 'number' && Number.isFinite(last[key]) ? Math.max(0, last[key] as number) : 0)
  return {
    tokens: count('totalTokens'),
    used: { input: count('inputTokens'), cached: count('cachedInputTokens'), cacheWrite: count('cacheWriteInputTokens'), output: count('outputTokens') },
  }
}

/** One app-server notification about no thread (usage limits, config warnings) -> events. */
export function fromServer(message: Rpc): Ev[] {
  const params = message.params ?? {}
  if (message.method === 'account/rateLimits/updated') {
    const snapshot = (params.rateLimits ?? {}) as Record<string, unknown>
    const name = (snapshot.limitName ?? undefined) as string | undefined
    const limits: Limit[] = []
    for (const key of ['primary', 'secondary']) {
      const one = snapshot[key] as
        | { usedPercent?: number; windowDurationMins?: number | null; resetsAt?: number | null }
        | null
        | undefined
      if (typeof one?.usedPercent !== 'number') continue
      limits.push({
        name,
        minutes: one.windowDurationMins ?? undefined,
        resetsAt: one.resetsAt ?? undefined,
        used: one.usedPercent,
      })
    }
    return limits.length === 0 ? [] : [{ t: 'limits', limits }]
  }
  if (message.method === 'configWarning') {
    const said = String(params.summary ?? '')
    const details = params.details == null || params.details === '' ? '' : ` ${cut(String(params.details), 300)}`
    return [{ t: 'text', text: `[Codex config warning: ${said}${details}]`, isAside: true, once: said }]
  }
  return []
}

/**
 * The name a sub-agent of Codex's is shown by: its path below Codex's own
 * (`/root/counter` is `counter`); `unnamed` for one whose path is not known.
 */
export function subName(path: string | undefined): string {
  const name = (path ?? '').replace(/^\/root(?:\/|$)/, '')
  return name === '' ? 'unnamed' : name
}
