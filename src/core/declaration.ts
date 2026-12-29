import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { parse, stringify } from 'yaml'
import { z } from 'zod'
import { normalizeRemoteUrl, isGitUrl, hasEmbeddedCredentials } from './git.js'
import { PilotError } from './errors.js'
import type { PilotConfig, Connection } from './config.js'

const schema = z.object({ source: z.string().min(1) })
export type Declaration = z.infer<typeof schema>

const declKey = (d: Declaration) => isGitUrl(d.source) ? normalizeRemoteUrl(d.source) : resolve(d.source)
// 연결의 위치를 선언 key와 같은 방식으로 정규화 — 같은 source를 다른 id로 연결한 중복을 알아본다
const connKey = (c: Connection) => isGitUrl(c.location) ? normalizeRemoteUrl(c.location) : resolve(c.location)
const findByLocation = (config: PilotConfig, key: string): Connection | undefined =>
  config.connections.find(c => connKey(c) === key)

export function readDeclaration(projectRoot: string): Declaration | null {
  const file = join(projectRoot, '.rutter.yaml')
  if (!existsSync(file)) return null
  return schema.parse(parse(readFileSync(file, 'utf8')))
}
export function writeDeclaration(projectRoot: string, source: string): void {
  // 커밋되는 파일이다 — git URL로 인식하지 못하는 형식(ftp:// 등)이라도 자격증명은 기록하지 않는다
  if (hasEmbeddedCredentials(source)) {
    throw new PilotError('URL에 자격증명을 포함할 수 없습니다', 'git credential helper 또는 SSH 키를 사용하세요')
  }
  writeFileSync(join(projectRoot, '.rutter.yaml'), stringify({ source }))
}

// 승인 이력에 있거나, 같은 위치가 이미 연결돼 있으면(다른 id·직접 connect 포함) connected로 본다
export function declarationStatus(decl: Declaration, config: PilotConfig): 'connected' | 'needs-approval' {
  const key = declKey(decl)
  if (config.approvedDeclarations.includes(key)) return 'connected'
  return findByLocation(config, key) ? 'connected' : 'needs-approval'
}

const MAX_ID_LENGTH = 64   // sourceCacheDir가 받는 길이

/** 겹치면 -2, -3…을 붙인다. id는 캐시 디렉토리 이름이라 대소문자를 구분하지 않는 파일시스템에서도 겹치지 않아야 한다 */
function uniqueId(base: string, taken: string[]): string {
  const used = new Set(taken.map(t => t.toLowerCase()))
  let id = base.slice(0, MAX_ID_LENGTH)
  for (let n = 2; used.has(id); n++) id = `${base.slice(0, MAX_ID_LENGTH - `-${n}`.length)}-${n}`
  return id
}

/** 선언을 승인·연결한다. 같은 위치가 이미 연결돼 있으면 중복 connection을 만들지 않고 재사용한다 */
export function approveDeclaration(decl: Declaration, config: PilotConfig): PilotConfig {
  const key = declKey(decl)
  const approvedDeclarations = config.approvedDeclarations.includes(key)
    ? config.approvedDeclarations
    : [...config.approvedDeclarations, key]

  const existing = findByLocation(config, key)
  if (existing) {
    // 이미 연결된 source — 승인 이력만 기록하고 connection은 그대로 둔다
    return { ...config, approvedDeclarations }
  }

  let id = basename(key).toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/^[-_]+/, '')
  if (!id) id = 'source'
  id = uniqueId(id, config.connections.map(c => c.id))
  return {
    ...config,
    approvedDeclarations,
    connections: [...config.connections, {
      id, kind: isGitUrl(decl.source) ? 'git' : 'local',
      location: isGitUrl(decl.source) ? decl.source : resolve(decl.source)
    }]
  }
}

/** 선언에 대응하는 이미 연결된 connection (init이 스텁 문구·apply에 그 id를 쓰기 위함) */
export function connectionForDeclaration(decl: Declaration, config: PilotConfig): Connection | undefined {
  return findByLocation(config, declKey(decl))
}
