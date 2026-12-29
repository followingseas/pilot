import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Connection } from './config.js'
import { parseManifest } from './manifest.js'
import { cacheDir, sourceCacheDir } from './paths.js'
import { ManifestError, PilotError } from './errors.js'
import { isSameRepo, redactCredentials, runGit } from './git.js'

// 락과 임시 디렉토리에는 만든 프로세스의 pid를 적는다. 오래됐고 그 프로세스가 죽었을 때만 버려진 것으로 본다
const LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 20_000
const LOCK_POLL_MS = 50
const STAGING_PREFIX = '.staging-'   // source id에는 '.'을 쓸 수 없어 캐시 디렉토리와 겹치지 않는다
const STAGING_STALE_MS = 60 * 60_000

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** 확인하는 사이에 다른 프로세스가 지웠으면 false */
function isOlderThan(path: string, ms: number): boolean {
  const st = statSync(path, { throwIfNoEntry: false })
  return st !== undefined && Date.now() - st.mtimeMs > ms
}

/**
 * owner가 살아 있는 다른 프로세스의 pid로 시작하는지. pid가 없으면 false.
 * 자기 pid면 죽은 프로세스의 pid를 다시 쓰는 것이다(컨테이너에서는 매번 같을 수 있다)
 */
function isOwnerAlive(owner: string): boolean {
  const pid = Number(/^[1-9]\d*/.exec(owner)?.[0])
  if (!pid || pid === process.pid) return false
  try { process.kill(pid, 0); return true }                             // 0은 신호를 보내지 않고 있는지만 확인한다
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }    // 다른 사용자의 프로세스
}

/** 락 파일의 내용. 락이 없으면 null */
function lockOwner(lock: string): string | null {
  try { return readFileSync(lock, 'utf8') }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    return null
  }
}

function isAbandoned(lock: string): boolean {
  const owner = lockOwner(lock)
  // 나이를 마지막에 본다. 확인하는 사이에 다른 프로세스가 새로 잡은 락이면 여기서 걸러진다
  return owner !== null && !isOwnerAlive(owner) && isOlderThan(lock, LOCK_STALE_MS)
}

/** 버려진 락을 지운다. 둘이 함께 회수하다 늦은 쪽이 새 락을 지우지 않도록, 회수도 한 번에 한 프로세스만 한다 */
function reclaimLock(lock: string): void {
  const guard = `${lock}.reclaim`
  try { writeFileSync(guard, String(process.pid), { flag: 'wx' }) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    if (isAbandoned(guard)) reclaimLock(guard)   // guard를 쥔 채 죽었다. guard도 같은 방법으로 회수해야 산 것을 지우지 않는다
    return
  }
  try { if (isAbandoned(lock)) rmSync(lock, { force: true }) }
  finally { rmSync(guard, { force: true }) }
}

/** 연결 설정과 source 캐시를 함께 바꾸는 구간을 직렬화한다(best-effort, 단일 머신 기준) */
export function withCacheLock<T>(fn: () => T): T {
  mkdirSync(cacheDir(), { recursive: true })
  const lock = join(cacheDir(), 'connect.lock')
  const token = `${process.pid}-${Math.random()}`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try { writeFileSync(lock, token, { flag: 'wx' }); break }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
    if (Date.now() > deadline) {
      throw new PilotError('다른 pilot 명령이 연결을 바꾸는 중입니다',
        `완료를 기다린 뒤 다시 실행하세요. 실행 중인 pilot이 없으면 ${lock} 파일을 지우세요`)
    }
    if (isAbandoned(lock)) reclaimLock(lock)
    sleepSync(LOCK_POLL_MS)
  }
  try { return fn() }
  finally {
    // 그 사이에 락 파일이 지워지고 다른 프로세스가 새로 잡았다면 그 락은 지우지 않는다
    if (lockOwner(lock) === token) rmSync(lock, { force: true })
  }
}

/** 프로세스가 죽으면 다음 clone이 치울 수 있도록 만든 프로세스를 이름에 남긴다 */
const makeStagingDir = (id: string): string =>
  mkdtempSync(join(cacheDir(), 'sources', `${STAGING_PREFIX}${process.pid}-${id}-`))

