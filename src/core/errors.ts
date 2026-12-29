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
