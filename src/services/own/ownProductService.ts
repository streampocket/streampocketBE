import {
  findOwnCategoryByName,
  createOwnCategory,
} from '../../repositories/own/ownCategoryRepository'
import {
  createOwnProduct,
  findAllOwnProducts,
  findOwnProductById,
  updateOwnProduct,
  softDeleteOwnProductById,
  findOwnProductWithApplications,
  findFullyExpiredProducts,
  bulkExpireProducts,
  findRecruitingStartedProducts,
  bulkCloseProducts,
  findOwnProductIdsForSitemap,
  countHotProducts,
  setOwnProductHotAt,
  releaseHotProducts,
  clearOwnProductHotReleased,
} from '../../repositories/own/ownProductRepository'
import {
  findExpiredApplications,
  bulkExpireApplications,
} from '../../repositories/own/partyApplicationRepository'
import { sendDiscordAlert } from '../../lib/discord'
import { PARTY_TYPE_LABEL, PARTY_HOT_LIMIT } from '../../constants/party'
import { sortByHasMembersThenOldest, sortForFeatured } from '../../utils/partyFeatured'
import { PARTY_APPLICATION_FEE } from '../../constants/fees'
import { WITHDRAWN_USER_DISPLAY } from './userWithdrawalService'
import {
  calculateCurrentPrice,
  calculatePartyExpiresAt,
  getRemainingDays,
  getRemainingWholeDays,
} from '../../utils/partyPricing'

type CreateInput = {
  name: string
  durationDays: number
  price: number
  dailyDiscount?: number
  totalSlots: number
  partyType?: 'personal' | 'shared'
  durationMode?: 'countdown' | 'fixed'
  imagePath?: string | null
  notes?: string | null
  leaderName: string
}

type UpdateInput = {
  name?: string
  durationDays?: number
  price?: number
  dailyDiscount?: number
  totalSlots?: number
  partyType?: 'personal' | 'shared'
  durationMode?: 'countdown' | 'fixed'
  imagePath?: string | null
  notes?: string | null
  leaderName?: string
}

// 파티 공유계정 기능은 제거됐지만 DB 컬럼(accountId/accountPassword)은 데이터 보존을 위해 남아 있다.
// 조회 결과에 실려오는 legacy 암호문이 API 응답으로 노출되지 않도록 계속 걸러낸다.
function stripCredentials<T extends { accountId?: string | null; accountPassword?: string | null }>(
  product: T,
): Omit<T, 'accountId' | 'accountPassword'> & { hasCredentials: boolean } {
  const { accountId, accountPassword, ...rest } = product
  return { ...rest, hasCredentials: accountId !== null && accountId !== undefined }
}

function enrichWithPricing<T extends { price: number; dailyDiscount: number; durationDays: number; startedAt: Date | null }>(
  product: T,
) {
  const currentPrice = calculateCurrentPrice(product)
  const partyExpiresAt = product.startedAt
    ? calculatePartyExpiresAt(product.startedAt, product.durationDays).toISOString()
    : null
  const remainingDays = product.startedAt
    ? getRemainingWholeDays(product.startedAt, product.durationDays)
    : product.durationDays

  // 신청 수수료를 함께 내려준다 — 화면이 "결제 예정 금액"을 계산하려면 필요한데,
  // fe에 상수를 복제하면 값이 바뀔 때 갈라진다. 단일 출처(constants/fees.ts)를 그대로 전달한다.
  return {
    ...product,
    currentPrice,
    applicationFee: PARTY_APPLICATION_FEE,
    partyExpiresAt,
    remainingDays,
  }
}

async function resolveCategoryByName(name: string): Promise<string> {
  const existing = await findOwnCategoryByName(name)
  if (existing) return existing.id
  const created = await createOwnCategory({ name })
  return created.id
}

type ListFilters = {
  categoryId?: string
  status?: 'recruiting' | 'closed' | 'expired'
  search?: string
  sort?: 'price_asc' | 'price_desc' | 'featured'
  page?: number
  pageSize?: number
  limit?: number
  hot?: boolean
}

const HOT_LIMIT_MESSAGE = `메인 노출은 최대 ${PARTY_HOT_LIMIT}개까지 가능합니다. 기존 HOT 파티 하나를 해제한 뒤 체크해 주세요.`

export async function createOwnProductItem(input: CreateInput) {
  const categoryId = await resolveCategoryByName(input.name)
  const product = await createOwnProduct({
    ...input,
    categoryId,
  })
  return enrichWithPricing(stripCredentials(product))
}

