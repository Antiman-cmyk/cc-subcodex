import type { EngineInterface, FsEntry } from 'claude-code'

import { agents, type AgentRecord } from './agents'
import { findCodex, jsonOf, loginOf, unmadeNote } from './codex-home'
import { AGENTS_DIR, CODEX_HOME, DATA_DIR, OWN_CODEX_HOME, PLUGIN, RUN_DIR } from './config'
import { HOST_MISSING, codexSearch, hostRun, isAbsolute } from './host'
import { limitKey, limitText } from './usage'
import type { Limit } from './types'

// `/subcodex`: the mod's status (Codex, defaults, login, last usage limits),
// what it keeps on disk (session files, agent records), and cleaning that up
// by age or entirely.

/** The command's name. */
export const COMMAND = PLUGIN

/** Store key of the last reported usage limits. */
const LIMITS = 'limits'

/** Stores the usage limits a turn reported, for `/subcodex`. */
export async function keepLimits($: EngineInterface, limits: Map<string, Limit>): Promise<void> {
  if (limits.size === 0) return
  const kept = (await $.store.get(LIMITS)) as { limits?: Limit[] } | undefined
  const known = new Map((kept?.limits ?? []).map(limit => [limitKey(limit), limit]))
  for (const [key, limit] of limits) known.set(key, limit)
  await $.store.set(LIMITS, { at: Date.now(), limits: [...known.values()] })
}

/** Status lines: Codex, its defaults, links that could not be made, the login, the last usage limits. */
async function standing($: EngineInterface): Promise<string[]> {
  const { bin, home, defaults, isHostMissing } = await findCodex($)
  const lines: string[] = []
  if (isHostMissing) {
    lines.push(`Codex: not looked for. ${HOST_MISSING}`)
  } else if (!isAbsolute(bin)) {
    const { where, fix } = codexSearch($)
    lines.push(`Codex: not found on ${where}. Install the Codex CLI, or ${fix}; then start a new session.`)
  } else {
    const version = (await hostRun($, 'version', [bin]).catch(() => undefined))?.stdout.trim()
    lines.push(
      `Codex: ${bin}${version === undefined || version === '' ? '' : ` (${version})`}. An agent runs on model ${defaults.model ?? "Codex's own default"}, effort ${defaults.effort ?? "Codex's own default"}, unless its call says otherwise.`,
    )
  }
  const unmade = unmadeNote($)
  if (unmade !== undefined) lines.push(`Links: ${unmade}`)
  const login = `${home}/${OWN_CODEX_HOME}/auth.json`
  lines.push(
    (await loginOf($, home)) === undefined
      ? `Login: none in ${login}. Open Codex, or run \`codex login\`.`
      : `Login: found in ${login}.`,
  )
  const kept = (await $.store.get(LIMITS)) as { at?: number; limits?: Limit[] } | undefined
  // Limits whose window has reset are left out.
  const current = (kept?.limits ?? []).filter(
    limit => limit.resetsAt === undefined || limit.resetsAt * 1000 > Date.now(),
  )
  lines.push(
    kept?.at === undefined || current.length === 0
      ? 'Usage limits: none on record. Codex says them while an agent runs.'
      : `Usage limits, as Codex last said them (${new Date(kept.at).toLocaleString()}): ${current.map(limitText).join('; ')}.`,
  )
  return lines
}

const BUSY = 'A Codex agent is at work, in this session or another. Clean when it has finished.'

const HOW = [
  `/${COMMAND} clean <days>   removes the session files last written more than <days> days ago, with their records; Codex's own databases stay. An agent whose session is gone starts afresh if it is sent another message.`,
  `/${COMMAND} clean all      removes all of it, Codex's own databases included: for before uninstalling the mod.`,
].join('\n')

type Entry = FsEntry & { path: string }

/** Everything under a folder, a folder after what is in it; links are named, not followed. */
async function walk($: EngineInterface, folder: string): Promise<Entry[]> {
  const entries = await $.fs.list(folder).catch(() => [])
  const found = await Promise.all(
    entries.map(async entry => {
      const path = `${folder}/${entry.name}`
      return [...(entry.kind === 'dir' ? await walk($, path) : []), { ...entry, path }]
    }),
  )
  return found.flat()
}

