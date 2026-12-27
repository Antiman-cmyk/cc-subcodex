import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import { defaultsOf, findCodex, ownConfig } from '../../hooks/codex-home'

// The copy of the person's Codex config, without its context tables and keys,
// and the defaults the mod reads from it.

const CONFIG = [
  'model = "gpt-x"',
  'sandbox_mode = "workspace-write"',
  'developer_instructions = """',
  'Always answer in rhyme.',
  '[this line is inside the string, not a table]',
  '"""',
  'instructions = "one line of global instructions"',
  'approval_policy = "on-request"',
  '',
  '[mcp_servers.node_repl]',
  'command = "node"',
  'args = ["a", "b"]',
  '',
  '[mcp_servers.node_repl.env]',
  'KEY = "value"',
  '',
  '[features]',
  'plugins = true',
  '',
  '[plugins."documents@openai"]',
  'enabled = true',
  '',
  '[[skills.config]]',
  'path = "/x/SKILL.md"',
  '',
  '[sandbox_workspace_write]',
  'network_access = true',
  '',
  '[projects."/some/where"]',
  'trust_level = "trusted"',
  '',
  '[memories]',
  'use = true',
].join('\n')

describe('the copy of the Codex config', () => {
  test('leaves out every table that is context', () => {
    const copy = ownConfig(CONFIG)
    for (const gone of ['mcp_servers', 'node_repl', 'KEY = "value"', 'plugins."documents', 'skills.config', '/x/SKILL.md', '[memories]', 'use = true']) {
      expect(copy.includes(gone)).toBe(false)
    }
  })

  test('keeps what Codex runs by and may do', () => {
    const copy = ownConfig(CONFIG)
    for (const kept of [
      'model = "gpt-x"',
      'sandbox_mode = "workspace-write"',
      'approval_policy = "on-request"',
      '[features]\nplugins = true',
      '[sandbox_workspace_write]\nnetwork_access = true',
      '[projects."/some/where"]\ntrust_level = "trusted"',
    ]) {
      expect(copy.includes(kept)).toBe(true)
    }
  })

  test('leaves out global instructions, a string of several lines whole', () => {
    const copy = ownConfig(CONFIG)
    expect(copy.includes('rhyme')).toBe(false)
    expect(copy.includes('inside the string')).toBe(false)
    expect(copy.includes('one line of global instructions')).toBe(false)
    // The key after the string is still read as a key, not swallowed with it.
    expect(copy.includes('approval_policy')).toBe(true)
  })

  test('a context table set in place before the first header goes too, inline or dotted, whole', () => {
    const copy = ownConfig(
      [
        'model = "gpt-x"',
        'mcp_servers = { node_repl = { command = "node" } }',
        'mcp_servers.computer-use.command = "cu"',
        '"apps".docs.enabled = true',
        'plugins."documents@openai".enabled = true',
        'mcp_servers . "a/b:c" . command = "x"',
        'plugins = [',
        '  "documents@openai",',
        '  "pdf@openai",',
        ']',
        'instructions = "has [a bracket"',
        'sandbox_mode = "workspace-write"',
        '[tui]',
        'mcp_servers.x = "a key of the tui table, not the context table"',
      ].join('\n'),
    )
    for (const gone of ['node_repl', 'computer-use', 'docs.enabled', 'documents@openai', 'a/b:c', 'pdf@openai', 'a bracket']) {
      expect(copy.includes(gone)).toBe(false)
    }
    // What follows each of them is read as its own key again.
    for (const kept of ['model = "gpt-x"', 'sandbox_mode = "workspace-write"', '[tui]\nmcp_servers.x']) {
      expect(copy.includes(kept)).toBe(true)
    }
  })

  test('brackets inside strings and comments of a left-out value do not hide the keys after it', () => {
    const copy = ownConfig(
      [
        'mcp_servers = {',
        '  x = { command = "node", args = ["--glob=[a-z", \'[raw\'] }, # a [comment',
        '}',
        'sandbox_mode = "workspace-write"',
        'approval_policy = "on-request"',
      ].join('\n'),
    )
    expect(copy.includes('--glob')).toBe(false)
    expect(copy.includes('sandbox_mode = "workspace-write"')).toBe(true)
    expect(copy.includes('approval_policy = "on-request"')).toBe(true)
  })

  test('a key named like a context key inside a kept table stays', () => {
    const copy = ownConfig('[profiles.work]\ninstructions = "kept"\n')
    expect(copy.includes('instructions = "kept"')).toBe(true)
  })

  test('a value that spans lines goes or stays whole, whatever its lines look like', () => {
    const kept = ownConfig(['[profiles.work]', 'notes = """', '[mcp_servers.x]', '"""', 'model = "kept"', '[mcp_servers.y]', 'command = "gone"'].join('\n'))
    expect(kept).toBe(['[profiles.work]', 'notes = """', '[mcp_servers.x]', '"""', 'model = "kept"'].join('\n'))
    const gone = ownConfig(['[mcp_servers.x]', 'notes = """', '[features]', '"""', '[features]', 'plugins = true'].join('\n'))
    expect(gone).toBe('[features]\nplugins = true')
  })

  test('lines may end as Windows ends them', () => {
    const windows = CONFIG.replaceAll('\n', '\r\n')
    expect(ownConfig(windows)).toBe(ownConfig(CONFIG))
    expect(defaultsOf(windows)).toEqual(defaultsOf(CONFIG))
    expect(defaultsOf(windows).defaults.model).toBe('gpt-x')
  })

  test('an empty or missing config is an empty copy', () => {
    expect(ownConfig('')).toBe('')
  })
})

