import { describe, expect, test } from 'claude-code/testing'

import { readDirective } from '../../hooks/agents'

// What a prompt begins with may be for the mod: a quote, `> @codex ...`. It is
// cut from what Codex reads, and nothing else of the prompt is touched.

describe('the @codex quote', () => {
  test('names a model and a level, and is cut from the task with the blank line after it', () => {
    const read = readDirective('> @codex gpt-x ultra\n\nFix the bug.\n\nThen test.')
    expect(read.asked).toEqual({ model: 'gpt-x', effort: 'ultra' })
    expect(read.cwd).toBeUndefined()
    expect(read.rest).toBe('Fix the bug.\n\nThen test.')
    expect(readDirective('> @codex high\n\nGo.').asked).toEqual({ model: undefined, effort: 'high' })
    expect(readDirective('> @codex\n\n  Go.').rest).toBe('  Go.')
  })

  test('asks for Fast with the word fast', () => {
    expect(readDirective('> @codex gpt-x fast\n\nGo.').asked).toEqual({ model: 'gpt-x', effort: undefined, serviceTier: 'priority' })
  })

  test('names the directory Codex works in on its second line, whole', () => {
    const read = readDirective('> @codex gpt-x low\n> ~/Application Support/a repo\n\nGo.')
    expect(read).toEqual({ asked: { model: 'gpt-x', effort: 'low' }, cwd: '~/Application Support/a repo', thread: undefined, rest: 'Go.' })
    expect(readDirective('> @codex\n> `/repo`\n\nGo.').cwd).toBe('/repo')
    expect(readDirective('> @codex\n> G:\\Projects\\Repo-wt\\x\n\nGo.').cwd).toBe('G:\\Projects\\Repo-wt\\x')
    expect(readDirective('> @codex gpt-x /repo\n\nGo.').cwd).toBe('/repo')
  })

  test('ends where the task quotes something itself', () => {
    const read = readDirective('> @codex gpt-x\n> "It fails on empty input."\n\nFix it.')
    expect(read.cwd).toBeUndefined()
    expect(read.rest).toBe('> "It fails on empty input."\n\nFix it.')
  })

  test('a prompt without it is the task as it is', () => {
    const prompt = '\nFix the bug.\n> @codex gpt-x'
    const read = readDirective(prompt)
    expect(read.asked).toEqual({ model: undefined, effort: undefined })
    expect(read.rest).toBe(prompt)
  })

  test('is read too as a line, its values by name, one with spaces in double quotes', () => {
    const read = readDirective('@codex model=gpt-x cwd="/Users/a b/repo" effort=low fast\nGo.')
    expect(read).toEqual({ asked: { model: 'gpt-x', effort: 'low', serviceTier: 'priority' }, cwd: '/Users/a b/repo', thread: undefined, rest: 'Go.' })
    expect(readDirective('@codex cwd=G:\\Projects\\Repo-wt\\x\nGo.').cwd).toBe('G:\\Projects\\Repo-wt\\x')
    expect(readDirective('@codex thread=t-1\nShown here.')).toMatchObject({ thread: 't-1', rest: 'Shown here.' })
  })
})