/** The size of files together, in words. */
function sizeOf(files: Entry[]): string {
  const bytes = files.reduce((sum, file) => sum + file.size, 0)
  const at = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10))
  return `${(bytes / 1024 ** at).toFixed(at === 0 ? 0 : 1)}${'BKMG'[at]}`
}

/** Removes the agent records whose thread has no session file left; returns how many. */
async function forget($: EngineInterface, home: string, left: Entry[]): Promise<number> {
  const has = (thread: string | undefined): boolean => thread !== undefined && left.some(file => file.name.includes(thread))
  const folder = `${home}/${AGENTS_DIR}`
  const gone: string[] = []
  for (const entry of await $.fs.list(folder).catch(() => [])) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    const path = `${folder}/${entry.name}`
    if (!has((await jsonOf<AgentRecord>($, path))?.threadId)) gone.push(path)
  }
  for (const path of gone) await $.fs.remove(path).catch(() => undefined)
  for (const agent of agents.values()) {
    if (!has(agent.threadId)) agent.threadId = undefined
  }
  return gone.length
}

/** Answers `/subcodex [clean <days> | clean all]`. */
export async function upkeep($: EngineInterface, typed: string): Promise<string> {
  const { home, isHostMissing } = await findCodex($)
  if (home === '') return 'Your home directory could not be found, so nothing was looked at or removed.'
  if (isHostMissing) return [...(await standing($)), '', 'Nothing on disk was looked at or removed.'].join('\n')
  const data = `${home}/${DATA_DIR}`
  const all = await walk($, data)
  const within = (folder: string, name: RegExp): Entry[] =>
    all.filter(entry => entry.kind === 'file' && entry.path.startsWith(`${home}/${folder}/`) && name.test(entry.name))
  const sessions = [...within(`${CODEX_HOME}/sessions`, /^rollout-/), ...within(`${CODEX_HOME}/archived_sessions`, /^rollout-/)]
  const records = within(AGENTS_DIR, /\.json$/)
  const state = within(CODEX_HOME, /\.sqlite/)
  const oldest = sessions.map(file => file.name.slice('rollout-'.length).slice(0, 10)).sort()[0]

  const [verb, what] = typed.trim().split(/\s+/)
  if (verb === 'clean') {
    // A running server (in any session) has a session file open.
    const servers = Number((await hostRun($, 'servers', [`${home}/${RUN_DIR}`])).stdout)
    const isBusy = servers > 0 || [...agents.values()].some(agent => agent.conn?.hasEnded === false)
    if (what === 'all') {
      if (isBusy) return BUSY
      await hostRun($, 'wipe', [data])
      await forget($, home, [])
      await $.store.delete(LIMITS)
      return `Removed ${sessions.length} session files and ${records.length} agent records. ${data} is gone; the next Codex agent makes it anew.`
    }
    const days = Number(what)
    if (what === undefined || !Number.isInteger(days) || days < 0) return `Say how old, or all.\n${HOW}`
    if (isBusy && days === 0) return BUSY
    const cut = Date.now() - days * 86_400_000
    const left: Entry[] = []
    for (const file of sessions) {
      const isGone = file.mtimeMs < cut && (await $.fs.remove(file.path).then(() => true, () => false))
      if (!isGone) left.push(file)
    }
    // Only an empty folder is removed.
    for (const { kind, path } of all) {
      if (kind === 'dir' && path.startsWith(`${home}/${CODEX_HOME}/sessions/`)) await $.fs.remove(path).catch(() => undefined)
    }
    const gone = await forget($, home, left)
    return `Removed ${sessions.length - left.length} session files last written more than ${days} days ago, and ${gone} agent records that pointed at no session.`
  }

  const stands = await standing($)
  if (all.length === 0) {
    return [...stands, '', 'Nothing is kept on disk yet: no Codex agent has run.'].join('\n')
  }
  return [
    ...stands,
    '',
    `Kept under ${data} (${sizeOf(all)}):`,
    `- ${sessions.length} Codex session files${oldest === undefined ? '' : `, the oldest from ${oldest}`}: Codex's own full record of each agent's work, which a later message to an agent resumes from.`,
    `- ${records.length} agent records: which Codex thread each agent goes on in.`,
    `- Codex's own databases${state.length === 0 ? '' : ` (${sizeOf(state)})`}: its index of threads, and its diagnostic logs, which Codex prunes itself.`,
    '',
    HOW,
  ].join('\n')
}
