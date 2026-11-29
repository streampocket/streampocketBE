-- OTP 최초 확인 시 환불 불가(단순 변심) 동의 시각 — 신청·재구매 각각. nullable 컬럼 추가만, 기존 데이터 변경 없음.

-- AlterTable
ALTER TABLE "party_applications" ADD COLUMN "otp_refund_agreed_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "party_renewals" ADD COLUMN "otp_refund_agreed_at" TIMESTAMPTZ(6);
