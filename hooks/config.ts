// Names, paths and limits shared across the mod.

export const PLUGIN = 'subcodex'
/** The agent type's short name: the type is `subcodex:codex`. */
export const NAME = 'codex'
export const TYPE = `${PLUGIN}:${NAME}`

/**
 * The model of the agent type, and of the rows the mod's local model responses
 * produce (`model-mock.ts`). Claude Code uses it for rows that no model
 * request produced.
 */
export const SYNTHETIC = '<synthetic>'

/**
 * The model a Codex agent runs on, as the engine names it: the Codex model,
 * marked as the mod's. The agent's rows report Codex's tokens under it.
 */
export const codexModel = (model: string | undefined): string => `${model ?? 'codex'}-subcodex`
/** A model that `codexModel` named: a Codex agent's. */
export const OWN_MODEL = /-subcodex$/
/** Codex's levels of reasoning effort: by them the `@codex` quote's words tell a level from a model. */
export const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
/** The service tier of Codex's Fast mode, as its model catalog names it. */
export const FAST_TIER = 'priority'

/** The start of the id of every tool call the mod writes into an agent's conversation. */
export const CALL_PREFIX = `toolu_${PLUGIN}_`
/** A tool call's id the mod wrote: what its `tool.call` hooks match, so that they hear no other call. */
export const OWN_CALL = new RegExp(`^${CALL_PREFIX}`)

/** The mod's own tools, written only by the mod as rows of an agent's transcript. */
export const CHECKPOINT = `mcp__${PLUGIN}__checkpoint`
export const CLAUDE_TOOL = `mcp__${PLUGIN}__claude_tool`

/** Everything the mod keeps on disk, relative to the home directory. */
export const DATA_DIR = `.claude/${PLUGIN}`
/** The Codex home the mod's app-servers run on. */
export const CODEX_HOME = `${DATA_DIR}/codex-home`
/** One record per Codex agent (`<agent id>.json`): the thread it goes on in. */
export const AGENTS_DIR = `${DATA_DIR}/agents`
/** The pid files of running app-servers (mode 700). */
export const RUN_DIR = `${DATA_DIR}/run`
/** Entries of the person's Codex home linked into the mod's; the `.sandbox` ones hold Codex's Windows sandbox setup. */
export const SHARED = ['rules', 'hooks.json', 'packages', 'models_cache.json', '.sandbox', '.sandbox-bin', '.sandbox-secrets']
/** Config tables and top-level keys left out of the mod's copy of the person's Codex config. */
export const CONTEXT_TABLES = ['mcp_servers', 'plugins', 'marketplaces', 'memories', 'skills', 'apps', 'agents']
export const CONTEXT_KEYS = [
  'instructions',
  'developer_instructions',
  'model_instructions_file',
  'experimental_instructions_file',
]

/** The person's own Codex home, relative to the home directory. */
export const OWN_CODEX_HOME = '.codex'

/** How much of a command's output a transcript row shows: its start and its end. */
export const ROW_OUTPUT_HEAD = 2_000
export const ROW_OUTPUT_TAIL = 6_000
/** How much of a running command's latest output is kept. */
export const LIVE_CHARS = 4_000
/**
 * How long a command row waits for Codex's command before it is answered as
 * still running: under the 20 minutes the engine lets a `tool.call` hook wait.
 */
export const STILL_RUNNING_MS = 19 * 60_000
/** What the agent that shows a sub-agent of Codex's own is given: as it starts, and for each later turn of the sub-agent's. */
export const SUB_TASK = 'Codex started this sub-agent itself. The task it gave it is encrypted; what the sub-agent does is shown here.'
export const MORE_WORK = 'Codex gave this sub-agent more to do.'
/** The description of the row that shows how a command ended, where its own row ended first. */
export const ENDED_LATER = "How Codex's command ended"
/**
 * The most prompt tokens of Codex's requests one row reports together; a
 * larger request is reported alone.
 */
export const ROW_TOKENS = 272_000
/** Starts the line that stands for the rows left out of a compacted Codex agent's context. */
export const COMPACT_MARK = '[subcodex]'
/** How much of a Claude tool's result Codex is given. */
export const TOOL_RESULT_CHARS = 30_000
/** The most characters written to a server's stdin at once: at most 3 MiB of UTF-8, of the 4 MiB one write takes. */
export const WRITE_CHARS = 1_048_576
