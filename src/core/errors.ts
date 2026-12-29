export class PilotError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message)
  }
}

export class ManifestError extends PilotError {
  constructor(readonly file: string, message: string) {
    super(`${file}: ${message}`)
  }
}

export class ConflictError extends PilotError {}

export class GitNotFoundError extends PilotError {
  constructor() {
    super('git 실행 파일을 찾을 수 없습니다', 'git을 설치하고 PATH에 있는지 확인하세요')
  }
}

/** schema 검증 이슈를 모두 한 줄로 — 하나씩만 보여 주면 고치고 다시 실행하기를 반복해야 한다 */
export const describeIssues = (issues: readonly { path: readonly PropertyKey[]; message: string }[]): string =>
  issues.map(i => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('; ')
