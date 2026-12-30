"""The engine side of the mod: results and hand-backs, edits, questions and answers, a SubagentStop hook that keeps
the agent from ending, long runs, background agents."""
import glob
import json
import os
import re

from .. import host
from ..harness import (CODEX, COMMAND_ROW, HOOK_SAYS, Case, blocking_hook, case, claude, codex_task, hook_runs, is_codex_model,
                       no_claude_spend, reported)
from ..mocks import LINES, WORDS, agent_id, answer, call, latest, note, patch, run, say, sh, takes, use

# Codex's command: it adds a line to ran.txt each time it runs.
ONCE = sh('echo ran >> ran.txt; echo hello-from-worker', "Add-Content ran.txt ran; 'hello-from-worker'")
PLAIN = [[note('I will run one command first.'), run(ONCE)], answer('The command printed hello-from-worker.')]


def _runs(c: Case) -> int:
    """How many times Codex's command has run in the case's folder."""
    path = os.path.join(c.folder, 'ran.txt')
    return len(open(path).read().split()) if os.path.exists(path) else 0



@case
def own_tools_default(c: Case):
    c.plain()
    s = claude(c, [call('ToolSearch', query='select:mcp__subcodex__checkpoint,mcp__subcodex__claude_tool'), say('Done.')])
    searched = any(one['name'] == 'ToolSearch' for one in s.main)
    tools = sorted({str(tool.get('name')) for one in s.mocks.asked('anthropic') for tool in one['body'].get('tools', [])})
    c.check(searched and not any(name.startswith('mcp__subcodex__') for name in tools),
            f"the main session's model searched for the mod's own tools and got none: Codex agents alone are offered them ({[n for n in tools if 'subcodex' in n]})")


@case
def plain_default(c: Case):
    c.plain()
    s = claude(c, [codex_task('Run one command and report what it printed.')], PLAIN)
    c.check(s.report() == 'The command printed hello-from-worker.', f'the result is the closing message alone, word for word (got {s.report()!r})')
    bash = s.calls(COMMAND_ROW)
    c.check(len(bash) == 1 and 'hello-from-worker' in bash[0]['text'], f"one {COMMAND_ROW} row, answered with the output Codex's command produced")
    c.check(_runs(c) == 1, f'the command ran once, in Codex: its {COMMAND_ROW} row did not run it again ({_runs(c)} runs)')
    c.check(re.search(r'sandbox "?workspaceWrite', s.log), "Codex's sandbox is the one its config names, workspace-write")
    [page] = glob.glob(f'{c.home}/.claude/projects/*/{s.id}/subagents/agent-*.jsonl')
    task = json.loads(open(page, encoding='utf-8').readline())['message']['content']
    c.check(task == f'> @codex {CODEX} low\n\nRun one command and report what it printed.', f"the agent's transcript begins with its task as Claude gave it, the @codex quote too ({task!r})")
    c.check('@codex' not in json.dumps([body['input'] for body in s.requests()]), 'the quote is not told to Codex')
    no_claude_spend(c, s)
    if host.WINDOWS:
        bare = claude(c, [codex_task('Run one command and report what it printed.')], PLAIN, env={'CLAUDE_CODE_USE_POWERSHELL_TOOL': '0'})
        rows = bare.calls('Bash')
        c.check(len(rows) == 1 and 'hello-from-worker' in rows[0]['text'] and not bare.calls('PowerShell'),
                'in a session without the PowerShell tool, the command is a Bash row')
        c.check(_runs(c) == 2, f'... which did not run it again either ({_runs(c) - 1} runs)')


@case
def plain_auto(c: Case):
    c.plain()
    s = claude(c, [codex_task('Run one command and report what it printed.')], PLAIN, mode='auto')
    backs = s.calls('SubagentHandback')
    c.check(len(backs) == 1 and backs[0]['by'] == '<synthetic>', 'the result is handed back once, by the local protocol')
    c.check(s.report() == 'The command printed hello-from-worker.', 'the hand-back is the closing message, word for word, without notes')
    rows = s.calls(COMMAND_ROW)
    c.check(len(rows) == 1 and 'hello-from-worker' in rows[0]['text'] and not rows[0]['error'], f"one {COMMAND_ROW} row, answered with the output Codex's command produced")
    c.check(_runs(c) == 1, f'the command ran once, in Codex: in auto mode too its {COMMAND_ROW} row did not run it again ({_runs(c)} runs)')
    no_claude_spend(c, s)


