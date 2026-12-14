import { describe, expect, test } from 'claude-code/testing'

import { readDirective } from '../../hooks/agents'

// The first line of a prompt may be for the mod: `@codex ...`. It is cut
// from what Codex reads, and nothing else of the prompt is touched.

describe('the @codex line', () => {
  test('names a model and an effort, and is cut from the task', () => {
    const read = readDirective('@codex model=gpt-x effort=ultra\nFix the bug.\nThen test.')
    expect(read.asked).toEqual({ model: 'gpt-x', effort: 'ultra' })
    expect(read.rest).toBe('Fix the bug.\nThen test.')
  })

  test('a prompt without it is the task as it is', () => {
    const read = readDirective('Fix the bug.\n@codex model=gpt-x')
    expect(read.asked).toEqual({ model: undefined, effort: undefined })
    expect(read.cwd).toBeUndefined()
    expect(read.rest).toBe('Fix the bug.\n@codex model=gpt-x')
  })

  test('names the directory Codex works in, a path with spaces in quotes', () => {
    expect(readDirective('@codex cwd=G:\\Projects\\Repo-wt\\x\nGo.').cwd).toBe('G:\\Projects\\Repo-wt\\x')
    const read = readDirective('@codex model=gpt-x cwd="/Users/a b/repo" effort=low\nGo.')
    expect(read.cwd).toBe('/Users/a b/repo')
    expect(read.asked).toEqual({ model: 'gpt-x', effort: 'low' })
    expect(read.rest).toBe('Go.')
  })

  test('asks for Fast with the word fast alone, not inside a value', () => {
    expect(readDirective('@codex model=gpt-x fast\nGo.').asked).toEqual({ model: 'gpt-x', effort: undefined, serviceTier: 'priority' })
    expect(readDirective('@codex fast effort=low\nGo.').asked).toEqual({ model: undefined, effort: 'low', serviceTier: 'priority' })
    expect(readDirective('@codex cwd="/a fast b" faster\nGo.').asked.serviceTier).toBeUndefined()
  })
})
