-- 메인 노출 HOT 파티 지정 — nullable 컬럼 추가만, 기존 데이터 변경 없음.

-- AlterTable
ALTER TABLE "own_products" ADD COLUMN "hot_at" TIMESTAMPTZ(6),
ADD COLUMN "hot_released_at" TIMESTAMPTZ(6);
