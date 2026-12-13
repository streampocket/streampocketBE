import { z } from 'zod'
import type { Request, Response } from 'express'
import {
  createOwnProductItem,
  duplicateOwnProductItem,
  getOwnProducts,
  getOwnProductDetail,
  adminUpdateOwnProduct,
  adminDeleteOwnProduct,
  adminGetOwnProductDetailWithApplications,
  adminUpdatePartyStatus,
  adminSetPartyHot,
  listOwnProductIdsForSitemap,
} from '../../services/own/ownProductService'

// ───────────────────────── Zod 스키마 ─────────────────────────

const adminCreateOwnProductSchema = z.object({
  name: z.string().min(1).max(255),
  durationDays: z.number().int().positive(),
  price: z.number().int().positive(),
  dailyDiscount: z.number().int().min(0).default(0),
  totalSlots: z.number().int().min(1),
  partyType: z.enum(['personal', 'shared']).default('shared'),
  durationMode: z.enum(['countdown', 'fixed']).default('countdown'),
  imagePath: z.string().max(500).optional().nullable(),
  notes: z.string().optional().nullable(),
  leaderName: z.string().min(1).max(100),
})

const adminUpdateOwnProductSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  durationDays: z.number().int().positive().optional(),
  price: z.number().int().positive().optional(),
  dailyDiscount: z.number().int().min(0).optional(),
  totalSlots: z.number().int().min(1).optional(),
  partyType: z.enum(['personal', 'shared']).optional(),
  durationMode: z.enum(['countdown', 'fixed']).optional(),
  imagePath: z.string().max(500).optional().nullable(),
  notes: z.string().optional().nullable(),
  leaderName: z.string().min(1).max(100).optional(),
})

const listQuerySchema = z.object({
  categoryId: z.string().uuid().optional(),
  status: z.enum(['recruiting', 'closed', 'expired']).optional(),
  // featured: 메인 노출용 — HOT 먼저(체크 순) + 나머지 기본 정렬
  sort: z.enum(['price_asc', 'price_desc', 'featured']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const adminListQuerySchema = z.object({
  categoryId: z.string().uuid().optional(),
  status: z.enum(['recruiting', 'closed', 'expired']).optional(),
  search: z.string().optional(),
  // 'true'면 메인 HOT 파티만 (관리자 HOT 띠 조회용). z.coerce.boolean은 'false'도 true로 바꿔 쓰지 않는다
  hot: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

const statusUpdateSchema = z.object({
  status: z.enum(['recruiting', 'closed', 'expired']),
})

const hotUpdateSchema = z.object({
  hot: z.boolean(),
})

const idParamSchema = z.object({
  id: z.string().uuid(),
})

// ───────────────────────── 사용자(공개) 핸들러 ─────────────────────────

export async function getOwnProductsHandler(req: Request, res: Response): Promise<void> {
  const query = listQuerySchema.parse(req.query)
  const result = await getOwnProducts(query)
  res.json({ data: result.data })
}

// sitemap 생성용 — 마감·만료 파티까지 전부 내려준다 (id·status·updatedAt만)
export async function getOwnProductsSitemapHandler(_req: Request, res: Response): Promise<void> {
  const items = await listOwnProductIdsForSitemap()
  res.json({ items })
}

export async function getOwnProductDetailHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const product = await getOwnProductDetail(id)
  res.json({ data: product })
}

// ───────────────────────── 관리자용 핸들러 ─────────────────────────

export async function adminCreateOwnProductHandler(req: Request, res: Response): Promise<void> {
  const body = adminCreateOwnProductSchema.parse(req.body)
  const product = await createOwnProductItem(body)
  res.status(201).json({ data: product })
}

// 동일 파티 복제 생성 — 파티 마감 직후 "똑같은 파티 재생성" 확인에서 호출
export async function adminDuplicateOwnProductHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const { product, hotSkipped } = await duplicateOwnProductItem(id)
  res.status(201).json({ data: product, hotSkipped })
}

export async function adminGetOwnProductsHandler(req: Request, res: Response): Promise<void> {
  const query = adminListQuerySchema.parse(req.query)
  const result = await getOwnProducts(query)
  res.json(result)
}

export async function adminGetOwnProductDetailHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const product = await adminGetOwnProductDetailWithApplications(id)
  res.json({ data: product })
}

export async function adminUpdatePartyStatusHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const { status } = statusUpdateSchema.parse(req.body)
  const product = await adminUpdatePartyStatus(id, status)
  res.json({ data: product })
}

export async function adminSetPartyHotHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const { hot } = hotUpdateSchema.parse(req.body)
  const product = await adminSetPartyHot(id, hot)
  res.json({ data: product })
}

export async function adminUpdateOwnProductHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  const body = adminUpdateOwnProductSchema.parse(req.body)
  const product = await adminUpdateOwnProduct(id, body)
  res.json({ data: product })
}

export async function adminDeleteOwnProductHandler(req: Request, res: Response): Promise<void> {
  const { id } = idParamSchema.parse(req.params)
  await adminDeleteOwnProduct(id)
  res.status(204).send()
}
