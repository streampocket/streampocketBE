import type { OwnProductType, PartyApplicationStatus } from '@prisma/client'
import { prisma } from '../../lib/prisma'
import { findOwnProductById } from '../../repositories/own/ownProductRepository'
import {
  findActiveApplication,
  findApplicationsByUserId,
  findApplicationsForAdmin,
  findApplicationDetailForAdmin,
  findPendingApplicationInCategory,
  findRecentReturnInCategory,
  groupApplicationsByHour,
} from '../../repositories/own/partyApplicationRepository'
import {
  isPartyJoinable,
  calculateCurrentPrice,
  calculatePartyExpiresAt,
  getRemainingWholeDays,
  resolveApplicationExpiry,
} from '../../utils/partyPricing'
import { sendDiscordAlert } from '../../lib/discord'
import {
  sendPartyApplicationAlimtalk,
  type AlimtalkSendResult,
} from '../alimtalkService'
import { findDeliveryLogsByPartyApplicationId } from '../../repositories/deliveryLogRepository'
import { PARTY_APPLICATION_FEE } from '../../constants/fees'
import { PARTY_TYPE_LABEL, RETURN_REAPPLY_BLOCK_HOURS } from '../../constants/party'
import { formatKstDateTime } from '../../utils/kst'
import { resolveOtpRefundConsent } from '../../utils/otpRefundConsent'
import { createPartyOrder, markOrderReturned } from '../steamOrderService'
import { findOrdersByPartyApplicationId } from '../../repositories/steamOrderRepository'
import { releasePartyMembership } from './partyMembershipService'
import { WITHDRAWN_USER_DISPLAY } from './userWithdrawalService'
import { refundApplicationPoint, usePointForApplication } from './pointService'
import {
  alertAutoAssignFailure,
  assignAccountToApplication,
  previewAssignment,
  resolveApplicationCredentials,
} from './dramaAssignmentService'
import { loadAccountMemo } from './dramaAccountService'
import {
  cancelRenewals,
  findOpenRenewalsByApplication,
  findPendingRenewalsByApplicationIds,
  findRenewalsForAdmin,
} from '../../repositories/own/partyRenewalRepository'

