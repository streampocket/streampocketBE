import { OwnProductType } from '@prisma/client'

// 파티 타입 표시명 (로그·디스코드 등 사람용 문구).
export const PARTY_TYPE_LABEL: Record<OwnProductType, string> = {
  personal: '개인형',
  shared: '공유형',
}

// 반품(파티원 제거) 후 같은 카테고리 파티 재신청 차단 시간 — 부정결제 방지
export const RETURN_REAPPLY_BLOCK_HOURS = 12

// 파티 OTP: 구매자당 최대 발급 횟수 — 재발급 포함 모든 발급이 1회씩 차감
export const PARTY_OTP_MAX_ISSUES = 3

// 파티 OTP: 발급된 코드를 화면에 유지하는 시간(분) — 경과 시 발급 버튼 상태로 복귀
export const PARTY_OTP_VIEW_MINUTES = 10

// 메인 페이지 HOT 파티 최대 개수 — 메인 "지금 많이 보는 파티" 칸 수와 같다 (fe MAIN_HOT_LIMIT와 맞춘다)
export const PARTY_HOT_LIMIT = 4