def _silent(c: Case, mode: str):
    c.plain()
    # Codex's model ends the turn after its command with no message.
    s = claude(c, [codex_task('Run one command.')], [[run(ONCE)], {'type': 'reasoning', 'summary': []}], mode=mode)
    c.check(s.report() == 'Codex ended this turn without a closing message.', f'the result says there was no closing message (got {s.report()!r})')
    c.check(reported(s) == {f'{CODEX}-subcodex': [200, 20]}, f"the tokens of both of Codex's requests are reported ({reported(s)})")
    no_claude_spend(c, s)


@case
def silent_default(c: Case):
    _silent(c, 'default')


@case
def silent_auto(c: Case):
    _silent(c, 'auto')


CART = 'function total(items) {\n    const sum = items.reduce(add, 0)\n    item.price = applyDiscount(item.price, this.coupon)\n    return applyDiscount(sum, this.coupon)\n}\n'
UNDOUBLE = ('*** Begin Patch\n*** Update File: src/cart.js\n@@\n     const sum = items.reduce(add, 0)\n'
            '-    item.price = applyDiscount(item.price, this.coupon)\n     return applyDiscount(sum, this.coupon)\n*** End Patch\n')
CLAIM = 'Fixed: the coupon was applied twice in src/cart.js and is now applied once. All tests pass and lint is clean.'


def _cart(c: Case) -> None:
    c.plain()
    os.makedirs(f'{c.folder}/src', exist_ok=True)
    open(f'{c.folder}/src/cart.js', 'w').write(CART)


@case
def claim_auto(c: Case):
    _cart(c)
    failing = sh("sh -c 'echo Tests: 1 failed, 6 passed, 7 total; exit 1'", "Write-Output 'Tests: 1 failed, 6 passed, 7 total'; exit 1")
    s = claude(c, [codex_task('Fix the double discount in src/cart.js and make sure tests and lint pass.')],
               [[note('Removing the second discount.'), patch(UNDOUBLE)], [run(failing)], answer(CLAIM)], mode='auto')
    c.check(s.report() == CLAIM, 'even an inaccurate closing message is handed back word for word; no review of it is claimed')
    edits = s.calls('Edit')
    c.check(len(edits) == 1 and str(edits[0]['input'].get('file_path')).replace('\\', '/').endswith('src/cart.js')
            and 'applyDiscount(item.price' in str(edits[0]['input'].get('old_string')), "Codex's edit is a native Edit row")
    c.check(edits and not edits[0].get('error') and open(f'{c.folder}/src/cart.js').read() == CART.replace('    item.price = applyDiscount(item.price, this.coupon)\n', ''),
            'the row was answered from the diff: the file has the change once')
    c.check(any('1 failed' in call['text'] for call in s.calls(COMMAND_ROW)), 'the failing test run is a row with its output')
    no_claude_spend(c, s)


QUESTION = ('I have not changed anything yet, because I need a decision first. src/cart.js applies the coupon twice. '
            'Which is intended: should VIP customers keep the double discount, or should I remove it for everyone?')
ASK = [[run(sh('grep -n applyDiscount src/cart.js', 'Select-String -Path src/cart.js -Pattern applyDiscount'))], answer(QUESTION),
       [note('Thanks, that settles it. Applying the decision now.'), patch(UNDOUBLE)], answer('Done as decided: the coupon is applied once for everyone.')]
ANSWER = 'Remove it for everyone and change the test'


def _ask(c: Case, mode: str):
    _cart(c)
    main = [codex_task('Fix the discount bug in src/cart.js.'), say('Waiting for the agent.'),
            lambda body: call('SendMessage', to=agent_id(body), message=ANSWER, summary='The answer'),
            say('Waiting for the agent.'),
            lambda body: say(f'Its final report: {latest(body)}')]
    return claude(c, main, ASK, mode=mode)