export async function applyToParty(productId: string, userId: string, usePoint = false) {
  const product = await findOwnProductById(productId)
  if (!product) {
    throw Object.assign(new Error('파티를 찾을 수 없습니다.'), { statusCode: 404 })
  }

  const joinCheck = isPartyJoinable(product)
  if (!joinCheck.joinable) {
    throw Object.assign(new Error(joinCheck.reason ?? '참여가 불가합니다.'), { statusCode: 400 })
  }

  const existing = await findActiveApplication(productId, userId)
  if (existing && existing.status === 'confirmed') {
    throw Object.assign(new Error('이미 확정된 파티입니다.'), { statusCode: 409 })
  }
  if (existing && existing.status === 'pending') {
    throw Object.assign(new Error('이미 신청 대기 중입니다.'), { statusCode: 409 })
  }

  const currentPrice = calculateCurrentPrice(product)
  const fee = PARTY_APPLICATION_FEE
  const totalAmount = currentPrice + fee

  const result = await prisma.$transaction(async (tx) => {
    // 신청 가능 여부 재검증 (트랜잭션 내, race condition 안전망).
    // filledSlots는 이제 "승인된(confirmed) 인원 수"의 의미를 가지며,
    // 이 값이 totalSlots 미만일 때만 신규 신청을 받는다. pending 신청은 슬롯을 점유하지 않는다.
    const fresh = await tx.ownProduct.findFirst({
      where: {
        id: productId,
        status: 'recruiting',
        deletedAt: null,
        filledSlots: { lt: product.totalSlots },
      },
      select: { id: true },
    })
    if (!fresh) {
      throw Object.assign(new Error('모집이 마감되었습니다.'), { statusCode: 409 })
    }

    // 같은 카테고리(OTT 서비스) 중복 신청 가드 — 결제 없는 무한 신청 방지.
    // pending만 본다: 확정(이용 중)은 같은 카테고리 추가 신청을 허용한다.
    const pendingInCategory = await findPendingApplicationInCategory(tx, {
      userId,
      categoryId: product.categoryId,
      excludeProductId: productId,
    })
    if (pendingInCategory) {
      throw Object.assign(
        new Error(
          `같은 OTT(${product.category.name})의 다른 파티 "${pendingInCategory.product.name}"에 이미 신청 대기 중입니다. 기존 신청이 처리된 뒤 다시 신청해주세요.`,
        ),
        { statusCode: 409 },
      )
    }

    // 반품 쿨다운 가드 — 반품(파티원 제거) 후 같은 카테고리는 12시간 동안 재신청 불가 (부정결제 방지)
    const since = new Date(Date.now() - RETURN_REAPPLY_BLOCK_HOURS * 60 * 60 * 1000)
    const recentReturn = await findRecentReturnInCategory(tx, {
      userId,
      categoryId: product.categoryId,
      since,
    })
    if (recentReturn?.returnedAt) {
      const retryAt = new Date(
        recentReturn.returnedAt.getTime() + RETURN_REAPPLY_BLOCK_HOURS * 60 * 60 * 1000,
      )
      throw Object.assign(
        new Error(
          `반품 이력이 있어 반품 후 ${RETURN_REAPPLY_BLOCK_HOURS}시간 동안 같은 OTT 파티에 신청할 수 없습니다. ${formatKstDateTime(retryAt).slice(0, 16)} 이후 다시 신청 가능합니다.`,
        ),
        { statusCode: 409 },
      )
    }

    const prior = await tx.partyApplication.findUnique({
      where: { productId_userId: { productId, userId } },
    })

    if (prior) {
      // 이전 사이클에서 쓴 포인트를 먼저 되돌린다 — 안 그러면 재신청마다 이중으로 차감된다.
      // 반환액은 이력에서 계산하므로 이미 돌려준 건은 다시 돌려주지 않는다.
      await refundApplicationPoint(tx, {
        userId,
        applicationId: prior.id,
        reason: '재신청으로 이전 차감분 반환',
      })

      const usedPoint = usePoint
        ? (await usePointForApplication(tx, { userId, applicationId: prior.id, totalAmount }))
            .usedPoint
        : 0

      const updated = await tx.partyApplication.update({
        where: { id: prior.id },
        data: {
          status: 'pending',
          price: currentPrice,
          fee,
          totalAmount,
          usedPoint,
          startedAt: null,
          expiresAt: null,
          // 이전 사이클의 반품 이력이 새 사이클로 이월되지 않도록 초기화.
          // 쿨다운 12시간 이내면 위 가드가 먼저 409로 끊으므로 여기 도달 시점엔 항상 해제 대상이다.
          returnedAt: null,
          // 이전 사이클에 배정됐던 드라마 계정 링크도 해제한다.
          // 안 하면 새 사이클이 already_assigned로 판정돼 계정을 새로 못 받는다.
          // (파티원 행 자체는 반품 시점에 이미 지워졌다 — releasePartyMembership)
          dramaAccountId: null,
          dramaMemberId: null,
          // 새 구매이므로 OTP 환불 불가 동의도 다시 받는다 (이전 사이클 재구매 동의는 startedAt 기준으로 판정에서 빠진다)
          otpRefundAgreedAt: null,
        },
      })
      // 재신청 시 이전 사이클의 OTP 시크릿·소진 횟수가 새 사이클로 이월되지 않도록 삭제.
      // 발급 로그(PartyOtpIssueLog)는 이력으로 보존한다.
      await tx.partyOtpCredential.deleteMany({ where: { applicationId: prior.id } })
      return { applicationId: updated.id, usedPoint }
    }

    const created = await tx.partyApplication.create({
      data: {
        productId,
        userId,
        price: currentPrice,
        fee,
        totalAmount,
        status: 'pending',
      },
    })

    // 이력에 applicationId를 남겨야 하므로 신청 생성 후에 차감한다.
    // 같은 트랜잭션이라 "신청은 생겼는데 포인트는 안 깎인" 상태가 남지 않는다.
    const usedPoint = usePoint
      ? (await usePointForApplication(tx, { userId, applicationId: created.id, totalAmount }))
          .usedPoint
      : 0
    if (usedPoint > 0) {
      await tx.partyApplication.update({ where: { id: created.id }, data: { usedPoint } })
    }
    return { applicationId: created.id, usedPoint }
  })

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { name: true, phone: true },
  })

  let alimtalkResult: AlimtalkSendResult
  if (user?.name && user?.phone) {
    alimtalkResult = await sendPartyApplicationAlimtalk({
      partyApplicationId: result.applicationId,
      recipientPhoneNumber: user.phone,
      recipientName: user.name,
      productName: product.name,
      price: currentPrice,
      fee,
      totalAmount,
      usedPoint: result.usedPoint,
    })
  } else {
    alimtalkResult = { ok: false, reason: '수신 정보 없음' }
  }

  await notifyApplicationCreated({
    productName: product.name,
    categoryName: product.category.name,
    partyType: product.partyType,
    durationDays: product.durationDays,
    user,
    price: currentPrice,
    fee,
    totalAmount,
    usedPoint: result.usedPoint,
    alimtalkResult,
  }).catch((err) => {
    console.error('[partyApply] Discord 알림 실패:', err)
  })

  return {
    data: {
      applicationId: result.applicationId,
      price: currentPrice,
      fee,
      totalAmount,
      usedPoint: result.usedPoint,
      // 실제로 낼 금액 — 화면 여러 곳이 같은 값을 쓰도록 서버가 계산해 내려준다
      payableAmount: totalAmount - result.usedPoint,
    },
  }
}

