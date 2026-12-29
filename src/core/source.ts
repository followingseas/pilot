import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadConfig, type Connection } from './config.js'
import { parseManifest, type RutterManifest } from './manifest.js'
import { sourceCacheDir } from './paths.js'
import { PilotError } from './errors.js'
import { isSameRepo, redactCredentials } from './git.js'
import { cachedOrigin, isCacheOf, isCacheUsable, stageSource, swapCache, withCacheLock } from './cache.js'

export interface RutterSource {
  id: string; kind: 'local' | 'git' | 'project'
  rootDir: string; manifest: RutterManifest; priority: number
}

export function loadSource(conn: Connection): RutterSource {
  const rootDir = conn.kind === 'local' ? conn.location : sourceCacheDir(conn.id)
  if (!existsSync(rootDir)) {
    throw new PilotError(`source '${conn.id}' 캐시가 없습니다`, `pilot sync ${conn.id} 를 실행하세요`)
  }
  if (conn.kind === 'git') {
    const origin = cachedOrigin(conn.id)
    if (origin !== null && !isSameRepo(origin, conn.location)) {
      throw new PilotError(`source '${conn.id}' 캐시가 설정과 다른 저장소의 것입니다 — pilot sync ${conn.id} 를 실행하세요`)
    }
  }
  const manifest = parseManifest(rootDir)
  return { id: conn.id, kind: conn.kind, rootDir, manifest, priority: conn.priority ?? manifest.priority }
}

/** 쓸 수 있는 캐시가 없으면 새로 받는다. clone이나 manifest 확인에 실패하면 기존 캐시를 그대로 둔다 */
export function cloneSource(conn: Connection): void {
  if (isCacheUsable(conn)) return
  const staged = stageSource(conn)
  try {
    withCacheLock(() => {
      if (isCacheUsable(conn)) return   // clone하는 동안 다른 프로세스가 먼저 놓았다
      // conn은 clone하기 전에 읽은 설정이거나 dependency다. 그 id를 다른 저장소의 연결이 쓰고 있으면 건드리지 않는다
      const owners = loadConfig().connections.filter(c =>
        c.kind === 'git' && c.id.toLowerCase() === conn.id.toLowerCase())
      const owner = owners.find(c => c.id === conn.id) ?? owners[0]
      if (owner && !isSameRepo(owner.location, conn.location)) {
        throw new PilotError(`'${owner.id}' 캐시는 다른 저장소의 연결이 쓰고 있어 바꾸지 않았습니다`, 'pilot status 로 연결을 확인하세요')
      }
      swapCache(staged, conn.id)
    })
  } finally {
    rmSync(staged.dir, { recursive: true, force: true })
  }
}

export function fetchSource(conn: Connection): void {
  const dest = sourceCacheDir(conn.id)
  // 캐시가 없거나 다른 저장소의 것이면 fetch로는 고칠 수 없다
  if (!isCacheOf(conn)) { cloneSource(conn); return }
  try {
    // fetch 성공 후에만 reset — 실패하면 기존 캐시 불변.
    // 캐시의 origin은 처음 받은 주소라 설정과 다를 수 있다(http → https). 언제나 설정의 주소에서 받는다
    execFileSync('git', ['fetch', '--depth', '1', conn.location], { cwd: dest, stdio: ['ignore', 'ignore', 'pipe'] })
    execFileSync('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: dest, stdio: ['ignore', 'ignore', 'pipe'] })
  } catch (e) {
    throw new PilotError(`source fetch 실패: ${redactCredentials((e as Error).message)}`)
  }
}

export function loadProjectSource(projectRoot: string): RutterSource | null {
  const dir = join(projectRoot, '.rutter')
  if (!existsSync(join(dir, 'rutter.yaml'))) return null
  const manifest = parseManifest(dir)
  return { id: 'project-local', kind: 'project', rootDir: dir, manifest, priority: manifest.priority }
}