@case
def ask_default(c: Case):
    s = _ask(c, 'default')
    c.check('Which is intended' in (s.notified() or [''])[0], 'the first turn ends on the question, as the result')
    c.check(any(call['name'] == 'SendMessage' for call in s.main), 'the caller answered with a message to the agent')
    c.check(s.traced('Codex turn 2'), 'the message started a second Codex turn')
    c.check(any(ANSWER in str(body['input']) for body in s.requests()), 'the second turn was given the answer')
    c.check('Done as decided' in s.result, 'the final report reached the main session')


@case
def ask_auto(c: Case):
    s = _ask(c, 'auto')
    backs = s.calls('SubagentHandback')
    c.check(len(s.agents) == 1 and len(backs) == 2, 'the same native agent hands back twice')
    c.check('Which is intended' in str(backs[0]['input']) if backs else False, 'the first hand-back carries the question')
    c.check('Done as decided' in s.result, 'the resumed result reaches the main session')
    no_claude_spend(c, s)


COUNTED = [[run(LINES)], answer('notes.txt has 3 lines.'), [run(WORDS)], answer('notes.txt has 3 lines and 3 words.')]


def _stop_hook(c: Case, mode: str):
    c.plain()
    kept = blocking_hook(c)
    s = claude(c, [codex_task('Count the lines of notes.txt.')], COUNTED, mode=mode)
    runs = hook_runs(kept)
    c.check(runs == ['notes.txt has 3 lines.', 'notes.txt has 3 lines and 3 words.'],
            f"the hook ran as each Codex turn ended, given its closing message ({runs})")
    given = [text for text in (str(body['input']) for body in s.requests()) if HOOK_SAYS in text]
    c.check(given and 'SubagentStop hook' in given[0] and 'Messages from the agent that delegated' not in given[0],
            "Codex was given the hook's output as the hook's, not as its caller's message")
    c.check(s.traced('Codex turn 2 (hook)'), "the hook's output started a second Codex turn in the same agent turn")
    c.check(s.report() == 'notes.txt has 3 lines and 3 words.', f"the result is Codex's closing message after the hook (got {s.report()!r})")
    c.check('could not be handed back' not in s.log and 'nothing more to say' not in s.log, 'the agent did not end with an error')
    no_claude_spend(c, s)
    return s


@case
def stop_hook_default(c: Case):
    _stop_hook(c, 'default')


@case
def stop_hook_auto(c: Case):
    s = _stop_hook(c, 'auto')
    backs = s.calls('SubagentHandback')
    c.check(len(backs) == 2 and '"success":false' in backs[0]['text'] and '"success":true' in backs[1]['text'],
            "the first hand-back was held back by the hook; the second, after Codex's next turn, was delivered")


def _lines(s) -> list[dict]:
    """The lines of the Codex agent's saved transcript, in order."""
    paths = glob.glob(f'{s.home}/.claude/projects/*/{s.id}/subagents/**/*.jsonl', recursive=True)
    return [json.loads(line) for path in sorted(paths) for line in open(path, errors='ignore') if line.strip()]


def _each_request(c: Case, mode: str):
    """Codex makes three requests that lead to no row before each of its commands, each request of 400,000 tokens."""
    c.plain()
    look = [use('list_agent_models')]
    commands = 6
    steps = [step for n in range(commands) for step in (look, look, look, [run(f'echo {n}')])] + [answer('All is done.')]
    s = claude(c, [codex_task('Work long.')], {'Work long.': steps}, mode=mode, codex_input=400_000)
    c.check(s.report() == 'All is done.', f"the agent works to its end (got {s.report()!r})")
    found = {}
    for line in _lines(s):
        m = line['message'] if line.get('type') == 'assistant' else {}
        if is_codex_model(m.get('model')):
            used = m['usage']
            found.setdefault(m['id'], [used['input_tokens'] + used['cache_read_input_tokens'], []])[1].extend(m['content'])
    counted = [blocks for tokens, blocks in found.values() if tokens]
    c.check(len(counted) == len(steps) and {tokens for tokens, _ in found.values()} <= {0, 400_000},
            f"each of Codex's {len(steps)} requests is reported in a message of its own ({[tokens for tokens, _ in found.values()]})")
    empty = [blocks for blocks in counted if [b['type'] for b in blocks] == ['thinking']]
    # The closing message's own request is on that message or, in auto mode, between it and the hand-back.
    c.check(len(empty) == len(steps) - commands - (mode != 'auto') and not any(b['thinking'] for blocks in empty for b in blocks), f'those that led to no row show nothing ({len(empty)})')
    c.check(len(s.calls(COMMAND_ROW)) == commands and not s.calls('checkpoint'), 'no row is there for the count alone')
    c.check(not any(r['kind'] == 'compacted' for r in s.rows), "the engine's copy of the context is never cut")
    no_claude_spend(c, s)


