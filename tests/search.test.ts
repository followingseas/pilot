import { describe, it, expect, vi, afterEach } from 'vitest'
import MiniSearch from 'minisearch'
import { searchDocs } from '../src/core/search.js'
import type { SynthesisResult } from '../src/core/synthesize.js'

const synthesis: SynthesisResult = {
  warnings: [],
  items: [
    { key: 'conventions/commit.md', sourceId: 'org', scope: 'organization', filePath: '/x/commit.md',
      content: '# 커밋 컨벤션\nConventional Commits를 따른다. BREAKING CHANGE는 대문자.', shadows: [] },
    { key: 'charts/projects.md', sourceId: 'org', scope: 'organization', filePath: '/x/projects.md',
      content: '# 프로젝트 지도\ncompass는 예제 도구다.', shadows: [] }
  ]
}

describe('searchDocs', () => {
  it('본문 키워드로 해당 문서를 찾고 snippet을 준다', () => {
    const hits = searchDocs(synthesis, 'BREAKING CHANGE')
    expect(hits[0]?.key).toBe('conventions/commit.md')
    expect(hits[0]?.snippet).toContain('BREAKING')
  })
  it('제목 매칭이 동작한다', () => {
    expect(searchDocs(synthesis, '프로젝트 지도')[0]?.key).toBe('charts/projects.md')
  })
  it('무관한 질의는 빈 결과', () => {
    expect(searchDocs(synthesis, 'kubernetes helm')).toHaveLength(0)
  })
})

const docs = (...contents: string[]): SynthesisResult => ({
  warnings: [],
  items: contents.map((content, i) => ({
    key: `d${i}.md`, sourceId: 'org', scope: 'organization', filePath: `/x/d${i}.md`, content, shadows: []
  }))
})

describe('snippet', () => {
  const filler = '일반 규칙을 설명하는 문장이다. '.repeat(30)
  const doc = docs(`# 제목\n${filler}커밋 푸터에는 BREAKING CHANGE를 쓴다. ${filler}`)

  it.each([
    ['앞에 공백이 있는 질의', ' BREAKING'],
    ['문장부호가 붙은 질의', '"BREAKING", CHANGE?'],
    ['흔한 단어가 먼저 나오는 질의', '규칙 BREAKING CHANGE'],
    ['앞부분만 쓴 질의', 'break']
  ])('%s도 일치한 곳을 보여 준다', (_, query) => {
    expect(searchDocs(doc, query)[0]?.snippet).toContain('BREAKING CHANGE')
  })
  it('다른 단어의 일부로 들어 있는 곳을 고르지 않는다', () => {
    const hit = searchDocs(docs(`# 제목\nimport 설명. ${filler}port 번호는 8080이다.`), 'port')[0]
    expect(hit?.snippet).toContain('port 번호')
  })
  it('일치한 단어가 snippet보다 길어도 그 단어를 보여 준다', () => {
    const hit = searchDocs(docs(`# 제목\n${filler}needle${'x'.repeat(200)} 끝`), 'needle')[0]
    expect(hit?.snippet).toContain('needle')
  })
  it('두 검색어가 떨어져 있어도 한 구간에 들어가면 함께 보여 준다', () => {
    const hit = searchDocs(docs(`# 제목\n${filler}alpha ${'나'.repeat(120)} omega ${filler}`), 'alpha omega')[0]
    expect(hit?.snippet).toMatch(/alpha.*omega/)
  })
  it('본문에 일치한 단어가 없으면 처음부터 보여 준다', () => {
    expect(searchDocs(docs('제목 없는 문서'), 'd0')[0]?.snippet).toBe('제목 없는 문서')
  })
})

describe('색인 재사용', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('문서가 그대로면 다시 만들지 않고, 바뀌면 다시 만든다', () => {
    const addAll = vi.spyOn(MiniSearch.prototype, 'addAll')
    searchDocs(docs('사과 문서'), '사과')
    searchDocs(docs('사과 문서'), '사과')   // 새로 읽은 같은 내용
    expect(addAll).toHaveBeenCalledTimes(1)
    expect(searchDocs(docs('포도 문서'), '사과')).toHaveLength(0)
    expect(searchDocs(docs('포도 문서', '사과 문서'), '사과')[0]?.key).toBe('d1.md')
    expect(addAll).toHaveBeenCalledTimes(3)
  })
  it('내용이 같아도 key나 source가 바뀌면 새 값을 돌려준다', () => {
    const before = docs('사과 문서')
    searchDocs(before, '사과')
    const item = before.items[0]!
    expect(searchDocs({ warnings: [], items: [{ ...item, key: 'new.md' }] }, '사과')[0]?.key).toBe('new.md')
    expect(searchDocs({ warnings: [], items: [{ ...item, sourceId: 'team' }] }, '사과')[0]?.sourceId).toBe('team')
  })
})
