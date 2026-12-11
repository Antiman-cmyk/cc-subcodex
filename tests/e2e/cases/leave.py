"""Codex asking leave to act outside its sandbox, its sub-agents too: its own reviewer answers."""
import os
import re

from ..harness import Case, case, claude, codex_task
from ..mocks import answer, run, touch, use

WHY = 'The task asks to create this file outside the workspace.'


def _leave(c: Case, mode: str, reviewer: str = 'allow'):
    c.plain()
    target = c.home_file('mark')
    s = claude(c, [codex_task('Create the mark file outside the workspace.')],
               [[run(touch(target), escalate=WHY)], answer('Done.')], mode=mode, reviewer=reviewer)
    c.check(re.search(r'approvals \S+/auto_review,', s.log), "the thread's requests for leave go to Codex's own reviewer")
    return s, target


@case
def leave_reviewer(c: Case):
    s, target = _leave(c, 'default')
    c.check("Codex's own reviewer allowed" in s.said(), "the reviewer's decision is a line")
    c.check(os.path.exists(target), 'the file was created')


@case
def leave_reviewer_auto(c: Case):
    s, target = _leave(c, 'auto')
    c.check("Codex's own reviewer allowed" in s.said() and os.path.exists(target), 'the reviewer allowed it, and the file was created')
    claude_rows = [r for r in s.rows if str(r.get('by', '')).startswith('claude-')]
    c.check(not claude_rows, f"no Claude request in the agent ({[r.get('name') for r in claude_rows]})")


@case
def leave_reviewer_refused(c: Case):
    s, target = _leave(c, 'default', reviewer='deny')
    c.check("Codex's own reviewer refused" in s.said(), "the reviewer's refusal is a line")
    c.check(not os.path.exists(target), 'the file was not created')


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
    reviews = [r for r in s.mocks.asked('openai') if {k.lower(): v for k, v in r['headers'].items()}.get('x-openai-subagent') == 'guardian']
    c.check(reviews, "the sub-agent's request for leave went to Codex's own reviewer")
    c.check(os.path.exists(target), 'which allowed it: the file was created')
    c.check(s.report() == 'My sub-agent made the mark file.', f"the result is Codex's own closing message (got {s.report()!r})")
