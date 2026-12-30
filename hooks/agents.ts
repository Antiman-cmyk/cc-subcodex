import type { EngineInterface } from 'claude-code'

import { findCodex, jsonOf } from './codex-home'
import { AGENTS_DIR, COMPACT_MARK, FAST_TIER, LEVELS, OWN_MODEL } from './config'
import type { Agent, Conn, Settings, Sub } from './types'

/** This session's Codex agents, by agent id. */
export const agents = new Map<string, Agent>()

export const newAgent = (
  settings: Settings,
  mode: string | undefined,
  cwd: string | undefined,
): Agent => ({
  settings,
  mode,
  cwd,
  caller: undefined,
  run: undefined,
  after: undefined,
  hookOutput: '',
  turnId: undefined,
  turns: 0,
  threadId: undefined,
  roots: [],
  conn: undefined,
  subName: undefined,
  sub: undefined,
  limits: new Map(),
  spent: [],
  turnReport: '',
  unsent: [],
  given: [],
  message: undefined,
})

/** Has an agent show a sub-agent of Codex's own, from the server that runs it. */
export function showSub(agent: Agent, conn: Conn, sub: Sub): void {
  Object.assign(agent, { conn, sub, subName: sub.name, threadId: sub.id, spent: sub.spent })
}

/**
 * Reads what a prompt begins with for the mod, and the task after it: a quote,
 * `> @codex [<model>] [<level>] [fast]`, with the directory to work in on its
 * second line, `> <path>`. Also without the quote, and with the values as
 * `model=`, `effort=` and `cwd=` on the one line, one with spaces in double
 * quotes. The mod itself names a sub-agent's thread there (`thread=<id>`).
 */
export function readDirective(prompt: string): { asked: Settings; cwd: string | undefined; thread: string | undefined; rest: string } {
  const asked: Settings = { model: undefined, effort: undefined }
  let cwd: string | undefined
  let thread: string | undefined
  const found = /^\s*(?:> *)?@codex\b([^\n]*)(?:\n> *(["'`]?(?:~|\/|[A-Za-z]:[\\/])[^\n]*))?(?:\s*\n)?/.exec(prompt)
  if (found === null) return { asked, cwd, thread, rest: prompt }
  const [whole, words = '', path] = found
  for (const [, key, quoted, bare] of words.matchAll(/(?:(\w+)=)?(?:["`]([^"`]*)["`]|([^\s"`]+))/g)) {
    const value = quoted ?? bare ?? ''
    if (value === '') continue
    const what = key ?? (value === 'fast' ? value : LEVELS.includes(value) ? 'effort' : /^(?:~|\/|[A-Za-z]:[\\/])/.test(value) ? 'cwd' : 'model')
    if (what === 'fast') asked.serviceTier = FAST_TIER
    if (what === 'model') asked.model ??= value
    if (what === 'effort') asked.effort = value
    if (what === 'cwd') cwd = value
    if (what === 'thread') thread = value
  }
  return { asked, cwd: path?.trim().replace(/^(["'`])(.*)\1$/, '$2') ?? cwd, thread, rest: prompt.slice(whole.length) }
}

/**
 * Model and effort: the `@codex` quote's, else Codex's config's. Service tier:
 * the quote's `fast`, else the config's.
 */
export async function settingsFor($: EngineInterface, prompt: string): Promise<Settings> {
  const { asked } = readDirective(prompt)
  const { defaults } = await findCodex($)
  return {
    model: asked.model ?? defaults.model,
    effort: asked.effort ?? defaults.effort,
    serviceTier: asked.serviceTier,
  }
}

/** The file of an agent's record (`AGENTS_DIR`); undefined without a home directory. */
export async function recordPath($: EngineInterface, agentId: string): Promise<string | undefined> {
  const { home } = await findCodex($)
  if (home === '') return undefined
  return `${home}/${AGENTS_DIR}/${encodeURIComponent(agentId).replace(/\./g, '%2E')}.json`
}

/** What an agent's record holds of it: what a later session, or a reload, goes on from. */
const KEPT = ['threadId', 'roots', 'settings', 'mode', 'cwd', 'caller', 'unsent', 'subName'] as const
export type AgentRecord = Partial<Pick<Agent, (typeof KEPT)[number]>>

/** Each agent's latest record write, which the next one waits for. */
const writing = new Map<string, Promise<void>>()

/** Writes an agent's record, for a later session or a reload; one write at a time per agent. */
export async function remember(
  $: EngineInterface,
  agentId: string,
  agent: Agent,
): Promise<void> {
  const write = async (): Promise<void> => {
    try {
      const path = await recordPath($, agentId)
      if (path !== undefined) await $.fs.write(path, JSON.stringify(Object.fromEntries(KEPT.map(key => [key, agent[key]]))))
    } catch {
    }
  }
  const written = (writing.get(agentId) ?? Promise.resolve()).then(write)
  writing.set(agentId, written)
  await written
}

/**
 * A Codex agent: kept in memory, else restored from its record, which each
 * has, or begun anew where that is gone and its `model` is one of ours.
 * Undefined for any other agent.
 */
export async function agentOf($: EngineInterface, agentId: string, model = ''): Promise<Agent | undefined> {
  const known = agents.get(agentId)
  if (known !== undefined) return known
  const path = await recordPath($, agentId)
  const kept = path === undefined ? undefined : await jsonOf<AgentRecord>($, path)
  // Its spawn may have ended meanwhile.
  const since = agents.get(agentId)
  if (since !== undefined || (kept === undefined && !OWN_MODEL.test(model))) return since
  const agent: Agent = { ...newAgent(kept?.settings ?? (await settingsFor($, '')), undefined, undefined), ...kept }
  agents.set(agentId, agent)
  return agent
}

/** A row's text as the agent reads it, without the engine's `<system-reminder>` wrapper, which may have an id. */
export function rowText(content: readonly { type: string; text?: string }[]): string {
  const text = content
    .map(block => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('\n')
    .trim()
  return text.replace(/^<system-reminder( id="[^"]*")?>\s*([\s\S]*?)\s*<\/system-reminder\1>$/, '$2')
}

/** Whether a user row is something said to the agent, not text the host adds. */
export const isSaid = (text: string): boolean => {
  const said = text.trim()
  return (
    said !== '' &&
    !said.startsWith('<system-reminder') &&
    !said.startsWith('<task-notification') &&
    !said.startsWith(COMPACT_MARK) &&
    !said.startsWith('[handback-send-enforce]') &&
    !said.startsWith('[Request interrupted')
  )
}

/** What the agent has been told, oldest first, without `@codex` quotes: its task and each later message. */
export async function saidTo($: EngineInterface, agentId: string): Promise<string[]> {
  const rows = await $.session.messages({ agentId }).catch(() => undefined)
  return Array.isArray(rows) ? rows.filter(row => row.role === 'user' && isSaid(row.text)).map(row => readDirective(row.text).rest) : []
}

/** Messages Codex has not taken in, other than those its latest turn was given. */
export const untaken = (agent: Agent): string[] => agent.unsent.filter(text => !agent.given.includes(text))

/** `more` added to `kept`, less any already there, as `keyOf` compares them. */
export function merged(kept: string[], more: string[], keyOf = (one: string): string => one.trim()): string[] {
  const all = [...kept]
  const seen = new Set(kept.map(keyOf))
  for (const one of more) {
    if (seen.has(keyOf(one))) continue
    seen.add(keyOf(one))
    all.push(one)
  }
  return all
}
