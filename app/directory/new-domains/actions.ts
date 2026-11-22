"use server"

import { cookies } from "next/headers"
import { revalidatePath } from "next/cache"
import { verifyToken } from "@/lib/auth"
import prisma from "@/lib/prisma"

export async function setDomainReview(formData: FormData): Promise<void> {
  const token = (await cookies()).get("auth_token")?.value
  const payload = token ? await verifyToken(token) : null
  if (!payload || payload.role !== "super_admin") throw new Error("Unauthorized")

  const id = formData.get("id")
  const status = formData.get("status")
  if (typeof id !== "string" || !id) return
  if (status !== "approved" && status !== "rejected") return

  await prisma.newDomainRegistration.updateMany({
    where: { id },
    data: {
      reviewStatus: status,
      reviewReason: "Set manually by an admin",
      reviewedAt: new Date(),
      reviewedBy: "admin",
    },
  })
  revalidatePath("/directory/new-domains")
}
