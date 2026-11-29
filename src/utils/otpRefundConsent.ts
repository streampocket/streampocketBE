// OTP 최초 확인 시 "단순 변심 환불(청약철회) 불가" 동의 판정 — 순수 함수 (DB 접근 없음)
// 원 신청 동의가 우선이고, 원 신청은 동의했는데 승인된 재구매 중 미동의가 있으면 재구매 동의를 받는다.

export type OtpRefundConsentKind = 'purchase' | 'renewal'

export type ConsentRenewal = {
  id: string
  status: string
  decidedAt: Date | null
  otpRefundAgreedAt: Date | null
}

export type OtpRefundConsentInput = {
  /** 원 신청 동의 시각 */
  applicationAgreedAt: Date | null
  /** 현재 이용 사이클 시작 시각 — 재신청(revive) 전 사이클의 재구매를 걸러낸다 */
  applicationStartedAt: Date | null
  renewals: ConsentRenewal[]
}

/**
 * 현재 사이클에서 승인된(반품되지 않은) 재구매.
 * 재신청하면 startedAt이 새 승인 시각으로 바뀌므로, 그보다 먼저 승인된 재구매는 이전 사이클이다.
 */
export function currentCycleRenewals(
  renewals: ConsentRenewal[],
  applicationStartedAt: Date | null,
): ConsentRenewal[] {
  return renewals.filter(
    (renewal) =>
      renewal.status === 'confirmed' &&
      (applicationStartedAt === null ||
        renewal.decidedAt === null ||
        renewal.decidedAt.getTime() >= applicationStartedAt.getTime()),
  )
}

/** 지금 OTP를 보려면 받아야 하는 동의 — 필요 없으면 null */
export function resolveOtpRefundConsent(input: OtpRefundConsentInput): OtpRefundConsentKind | null {
  if (input.applicationAgreedAt === null) return 'purchase'
  const pending = currentCycleRenewals(input.renewals, input.applicationStartedAt).some(
    (renewal) => renewal.otpRefundAgreedAt === null,
  )
  return pending ? 'renewal' : null
}

/** 동의 시 시각을 함께 기록할 재구매 id — 현재 사이클의 미동의 승인 재구매 전부 */
export function renewalIdsToMarkAgreed(input: OtpRefundConsentInput): string[] {
  return currentCycleRenewals(input.renewals, input.applicationStartedAt)
    .filter((renewal) => renewal.otpRefundAgreedAt === null)
    .map((renewal) => renewal.id)
}
