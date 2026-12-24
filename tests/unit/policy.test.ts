import { describe, expect, test } from 'claude-code/testing'

import { afresh, policyFor, promptFor, rootsFor, rootsWithout } from '../../hooks/turn'

// How a thread is opened, and the prompt for a thread that lacks earlier messages.

describe('how a thread is opened', () => {
  test("the person's own approval policy is left alone; where they set none, Codex asks when it needs more than its sandbox", () => {
    expect(policyFor(true, undefined).approvalPolicy).toBeUndefined()
    expect(policyFor(false, undefined).approvalPolicy).toBe('on-request')
  })

  test("Codex's own reviewer answers a request for leave, as in the person's Codex app, and the sandbox is as configured", () => {
    expect(policyFor(false, undefined)).toEqual({ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' })
  })

  test("the call's effort is the thread's own setting, so that sub-agents take it too", () => {
    expect(policyFor(true, 'low')).toEqual({ approvalsReviewer: 'auto_review', config: { model_reasoning_effort: 'low' } })
  })
})

describe("a turn's workspace roots", () => {
  const base = ['C:\\repo', 'G:\\Cache']

  test("the directories added to the Claude session follow Codex's own roots", () => {
    expect(rootsFor(base, base, ['D:\\extra'], true)).toEqual(['C:\\repo', 'G:\\Cache', 'D:\\extra'])
  })

  test('none are given where the thread has them already, or the session added none', () => {
    expect(rootsFor(base, base, [], true)).toBeUndefined()
    expect(rootsFor(base, [...base, 'D:\\extra'], ['D:\\extra'], true)).toBeUndefined()
  })

  test("a directory Codex has is not given twice: on Windows whatever its case and slashes", () => {
    expect(rootsFor(base, base, ['c:/Repo/', 'D:\\extra', 'd:\\EXTRA'], true)).toEqual(['C:\\repo', 'G:\\Cache', 'D:\\extra'])
    expect(rootsFor(['/repo'], ['/repo'], ['/Repo'], false)).toEqual(['/repo', '/Repo'])
  })

  test("a directory the session no longer has is taken out, back to Codex's own", () => {
    expect(rootsFor(base, [...base, 'D:\\extra'], [], true)).toEqual(base)
  })

  test("a reopened thread's roots, less those the mod added, are Codex's own: one the session no longer has is taken out", () => {
    const reopened = [...base, 'D:\\extra']
    const own = rootsWithout(reopened, ['d:/EXTRA/'], true)
    expect(own).toEqual(base)
    expect(rootsFor(own, reopened, [], true)).toEqual(base)
    expect(rootsFor(own, reopened, ['D:\\extra'], true)).toBeUndefined()
  })
})

describe('a new thread for an agent that was told things Codex does not have', () => {
  const said = ['Remember the codeword OTTER. Then run sleep 600.', 'Forget the sleep. Reply with the codeword.']

  test("it is given everything the caller said, oldest first", () => {
    for (const isLost of [false, true]) {
      const text = afresh(said, isLost)
      expect(text.indexOf(said[0] as string)).toBeGreaterThan(0)
      expect(text.indexOf(said[1] as string)).toBeGreaterThan(text.indexOf(said[0] as string))
      expect(text.endsWith(said[1] as string)).toBe(true)
    }
  })

  test('it is told why: messages that had not reached it, or a thread that is gone with its work', () => {
    expect(afresh(said, false)).toContain('had not reached you yet')
    expect(afresh(said, false)).not.toContain('could not be reopened')
    expect(afresh(said, true)).toContain('could not be reopened')
  })

  test('the last message is what to do now only where the earlier ones were given before', () => {
    expect(afresh(said, true)).toContain('the last is what to do now')
    expect(afresh(said, false)).not.toContain('the last is what to do now')
  })
})

describe('what a Codex turn is given', () => {
  test('one message as it is; several as messages that had not reached Codex, the last being what to do now', () => {
    expect(promptFor(['Fix the bug.'], false)).toBe('Fix the bug.')
    const text = promptFor(['Fix the bug.', 'Also add a test.'], false)
    expect(text).toContain('had not reached you yet')
    expect(text.endsWith('Also add a test.')).toBe(true)
  })

  test('messages sent as its last turn was ending are said to be from the delegating agent', () => {
    const text = promptFor(['Stop after the first file.'], true)
    expect(text).toContain('from the agent that delegated this task')
    expect(text.endsWith('Stop after the first file.')).toBe(true)
  })
})
