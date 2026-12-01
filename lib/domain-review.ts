import prisma from "@/lib/prisma"

export type DomainDecision = "approve" | "reject"

export interface PendingDomain {
  id: string
  domain: string
  category: string
  matchedKeyword: string | null
  state: string | null
  confidence: string
  registeredOn: Date
  linkedEntityName: string | null
}

// Highest-confidence first so the likeliest real campaigns are reviewed before the long tail.
const CONFIDENCE_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

export async function listPendingDomains(limit: number): Promise<{ domains: PendingDomain[]; totalPending: number }> {
  const [rows, totalPending] = await Promise.all([
    prisma.newDomainRegistration.findMany({
      where: { reviewStatus: "pending" },
      orderBy: [{ registeredOn: "desc" }, { domain: "asc" }],
      take: 500,
    }),
    prisma.newDomainRegistration.count({ where: { reviewStatus: "pending" } }),
  ])

  type Row = {
    id: string
    domain: string
    category: string
    matchedKeyword: string | null
    state: string | null
    confidence: string
    registeredOn: Date
    linkedEntityId: string | null
  }
  const typed = (rows as Row[])
    .sort((a, b) => (CONFIDENCE_RANK[a.confidence] ?? 3) - (CONFIDENCE_RANK[b.confidence] ?? 3))
    .slice(0, limit)

  const entityIds = Array.from(new Set(typed.map((row) => row.linkedEntityId).filter((id): id is string => !!id)))
  const entities: { id: string; name: string }[] = entityIds.length
    ? await prisma.ciEntity.findMany({ where: { id: { in: entityIds } }, select: { id: true, name: true } })
    : []
  const nameById = new Map(entities.map((entity) => [entity.id, entity.name]))

  return {
    totalPending,
    domains: typed.map((row) => ({
      id: row.id,
      domain: row.domain,
      category: row.category,
      matchedKeyword: row.matchedKeyword,
      state: row.state,
      confidence: row.confidence,
      registeredOn: row.registeredOn,
      linkedEntityName: row.linkedEntityId ? (nameById.get(row.linkedEntityId) ?? null) : null,
    })),
  }
}

export interface DomainReviewItem {
  id: string
  decision: DomainDecision
  reason: string
}

export interface DomainReviewResult {
  approved: number
  rejected: number
  notFound: string[]
}

// Applies decisions to any domain that exists, including ones already reviewed,
// so a reviewer can correct an earlier call.
export async function reviewDomains(items: DomainReviewItem[], reviewedBy: string): Promise<DomainReviewResult> {
  const ids = items.map((item) => item.id)
  const existing: { id: string }[] = await prisma.newDomainRegistration.findMany({
    where: { id: { in: ids } },
    select: { id: true },
  })
  const existingIds = new Set(existing.map((row) => row.id))

  const reviewedAt = new Date()
  let approved = 0
  let rejected = 0
  const notFound: string[] = []

  for (const item of items) {
    if (!existingIds.has(item.id)) {
      notFound.push(item.id)
      continue
    }
    await prisma.newDomainRegistration.update({
      where: { id: item.id },
      data: {
        reviewStatus: item.decision === "approve" ? "approved" : "rejected",
        reviewReason: item.reason.slice(0, 500),
        reviewedAt,
        reviewedBy,
      },
    })
    if (item.decision === "approve") approved++
    else rejected++
  }

  return { approved, rejected, notFound }
}
