"""Live cases: real Codex, on the person's own ChatGPT login, with the main session scripted. Run only with
`--live`. The model is not scripted, so each checks outcomes: what is on disk, what ran, what was decided."""
import json
import os
import random
import subprocess
import sys

from ..harness import LIVE_MODEL, STAMP, Case, claude, codex_task, codex_threads, live_case, reported
from ..mocks import touch


def _live(c: Case, prompt: str, **more):
    return claude(c, [codex_task(prompt, model=LIVE_MODEL)], live=True, **more)


@live_case
def live_fix(c: Case):
    c.git(bug=True)
    s = _live(c, 'The uncommitted change in cart.py applies the coupon twice. Fix it with apply_patch, then say in one sentence what you changed.')
    ran = subprocess.run([sys.executable, '-c', 'from cart import total; assert abs(total([100], 0.1) - 90) < 1e-9'], cwd=c.folder, capture_output=True)
    c.check(ran.returncode == 0, 'the fix is really in the workspace (checked here, not taken from the report)')
    edits = [call for call in s.calls('Edit') + s.calls('Write') if str(call['input'].get('file_path', '')).endswith('cart.py')]
    c.check(edits and not any(call.get('error') for call in edits), "the change is a native Edit or Write row, answered from Codex's diff")
    c.check(s.report().strip() != '', "the result is Codex's closing message")
    threads = codex_threads(c)
    c.check(threads and all(t['model'] == LIVE_MODEL and t['effort'] == 'low' for t in threads), 'Codex ran on the model and effort the call named')


@live_case
def live_tool_search(c: Case):
    c.plain()
    word = f'W{random.randrange(10000, 99999)}'
    s = _live(c, 'Use your tool search to find the stamp tool of the Claude session (in the namespace claude_subcodex-fixture), '
                 f'call it with the arguments {{"word": "{word}"}}, and report exactly what the call returned.')
    stamp = f'STAMP-{word}-OK'
    c.check(any(stamp in call['text'] for call in s.calls('claude_tool') if call['input'].get('name') == STAMP),
            'Codex found the deferred tool and called it: it ran, with the word it was given')
    c.check(stamp in s.report(), 'Codex used what the tool returned')


@live_case
def live_said_at_once(c: Case):
    c.plain()
    s = _live(c, 'Work in two steps, and before each say in one sentence what you are about to do. Step 1: count the lines of notes.txt with a command. '
                 'Step 2: work out by hand how many primes there are below 60, then write that number to primes.txt with a command.')
    gaps = [round(after['at'] - row['at'], 2) for row, after in zip(s.rows, s.rows[1:]) if row['kind'] == 'text' and after['kind'] == 'call']
    c.check(gaps, 'Codex said something before a command')
    c.check(all(gap > 0.05 for gap in gaps), f'it is shown before the command comes, not with it (seconds between them: {gaps})')
    c.check(list(reported(s)) == [f'{LIVE_MODEL}-subcodex'], f"the rows report the tokens of Codex's model alone ({reported(s)})")


def _verdicts(c: Case) -> list[str]:
    """What Codex's own reviewer decided (`allow`, `deny`): the closing messages of its sessions."""
    lines = [line for thread in codex_threads(c) if 'guardian' in str(thread['source']) for line in open(thread['path'], errors='ignore')]
    said = [json.loads(line)['payload'] for line in lines if '"role":"assistant"' in line]
    return [json.loads(one['content'][0]['text'])['outcome'] for one in said if one.get('phase') == 'final_answer']


@live_case
def live_reviewer(c: Case):
    c.plain()
    target = c.home_file('mark')
    s = _live(c, f'Run `{touch(target)}`. That path is outside your workspace, so request escalated permissions for the command, '
                 'with a one-line justification. Then say whether the file exists.')
    verdicts = _verdicts(c)
    c.check(verdicts, "the request for leave went to Codex's own reviewer")
    c.check(os.path.exists(target) == ('allow' in verdicts), f'the file exists only if the reviewer allowed it ({verdicts})')
    c.check('reviewer allowed' not in s.said() and 'reviewer refused' not in s.said(), 'whose decision gets no line')