type NotifyInput = {
  productName: string
  categoryName: string
  partyType: OwnProductType
  durationDays: number
  user: { name: string | null; phone: string | null } | null
  price: number
  fee: number
  totalAmount: number
  usedPoint: number
  alimtalkResult: AlimtalkSendResult
}

function formatAlimtalkLine(result: AlimtalkSendResult): string {
  if (result.ok) {
    return '알림톡: ✓ 발송완료'
  }
  if (result.reason === '수신 정보 없음') {
    return '알림톡: - 미발송 (수신 정보 없음)'
  }
  return `알림톡: ✗ 실패 (${result.reason})`
}

async function notifyApplicationCreated(input: NotifyInput): Promise<void> {
  const now = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date())

  const message = [
    '[신규 파티 참여 신청]',
    `파티: [${PARTY_TYPE_LABEL[input.partyType]}] ${input.productName} (${input.categoryName}) · ${input.durationDays}일`,
    `신청자: ${input.user?.name ?? '(알 수 없음)'} / ${input.user?.phone ?? '-'}`,
    `금액: ${input.price.toLocaleString()}원 + 수수료 ${input.fee.toLocaleString()}원 = ${input.totalAmount.toLocaleString()}원`,
    // 포인트를 쓴 건에만 붙인다 — 안 쓴 신청에 "-0P" 줄이 붙으면 읽는 데 방해만 된다
    ...(input.usedPoint > 0
      ? [
          `포인트: -${input.usedPoint.toLocaleString()}P → 결제 ${(input.totalAmount - input.usedPoint).toLocaleString()}원`,
        ]
      : []),
    `신청일시: ${now} (KST)`,
    formatAlimtalkLine(input.alimtalkResult),
  ].join('\n')

  await sendDiscordAlert('partyApply', message)
}

// ─────────────── 관리자용 ───────────────

type AdminListInput = {
  status?: PartyApplicationStatus
  search?: string
  page: number
  pageSize: number
}

/**
 * 신청관리 목록 — 일반 신청과 재구매를 한 목록에 섞어 최신순으로 보여준다.
 *
 * 두 표를 따로 조회해 병합한다: 각각 "앞에서 page×pageSize건"을 같은 조건으로 가져오면 합친 목록의
 * 해당 페이지는 반드시 그 안에 있다. 관리자 화면 규모(페이지 20건)에서는 충분하고, SQL UNION은 Prisma 밖
 * 원시 쿼리라 타입·유지보수 비용이 커서 쓰지 않는다.
 * 재구매 항목은 일반 신청과 같은 모양으로 맞추고 kind로 구분한다 — 기간 칸에는 연장 구간을 싣는다.
 */
export async function adminGetApplications(input: AdminListInput) {
  const take = input.page * input.pageSize
  const [applications, renewals] = await Promise.all([
    findApplicationsForAdmin({ ...input, page: 1, pageSize: take }),
    findRenewalsForAdmin({ status: input.status, search: input.search, take }),
  ])

  // 정렬 기준 시각 — 확정 탭은 승인 시각(신청 startedAt / 재구매 decidedAt), 그 외 탭은 신청일.
  // 리포지토리 정렬과 같은 기준이어야 페이지 경계가 맞는다. 응답에는 싣지 않는다.
  const byApproval = input.status === 'confirmed'
  const sortAt = (approvedAt: Date | null, createdAt: Date) =>
    byApproval && approvedAt ? approvedAt : createdAt

  const merged = [
    ...applications.items.map((item) => ({
      sortAt: sortAt(item.startedAt, item.createdAt),
      hasApproval: item.startedAt !== null,
      item: {
        ...item,
        kind: 'application' as const,
        discount: 0,
        // 완전 삭제(purge)된 회원의 신청은 익명 표시로 대체 — FE가 user.name/phone을 직접 참조
        user: item.user ?? WITHDRAWN_USER_DISPLAY,
      },
    })),
    ...renewals.items.map((renewal) => ({
      sortAt: sortAt(renewal.decidedAt, renewal.createdAt),
      hasApproval: renewal.decidedAt !== null,
      item: {
        kind: 'renewal' as const,
        id: renewal.id,
        applicationId: renewal.applicationId,
        status: renewal.status,
        price: renewal.price,
        discount: renewal.discount,
        fee: renewal.fee,
        totalAmount: renewal.totalAmount,
        usedPoint: renewal.usedPoint,
        startedAt: renewal.extendedFrom,
        expiresAt: renewal.extendedTo,
        createdAt: renewal.createdAt,
        user: renewal.application.user ?? WITHDRAWN_USER_DISPLAY,
        product: renewal.application.product,
      },
    })),
  ]
    .sort((a, b) => {
      // 확정 탭: 승인 시각 없는 옛 데이터는 맨 뒤 (리포지토리의 nulls last와 동일)
      if (byApproval && a.hasApproval !== b.hasApproval) return a.hasApproval ? -1 : 1
      return b.sortAt.getTime() - a.sortAt.getTime()
    })
    .slice((input.page - 1) * input.pageSize, take)
    .map((entry) => entry.item)

  const total = applications.total + renewals.total
  return {
    data: {
      items: merged,
      total,
      page: input.page,
      pageSize: input.pageSize,
      totalPages: Math.ceil(total / input.pageSize),
    },
  }
}

