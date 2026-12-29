import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { GitNotFoundError } from './errors.js'

// user@host:path(SCP 형식)는 첫 콜론 앞에 '/'가 없을 때만 원격으로 본다 — git과 같은 규칙이다.
// 사용자·호스트가 '-'로 시작하면 git이나 ssh의 옵션으로 해석될 수 있어 받지 않는다
export const isGitUrl = (s: string): boolean =>
  /^(https?|ssh):\/\//i.test(s) || /^\w[\w.-]*@(\w[\w.-]*|\[(?!-)[^\]\s/]+\]):/.test(s)

/**
 * URL에 자격증명이 들어 있는지. 사용자 이름이 git 하나뿐인 경우(ssh://git@host, https://git@host)만
 * 비밀이 없으므로 허용한다. 비밀번호에 인코딩하지 않은 '/'가 있으면 그 앞까지가 host:port로 읽힐 수 없을 때만
 * 알아낸다 — https://user:12/ken@host 는 정상 주소와 모양이 같아 구분할 수 없다.
 */
export function hasEmbeddedCredentials(url: string): boolean {
  const rest = url.trim().match(/^[a-z+][a-z0-9+.-]*:\/\/([\s\S]*)$/i)?.[1]
  if (rest === undefined) return false
  const authority = rest.split('/', 1)[0]!
  const at = authority.lastIndexOf('@')   // userinfo는 마지막 '@' 앞까지다 — git@token@host도 걸러야 한다
  if (at > 0 && authority.slice(0, at).toLowerCase() !== 'git') return true
  // https://user:pa/ss@host — authority가 'user:pa'에서 끊기고, 'pa'는 port일 수 없다
  const port = authority.slice(at + 1).replace(/^\[[^\]]*\]/, '').match(/:([\s\S]*)$/)?.[1]
  return port !== undefined && !/^\d*$/.test(port) && rest.slice(authority.length).includes('@')
}

// 에러 메시지·표시 문자열에 git URL의 자격증명(예: https://user:token@host)이 노출되지 않도록 마스킹
export const redactCredentials = (text: string): string => text.replace(/\/\/[^/\s]+@/g, '//***@')

// 같은 저장소의 https·ssh 주소를 같은 문자열로 만든다. 경로의 대소문자는 바꾸지 않는다
function repoPath(url: string): string {
  let s = url.trim()
  const scp = s.match(/^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+)[:/](.+)$/i)
  if (/^https?:\/\//i.test(s)) {
    s = s.replace(/^https?:\/\//i, '')
  } else if (scp) {
    s = `${scp[1]}/${scp[2]}`
  }
  return s.replace(/\.git$/, '').replace(/\/+$/, '').replace(/^[^/]*/, host => host.toLowerCase())
}

export const normalizeRemoteUrl = (url: string): string => repoPath(url).toLowerCase()

/** 캐시를 다시 써도 되는 같은 저장소인지. 경로의 대소문자를 구분하는 호스트가 있어, 대소문자만 달라도 다른 저장소로 본다 */
export const isSameRepo = (a: string, b: string): boolean => repoPath(a) === repoPath(b)

export function runGit(args: string[], opts: { cwd: string }): string {
  try {
    return execFileSync('git', args, { cwd: opts.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (e) {
    // cwd가 없을 때도 ENOENT가 나므로 구분한다
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && existsSync(opts.cwd)) throw new GitNotFoundError()
    throw e
  }
}

/** relPath가 gitignore되는지 (git check-ignore: 무시=exit0, 아님=exit1). git repo 아니면 false */
export function isGitIgnored(projectRoot: string, relPath: string): boolean {
  try { runGit(['check-ignore', '-q', '--', relPath], { cwd: projectRoot }); return true }
  catch { return false }
}

/** git 프로젝트가 아니면 null. git 실행 파일이 없으면 프로젝트 여부를 알 수 없으므로 GitNotFoundError를 던진다 */
export function detectProject(cwd: string): { root: string; remote: string | null } | null {
  try {
    const root = runGit(['rev-parse', '--show-toplevel'], { cwd })
    let remote: string | null = null
    try {
      remote = normalizeRemoteUrl(runGit(['remote', 'get-url', 'origin'], { cwd: root }))
    } catch {
      remote = null
    }
    return { root, remote }
  } catch (e) {
    if (e instanceof GitNotFoundError) throw e
    return null
  }
}
