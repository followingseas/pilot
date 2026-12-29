import { lstatSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve, join, dirname, parse, sep } from 'node:path'
import { PilotError } from './errors.js'

export function configDir(): string {
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, 'pilot')
    : join(homedir(), '.config', 'pilot')
}
export function cacheDir(): string {
  return process.env.XDG_CACHE_HOME
    ? join(process.env.XDG_CACHE_HOME, 'pilot')
    : join(homedir(), '.cache', 'pilot')
}
export function sourceCacheDir(id: string): string {
  if (!/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(id)) throw new PilotError(`잘못된 source id: ${id}`)
  return join(cacheDir(), 'sources', id)
}

const MAX_SYMLINKS = 40   // 순환하는 symlink에서 멈추기 위한 한도. Linux의 한도와 같다

function isSymlink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink() }
  catch (e) {
    const { code } = e as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw new PilotError(`경로를 확인할 수 없습니다: ${path} (${code})`)
  }
}

const segmentsOf = (path: string): string[] =>
  path.split(sep === '/' ? '/' : /[\\/]/).filter(p => p !== '' && p !== '.')

/**
 * 경로를 한 조각씩 따라가 실제 위치를 구한다. 아직 없는 경로도 풀 수 있고, 끊어진 symlink는 가리키는 곳까지
 * 따라간다 — 거기에 쓰면 그 파일이 생기기 때문이다. symlink 대상의 '..'은 OS처럼 symlink를 푼 뒤의 위치에서
 * 올라간다. realpathSync는 '..'을 문자열로 지워 다른 곳을 가리킬 수 있어 쓰지 않는다.
 */
export function realLocation(path: string): string {
  const { root } = parse(path)
  const rest = segmentsOf(path.slice(root.length))
  let current = root
  let links = 0
  while (rest.length > 0) {
    const segment = rest.shift()!
    if (segment === '..') { current = dirname(current); continue }
    const next = join(current, segment)
    if (!isSymlink(next)) { current = next; continue }
    if (++links > MAX_SYMLINKS) throw new PilotError(`symlink가 순환하거나 너무 많이 이어집니다: ${path}`)
    const link = readlinkSync(next)
    const linkRoot = parse(link).root
    if (linkRoot) current = linkRoot
    rest.unshift(...segmentsOf(link.slice(linkRoot.length)))
  }
  return current
}

/** root 밖(.. 또는 symlink 경유)을 가리키면 throw. 아직 없는 경로도 검증한다. */
export function resolveWithin(root: string, relative: string): string {
  const rootReal = realLocation(resolve(root))
  const target = resolve(root, relative)
  const targetReal = realLocation(target)
  if (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep)) {
    throw new PilotError(`경로가 source 루트를 벗어납니다: ${relative}`)
  }
  return target
}
