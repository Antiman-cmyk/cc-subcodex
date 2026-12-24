import { describe, expect, test } from 'claude-code/testing'

import { actionsText, fromThread, limitsOf, newSeen, subName, titleOf, usageOf } from '../../hooks/events'
import type { Ev } from '../../hooks/types'

// What app-server sends -> what the transcript shows. The messages below are
// as real Codex (codex-cli 0.165.0) sent them, cut down to what is read.

const text = (events: Ev[]): string => events.map(ev => (ev.t === 'text' ? ev.text : `<${ev.t}>`)).join('|')
const completed = (item: Record<string, unknown>) => ({ method: 'item/completed', params: { threadId: 't', item } })

describe("Codex's messages", () => {
  test('the message Codex marks as its final answer is told apart from what it says along the way', () => {
    const seen = newSeen()
    fromThread({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'm1', text: '', phase: 'commentary' } } }, seen)
    const along = fromThread({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Looking.' } }, seen)
    fromThread({ method: 'item/started', params: { item: { type: 'agentMessage', id: 'm2', text: '', phase: 'final_answer' } } }, seen)
    const final = fromThread({ method: 'item/agentMessage/delta', params: { itemId: 'm2', delta: 'It is red.' } }, seen)
    expect(along).toEqual([{ t: 'text', text: 'Looking.', id: 'm1' }])
    expect(final).toEqual([{ t: 'text', text: 'It is red.', id: 'm2', isClosing: true }])
  })

  test('a message that came in pieces is not said again when it completes', () => {
    const seen = newSeen()
    fromThread({ method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Hi' } }, seen)
    expect(fromThread(completed({ type: 'agentMessage', id: 'm1', text: 'Hi' }), seen)).toEqual([])
    // One that did not is said when it completes.
    expect(fromThread(completed({ type: 'agentMessage', id: 'm9', text: 'Whole', phase: null }), seen)).toEqual([
      { t: 'text', text: 'Whole', id: 'm9' },
    ])
  })

  test('a message Codex sends while it works goes to the caller, not into its final answer', () => {
    const seen = newSeen()
    // As Codex 0.179 sends a question it does not wait on (request_user_input_async).
    const item = { type: 'agentMessage', id: 'call_5', text: 'Cover the CLI too?\n- Yes\n- No', phase: 'final_answer', delivery: 'async' }
    expect(fromThread({ method: 'item/started', params: { item } }, seen)).toEqual([])
    expect(fromThread(completed(item), seen)).toEqual([{ t: 'ctool', name: 'message_parent', args: { message: 'Cover the CLI too?\n- Yes\n- No' } }])
    expect(seen.closing.size).toBe(0)
  })
})

describe("Codex's commands and edits", () => {
  test('a command begins a row and ends it with its output and exit code', () => {
    const seen = newSeen()
    expect(fromThread({ method: 'item/started', params: { item: { type: 'commandExecution', id: 'exec-1', command: "/bin/zsh -lc 'wc -l note.txt'" } } }, seen)).toEqual([
      { t: 'cmd', id: 'exec-1', command: "/bin/zsh -lc 'wc -l note.txt'" },
    ])
    expect(fromThread(completed({ type: 'commandExecution', id: 'exec-1', aggregatedOutput: '3 note.txt\n', exitCode: 0 }), seen)).toEqual([
      { t: 'cmd_done', id: 'exec-1', output: '3 note.txt\n', exitCode: 0 },
    ])
  })

  test("the start of Codex's reasoning marks a new response, and draws nothing", () => {
    expect(fromThread({ method: 'item/started', params: { item: { type: 'reasoning', id: 'r1' } } }, newSeen())).toEqual([{ t: 'responding' }])
  })

  test('a command that was refused leave ends with no exit code, and says that it did not run', () => {
    const done = fromThread(completed({ type: 'commandExecution', id: 'exec-2', status: 'declined', aggregatedOutput: null, exitCode: null }), newSeen())
    expect(done).toEqual([{ t: 'cmd_done', id: 'exec-2', output: 'The command was declined: it did not run.', exitCode: null }])
  })

  test('an applied edit is an edit of each file, with its diff', () => {
    const events = fromThread(
      completed({
        type: 'fileChange',
        id: 'p1',
        status: 'completed',
        changes: [
          { path: '/w/cart.py', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b' },
          { path: '/w/new.py', kind: { type: 'add' }, diff: 'x = 1\n' },
        ],
      }),
      newSeen(),
    )
    expect(events).toEqual([
      { t: 'edit', id: 'p1_0', path: '/w/cart.py', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' },
      { t: 'edit', id: 'p1_1', path: '/w/new.py', kind: 'add', diff: 'x = 1\n' },
    ])
  })

  test('a delete or a move is a command row that names its files and shows the diff', () => {
    const events = fromThread(
      completed({ type: 'fileChange', id: 'p3', status: 'completed', changes: [{ path: '/w/old.py', kind: { type: 'delete' }, diff: 'gone\n' }] }),
      newSeen(),
    )
    expect(events[0]).toEqual({ t: 'cmd', id: 'p3', command: 'apply_patch  # /w/old.py' })
    expect(events[1]).toEqual({ t: 'cmd_done', id: 'p3', output: 'delete /w/old.py\ngone\n', exitCode: 0 })
  })

  test('an edit that failed or was declined ends with an exit code of 1 and says so', () => {
    for (const [status, said] of [['failed', 'not applied'], ['declined', 'declined']] as const) {
      const events = fromThread(
        completed({ type: 'fileChange', id: 'p2', status, changes: [{ path: '/w/a.py', kind: { type: 'add' }, diff: '+x' }] }),
        newSeen(),
      )
      expect(events[1]).toEqual({ t: 'cmd_done', id: 'p2', output: `The edit was ${said}.\nadd /w/a.py\n+x`, exitCode: 1 })
    }
  })
})

describe("what Codex does with means of its own", () => {
  test('looking at an image', () => {
    expect(text(fromThread(completed({ type: 'imageView', id: 'exec-8', path: '/w/red.png' }), newSeen()))).toBe('[Codex looked at the image /w/red.png]')
  })

  test('waiting', () => {
    expect(text(fromThread(completed({ type: 'sleep', id: 'call_9', durationMs: 2000 }), newSeen()))).toBe('[Codex waited 2 s]')
  })

  test('a web search, with what it found', () => {
    const line = text(
      fromThread(
        completed({
          type: 'webSearch',
          id: 'exec-1e',
          query: 'site:python.org latest Python stable release',
          action: { type: 'search', query: 'site:python.org latest Python stable release', queries: null },
          results: [
            { type: 'text_result', domain: 'www.python.org', title: 'Python Source Releases | Python.org', url: 'https://www.python.org/downloads/source/' },
            { type: 'text_result', domain: 'www.python.org', title: 'Download Python', url: 'https://www.python.org/downloads/' },
          ],
        }),
        newSeen(),
      ),
    )
    expect(line).toBe(
      '[Codex searched the web: site:python.org latest Python stable release; it found:\n- Python Source Releases | Python.org (https://www.python.org/downloads/source/)\n- Download Python (https://www.python.org/downloads/)]',
    )
  })

  test('a web search that found nothing yet says only what was searched', () => {
    const line = text(fromThread(completed({ type: 'webSearch', id: 's', query: 'x', action: { type: 'search' }, results: null }), newSeen()))
    expect(line).toBe('[Codex searched the web: x]')
  })

  test("its own reviewer's work gets no line, whatever it decides", () => {
    const said = (method: string, params: Record<string, unknown>) => fromThread({ method, params: { threadId: 't', ...params } }, newSeen())
    const review = { status: 'denied', riskLevel: 'high', rationale: 'Nobody asked for this.' }
    expect(said('item/autoApprovalReview/completed', { review, action: { type: 'command', command: "/bin/zsh -lc 'rm x'" } })).toEqual([])
    expect(said('guardianWarning', { message: 'Automatic approval review denied (risk: high)' })).toEqual([])
  })

  test('a run of a hook of its config: how it ended, by the name of its event and its label, with what it said', () => {
    const hook = (run: Record<string, unknown>) =>
      text(fromThread({ method: 'hook/completed', params: { threadId: 't', turnId: 'u', run: { id: 'pre-tool-use:0:/c/hooks.json:call_2', handlerType: 'command', source: 'user', ...run } } }, newSeen()))
    // A run that completed and said nothing gets no line.
    expect(hook({ eventName: 'userPromptSubmit', status: 'completed', statusMessage: null, entries: [] })).toBe('')
    expect(hook({ eventName: 'preToolUse', status: 'completed', statusMessage: 'lint', entries: [{ kind: 'context', text: '' }] })).toBe('')
    expect(hook({ eventName: 'stop', status: 'failed', statusMessage: null, entries: [] })).toBe("[Codex's Stop hook failed]")
    expect(
      hook({
        eventName: 'preToolUse',
        status: 'blocked',
        statusMessage: 'lint',
        entries: [
          { kind: 'error', text: 'hook exited with code 1' },
          { kind: 'feedback', text: 'PreToolUse hook failed. This hook is configured to block continuation on failure.' },
        ],
      }),
    ).toBe("[Codex's PreToolUse hook (lint) blocked\n- error: hook exited with code 1\n- feedback: PreToolUse hook failed. This hook is configured to block continuation on failure.]")
    expect(hook({ eventName: 'postToolUse', status: 'completed', entries: [{ kind: 'warning', text: 'note to user' }, { kind: 'context', text: 'remember X' }] })).toBe(
      "[Codex's PostToolUse hook ran\n- warning: note to user\n- context: remember X]",
    )
    // A run under way says nothing yet.
    expect(fromThread({ method: 'hook/started', params: { threadId: 't', run: { eventName: 'preToolUse', status: 'running', entries: [] } } }, newSeen())).toEqual([])
  })

  test('a plan, a compaction with the tokens its context had reached, where they are known', () => {
    const seen = newSeen()
    expect(text(fromThread({ method: 'turn/plan/updated', params: { explanation: null, plan: [{ step: 'Read', status: 'completed' }, { step: 'Fix', status: 'inProgress' }, { step: 'Test', status: 'pending' }] } }, seen))).toBe(
      "[Codex's plan]\n- [x] Read\n- [ ] Fix (in progress)\n- [ ] Test",
    )
    expect(text(fromThread(completed({ type: 'contextCompaction', id: 'c' }), seen))).toBe('[Codex compacted its own context]')
    expect(text(fromThread(completed({ type: 'contextCompaction', id: 'c' }), newSeen(450_000)))).toBe('[Codex compacted its own context, at about 450k tokens]')
  })
})

describe('counts and limits', () => {
  test("a thread's token count", () => {
    const count = (n: number) => ({ totalTokens: n, inputTokens: n - 10, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 })
    const read = usageOf({ threadId: 't', turnId: 'u', tokenUsage: { total: count(300), last: count(100), modelContextWindow: 475000 } })
    expect(read).toEqual({ tokens: 100, used: { input: 90, cached: 5, cacheWrite: 0, output: 10 } })
  })

  test("the person's usage limits, each window that is reported", () => {
    const limits = limitsOf({ rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1794600000 }, secondary: null } })
    expect(limits).toEqual([{ name: undefined, minutes: 300, resetsAt: 1794600000, used: 34 }])
  })
})

describe('how a turn ends', () => {
  test('an error the server will retry is not shown; one it will not is', () => {
    expect(fromThread({ method: 'error', params: { willRetry: true, error: { message: 'stream dropped' } } }, newSeen())).toEqual([])
    expect(text(fromThread({ method: 'error', params: { willRetry: false, error: { message: 'usage limit reached' } } }, newSeen()))).toBe('Codex error: usage limit reached')
  })

  test('a turn that failed says why, and ends', () => {
    expect(fromThread({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'boom' } } } }, newSeen())).toEqual([
      { t: 'text', text: 'Codex turn failed: boom' },
      { t: 'done' },
    ])
    expect(fromThread({ method: 'turn/completed', params: { turn: { status: 'completed' } } }, newSeen())).toEqual([{ t: 'done' }])
  })
})

