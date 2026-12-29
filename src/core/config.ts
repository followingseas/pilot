import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { configDir } from './paths.js'
import { PilotError, describeIssues } from './errors.js'

const schema = z.object({
  connections: z.array(z.object({
    id: z.string(), kind: z.enum(['local', 'git']), location: z.string(),
    priority: z.number().int().optional()
  })).default([]),
  approvedDeclarations: z.array(z.string()).default([]),
  syncPolicy: z.enum(['auto', 'manual']).default('auto'),
  syncTtlHours: z.number().default(24)
})
export type PilotConfig = z.infer<typeof schema>
export type Connection = PilotConfig['connections'][number]

const file = () => join(configDir(), 'config.json')

const corruptConfig = (reason: string): PilotError => new PilotError(
  `설정 파일을 읽을 수 없습니다: ${file()}: ${reason}`,
  '파일을 고치거나, 다른 곳으로 옮긴 뒤 pilot connect 로 다시 연결하세요')

export function loadConfig(): PilotConfig {
  if (!existsSync(file())) return schema.parse({})
  let raw: unknown
  try { raw = JSON.parse(readFileSync(file(), 'utf8')) }
  catch (e) {
    if (!(e instanceof SyntaxError)) throw corruptConfig((e as Error).message)
    // JSON.parse 오류에는 파일 내용 일부가 들어가므로 위치만 알린다
    const position = e.message.match(/position \d+( \(line \d+ column \d+\))?/)?.[0]
    throw corruptConfig(`JSON 문법 오류${position ? ` (${position})` : ''}`)
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) throw corruptConfig(describeIssues(parsed.error.issues))
  return parsed.data
}
export function saveConfig(c: PilotConfig): void {
  mkdirSync(configDir(), { recursive: true })
  writeFileSync(file(), JSON.stringify(c, null, 2))
}