/** 캐시를 clone한 주소. 알 수 없으면 null */
export function cachedOrigin(id: string): string | null {
  // --file로 캐시 자신의 설정만 읽는다. `git remote get-url`은 insteadOf를 펼친 값을 주고, .git이 없으면 상위 저장소를 읽는다
  const gitConfig = join(sourceCacheDir(id), '.git', 'config')
  if (!existsSync(gitConfig)) return null
  try { return runGit(['config', '--file', gitConfig, '--get', 'remote.origin.url'], { cwd: sourceCacheDir(id) }) }
  catch { return null }
}

/** 캐시가 conn이 가리키는 저장소를 clone한 것인지 */
export function isCacheOf(conn: Connection): boolean {
  const origin = cachedOrigin(conn.id)
  return origin !== null && isSameRepo(origin, conn.location)
}

export function isCacheUsable(conn: Connection): boolean {
  if (!isCacheOf(conn)) return false
  try { parseManifest(sourceCacheDir(conn.id)); return true }
  catch (e) {
    if (!(e instanceof PilotError)) throw e
    return false
  }
}

export interface StagedSource { dir: string; repo: string }

/** 원격을 임시 디렉토리에 받아 manifest까지 확인한다. 실패하면 아무것도 남기지 않는다. 성공하면 호출자가 dir을 지운다 */
export function stageSource(conn: Connection): StagedSource {
  const sourcesDir = join(cacheDir(), 'sources')
  mkdirSync(sourcesDir, { recursive: true })
  removeStaleStaging(sourcesDir)
  const dir = makeStagingDir(conn.id)
  const repo = join(dir, 'repo')
  try {
    execFileSync('git', ['clone', '--depth', '1', conn.location, repo], { stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw new PilotError(`source clone 실패: ${redactCredentials((e as Error).message)}`)
  }
  try { parseManifest(repo) }
  catch (e) {
    rmSync(dir, { recursive: true, force: true })
    if (!(e instanceof ManifestError)) throw e
    // 곧 지워질 임시 경로 대신 원격 주소로 알려 준다
    throw new PilotError(e.message.replace(e.file, `${redactCredentials(conn.location)} 의 rutter.yaml`),
      '원격 저장소의 rutter.yaml을 고친 뒤 다시 실행하세요')
  }
  return { dir, repo }
}

// 프로세스가 강제 종료되면 임시 디렉토리가 남는다. clone은 오래 걸릴 수 있으므로 만든 프로세스가 죽은 것만 치운다
function removeStaleStaging(sourcesDir: string): void {
  for (const name of readdirSync(sourcesDir).filter(n => n.startsWith(STAGING_PREFIX))) {
    const path = join(sourcesDir, name)
    if (isOwnerAlive(name.slice(STAGING_PREFIX.length)) || !isOlderThan(path, STAGING_STALE_MS)) continue
    rmSync(path, { recursive: true, force: true })
  }
}

/** 준비된 source를 id의 캐시로 놓는다. 놓지 못하면 이전 캐시를 되돌린다. withCacheLock 안에서 호출해야 한다 */
export function swapCache(staged: StagedSource, id: string): void {
  const dest = sourceCacheDir(id)
  const retired = join(staged.dir, 'retired')
  const hadCache = existsSync(dest)
  if (hadCache) renameSync(dest, retired)
  try { renameSync(staged.repo, dest) }
  catch (e) {
    if (hadCache) renameSync(retired, dest)
    throw e
  }
}

/** id의 캐시를 치우고 옮긴 디렉토리를 돌려준다(없으면 null). 삭제는 오래 걸릴 수 있어 호출자가 락 밖에서 한다 */
export function retireCache(id: string): string | null {
  const dest = sourceCacheDir(id)
  if (!existsSync(dest)) return null
  const dir = makeStagingDir(id)
  renameSync(dest, join(dir, 'retired'))
  return dir
}

/** retireCache로 치운 캐시를 되돌린다. withCacheLock 안에서 호출해야 한다 */
export function restoreCache(dir: string, id: string): void {
  renameSync(join(dir, 'retired'), sourceCacheDir(id))
  rmdirSync(dir)
}
