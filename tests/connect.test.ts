import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { swapCache, withCacheLock } from '../src/core/cache.js'
import { loadConfig, saveConfig } from '../src/core/config.js'

const execFileAsync = promisify(execFile)
const ROOT = process.cwd()
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx')
const CLI = join(ROOT, 'src/cli/index.ts')
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
const VALID = 'name: Acme\nscope: organization\n'
const BROKEN = 'name: Acme\nscope: galaxy\n'
const TIMEOUT = 60_000

// HOME·설정·캐시·git 전역 설정을 모두 임시 디렉토리로 격리한다. URL은 insteadOf로 로컬 경로에 연결하고(publish하지
// 않은 저장소는 없는 경로가 된다), git이 file 말고 다른 프로토콜은 거부하게 해 네트워크를 쓰지 않는다
let base: string
let env: NodeJS.ProcessEnv
let remotes: Record<string, string>

const HOST = 'https://example.invalid/'
const urlOf = (name: string): string => `${HOST}${name}.git`
const insteadOf = (local: string, url: string): string => `[url "file://${local}"]\n\tinsteadOf = ${url}\n`
const cachePath = (...p: string[]): string => join(base, 'cache/pilot/sources', ...p)
const cacheEntries = (): string[] => existsSync(cachePath()) ? readdirSync(cachePath()).sort() : []
const readCache = (id: string, file: string): string => readFileSync(cachePath(id, file), 'utf8')
const connections = (): { id: string; location: string; priority?: number }[] => {
  const file = join(base, 'cfg/pilot/config.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).connections : []
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(REAL_GIT, ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()

function publish(name: string, files: Record<string, string>): void {
  let dir = remotes[name]
  if (!dir) {
    // 대소문자만 다른 이름도 다른 저장소가 되도록 번호로 디렉토리를 만든다
    dir = join(base, 'remotes', String(Object.keys(remotes).length))
    mkdirSync(dir, { recursive: true })
    git(dir, 'init', '-b', 'main')
    remotes[name] = dir
    appendFileSync(env.GIT_CONFIG_GLOBAL!, insteadOf(dir, urlOf(name)))
  }
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-m', 'update')
}

function makeProject(name: string): string {
  const dir = join(base, name)
  mkdirSync(dir)
  git(dir, 'init', '-b', 'main')
  return dir
}

interface Result { code: number; stdout: string; stderr: string }
async function pilot(args: string[], opts: { cwd?: string; path?: string; preload?: string } = {}): Promise<Result> {
  const runEnv = { ...env }
  if (opts.path) runEnv.PATH = `${opts.path}:${env.PATH}`
  if (opts.preload) runEnv.NODE_OPTIONS = `--import ${pathToFileURL(opts.preload).href}`
  try {
    const { stdout, stderr } = await execFileAsync(TSX, [CLI, ...args], { cwd: opts.cwd ?? base, env: runEnv, encoding: 'utf8' })
    return { code: 0, stdout, stderr }
  } catch (e) {
    const err = e as { code?: number | null; stdout: string; stderr: string }
    return { code: err.code ?? -1, stdout: err.stdout, stderr: err.stderr }
  }
}
const connect = (name: string, id: string, ...rest: string[]) => pilot(['connect', urlOf(name), '--id', id, ...rest])

/** clone이 끝난 직후 afterClone을 실행하는 git 대역 — 타이밍에 기대지 않고 끼어드는 상황을 만든다 */
function gitShim(afterClone: string): string {
  const dir = mkdtempSync(join(base, 'shim-'))
  writeFileSync(join(dir, 'git'), [
    '#!/bin/sh',
    `"${REAL_GIT}" "$@" || exit $?`,
    'if [ "$1" = clone ]; then',
    afterClone,
    'fi'
  ].join('\n'))
  chmodSync(join(dir, 'git'), 0o755)
  return dir
}
/** 두 프로세스가 모두 clone을 마칠 때까지 서로 기다리게 해 반영 단계를 겹치게 한다 */
function bothClonedShim(): string {
  const barrier = mkdtempSync(join(base, 'barrier-'))
  return gitShim([
    `  touch "${barrier}/$$"; n=0`,
    `  while [ "$(ls "${barrier}" | wc -l)" -lt 2 ] && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done`
  ].join('\n'))
}

/** clone을 마친 프로세스를 멈춰 두고, 그 사이에 할 일을 한 뒤 이어 가게 한다 */
async function whilePaused(args: string[], cwd: string, during: () => Promise<void>): Promise<Result> {
  const paused = join(base, 'paused'), resume = join(base, 'resume')
  const path = gitShim(`  touch "${paused}"; n=0; while [ ! -e "${resume}" ] && [ $n -lt 400 ]; do sleep 0.1; n=$((n+1)); done`)
  const running = pilot(args, { cwd, path })
  await vi.waitFor(() => expect(existsSync(paused)).toBe(true), { timeout: 40_000, interval: 50 })
  try { await during() }
  finally { writeFileSync(resume, '') }
  return running
}
const KILL = "process.kill(process.pid, 'SIGKILL')"
const FAIL = "throw new Error('rename 실패')"
/** 캐시와 설정을 바꾸는 rename 중 nth번째를 하기 직전에 프로세스를 죽이거나 오류를 낸다 */
function beforeRename(nth: number, action: string): string {
  const file = join(base, 'rename.mjs')
  writeFileSync(file, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { renameSync } = fs
let n = 0
fs.renameSync = (from, to) => {
  if (String(to).startsWith(${JSON.stringify(base)}) && ++n === ${nth}) ${action}
  return renameSync(from, to)
}
syncBuiltinESMExports()
`)
  return file
}
const documents = async (): Promise<string[]> =>
  JSON.parse((await pilot(['context', '--json'])).stdout).items.map((i: { content: string }) => i.content)
/** 명령이 띄운 백그라운드 sync가 결과를 바꾸지 않게 한다 */
function disableAutoSync(): void {
  const file = join(base, 'cfg/pilot/config.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), syncPolicy: 'manual' }))
}
const lockFile = (): string => join(base, 'cache/pilot/connect.lock')
const deadPid = (): string => execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' }).trim()
const backdate = (path: string, ms: number): void => {
  const old = new Date(Date.now() - ms)
  utimesSync(path, old, old)
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'pilot-connect-')))
  remotes = {}
  env = {
    ...process.env,
    HOME: join(base, 'home'), XDG_CONFIG_HOME: join(base, 'cfg'), XDG_CACHE_HOME: join(base, 'cache'),
    GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file'
  }
  mkdirSync(env.HOME!)
  writeFileSync(env.GIT_CONFIG_GLOBAL!, insteadOf(`${join(base, 'missing')}/`, HOST))
})
afterEach(() => { vi.unstubAllEnvs(); rmSync(base, { recursive: true, force: true }) })

describe('연결 실패', () => {
  it('manifest가 없으면 캐시와 설정을 남기지 않고, 원격이 고쳐지면 다시 연결된다', async () => {
    publish('acme/rutter', { 'rules.md': '# v1' })
    const failed = await connect('acme/rutter', 'r')
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('rutter.yaml이 없습니다')
    expect(failed.stderr).not.toContain(cachePath())          // 지워질 임시 경로를 안내하지 않는다
    expect(cacheEntries()).toEqual([])
    expect(connections()).toEqual([])

    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# v2' })
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# v2')
    expect(connections().map(c => c.id)).toEqual(['r'])
  }, TIMEOUT)

  it('init도 manifest가 고쳐지면 다시 실행해 연결된다', async () => {
    publish('acme/rutter', { 'rutter.yaml': BROKEN })
    const proj = makeProject('proj')
    expect((await pilot(['init', '--source', urlOf('acme/rutter'), '--yes'], { cwd: proj })).code).toBe(1)
    expect(cacheEntries()).toEqual([])

    publish('acme/rutter', { 'rutter.yaml': VALID })
    expect((await pilot(['init', '--yes'], { cwd: proj })).code).toBe(0)
    expect(readFileSync(join(proj, 'CLAUDE.md'), 'utf8')).toContain('Acme')
  }, TIMEOUT)

  it('init이 받은 dependency의 manifest가 깨져 있어도 고쳐지면 다시 받는다', async () => {
    publish('acme/dep', { 'rutter.yaml': BROKEN })
    publish('acme/rutter', {
      'rutter.yaml': `${VALID}dependencies:\n  - name: dep\n    repository: ${urlOf('acme/dep')}\n`
    })
    const proj = makeProject('proj')
    expect((await pilot(['init', '--source', urlOf('acme/rutter'), '--yes'], { cwd: proj })).code).toBe(1)
    expect(cacheEntries()).toEqual(['rutter'])

    publish('acme/dep', { 'rutter.yaml': VALID })
    expect((await pilot(['init', '--yes'], { cwd: proj })).code).toBe(0)
  }, TIMEOUT)

  it('dependency의 캐시 id가 연결된 id와 같아도 연결된 캐시를 바꾸지 않는다', async () => {
    publish('acme/used', { 'rutter.yaml': VALID, 'rules.md': '# 사용 중' })
    publish('acme/lib', { 'rutter.yaml': VALID })
    publish('acme/rutter', {
      'rutter.yaml': `${VALID}priority: 1\ndependencies:\n  - name: lib\n    repository: ${urlOf('acme/lib')}\n`
    })
    await connect('acme/used', 'dep-lib')
    const result = await pilot(['init', '--source', urlOf('acme/rutter'), '--yes'], { cwd: makeProject('proj') })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("'dep-lib'")
    expect(readCache('dep-lib', 'rules.md')).toBe('# 사용 중')
  }, TIMEOUT)

  it('연결되지 않은 채 남아 있던 캐시는 다시 쓰지 않고 새로 받는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# v1' })
    await connect('acme/rutter', 'r')
    await pilot(['disconnect', 'r', '--keep-cache'])
    publish('acme/rutter', { 'rules.md': '# v2' })
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# v2')
  }, TIMEOUT)

  // 순서: 1) 남아 있던 캐시 치우기 2) 설정 저장 3) 새 캐시 놓기
  it.each([2, 3])('다시 연결하다 %d번째 단계에서 실패하면 남겨 둔 캐시를 되돌린다', async nth => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 남겨 둔 캐시' })
    await connect('acme/rutter', 'r')
    await pilot(['disconnect', 'r', '--keep-cache'])
    publish('acme/rutter', { 'rules.md': '# v2' })
    const failed = await pilot(['connect', urlOf('acme/rutter'), '--id', 'r'], { preload: beforeRename(nth, FAIL) })
    expect(failed.code).not.toBe(0)
    expect(failed.stderr).toContain('rename 실패')
    expect(connections()).toEqual([])
    expect(cacheEntries()).toEqual(['r'])
    expect(readCache('r', 'rules.md')).toBe('# 남겨 둔 캐시')
  }, TIMEOUT)
})

describe('이미 연결된 캐시', () => {
  it('같은 id로 다른 저장소를 연결하다 실패하면 캐시와 설정이 그대로다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 사용 중' })
    publish('acme/other', { 'rutter.yaml': BROKEN })
    await connect('acme/rutter', 'r')
    const before = connections()

    expect((await connect('acme/other', 'r')).code).toBe(1)     // manifest 검증 실패
    const missing = await connect('acme/missing', 'r')          // clone 실패
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain(join(base, 'missing/acme/missing.git'))
    expect(readCache('r', 'rules.md')).toBe('# 사용 중')
    expect(connections()).toEqual(before)
    expect(cacheEntries()).toEqual(['r'])
  }, TIMEOUT)

  it('같은 저장소를 다시 연결하면 원격이 깨져 있어도 캐시를 유지하고 priority만 바꾼다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 사용 중' })
    await connect('acme/rutter', 'r')
    publish('acme/rutter', { 'rutter.yaml': BROKEN })
    expect((await connect('acme/rutter', 'r', '--priority', '5')).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# 사용 중')
    expect(connections()[0]?.priority).toBe(5)
  }, TIMEOUT)

  it('새 캐시를 놓지 못하면 치워 둔 캐시를 되돌린다', () => {
    vi.stubEnv('XDG_CACHE_HOME', env.XDG_CACHE_HOME!)
    mkdirSync(cachePath('r'), { recursive: true })
    writeFileSync(cachePath('r', 'rules.md'), '# 사용 중')
    const dir = cachePath('.staging-r-test')
    mkdirSync(dir)
    expect(() => swapCache({ dir, repo: join(dir, 'missing') }, 'r')).toThrow(/ENOENT/)
    expect(readCache('r', 'rules.md')).toBe('# 사용 중')
  })

  it('다른 저장소로 바꾸다 캐시를 놓지 못하면 설정과 캐시가 모두 그대로다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 사용 중' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 새 저장소' })
    await connect('acme/rutter', 'r')
    const before = connections()
    const failed = await pilot(['connect', urlOf('acme/other'), '--id', 'r'], { preload: beforeRename(3, FAIL) })
    expect(failed.code).not.toBe(0)
    expect(failed.stderr).toContain('rename 실패')
    expect(connections()).toEqual(before)
    expect(readCache('r', 'rules.md')).toBe('# 사용 중')
  }, TIMEOUT)

  it('같은 저장소를 다른 주소로 다시 연결하면 sync는 설정의 주소에서 받는다', async () => {
    publish('acme/mirror', { 'rutter.yaml': VALID, 'rules.md': '# 이전 주소' })
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 설정의 주소' })
    const http = urlOf('acme/rutter').replace('https:', 'http:')
    appendFileSync(env.GIT_CONFIG_GLOBAL!, insteadOf(remotes['acme/mirror']!, http))
    await pilot(['connect', http, '--id', 'r'])
    expect(readCache('r', 'rules.md')).toBe('# 이전 주소')

    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(connections().map(c => c.location)).toEqual([urlOf('acme/rutter')])
    expect((await pilot(['sync', 'r'])).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# 설정의 주소')
  }, TIMEOUT)

  it('대소문자만 다른 id가 이미 둘 있으면 sync는 자기 id의 저장소를 받는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# r' })
    mkdirSync(join(base, 'cfg/pilot'), { recursive: true })
    writeFileSync(join(base, 'cfg/pilot/config.json'), JSON.stringify({
      connections: [
        { id: 'R', kind: 'git', location: urlOf('acme/other') }, { id: 'r', kind: 'git', location: urlOf('acme/rutter') }
      ]
    }))
    expect((await pilot(['sync', 'r'])).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# r')
  }, TIMEOUT)

  it('대소문자만 다른 id로는 연결하지 않는다 — 캐시 디렉토리가 같아질 수 있다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 사용 중' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 다른 저장소' })
    await connect('acme/rutter', 'r')
    const clash = await connect('acme/other', 'R')
    expect(clash.code).toBe(1)
    expect(clash.stderr).toContain("'r'")
    expect(readCache('r', 'rules.md')).toBe('# 사용 중')
    expect(connections().map(c => c.id)).toEqual(['r'])
  }, TIMEOUT)

  it('같은 id로 다른 저장소를 연결하면 캐시가 그 저장소로 바뀐다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 이전' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 새 저장소' })
    await connect('acme/rutter', 'r')
    expect((await connect('acme/other', 'r')).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# 새 저장소')
    expect(connections().map(c => c.location)).toEqual([urlOf('acme/other')])
    expect(cacheEntries()).toEqual(['r'])
  }, TIMEOUT)
})

describe('경로의 대소문자만 다른 저장소', () => {
  it('다른 저장소로 보고 새로 받는다 — 경로의 대소문자를 구분하는 호스트가 있다', async () => {
    publish('acme/RUTTER', { 'rutter.yaml': VALID, 'rules.md': '# 이전' })
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 새 저장소' })
    await connect('acme/RUTTER', 'r')
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(connections().map(c => c.location)).toEqual([urlOf('acme/rutter')])
    expect(readCache('r', 'rules.md')).toBe('# 새 저장소')
  }, TIMEOUT)
})

describe('연결 도중 프로세스가 죽은 경우', () => {
  it('clone 직후 죽으면 연결이 남지 않고, 다시 연결하면 최신 내용을 받는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# v1' })
    const dead = await pilot(['connect', urlOf('acme/rutter'), '--id', 'r'], { path: gitShim('  kill -9 $PPID') })
    expect(dead.code).not.toBe(0)
    expect(connections()).toEqual([])
    expect(existsSync(cachePath('r'))).toBe(false)

    publish('acme/rutter', { 'rules.md': '# v2' })
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# v2')
  }, TIMEOUT)

  it('죽은 프로세스가 남긴 임시 디렉토리는 오래되면 다음 연결이 치운다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    await pilot(['connect', urlOf('acme/rutter'), '--id', 'r'], { path: gitShim('  kill -9 $PPID') })
    const leftover = cacheEntries()
    expect(leftover).toHaveLength(1)
    const recent = cachePath('.staging-recent')
    mkdirSync(recent)                                           // 다른 프로세스가 지금 받고 있는 것
    backdate(cachePath(leftover[0]!), 2 * 3600_000)

    await connect('acme/rutter', 'r')
    expect(cacheEntries()).toEqual(['.staging-recent', 'r'])
  }, TIMEOUT)

  // 순서: 1) 설정 저장 2) 이전 캐시 치우기 3) 새 캐시 놓기
  it.each([1, 2, 3])('다른 저장소로 바꾸다 %d번째 단계 직전에 죽어도 설정과 다른 문서를 주지 않는다', async nth => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 이전' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 새 저장소' })
    await connect('acme/rutter', 'r')
    await pilot(['sync', 'r'])
    disableAutoSync()

    const dead = await pilot(['connect', urlOf('acme/other'), '--id', 'r'], { preload: beforeRename(nth, KILL) })
    expect(dead.code).not.toBe(0)
    if (nth === 1) {   // 설정이 그대로면 쓰던 캐시도 그대로여야 한다
      expect(connections()[0]?.location).toBe(urlOf('acme/rutter'))
      expect(await documents()).toEqual(['# 이전'])
      return
    }
    expect(connections()[0]?.location).toBe(urlOf('acme/other'))
    expect(await documents()).toEqual([])
    // 이전 저장소의 동기화 기록이 남으면 자동 sync가 돌지 않는다
    expect(JSON.parse((await pilot(['status', '--json'])).stdout)[0].lastSyncAt).toBeNull()
    backdate(lockFile(), 60_000)
    expect((await pilot(['sync', 'r'])).code).toBe(0)
    expect(await documents()).toEqual(['# 새 저장소'])
  }, TIMEOUT)

  // 순서: 1) 남아 있던 캐시 치우기 2) 설정 저장 3) 새 캐시 놓기
  it.each([1, 2, 3])('남아 있던 캐시가 있을 때 %d번째 단계 직전에 죽어도 그 캐시를 다시 쓰지 않는다', async nth => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# v1' })
    await connect('acme/rutter', 'r')
    disableAutoSync()
    await pilot(['disconnect', 'r', '--keep-cache'])
    publish('acme/rutter', { 'rules.md': '# v2' })

    const dead = await pilot(['connect', urlOf('acme/rutter'), '--id', 'r'], { preload: beforeRename(nth, KILL) })
    expect(dead.code).not.toBe(0)
    expect(await documents()).toEqual([])
    backdate(lockFile(), 60_000)
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(await documents()).toEqual(['# v2'])
  }, TIMEOUT)

  it('락을 쥔 채 죽었어도 다음 연결이 오래된 락을 회수한다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    mkdirSync(join(base, 'cache/pilot'), { recursive: true })
    writeFileSync(lockFile(), deadPid())
    backdate(lockFile(), 60_000)
    expect((await connect('acme/rutter', 'r')).code).toBe(0)
    expect(readdirSync(join(base, 'cache/pilot'))).toEqual(['sources'])
  }, TIMEOUT)

  it('락에 적힌 pid를 지금 프로세스가 다시 쓰고 있어도 오래된 락을 회수한다', () => {
    vi.stubEnv('XDG_CACHE_HOME', env.XDG_CACHE_HOME!)
    mkdirSync(join(base, 'cache/pilot'), { recursive: true })
    writeFileSync(lockFile(), `${process.pid}-old`)
    backdate(lockFile(), 60_000)
    expect(withCacheLock(() => 'ok')).toBe('ok')
  })

  it('버려진 락을 둘이 함께 회수해도 먼저 회수하던 프로세스를 밀어내지 않는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    mkdirSync(join(base, 'cache/pilot'), { recursive: true })
    const guard = `${lockFile()}.reclaim`, live = String(process.pid)
    for (const file of [lockFile(), guard]) { writeFileSync(file, deadPid()); backdate(file, 60_000) }
    // guard가 오래됐는지 확인한 직후에 다른 프로세스가 회수를 시작한 상황을 만든다
    const preload = join(base, 'stat.mjs')
    writeFileSync(preload, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { statSync } = fs
let done = false
fs.statSync = (path, options) => {
  const st = statSync(path, options)
  if (!done && path === ${JSON.stringify(guard)}) { done = true; fs.writeFileSync(path, '${live}') }
  return st
}
syncBuiltinESMExports()
`)
    const running = pilot(['connect', urlOf('acme/rutter'), '--id', 'r'], { preload })
    await vi.waitFor(() => expect(readFileSync(guard, 'utf8')).toBe(live), { timeout: 20_000, interval: 10 })
    await sleep(1000)
    const kept = existsSync(guard)
    const connected = connections()
    rmSync(guard, { force: true })
    expect((await running).code).toBe(0)
    expect(kept).toBe(true)
    expect(connected).toEqual([])
  }, TIMEOUT)
})

