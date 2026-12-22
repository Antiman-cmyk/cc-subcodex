import { atom, read, update } from 'claude-code'
import type { EngineInterface, InstructionFile } from 'claude-code'

import { CODEX_HOME, CONTEXT_KEYS, CONTEXT_TABLES, OWN_CODEX_HOME, SHARED } from './config'
import { folderList, homeOf, hostRun, isAbsolute, isWindows } from './host'
import type { Codex, Settings } from './types'

let found: Codex | undefined

/** The Codex binary, the home directory, the person's Codex defaults and models; looked up once. */
export async function findCodex($: EngineInterface): Promise<Codex> {
  if (found !== undefined) return found
  let bin = 'codex'
  const home = await homeOf($)
  let settings = defaultsOf('')
  const models: string[] = []
  const persistentModels: string[] = []
  let isHostMissing = false
  try {
    // Where `codex` is (`find`): the last line, as a login shell may print first.
    const shell = (await $.env.get('SHELL')) ?? '/bin/sh'
    const asked = await hostRun($, 'find', [shell]).catch((error: unknown) => {
      isHostMissing = isWindows($) && /\bENOENT\b/.test(String(error))
      return undefined
    })
    const path = asked?.stdout.trim().split('\n').pop()?.trim() ?? ''
    if (isAbsolute(path)) bin = path
    settings = defaultsOf(await $.fs.read(`${home}/${OWN_CODEX_HOME}/config.toml`))
    // The models Codex lists, from its cache, and those of them that offer persistent effort.
    const cache = JSON.parse(
      await $.fs.read(`${home}/${OWN_CODEX_HOME}/models_cache.json`),
    ) as { models?: { slug?: string; visibility?: string; supported_reasoning_levels?: { effort?: string }[] }[] }
    for (const model of cache.models ?? []) {
      if (model.visibility === 'list' && typeof model.slug === 'string') {
        models.push(model.slug)
        if (model.supported_reasoning_levels?.some(level => level.effort === 'persistent') === true) persistentModels.push(model.slug)
      }
    }
  } catch {
  }
  found = { bin, home, ...settings, models, persistentModels, isHostMissing }
  return found
}

/** The person's Codex login (access token and account), read for a server; never stored or logged. */
export async function loginOf(
  $: EngineInterface,
  home: string,
): Promise<
  | { accessToken: string; chatgptAccountId: string; chatgptPlanType: null }
  | undefined
> {
  try {
    const auth = JSON.parse(await $.fs.read(`${home}/${OWN_CODEX_HOME}/auth.json`)) as {
      tokens?: { access_token?: string; account_id?: string }
    }
    const accessToken = auth.tokens?.access_token
    const chatgptAccountId = auth.tokens?.account_id
    return accessToken === undefined || chatgptAccountId === undefined
      ? undefined
      : { accessToken, chatgptAccountId, chatgptPlanType: null }
  } catch {
    return undefined
  }
}

/** How many more brackets and braces a line opens than it closes, outside strings and comments. */
function depthOf(text: string): number {
  const bare = text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '').replace(/#.*/, '')
  return (bare.match(/[[{]/g)?.length ?? 0) - (bare.match(/[\]}]/g)?.length ?? 0)
}

/** One part of a dotted TOML key: bare, or quoted. */
const KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')`

/** A key at the start of a TOML line, and what follows its `=`. */
const KEY = new RegExp(String.raw`^\s*(${KEY_PART}(?:\s*\.\s*${KEY_PART})*)\s*=\s*(.*)$`)

