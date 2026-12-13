import { describe, expect, it } from 'vitest'
import { sortByHasMembersThenOldest, sortForFeatured } from './partyFeatured'

const d = (iso: string) => new Date(iso)
const party = (id: string, filledSlots: number, createdAt: string, hotAt: string | null = null) => ({
  id,
  filledSlots,
  createdAt: d(createdAt),
  hotAt: hotAt ? d(hotAt) : null,
})

describe('sortByHasMembersThenOldest', () => {
  it('파티원 있는 파티가 먼저, 그 안에서 오래된 순', () => {
    const items = [
      party('empty-old', 0, '2026-12-01T00:00:00Z'),
      party('member-new', 2, '2026-12-10T00:00:00Z'),
      party('member-old', 1, '2026-12-05T00:00:00Z'),
    ]
    expect(sortByHasMembersThenOldest(items).map((p) => p.id)).toEqual(['member-old', 'member-new', 'empty-old'])
  })

  it('원본 배열을 바꾸지 않는다', () => {
    const items = [party('b', 0, '2026-12-02T00:00:00Z'), party('a', 1, '2026-12-01T00:00:00Z')]
    sortByHasMembersThenOldest(items)
    expect(items.map((p) => p.id)).toEqual(['b', 'a'])
  })
})

describe('sortForFeatured', () => {
  it('HOT을 먼저 체크한 순으로 앞에 두고, 나머지는 기본 정렬', () => {
    const items = [
      party('member-old', 3, '2026-11-01T00:00:00Z'),
      party('hot-second', 0, '2026-12-10T00:00:00Z', '2026-12-12T10:00:00Z'),
      party('empty', 0, '2026-11-02T00:00:00Z'),
      party('hot-first', 0, '2026-12-11T00:00:00Z', '2026-12-12T09:00:00Z'),
      party('member-new', 1, '2026-12-01T00:00:00Z'),
    ]
    expect(sortForFeatured(items).map((p) => p.id)).toEqual([
      'hot-first',
      'hot-second',
      'member-old',
      'member-new',
      'empty',
    ])
  })

  it('HOT이 없으면 기본 정렬과 같다', () => {
    const items = [party('empty', 0, '2026-11-01T00:00:00Z'), party('member', 1, '2026-12-01T00:00:00Z')]
    expect(sortForFeatured(items).map((p) => p.id)).toEqual(
      sortByHasMembersThenOldest(items).map((p) => p.id),
    )
  })

  it('앞 4개만 자르면 HOT 2개 + 기본 정렬 2개로 채워진다', () => {
    const items = [
      party('m1', 1, '2026-11-01T00:00:00Z'),
      party('m2', 1, '2026-11-02T00:00:00Z'),
      party('m3', 1, '2026-11-03T00:00:00Z'),
      party('h1', 0, '2026-12-01T00:00:00Z', '2026-12-12T00:00:00Z'),
      party('h2', 0, '2026-12-02T00:00:00Z', '2026-12-13T00:00:00Z'),
    ]
    expect(sortForFeatured(items).slice(0, 4).map((p) => p.id)).toEqual(['h1', 'h2', 'm1', 'm2'])
  })
})