describe("the person's trust of their Codex hooks, in the copy", () => {
  const HASH = 'trusted_hash = "sha256:1"'

  test("names the mod's Codex home for the hooks of the person's, in hooks.json and config.toml; other keys stay", () => {
    const copy = ownConfig(
      [
        '[hooks.state]',
        '',
        '[hooks.state."/home/me/.codex/hooks.json:pre_tool_use:0:0"]',
        HASH,
        '',
        '[hooks.state."/home/me/.codex/config.toml:stop:1:0"]',
        HASH,
        '',
        '[hooks.state."/work/repo/.codex/hooks.json:pre_tool_use:0:0"]',
        HASH,
        '',
        '[profiles.x]',
        'notes = "/home/me/.codex/hooks.json:pre_tool_use:0:0"',
      ].join('\n'),
      { own: ['/home/me/.codex', '/real/me/.codex'], mod: '/real/me/.claude/subcodex/codex-home' },
    )
    expect(copy).toBe(
      [
        '[hooks.state]',
        '',
        '[hooks.state."/real/me/.claude/subcodex/codex-home/hooks.json:pre_tool_use:0:0"]',
        HASH,
        '',
        '[hooks.state."/real/me/.claude/subcodex/codex-home/config.toml:stop:1:0"]',
        HASH,
        '',
        '[hooks.state."/work/repo/.codex/hooks.json:pre_tool_use:0:0"]',
        HASH,
        '',
        '[profiles.x]',
        'notes = "/home/me/.codex/hooks.json:pre_tool_use:0:0"',
      ].join('\n'),
    )
  })

  test('keys of the resolved home, dotted or inline, and Windows paths in either kind of string', () => {
    const homes = { own: ['C:\\Users\\me/.codex', 'C:\\Users\\me\\.codex'], mod: 'C:\\Users\\me\\.claude\\subcodex\\codex-home' }
    const copy = ownConfig(
      [
        'hooks.state."C:\\\\Users\\\\me\\\\.codex\\\\hooks.json:pre_tool_use:0:0".trusted_hash = "sha256:1"',
        "[hooks.state.'C:\\Users\\me\\.codex\\hooks.json:post_tool_use:0:0']",
        HASH,
        '[hooks]',
        'state = { "C:\\\\Users\\\\me\\\\.codex\\\\config.toml:stop:0:0" = { trusted_hash = "sha256:2" } }',
      ].join('\n'),
      homes,
    )
    const mod = 'C:\\\\Users\\\\me\\\\.claude\\\\subcodex\\\\codex-home'
    expect(copy).toBe(
      [
        `hooks.state."${mod}\\\\hooks.json:pre_tool_use:0:0".trusted_hash = "sha256:1"`,
        `[hooks.state."${mod}\\\\hooks.json:post_tool_use:0:0"]`,
        HASH,
        '[hooks]',
        `state = { "${mod}\\\\config.toml:stop:0:0" = { trusted_hash = "sha256:2" } }`,
      ].join('\n'),
    )
  })

  test('on Windows, a key written with forward slashes, which Codex does not read, stays as written', () => {
    const homes = { own: ['C:\\Users\\me/.codex', 'C:\\Users\\me\\.codex'], mod: 'C:\\Users\\me\\.claude\\subcodex\\codex-home' }
    const copy = ownConfig(
      [
        "[hooks.state.'C:\\Users\\me\\.codex\\hooks.json:stop:0:0']",
        HASH,
        '',
        "[hooks.state.'C:/Users/me/.codex/hooks.json:stop:0:0']",
        HASH,
      ].join('\n'),
      homes,
    )
    expect(copy).toBe(
      [
        '[hooks.state."C:\\\\Users\\\\me\\\\.claude\\\\subcodex\\\\codex-home\\\\hooks.json:stop:0:0"]',
        HASH,
        '',
        "[hooks.state.'C:/Users/me/.codex/hooks.json:stop:0:0']",
        HASH,
      ].join('\n'),
    )
  })

  test('without the homes, the trust is copied as written', () => {
    const text = '[hooks.state."/home/me/.codex/hooks.json:pre_tool_use:0:0"]\n' + HASH
    expect(ownConfig(text)).toBe(text)
  })
})

