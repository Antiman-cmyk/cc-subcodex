"""Codex asking leave to act outside its sandbox, its sub-agents too: its own reviewer answers.
Where it needs none: the directories added to the Claude session, and the directory the `@codex` quote names."""
import json
import os
import re

from ..harness import CODEX, COMMAND_ROW, Case, case, claude, codex_task
from ..mocks import agent_id, answer, call, latest, run, say, touch, use

WHY = 'The task asks to create this file outside the workspace.'


def _leave(c: Case, mode: str, reviewer: str = 'allow'):
    c.plain()
    target = c.home_file('mark')
    s = claude(c, [codex_task('Create the mark file outside the workspace.')],
               [[run(touch(target), escalate=WHY)], answer('Done.')], mode=mode, reviewer=reviewer)
    c.check(re.search(r'approvals \S+/auto_review,', s.log) and _reviews(s), "the request for leave went to Codex's own reviewer")
    c.check('reviewer' not in s.said(), 'whose decision gets no line')
    return s, target


def _reviews(s) -> list[dict]:
    """The requests of Codex's own reviewer."""
    return [r for r in s.mocks.asked('openai') if {k.lower(): v for k, v in r['headers'].items()}.get('x-openai-subagent') == 'guardian']


@case
def leave_reviewer(c: Case):
    s, target = _leave(c, 'default')
    c.check(os.path.exists(target), 'the reviewer allowed it: the file was created')
    title = str(s.calls(COMMAND_ROW)[0]['input'].get('description'))
    c.check(title.startswith(f'Run {touch(target)}'[:60]), f"the command's row is titled with the command (got {title!r})")


@case
def leave_reviewer_auto(c: Case):
    s, target = _leave(c, 'auto')
    c.check(os.path.exists(target), 'the reviewer allowed it: the file was created')
    claude_rows = [r for r in s.rows if str(r.get('by', '')).startswith('claude-')]
    c.check(not claude_rows, f"no Claude request in the agent ({[r.get('name') for r in claude_rows]})")


@case
def leave_reviewer_refused(c: Case):
    s, target = _leave(c, 'default', reviewer='deny')
    c.check(not os.path.exists(target), 'the reviewer refused it: the file was not created')
    c.check('declined: it did not run' in s.calls(COMMAND_ROW)[0]['text'], "the command's row says that it did not run")


@case
def leave_reviewer_sub(c: Case):
    c.plain()
    target = c.home_file('mark')
    parent = [[use('spawn_agent', namespace='collaboration', message='Make the mark file outside the workspace.', task_name='marker', fork_turns='none')],
              [use('wait_agent', namespace='collaboration', timeout_ms=30000)],
              answer('My sub-agent made the mark file.')]
    sub = [[run(touch(target), escalate=WHY)], answer('Done.')]
    s = claude(c, [codex_task('Have a sub-agent make the mark file outside the workspace.')],
               {'Have a sub-agent': parent, 'Make the mark file': sub})
    c.check(_reviews(s), "the sub-agent's request for leave went to Codex's own reviewer")
    c.check(os.path.exists(target), 'which allowed it: the file was created')
    c.check(s.report() == 'My sub-agent made the mark file.', f"the result is Codex's own closing message (got {s.report()!r})")


@case
def leave_none_added_dir(c: Case):
    c.plain()
    added = os.path.join(c.home, 'added')
    os.makedirs(added, exist_ok=True)
    target = os.path.join(added, 'mark')
    s = claude(c, [codex_task('Create the mark file in the added directory.')], [[run(touch(target))], answer('Done.')],
               extra=('--add-dir', added))
    c.check(s.traced('workspace roots') and json.dumps(os.path.normpath(added))[1:-1] in s.log, "the directory added to the session is a workspace root of Codex's thread")
    c.check(os.path.exists(target), "Codex's sandbox let it write there, without asking for leave")
    c.check('reviewer' not in s.said(), 'no reviewer line')


@case
def leave_none_cwd(c: Case):
    c.plain()
    elsewhere = os.path.join(c.home, 'elsewhere dir')
    os.makedirs(elsewhere, exist_ok=True)
    s = claude(c, [codex_task('Create the mark file where you work.', head=f'> @codex {CODEX}\n> ~/elsewhere dir')],
               [[run(touch('mark'))], answer('Done.')])
    c.check(os.path.exists(os.path.join(elsewhere, 'mark')), "Codex worked in the directory named from the home folder, and its sandbox let it write there")
    c.check(not os.path.exists(os.path.join(c.folder, 'mark')), "not in the session's")
    c.check('reviewer' not in s.said(), 'no reviewer line')


@case
def leave_cwd_refused(c: Case):
    c.plain()
    s = claude(c, [[codex_task('Go.', head=f'> @codex {CODEX}\n> ~/none'), codex_task('Go.', head=f'@codex model={CODEX} cwd=relative/dir')], say('Noted.')], [answer('Done.')])
    refused = [call['text'] for call in s.main if call['name'] == 'Agent' and call['error']]
    c.check(len(refused) == 2 and all(f'not by its full path: {path}' in text for path, text in zip(('~/none', 'relative/dir'), refused)),
            f'a directory that is not there, or not named by its full path, refuses the call ({refused})')
    c.check(not s.agents, 'no Codex agent started')


@case
def leave_added_dir_gone_after_resume(c: Case):
    c.plain()
    added = os.path.join(c.home, 'added')
    os.makedirs(added, exist_ok=True)
    first_mark, second_mark = os.path.join(added, 'first'), os.path.join(added, 'second')
    first = claude(c, [codex_task('Create the first mark in the added directory.')], [[run(touch(first_mark))], answer('Done.')],
                   mode='auto', extra=('--add-dir', added))
    c.check(os.path.exists(first_mark), 'first session: Codex wrote in the directory added to it')
    ask = [lambda body: call('SendMessage', to=agent_id(body), message='Create the second mark.', summary='Another mark'),
           say('Waiting for the agent.'),
           lambda body: say(f'Its answer: {latest(body)}')]
    second = claude(c, ask, [[run(touch(second_mark))], answer('Tried.')], mode='auto', resume=first.id)
    c.check(re.search(r'subcodex: resume \S+: ok', second.log), "a new process without the directory: the mod reopened Codex's own thread")
    c.check('Tried.' in second.report(), f'Codex ran the command and ended its turn (got {second.report()!r})')
    c.check(not os.path.exists(second_mark), "Codex's sandbox no longer lets it write there")
