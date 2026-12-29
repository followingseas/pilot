import { resolve } from 'node:path'
import type { Command } from 'commander'
import type { Connection } from '../../core/config.js'
import { connectSource } from '../../core/connect.js'
import { PilotError } from '../../core/errors.js'
import { isGitUrl, hasEmbeddedCredentials, redactCredentials, normalizeRemoteUrl } from '../../core/git.js'

const locationKey = (l: string): string => isGitUrl(l) ? normalizeRemoteUrl(l) : resolve(l)

export function registerConnect(program: Command): void {
  program.command('connect')
    .argument('<location>', 'rutter 위치 (로컬 경로 또는 git URL)')
    .requiredOption('--id <id>', 'source id')
    .option('--priority <n>', 'scope 동률 시 우선순위')
    .option('--json', 'JSON 출력')
    .action((location: string, opts: { id: string; priority?: string; json?: boolean }) => {
      const kind: Connection['kind'] = isGitUrl(location) ? 'git' : 'local'
      if (kind === 'git' && hasEmbeddedCredentials(location)) {
        throw new PilotError('URL에 자격증명을 포함할 수 없습니다', 'git credential helper 또는 SSH 키를 사용하세요')
      }
      const conn: Connection = {
        id: opts.id, kind, location: kind === 'local' ? resolve(location) : location
      }
      if (opts.priority !== undefined) {
        const n = Number(opts.priority)
        if (!Number.isInteger(n)) throw new PilotError(`잘못된 priority: ${opts.priority}`)
        conn.priority = n
      }
      // 같은 source가 다른 id로 이미 연결돼 있으면 경고 — 중복 연결은 합성에서 충돌을 일으킨다
      let dup: Connection | undefined
      connectSource(current => {
        dup = current.connections.find(c => c.id !== conn.id && locationKey(c.location) === locationKey(conn.location))
        return { config: { ...current, connections: [...current.connections.filter(c => c.id !== conn.id), conn] }, conn }
      })
      if (dup) {
        console.error(`경고: 같은 source가 이미 '${dup.id}'로 연결돼 있습니다 — 중복 연결은 합성 충돌을 일으킬 수 있습니다 (pilot disconnect ${dup.id} 로 정리 가능)`)
      }

      if (opts.json) { console.log(JSON.stringify({ ...conn, location: redactCredentials(conn.location) }, null, 2)); return }
      console.log(`연결됨: ${conn.id} (${conn.kind}) → ${redactCredentials(conn.location)}`)
    })
}