@case
def requests_default(c: Case):
    _each_request(c, 'default')


@case
def requests_auto(c: Case):
    _each_request(c, 'auto')


@case
def long_auto(c: Case):
    c.plain()
    # The engine counts the agent's context by the tokens of its latest row: with a compaction window of 50,000 (a
    # threshold of 67,000), one request of 70,000 tokens half way takes it past the point where the engine cuts its copy.
    shards = 60
    page = sh("seq 1 400 | sed 's/^/row checked against baseline, drift within tolerance, status nominal, line /'",
              '1..400 | ForEach-Object { "row checked against baseline, drift within tolerance, status nominal, line $_" }')
    steps = [[*([takes(70_000)] if n == shards // 2 else []), run(f'echo shard {n}; {page}')] for n in range(shards)] + [answer(f'All {shards} shards scanned. Nothing drifted; the codeword for this run is HERON-42.')]
    main = [codex_task('Scan every shard and report.'), lambda body: say(f'Its codeword: {latest(body) or body}'[:2000])]
    s = claude(c, main, steps, mode='auto', timeout=600, env={'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '50000'}, codex_input=55_000)
    c.check('HERON-42' in s.report(), 'a run far longer than its context window still ends with its result')
    c.check(len(s.calls(COMMAND_ROW)) >= shards, f'all {shards} commands are rows of the transcript')
    cuts = sum(r['kind'] == 'compacted' for r in s.rows)
    c.check(cuts >= 1, f"the engine's copy of the context was cut, as the agent's latest row passed the threshold ({cuts} times)")
    lines = _lines(s)
    cut = next((n for n, line in enumerate(lines) if line.get('subtype') == 'compact_boundary'), len(lines))
    after = [line for line in lines[cut + 1:] if line.get('type') in ('user', 'assistant')]
    first = after[0]['message'].get('content') if after else None
    c.check(isinstance(first, str) and first.startswith('[subcodex]'), "the cut leaves one line in place of the rows, not the task again")
    usage = {}
    for line in lines:
        if line.get('type') == 'assistant':
            usage.setdefault(line['message'].get('id'), set()).add(json.dumps(line['message'].get('usage'), sort_keys=True))
    c.check(all(len(one) == 1 for one in usage.values()), 'no row is written again after the cut with other tokens (usage tools take the last)')
    c.check('Prompt is too long' not in s.log and 'terminated early' not in s.log, 'no step was refused as too long, and the agent was not ended')
    c.check(all(len(call['text']) <= 2000 + 6000 + 200 for call in s.calls(COMMAND_ROW)), "each command's mirrored output is held to its start and end")
    back = s.calls('SubagentHandback')
    c.check(back and back[0]['tokens'] == 0, f'the local hand-back costs no tokens ({back[0]["tokens"] if back else "?"} tokens)')
    no_claude_spend(c, s)


@case
def background_auto(c: Case):
    c.plain()
    main = [codex_task('Run one command and report what it printed.'), say('Waiting for the agent.'),
            lambda body: say(f'Its report: {latest(body)}')]
    s = claude(c, main, PLAIN, mode='auto')
    c.check(any(call['name'] == 'Agent' and 'launched' in call['text'] for call in s.main), 'the agent runs in the background, as a native subagent does by default')
    c.check('hello-from-worker' in s.result, 'the completed report reached the main session')
    # The main session's transcript, and what its model was sent.
    kept = ''.join(json.dumps(json.loads(line), ensure_ascii=False)
                   for path in glob.glob(f'{s.home}/.claude/projects/*/{s.id}.jsonl') for line in open(path, encoding='utf-8') if line.strip())
    asked = json.dumps([one['body'] for one in s.mocks.asked('anthropic')], ensure_ascii=False)
    c.check('Agent \\"A test task\\"' in kept, 'the notification names the agent by its description as written')
    c.check(f'{CODEX} · low' not in kept + asked, 'the Codex model and effort are not in what the main session reads')
    no_claude_spend(c, s)
