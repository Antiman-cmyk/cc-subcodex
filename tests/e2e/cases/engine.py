"""The engine side of the mod: results and hand-backs, edits, questions and answers, a SubagentStop hook that keeps
the agent from ending and a PreToolUse hook that refuses a workflow result, Codex's own sub-agents, long runs,
workflows, background agents."""
import glob
import json
import os
import re
import shutil

from .. import host
from ..harness import CODEX, COMMAND_ROW, Case, case, claude, codex_task, no_claude_spend, reported
from ..mocks import LINES, agent_id, answer, call, latest, note, outputs, patch, pause, run, say, sh, use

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
    asked = [r for r in s.mocks.asked('openai') if ANSWER in str(r['body'].get('input'))]
    c.check(asked, 'the second turn was given the answer')
    c.check('Done as decided' in s.result, 'the final report reached the main session')


@case
def ask_auto(c: Case):
    s = _ask(c, 'auto')
    backs = s.calls('SubagentHandback')
    c.check(len(s.agents) == 1 and len(backs) == 2, 'the same native agent hands back twice')
    c.check('Which is intended' in str(backs[0]['input']) if backs else False, 'the first hand-back carries the question')
    c.check('Done as decided' in s.result, 'the resumed result reaches the main session')
    no_claude_spend(c, s)


HOOK_SAYS = 'Also count the words of notes.txt.'
WORDS = sh('wc -w notes.txt', '(Get-Content notes.txt | Measure-Object -Word).Words')
COUNTED = [[run(LINES)], answer('notes.txt has 3 lines.'), [run(WORDS)], answer('notes.txt has 3 lines and 3 words.')]


# What the hook says to keep an agent from ending (SubagentStop) or to refuse its workflow result (PreToolUse).
DECISIONS = {'SubagentStop': {'decision': 'block', 'reason': HOOK_SAYS},
             'PreToolUse': {'hookSpecificOutput': {'hookEventName': 'PreToolUse', 'permissionDecision': 'deny',
                                                   'permissionDecisionReason': HOOK_SAYS}}}


def _blocking_hook(c: Case, event: str = 'SubagentStop') -> str:
    """Puts a hook in the person's settings that, once, keeps an agent from ending (SubagentStop) or refuses its
    workflow result (PreToolUse on StructuredOutput), saying HOOK_SAYS; returns the file where each run of it records
    what it was given."""
    os.makedirs(f'{c.home}/.claude', exist_ok=True)
    script, kept, mark = (os.path.join(c.home, name).replace('\\', '/') for name in ('stop_hook.py', 'stop-hook.jsonl', 'stop-hook-blocked'))
    open(script, 'w').write(
        'import json, sys\n'
        f'open({kept!r}, "a", encoding="utf-8").write(json.dumps(json.load(sys.stdin)) + "\\n")\n'
        'try:\n'
        f'    open({mark!r}, "x").close()\n'
        'except FileExistsError:\n'
        '    sys.exit(0)\n'
        f'print({json.dumps(json.dumps(DECISIONS[event]))})\n')
    hook = {'type': 'command', 'command': f'{"python" if shutil.which("python") else "python3"} "{script}"'}
    entry = {'matcher': 'StructuredOutput', 'hooks': [hook]} if event == 'PreToolUse' else {'hooks': [hook]}
    json.dump({'hooks': {event: [entry]}}, open(f'{c.home}/.claude/settings.json', 'w'))
    return kept


def _hook_runs(kept: str, field: str = 'last_assistant_message') -> list:
    """What each run of the hook was given in `field`: the agent's last message, or the tool's input."""
    return [json.loads(line).get(field) for line in open(kept, encoding='utf-8')] if os.path.exists(kept) else []