export async function adminGetApplicationDetail(applicationId: string) {
  const application = await findApplicationDetailForAdmin(applicationId)
  if (!application) {
    throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
  }

  // 신청 접수 알림톡(UJ_2053) 발송 이력. message는 본문이 길고 화면에 쓰이지 않아 제외한다.
  const logs = await findDeliveryLogsByPartyApplicationId(applicationId)
  const alimtalkLogs = logs.map((log) => ({
    id: log.id,
    status: log.status,
    templateCode: log.templateCode,
    errorMessage: log.errorMessage,
    sentAt: log.sentAt,
    createdAt: log.createdAt,
  }))

  // 대기 중이면 "지금 승인하면 어떤 계정이 배정되는지"를 미리 보여줘 자동 배정 토글 가능 여부를 판단하게 한다.
  const preview = await previewAssignment(applicationId)
  // 배정 예정 계정의 메모(파티원 목록)는 이 화면만 쓴다 — previewAssignment 안에 넣으면
  // eligible/reason만 쓰고 account는 버리는 주문 관리 OTP 탭이 쓸데없이 한 번 더 조회한다.
  const previewMemo = preview.ok ? await loadAccountMemo(preview.account.id) : null
  const autoAssignPreview = preview.ok
    ? {
        eligible: true as const,
        reason: null,
        account: { ...preview.account, memo: previewMemo },
      }
    : { eligible: false as const, reason: preview.reason, account: null }

  // 배정된 계정의 아이디·비밀번호·OTP 시크릿 — 관리자가 드라마 계정 관리로 넘어가지 않아도 되게 한다.
  // 시크릿만 수동 등록된 건도 시크릿으로 계정을 역추적해 보여준다. (관리자 전용 응답)
  const dramaAccount = await resolveApplicationCredentials(applicationId)

  const { startedAt: partyStartedAt, durationDays, durationMode } = application.product

  // 파티 자체가 끝나는 시각 — 신청자 개인 만료(expiresAt)와는 다른 값이다.
  // 이름·계산식을 파티 화면(ownProductService.enrichWithPricing)과 똑같이 맞춰,
  // 두 화면이 같은 파티에 대해 다른 날짜를 말하는 일이 없게 한다.
  // startedAt이 null이면 아직 아무도 승인되지 않은 파티라 종료일이 정해지지 않았다.
  const partyExpiresAt = partyStartedAt
    ? calculatePartyExpiresAt(partyStartedAt, durationDays)
    : null
  const partyRemainingDays = partyStartedAt
    ? getRemainingWholeDays(partyStartedAt, durationDays)
    : durationDays

  // 대기 건은 "지금 승인하면 언제까지 쓰는지"를 미리 보여준다 — 승인 로직과 같은
  // resolveApplicationExpiry라 실제로 승인했을 때 저장될 값과 일치한다.
  // 확정 건은 저장된 expiresAt이 이미 답이라 계산하지 않는다(둘이 갈라지면 안 된다).
  const expiresAtIfApprovedNow =
    application.status === 'pending'
      ? resolveApplicationExpiry({
          approvedAt: new Date(),
          durationDays,
          durationMode,
          partyStartedAt,
        })
      : null

  return {
    data: {
      ...application,
      product: { ...application.product, partyExpiresAt, partyRemainingDays },
      user: application.user ?? WITHDRAWN_USER_DISPLAY,
      alimtalkLogs,
      autoAssignPreview,
      dramaAccount,
      expiresAtIfApprovedNow,
    },
  }
}

