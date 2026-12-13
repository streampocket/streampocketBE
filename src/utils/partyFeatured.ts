// 파티 목록 정렬 — 순수 함수 (DB 접근 없음)

type SortableParty = { filledSlots: number; createdAt: Date }
type FeaturedParty = SortableParty & { hotAt: Date | null }

/**
 * 기본 정렬: 파티원이 있는 파티 먼저, 그 안에서 오래된 순.
 * `/party` 목록과 메인(HOT이 아닌 자리)이 같은 기준을 쓴다.
 */
export function sortByHasMembersThenOldest<T extends SortableParty>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aHas = a.filledSlots > 0 ? 1 : 0
    const bHas = b.filledSlots > 0 ? 1 : 0
    if (aHas !== bHas) return bHas - aHas
    return a.createdAt.getTime() - b.createdAt.getTime()
  })
}

/**
 * 메인 노출 정렬(sort=featured): 관리자가 HOT으로 지정한 파티를 먼저 체크한 순(hotAt 오름차순)으로 앞에 두고,
 * 나머지는 기본 정렬로 채운다. HOT이 4개 미만이거나 마감으로 빠져도 메인 칸이 비지 않게 하기 위함.
 */
export function sortForFeatured<T extends FeaturedParty>(items: T[]): T[] {
  const hot = items
    .filter((p): p is T & { hotAt: Date } => p.hotAt !== null)
    .sort((a, b) => a.hotAt.getTime() - b.hotAt.getTime())
  const rest = sortByHasMembersThenOldest(items.filter((p) => p.hotAt === null))
  return [...hot, ...rest]
}
