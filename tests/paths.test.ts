import { describe, it, expect } from 'vitest'
import { mkdtempSync, symlinkSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveWithin } from '../src/core/paths.js'
import { PilotError } from '../src/core/errors.js'

describe('resolveWithin', () => {
  const root = mkdtempSync(join(tmpdir(), 'pilot-'))

  it('루트 안의 상대 경로를 절대 경로로 푼다', () => {
    expect(resolveWithin(root, 'a/b.md')).toBe(join(root, 'a/b.md'))
  })
  it('..로 루트를 벗어나면 throw', () => {
    expect(() => resolveWithin(root, '../escape.md')).toThrow(/벗어/)
  })
  it('symlink로 루트를 벗어나면 throw', () => {
    const outside = mkdtempSync(join(tmpdir(), 'pilot-out-'))
    mkdirSync(join(root, 'links'), { recursive: true })
    symlinkSync(outside, join(root, 'links/evil'))
    expect(() => resolveWithin(root, 'links/evil/x.md')).toThrow(/벗어/)
  })

  describe('깊은 symlink', () => {
    const deep = mkdtempSync(join(tmpdir(), 'pilot-deep-'))
    const outside = mkdtempSync(join(tmpdir(), 'pilot-out-'))
    mkdirSync(join(deep, 'a/b'), { recursive: true })
    mkdirSync(join(outside, 'x/y'), { recursive: true })
    writeFileSync(join(outside, 'x/y/f.md'), '밖')
    symlinkSync(join(outside, 'x'), join(deep, 'a/b/out'))          // 중간 디렉토리가 밖을 가리킨다
    symlinkSync(join(deep, 'a/b/out'), join(deep, 'chain'))         // symlink를 거쳐 다시 symlink
    symlinkSync(join(outside, 'x/y/f.md'), join(deep, 'a/file.md')) // 파일 자체가 밖을 가리킨다
    symlinkSync(join(outside, 'none.md'), join(deep, 'dangling.md'))   // 밖의 아직 없는 파일을 가리킨다
    symlinkSync('dangling.md', join(deep, 'dangling-chain.md'))
    symlinkSync('loop.md', join(deep, 'loop.md'))
    // '..'은 symlink를 푼 뒤의 위치에서 올라간다: up은 outside/x/y → up/../f.md 는 outside/x/f.md
    symlinkSync(join(outside, 'x/y'), join(deep, 'up'))
    symlinkSync('up/../f.md', join(deep, 'parent-missing.md'))
    writeFileSync(join(outside, 'x/exists.md'), '밖')
    symlinkSync('up/../exists.md', join(deep, 'parent-exists.md'))
    symlinkSync('nodir/../self.md', join(deep, 'self.md'))
    symlinkSync('a/b/../b/new.md', join(deep, 'parent-inside.md'))
    symlinkSync('a/b', join(deep, 'inside'))
    symlinkSync('AGENTS.md', join(deep, 'CLAUDE.md'))               // 안의 아직 없는 파일을 가리킨다

    it.each([
      'a/b/out/y/f.md', 'a/b/out/no/such/f.md', 'chain/y/f.md', 'chain/no/such/f.md',
      'a/file.md', 'dangling.md', 'dangling-chain.md', 'inside/out/y/f.md',
      'parent-missing.md', 'parent-exists.md'
    ])('%s 은 밖을 가리키므로 throw', path => {
      expect(() => resolveWithin(deep, path)).toThrow(/벗어/)
    })
    it.each(['inside/new.md', 'inside/no/such/f.md', 'CLAUDE.md', 'parent-inside.md'])('%s 은 안을 가리키므로 허용', path => {
      expect(resolveWithin(deep, path)).toBe(join(deep, path))
    })
    it.each(['loop.md', 'self.md'])('%s 은 끝나지 않는 symlink이므로 PilotError', path => {
      expect(() => resolveWithin(deep, path)).toThrow(PilotError)
      expect(() => resolveWithin(deep, path)).toThrow(/순환/)
    })
  })
})