/** A TOML name without its quotes and spaces: `projects."/a b"` is `projects./ab`. */
const bare = (name: string): string => name.replace(/["'\s]/g, '')

/** The first part of a dotted TOML name. */
const headOf = (name: string): string => name.split('.')[0] ?? ''

/** One line of a TOML text, with the lines of a value it starts that spans lines. */
type Statement = {
  lines: string[]
  /** The table it is in, or the table a header opens, its parts joined by dots; '' before the first header. */
  table: string
  /** The key it sets, its dotted parts joined; undefined for a header and a line without a key. */
  key: string | undefined
  /** What follows the key's `=` on its first line. */
  value: string
}

/** A TOML text, line by line; a value that spans lines is part of the statement it starts. */
function statementsOf(toml: string): Statement[] {
  const all: Statement[] = []
  let table = ''
  /** What ends a value that spans lines: closing quotes, or bracket depth. */
  let closing: string | undefined
  let depth = 0
  for (const line of toml.split('\n')) {
    if (closing !== undefined || depth > 0) {
      all[all.length - 1]?.lines.push(line)
      if (closing === undefined) depth += depthOf(line)
      else if (line.includes(closing)) closing = undefined
      continue
    }
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]/.exec(line)
    if (header !== null) table = bare(header[1] ?? '')
    const key = header === null ? KEY.exec(line) : null
    const value = key?.[2] ?? ''
    all.push({ lines: [line], table, key: key === null ? undefined : bare(key[1] ?? ''), value })
    const quote = value.startsWith('"""') ? '"""' : value.startsWith("'''") ? "'''" : undefined
    if (quote !== undefined && !value.slice(3).includes(quote)) closing = quote
    else if (/^[[{]/.test(value)) depth = Math.max(0, depthOf(value))
  }
  return all
}

/** The values a TOML text sets, by name with their table (`table.key`), as written on the key's line; the first of each. */
function valuesOf(toml: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const { table, key, value } of statementsOf(toml)) {
    const name = key === undefined ? undefined : table === '' ? key : `${table}.${key}`
    if (name !== undefined && !values.has(name)) values.set(name, value)
  }
  return values
}

/** The table of a Codex config's active profile (`profile`), as `profiles.<name>.`; undefined without one. */
function profileOf(values: Map<string, string>): string | undefined {
  const profile = textOf(values.get('profile'))
  return profile === undefined ? undefined : `profiles.${bare(profile)}.`
}

/** A string value written on one line, without its quotes; undefined for any other value. */
function textOf(value: string | undefined): string | undefined {
  const found = /^(?:"([^"]+)"|'([^']+)')/.exec(value ?? '')
  return found?.[1] ?? found?.[2]
}

/**
 * The model and effort a Codex config sets, and whether it sets an approval
 * policy: each as its active profile sets it, else as set before its first
 * header.
 */
export function defaultsOf(config: string): { defaults: Settings; hasApprovalPolicy: boolean } {
  const values = valuesOf(config)
  const profile = profileOf(values)
  const setting = (name: string): string | undefined =>
    (profile === undefined ? undefined : values.get(`${profile}${name}`)) ?? values.get(name)
  return {
    defaults: { model: textOf(setting('model')), effort: textOf(setting('model_reasoning_effort')) },
    hasApprovalPolicy: setting('approval_policy') !== undefined,
  }
}

/** The person's Codex home, as given and with links resolved, and the mod's, with links resolved. */
export type Homes = { own: readonly string[]; mod: string }

/** A quoted TOML string on a line: basic or literal. */
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g

/** A hook's trust key: the folder of the file the hook is in, the file, then where in it (`<home>/hooks.json:pre_tool_use:0:0`). */
const HOOK_KEY = /^(.*[\\/])(hooks\.json|config\.toml)(:[^\\/]*)$/

/**
 * A line of the config's `hooks` tables with each hook trust key of the
 * person's Codex home naming the same file of the mod's. Codex keys a hook's
 * trust by the path of the file it is in, with the system's separator; a key
 * written otherwise is not one Codex reads, and stays as written.
 */
function trustMoved(line: string, { own, mod }: Homes): string {
  const separator = mod.includes('\\') ? '\\' : '/'
  const folder = (path: string): string => `${path.replace(/[\\/]/g, separator)}${separator}`
  const homes = own.map(folder)
  return line.replace(QUOTED, quoted => {
    let key: string
    try {
      key = quoted.startsWith("'") ? quoted.slice(1, -1) : (JSON.parse(quoted) as string)
    } catch {
      return quoted
    }
    const found = HOOK_KEY.exec(key)
    if (found === null || !homes.includes(found[1] ?? '')) return quoted
    return JSON.stringify(`${folder(mod)}${found[2]}${found[3]}`)
  })
}

/**
 * The person's Codex config without its context tables and keys (config.ts),
 * including ones set before the first header, inline or dotted. With `homes`,
 * the trust the person gave the hooks of their Codex home (`hooks.state`)
 * holds for the same hooks in the mod's.
 */
export function ownConfig(text: string, homes?: Homes): string {
  const isContext = ({ table, key }: Statement): boolean =>
    table !== ''
      ? CONTEXT_TABLES.includes(headOf(table))
      : key !== undefined && (CONTEXT_TABLES.includes(headOf(key)) || CONTEXT_KEYS.includes(key))
  const isHooks = ({ table, key }: Statement): boolean =>
    headOf(table) === 'hooks' || (table === '' && key !== undefined && headOf(key) === 'hooks')
  return statementsOf(text)
    .filter(statement => !isContext(statement))
    .flatMap(statement =>
      homes !== undefined && isHooks(statement) ? statement.lines.map(line => trustMoved(line, homes)) : statement.lines,
    )
    .join('\n')
}

/**
 * Where a path lands with links resolved, as Codex resolves `CODEX_HOME`: its
 * nearest existing folder resolved, then the rest; on Windows with
 * backslashes. The path as given where nothing resolves.
 */
export async function resolvedPath($: EngineInterface, path: string): Promise<string> {
  const rest: string[] = []
  for (let at = path; ; ) {
    const real = (await $.fs.stat(at, { resolve: true }).catch(() => undefined))?.realPath
    if (real !== undefined) {
      const joined = [real.replace(/[\\/]$/, ''), ...rest].join('/')
      return isWindows($) ? joined.replace(/\//g, '\\') : joined
    }
    const cut = Math.max(at.lastIndexOf('/'), at.lastIndexOf('\\'))
    if (cut <= 0) return path
    rest.unshift(at.slice(cut + 1))
    at = at.slice(0, cut)
  }
}

/**
 * The keys a TOML text sets, each with the table it is in (`table.key`, dotted
 * keys joined), and those of an inline table on one line or several; no other
 * value is read for keys.
 */
export function keysOf(toml: string): string[] {
  return statementsOf(toml).flatMap(({ lines, table, key, value }) => {
    if (key === undefined) return []
    const name = table === '' ? key : `${table}.${key}`
    // An inline table: `windows = { sandbox = "mxc" }`.
    const inline = value.startsWith('{') ? [value, ...lines.slice(1)].join('\n') : ''
    const inner = (inline.match(/[{,]\s*([A-Za-z0-9_-]+)\s*=/g) ?? []).map(found => `${name}.${bare(found.replace(/^[{,]|=$/g, ''))}`)
    return [name, ...inner]
  })
}

/**
 * What Codex's server is also started with: on Windows, where the person's
 * Codex config chooses neither `features.prefer_mxc` nor `windows.sandbox`,
 * at its top or in its active profile (`profile`), Codex prefers its MXC
 * sandbox, and says nothing of the feature being under development.
 */
export function sandboxChoice($: EngineInterface, config: string): string[] {
  if (!isWindows($)) return []
  const keys = keysOf(config)
  const profile = profileOf(valuesOf(config))
  const scopes = profile === undefined ? [''] : ['', profile]
  if (scopes.some(scope => keys.includes(`${scope}features.prefer_mxc`) || keys.includes(`${scope}windows.sandbox`))) return []
  return ['-c', 'features.prefer_mxc=true', '-c', 'suppress_unstable_features_warning=true']
}

/**
 * The main session's project directory, where its project skills, settings
 * and instruction files are: a Codex agent's own directory (its worktree, the
 * `@codex` line's `cwd`) changes where Codex works, not these.
 */
async function projectOf($: EngineInterface): Promise<string> {
  return $.session.root().catch(() => $.session.cwd())
}

/** Which plugins the settings turn on or off (`enabledPlugins`): the person's, then the project's, then the local ones. */
async function pluginSwitches($: EngineInterface, home: string, project: string): Promise<Record<string, boolean>> {
  const switches: Record<string, boolean> = {}
  for (const path of [`${home}/.claude/settings.json`, `${project}/.claude/settings.json`, `${project}/.claude/settings.local.json`]) {
    try {
      const settings = JSON.parse(await $.fs.read(path)) as { enabledPlugins?: Record<string, unknown> }
      for (const [name, isOn] of Object.entries(settings.enabledPlugins ?? {})) switches[name] = isOn !== false
    } catch {
      // No such settings, or none readable.
    }
  }
  return switches
}

/**
 * Claude Code's skill folders that exist: the person's, the project's, each
 * installed plugin's that the settings do not turn off (installed for the
 * person, or for this project), and each plugin folder
 * `CLAUDE_CODE_PLUGIN_DIRS` names.
 */
export async function skillRoots($: EngineInterface, home: string): Promise<string[]> {
  const project = await projectOf($)
  const roots = [`${home}/.claude/skills`, `${project}/.claude/skills`]
  const switches = await pluginSwitches($, home, project)
  try {
    const installed = JSON.parse(
      await $.fs.read(`${home}/.claude/plugins/installed_plugins.json`),
    ) as { plugins?: Record<string, { installPath?: string; scope?: string; projectPath?: string }[]> }
    for (const [name, entries] of Object.entries(installed.plugins ?? {})) {
      if (switches[name] === false) continue
      for (const entry of entries) {
        const isHere = entry.scope === undefined || entry.scope === 'user' || entry.projectPath === project
        if (isHere && entry.installPath !== undefined) roots.push(`${entry.installPath}/skills`)
      }
    }
  } catch {
    // No plugins on record.
  }
  for (const dir of folderList($, (await $.env.get('CLAUDE_CODE_PLUGIN_DIRS')) ?? '')) roots.push(`${dir}/skills`)
  const there: string[] = []
  for (const root of new Set(roots)) {
    if (await $.fs.exists(root).catch(() => false)) there.push(root)
  }
  return there
}

/** The instruction files the engine loaded for this session's context; null until it has. */
const instructions = atom({ plugin: 'subcodex', key: 'instructions' } as const, null)

/** Keeps the instruction files the engine loaded for the session's context. */
export async function keepInstructions(
  $: EngineInterface,
  files: readonly InstructionFile[],
): Promise<void> {
  const kept = files.map(file => ({ path: file.path, content: file.content }))
  await update($, instructions, () => kept).catch(() => undefined)
}

/**
 * The Claude Code instructions a subagent would have in its context: the
 * files the engine loaded for this session, else the CLAUDE.md files of its
 * project.
 */
export async function claudeInstructions($: EngineInterface, home: string): Promise<string[]> {
  const framed = (path: string, text: string): string =>
    `Instructions the Claude Code session has in ${path} (written for Claude Code; follow what applies to your task):\n${text}`
  const loaded = await read($, instructions).catch(() => null)
  if (loaded !== null) {
    return loaded.filter(file => file.content.trim() !== '').map(file => framed(file.path, file.content.trim()))
  }
  const project = await projectOf($)
  const parts: string[] = []
  for (const path of [`${home}/.claude/CLAUDE.md`, `${project}/CLAUDE.md`, `${project}/.claude/CLAUDE.md`]) {
    try {
      const text = (await $.fs.read(path)).trim()
      if (text !== '') parts.push(framed(path, text))
    } catch {
      // No such file.
    }
  }
  return parts
}

/** What of the person's Codex home the mod's lacks (`SHARED`): the links a server's start could not make. */
let unshared: string[] = []
/** The note of unmade links last put in an agent's transcript in this session. */
let told: string | undefined

/**
 * Notes what the mod's Codex home lacks of what it shares from the person's
 * (`SHARED`), once a server's start has linked them.
 */
export async function checkShared($: EngineInterface, home: string): Promise<void> {
  const lacks = await Promise.all(
    SHARED.map(
      async name =>
        (await $.fs.exists(`${home}/${OWN_CODEX_HOME}/${name}`).catch(() => false)) &&
        !(await $.fs.exists(`${home}/${CODEX_HOME}/${name}`).catch(() => true)),
    ),
  )
  unshared = SHARED.filter((_, at) => lacks[at] === true)
}

/** What is said of the links this session could not make; undefined while it has made every one. */
export function unmadeNote($: EngineInterface): string | undefined {
  if (unshared.length === 0) return undefined
  const fix = isWindows($)
    ? 'On Windows they need Developer Mode (Settings > System > For developers): turn it on, then start a new session.'
    : 'Check that the folders they go in can be written to, then start a new session.'
  return `The subcodex mod could not make its symbolic links, so Codex runs without ${unshared.join(', ')} from your Codex home. ${fix}`
}

/** The note of unmade links for an agent's transcript, where this session has not put it in one yet. */
export function newUnmadeNote($: EngineInterface): string | undefined {
  const note = unmadeNote($)
  if (note === undefined || note === told) return undefined
  told = note
  return note
}