export async function adminApproveApplication(
  applicationId: string,
  options: { autoAssign: boolean; dramaAccountId?: string } = { autoAssign: false },
) {
  const result = await prisma.$transaction(async (tx) => {
    const application = await tx.partyApplication.findUnique({
      where: { id: applicationId },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            durationDays: true,
            totalSlots: true,
            filledSlots: true,
            durationMode: true,
            // 차감형 파티의 만료일을 파티 종료일로 자르려면 파티 시작 시각이 필요하다
            startedAt: true,
          },
        },
        user: { select: { name: true } },
      },
    })
    if (!application) {
      throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
    }
    if (application.status !== 'pending') {
      throw Object.assign(new Error('대기 중인 신청만 승인할 수 있습니다.'), { statusCode: 409 })
    }

    // 슬롯이 가득 차 있으면 자동 거절(cancelled) 처리.
    if (application.product.filledSlots >= application.product.totalSlots) {
      const cancelled = await tx.partyApplication.update({
        where: { id: applicationId },
        data: { status: 'cancelled' },
      })
      return { application: cancelled, autoRejected: true, partyClosed: false, productId: null }
    }

    const startedAt = new Date()
    // 차감형은 파티 종료일을 넘지 않게 자른다 — 남은 기간만큼 값을 깎아 파는 구조와 맞춘다.
    // (아래 startedAt 세팅보다 먼저 읽어야 한다. 첫 승인이면 product.startedAt이 아직 null이라 자르지 않는다)
    const expiresAt = resolveApplicationExpiry({
      approvedAt: startedAt,
      durationDays: application.product.durationDays,
      durationMode: application.product.durationMode,
      partyStartedAt: application.product.startedAt,
    })

    const confirmed = await tx.partyApplication.update({
      where: { id: applicationId },
      data: {
        status: 'confirmed',
        startedAt,
        expiresAt,
      },
    })

    // 기간 차감형(countdown)만 파티 공유 시작 시각을 세팅.
    // 유지형(fixed)은 startedAt을 세팅하지 않아 카운트다운·가격하락 없이 각 참여자가 개별 기간(PartyApplication.expiresAt)을 그대로 보장받는다.
    if (application.product.durationMode === 'countdown') {
      // 첫 confirmed 승인 시점에만 파티 자체의 시작 시각을 세팅(startedAt이 null인 경우에만 update → 멱등).
      await tx.ownProduct.updateMany({
        where: { id: application.product.id, startedAt: null },
        data: { startedAt },
      })
    }

    // 승인 시점에 슬롯 +1. 동시 승인 race를 막기 위해 filledSlots < totalSlots 가드를 updateMany 조건으로 사용.
    const slotUpdate = await tx.ownProduct.updateMany({
      where: {
        id: application.product.id,
        filledSlots: { lt: application.product.totalSlots },
      },
      data: { filledSlots: { increment: 1 } },
    })
    if (slotUpdate.count === 0) {
      // 동시 승인으로 슬롯이 가득 찬 경우: 트랜잭션 롤백을 위해 명시적으로 throw.
      throw Object.assign(new Error('승인 처리 중 슬롯이 가득 찼습니다. 다시 시도해주세요.'), { statusCode: 409 })
    }

    // 슬롯 증가 직후 정원 충족 여부 재확인 (트랜잭션 내 재조회로 동시 승인에도 정확).
    // confirmed 인원(filledSlots)이 정원을 가득 채우면 모집완료(closed)로 자동 전환.
    const refreshed = await tx.ownProduct.findUnique({
      where: { id: application.product.id },
      select: { filledSlots: true, totalSlots: true, status: true, name: true, durationDays: true, partyType: true },
    })
    let partyClosed = false
    if (refreshed && refreshed.status === 'recruiting' && refreshed.filledSlots >= refreshed.totalSlots) {
      await tx.ownProduct.update({
        where: { id: application.product.id },
        data: { status: 'closed' },
      })
      // 모집완료되면 메인 HOT 자동 해제 — 해제 시각을 남겨 "똑같은 파티 재생성" 복제 때 HOT을 이어준다
      await tx.ownProduct.updateMany({
        where: { id: application.product.id, hotAt: { not: null } },
        data: { hotAt: null, hotReleasedAt: new Date() },
      })
      partyClosed = true
    }

    return {
      application: confirmed,
      autoRejected: false,
      partyClosed,
      productId: application.product.id,
      product: refreshed,
      // 승인 성공 시 주문 자동 생성에 필요한 값(트랜잭션 밖에서 사용)
      orderInfo: {
        applicationId: application.id,
        partyName: application.product.name,
        durationDays: application.product.durationDays,
        receiverName: application.user?.name ?? '탈퇴한 회원',
      },
    }
  })

  if (result.partyClosed && result.product) {
    const { name, totalSlots, durationDays, partyType } = result.product
    sendDiscordAlert(
      'partyApply',
      `**파티 모집완료:** [${PARTY_TYPE_LABEL[partyType]}] "${name}" (${durationDays}일 / 정원 ${totalSlots}명) 파티가 정원을 모두 채워 모집완료 처리되었습니다.`,
    ).catch(() => {})
  }

  // 승인 성공(자동거절 아님) 시 주문관리에 파티 주문 자동 생성.
  // 트랜잭션 밖에서 수행 — 주문 생성 실패가 승인 자체를 롤백하지 않도록 하고, 실패 시 로그만 남긴다(주문은 수동 보정 가능).
  if (!result.autoRejected && result.orderInfo) {
    try {
      await createPartyOrder(result.orderInfo)
    } catch (error) {
      console.error('[party-approval] 파티 주문 자동 생성 실패', { applicationId, error })
    }
  }

  // 계정 자동 배정. 주문 자동 생성과 같은 관행으로 트랜잭션 밖에서 수행한다 —
  // 배정 실패가 이미 끝난 승인을 롤백하면 안 되고, 실패해도 수동으로 보정할 수 있다.
  let autoAssign: AutoAssignOutcome = { attempted: false, assigned: false, reason: null }
  if (options.autoAssign && !result.autoRejected && result.orderInfo) {
    autoAssign = await runAutoAssign(applicationId, result.orderInfo, options.dramaAccountId)
  }

  return {
    data: result.application,
    autoRejected: result.autoRejected,
    // 이번 승인으로 파티가 모집완료됐는지 — fe가 동일 파티 재생성 여부를 물을 때 사용
    partyClosed: result.partyClosed ?? false,
    productId: result.productId ?? null,
    autoAssign,
  }
}

