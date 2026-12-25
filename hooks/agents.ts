import type { EngineInterface } from 'claude-code'

import { findCodex, jsonOf } from './codex-home'
import { AGENTS_DIR, COMPACT_MARK, FAST_TIER, TYPE } from './config'
import type { Agent, Conn, Settings, Sub } from './types'

/** This session's Codex agents, by agent id. */
export const agents = new Map<string, Agent>()
/** Whether each agent met so far is a Codex agent. */
const noted = new Map<string, boolean>()

/** Notes an agent's type, as its spawn gives it. */
export const noteType = (agentId: string, type: string): void => {
  noted.set(agentId, type === TYPE)
}

/** Lookups of agents the session does not list. */
const misses = new Map<string, number>()

/**
 * Whether an agent is a Codex agent: as noted, as the session lists it, else
 * where the mod keeps a record of it (a workflow's agents are not listed). An
 * agent still starting is listed a moment later, so only a third miss is final.
 */
export async function isCodexAgent($: EngineInterface, agentId: string | undefined): Promise<boolean> {
  if (agentId === undefined) return false
  const known = agents.has(agentId) || noted.get(agentId)
  if (known !== undefined) return known
  const info = (await $.agent.list()).find(agent => agent.id === agentId)
  const path = info === undefined ? await recordPath($, agentId) : undefined
  const isKept = path !== undefined && (await $.fs.exists(path).catch(() => false))
  if (info === undefined && !isKept) {
    const missed = (misses.get(agentId) ?? 0) + 1
    misses.set(agentId, missed)
    if (missed < 3) return false
  }
  const isCodex = isKept || info?.type === TYPE
  noted.set(agentId, isCodex)
  return isCodex
}

export const newAgent = (
  settings: Settings,
  mode: string | undefined,
  cwd: string | undefined,
): Agent => ({
  settings,
  mode,
  cwd,
  caller: undefined,
  task: '',
  run: undefined,
  after: undefined,
  hookOutput: '',
  turnId: undefined,
  isReminded: false,
  hasResult: false,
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
  received: [],
  isWorkflow: false,
  isPrepared: false,
  outputSchema: undefined,
  relay: undefined,
})

/** Has an agent show a sub-agent of Codex's own, from the server that runs it. */
export function showSub(agent: Agent, conn: Conn, sub: Sub): void {
  Object.assign(agent, { conn, sub, subName: sub.name, threadId: sub.id, spent: sub.spent })
}

/**
 * Reads a leading `@codex [model=<id>] [effort=<level>] [fast] [cwd=<path>]`
 * line and the prompt after it. A value with spaces is in double quotes. The
 * mod itself names a sub-agent's thread there (`thread=<id>`).
 */
export function readDirective(prompt: string): { asked: Settings; cwd: string | undefined; thread: string | undefined; rest: string } {
  const asked: Settings = { model: undefined, effort: undefined }
  let cwd: string | undefined
  let thread: string | undefined
  const found = /^\s*@codex\b([^\n]*)\n?/.exec(prompt)
  if (found === null) return { asked, cwd, thread, rest: prompt }
  for (const [, key, quoted, bare, word] of (found[1] ?? '').matchAll(/(?:^|\s)(?:([^\s=]+)=(?:"([^"]*)"|(\S*))|(fast)(?=\s|$))/g)) {
    if (word !== undefined) asked.serviceTier = FAST_TIER
    const value = quoted ?? bare ?? ''
    if (value === '') continue
    if (key === 'model') asked.model = value
    if (key === 'effort') asked.effort = value
    if (key === 'cwd') cwd = value
    if (key === 'thread') thread = value
  }
  return { asked, cwd, thread, rest: prompt.slice(found[0].length) }
}

/**
 * Model and effort: the `@codex` line, else Codex's config. Service tier: the
 * line's `fast`, else the config.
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

/** The Codex model and effort, and Fast, as an agent's row shows them. */
export function tagOf(settings: Settings): string {
  return [settings.model, settings.effort, settings.serviceTier === undefined ? undefined : 'fast']
    .filter(part => part !== undefined)
    .join(' · ')
}

/** The file of an agent's record (`AGENTS_DIR`); undefined without a home directory. */
export async function recordPath($: EngineInterface, agentId: string): Promise<string | undefined> {
  const { home } = await findCodex($)
  if (home === '') return undefined
  return `${home}/${AGENTS_DIR}/${encodeURIComponent(agentId).replace(/\./g, '%2E')}.json`
}

/** What an agent's record holds of it: what a later session, or a reload, goes on from. */
const KEPT = ['threadId', 'roots', 'settings', 'mode', 'cwd', 'caller', 'unsent', 'isWorkflow', 'subName'] as const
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

/** An agent's record, read from its file; undefined if there is none or it cannot be read. */
export async function recordOf($: EngineInterface, agentId: string): Promise<AgentRecord | undefined> {
  const path = await recordPath($, agentId)
  return path === undefined ? undefined : jsonOf<AgentRecord>($, path)
}

/** An agent's record: kept in memory, else restored from its file. */
export async function agentOf(
  $: EngineInterface,
  agentId: string,
): Promise<Agent | undefined> {
  const known = agents.get(agentId)
  if (known !== undefined) return known
  if (!(await isCodexAgent($, agentId))) return undefined
  const kept = await recordOf($, agentId)
  const agent: Agent = { ...newAgent(kept?.settings ?? (await settingsFor($, '')), undefined, undefined), ...kept }
  agents.set(agentId, agent)
  return agent
}

/** A row's text as the agent reads it, without the engine's `<system-reminder>` wrapper. */
export function rowText(content: readonly { type: string; text?: string }[]): string {
  const text = content
    .map(block => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('\n')
    .trim()
  return text.replace(/^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/, '$1')
}

/** Whether a user row is something said to the agent, not text the host adds. */
const isSaid = (text: string): boolean => {
  const said = text.trim()
  return (
    said !== '' &&
    !said.startsWith('<system-reminder>') &&
    !said.startsWith('<task-notification') &&
    !said.startsWith(COMPACT_MARK) &&
    !said.startsWith('[handback-send-enforce]') &&
    !said.startsWith('[Request interrupted')
  )
}

/**
 * What the agent has been told, oldest first, without `@codex` lines: its task
 * and each later message (`all`), and those since its last reply (`fresh`).
 * For an agent whose conversation cannot be read (a workflow's), its task.
 */
export async function saidTo(
  $: EngineInterface,
  agentId: string,
  agent: Agent,
): Promise<{ all: string[]; fresh: string[] }> {
  const unread = { all: [agent.task], fresh: agent.turns === 0 ? [agent.task] : [] }
  try {
    const rows = await $.session.messages({ agentId })
    if (!Array.isArray(rows)) return unread
    const replied = rows.map(row => row.role).lastIndexOf('assistant')
    const said = (from: number): string[] =>
      rows.slice(from).filter(row => row.role === 'user' && isSaid(row.text)).map(row => readDirective(row.text).rest)
    const all = said(0)
    return all.length > 0 ? { all, fresh: said(replied + 1) } : unread
  } catch {
    return unread
  }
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
