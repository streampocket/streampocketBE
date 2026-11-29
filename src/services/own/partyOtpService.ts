import { prisma } from '../../lib/prisma'
import { encryptSecret, decryptSecret } from '../../lib/crypto'
import { normalizeSecret, isValidSecret, generateIssueCode, TOTP_PERIOD } from '../../lib/totp'
import { PARTY_OTP_MAX_ISSUES, PARTY_OTP_VIEW_MINUTES, PARTY_TYPE_LABEL } from '../../constants/party'
import { sendDiscordAlert } from '../../lib/discord'
import { formatKstDateTime } from '../../utils/kst'
import {
  findOrderById,
  findOrdersByPartyApplicationId,
  findOriginalPartyOrdersByApplicationIds,
} from '../../repositories/steamOrderRepository'
import {
  findApplicationForOtpResetRequest,
  findPendingOtpResetRequests,
  markOtpResetRequested,
} from '../../repositories/own/partyOtpRepository'
import { buildOtpResetRequestItems } from '../../utils/otpResetRequests'
import {
  currentCycleRenewals,
  renewalIdsToMarkAgreed,
  resolveOtpRefundConsent,
} from '../../utils/otpRefundConsent'
import {
  assignAccountToApplication,
  previewAssignment,
  resolveApplicationCredentials,
  syncCredentialSecret,
  type PartyAccountCredentials,
} from './dramaAssignmentService'

const VIEW_MS = PARTY_OTP_VIEW_MINUTES * 60 * 1000
// 횟수 소진 안내 — 마이페이지의 "OTP 재발급 요청" 버튼으로 안내한다
const OTP_EXHAUSTED_MESSAGE = '발급 횟수를 모두 사용했습니다. 재발급 요청 버튼을 이용해 주세요.'
const OTP_CONSENT_REQUIRED_MESSAGE = '환불 안내에 동의해야 OTP를 확인할 수 있습니다.'

// 환불 동의 판정에 필요한 재구매 필드 — 원 신청 select에 그대로 끼워 쓴다
const consentRenewalSelect = {
  select: { id: true, status: true, decidedAt: true, otpRefundAgreedAt: true },
} as const