export type AutoAssignOutcome = {
  /** 자동 배정을 시도했는지 (토글 OFF면 false) */
  attempted: boolean
  assigned: boolean
  /** 실패 사유 — AssignFailReason 또는 트랜잭션 오류 메시지 */
  reason: string | null
}

async function runAutoAssign(
  applicationId: string,
  orderInfo: { partyName: string; receiverName: string },
  /** 관리자가 승인 모달에서 고른 계정. 없으면 기존과 같은 자동 선택이다 */
  dramaAccountId?: string,
): Promise<AutoAssignOutcome> {
  try {
    const result = await assignAccountToApplication(applicationId, { accountId: dramaAccountId })
    if (!result.ok) {
      alertAutoAssignFailure({
        applicationId,
        productName: orderInfo.partyName,
        userName: orderInfo.receiverName,
        reason: result.reason,
      })
      return { attempted: true, assigned: false, reason: result.reason }
    }
    return { attempted: true, assigned: true, reason: null }
  } catch (error) {
    // 정원 동시 점유 등으로 배정 트랜잭션이 롤백된 경우 — 승인은 이미 확정이므로 삼키고 알린다
    const reason = error instanceof Error ? error.message : String(error)
    console.error('[party-approval] 계정 자동 배정 실패', { applicationId, error })
    alertAutoAssignFailure({
      applicationId,
      productName: orderInfo.partyName,
      userName: orderInfo.receiverName,
      reason,
    })
    return { attempted: true, assigned: false, reason }
  }
}

