import { loadConfig, type PilotConfig } from '../core/config.js'
import { loadSource, loadProjectSource, type RutterSource } from '../core/source.js'
import { identifyProject, type ProjectMatch } from '../core/identify.js'
import { synthesize, type SynthesisResult } from '../core/synthesize.js'
import { maybeRevalidateInBackground } from '../core/sync.js'
import { GitNotFoundError } from '../core/errors.js'

export function loadAll(cwd: string): {
  config: PilotConfig; sources: RutterSource[]; project: ProjectMatch | null; synthesis: SynthesisResult
  /** 프로젝트를 식별하지 못한 이유. CLI에는 이미 출력했고, stderr가 보이지 않는 MCP 응답에 싣는다 */
  projectWarnings: string[]
} {
  const config = loadConfig()
  maybeRevalidateInBackground(config)
  const sources: RutterSource[] = []
  for (const conn of config.connections) {
    try { sources.push(loadSource(conn)) }
    catch (e) { console.error(`경고: source '${conn.id}' 로드 실패 — ${(e as Error).message}`) }
  }
  const projectWarnings: string[] = []
  let project: ProjectMatch | null = null
  try { project = identifyProject(cwd, sources) }
  catch (e) {
    if (!(e instanceof GitNotFoundError)) throw e
    const warning = `${e.message} — 프로젝트를 식별하지 못해 공통 컨텍스트만 적용합니다`
    projectWarnings.push(warning)
    console.error(`경고: ${warning}`)
  }
  if (project) {
    const local = loadProjectSource(project.root)
    if (local) sources.push(local)
  }
  return { config, sources, project, synthesis: synthesize(sources, project), projectWarnings }
}
