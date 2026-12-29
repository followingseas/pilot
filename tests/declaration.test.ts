import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDeclaration, writeDeclaration, declarationStatus, approveDeclaration } from '../src/core/declaration.js'
import { sourceCacheDir } from '../src/core/paths.js'
import type { PilotConfig } from '../src/core/config.js'

const baseConfig: PilotConfig = {
  connections: [], approvedDeclarations: [], syncPolicy: 'auto', syncTtlHours: 24
}

describe('declaration', () => {
  it('.rutter.yaml을 읽는다 (없으면 null)', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-decl-'))
    expect(readDeclaration(root)).toBeNull()
    writeFileSync(join(root, '.rutter.yaml'), 'source: https://github.com/acme/handbook\n')
    expect(readDeclaration(root)?.source).toContain('acme/handbook')
  })
  it('미승인 선언은 needs-approval, 승인 후엔 connected', () => {
    const decl = { source: 'https://github.com/acme/handbook.git' }
    expect(declarationStatus(decl, baseConfig)).toBe('needs-approval')
    const approved = approveDeclaration(decl, baseConfig)
    expect(declarationStatus(decl, approved)).toBe('connected')
    expect(approved.connections[0]?.id).toBe('handbook')
    expect(approved.connections[0]?.kind).toBe('git')
  })
  it('파생 id를 source cache dir 문자셋에 맞게 정규화한다', () => {
    const decl = { source: 'https://github.com/acme/config.v2.git' }
    const approved = approveDeclaration(decl, baseConfig)
    expect(approved.connections[0]?.id).toBe('config-v2')
  })
  const approveAll = (sources: string[], config = baseConfig): string[] =>
    sources.reduce((c, source) => approveDeclaration({ source }, c), config).connections.map(c => c.id)

  it('id가 여러 번 겹치면 -2, -3, -4를 차례로 붙인다', () => {
    expect(approveAll(['a', 'b', 'c', 'd'].map(o => `https://example.com/${o}/rutter`)))
      .toEqual(['rutter', 'rutter-2', 'rutter-3', 'rutter-4'])
  })
  it('이름이 길어도 접미사를 포함해 64자를 넘지 않고, 서로 다르다', () => {
    const ids = approveAll(Array.from({ length: 11 }, (_, i) => `https://example.com/o${i}/${'x'.repeat(70)}`))
    expect(new Set(ids).size).toBe(11)
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(64)
      expect(() => sourceCacheDir(id)).not.toThrow()
    }
    expect(ids[1]).toBe(`${'x'.repeat(62)}-2`)
    expect(ids[10]).toBe(`${'x'.repeat(61)}-11`)
  })
  it('대소문자만 다른 id도 겹친 것으로 본다 — 캐시 디렉토리가 같아질 수 있다', () => {
    const config: PilotConfig = {
      ...baseConfig, connections: [{ id: 'Rutter', kind: 'git', location: 'https://example.com/a/rutter' }]
    }
    expect(approveAll(['https://example.com/b/rutter'], config)).toEqual(['Rutter', 'rutter-2'])
  })
  it('SCP 형식 source는 git 연결로 승인한다', () => {
    const { connections } = approveDeclaration({ source: 'deploy@git.example.com:acme/rutter.git' }, baseConfig)
    expect(connections[0]).toEqual({ id: 'rutter', kind: 'git', location: 'deploy@git.example.com:acme/rutter.git' })
  })
  it('git URL로 인식하지 못하는 형식이라도 자격증명은 기록하지 않는다', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-decl-'))
    for (const source of ['ftp://user:sekrit@example.com/r', ' https://user:sekrit@example.com/r']) {
      expect(() => writeDeclaration(root, source)).toThrow(/자격증명/)
    }
    expect(existsSync(join(root, '.rutter.yaml'))).toBe(false)
  })
  it('같은 source가 다른 id로 이미 연결돼 있으면 connected로 보고 중복을 안 만든다', () => {
    // 사용자가 pilot connect로 다른 id('followingseas')를 먼저 연결한 상황
    const config: PilotConfig = {
      ...baseConfig,
      connections: [{ id: 'followingseas', kind: 'git', location: 'https://github.com/acme/handbook.git' }]
    }
    const decl = { source: 'https://github.com/acme/handbook' } // .git 유무·정규화 무관하게 같은 위치
    expect(declarationStatus(decl, config)).toBe('connected')
    const approved = approveDeclaration(decl, config)
    expect(approved.connections).toHaveLength(1)          // 중복 connection 없음
    expect(approved.connections[0]?.id).toBe('followingseas')
    expect(approved.approvedDeclarations).toContain('github.com/acme/handbook')
  })
})
