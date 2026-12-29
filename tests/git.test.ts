import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  normalizeRemoteUrl, detectProject, isGitIgnored, isGitUrl, hasEmbeddedCredentials, redactCredentials
} from '../src/core/git.js'
import { GitNotFoundError } from '../src/core/errors.js'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

describe('normalizeRemoteUrl', () => {
  it.each([
    ['git@github.com:acme/payment-api.git', 'github.com/acme/payment-api'],
    ['https://github.com/Acme/Payment-API', 'github.com/acme/payment-api'],
    ['ssh://git@github.com/acme/payment-api.git', 'github.com/acme/payment-api'],
    ['https://gitlab.com/team/sub/proj.git', 'gitlab.com/team/sub/proj'],
    ['deploy@git.example.com:acme/rutter.git', 'git.example.com/acme/rutter'],
    ['HTTPS://github.com/acme/rutter', 'github.com/acme/rutter'],
    ['SSH://git@github.com/acme/rutter', 'github.com/acme/rutter']
  ])('%s → %s', (input, want) => {
    expect(normalizeRemoteUrl(input)).toBe(want)
  })
})

describe('isGitUrl', () => {
  it.each([
    'https://github.com/acme/rutter.git', 'HTTPS://github.com/acme/rutter.git', 'ssh://git@github.com/acme/rutter.git',
    'git@github.com:acme/rutter.git', 'deploy@git.example.com:acme/rutter.git', 'first.last@host:rutter', 'git@[::1]:rutter'
  ])('%s 은 git URL', url => { expect(isGitUrl(url)).toBe(true) })
  it.each([
    '/srv/rutter', './user@host:rutter', '../rutter', 'dir/user@host:rutter', 'rutter@2.0', 'C:\\rutter',
    '-u@host:rutter', '--upload-pack=x@host:rutter', 'user@-oProxyCommand=x:rutter', 'git@-oProxyCommand=x:rutter',
    'git@dir/x:rutter', 'git@[-oProxyCommand=x]:rutter'
  ])('%s 은 git URL이 아니다', url => { expect(isGitUrl(url)).toBe(false) })
})

describe('hasEmbeddedCredentials', () => {
  // 바꾸기 전의 판정 — 표의 '전' 열이 실제 동작이었는지와, 거부하던 URL을 새로 통과시키지 않는지 확인하는 데 쓴다
  const previous = (url: string): boolean =>
    /^[a-z+]+:\/\/[^@/\s]+@/i.test(url) && !/^ssh:\/\/git@/i.test(url) && !/^[a-z+]+:\/\/git@/i.test(url)

  const table: [url: string, before: boolean, after: boolean][] = [
    // 자격증명이 없는 URL — 그대로 허용
    ['https://github.com/acme/rutter.git', false, false],
    ['https://example.com:8443/acme/rutter.git', false, false],
    ['https://example.com/@acme/rutter', false, false],
    ['https://example.com:8443/@acme/rutter', false, false],
    ['https://[::1]:8443/@acme/rutter', false, false],
    ['git@github.com:acme/rutter.git', false, false],
    ['deploy@git.example.com:acme/rutter.git', false, false],
    ['/srv/user@host/rutter', false, false],
    // 사용자 이름이 git 하나뿐 — 비밀이 없으므로 그대로 허용
    ['ssh://git@github.com/acme/rutter.git', false, false],
    ['ssh://git@example.com:2222/acme/rutter.git', false, false],
    ['https://git@github.com/acme/rutter.git', false, false],
    ['git+https://git@github.com/acme/rutter.git', false, false],
    // 인코딩하지 않은 '/' 앞까지가 정상 주소와 같은 모양이라 구분할 수 없는 값 — 그대로 허용
    ['https://user:12/ken@example.com/r.git', false, false],
    ['https://tok/en@example.com/r.git', false, false],
    // 그대로 거부
    ['https://user:token@example.com/r.git', true, true],
    ['https://token@example.com/r.git', true, true],
    ['https://:token@example.com/r.git', true, true],
    ['https://git:token@example.com/r.git', true, true],
    ['https://git%3Atoken@example.com/r.git', true, true],
    ['https://x-access-token:token@github.com/acme/r.git', true, true],
    ['HTTPS://user:token@example.com/r.git', true, true],
    ['+https://user:token@example.com/r.git', true, true],
    ['ssh://git:token@example.com/r.git', true, true],
    ['ssh://deploy@example.com/r.git', true, true],
    ['https://user:to#ken@example.com/r.git', true, true],
    ['https://user:to?ken@example.com/r.git', true, true],
    // 통과하던 것을 새로 거부
    ['https://git@token@example.com/r.git', false, true],
    ['ssh://git@token@example.com/r.git', false, true],
    ['https://user:to/ken@example.com/r.git', false, true],
    ['https://user:to ken@example.com/r.git', false, true],
    ['https://git@user:to/ken@example.com/r.git', false, true],
    [' https://user:token@example.com/r.git', false, true],
    ['h2+x://user:token@example.com/r.git', false, true]
  ]

  it.each(table)('%s — 전: %s, 후: %s', (url, before, after) => {
    expect(previous(url)).toBe(before)
    expect(hasEmbeddedCredentials(url)).toBe(after)
  })
  it('거부하던 URL을 새로 허용하지 않는다', () => {
    // 표 밖의 조합도 확인한다: 구분자와 'git'을 이어 붙인 모든 userinfo
    const parts = ['', 'git', 'tok', ':', '@', '/', '?', '#', ' ', '%40', '8']
    for (const scheme of ['https', 'ssh', 'git+ssh', '+https', '+']) {
      for (const a of parts) for (const b of parts) for (const c of parts) for (const d of parts) {
        const url = `${scheme}://${a}${b}${c}${d}@example.com/r.git`
        if (previous(url)) expect(hasEmbeddedCredentials(url), url).toBe(true)
      }
    }
  })
  it('userinfo에 @가 있어도 마지막 @까지 가린다', () => {
    expect(redactCredentials('clone https://git@token@example.com/r.git 실패'))
      .toBe('clone https://***@example.com/r.git 실패')
  })
})

describe('detectProject', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  it('git 실행 파일이 없으면 null이 아니라 GitNotFoundError', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-nogit-'))
    vi.stubEnv('PATH', dir)
    expect(() => detectProject(dir)).toThrow(GitNotFoundError)
  })
  it('디렉토리가 없는 것은 git이 없는 것과 구분한다', () => {
    expect(detectProject(join(tmpdir(), 'pilot-no-such-dir'))).toBeNull()
  })
  it('git root와 정규화된 origin을 반환한다', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-proj-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/payment-api.git'], { cwd: dir })
    const p = detectProject(dir)
    expect(p?.remote).toBe('github.com/acme/payment-api')
  })
  it('git repo가 아니면 null', () => {
    expect(detectProject(tmpdir())).toBeNull()
  })
})

describe('isGitIgnored', () => {
  it('gitignore된 파일은 true, 아닌 파일은 false', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pilot-ign-'))
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
    writeFileSync(join(dir, '.gitignore'), 'CLAUDE.md\n')
    expect(isGitIgnored(dir, 'CLAUDE.md')).toBe(true)
    expect(isGitIgnored(dir, 'AGENTS.md')).toBe(false)
  })
  it('git repo가 아니면 false', () => {
    expect(isGitIgnored(mkdtempSync(join(tmpdir(), 'pilot-ign-')), 'x')).toBe(false)
  })
})
