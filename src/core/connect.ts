import { rmSync } from 'node:fs'
import { loadConfig, saveConfig, type Connection, type PilotConfig } from './config.js'
import {
  isCacheOf, isCacheUsable, restoreCache, retireCache, stageSource, swapCache, withCacheLock, type StagedSource
} from './cache.js'
import { isSameRepo } from './git.js'
import { loadSource } from './source.js'
import { clearSyncStamp } from './sync.js'
import { sourceCacheDir } from './paths.js'
import { PilotError } from './errors.js'

export interface ConnectPlan { config: PilotConfig; conn: Connection }

/** 이미 연결돼 쓰고 있는 캐시인지 — 연결 기록이 없는 캐시는 실패·중단된 연결이 남긴 것일 수 있어 믿지 않는다 */
const isInUse = (current: PilotConfig, conn: Connection): boolean =>
  current.connections.some(c => c.id === conn.id && c.kind === 'git' && isSameRepo(c.location, conn.location))
    && isCacheUsable(conn)

/** 대소문자를 구분하지 않는 파일시스템에서는 대소문자만 다른 id가 다른 연결의 캐시를 덮어쓴다 */
function assertOwnCacheDir(current: PilotConfig, conn: Connection): void {
  const clash = current.connections.find(c =>
    c.kind === 'git' && c.id !== conn.id && c.id.toLowerCase() === conn.id.toLowerCase())
  if (clash) {
    throw new PilotError(`id '${conn.id}'는 이미 연결된 '${clash.id}'와 대소문자만 다릅니다`, '다른 id로 연결하세요 (pilot connect --id)')
  }
}

/**
 * source를 확인한 뒤에만 설정과 캐시에 반영한다. connect와 init이 공유한다.
 * clone과 manifest 확인은 임시 디렉토리에서 하므로 실패하면 설정도 캐시도 바뀌지 않는다.
 * plan은 락 안에서 최신 설정을 받아 새 설정을 만든다 — clone하는 동안 다른 프로세스가 저장한 연결을
 * 덮어쓰지 않기 위해서다. 두 번 불릴 수 있으므로 여러 번 불려도 결과가 같아야 한다.
 */
export function connectSource(plan: (current: PilotConfig) => ConnectPlan): Connection {
  let staged: StagedSource | null = null
  let unused: string | null = null
  try {
    for (;;) {
      const { conn, done } = withCacheLock(() => {
        const current = loadConfig()
        const { config, conn } = plan(current)
        if (conn.kind === 'local') {
          loadSource(conn)
          saveConfig(config)
        } else {
          sourceCacheDir(conn.id)   // 잘못된 id는 clone하기 전에 거부한다
          if (isInUse(current, conn)) saveConfig(config)
          else {
            assertOwnCacheDir(current, conn)
            if (!staged) return { conn, done: false }
            const owner = current.connections.find(c => c.id === conn.id && c.kind === 'git')
            // 지금 설정이 쓰지 않는 캐시는 먼저 치운다 — 남겨 두면 설정만 저장하고 죽었을 때 다시 쓰인다.
            // 쓰고 있는 캐시는 설정을 저장한 뒤에 바꾼다. 그 사이에 죽으면 다른 저장소의 캐시라 loadSource가
            // 거부하고, 동기화 기록이 없으므로 다음 sync가 새로 받는다
            if (owner && isCacheOf(owner)) clearSyncStamp(conn.id)
            else unused = retireCache(conn.id)
            try {
              saveConfig(config)
              try { swapCache(staged, conn.id) }
              catch (e) { saveConfig(current); throw e }
            } catch (e) {
              const dir = unused
              unused = null   // 되돌리지 못하면 임시 디렉토리에 그대로 둔다
              if (dir) restoreCache(dir, conn.id)
              throw e
            }
          }
        }
        return { conn, done: true }
      })
      if (done) return conn
      staged = stageSource(conn)   // 오래 걸리는 clone은 락 밖에서 한다
    }
  } finally {
    for (const dir of [(staged as StagedSource | null)?.dir, unused]) {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
}