describe('두 프로세스가 동시에 연결하는 경우', () => {
  it('같은 저장소를 같은 id로 연결하면 둘 다 성공하고 연결은 하나다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# v1' })
    const path = bothClonedShim()
    const args = ['connect', urlOf('acme/rutter'), '--id', 'r']
    const results = await Promise.all([pilot(args, { path }), pilot(args, { path })])
    expect(results.map(r => r.code), results.map(r => r.stderr).join('\n')).toEqual([0, 0])
    expect(connections().map(c => c.id)).toEqual(['r'])
    expect(readCache('r', 'rules.md')).toBe('# v1')
    expect(cacheEntries()).toEqual(['r'])
  }, TIMEOUT)

  it('다른 id로 연결해도 서로의 연결을 덮어쓰지 않는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    const path = bothClonedShim()
    const results = await Promise.all(['a', 'b'].map(id =>
      pilot(['connect', urlOf('acme/rutter'), '--id', id], { path })))
    expect(results.map(r => r.code), results.map(r => r.stderr).join('\n')).toEqual([0, 0])
    expect(connections().map(c => c.id).sort()).toEqual(['a', 'b'])
    expect(cacheEntries()).toEqual(['a', 'b'])
  }, TIMEOUT)

  it('init이 clone하는 동안 다른 프로세스가 저장한 연결을 덮어쓰지 않는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    publish('acme/other', { 'rutter.yaml': `${VALID}priority: 1\n` })
    const result = await whilePaused(['init', '--source', urlOf('acme/rutter'), '--yes'], makeProject('proj'), async () => {
      expect((await connect('acme/other', 'other')).code).toBe(0)
    })
    expect(result.code, result.stderr).toBe(0)
    expect(connections().map(c => c.id).sort()).toEqual(['other', 'rutter'])
  }, TIMEOUT)

  it('clone이 오래 걸려도 다른 연결이 그 임시 디렉토리를 치우지 않는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    publish('acme/other', { 'rutter.yaml': VALID })
    const result = await whilePaused(['connect', urlOf('acme/rutter'), '--id', 'r'], base, async () => {
      expect(cacheEntries()).toHaveLength(1)
      backdate(cachePath(cacheEntries()[0]!), 2 * 3600_000)
      expect((await connect('acme/other', 'other')).code).toBe(0)
    })
    expect(result.code, result.stderr).toBe(0)
    expect(cacheEntries()).toEqual(['other', 'r'])
  }, TIMEOUT)

  it.each([0, 60_000])('살아 있는 프로세스가 %dms 전부터 락을 쥐고 있으면 기다렸다가 반영한다', async age => {
    publish('acme/rutter', { 'rutter.yaml': VALID })
    let holding = Promise.resolve()
    const result = await whilePaused(['connect', urlOf('acme/rutter'), '--id', 'r'], base, async () => {
      const token = `${process.pid}-other`
      writeFileSync(lockFile(), token)
      backdate(lockFile(), age)
      holding = sleep(2000).then(() => {
        expect(connections()).toEqual([])
        expect(existsSync(cachePath('r'))).toBe(false)
        expect(readFileSync(lockFile(), 'utf8')).toBe(token)
        rmSync(lockFile())
      })
    })
    await holding
    expect(result.code, result.stderr).toBe(0)
    expect(connections().map(c => c.id)).toEqual(['r'])
  }, TIMEOUT)

  it('sync하는 동안 같은 id가 다른 저장소로 바뀌면 새 캐시를 되돌리지 않는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 이전' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 새 저장소' })
    await connect('acme/rutter', 'r')
    rmSync(cachePath('r'), { recursive: true })                 // sync가 clone부터 하게 한다
    const result = await whilePaused(['sync', 'r'], base, async () => {
      expect((await connect('acme/other', 'r')).code).toBe(0)
    })
    expect(result.code).toBe(1)
    expect(connections()[0]?.location).toBe(urlOf('acme/other'))
    expect(readCache('r', 'rules.md')).toBe('# 새 저장소')
  }, TIMEOUT)

  it('이름이 같은 다른 저장소를 두 프로젝트에서 init하면 각자의 캐시를 갖는다', async () => {
    publish('one/rutter', { 'rutter.yaml': 'name: One\nscope: organization\npriority: 1\n' })
    publish('two/rutter', { 'rutter.yaml': 'name: Two\nscope: organization\npriority: 2\n' })
    const path = bothClonedShim()
    const results = await Promise.all(['one', 'two'].map(name =>
      pilot(['init', '--source', urlOf(`${name}/rutter`), '--yes'], { cwd: makeProject(name), path })))
    expect(results.map(r => r.code), results.map(r => r.stderr).join('\n')).toEqual([0, 0])
    expect(connections()).toHaveLength(2)
    for (const c of connections()) {
      const want = c.location === urlOf('one/rutter') ? 'One' : 'Two'
      expect(readCache(c.id, 'rutter.yaml')).toContain(`name: ${want}`)
    }
  }, TIMEOUT)
})

