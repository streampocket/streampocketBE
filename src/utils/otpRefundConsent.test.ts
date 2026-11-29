import { describe, expect, it } from 'vitest'
import {
  renewalIdsToMarkAgreed,
  resolveOtpRefundConsent,
  type ConsentRenewal,
} from './otpRefundConsent'

const STARTED = new Date('2026-11-01T00:00:00Z')
const AGREED = new Date('2026-11-01T01:00:00Z')

function renewal(id: string, overrides: Partial<ConsentRenewal> = {}): ConsentRenewal {
  return {
    id,
    status: 'confirmed',
    decidedAt: new Date('2026-11-20T00:00:00Z'),
    otpRefundAgreedAt: null,
    ...overrides,
  }
}

describe('resolveOtpRefundConsent', () => {
  it('원 신청 미동의면 재구매와 상관없이 purchase', () => {
    expect(
      resolveOtpRefundConsent({ applicationAgreedAt: null, applicationStartedAt: STARTED, renewals: [renewal('r1')] }),
    ).toBe('purchase')
  })

  it('원 신청 동의 + 재구매 없음이면 null', () => {
    expect(
      resolveOtpRefundConsent({ applicationAgreedAt: AGREED, applicationStartedAt: STARTED, renewals: [] }),
    ).toBeNull()
  })

  it('원 신청 동의 + 승인 재구매 미동의면 renewal', () => {
    expect(
      resolveOtpRefundConsent({ applicationAgreedAt: AGREED, applicationStartedAt: STARTED, renewals: [renewal('r1')] }),
    ).toBe('renewal')
  })

  it('재구매도 모두 동의했으면 null', () => {
    expect(
      resolveOtpRefundConsent({
        applicationAgreedAt: AGREED,
        applicationStartedAt: STARTED,
        renewals: [renewal('r1', { otpRefundAgreedAt: AGREED })],
      }),
    ).toBeNull()
  })

  it('대기·반품(취소)된 재구매는 대상이 아니다', () => {
    expect(
      resolveOtpRefundConsent({
        applicationAgreedAt: AGREED,
        applicationStartedAt: STARTED,
        renewals: [renewal('r1', { status: 'pending', decidedAt: null }), renewal('r2', { status: 'cancelled' })],
      }),
    ).toBeNull()
  })

  it('재신청 전 사이클에 승인된 재구매는 대상이 아니다', () => {
    expect(
      resolveOtpRefundConsent({
        applicationAgreedAt: AGREED,
        applicationStartedAt: STARTED,
        renewals: [renewal('old', { decidedAt: new Date('2026-10-01T00:00:00Z') })],
      }),
    ).toBeNull()
  })
})

describe('renewalIdsToMarkAgreed', () => {
  it('현재 사이클의 미동의 승인 재구매만 고른다', () => {
    expect(
      renewalIdsToMarkAgreed({
        applicationAgreedAt: null,
        applicationStartedAt: STARTED,
        renewals: [
          renewal('r1'),
          renewal('r2', { otpRefundAgreedAt: AGREED }),
          renewal('r3', { status: 'cancelled' }),
          renewal('old', { decidedAt: new Date('2026-10-01T00:00:00Z') }),
          renewal('r4'),
        ],
      }),
    ).toEqual(['r1', 'r4'])
  })
})