export async function getOwnProducts(filters: ListFilters) {
  const result = await findAllOwnProducts(filters)
  // 가격 정렬은 currentPrice(동적 계산값) 기준이므로, 먼저 enrich 후 정렬한다.
  let items = result.items.map((item) => enrichWithPricing(stripCredentials(item)))

  if (filters.sort === 'price_asc' || filters.sort === 'price_desc') {
    const dir = filters.sort === 'price_asc' ? 1 : -1
    items = [...items].sort((a, b) => {
      if (a.currentPrice !== b.currentPrice) return (a.currentPrice - b.currentPrice) * dir
      return a.createdAt.getTime() - b.createdAt.getTime() // 동가 시 오래된순 tiebreaker
    })
  } else if (filters.sort === 'featured') {
    // 메인 노출 — HOT 먼저(체크 순), 나머지는 기본 정렬로 채운다
    items = sortForFeatured(items)
  } else {
    items = sortByHasMembersThenOldest(items)
  }

  if (filters.limit) {
    items = items.slice(0, filters.limit)
  }

  const data = items

  if (filters.page && filters.pageSize) {
    return {
      data,
      total: result.total,
      page: filters.page,
      pageSize: filters.pageSize,
      totalPages: Math.ceil(result.total / filters.pageSize),
    }
  }

  return { data, total: result.total }
}

export async function getOwnProductDetail(id: string) {
  const product = await findOwnProductById(id)
  if (!product || product.deletedAt) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  return enrichWithPricing(stripCredentials(product))
}

/**
 * sitemap용 파티 목록 — 모집중·마감(이용 중) 파티. 만료(expired) 파티는 뺀다.
 *
 * 마감 파티도 페이지가 살아 있고(모집 마감 안내 + 모집중 보기 버튼) 검색 유입 창구로 쓰이므로
 * sitemap에서 빼면 재크롤 경로가 사라진다. 2026-08에 noindex와 sitemap 제외가 겹쳐
 * 색인된 파티가 계속 빠져나갔던 것을 되돌리는 조회다.
 *
 * 만료 파티는 fe 파티 상세가 같은 OTT 랜딩으로 영구 이동(308)시키므로 sitemap에 둘 주소가 아니다.
 * 파티는 월 ~900개씩 재생성돼 만료 파티가 계속 쌓이므로, 여기서 빼야 응답 크기가 늘지 않는다.
 */
export async function listOwnProductIdsForSitemap(): Promise<
  { id: string; status: string; updatedAt: Date }[]
> {
  return findOwnProductIdsForSitemap()
}

// 관리자용 (소유권 검증 없음)
export async function adminUpdateOwnProduct(id: string, data: UpdateInput) {
  const product = await findOwnProductById(id)
  if (!product) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if (data.totalSlots !== undefined && data.totalSlots < product.filledSlots) {
    throw Object.assign(
      new Error('모집 총인원은 현재 모집된 인원보다 작을 수 없습니다.'),
      { statusCode: 400 },
    )
  }
  const updateData: Record<string, unknown> = { ...data }
  if (data.name) {
    updateData.categoryId = await resolveCategoryByName(data.name)
  }
  const updated = await updateOwnProduct(id, updateData)
  return enrichWithPricing(stripCredentials(updated))
}

export async function adminDeleteOwnProduct(id: string) {
  const product = await findOwnProductById(id)
  if (!product) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  // 삭제된 파티가 HOT 자리를 차지하지 않도록 먼저 해제
  await releaseHotProducts([id])
  return softDeleteOwnProductById(id)
}

export async function adminGetOwnProductDetailWithApplications(id: string) {
  const product = await findOwnProductWithApplications(id)
  if (!product) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  // 완전 삭제(purge)된 회원의 신청은 익명 표시로 대체 — FE가 user.name/phone을 직접 참조
  const withDisplayUsers = {
    ...product,
    applications: product.applications.map((app) => ({
      ...app,
      user: app.user ?? WITHDRAWN_USER_DISPLAY,
    })),
  }
  return enrichWithPricing(stripCredentials(withDisplayUsers))
}

// 동일 파티 복제 생성 — 설정 필드 전부 복사, 모집 상태(filledSlots/status/startedAt)는
// create 시 전달하지 않아 스키마 @default(0/recruiting/null)로 초기화된다.
// 카테고리는 이름 재해석(resolveCategoryByName) 대신 원본 categoryId를 그대로 복사한다
// — 카테고리명과 파티명이 다른 경우 이름 해석이 엉뚱한 새 카테고리를 만들 수 있기 때문.
// 파티 마감(모집완료) 직후 "똑같은 파티 재생성" 확인에서 호출된다.
//
// HOT 이어받기: 원본이 HOT이었다면(마감 시 자동 해제되며 hotReleasedAt이 남음) 새 파티도 HOT으로 만든다.
// 그 사이 HOT이 가득 찼으면 HOT 없이 만들고 hotSkipped로 알린다. 원본 hotReleasedAt은 한 번 쓰고 비운다.
export async function duplicateOwnProductItem(id: string) {
  const original = await findOwnProductById(id)
  if (!original || original.deletedAt) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  const wasHot = original.hotAt !== null || original.hotReleasedAt !== null
  let inheritHot = false
  if (wasHot) {
    // 원본이 아직 HOT이면(모집중 복제) 자리는 원본이 차지 중이라 한도 계산에 포함된다
    inheritHot = (await countHotProducts()) < PARTY_HOT_LIMIT
    if (original.hotReleasedAt !== null) await clearOwnProductHotReleased(original.id)
  }
  const product = await createOwnProduct({
    hotAt: inheritHot ? new Date() : null,
    name: original.name,
    categoryId: original.categoryId,
    durationDays: original.durationDays,
    price: original.price,
    dailyDiscount: original.dailyDiscount,
    totalSlots: original.totalSlots,
    partyType: original.partyType,
    durationMode: original.durationMode,
    imagePath: original.imagePath,
    notes: original.notes,
    leaderName: original.leaderName,
  })
  return { product: enrichWithPricing(stripCredentials(product)), hotSkipped: wasHot && !inheritHot }
}

