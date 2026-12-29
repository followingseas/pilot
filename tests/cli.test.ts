import { describe, it, expect, beforeEach } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// npx 경유가 아니라 로컬 tsx 바이너리를 직접 실행한다 (e2e.test.ts 와 같은 이유)
const CLI = [join(process.cwd(), 'node_modules', '.bin', 'tsx'), 'src/cli/index.ts']
let env: NodeJS.ProcessEnv

function run(args: string[], cwd?: string): string {
  return execFileSync(CLI[0]!, [...CLI.slice(1), ...args], { encoding: 'utf8', env, cwd })
}

beforeEach(() => {
  env = { ...process.env,
    XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'cfg-')),
    XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), 'cache-')) }
})

describe('pilot CLI', () => {
  it('connect(local) → context --json에 합성 결과가 나온다', () => {
    const rutter = mkdtempSync(join(tmpdir(), 'rutter-'))
    writeFileSync(join(rutter, 'rutter.yaml'),
      'name: T Handbook\nscope: organization\ndocs:\n  conventions: conventions\n')
    mkdirSync(join(rutter, 'conventions'))
    writeFileSync(join(rutter, 'conventions/commit.md'), '# 커밋\n규칙')
    run(['connect', rutter, '--id', 't'])
    const out = JSON.parse(run(['context', '--json']))
    expect(out.items[0].key).toBe('conventions/commit.md')
  })
  it('git이 없어도 context는 공통 컨텍스트를 주고, apply는 git이 없다고 알린다', () => {
    const rutter = mkdtempSync(join(tmpdir(), 'rutter-'))
    writeFileSync(join(rutter, 'rutter.yaml'), 'name: T\nscope: organization\n')
    writeFileSync(join(rutter, 'rules.md'), '# 규칙')
    run(['connect', rutter, '--id', 't'])
    // node만 있고 git은 없는 PATH
    const bin = mkdtempSync(join(tmpdir(), 'bin-'))
    symlinkSync(process.execPath, join(bin, 'node'))
    env.PATH = bin
    const outcome = (args: string[]) => spawnSync(process.execPath, [CLI[0]!, ...CLI.slice(1), ...args], { encoding: 'utf8', env })
    const context = outcome(['context', '--json'])
    expect(JSON.parse(context.stdout).items[0].key).toBe('rules.md')
    expect(context.stderr).toContain('git 실행 파일을 찾을 수 없습니다')
    const apply = outcome(['apply'])
    expect(apply.status).toBe(1)
    expect(apply.stderr).toContain('git 실행 파일을 찾을 수 없습니다')
    expect(outcome(['doctor']).stdout).toContain('git 실행 파일을 찾을 수 없습니다')
  }, 30_000)
  it('search가 스니펫을 반환한다', () => {
    const rutter = mkdtempSync(join(tmpdir(), 'rutter-'))
    writeFileSync(join(rutter, 'rutter.yaml'), 'name: T\nscope: organization\n')
    writeFileSync(join(rutter, 'commit.md'), '# 커밋 규칙\nBREAKING CHANGE 대문자')
    run(['connect', rutter, '--id', 't'])
    const out = JSON.parse(run(['search', 'BREAKING', '--json']))
    expect(out[0].key).toBe('commit.md')
  })
  it('connect가 자격증명 포함 URL을 거부하고 config에 저장하지 않는다', () => {
    let stderr = ''
    try {
      run(['connect', 'https://user:sekrit@example.invalid/repo.git', '--id', 'leaky'])
    } catch (e) {
      stderr = (e as { stderr: string }).stderr
    }
    expect(stderr).toContain('자격증명')
    expect(stderr).not.toContain('sekrit')
    const status = JSON.parse(run(['status', '--json']))
    expect(status).toHaveLength(0)
  })
})