def _stop_hook(c: Case, mode: str):
    c.plain()
    kept = _blocking_hook(c)
    s = claude(c, [codex_task('Count the lines of notes.txt.')], COUNTED, mode=mode)
    runs = _hook_runs(kept)
    c.check(runs == ['notes.txt has 3 lines.', 'notes.txt has 3 lines and 3 words.'],
            f"the hook ran as each Codex turn ended, given its closing message ({runs})")
    asked = [str(r['body'].get('input')) for r in s.mocks.asked('openai')]
    given = [text for text in asked if HOOK_SAYS in text]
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


YEAR = sh('date +%Y', 'Get-Date -Format yyyy')
SYSTEM = sh('uname', '[Environment]::OSVersion.Platform')


ROW_TOKENS = 272_000  # hooks/config.ts


def _lines(s) -> list[dict]:
    """The lines of the Codex agent's saved transcript, in order."""
    paths = glob.glob(f'{s.home}/.claude/projects/*/{s.id}/subagents/**/*.jsonl', recursive=True)
    return [json.loads(line) for path in sorted(paths) for line in open(path, errors='ignore') if line.strip()]


def _prompt(line: dict) -> int:
    usage = (line.get('message') or {}).get('usage') or {}
    return sum(usage.get(k) or 0 for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'))


@case
def team_default(c: Case):
    c.plain()
    parent = [
        [note('I will have a sub-agent count the lines of the notes file while I check the date.'),
         use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='line_counter', fork_turns='none'),
         run(YEAR), run(SYSTEM)],
        [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
        answer('The year is known, and my sub-agent counted 3 lines in notes.txt.'),
    ]
    sub = [[note('Counting the lines of notes.txt.'), run(LINES)], answer('notes.txt has 3 lines.')]
    s = claude(c, [codex_task('Count the lines of notes.txt with a sub-agent and tell me the year.')],
               {'tell me the year': parent, 'Count the lines of notes.txt.': sub})
    c.check(s.report() == 'The year is known, and my sub-agent counted 3 lines in notes.txt.', f"the result is Codex's own closing message, without the sub-agent's words (got {s.report()!r})")
    by_command = {str(call['input'].get('command')): call for call in s.calls(COMMAND_ROW)}
    date = next((call for command, call in by_command.items() if YEAR in command), {})
    uname = next((call for command, call in by_command.items() if SYSTEM in command), {})
    c.check(re.search(r'20\d\d', date.get('text', '')), 'two commands side by side: `date` got its own output')
    c.check(any(name in uname.get('text', '') for name in ('Darwin', 'Linux', 'Win32NT')), '... and `uname` its own')
    said = s.said()
    c.check('[Codex started sub-agent line_counter (' in said and 'finished' not in said, "the Codex agent's transcript says when its sub-agent started")
    c.check('Counting the lines' not in said and not any(LINES in command for command in by_command), "the sub-agent's own words and command are not among its rows")
    page = s.page('line_counter')
    c.check(s.said(page) == 'Counting the lines of notes.txt.\nnotes.txt has 3 lines.' and [LINES in str(call['input'].get('command')) for call in s.calls(COMMAND_ROW, page)] == [True],
            f"they are those of an agent of its own ({[name for name, _ in s.pages]})")
    c.check('3' in s.calls(COMMAND_ROW, page)[0]['text'], "with the command's own output")
    c.check('/root' not in said, "no path of Codex's is shown")
    no_claude_spend(c, s, page)


def _counted(c: Case, mode: str, last):
    """Codex has a sub-agent count the lines of notes.txt, then ends its turn with `last`. Each of Codex's requests,
    its sub-agent's too, reports 150,000 tokens in: no two fit in one row."""
    c.plain()
    parent = [[use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
              last]
    sub = [[note('Counting the lines of notes.txt.'), run(LINES)], answer('notes.txt has 3 lines.')]
    s = claude(c, [codex_task('Count the lines of notes.txt with a sub-agent.')],
               {'Count the lines of notes.txt with': parent, 'Count the lines of notes.txt.': sub}, mode=mode, codex_input=150_000)
    c.check(s.report() == 'My sub-agent counted 3 lines.', f"the result is Codex's closing words (got {s.report()!r})")
    requests = [r for r in s.mocks.asked('openai') if r['path'].endswith('/responses') and {k.lower(): v for k, v in r['headers'].items()}.get('x-openai-subagent') != 'guardian']
    c.check(reported(s) == {f'{CODEX}-subcodex': [150_000 * len(requests), 10 * len(requests)]},
            f"the rows report the tokens of each of Codex's {len(requests)} requests once ({reported(s)})")
    prompts = {line['message']['id']: _prompt(line) for line in _lines(s) if line.get('type') == 'assistant' and _prompt(line)}
    c.check(prompts and max(prompts.values()) <= ROW_TOKENS, f'no row reports more than {ROW_TOKENS} tokens in ({sorted(prompts.values())})')
    c.check(not any(r['kind'] == 'compacted' for r in s.rows), "the engine's copy of the context is never cut")
    no_claude_spend(c, s)
    return s


@case
def subs_auto(c: Case):
    s = _counted(c, 'auto', answer('My sub-agent counted 3 lines.'))
    said = s.said()
    c.check('[Codex started sub-agent counter (' in said and s.said(s.page('counter')).startswith('Counting the lines'), 'in auto mode too, its start is a line and its work is on a page of its own')
    c.check({model: tokens[0] for model, tokens in reported(s, 'counter').items()} == {f'{CODEX}-subcodex': 300_000}, f"the page reports the sub-agent's own tokens ({reported(s, 'counter')})")
    c.check(not any('counter' in text or 'notes.txt has 3 lines.' in text for text in s.notified()[:-1]), 'its result goes to no agent of the session')
    checkpoints = [n for n, r in enumerate(s.rows) if r['kind'] == 'call' and r['name'].endswith('checkpoint')]
    closing = [n for n, r in enumerate(s.rows) if r['kind'] == 'text' and 'My sub-agent counted 3 lines.' in r['text']]
    c.check(len(closing) == 1 and len([n for n in checkpoints if n < closing[0]]) >= 2,
            f"checkpoint rows before Codex's closing message take what waited, and the message is written once ({len(checkpoints)} checkpoints)")


# Codex's turn ends on words along the way, with no final answer for the rows to wait before: more of its requests
# are left unreported than one row takes when the turn ends.
@case
def backlog_auto(c: Case):
    _counted(c, 'auto', [note('My sub-agent counted 3 lines.')])


@case
def backlog_default(c: Case):
    _counted(c, 'default', [note('My sub-agent counted 3 lines.')])


@case
def subs_two_default(c: Case):
    c.plain()
    parent = [[note('Two sub-agents will look at the notes file.'),
               use('spawn_agent', namespace='collaboration', message='Count for alpha.', task_name='alpha', fork_turns='none'),
               use('spawn_agent', namespace='collaboration', message='Check for beta.', task_name='beta', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=10000)],
              [use('wait_agent', namespace='collaboration', timeout_ms=10000)],
              answer('Both sub-agents are done.')]
    alpha = [[note('Alpha is counting the lines.'), run(LINES)], answer('alpha: notes.txt has 3 lines.')]
    beta = [[note('Beta is checking the system.'), run(SYSTEM)], answer('beta: the system is known.')]
    s = claude(c, [codex_task('Look at the notes file with two sub-agents.')],
               {'with two sub-agents': parent, 'Count for alpha.': alpha, 'Check for beta.': beta})
    c.check(s.report() == 'Both sub-agents are done.', f"the result is Codex's own closing message (got {s.report()!r})")
    alpha, beta = s.page('alpha'), s.page('beta')
    c.check('Alpha is counting' in s.said(alpha) and 'alpha: notes.txt has 3 lines.' in s.said(alpha) and 'Beta' not in s.said(alpha), 'the work of alpha is on its page')
    c.check('Beta is checking' in s.said(beta) and 'beta: the system is known.' in s.said(beta) and 'Alpha' not in s.said(beta), 'that of beta on its own')
    c.check('Alpha is' not in s.said() and 'Beta is' not in s.said(), "neither one's words are among the Codex agent's")


@case
def subs_beside_default(c: Case):
    c.plain()
    # Codex goes on itself while its sub-agent works.
    parent = [[use('spawn_agent', namespace='collaboration', message='Count slowly.', task_name='counter', fork_turns='none')],
              [note('I go on meanwhile.'), pause(2), run(YEAR)],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
              answer('Both are done.')]
    sub = [[note('I start counting.'), pause(1), run(LINES)], [pause(3), run(WORDS)], answer('Counted.')]
    s = claude(c, [codex_task('Have a sub-agent count while you look at the year.')], {'while you look at the year': parent, 'Count slowly.': sub})
    page, own = s.page('counter'), s.calls(COMMAND_ROW)
    first, second = s.calls(COMMAND_ROW, page)
    c.check(first['at'] < own[0]['at'] < second['at'], 'the rows of both come as each works')
    c.check(page[0]['text'] == 'I start counting.' and first['at'] - page[0]['at'] > 0.5, "the sub-agent's words show at once, as Codex's own do")
    c.check(s.report() == 'Both are done.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_tells_default(c: Case):
    c.plain()
    # A sub-agent writes to the Codex that started it, which is no sub-agent for that.
    parent = [[use('spawn_agent', namespace='collaboration', message='Count, and tell me.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)], *[answer('My sub-agent told me: 3.')] * 2]
    sub = [[use('send_message', namespace='collaboration', target='/root', message='There are 3.')], answer('Told.')]
    s = claude(c, [codex_task('Have a sub-agent count and tell you.')], {'Have a sub-agent count': parent, 'Count, and tell me.': sub})
    c.check([name for name, _ in s.pages] == ['A test task', 'counter'], f'the sub-agent alone has a page as one ({[name for name, _ in s.pages]})')
    c.check(s.said().endswith(')]\nMy sub-agent told me: 3.'), f"Codex's closing message ends its page, said once ({s.said()!r})")
    c.check(s.report() == 'My sub-agent told me: 3.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_outlived_default(c: Case):
    c.plain()
    # Codex ends its turn while its sub-agent still runs.
    parent = [[use('spawn_agent', namespace='collaboration', message='Wait a long while.', task_name='sleeper', fork_turns='none')],
              answer('I did not wait for my sub-agent.')]
    sub = [[run(sh('sleep 60', 'Start-Sleep -Seconds 60'))], answer('Slept.')]
    s = claude(c, [codex_task('Start a sub-agent and do not wait for it.')],
               {'do not wait for it': parent, 'Wait a long while.': sub}, timeout=240)
    c.check(s.report() == 'I did not wait for my sub-agent.', f"the result is Codex's own closing message (got {s.report()!r})")
    c.check(s.said().endswith(')]\nI did not wait for my sub-agent.'), f"it ends the Codex agent's page, said once ({s.said()!r})")
    c.check(s.said(s.page('sleeper')) == "[Sub-agent sleeper had not finished when Codex's turn ended]", f"the sub-agent's page says that it had not finished ({s.said(s.page('sleeper'))!r})")
    c.check(s.code == 0 and s.result != '', 'the session ends: nothing waits on the sub-agent after Codex has ended')


@case
def subs_more_default(c: Case):
    c.plain()
    # Codex gives its finished sub-agent more to do, and ends its turn while the sub-agent works on it.
    parent = [[use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
              [use('followup_task', namespace='collaboration', target='/root/counter', message='Now wait a long while.')],
              [pause(2), answer('Counted; it goes on waiting.')]]
    sub = [[run(LINES)], answer('notes.txt has 3 lines.'), [run(sh('sleep 60', 'Start-Sleep -Seconds 60'))], answer('Slept.')]
    s = claude(c, [codex_task('Count the lines of notes.txt with a sub-agent, then give it more.')],
               {'then give it more': parent, 'Count the lines of notes.txt.': sub}, timeout=240)
    c.check(s.report() == 'Counted; it goes on waiting.', f"the result is Codex's own closing message (got {s.report()!r})")
    page = s.page('counter')
    c.check(len(s.pages) == 2 and 'notes.txt has 3 lines.' in s.said(page) and len(s.calls(COMMAND_ROW, page)) == 2, 'given more to do, it goes on on the same page')
    c.check(s.said(page).endswith("[Sub-agent counter had not finished when Codex's turn ended]"), f'which says that it had not finished when Codex ended ({s.said(page)!r})')


@case
def subs_later_auto(c: Case):
    c.plain()
    # A later message: Codex, on another server, gives the sub-agent of its earlier turn more to do.
    parent = [[use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)], answer('It counted 3 lines.'),
              [use('followup_task', namespace='collaboration', target='/root/counter', message='Now the words.')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)], answer('And 3 words.')]
    s = claude(c, [codex_task('Have a sub-agent count.'), say('Waiting.'), lambda body: call('SendMessage', to=agent_id(body), message='And the words?', summary='More'), say('Waiting.')],
               {'Have a sub-agent count.': parent, 'Count the lines of notes.txt.': COUNTED}, mode='auto')
    page = s.page('counter')
    c.check(s.report() == 'And 3 words.' and [name for name, _ in s.pages] == ['A test task', 'counter'], f'no other agent is started ({[name for name, _ in s.pages]})')
    c.check([call['input'].get('description') for call in s.calls(COMMAND_ROW, page)] == ['Run wc -l notes.txt', 'Run wc -w notes.txt'] or len(s.calls(COMMAND_ROW, page)) == 2, "the sub-agent's page goes on")
    c.check('3 lines and 3 words' in s.said(page), 'up to its second closing message')
    no_claude_spend(c, s, page)


@case
def subs_deep_default(c: Case):
    c.plain()
    # Agents nest three deep: a sub-agent's own sub-agent still has a page, one below that has none.
    spawn = lambda name: use('spawn_agent', namespace='collaboration', message=f'Work as {name}.', task_name=name, fork_turns='none')
    steps = lambda name, below: [[spawn(below)], [use('wait_agent', namespace='collaboration', timeout_ms=30000)], answer(f'{name} is done.')]
    s = claude(c, [codex_task('Go three deep.')], {'Go three deep.': steps('Codex', 'one'), 'Work as one.': steps('one', 'two'), 'Work as two.': steps('two', 'three'),
                                                   'Work as three.': [[run(LINES)], answer('three is done.')]})
    c.check([name for name, _ in s.pages] == ['A test task', 'one', 'one/two'], f'each has a page as deep as agents nest ({[name for name, _ in s.pages]})')
    c.check('[Codex started sub-agent one/two (' in s.said(s.page('one')), "a sub-agent's own sub-agent starts on its page")
    c.check('[Codex started sub-agent one/two/three (' in s.said(s.page('one/two')) and '[Sub-agent one/two/three finished]' in s.said(s.page('one/two')), 'below that, its start and end are lines')
    requests = [r for r in s.mocks.asked('openai') if r['path'].endswith('/responses')]
    c.check(reported(s) == {f'{CODEX}-subcodex': [100 * len(requests), 10 * len(requests)]}, f"every request's tokens are reported once ({reported(s)}, {len(requests)} requests)")
    c.check(s.report() == 'Codex is done.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_hook_default(c: Case):
    c.plain()
    kept = _blocking_hook(c)
    # The hook keeps the agent that ends first, the sub-agent's, from ending: Codex alone gives it more to do.
    parent = [[use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
              answer('My sub-agent counted.')]
    s = claude(c, [codex_task('Have a sub-agent count.')], {'Have a sub-agent count.': parent, 'Count the lines of notes.txt.': [[run(LINES)], answer('Three.')]})
    c.check(_hook_runs(kept) == ['Three.', 'My sub-agent counted.'], f"the person's SubagentStop hook runs for both ({_hook_runs(kept)})")
    c.check(not any(HOOK_SAYS in str(r['body'].get('input')) for r in s.mocks.asked('openai')), 'what it says of the sub-agent starts nothing')
    c.check(s.report() == 'My sub-agent counted.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def long_auto(c: Case):
    c.plain()
    # The engine counts the agent's context by the tokens of its latest row: with each of Codex's requests at 55,000
    # tokens and a compaction window of 50,000 (a threshold of 67,000), the last row of Codex's turn, which reports
    # two requests, takes it past the point where the engine cuts its copy.
    shards = 60
    page = sh("seq 1 400 | sed 's/^/row checked against baseline, drift within tolerance, status nominal, line /'",
              '1..400 | ForEach-Object { "row checked against baseline, drift within tolerance, status nominal, line $_" }')
    steps = [[run(f'echo shard {n}; {page}')] for n in range(shards)] + [answer(f'All {shards} shards scanned. Nothing drifted; the codeword for this run is HERON-42.')]
    main = [codex_task('Scan every shard and report.'), lambda body: say(f'Its codeword: {latest(body) or body}'[:2000])]
    s = claude(c, main, steps, mode='auto', timeout=600, env={'CLAUDE_CODE_AUTO_COMPACT_WINDOW': '50000'}, codex_input=55000)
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


WORKFLOW = ('export const meta = { name: "codex-one", description: "One Codex agent with a schema" }; '
            'const r = await agent("Run one command and tell me what it printed.", { agentType: "subcodex:codex", '
            'schema: { type: "object", properties: { printed: { type: "string" } }, required: ["printed"] } }); return r;')
SUBMIT = [[run('echo hello-from-worker')], [use('workflow_result', printed='hello-from-worker')], answer('Submitted.')]


def _workflow(c: Case, mode: str):
    c.plain()
    main = [call('Workflow', script=WORKFLOW), say('Waiting for the workflow.'), lambda body: say(f'It returned: {latest(body)}')]
    # Outside auto mode the Workflow tool needs approval: allowed by rule here.
    s = claude(c, main, SUBMIT, mode=mode, extra=() if mode == 'auto' else ('--allowedTools', 'Workflow'))
    forms = s.calls('StructuredOutput')
    printed = str(forms[0]['input'].get('printed')) if forms else ''
    c.check(len(forms) == 1 and printed == 'hello-from-worker', f"the workflow's form is filled once, by Codex's workflow_result ({printed!r})")
    c.check('hello-from-worker' in s.result, 'the workflow returned the filled form')
    no_claude_spend(c, s)
    c.check(COMMAND_ROW in [call['name'] for call in s.rows if call['kind'] == 'call'], "the workflow's agent mirrored Codex's command")


@case
def workflow_default(c: Case):
    _workflow(c, 'default')


@case
def workflow_auto(c: Case):
    _workflow(c, 'auto')


HOOKED = [[run('echo hello-from-worker')], [use('workflow_result', printed='first')], [use('workflow_result', printed='second')],
          answer('Submitted.')]


def _workflow_hook(c: Case, mode: str):
    c.plain()
    kept = _blocking_hook(c, 'PreToolUse')
    main = [call('Workflow', script=WORKFLOW), say('Waiting for the workflow.'), lambda body: say(f'It returned: {latest(body)}')]
    s = claude(c, main, HOOKED, mode=mode, extra=() if mode == 'auto' else ('--allowedTools', 'Workflow'))
    forms = s.calls('StructuredOutput')
    c.check([str(form['input'].get('printed')) for form in forms] == ['first', 'second'] and HOOK_SAYS in forms[0]['text']
            and HOOK_SAYS not in forms[1]['text'], 'the first workflow result was refused by the hook, the second taken')
    runs = _hook_runs(kept, 'tool_input')
    c.check(runs[:1] == [{'printed': 'first'}], f'the hook was given the first result ({runs[:1]})')
    told = [out for one in s.mocks.asked('openai') for out in outputs(one['body']) if HOOK_SAYS in out]
    c.check(told and 'PreToolUse:StructuredOutput hook' in told[0] and 'accepted' not in told[0],
            "Codex was given the hook's output, marked as the hook's, as the answer to its first submission, not that it was accepted")
    c.check(told and 'validator' not in told[0], f"... and not as a validator's ({told[:1]})")
    returned = re.search(r'<result>(.*?)</result>', s.result, re.S)
    c.check(returned and re.search(r'"printed":\s*"second"', returned.group(1)), f'the workflow returned the result submitted after the hook ({returned and returned.group(1)!r})')
    no_claude_spend(c, s)


@case
def workflow_hook_default(c: Case):
    _workflow_hook(c, 'default')


@case
def workflow_hook_auto(c: Case):
    _workflow_hook(c, 'auto')


def _workflow_unsubmitted(c: Case, *later):
    """A workflow whose Codex ends its first turn without submitting the result, then does `later`."""
    c.plain()
    main = [call('Workflow', script=WORKFLOW), say('Waiting for the workflow.'), lambda body: say(f'It returned: {latest(body)}')]
    s = claude(c, main, [answer('It printed hello-from-worker.'), *later], extra=('--allowedTools', 'Workflow'))
    asked = [str(one['body'].get('input')) for one in s.mocks.asked('openai')]
    c.check(s.traced('Codex turn 2 (remind)') and 'without submitting the workflow result' in asked[1], 'Codex was asked once more for the result, in another turn')
    return s


@case
def workflow_reminded(c: Case):
    s = _workflow_unsubmitted(c, [use('workflow_result', printed='hello-from-worker')], answer('Submitted.'))
    c.check(len(s.calls('StructuredOutput')) == 1 and 'hello-from-worker' in s.result, 'it submitted the result then, and the workflow returned it')


@case
def workflow_unsubmitted(c: Case):
    s = _workflow_unsubmitted(c, answer('I have nothing to submit.'))
    c.check(not s.traced('Codex turn 3') and 'Codex ended without submitting a workflow result.' in s.log, 'without one again, the agent ends with an error, not a third turn')
    c.check(not s.calls('StructuredOutput'), 'no result is made up')


@case
def workflow_plain_auto(c: Case):
    c.plain()
    script = 'export const meta = {name:"plain",description:"Plain Codex result"}; return await agent("Report the greeting.",{agentType:"subcodex:codex"});'
    main = [call('Workflow', script=script), say('Waiting for the workflow.'), lambda body: say(f'It returned: {latest(body)}')]
    s = claude(c, main, PLAIN, mode='auto')
    c.check('hello-from-worker' in s.result, 'a workflow without a schema returns the plain report')
    c.check(not s.calls('StructuredOutput'), 'no structured result is invented')
    no_claude_spend(c, s)


@case
def workflow_subs_default(c: Case):
    c.plain()
    # An agent of a workflow's starts no agents: a sub-agent of its Codex's is not shown, and the agent's rows say when it ends.
    script = 'export const meta = {name:"plain",description:"Plain Codex result"}; return await agent("Have a sub-agent count.",{agentType:"subcodex:codex"});'
    parent = [[use('spawn_agent', namespace='collaboration', message='Count the lines of notes.txt.', task_name='counter', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)], answer('My sub-agent counted.')]
    s = claude(c, [call('Workflow', script=script), say('Waiting for the workflow.'), lambda body: say(f'It returned: {latest(body)}')],
               {'Have a sub-agent count.': parent, 'Count the lines of notes.txt.': COUNTED[:2]}, extra=('--allowedTools', 'Workflow'))
    c.check('My sub-agent counted.' in s.result, 'the workflow returned the result')
    c.check(len(s.pages) == 1 and '[Codex started sub-agent counter (' in s.said() and '[Sub-agent counter finished]' in s.said(), f"its start and end are lines ({s.said()!r})")
    requests = [r for r in s.mocks.asked('openai') if r['path'].endswith('/responses')]
    c.check(reported(s) == {f'{CODEX}-subcodex': [100 * len(requests), 10 * len(requests)]}, f"the sub-agent's tokens are the agent's ({reported(s)}, {len(requests)} requests)")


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
