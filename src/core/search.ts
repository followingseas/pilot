import MiniSearch from 'minisearch'
import type { ContextItem, SynthesisResult } from './synthesize.js'

export interface SearchHit { key: string; sourceId: string; title: string; snippet: string; score: number }

function titleOf(content: string, key: string): string {
  return content.match(/^#\s+(.+)$/m)?.[1] ?? key
}

const SNIPPET_LENGTH = 160
const SNIPPET_LEAD = 60   // 일치한 단어 앞에 보여 줄 최대 길이

/** 서로 다른 검색어가 가장 많이 모인 구간을 보여 준다(같으면 앞쪽). queryTerms는 minisearch가 나눈 소문자 검색어다 */
function snippetAround(content: string, queryTerms: string[]): string {
  // 색인과 같은 기준(공백·문장부호)으로 단어를 나누고, 접두 일치도 색인 설정(prefix)과 맞춘다
  const hits = [...content.matchAll(/[^\n\r\p{Z}\p{P}]+/gu)].flatMap(m => {
    const word = m[0].toLowerCase()
    const terms = queryTerms.filter(q => word.startsWith(q))
    return terms.length > 0 ? [{ at: m.index, end: m.index + Math.max(...terms.map(t => t.length)), terms }] : []
  })
  let best = { from: 0, to: 0, covered: 0 }
  for (const [first, { at }] of hits.entries()) {
    const covered = new Set<string>()
    let to = at
    for (let i = first; i < hits.length && hits[i]!.end <= at + SNIPPET_LENGTH; i++) {
      const before = covered.size
      for (const t of hits[i]!.terms) covered.add(t)
      if (covered.size > before) to = hits[i]!.end
    }
    if (covered.size > best.covered) best = { from: at, to, covered: covered.size }
    if (best.covered === queryTerms.length) break
  }
  // 앞 문맥은 일치한 단어들이 잘리지 않는 만큼만 붙인다
  const lead = Math.min(SNIPPET_LEAD, SNIPPET_LENGTH - (best.to - best.from))
  const start = Math.max(0, best.from - lead)
  return content.slice(start, start + SNIPPET_LENGTH).replace(/\s+/g, ' ').trim()
}

// MCP 서버는 질의마다 문서를 다시 읽지만 내용은 대개 그대로다. 마지막 색인 하나만 두고 문서가 같으면 다시 쓴다
let lastIndex: { items: ContextItem[]; mini: MiniSearch } | null = null

const sameDocs = (a: ContextItem[], b: ContextItem[]): boolean =>
  a.length === b.length && a.every((it, i) =>
    it.key === b[i]!.key && it.sourceId === b[i]!.sourceId && it.content === b[i]!.content)

function indexFor(items: ContextItem[]): MiniSearch {
  if (lastIndex && sameDocs(lastIndex.items, items)) return lastIndex.mini
  const mini = new MiniSearch({
    fields: ['title', 'content'], storeFields: ['key', 'sourceId', 'title', 'content'],
    searchOptions: { boost: { title: 2 }, prefix: true }
  })
  mini.addAll(items.map((it, i) => ({
    id: i, key: it.key, sourceId: it.sourceId, content: it.content, title: titleOf(it.content, it.key)
  })))
  lastIndex = { items, mini }
  return mini
}

export function searchDocs(synthesis: SynthesisResult, query: string, limit = 10): SearchHit[] {
  return indexFor(synthesis.items).search(query).slice(0, limit).map(r => ({
    key: r.key as string, sourceId: r.sourceId as string, title: r.title as string,
    snippet: snippetAround(r.content as string, r.queryTerms), score: r.score
  }))
}
