"""Codex's own sub-agents, each shown by an agent of its own: side by side, beside Codex, outlived, given more to do,
nested, with a SubagentStop hook."""
import re

from ..harness import CODEX, COMMAND_ROW, HOOK_SAYS, Case, blocking_hook, case, claude, codex_task, hook_runs, no_claude_spend, reported
from ..mocks import LINES, WORDS, agent_id, answer, call, note, pause, run, run_for, say, sh, spawn, use, wait_on, wait_subs

YEAR = sh('date +%Y', 'Get-Date -Format yyyy')
SYSTEM = sh('uname', '[Environment]::OSVersion.Platform')


@case
def team_default(c: Case):
    c.plain()
    parent = [
        [note('I will have a sub-agent count the lines of the notes file while I check the date.'),
         spawn('line_counter', 'Count the lines of notes.txt.'),
         run(YEAR), run(SYSTEM)],
        [wait_subs()],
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
    c.check(re.search(r'\[Codex started sub-agent line_counter \(.*\[Sub-agent line_counter finished\]', said, re.S) and said.count('finished]') == 1,
            f"the Codex agent's transcript says when its sub-agent started and when it finished ({said!r})")
    c.check('Counting the lines' not in said and not any(LINES in command for command in by_command), "the sub-agent's own words and command are not among its rows")
    page = s.page('line_counter')
    c.check(s.said(page) == 'Counting the lines of notes.txt.\nnotes.txt has 3 lines.' and [LINES in str(call['input'].get('command')) for call in s.calls(COMMAND_ROW, page)] == [True],
            f"they are those of an agent of its own ({[name for name, _ in s.pages]})")
    c.check('3' in s.calls(COMMAND_ROW, page)[0]['text'], "with the command's own output")
    c.check('/root' not in said, "no path of Codex's is shown")
    no_claude_spend(c, s, page)


def _counted(c: Case, mode: str, last):
    """Codex has a sub-agent count the lines of notes.txt, then ends its turn with `last`. Each of Codex's requests,
    its sub-agent's too, reports 150,000 tokens in."""
    c.plain()
    parent = [[spawn('counter', 'Count the lines of notes.txt.')],
              [wait_subs()],
              last]
    sub = [[note('Counting the lines of notes.txt.'), run(LINES)], answer('notes.txt has 3 lines.')]
    s = claude(c, [codex_task('Count the lines of notes.txt with a sub-agent.')],
               {'Count the lines of notes.txt with': parent, 'Count the lines of notes.txt.': sub}, mode=mode, codex_input=150_000)
    c.check(s.report() == 'My sub-agent counted 3 lines.', f"the result is Codex's closing words (got {s.report()!r})")
    requests = s.requests()
    c.check(reported(s) == {f'{CODEX}-subcodex': [150_000 * len(requests), 10 * len(requests)]},
            f"the rows report the tokens of each of Codex's {len(requests)} requests once ({reported(s)})")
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
    c.check([r['kind'] for r in s.rows[-2:]] == ['text', 'call'] and s.rows[-1]['name'] == 'SubagentHandback' and not s.calls('checkpoint'),
            f"the hand-back comes right after Codex's closing message ({[r.get('name') for r in s.rows]})")
    c.check(said.count('My sub-agent counted 3 lines.') == 1, f"Codex's closing message is said once ({said!r})")


@case
def subs_default(c: Case):
    # Codex's turn ends on words along the way, with no final answer.
    s = _counted(c, 'default', [note('My sub-agent counted 3 lines.')])
    c.check(s.said().count('My sub-agent counted 3 lines.') == 1, f'what Codex said last is said once ({s.said()!r})')
    c.check(not s.calls('checkpoint'), 'no checkpoint is needed where the closing message ends the agent')


@case
def subs_two_default(c: Case):
    c.plain()
    parent = [[note('Two sub-agents will look at the notes file.'),
               spawn('alpha', 'Count for alpha.'),
               spawn('beta', 'Check for beta.')],
              [wait_subs(10000)],
              [wait_subs(10000)],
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
    parent = [[spawn('counter', 'Count slowly.')],
              [note('I go on meanwhile.'), pause(2), run(YEAR)],
              [wait_subs()],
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
    parent = [[spawn('counter', 'Count, and tell me.')],
              [wait_subs()], *[answer('My sub-agent told me: 3.')] * 2]
    sub = [[use('send_message', namespace='collaboration', target='/root', message='There are 3.')], answer('Told.')]
    s = claude(c, [codex_task('Have a sub-agent count and tell you.')], {'Have a sub-agent count': parent, 'Count, and tell me.': sub})
    c.check([name for name, _ in s.pages] == ['A test task', 'counter'], f'the sub-agent alone has a page as one ({[name for name, _ in s.pages]})')
    # The sub-agent may finish before Codex's closing message, after it, or not before Codex's turn ends.
    c.check(s.said().count('My sub-agent told me: 3.') == 1, f"Codex's closing message is on its page once ({s.said()!r})")
    c.check(s.report() == 'My sub-agent told me: 3.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_outlived_default(c: Case):
    c.plain()
    # Codex ends its turn while its sub-agent still runs.
    parent = [[spawn('sleeper', 'Wait a long while.')],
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
    parent = [[spawn('counter', 'Count the lines of notes.txt.')],
              [wait_subs()],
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
    parent = [[spawn('counter', 'Count the lines of notes.txt.')],
              [wait_subs()], answer('It counted 3 lines.'),
              [use('followup_task', namespace='collaboration', target='/root/counter', message='Now the words.')],
              [wait_subs()], answer('And 3 words.')]
    sub = [[run(LINES)], answer('3 lines.'), [run(WORDS)], answer('3 lines and 3 words.')]
    s = claude(c, [codex_task('Have a sub-agent count.'), say('Waiting.'), lambda body: call('SendMessage', to=agent_id(body), message='And the words?', summary='More'), say('Waiting.')],
               {'Have a sub-agent count.': parent, 'Count the lines of notes.txt.': sub}, mode='auto')
    page = s.page('counter')
    c.check(s.report() == 'And 3 words.' and [name for name, _ in s.pages] == ['A test task', 'counter'], f'no other agent is started ({[name for name, _ in s.pages]})')
    commands = [str(call['input'].get('command')) for call in s.calls(COMMAND_ROW, page)]
    c.check(len(commands) == 2 and LINES in commands[0] and WORDS in commands[1], f"the sub-agent's page goes on ({commands})")
    c.check('3 lines and 3 words' in s.said(page), 'up to its second closing message')
    no_claude_spend(c, s, page)


@case
def subs_deep_default(c: Case):
    c.plain()
    # Agents nest three deep: a sub-agent's own sub-agent still has a page, one below that has none.
    steps = lambda name, below: [[spawn(below, f'Work as {below}.')], [wait_subs()], answer(f'{name} is done.')]
    s = claude(c, [codex_task('Go three deep.')], {'Go three deep.': steps('Codex', 'one'), 'Work as one.': steps('one', 'two'), 'Work as two.': steps('two', 'three'),
                                                   'Work as three.': [[run(LINES)], answer('three is done.')]})
    c.check([name for name, _ in s.pages] == ['A test task', 'one', 'one/two'], f'each has a page as deep as agents nest ({[name for name, _ in s.pages]})')
    c.check('[Codex started sub-agent one/two (' in s.said(s.page('one')), "a sub-agent's own sub-agent starts on its page")
    c.check('[Codex started sub-agent one/two/three (' in s.said(s.page('one/two')) and '[Sub-agent one/two/three finished]' in s.said(s.page('one/two')), 'below that, its start and end are lines')
    requests = s.requests()
    c.check(reported(s) == {f'{CODEX}-subcodex': [100 * len(requests), 10 * len(requests)]}, f"every request's tokens are reported once ({reported(s)}, {len(requests)} requests)")
    c.check(s.report() == 'Codex is done.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_hook_default(c: Case):
    c.plain()
    kept = blocking_hook(c)
    # The hook keeps the agent that ends first, the sub-agent's, from ending: Codex alone gives it more to do.
    parent = [[spawn('counter', 'Count the lines of notes.txt.')],
              [wait_subs()],
              answer('My sub-agent counted.')]
    s = claude(c, [codex_task('Have a sub-agent count.')], {'Have a sub-agent count.': parent, 'Count the lines of notes.txt.': [[run(LINES)], answer('Three.')]})
    c.check(hook_runs(kept) == ['Three.', 'My sub-agent counted.'], f"the person's SubagentStop hook runs for both ({hook_runs(kept)})")
    c.check(not any(HOOK_SAYS in str(body['input']) for body in s.requests()), 'what it says of the sub-agent starts nothing')
    c.check(s.report() == 'My sub-agent counted.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def subs_desktop_closing_default(c: Case):
    c.plain()
    # The child goes on talking before the command finishes. Its closing words
    # must follow the separate command result on that same page.
    command = sh('echo BEGIN; sleep 6; echo END-133', 'echo BEGIN; Start-Sleep -Seconds 15; echo END-133')
    parent = [[spawn('refunds', 'Check refunds.')], [wait_subs(40000)], answer('Checks complete.')]
    child = [[run_for(command, 2000)], lambda body: [note('Checking.'), *wait_on(body, 30000)], answer('Refunds: 133.')]
    s = claude(c, [codex_task('Delegate the refund count.')],
               {'Delegate the refund count.': parent, 'Check refunds.': child}, env={'CLAUDE_CODE_ENTRYPOINT': 'claude-desktop'})
    page = s.page('refunds')
    c.check(len(page) >= 2 and page[-2].get('input', {}).get('description') == "How Codex's command ended"
            and 'END-133' in page[-2]['text'], 'the separate command result is on the child page just before its answer')
    c.check(s.said(page) == 'Checking.\nRefunds: 133.', f"the child's closing message appears once ({s.said(page)!r})")
    c.check(s.streamed('Checking.') == s.streamed('Refunds: 133.') == 1, f"the app is given what the page says, once ({s.streamed('Refunds: 133.')})")
    c.check('Refunds: 133.' not in s.said() and s.report() == 'Checks complete.', 'the parent keeps its own report')


@case
def subs_long_default(c: Case):
    c.plain()
    # The engine ends a hook that waits about 40 s with no call of its own under way. Here two wait: the sub-agent's row, and the step of the one that waits on it.
    s = claude(c, [codex_task('Have a sub-agent wait.'), say('Waiting.')],
               {'Have a sub-agent wait.': [[spawn('sleeper', 'Sleep long.')], [wait_subs(90000)], answer('It has waited.')],
                'Sleep long.': [[run_for('sleep 47; echo END', 1000)], *[lambda body: wait_on(body, 25000)] * 2, answer('Slept.')]})
    rows = [call['text'] for call in s.calls(COMMAND_ROW, s.page('sleeper'))]
    c.check(rows == ['END'], f"the sub-agent's command keeps its row to its end ({rows})")
    c.check(s.report() == 'It has waited.', f'and Codex goes on once the sub-agent is done ({s.report()!r})')