describe("the person's Codex defaults", () => {
  test("are the active profile's model and effort, else those set before the first header", () => {
    const profiled = 'model = "A"\nmodel_reasoning_effort = "low"\nprofile = "x"\n\n[profiles.x]\nmodel = "B"\n\n[profiles.y]\nmodel_reasoning_effort = "high"'
    expect(defaultsOf(profiled).defaults).toEqual({ model: 'B', effort: 'low' })
    expect(defaultsOf(profiled.replace('profile = "x"', 'profile = "y"')).defaults).toEqual({ model: 'A', effort: 'high' })
    expect(defaultsOf(profiled.replace('profile = "x"\n', '')).defaults).toEqual({ model: 'A', effort: 'low' })
    expect(defaultsOf("profile = 'my work'\nprofiles.\"my work\".model = \"C\"").defaults.model).toBe('C')
  })

  test('are otherwise the model and effort set before the first header', () => {
    expect(defaultsOf(CONFIG)).toEqual({ defaults: { model: 'gpt-x', effort: undefined }, hasApprovalPolicy: true })
    expect(defaultsOf("  \"model\" = 'gpt-y'\nmodel_reasoning_effort = \"high\"\n").defaults).toEqual({ model: 'gpt-y', effort: 'high' })
    expect(defaultsOf('[profiles.work]\nmodel = "gpt-z"\nmodel_reasoning_effort = "low"').defaults).toEqual({ model: undefined, effort: undefined })
    expect(defaultsOf('model = 5\nmodel_reasoning_effort = ""').defaults).toEqual({ model: undefined, effort: undefined })
  })

  test('set an approval policy only by its own key, before the first header or in the active profile', () => {
    expect(defaultsOf('approval_policy = "never"').hasApprovalPolicy).toBe(true)
    expect(defaultsOf('"approval_policy" = "never"').hasApprovalPolicy).toBe(true)
    expect(defaultsOf('profile = "x"\n[profiles.x]\napproval_policy = "never"').hasApprovalPolicy).toBe(true)
    expect(defaultsOf('profile = "y"\n[profiles.x]\napproval_policy = "never"').hasApprovalPolicy).toBe(false)
    for (const config of ['', 'approval_policy.x = 1', '[approval_policy]\nx = 1', '[profiles.work]\napproval_policy = "never"', 'notes = """\napproval_policy = "never"\n"""']) {
      expect(defaultsOf(config).hasApprovalPolicy).toBe(false)
    }
  })

  test('are none without a config; the models Codex lists are read all the same', async () => {
    const files: Record<string, string> = { '/h/.codex/models_cache.json': JSON.stringify({ models: [{ slug: 'gpt-x', visibility: 'list' }, { slug: 'gpt-y', visibility: 'hide' }] }) }
    const $ = {
      plugin: { root: '/m' },
      env: { get: async (name: string) => (name === 'HOME' ? '/h' : undefined) },
      process: { run: async () => ({ stdout: '/bin/codex\n' }) },
      fs: { read: async (path: string) => files[path] ?? Promise.reject(new Error('ENOENT')) },
    } as unknown as EngineInterface
    expect(await findCodex($)).toMatchObject({ bin: '/bin/codex', defaults: { model: undefined, effort: undefined }, models: ['gpt-x'] })
  })
})