// 유저 OTP 발급/재발급 (단일 진입점)
// 발급·재발급 모두 횟수 1회 차감 + 로그 기록 (총 3회 한도). 발급된 코드는 FE에서 10분간 표시 유지
// 최초 확인(원 신청)·재구매 승인 후 첫 확인에는 환불 불가 동의(agreeNoRefund)가 있어야 한다 — 발급 성공과 함께 기록
export async function issuePartyOtp(applicationId: string, userId: string, agreeNoRefund = false) {
  const application = await prisma.partyApplication.findFirst({
    where: { id: applicationId, userId },
    select: {
      status: true,
      startedAt: true,
      expiresAt: true,
      otpRefundAgreedAt: true,
      renewals: consentRenewalSelect,
      otpCredential: { select: { secretEnc: true, issueCount: true } },
    },
  })
  if (!application) {
    throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if (application.status !== 'confirmed') {
    throw Object.assign(new Error('승인 완료된 신청만 OTP를 발급할 수 있습니다.'), { statusCode: 409 })
  }
  const now = new Date()
  if (!application.expiresAt || application.expiresAt <= now) {
    throw Object.assign(new Error('파티 이용 기간이 아닙니다.'), { statusCode: 409 })
  }
  if (!application.otpCredential) {
    throw Object.assign(new Error('OTP가 아직 준비되지 않았습니다. 관리자에게 문의 주세요.'), { statusCode: 409 })
  }
  if (application.otpCredential.issueCount >= PARTY_OTP_MAX_ISSUES) {
    throw Object.assign(new Error(OTP_EXHAUSTED_MESSAGE), { statusCode: 429 })
  }

  const consentInput = {
    applicationAgreedAt: application.otpRefundAgreedAt,
    applicationStartedAt: application.startedAt,
    renewals: application.renewals,
  }
  const consentNeeded = resolveOtpRefundConsent(consentInput)
  if (consentNeeded !== null && !agreeNoRefund) {
    throw Object.assign(new Error(OTP_CONSENT_REQUIRED_MESSAGE), { statusCode: 409 })
  }
  const renewalIdsToMark = consentNeeded !== null ? renewalIdsToMarkAgreed(consentInput) : []

  // 복호화·코드 생성 검증을 횟수 차감보다 먼저 수행 — 시크릿 문제로 횟수만 소진되는 사고 방지
  const secret = decryptSecret(application.otpCredential.secretEnc)
  // 클릭 시점 기준 앞으로 30초를 가장 넓게 커버하는 창의 코드 1개 발급 (교체 없음)
  const code = generateIssueCode(secret)

  // updateMany의 issueCount < MAX 가드로 동시 요청(더블클릭)에도 한도 초과 방지 (DB 레벨 원자성)
  const issued = await prisma.$transaction(async (tx) => {
    const updated = await tx.partyOtpCredential.updateMany({
      where: { applicationId, issueCount: { lt: PARTY_OTP_MAX_ISSUES } },
      data: { issueCount: { increment: 1 } },
    })
    if (updated.count === 0) {
      throw Object.assign(new Error(OTP_EXHAUSTED_MESSAGE), { statusCode: 429 })
    }
    const log = await tx.partyOtpIssueLog.create({
      data: { applicationId },
      select: { issuedAt: true },
    })
    // 환불 불가 동의 — 발급이 실제로 성공하는 트랜잭션 안에서만 기록 (보지 못했는데 동의로 남지 않게).
    // otpRefundAgreedAt: null 조건으로 이미 남은 동의 시각은 덮어쓰지 않는다
    if (consentNeeded !== null) {
      await tx.partyApplication.updateMany({
        where: { id: applicationId, otpRefundAgreedAt: null },
        data: { otpRefundAgreedAt: log.issuedAt },
      })
      if (renewalIdsToMark.length > 0) {
        await tx.partyRenewal.updateMany({
          where: { id: { in: renewalIdsToMark }, otpRefundAgreedAt: null },
          data: { otpRefundAgreedAt: log.issuedAt },
        })
      }
    }
    const credential = await tx.partyOtpCredential.findUniqueOrThrow({
      where: { applicationId },
      select: { issueCount: true },
    })
    return { issuedAt: log.issuedAt, issueCount: credential.issueCount }
  })

  return {
    data: {
      code,
      // 카운트다운은 항상 30초부터 시작 (클릭 시점 기준 고정)
      expiresIn: TOTP_PERIOD,
      issueCount: issued.issueCount,
      remaining: PARTY_OTP_MAX_ISSUES - issued.issueCount,
      // 코드 표시 유지 종료 시각 — FE가 이 시각까지 코드를 보여주고 이후 발급 버튼 상태로 복귀
      viewExpiresAt: new Date(issued.issuedAt.getTime() + VIEW_MS),
    },
  }
}

// 유저 OTP 재발급 요청 — 횟수를 다 쓴 구매자가 마이페이지에서 누른다.
// 횟수를 직접 되돌리지 않고 관리자에게 디스코드로 알린다(초기화는 관리자가 주문관리 OTP 탭에서).
// 처리(횟수 초기화) 전까지는 한 번만 받는다 — 알림 도배 방지.
export async function requestPartyOtpReset(applicationId: string, userId: string) {
  const application = await findApplicationForOtpResetRequest(applicationId, userId)
  if (!application) {
    throw Object.assign(new Error('신청 내역을 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if (application.status !== 'confirmed') {
    throw Object.assign(new Error('승인 완료된 신청만 재발급을 요청할 수 있습니다.'), { statusCode: 409 })
  }
  const now = new Date()
  if (!application.expiresAt || application.expiresAt <= now) {
    throw Object.assign(new Error('파티 이용 기간이 아닙니다.'), { statusCode: 409 })
  }
  if (!application.otpCredential) {
    throw Object.assign(new Error('OTP가 아직 준비되지 않았습니다. 관리자에게 문의 주세요.'), { statusCode: 409 })
  }
  if (application.otpCredential.issueCount < PARTY_OTP_MAX_ISSUES) {
    throw Object.assign(new Error('아직 남은 발급 횟수가 있습니다.'), { statusCode: 409 })
  }
  if (application.otpCredential.resetRequestedAt) {
    throw Object.assign(new Error('이미 재발급을 요청했습니다. 관리자 확인 후 다시 발급할 수 있어요.'), {
      statusCode: 409,
    })
  }

  // 위 판정과 기록 사이에 다른 요청이 끼어도 where 조건으로 한 건만 기록된다
  const marked = await markOtpResetRequested(applicationId, PARTY_OTP_MAX_ISSUES, now)
  if (marked.count === 0) {
    throw Object.assign(new Error('이미 재발급을 요청했습니다. 관리자 확인 후 다시 발급할 수 있어요.'), {
      statusCode: 409,
    })
  }

  // 관리자가 주문관리에서 바로 찾도록 원 신청 주문번호를 싣는다 (재구매 주문 제외)
  const orders = await findOrdersByPartyApplicationId(applicationId, { excludeReturned: true })
  const orderNumbers = orders
    .filter((order) => order.partyRenewalId === null)
    .map((order) => order.productOrderId)
  const message = [
    `**OTP 재발급 요청:** [${PARTY_TYPE_LABEL[application.product.partyType]}] "${application.product.name}"`,
    `신청자: ${application.user?.name ?? '(알 수 없음)'} / ${application.user?.phone ?? '-'}`,
    `주문번호: ${orderNumbers.length > 0 ? orderNumbers.join(', ') : '(연결된 주문 없음)'}`,
    `이용 만료: ${formatKstDateTime(application.expiresAt).slice(0, 16)} (KST)`,
    `→ 주문관리 > 해당 주문 > OTP 탭에서 '횟수 초기화'를 눌러 주세요.`,
  ].join('\n')
  // 알림 실패해도 요청 기록은 유지 — 관리자는 주문관리 OTP 탭에서도 요청 시각을 볼 수 있다
  sendDiscordAlert('partyApply', message).catch((err) => {
    console.error('[partyOtp] 재발급 요청 Discord 알림 실패:', err)
  })

  return { data: { resetRequestedAt: now } }
}

// 관리자 — 아직 처리하지 않은 재발급 요청 목록 (상단 종 알림). 초기화는 응답의 orderId로 기존 초기화 API를 쓴다
export async function adminListPendingOtpResetRequests() {
  const credentials = await findPendingOtpResetRequests(new Date())
  const orders =
    credentials.length > 0
      ? await findOriginalPartyOrdersByApplicationIds(credentials.map((c) => c.applicationId))
      : []
  return { data: buildOtpResetRequestItems(credentials, orders) }
}

// 주문 → 연결된 파티 신청 해석 (관리자 API 공통)
async function resolvePartyApplicationId(orderId: string): Promise<string | null> {
  const order = await findOrderById(orderId)
  if (!order) {
    throw Object.assign(new Error('주문을 찾을 수 없습니다.'), { statusCode: 404 })
  }
  if (order.source !== 'party') {
    throw Object.assign(new Error('파티 주문에서만 OTP를 관리할 수 있습니다.'), { statusCode: 400 })
  }
  return order.partyApplicationId
}

// 관리자 — OTP 정보 조회 (시크릿 원문/암호문은 절대 미포함)
export async function adminGetPartyOtpInfo(orderId: string) {
  const applicationId = await resolvePartyApplicationId(orderId)
  if (!applicationId) {
    // 기능 도입 전 생성된 파티 주문 — 신청과 연결되어 있지 않음
    return { data: { linked: false as const } }
  }

  const [credential, logs, assignment, consent] = await Promise.all([
    prisma.partyOtpCredential.findUnique({
      where: { applicationId },
      select: { issueCount: true, updatedAt: true, resetRequestedAt: true },
    }),
    prisma.partyOtpIssueLog.findMany({
      where: { applicationId },
      orderBy: { issuedAt: 'desc' },
      select: { id: true, issuedAt: true },
    }),
    // 자동 배정 상태 — 화면이 "지금 자동배정을 누를 수 있는지"와 그 사유를 보여준다
    describeAutoAssign(applicationId),
    prisma.partyApplication.findUnique({
      where: { id: applicationId },
      select: {
        startedAt: true,
        otpRefundAgreedAt: true,
        renewals: { ...consentRenewalSelect, orderBy: { decidedAt: 'asc' } },
      },
    }),
  ])

  return {
    data: {
      linked: true as const,
      secretRegistered: credential != null,
      secretUpdatedAt: credential?.updatedAt ?? null,
      issueCount: credential?.issueCount ?? 0,
      maxIssues: PARTY_OTP_MAX_ISSUES,
      // 구매자가 마이페이지에서 재발급을 요청한 시각 (횟수 초기화 시 null로 돌아감)
      resetRequestedAt: credential?.resetRequestedAt ?? null,
      // 구매자의 환불 불가 동의 — 최초 구매 + 현재 사이클 승인 재구매 차수별 (null = 아직 OTP 미확인·미동의)
      refundConsents: consent
        ? [
            { label: '최초 구매', agreedAt: consent.otpRefundAgreedAt },
            ...currentCycleRenewals(consent.renewals, consent.startedAt).map((renewal, index) => ({
              label: `재구매 ${index + 1}차`,
              agreedAt: renewal.otpRefundAgreedAt,
            })),
          ]
        : [],
      logs,
      autoAssign: assignment,
    },
  }
}

export type AutoAssignInfo = {
  /** 이미 계정이 배정돼 있는지 */
  assigned: boolean
  accountEmail: string | null
  /** 지금 자동배정을 실행할 수 있는지 */
  eligible: boolean
  /** 불가 사유 (가능하면 null) */
  reason: string | null
  /**
   * 계정 아이디·비밀번호·OTP 시크릿 (관리자 전용 평문).
   * 시크릿이 등록돼 있어야 채워진다 — 수동 등록 건은 시크릿으로 계정을 역추적한다.
   */
  credentials: PartyAccountCredentials | null
}

async function describeAutoAssign(applicationId: string): Promise<AutoAssignInfo> {
  const [credentials, preview] = await Promise.all([
    resolveApplicationCredentials(applicationId),
    previewAssignment(applicationId),
  ])
  const application = await prisma.partyApplication.findUnique({
    where: { id: applicationId },
    select: { dramaAccount: { select: { email: true } } },
  })
  const assignedEmail = application?.dramaAccount?.email ?? null

  return {
    assigned: assignedEmail != null,
    accountEmail: assignedEmail,
    eligible: preview.ok,
    reason: preview.ok ? null : preview.reason,
    credentials,
  }
}

/** 관리자 — 계정의 현재 OTP 시크릿을 신청 복사본에 다시 복사 (불일치 해소) */
export async function adminSyncPartyOtpSecret(orderId: string) {
  const applicationId = await resolvePartyApplicationId(orderId)
  if (!applicationId) {
    throw Object.assign(new Error('이 주문은 파티 신청과 연결되어 있지 않습니다.'), { statusCode: 409 })
  }
  await syncCredentialSecret(applicationId)
  return { data: { synced: true as const } }
}

/** 관리자 — 계정 자동 배정 재시도 (승인 때 놓친 건 보정용) */
export async function adminAutoAssignPartyAccount(orderId: string) {
  const applicationId = await resolvePartyApplicationId(orderId)
  if (!applicationId) {
    throw Object.assign(new Error('이 주문은 파티 신청과 연결되어 있지 않습니다.'), { statusCode: 409 })
  }

  const result = await assignAccountToApplication(applicationId)
  // 배정에 실패하면 사유를 그대로 409로 올린다 — 화면이 원인을 보여줘야 한다
  if (!result.ok) {
    throw Object.assign(new Error(describeAssignFailure(result.reason)), { statusCode: 409 })
  }

  return { data: { assigned: true as const, account: result.account } }
}

/** 실패 사유 코드를 관리자용 문구로 — 화면과 디스코드가 같은 문구를 쓰도록 한 곳에 둔다 */
export function describeAssignFailure(reason: string | null): string {
  switch (reason) {
    case 'not_found':
      return '신청 내역을 찾을 수 없습니다.'
    case 'not_confirmed':
      return '승인 완료된 신청만 계정을 배정할 수 있습니다.'
    case 'assigned_by_other':
      return '다른 관리자가 먼저 배정했습니다. 화면을 새로고침해 확인해 주세요.'
    case 'already_has_secret':
      return '이미 OTP 시크릿이 등록되어 있습니다. 자동 배정은 시크릿이 없는 건에만 가능합니다.'
    case 'unmapped_party':
      return '이 파티는 드라마 계정 플랫폼 매핑이 없어 자동 배정할 수 없습니다.'
    case 'no_account':
      return '조건에 맞는 계정이 없습니다 (플랫폼·파티 타입·빈자리·마감일 확인 필요).'
    default:
      return reason ?? '알 수 없는 이유로 실패했습니다.'
  }
}

// 관리자 — 시크릿 등록/재등록 (재등록 시 발급 횟수는 유지 — 초기화는 별도 액션)
export async function adminSetPartyOtpSecret(orderId: string, rawSecret: string) {
  const applicationId = await resolvePartyApplicationId(orderId)
  if (!applicationId) {
    throw Object.assign(new Error('이 주문은 파티 신청과 연결되어 있지 않습니다.'), { statusCode: 409 })
  }
  if (!isValidSecret(rawSecret)) {
    throw Object.assign(new Error('올바른 TOTP 시크릿키(Base32)가 아닙니다.'), { statusCode: 400 })
  }
  const secretEnc = encryptSecret(normalizeSecret(rawSecret))
  await prisma.partyOtpCredential.upsert({
    where: { applicationId },
    create: { applicationId, secretEnc },
    update: { secretEnc },
  })
  return { data: { secretRegistered: true } }
}

// 관리자 — 발급 횟수 초기화 (로그는 보존). 대기 중인 구매자 재발급 요청도 처리된 것으로 비운다
export async function adminResetPartyOtpCount(orderId: string) {
  const applicationId = await resolvePartyApplicationId(orderId)
  if (!applicationId) {
    throw Object.assign(new Error('이 주문은 파티 신청과 연결되어 있지 않습니다.'), { statusCode: 409 })
  }
  const existing = await prisma.partyOtpCredential.findUnique({
    where: { applicationId },
    select: { id: true },
  })
  if (!existing) {
    throw Object.assign(new Error('시크릿이 등록되지 않았습니다.'), { statusCode: 409 })
  }
  await prisma.partyOtpCredential.update({
    where: { applicationId },
    data: { issueCount: 0, resetRequestedAt: null },
  })
  return { data: { issueCount: 0 } }
}