export async function adminUpdatePartyStatus(id: string, status: 'recruiting' | 'closed' | 'expired') {
  const product = await findOwnProductById(id)
  if (!product) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  // 모집중이 아니게 되면 메인 HOT 자동 해제 (메인은 모집중 파티만 노출)
  if (status !== 'recruiting') await releaseHotProducts([id])
  const updated = await updateOwnProduct(id, { status })
  return enrichWithPricing(stripCredentials(updated))
}

/**
 * 메인 노출 HOT 지정/해제 — 모집중 파티만, 최대 PARTY_HOT_LIMIT개.
 * 같은 상태로 다시 요청하면 그대로 반환한다(멱등 — 이미 HOT인 파티 재체크는 한도 검사 없이 통과).
 * 한도 검사는 count → update 사이 잠금이 없다: 관리자 동시 체크 경합은 1인 운영에서 실질 위험이 낮아 감수.
 */
export async function adminSetPartyHot(id: string, hot: boolean) {
  const product = await findOwnProductById(id)
  if (!product || product.deletedAt) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if ((product.hotAt !== null) === hot) {
    return enrichWithPricing(stripCredentials(product))
  }
  if (hot) {
    if (product.status !== 'recruiting') {
      throw Object.assign(new Error('모집중인 파티만 메인 HOT으로 지정할 수 있습니다.'), { statusCode: 400 })
    }
    if ((await countHotProducts()) >= PARTY_HOT_LIMIT) {
      throw Object.assign(new Error(HOT_LIMIT_MESSAGE), { statusCode: 409 })
    }
  }
  const updated = await setOwnProductHotAt(id, hot ? new Date() : null)
  return enrichWithPricing(stripCredentials(updated))
}

export async function expireOldParties() {
  // 1단계: 만료 대상 파티원 처리
  const expiredApps = await findExpiredApplications()
  let expiredAppCount = 0

  if (expiredApps.length > 0) {
    const ids = expiredApps.map((a) => a.id)
    await bulkExpireApplications(ids)
    expiredAppCount = ids.length

    const details = expiredApps
      .map((a) => `- [${PARTY_TYPE_LABEL[a.product.partyType]}] ${a.product.name}: ${a.user?.name ?? '탈퇴한 회원'}`)
      .join('\n')

    sendDiscordAlert(
      'partyApply',
      `**파티원 자동 만료:** ${expiredAppCount}명의 파티원이 만료 처리되었습니다.\n${details}`,
    ).catch(() => {})
  }

  // 2단계: 남은 기간 1일 이하인 recruiting 파티 → closed 처리
  const recruitingProducts = await findRecruitingStartedProducts()
  const nearExpiration = recruitingProducts.filter((p) => {
    if (!p.startedAt) return false
    return getRemainingDays(p.startedAt, p.durationDays) <= 1
  })
  let closedPartyCount = 0

  if (nearExpiration.length > 0) {
    await releaseHotProducts(nearExpiration.map((p) => p.id))
    await bulkCloseProducts(nearExpiration.map((p) => p.id))
    closedPartyCount = nearExpiration.length

    sendDiscordAlert(
      'partyApply',
      `**파티 자동 마감:** ${closedPartyCount}개 파티가 남은 기간 1일 이하로 마감되었습니다.\n${nearExpiration.map((p) => `- [${PARTY_TYPE_LABEL[p.partyType]}] ${p.name}`).join('\n')}`,
    ).catch(() => {})
  }

  // 3단계: 모든 파티원이 만료/취소된 파티 → 파티 자체 expired 처리
  const fullyExpired = await findFullyExpiredProducts()
  let expiredPartyCount = 0

  if (fullyExpired.length > 0) {
    // 대상은 이미 closed라 보통 HOT이 없지만, 경로가 늘어도 안전하도록 함께 해제
    await releaseHotProducts(fullyExpired.map((p) => p.id))
    await bulkExpireProducts(fullyExpired.map((p) => p.id))
    expiredPartyCount = fullyExpired.length
  }

  return { expiredAppCount, closedPartyCount, expiredPartyCount }
}