export async function adminRejectApplication(applicationId: string) {
  // pending 상태에서는 슬롯을 점유하지 않으므로 슬롯 원복이 필요 없다.
  const application = await prisma.partyApplication.findUnique({
    where: { id: applicationId },
    select: { id: true, status: true, userId: true },
  })
  if (!application) {
    throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if (application.status !== 'pending') {
    throw Object.assign(new Error('대기 중인 신청만 거절할 수 있습니다.'), { statusCode: 409 })
  }

  // 결제가 이뤄지지 않았으므로 쓴 포인트를 돌려준다 (만료와 달리 서비스를 이용하지 않았다).
  // 탈퇴로 익명화된 신청(userId null)은 돌려줄 대상이 없다.
  if (application.userId) {
    await refundApplicationPoint(prisma, {
      userId: application.userId,
      applicationId,
      reason: '신청 거절로 반환',
    })
  }

  const updated = await prisma.partyApplication.update({
    where: { id: applicationId },
    data: { status: 'cancelled' },
  })

  return { data: updated }
}

/**
 * 확정 파티원 제거 (파티관리 화면) — 파티원을 빼고 연결된 파티 주문도 반품 처리한다.
 *
 * 파티원 제거가 주 책임이므로 제거 실패는 에러로 전파하고(404/409),
 * 주문 반품 실패는 건별로 격리해 실패 건수만 반환한다
 * (관리자는 주문관리에서 해당 주문을 반품하면 되고, 파티원 제거는 이미 확정된 상태라 중복되지 않는다).
 */
export async function adminCancelApplication(applicationId: string) {
  const release = await releasePartyMembership(applicationId)

  if (!release.released) {
    if (release.reason === 'not_found') {
      throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
    }
    throw Object.assign(
      new Error('확정(참여중)된 파티원만 제거할 수 있습니다.'),
      { statusCode: 409 },
    )
  }

  // 확정 파티원을 중도 제거하는 것이므로 쓴 포인트를 돌려준다.
  // (기간 만료로 끝난 건은 이 경로를 타지 않는다 — 정상 이용을 마쳤으므로 반환하지 않는다.)
  const cancelled = await prisma.partyApplication.findUnique({
    where: { id: applicationId },
    select: { userId: true },
  })
  if (cancelled?.userId) {
    await refundApplicationPoint(prisma, {
      userId: cancelled.userId,
      applicationId,
      reason: '파티원 제거로 반환',
    })
  }

  // 이 신청에 걸린 재구매도 함께 정리한다 — 대기 건은 더 승인될 일이 없고, 확정 건은 이용이 끝났다.
  // 포인트는 재구매 id로 이력이 따로 남아 있어 원 신청 반환과 별개로 돌려준다.
  // (재구매 주문은 원 신청 id도 갖고 있어 아래 주문 반품 루프가 함께 반품한다)
  const openRenewals = await findOpenRenewalsByApplication(prisma, applicationId)
  if (openRenewals.length > 0) {
    await cancelRenewals(
      prisma,
      openRenewals.map((renewal) => renewal.id),
    )
    if (cancelled?.userId) {
      for (const renewal of openRenewals) {
        await refundApplicationPoint(prisma, {
          userId: cancelled.userId,
          applicationId: renewal.id,
          reason: '파티원 제거로 재구매분 반환',
        })
      }
    }
  }

  // 재신청→재승인으로 한 신청에 주문이 여러 건일 수 있어 미반품 주문을 모두 반품한다.
  const orders = await findOrdersByPartyApplicationId(applicationId, { excludeReturned: true })
  let orderReturned = 0
  let orderReturnFailed = 0

  for (const order of orders) {
    try {
      const changed = await markOrderReturned(order, {
        note: `└ 파티원 제거로 자동 반품 (${release.productName})`,
      })
      if (changed) orderReturned += 1
    } catch (error) {
      orderReturnFailed += 1
      const reason = error instanceof Error ? error.message : String(error)
      sendDiscordAlert(
        'error',
        `⚠️ 파티원 제거 — 연결 주문 반품 실패\n주문: ${order.productOrderId}\n파티: ${release.productName}\n사유: ${reason}\n주문관리에서 수동 반품이 필요합니다.`,
      ).catch(() => {})
    }
  }

  return {
    data: {
      productId: release.productId,
      productName: release.productName,
      userName: release.userName,
      filledSlots: release.filledSlotsAfter,
      totalSlots: release.totalSlots,
      partyReopened: release.partyReopened,
      orderReturned,
      orderReturnFailed,
    },
  }
}

export async function getMyApplications(userId: string) {
  const applications = await findApplicationsByUserId(userId)
  // 카드마다 "재구매 대기중" 표시 — 대기 재구매는 신청당 최대 1건이다
  const pendingRenewals = await findPendingRenewalsByApplicationIds(applications.map((a) => a.id))
  const pendingByApplication = new Map(pendingRenewals.map((r) => [r.applicationId, r]))

  return {
    data: applications.map(({ otpCredential, renewals, otpRefundAgreedAt, ...rest }) => {
      const pending = pendingByApplication.get(rest.id)
      return {
        ...rest,
        // OTP를 보기 전 받아야 하는 환불 불가 동의 — 'purchase'(최초) / 'renewal'(재구매 승인 후) / null(불필요)
        otpRefundConsent: resolveOtpRefundConsent({
          applicationAgreedAt: otpRefundAgreedAt,
          applicationStartedAt: rest.startedAt,
          renewals,
        }),
        otpRegistered: otpCredential != null,
        otpIssueCount: otpCredential?.issueCount ?? 0,
        // 횟수 소진 후 재발급 요청을 이미 보냈는지 — 화면이 버튼 대신 "요청 완료"를 보여준다
        otpResetRequestedAt: otpCredential?.resetRequestedAt ?? null,
        // 재구매 버튼 노출 판정은 서버가 한다 — 이용 중 + 유지형 + 파티 미삭제 (요청 API와 같은 조건)
        renewable:
          rest.status === 'confirmed' &&
          rest.product.durationMode === 'fixed' &&
          rest.product.deletedAt === null,
        pendingRenewal: pending
          ? {
              id: pending.id,
              payableAmount: pending.totalAmount - pending.usedPoint,
              createdAt: pending.createdAt,
            }
          : null,
      }
    }),
  }
}

// 신청 불가 사유 — 프론트가 신청 폼 대신 안내 박스를 그릴 때 쓴다
type ApplyRestriction = {
  type: 'category_pending' | 'return_cooldown'
  /** 차단 원인 파티명 (pending 중인 파티 / 반품된 파티) */
  partyName: string
  /** return_cooldown일 때 재신청 가능 시각(ISO). category_pending은 null */
  retryAt: string | null
}

export async function checkApplication(productId: string, userId: string) {
  const application = await findActiveApplication(productId, userId)
  if (application) {
    return {
      data: {
        applied: true,
        applicationStatus: application.status,
        restriction: null,
      },
    }
  }

  // 이미 신청 상태 UI가 우선이므로 미신청일 때만 제한 사유를 계산한다.
  // 사유 우선순위: 같은 카테고리 pending → 반품 쿨다운 (더 행동 가능한 사유 먼저)
  let restriction: ApplyRestriction | null = null
  const product = await findOwnProductById(productId)
  if (product) {
    const pendingInCategory = await findPendingApplicationInCategory(prisma, {
      userId,
      categoryId: product.categoryId,
      excludeProductId: productId,
    })
    if (pendingInCategory) {
      restriction = {
        type: 'category_pending',
        partyName: pendingInCategory.product.name,
        retryAt: null,
      }
    } else {
      const since = new Date(Date.now() - RETURN_REAPPLY_BLOCK_HOURS * 60 * 60 * 1000)
      const recentReturn = await findRecentReturnInCategory(prisma, {
        userId,
        categoryId: product.categoryId,
        since,
      })
      if (recentReturn?.returnedAt) {
        restriction = {
          type: 'return_cooldown',
          partyName: recentReturn.product.name,
          retryAt: new Date(
            recentReturn.returnedAt.getTime() + RETURN_REAPPLY_BLOCK_HOURS * 60 * 60 * 1000,
          ).toISOString(),
        }
      }
    }
  }

  return { data: { applied: false, applicationStatus: null, restriction } }
}

// ─────────────── 신청 시간대 통계 (관리자) ───────────────

const HOURS_IN_DAY = 24

export type ApplicationHourlyStats = {
  range: { from: string; to: string }
  total: number
  /** 가장 많이 들어온 시(0~23). 신청이 하나도 없으면 null */
  peakHour: number | null
  hourly: { hour: number; count: number }[]
}

/**
 * 이용자가 신청한 시각을 KST 시간대(0~23시)별로 집계한다.
 *
 * from/to는 'YYYY-MM-DD'. 경계는 +09:00을 명시해 KST 하루 전체를 덮는다 —
 * 오프셋을 빼면 UTC로 해석돼 9시간 밀린 구간을 세게 된다.
 */
export async function getApplicationHourlyStats(input: {
  from: string
  to: string
}): Promise<ApplicationHourlyStats> {
  const from = new Date(`${input.from}T00:00:00.000+09:00`)
  const to = new Date(`${input.to}T23:59:59.999+09:00`)

  const rows = await groupApplicationsByHour(from, to)
  const countByHour = new Map(rows.map((row) => [row.hour, row.count]))

  // 신청이 없는 시간대도 0으로 채운다 — 막대 자리가 있어야 분포가 읽힌다
  const hourly = Array.from({ length: HOURS_IN_DAY }, (_, hour) => ({
    hour,
    count: countByHour.get(hour) ?? 0,
  }))

  const total = hourly.reduce((sum, item) => sum + item.count, 0)
  const peak = total > 0 ? hourly.reduce((max, item) => (item.count > max.count ? item : max)) : null

  return {
    range: { from: input.from, to: input.to },
    total,
    peakHour: peak?.hour ?? null,
    hourly,
  }
}