describe('the command a row shows', () => {
  // As codex-cli 0.170.0 on Windows wrote it, its shell's path quoted with its backslashes doubled.
  const PWSH = '"C:\\\\Users\\\\me\\\\AppData\\\\Local\\\\Microsoft\\\\WindowsApps\\\\pwsh.exe"'
  const started = (item: Record<string, unknown>) =>
    fromThread({ method: 'item/started', params: { threadId: 't', item: { type: 'commandExecution', id: 'exec-3', ...item } } }, newSeen())

  test("is Codex's whole command line, its shell and all", () => {
    const command = `${PWSH} -Command '(Get-Content notes.txt).Count'`
    expect(started({ command, commandActions: [{ type: 'unknown', command: '(Get-Content notes.txt).Count' }] })).toEqual([{ t: 'cmd', id: 'exec-3', command }])
  })

  test('with what Codex read it as for its description, where Codex could tell', () => {
    const command = "/bin/zsh -lc 'cat notes.txt'"
    expect(started({ command, commandActions: [{ type: 'read', command: 'cat notes.txt', name: 'notes.txt', path: '/w/notes.txt' }] })).toEqual([
      { t: 'cmd', id: 'exec-3', command, description: 'Read notes.txt' },
    ])
  })

  test('what Codex read a command as: what it reads, lists or searches, where it could tell', () => {
    expect(actionsText([{ type: 'read', command: 'cat a.rs', name: 'a.rs', path: '/w/a.rs' }, { type: 'read', name: 'b.rs' }])).toBe('Read a.rs, Read b.rs')
    expect(actionsText([{ type: 'listFiles', path: 'src' }])).toBe('List src')
    expect(actionsText([{ type: 'search', query: 'TODO', path: 'src' }])).toBe('Search TODO in src')
    expect(actionsText([{ type: 'read', name: 'a.rs' }, { type: 'unknown', command: 'make' }])).toBeUndefined()
    expect(actionsText([])).toBeUndefined()
  })

  test('titled with its first line, out of the shell Codex gives it to', () => {
    expect(titleOf("/bin/zsh -lc 'git status --short'")).toBe('Run git status --short')
    expect(titleOf('/bin/zsh -lc ls')).toBe('Run ls')
    expect(titleOf('git status')).toBe('Run git status')
    expect(titleOf(`${PWSH} -Command '(Get-Content notes.txt).Count'`)).toBe('Run (Get-Content notes.txt).Count')
    // Quoted as Codex's server quotes a script that has quotes of its own.
    expect(titleOf(String.raw`/bin/zsh -lc "rg -n 'a|b' \"\$HOME\" "'| wc -l'`)).toBe(`Run rg -n 'a|b' "$HOME" | wc -l`)
    expect(titleOf(`/bin/bash -lc '${'x'.repeat(90)}'`)).toBe(`Run ${'x'.repeat(80)}…`)
    expect(titleOf("/bin/zsh -lc 'set -e\nmake'")).toBe('Run set -e …')
    expect(titleOf('/bin/zsh -lc "wc -l <<< a; echo $((1<<2))"')).toBe('Run wc -l <<< a; echo $((1<<2))')
    // A long line takes no time.
    const began = performance.now()
    expect(titleOf(`/bin/zsh -lc 'echo ${'QUJD'.repeat(100_000)} | base64 -d > a.bin'`)).toBe(`Run echo ${'QUJD'.repeat(18)}QUJ…`)
    expect(performance.now() - began).toBeLessThan(500)
  })

  test('of lines given inline, titled with the program that runs them, or the file they are written to', () => {
    const zsh = (script: string) => titleOf(`/bin/zsh -lc "${script}"`)
    expect(zsh("python3 -I - <<'PY'\nimport json\nprint(1)\nPY")).toBe('Run a python3 script of 2 lines')
    expect(zsh("cd app && env A=1 .venv/bin/python - <<PY\nprint(1)\nPY\necho done")).toBe('Run a python script of 1 line')
    expect(zsh("cat > src/a.py <<'EOF'\nx = 1\nEOF")).toBe('Write src/a.py')
    expect(zsh("mkdir -p out; cat <<'EOF' >> 'out/my notes.md'\nx\nEOF")).toBe('Write out/my notes.md')
  })
})

