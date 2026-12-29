import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig } from '../src/core/config.js'
import { PilotError } from '../src/core/errors.js'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pilot-cfg-'))
  vi.stubEnv('XDG_CONFIG_HOME', dir)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('config', () => {
  it('없으면 기본값을 준다', () => {
    const c = loadConfig()
    expect(c.connections).toEqual([])
    expect(c.syncPolicy).toBe('auto')
    expect(c.syncTtlHours).toBe(24)
  })
  it('저장 후 다시 읽으면 같다', () => {
    const c = loadConfig()
    c.connections.push({ id: 'acme', kind: 'git', location: 'https://github.com/acme/handbook', priority: 0 })
    saveConfig(c)
    expect(loadConfig().connections[0]?.id).toBe('acme')
  })

  const loadError = (text: string): PilotError => {
    mkdirSync(join(dir, 'pilot'), { recursive: true })
    writeFileSync(join(dir, 'pilot/config.json'), text)
    try { loadConfig() } catch (e) { return e as PilotError }
    throw new Error('실패해야 한다')
  }
  it.each([
    ['잘린 JSON', '{"connections": [', /config\.json/],
    ['빈 파일', '', /config\.json/],
    ['객체가 아닌 값', '[]', /\(root\)/],
    ['잘못된 필드 여럿', '{"syncPolicy": "때때로", "connections": [{"id": 1}]}', /connections\.0\.id: .*syncPolicy: /]
  ])('깨진 config.json(%s)은 파일 위치와 해결 방법을 담은 PilotError', (_, text, reason) => {
    const e = loadError(text)
    expect(e).toBeInstanceOf(PilotError)
    expect(e.message).toContain(join(dir, 'pilot/config.json'))
    expect(e.message).toMatch(reason)
    expect(e.hint).toBeTruthy()
  })
  it('깨진 파일의 자격증명을 오류에 싣지 않는다', () => {
    const text = '{"connections":[],"approvedDeclarations":["https://u:sekrit@h",]}'
    expect(() => JSON.parse(text)).toThrow(/sekrit/)   // JSON.parse 오류에는 파일 내용 일부가 들어간다
    expect(loadError(text).message).not.toContain('sekrit')
  })
})