describe('설정 저장', () => {
  it('symlink와 파일 권한을 유지하고 임시 파일을 남기지 않는다', () => {
    vi.stubEnv('XDG_CONFIG_HOME', env.XDG_CONFIG_HOME!)
    const dir = join(base, 'cfg/pilot')
    const real = join(base, 'dotfiles.json')
    mkdirSync(dir, { recursive: true })
    writeFileSync(real, '{}')
    chmodSync(real, 0o600)
    symlinkSync(real, join(dir, 'config.json'))
    saveConfig({ ...loadConfig(), syncPolicy: 'manual' })
    expect(lstatSync(join(dir, 'config.json')).isSymbolicLink()).toBe(true)
    expect(statSync(real).mode & 0o777).toBe(0o600)
    expect(loadConfig().syncPolicy).toBe('manual')
    expect([...readdirSync(dir), ...readdirSync(base)].filter(n => n.includes('.tmp-'))).toEqual([])
  })
  it('umask로 줄어드는 권한과 아직 없는 파일을 가리키는 symlink도 유지한다', () => {
    vi.stubEnv('XDG_CONFIG_HOME', env.XDG_CONFIG_HOME!)
    // 설정 폴더도 symlink이고, 그 안의 상대 경로 symlink는 실제 폴더를 기준으로 풀린다
    const dir = join(base, 'cfg/pilot')
    mkdirSync(join(base, 'dotfiles/pilot'), { recursive: true })
    mkdirSync(join(base, 'cfg'))
    symlinkSync(join(base, 'dotfiles/pilot'), dir)
    symlinkSync('../config.json', join(dir, 'config.json'))
    const real = join(base, 'dotfiles/config.json')
    saveConfig(loadConfig())
    expect(lstatSync(join(dir, 'config.json')).isSymbolicLink()).toBe(true)
    chmodSync(real, 0o664)
    saveConfig(loadConfig())
    expect(statSync(real).mode & 0o777).toBe(0o664)
  })
  it('끊어진 symlink가 이어져 있으면 중간 symlink를 두고 마지막 대상에 쓴다', () => {
    vi.stubEnv('XDG_CONFIG_HOME', env.XDG_CONFIG_HOME!)
    const dir = join(base, 'cfg/pilot')
    mkdirSync(dir, { recursive: true })
    symlinkSync(join(dir, 'middle'), join(dir, 'config.json'))
    symlinkSync(join(base, 'dotfiles.json'), join(dir, 'middle'))
    saveConfig(loadConfig())
    expect(lstatSync(join(dir, 'middle')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(base, 'dotfiles.json'))).toBe(true)
  })
  it('저장하지 못하면 임시 파일을 남기지 않는다', () => {
    vi.stubEnv('XDG_CONFIG_HOME', env.XDG_CONFIG_HOME!)
    const config = loadConfig()
    mkdirSync(join(base, 'cfg/pilot/config.json'), { recursive: true })   // 디렉토리 위로는 rename할 수 없다
    expect(() => saveConfig(config)).toThrow()
    expect(readdirSync(join(base, 'cfg/pilot'))).toEqual(['config.json'])
  })
})

describe('sync', () => {
  it('캐시가 설정과 다른 저장소의 것이면 설정의 저장소로 새로 받는다', async () => {
    publish('acme/rutter', { 'rutter.yaml': VALID, 'rules.md': '# 이전' })
    publish('acme/other', { 'rutter.yaml': VALID, 'rules.md': '# 설정의 저장소' })
    await connect('acme/rutter', 'r')
    const file = join(base, 'cfg/pilot/config.json')
    writeFileSync(file, readFileSync(file, 'utf8').replace(urlOf('acme/rutter'), urlOf('acme/other')))
    expect((await pilot(['sync', 'r'])).code).toBe(0)
    expect(readCache('r', 'rules.md')).toBe('# 설정의 저장소')
  }, TIMEOUT)
})