describe('warnings', () => {
  test('a warning, and a config warning, are each shown once a server, by what they say', () => {
    expect(fromThread({ method: 'warning', params: { threadId: 't', message: 'flag x is deprecated' } }, newSeen())).toEqual([
      { t: 'text', text: '[Codex warning: flag x is deprecated]', isAside: true, once: 'flag x is deprecated' },
    ])
    expect(fromThread({ method: 'configWarning', params: { summary: 'flag x is deprecated', details: null } }, newSeen())).toEqual([
      { t: 'text', text: '[Codex config warning: flag x is deprecated]', isAside: true, once: 'flag x is deprecated' },
    ])
  })
})

describe("Codex's own sub-agents", () => {
  test('a sub-agent is named by its path below Codex\'s own', () => {
    expect(subName('/root/counter')).toBe('counter')
    expect(subName('/root/dialect/check')).toBe('dialect/check')
    expect(subName(undefined)).toBe('unnamed')
  })

  test("Codex's tools for its sub-agents (a start, a wait, a message) get no line", () => {
    for (const tool of ['spawnAgent', 'wait', 'followupTask', 'closeAgent']) {
      expect(fromThread(completed({ type: 'collabAgentToolCall', id: 'c', tool, status: 'completed', receiverThreadIds: ['t-sub'] }), newSeen())).toEqual([])
    }
  })
})
