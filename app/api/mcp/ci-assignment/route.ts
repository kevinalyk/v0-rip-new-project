/**
 * Remote MCP server for the "CI Entity Assignment" workflow, built for a
 * Claude.ai / Claude Desktop custom connector. See
 * docs/plans/CLAUDE_CI_ASSIGNMENT_MCP.md for the full design.
 *
 * Deliberately exposes ONLY these 30 tools - nothing else exists on this
 * surface, so Claude/Grok physically cannot call anything beyond this narrow
 * workflow:
 *   1. list_unassigned_messages   (ci:read)
 *   2. list_entities              (ci:read)
 *   3. assign_messages_to_entity  (ci:assign)
 *   4. create_entity              (ci:create_entity)
 *   5. update_entity_donation_identifiers (ci:update_entity)
 *   6. list_delete_eligible_messages (ci:read)
 *   7. delete_messages            (ci:delete)
 *   8. categorize_messages        (ci:assign)
 *   9. list_entity_mappings       (ci:read)
 *   10. add_entity_mapping        (ci:manage_mappings)
 *   11. remove_entity_mapping     (ci:manage_mappings)
 *   12. update_entity_type        (ci:update_entity)
 *   13. delete_entity             (ci:delete_entity)
 *   14. get_digest_inbox_pulse       (ci:digest_read)
 *   15. get_digest_loudest_senders   (ci:digest_read)
 *   16. get_digest_repeating_content (ci:digest_read)
 *   17. get_digest_patterns_and_types (ci:digest_read)
 *   18. get_digest_dem_footnote      (ci:digest_read)
 *   19. update_entity_name        (ci:update_entity)
 *   20. update_entity_party       (ci:update_entity)
 *   21. update_entity_state       (ci:update_entity)
 *   22. list_accounts             (ci:accounts_read)
 *   23. list_site_visits          (ci:site_visits_read)
 *   24. update_entity_image       (ci:update_entity)
 *   25. create_digest_article     (ci:digest_write)
 *   26. create_news_article       (ci:news_write)
 *   27. update_news_article       (ci:news_write)
 *   28. delete_news_article       (ci:news_write)
 *   29. search_content            (ci:content_read, or campaigns:read / sms:read)
 *   30. get_inbox_placement       (ci:content_read, or campaigns:read)
 *   31. list_new_campaigns        (ci:read)
 *
 * Tool 30 reports where seed-inbox email is landing (inbox vs spam vs not
 * delivered), aggregated by overall / entity / sender / sender domain / party /
 * day over an optional date range. Same scope as search_content, aggregates
 * only. search_content's email results also carry a per-email placement block
 * on this internal surface only; the client-facing MCP never exposes placement.
 *
 * Tool 29 is a read-only keyword search across assigned AND unassigned
 * email (subject, preview, body, sender name) and SMS text, filterable by
 * date range, type and party. Restricted to the shared "seed" inbox - never
 * returns client-private personal-subscription messages. Returns paged
 * results plus totals and per-entity counts so senders can be ranked without
 * paging. No body text is returned, only subject / SMS text.
 *
 * Tools 9-11 manage the sender email/domain/phone and CTA-domain mappings
 * that assign_messages_to_entity / categorize_messages match against - so
 * Claude can both assign messages using existing mappings AND keep those
 * mappings current (e.g. a candidate switches ESPs and starts sending from
 * a new domain) without needing separate admin UI access.
 *
 * Tool 12 lets an entity's type (politician/pac/organization/nonprofit/
 * state_party/media/retail) be corrected after creation (e.g. DLCC was miscategorized as
 * "organization" instead of a party committee) - restricted to only the
 * `type` field, same pattern as update_entity_donation_identifiers.
 *
 * Tool 13 lets an entity created by mistake (duplicate, wrong org entirely)
 * be removed outright - unassigns any campaigns/SMS pointed at it and
 * deletes its mappings first, same cleanup order as the admin UI's delete
 * button. Gated by its own scope (ci:delete_entity) and a conservative daily
 * cap, separate from ci:delete (which only covers junk message deletion),
 * since deleting an entity is more destructive than deleting a message.
 *
 * Tools 14-18 back the Mon/Wed/Fri CI digest write-up (originally handed to
 * Claude, now Grok). Gated by their own scope (ci:digest_read) rather than
 * "ci:read" so a digest-only key can't also browse/act on unassigned
 * messages or entities. All five are read-only, global (not client-scoped -
 * this digest goes to every client), and return only aggregated counts and
 * already-sanitized subject/message text - never raw email bodies, donor
 * data, or client account data. No rate limit or kill-switch check, same as
 * the other read-only tools (1, 2, 6, 9).
 *
 * Tool 19 lets an entity's display `name` be corrected after creation (e.g.
 * "Kristen Gillibrand" -> "Kirsten Gillibrand") - restricted to only the
 * `name` field, same pattern as update_entity_type, and blocked if another
 * entity already has the target name.
 *
 * Tool 22 lists client accounts, their user contacts, and live Stripe
 * payment status (subscription state, amount, renewal date, past-due/invoice
 * status). Gated by its own scope (ci:accounts_read) rather than "ci:read"
 * since it exposes contact/billing data across every client, not just CI
 * workflow data - a key without this scope cannot see it. Read-only, no rate
 * limit or kill-switch check, same as the other read-only tools.
 *
 * Tool 23 queries the raw SiteVisit traffic log (IP, path, method, status
 * code, referer, user agent, geo, and - if the visitor was logged in -
 * userId/userEmail). Gated by its own scope (ci:site_visits_read) since raw
 * per-visitor traffic data (including anonymous, unauthenticated visitors)
 * is more sensitive than aggregated CI digest stats or client billing
 * rosters. Read-only, no rate limit or kill-switch check, same as the other
 * read-only tools.
 *
 * Tool 24 sets a manual `imageUrl` override on an entity (e.g. a missing or
 * wrong headshot) - restricted to only the `imageUrl` field, same pattern as
 * update_entity_type/update_entity_name. Always marks the override as
 * `imageUrlSource: "manual"` so the nightly Ballotpedia refresh cron treats
 * it as locked and never overwrites it.
 *
 * Tool 25 writes and publishes a CI news article (the Mon/Wed/Fri digest
 * write-up, now handed to Grok) as a live DigestArticle - handles sanitizing
 * the article HTML, uploading an optional hero image to Blob storage, and
 * generating a unique slug, same as app/api/v1/digest does for the scheduled
 * digest job. Gated by its own scope (ci:digest_write) rather than
 * "ci:digest_read" (which only exposes read-only aggregated stats for
 * drafting) since this tool performs a public-facing publish action. No
 * draft/review step - publishes immediately unless "publishedAt" is set.
 * Rate-limited separately from every other write tool.
 *
 * Tool 26 writes and publishes a standalone article to the public /news
 * route (an Announcement row) - the same sanitize/slug/optional-image-upload
 * pattern as Tool 25, but for /news instead of /digest. Gated by its own
 * scope (ci:news_write), separate from ci:digest_write, since these are two
 * distinct public surfaces a key may or may not be allowed to post to. No
 * draft/review step - publishes immediately unless "publishedAt" is set.
 * Rate-limited separately from every other write tool.
 *
 * Tools 27-28 round ci:news_write out to full CRUD on /news articles -
 * update_news_article (edit title/body/image/publishedAt in place, mirroring
 * the admin UI's PATCH) and delete_news_article (hard delete + Blob cleanup,
 * mirroring the admin UI's DELETE). Same scope as create_news_article since
 * a key trusted to publish is trusted to correct or retract its own posts;
 * both log before/after state to the audit trail and are individually
 * rate-limited.
 *
 * Tools 29-31 give Grok the product changelog (the Changelog table behind
 * the admin /changelog page): list_changelog_entries (read-only),
 * create_changelog_entry and update_changelog_entry. They reuse the existing
 * ci:news_write scope rather than adding a new one, since a changelog entry
 * is another public product-announcement surface and a key trusted to
 * publish news is trusted to publish these. There is deliberately no delete
 * tool. Writes log before/after state to the audit trail.
 *
 * Auth: bearer token -> ApiKey table (shared with the read-only public v1
 * API, distinguished by scope strings - see lib/ci-api-auth.ts). Every write
 * tool additionally checks the global kill switch (AutomationSetting) and a
 * DB-backed rate limit, and writes a CiApiActionLog row with Claude's
 * "reasoning" for full auditability + Undo support.
 */

import { createMcpHandler, withMcpAuth } from "mcp-handler"
import { z } from "zod"
import prisma from "@/lib/prisma"
import {
  CI_SCOPES,
  CI_API_LIMITS,
  CiApiError,
  verifyBearerToken,
  requireCiScope,
  assertAutomationEnabled,
  enforceCiRateLimit,
  logCiApiAction,
} from "@/lib/ci-api-auth"
import {
  getUnassignedCampaigns,
  getUnassignedSms,
  getAllEntitiesWithCounts,
  createEntity,
  assignCampaignsToEntity,
  assignSmsToEntity,
  mergeEntityDonationIdentifiers,
  updateEntityType,
  updateEntityName,
  updateEntityParty,
  updateEntityState,
  updateEntityImage,
  getSopDeleteEligibleMessages,
  softDeleteMessages,
  categorizeMessages,
  getEntityMappings,
  addEntityMapping,
  deleteEntityMapping,
  deleteEntity,
  createDigestArticle,
  createNewsArticle,
  updateNewsArticle,
  deleteNewsArticle,
  type DonationIdentifiers,
} from "@/lib/ci-entity-utils"
import { sendCiEntityCreatedByApiNotification } from "@/lib/ci-api-notifications"
import { listPendingDomains, reviewDomains } from "@/lib/domain-review"
import { nameToSlug } from "@/lib/directory-utils"
import { searchContent, getInboxPlacement, listNewCampaignLaunches } from "@/lib/ci-content-search"
import { SUBJECT_PATTERNS } from "@/lib/subject-line-classifier"
import { MESSAGE_TYPE_LABELS } from "@/lib/message-classifier"

const donationIdentifiersSchema = z
  .object({
    winred: z.array(z.string()).optional(),
    anedot: z.array(z.string()).optional(),
    actblue: z.array(z.string()).optional(),
    psqimpact: z.array(z.string()).optional(),
    ngpvan: z.array(z.string()).optional(),
    engage: z.array(z.string()).optional(),
    substack: z.string().optional(),
    revv: z.array(z.string()).optional(),
  })
  .strict()

function toolError(error: unknown) {
  const message = error instanceof CiApiError ? error.message : "An unexpected error occurred"
  console.error("[v0] CI Assignment MCP tool error:", error)
  return { content: [{ type: "text" as const, text: message }], isError: true }
}

const handler = createMcpHandler(
  (server) => {
    // ── Tool 1: list_unassigned_messages ──────────────────────────────────
    server.registerTool(
      "list_unassigned_messages",
      {
        title: "List Unassigned Messages",
        description:
          "Lists unassigned email campaigns and/or SMS messages awaiting entity assignment. Returns only sender name/email/phone, subject/message preview, CTA links, and date - the same fields already visible in the manual admin UI. No full raw bodies, no donor-level data, no client account data.",
        inputSchema: {
          kind: z.enum(["email", "sms", "both"]).default("both").describe("Which message type to list"),
          limit: z.number().int().min(1).max(100).default(50),
        },
      },
      async ({ kind, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)

          const results: Record<string, unknown> = {}

          if (kind === "email" || kind === "both") {
            const campaigns = await getUnassignedCampaigns()
            results.emails = campaigns.slice(0, limit).map((c) => ({
              id: c.id,
              senderName: c.senderName,
              senderEmail: c.senderEmail,
              subject: c.subject,
              preview: c.emailPreview,
              ctaLinks: c.ctaLinks,
              dateReceived: c.dateReceived,
            }))
          }

          if (kind === "sms" || kind === "both") {
            const smsMessages = await getUnassignedSms()
            results.sms = smsMessages.slice(0, limit).map((s) => ({
              id: s.id,
              phoneNumber: s.phoneNumber,
              message: s.message,
              ctaLinks: s.ctaLinks,
              createdAt: s.createdAt,
            }))
          }

          return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 2: list_entities ──────────────────────────────────────────────
    server.registerTool(
      "list_entities",
      {
        title: "List Entities",
        description:
          "Searches existing CI entities (politicians, PACs, organizations) by name, party, or state. Returns entity id, name, type, party, state, and existing donationIdentifiers - use this to find the right entity before calling assign_messages_to_entity, or to confirm no match exists before calling create_entity.",
        inputSchema: {
          search: z.string().optional().describe("Case-insensitive substring match on entity name"),
          party: z.string().optional(),
          state: z.string().optional(),
          limit: z.number().int().min(1).max(100).default(25),
        },
      },
      async ({ search, party, state, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)

          const { entities } = await getAllEntitiesWithCounts({
            search,
            party: party || "all",
            state: state || "all",
            pageSize: limit,
          })

          const results = entities.map((e) => ({
            id: e.id,
            name: e.name,
            type: e.type,
            party: e.party,
            state: e.state,
            donationIdentifiers: e.donationIdentifiers,
          }))

          return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── list_new_campaigns ────────────────────────────────────────────────
    server.registerTool(
      "list_new_campaigns",
      {
        title: "List New Campaigns",
        description:
          'Read-only list of recently launched federal campaigns (new FEC candidate filings), newest first - the same data as the "Recently Launched Campaigns" page. Returns launch id, name, party, state, office, district, launchedAt (filing date), firstSeenAt (when we imported it), source and sourceUrl, status, and the linked directory entity (linkedEntityId, slug, profileUrl, imageUrl) when one exists. Launches without a linked entity or image are good candidates for follow-up work, e.g. set_entity_image after finding the candidate\'s photo. Defaults to the last 7 days (up to 90). Filter by party (R/D/I), state (two-letter code) and office (e.g. "House", "Senate"). Gated by ci:read.',
        inputSchema: {
          days: z.number().int().min(1).max(90).default(7).describe("How many days back to look"),
          party: z.enum(["R", "D", "I"]).optional(),
          state: z.string().max(2).optional().describe("Two-letter state code"),
          office: z.string().max(50).optional().describe('Office contains, e.g. "House" or "Senate"'),
          limit: z.number().int().min(1).max(100).default(25),
          page: z.number().int().min(1).default(1),
        },
      },
      async (args, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)
          const result = await listNewCampaignLaunches({ ...args, includeInternalIds: true })
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── list_pending_domains ──────────────────────────────────────────────
    server.registerTool(
      "list_pending_domains",
      {
        title: "List Pending Domains",
        description:
          'Lists newly registered domains waiting for review in the "New Political Domains" queue, highest-confidence first. A keyword scan flagged each one as possibly a US political campaign, but the scan is noisy: it lets through non-US sites, crypto/spam, unrelated businesses and trolling. Returns id, domain, category, matchedKeyword, state, scan confidence, registeredOn and linkedEntityName (a tracked candidate whose name appears in the domain). Check each domain (open it, or search the web for the name when it has no live site yet), then submit decisions with review_domains. Gated by ci:read.',
        inputSchema: {
          limit: z.number().int().min(1).max(100).default(50),
        },
      },
      async ({ limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)
          const result = await listPendingDomains(limit)
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── review_domains ────────────────────────────────────────────────────
    server.registerTool(
      "review_domains",
      {
        title: "Review Domains",
        description:
          'Approves or rejects domains from the "New Political Domains" queue. Approved domains appear on the page; rejected ones are hidden but can be restored by an admin. APPROVE only a domain that belongs to a US political campaign, candidate, committee or political organization (including a parked domain whose name clearly names a US candidate and office). REJECT non-US politics (any foreign country or city), crypto/spam/scam sites, ordinary businesses that merely contain a word like "elect" or "congress", personal or joke domains, and anything abusive or hateful. Every decision needs a one-sentence "reason" that cites the evidence (what the site says, or what you found searching), stored with the decision. Leave a domain out of the call if you cannot tell; it stays pending. Gated by ci:assign.',
        inputSchema: {
          decisions: z
            .array(
              z.object({
                id: z.string().describe("The id returned by list_pending_domains"),
                decision: z.enum(["approve", "reject"]),
                reason: z.string().min(1).max(500).describe("One sentence of evidence for this decision"),
              }),
            )
            .min(1)
            .max(CI_API_LIMITS.MAX_BATCH_SIZE),
        },
      },
      async ({ decisions }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.ASSIGN)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "review_domains")

          const keyName = (extra.authInfo!.extra!.apiKeyName as string | undefined) ?? "api"
          const result = await reviewDomains(decisions, keyName)

          await logCiApiAction({
            apiKeyId,
            action: "review_domains",
            reasoning: decisions.map((d) => `${d.id}: ${d.decision} - ${d.reason}`).join("\n").slice(0, 4000),
            targetType: "domain",
            targetIds: decisions.map((d) => d.id),
            afterState: { approved: result.approved, rejected: result.rejected },
          })

          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 3: assign_messages_to_entity ──────────────────────────────────
    server.registerTool(
      "assign_messages_to_entity",
      {
        title: "Assign Messages to Entity",
        description: `Assigns a batch of unassigned email and/or SMS message IDs to an entity. Requires a "reasoning" string explaining the match (e.g. sender domain, donation link, phone number) - this is stored in the audit log. Only touches messages you explicitly list; never re-assigns already-assigned messages. Max ${CI_API_LIMITS.MAX_BATCH_SIZE} message IDs per call.`,
        inputSchema: {
          entityId: z.string().describe("The CiEntity id to assign these messages to"),
          campaignIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
          smsIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
          reasoning: z.string().min(1).describe("Why this batch of messages belongs to this entity"),
        },
      },
      async ({ entityId, campaignIds, smsIds, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.ASSIGN)
          await assertAutomationEnabled()

          const totalCount = campaignIds.length + smsIds.length
          if (totalCount === 0) {
            throw new CiApiError("At least one campaignId or smsId is required", 400)
          }
          if (totalCount > CI_API_LIMITS.MAX_BATCH_SIZE) {
            throw new CiApiError(`Batch size exceeds the max of ${CI_API_LIMITS.MAX_BATCH_SIZE} messages`, 400)
          }

          const entity = await prisma.ciEntity.findUnique({ where: { id: entityId } })
          if (!entity) {
            throw new CiApiError(`Entity ${entityId} not found`, 404)
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "assign_messages")

          let campaignResult: { success: boolean; assignedCount?: number; error?: string } = { success: true }
          let smsResult: { success: boolean; assignedCount?: number; error?: string } = { success: true }

          if (campaignIds.length > 0) {
            campaignResult = await assignCampaignsToEntity(campaignIds, entityId, false, "api_claude")
          }
          if (smsIds.length > 0) {
            smsResult = await assignSmsToEntity(smsIds, entityId, false, "api_claude")
          }

          await logCiApiAction({
            apiKeyId,
            action: "assign_messages",
            reasoning,
            targetType: campaignIds.length > 0 && smsIds.length > 0 ? undefined : campaignIds.length > 0 ? "campaign" : "sms",
            targetIds: [...campaignIds, ...smsIds],
            entityId,
            afterState: { entityId, campaignIds, smsIds },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: campaignResult.success && smsResult.success,
                    assignedEmailCount: campaignResult.assignedCount ?? 0,
                    assignedSmsCount: smsResult.assignedCount ?? 0,
                    entityId,
                    entityName: entity.name,
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 4: create_entity ───────���──────────────────────────────────────
    server.registerTool(
      "create_entity",
      {
        title: "Create Entity",
        description:
          'Creates a new CiEntity (politician, PAC, organization, nonprofit/foundation, state party committee, media outlet, or retailer) when no existing entity matches an unassigned message. Use "media" for news outlets and newsletter publishers (e.g. a conservative news site whose newsletter is sending marketing). Use "retail" for commercial retailers and brands (e.g. Target) rather than forcing them into "organization". Use "nonprofit" for 501(c) foundations and nonprofit advocacy groups (e.g. a legal foundation or a political action coalition\'s foundation arm) rather than forcing them into "organization". Use "state_party" for state-level party committees (e.g. the Maine Democratic Party) rather than forcing them into "organization" or "pac". Requires a "reasoning" string. Triggers an immediate admin email alert for review since a wrong new entity is the highest-risk mistake on this surface.',
        inputSchema: {
          name: z.string().min(1),
          type: z.enum(["politician", "pac", "organization", "nonprofit", "state_party", "media", "retail"]),
          description: z.string().optional(),
          party: z.enum(["republican", "democrat", "independent"]).optional(),
          state: z.string().optional().describe('State abbreviation (e.g. "CA") or "Nationwide"'),
          donationIdentifiers: donationIdentifiersSchema.optional(),
          ballotpediaUrl: z
            .string()
            .url()
            .optional()
            .describe(
              "The entity's Ballotpedia page URL (e.g. https://ballotpedia.org/Jane_Doe), if known. Once set, the nightly refresh cron automatically scrapes it to fill in the entity's bio, office, and headshot - so providing this now saves a manual admin step later.",
            ),
          reasoning: z.string().min(1).describe("Why this entity needs to be created (no existing match found)"),
        },
      },
      async ({ name, type, description, party, state, donationIdentifiers, ballotpediaUrl, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.CREATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          const apiKeyName = extra.authInfo!.extra!.apiKeyName as string
          await enforceCiRateLimit(apiKeyId, "create_entity")

          const existing = await prisma.ciEntity.findUnique({ where: { name } })
          if (existing) {
            throw new CiApiError(
              `An entity named "${name}" already exists (id: ${existing.id}). Use list_entities to find it instead of creating a duplicate.`,
              409,
            )
          }

          const result = await createEntity(
            name,
            type,
            description,
            party,
            state,
            donationIdentifiers as DonationIdentifiers | undefined,
            ballotpediaUrl,
          )

          if (!result.success || !result.entity) {
            throw new CiApiError(result.error || "Failed to create entity", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "create_entity",
            reasoning,
            targetType: "entity",
            entityId: result.entity.id,
            afterState: { name, type, description, party, state, donationIdentifiers, ballotpediaUrl },
          })

          sendCiEntityCreatedByApiNotification({
            entityId: result.entity.id,
            entityName: name,
            entityType: type,
            party,
            state,
            reasoning,
            apiKeyName,
            createdAt: new Date(),
          }).catch((err) => console.error("[v0] Failed to send CI entity creation alert email:", err))

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId: result.entity.id, name }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 5: update_entity_donation_identifiers ─────────────────────────
    server.registerTool(
      "update_entity_donation_identifiers",
      {
        title: "Update Entity Donation Identifiers",
        description:
          'Merges new WinRed/ActBlue/Anedot/etc. slugs into an existing entity\'s donationIdentifiers. Only this field is editable through this tool - name, party, state, bio, and image stay off-limits. New values are merged/de-duped with existing ones, never overwritten. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          donationIdentifiers: donationIdentifiersSchema,
          reasoning: z.string().min(1).describe("Why these identifiers belong to this entity"),
        },
      },
      async ({ entityId, donationIdentifiers, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_identifiers")

          const result = await mergeEntityDonationIdentifiers(entityId, donationIdentifiers as DonationIdentifiers)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_identifiers",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: result.before,
            afterState: result.after,
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, donationIdentifiers: result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 12: update_entity_type ────────────────────────────────────────
    server.registerTool(
      "update_entity_type",
      {
        title: "Update Entity Type",
        description:
          'Changes an existing entity\'s type (e.g. "organization" -> "state_party", "pac", "media" or "retail") to fix a miscategorization. Only this field is editable through this tool - name, party, state, donationIdentifiers, bio, and image stay off-limits. Use list_entities first to confirm the entityId and current type. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          type: z.enum(["politician", "pac", "organization", "nonprofit", "state_party", "media", "retail"]),
          reasoning: z.string().min(1).describe("Why this entity's type is being corrected"),
        },
      },
      async ({ entityId, type, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_type")

          const result = await updateEntityType(entityId, type)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity type", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_type",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: { type: result.before },
            afterState: { type: result.after },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, type: result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 13: delete_entity ──────────────────────────────────────────��────
    // NOTE: this tool was documented in the header comment above and
    // deleteEntity() was already imported from lib/ci-entity-utils, but the
    // actual server.registerTool() call was never added - meaning the tool
    // never existed on the MCP surface at all, regardless of the caller's
    // scopes. That's the real cause of Grok's "still can't delete" reports;
    // it wasn't a bad/stale API key or a missing ci:delete_entity scope
    // (the "Grok" key already has it - see AutomationSetting/ApiKey rows).
    server.registerTool(
      "delete_entity",
      {
        title: "Delete Entity",
        description:
          'Permanently deletes a CiEntity created by mistake (exact duplicate, or the wrong org entirely) - unassigns any campaigns/SMS pointed at it (sets their entityId back to null, does not delete the messages themselves) and removes its sender/CTA mappings first, then deletes the entity row. This cannot be undone through this tool. Use list_entities first to confirm the entityId and that it has few/no assigned messages before deleting. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string().describe("The CiEntity id to delete"),
          reasoning: z.string().min(1).describe("Why this entity is being deleted (e.g. exact duplicate of entity X)"),
        },
      },
      async ({ entityId, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DELETE_ENTITY)
          await assertAutomationEnabled()

          const entity = await prisma.ciEntity.findUnique({ where: { id: entityId } })
          if (!entity) {
            throw new CiApiError(`Entity ${entityId} not found`, 404)
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "delete_entity")

          const result = await deleteEntity(entityId)
          if (!result.success) {
            throw new CiApiError(result.error || "Failed to delete entity", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "delete_entity",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: { name: entity.name, type: entity.type, party: entity.party, state: entity.state },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, deletedName: entity.name }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 19: update_entity_name ──────���─────────────��────────────────────
    server.registerTool(
      "update_entity_name",
      {
        title: "Update Entity Name",
        description:
          'Fixes an existing entity\'s display name (e.g. a misspelling like "Kristen Gillibrand" -> "Kirsten Gillibrand"). Only this field is editable through this tool - type, party, state, donationIdentifiers, bio, and image stay off-limits. Use list_entities first to confirm the entityId and current name. Fails if another entity already has the target name. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          name: z.string().min(1).describe("The corrected display name"),
          reasoning: z.string().min(1).describe("Why this entity's name is being corrected"),
        },
      },
      async ({ entityId, name, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_name")

          const result = await updateEntityName(entityId, name)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity name", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_name",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: { name: result.before },
            afterState: { name: result.after },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, name: result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 20: update_entity_party ─────────────────────────────────────────
    server.registerTool(
      "update_entity_party",
      {
        title: "Update Entity Party",
        description:
          'Fixes an existing entity\'s party affiliation (e.g. missing/null -> "democrat", or correcting a wrong value). Only this field is editable through this tool - name, type, state, donationIdentifiers, bio, and image stay off-limits. Use list_entities first to confirm the entityId and current party. Pass null to clear the party (e.g. a nonpartisan org). Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          party: z.enum(["republican", "democrat", "independent"]).nullable().describe("New party, or null to clear"),
          reasoning: z.string().min(1).describe("Why this entity's party is being corrected"),
        },
      },
      async ({ entityId, party, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_party")

          const result = await updateEntityParty(entityId, party)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity party", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_party",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: { party: result.before },
            afterState: { party: result.after },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, party: result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 21: update_entity_state ─────────────────────────────────────────
    server.registerTool(
      "update_entity_state",
      {
        title: "Update Entity State",
        description:
          'Fixes an existing entity\'s state (e.g. missing/null -> "NY", or correcting a wrong value). Only this field is editable through this tool - name, type, party, donationIdentifiers, bio, and image stay off-limits. Use list_entities first to confirm the entityId and current state. Pass null to clear the state (e.g. a national committee). Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          state: z
            .string()
            .nullable()
            .describe('Two-letter state code (e.g. "NY"), "Nationwide", or null to clear'),
          reasoning: z.string().min(1).describe("Why this entity's state is being corrected"),
        },
      },
      async ({ entityId, state, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_state")

          const result = await updateEntityState(entityId, state)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity state", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_state",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: { state: result.before },
            afterState: { state: result.after },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, state: result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 24: update_entity_image ─────────────────────────────────────────
    server.registerTool(
      "update_entity_image",
      {
        title: "Update Entity Profile Image",
        description:
          'Sets the profile picture for an existing entity: a headshot for a politician, or a logo for a brand, PAC or organization (e.g. when it is missing, or the scraper picked a wrong/broken one). Pass a direct link to the image file (jpg, png, gif or webp, max 5 MB) - NOT a web page. The image is downloaded and re-hosted on our own storage, so the source link may be anywhere public. The image is marked "manual" so the nightly Ballotpedia refresh never overwrites it. Only this field is editable through this tool - name, type, party, state, donationIdentifiers, bio, and ballotpediaUrl stay off-limits. Use list_entities first to confirm the entityId. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string(),
          imageUrl: z
            .string()
            .url()
            .describe("Direct public URL of the profile image file (headshot or logo): jpg/png/gif/webp, max 5 MB, not an HTML page or SVG"),
          reasoning: z.string().min(1).describe("Why this entity's profile image is being set/corrected, and where the image came from"),
        },
      },
      async ({ entityId, imageUrl, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.UPDATE_ENTITY)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_entity_image")

          const result = await updateEntityImage(entityId, imageUrl)

          if (!result.success) {
            throw new CiApiError(result.error || "Failed to update entity image", result.status)
          }

          await logCiApiAction({
            apiKeyId,
            action: "update_entity_image",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: result.before,
            afterState: result.after,
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ success: true, entityId, ...result.after }, null, 2),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 25: create_digest_article ───────────────────────────────────────
    server.registerTool(
      "create_digest_article",
      {
        title: "Create Digest Article",
        description:
          'Writes up and publishes a CI news article (e.g. the Mon/Wed/Fri digest write-up) as a live DigestArticle. "body" is sanitized HTML - internal links pass through, external links get target="_blank" rel="noopener noreferrer", javascript:/data:/vbscript: hrefs are stripped. Provide either "imageBase64" (uploaded to Blob storage) or an existing "imageUrl" - not both. The slug is auto-generated from the title (or the optional "slug" hint) and de-duplicated. Requires a "reasoning" string. Published immediately (or at "publishedAt" if given) - there is no draft/review step, so do not call this until the article is ready to go live.',
        inputSchema: {
          title: z.string().min(1),
          summary: z.string().optional().describe("Short teaser/summary shown in article lists"),
          body: z.string().min(1).describe("Full article HTML"),
          imageBase64: z.string().optional().describe("data: URL or raw base64 image data to upload as the article's hero image"),
          imageUrl: z.string().url().optional().describe("Existing hosted image URL to use instead of uploading"),
          imageFilename: z.string().optional(),
          sources: z.array(z.string()).optional().describe("Source links cited in the article"),
          tags: z.array(z.string()).optional(),
          publishedAt: z.string().optional().describe("ISO date to backdate/schedule publishedAt; defaults to now"),
          slug: z.string().optional().describe("Optional slug hint; defaults to a slugified title"),
          reasoning: z.string().min(1).describe("Why this article is being published now"),
        },
      },
      async ({ title, summary, body, imageBase64, imageUrl, imageFilename, sources, tags, publishedAt, slug, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "create_digest_article")

          const article = await createDigestArticle({
            title,
            summary,
            body,
            imageBase64,
            imageUrl,
            imageFilename,
            sources,
            tags,
            publishedAt,
            slug,
            createdBy: "grok",
          })

          await logCiApiAction({
            apiKeyId,
            action: "create_digest_article",
            reasoning,
            targetType: "digest_article",
            afterState: article,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...article }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 26: create_news_article ─────────────────────────────────────────
    server.registerTool(
      "create_news_article",
      {
        title: "Create News Article",
        description:
          'Writes up and publishes a standalone article to the public /news route as a live Announcement. "body" is sanitized HTML - internal links pass through, external links get target="_blank" rel="noopener noreferrer", javascript:/data:/vbscript: hrefs are stripped. Provide either "imageBase64" (uploaded to Blob storage) or an existing "imageUrl" - not both. The slug is auto-generated from the title (or the optional "slug" hint) and de-duplicated. Requires a "reasoning" string. Published immediately (or at "publishedAt" if given) - there is no draft/review step, so do not call this until the article is ready to go live. Separate from create_digest_article, which publishes to /digest instead.',
        inputSchema: {
          title: z.string().min(1),
          body: z.string().min(1).describe("Full article HTML"),
          imageBase64: z.string().optional().describe("data: URL or raw base64 image data to upload as the article's hero image"),
          imageUrl: z.string().url().optional().describe("Existing hosted image URL to use instead of uploading"),
          imageFilename: z.string().optional(),
          publishedAt: z.string().optional().describe("ISO date to backdate/schedule publishedAt; defaults to now"),
          slug: z.string().optional().describe("Optional slug hint; defaults to a slugified title"),
          reasoning: z.string().min(1).describe("Why this article is being published now"),
        },
      },
      async ({ title, body, imageBase64, imageUrl, imageFilename, publishedAt, slug, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "create_news_article")

          const article = await createNewsArticle({
            title,
            body,
            imageBase64,
            imageUrl,
            imageFilename,
            publishedAt,
            slug,
            createdBy: "grok",
          })

          await logCiApiAction({
            apiKeyId,
            action: "create_news_article",
            reasoning,
            targetType: "news_article",
            afterState: article,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...article }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 27: update_news_article ─────────────────────────────────────────
    server.registerTool(
      "update_news_article",
      {
        title: "Update News Article",
        description:
          'Edits an already-published /news article in place - the same full edit capability the human admin has (title, body HTML, hero image, publishedAt), just automated. Same "body" HTML sanitization rules as create_news_article apply when body is provided. Only pass the fields you want to change; omitted fields are left as-is. Provide either "imageBase64" or "imageUrl" to replace the hero image (the old Blob image is deleted automatically), or pass imageUrl: "" to remove it. Requires a "reasoning" string.',
        inputSchema: {
          id: z.string().describe("The Announcement id to update (from create_news_article's result, or the admin UI)"),
          title: z.string().min(1).optional(),
          body: z.string().min(1).optional().describe("Full replacement article HTML"),
          imageBase64: z.string().optional().describe("data: URL or raw base64 image data to upload as the new hero image"),
          imageUrl: z.string().optional().describe('New hosted image URL, or "" to remove the current image'),
          imageFilename: z.string().optional(),
          publishedAt: z.string().optional().describe("ISO date to reschedule publishedAt"),
          reasoning: z.string().min(1).describe("Why this article is being edited"),
        },
      },
      async ({ id, title, body, imageBase64, imageUrl, imageFilename, publishedAt, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_news_article")

          const before = await prisma.announcement.findUnique({ where: { id } })
          if (!before) {
            throw new CiApiError(`News article ${id} not found`, 404)
          }

          const article = await updateNewsArticle({
            id,
            title,
            body,
            imageBase64,
            imageUrl,
            imageFilename,
            publishedAt,
          })

          await logCiApiAction({
            apiKeyId,
            action: "update_news_article",
            reasoning,
            targetType: "news_article",
            targetIds: [id],
            beforeState: { title: before.title, body: before.body, imageUrl: before.imageUrl, publishedAt: before.publishedAt },
            afterState: article,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...article }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 28: delete_news_article ─────────────────────────────────────────
    server.registerTool(
      "delete_news_article",
      {
        title: "Delete News Article",
        description:
          "Permanently removes a published /news article and its hero image (if any) from Blob storage - the same action as the delete button in the admin UI. This is a hard delete with no undo, unlike delete_messages. Requires a \"reasoning\" string.",
        inputSchema: {
          id: z.string().describe("The Announcement id to delete"),
          reasoning: z.string().min(1).describe("Why this article is being removed"),
        },
      },
      async ({ id, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "delete_news_article")

          const before = await prisma.announcement.findUnique({ where: { id } })
          if (!before) {
            throw new CiApiError(`News article ${id} not found`, 404)
          }

          const result = await deleteNewsArticle(id)

          await logCiApiAction({
            apiKeyId,
            action: "delete_news_article",
            reasoning,
            targetType: "news_article",
            targetIds: [id],
            beforeState: { title: before.title, slug: before.slug, imageUrl: before.imageUrl, publishedAt: before.publishedAt },
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...result }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    const CHANGELOG_CATEGORIES = ["feature", "improvement", "fix", "admin"] as const

    // ── Tool 29: list_changelog_entries ────────���─────────────────────────────
    server.registerTool(
      "list_changelog_entries",
      {
        title: "List Changelog Entries",
        description:
          'Read-only list of product changelog entries, newest first - id, title, full description, category, plan, product, publishedAt, createdBy. Use it to see what has already been announced before writing a new entry, or to find an entry id for update_changelog_entry. Filter by "product" ("rip" or "brand"), "category", and/or "search" (case-insensitive substring of the title or description). Defaults to the 20 most recent. Gated by ci:news_write (the same scope as the /news tools).',
        inputSchema: {
          product: z.enum(["rip", "brand"]).optional(),
          category: z.enum(CHANGELOG_CATEGORIES).optional(),
          search: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(100).default(20),
        },
      },
      async ({ product, category, search, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)

          const entries = await prisma.changelog.findMany({
            where: {
              ...(product && { product }),
              ...(category && { category }),
              ...(search && {
                OR: [
                  { title: { contains: search, mode: "insensitive" as const } },
                  { description: { contains: search, mode: "insensitive" as const } },
                ],
              }),
            },
            orderBy: { publishedAt: "desc" },
            take: limit,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ count: entries.length, entries }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 30: create_changelog_entry ──────────────────────────────────────
    server.registerTool(
      "create_changelog_entry",
      {
        title: "Create Changelog Entry",
        description:
          'Publishes a new product changelog entry. "description" is the full write-up (plain text/markdown, written to read well on its own). "category" is one of feature, improvement, fix, admin. "plan" optionally limits who it affects (e.g. "enterprise"); leave it out for an entry that affects everyone. "product" is "rip" (default) or "brand". Published immediately, or at "publishedAt" if given - there is no draft step, so do not call this until the entry is ready to go live. Check list_changelog_entries first to avoid duplicating an existing entry. Requires a "reasoning" string.',
        inputSchema: {
          title: z.string().trim().min(1),
          description: z.string().trim().min(1),
          category: z.enum(CHANGELOG_CATEGORIES),
          plan: z.string().optional().describe("Optional plan this affects, e.g. \"enterprise\"; omit for all users"),
          product: z.enum(["rip", "brand"]).default("rip"),
          publishedAt: z.string().optional().describe("ISO date to backdate/schedule publishedAt; defaults to now"),
          reasoning: z.string().min(1).describe("Why this entry is being published now"),
        },
      },
      async ({ title, description, category, plan, product, publishedAt, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "create_changelog_entry")

          let published = new Date()
          if (publishedAt) {
            published = new Date(publishedAt)
            if (Number.isNaN(published.getTime())) {
              throw new CiApiError("publishedAt must be a valid ISO date", 400)
            }
          }

          const entry = await prisma.changelog.create({
            data: {
              id: `cl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              title,
              description,
              category,
              plan: plan?.trim() || null,
              product,
              publishedAt: published,
              createdBy: "grok",
            },
          })

          await logCiApiAction({
            apiKeyId,
            action: "create_changelog_entry",
            reasoning,
            targetType: "changelog_entry",
            targetIds: [entry.id],
            afterState: entry,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, entry }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 31: update_changelog_entry ──────────────────────────────────────
    server.registerTool(
      "update_changelog_entry",
      {
        title: "Update Changelog Entry",
        description:
          'Edits an existing changelog entry in place (title, description, category, plan, publishedAt). Only pass the fields you want to change; omitted fields are left as-is. Pass plan: "" to clear the plan so the entry applies to everyone. Find the id with list_changelog_entries. Requires a "reasoning" string. There is no delete tool; correct a wrong entry by editing it.',
        inputSchema: {
          id: z.string().describe("The changelog entry id to update (from list_changelog_entries)"),
          title: z.string().trim().min(1).optional(),
          description: z.string().trim().min(1).optional(),
          category: z.enum(CHANGELOG_CATEGORIES).optional(),
          plan: z.string().optional().describe('New plan, or "" to clear it'),
          publishedAt: z.string().optional().describe("ISO date to reschedule publishedAt"),
          reasoning: z.string().min(1).describe("Why this entry is being edited"),
        },
      },
      async ({ id, title, description, category, plan, publishedAt, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.NEWS_WRITE)
          await assertAutomationEnabled()

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "update_changelog_entry")

          if (
            title === undefined &&
            description === undefined &&
            category === undefined &&
            plan === undefined &&
            publishedAt === undefined
          ) {
            throw new CiApiError("Provide at least one field to change", 400)
          }

          const before = await prisma.changelog.findUnique({ where: { id } })
          if (!before) {
            throw new CiApiError(`Changelog entry ${id} not found`, 404)
          }

          let published: Date | undefined
          if (publishedAt !== undefined) {
            published = new Date(publishedAt)
            if (Number.isNaN(published.getTime())) {
              throw new CiApiError("publishedAt must be a valid ISO date", 400)
            }
          }

          const entry = await prisma.changelog.update({
            where: { id },
            data: {
              ...(title !== undefined && { title }),
              ...(description !== undefined && { description }),
              ...(category !== undefined && { category }),
              ...(plan !== undefined && { plan: plan.trim() || null }),
              ...(published !== undefined && { publishedAt: published }),
            },
          })

          await logCiApiAction({
            apiKeyId,
            action: "update_changelog_entry",
            reasoning,
            targetType: "changelog_entry",
            targetIds: [id],
            beforeState: before,
            afterState: entry,
          })

          return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, entry }, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 6: list_delete_eligible_messages ────────────────────────────────
    server.registerTool(
      "list_delete_eligible_messages",
      {
        title: "List Delete-Eligible Messages",
        description:
          'Scans unassigned email/SMS messages against the SOP\'s "always delete" rules and returns only the ones that match, each with the specific reason(s) it matched (bad sender, no real CTA, dead t.ly/redirect link, or older than 1 day). Read-only - use this to preview exactly what delete_messages would remove before calling it.',
        inputSchema: {},
      },
      async (_args, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)
          const results = await getSopDeleteEligibleMessages()
          return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 7: delete_messages ──────���──────��────────────────────────────────
    server.registerTool(
      "delete_messages",
      {
        title: "Delete Messages",
        description: `Soft-deletes a batch of unassigned email and/or SMS message IDs per the SOP's "always delete" rules (bad sender/domain, 0 real CTAs, dead t.ly/redirect link, or >1 day old). Requires a "reasoning" string explaining which rule(s) matched - stored in the audit log. Never hard-deletes (an admin can undo from the Automation API activity log), and never touches messages already assigned to an entity. Max ${CI_API_LIMITS.MAX_BATCH_SIZE} message IDs per call. Use list_delete_eligible_messages first to confirm what you're about to delete.`,
        inputSchema: {
          campaignIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
          smsIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
          reasoning: z.string().min(1).describe("Which SOP delete rule(s) this batch matched"),
        },
      },
      async ({ campaignIds, smsIds, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DELETE)
          await assertAutomationEnabled()

          const totalCount = campaignIds.length + smsIds.length
          if (totalCount === 0) {
            throw new CiApiError("At least one campaignId or smsId is required", 400)
          }
          if (totalCount > CI_API_LIMITS.MAX_BATCH_SIZE) {
            throw new CiApiError(`Batch size exceeds the max of ${CI_API_LIMITS.MAX_BATCH_SIZE} messages`, 400)
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "delete_messages")

          const result = await softDeleteMessages(campaignIds, smsIds, `api_claude:${apiKeyId}`)

          await logCiApiAction({
            apiKeyId,
            action: "delete_messages",
            reasoning,
            targetType: campaignIds.length > 0 && smsIds.length > 0 ? undefined : campaignIds.length > 0 ? "campaign" : "sms",
            targetIds: [...campaignIds, ...smsIds],
            afterState: { campaignIds, smsIds },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: true,
                    deletedEmailCount: result.deletedCampaignCount,
                    deletedSmsCount: result.deletedSmsCount,
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 8: categorize_messages ─────────────────────────────────────────
    server.registerTool(
      "categorize_messages",
      {
        title: "Categorize Messages",
        description:
          'Same logic as the "Categorize" button in the admin UI: attempts to auto-assign each message by matching its CTA links against donation-platform identifiers (WinRed/ActBlue/Anedot/PSQ/Revv) or a known CTA root-domain mapping already saved on an entity - for when the sender email domain or phone number alone can\'t identify the entity, but the donation URL on the message can. Conservative by design: only assigns on an exact identifier/domain match already on file, never a guess, and never touches an already-assigned message. No "reasoning" needed since the match is deterministic - each result reports which method matched (auto_winred, auto_actblue, auto_cta_domain, etc.) or why it was skipped. Use list_unassigned_messages first to get IDs, then call this before falling back to assign_messages_to_entity for anything left unmatched.',
        inputSchema: {
          campaignIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
          smsIds: z.array(z.string()).max(CI_API_LIMITS.MAX_BATCH_SIZE).default([]),
        },
      },
      async ({ campaignIds, smsIds }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.ASSIGN)
          await assertAutomationEnabled()

          const totalCount = campaignIds.length + smsIds.length
          if (totalCount === 0) {
            throw new CiApiError("At least one campaignId or smsId is required", 400)
          }
          if (totalCount > CI_API_LIMITS.MAX_BATCH_SIZE) {
            throw new CiApiError(`Batch size exceeds the max of ${CI_API_LIMITS.MAX_BATCH_SIZE} messages`, 400)
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "categorize_messages")

          const items = [
            ...campaignIds.map((id) => ({ id, type: "email" as const })),
            ...smsIds.map((id) => ({ id, type: "sms" as const })),
          ]
          const results = await categorizeMessages(items)
          const matched = results.filter((r) => r.success)

          if (matched.length > 0) {
            await logCiApiAction({
              apiKeyId,
              action: "categorize_messages",
              reasoning: "Auto-matched via donation platform identifiers / CTA domain (deterministic, no entity guessing)",
              targetType: undefined,
              targetIds: matched.map((m) => m.id),
              afterState: { results: matched },
            })
          }

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { matchedCount: matched.length, totalCount: results.length, results },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 9: list_entity_mappings ─────────────────────────────────────────
    server.registerTool(
      "list_entity_mappings",
      {
        title: "List Entity Mappings",
        description:
          "Lists the sender email/domain/phone and CTA-domain mappings already saved on an entity - the same mappings shown in the admin UI's \"Email & SMS Mappings\" panel. These are what assign_messages_to_entity is really keying off of when a match is obvious, and what categorize_messages matches against for auto-assignment. Use this before add_entity_mapping to confirm a mapping doesn't already exist, or before remove_entity_mapping to get the exact mappingId to remove.",
        inputSchema: {
          entityId: z.string().describe("The CiEntity id to list mappings for"),
        },
      },
      async ({ entityId }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.READ)

          const entity = await prisma.ciEntity.findUnique({ where: { id: entityId } })
          if (!entity) {
            throw new CiApiError(`Entity ${entityId} not found`, 404)
          }

          const mappings = await getEntityMappings(entityId)
          const results = mappings.map((m) => ({
            id: m.id,
            senderEmail: m.senderEmail,
            senderDomain: m.senderDomain,
            senderPhone: m.senderPhone,
            ctaDomain: m.ctaDomain,
            createdAt: m.createdAt,
          }))

          return {
            content: [
              { type: "text" as const, text: JSON.stringify({ entityId, entityName: entity.name, mappings: results }, null, 2) },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 10: add_entity_mapping ──────────────────────────────────────────
    server.registerTool(
      "add_entity_mapping",
      {
        title: "Add Entity Mapping",
        description:
          'Adds one sender email, sender domain, SMS short code/phone number, or CTA link/domain to an entity, exactly like the "+" buttons in the admin UI\'s "Email & SMS Mappings" panel. Any future email/SMS from this sender (or with a CTA link on this domain) will then be eligible for auto-assignment to this entity via categorize_messages, or recognized as an obvious match for assign_messages_to_entity. The value is auto-classified: all-digits -> phone/short code, contains "@" -> sender email, contains "://" -> CTA domain (root domain + path extracted from the URL), otherwise -> sender domain. Rejects shared email platforms (e.g. substack.com, mailchimp.com) as a bare domain since that would misassign every other sender on that platform - use the full sender email address instead. Requires a "reasoning" string.',
        inputSchema: {
          entityId: z.string().describe("The CiEntity id to add this mapping to"),
          value: z
            .string()
            .min(1)
            .describe(
              'The email (e.g. "info@example.com"), domain (e.g. "example.com"), phone/short code (e.g. "55404"), or CTA URL (e.g. "https://go.example.com/donate") to map',
            ),
          reasoning: z.string().min(1).describe("Why this sender/domain/phone/CTA link belongs to this entity"),
        },
      },
      async ({ entityId, value, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.MANAGE_MAPPINGS)
          await assertAutomationEnabled()

          const entity = await prisma.ciEntity.findUnique({ where: { id: entityId } })
          if (!entity) {
            throw new CiApiError(`Entity ${entityId} not found`, 404)
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "add_entity_mapping")

          const result = await addEntityMapping(entityId, value)
          if (!result.success || !result.mapping) {
            throw new CiApiError(result.error || "Failed to add mapping", 400)
          }

          await logCiApiAction({
            apiKeyId,
            action: "add_entity_mapping",
            reasoning,
            targetType: "entity",
            entityId,
            afterState: {
              mappingId: result.mapping.id,
              senderEmail: result.mapping.senderEmail,
              senderDomain: result.mapping.senderDomain,
              senderPhone: result.mapping.senderPhone,
              ctaDomain: result.mapping.ctaDomain,
            },
          })

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    success: true,
                    entityId,
                    entityName: entity.name,
                    mapping: {
                      id: result.mapping.id,
                      senderEmail: result.mapping.senderEmail,
                      senderDomain: result.mapping.senderDomain,
                      senderPhone: result.mapping.senderPhone,
                      ctaDomain: result.mapping.ctaDomain,
                    },
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 11: remove_entity_mapping ───────────────────────────────────────
    server.registerTool(
      "remove_entity_mapping",
      {
        title: "Remove Entity Mapping",
        description:
          "Removes one sender email/domain/phone or CTA-domain mapping from an entity, exactly like the trash icon next to a mapping row in the admin UI. Use list_entity_mappings first to get the exact mappingId - this tool refuses to delete a mapping that doesn't belong to the entityId you pass, as a safety check against acting on the wrong entity. Requires a \"reasoning\" string.",
        inputSchema: {
          entityId: z.string().describe("The CiEntity id this mapping is expected to belong to"),
          mappingId: z.string().describe("The mapping id to remove (from list_entity_mappings)"),
          reasoning: z.string().min(1).describe("Why this mapping should be removed (e.g. sender no longer belongs here)"),
        },
      },
      async ({ entityId, mappingId, reasoning }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.MANAGE_MAPPINGS)
          await assertAutomationEnabled()

          const existing = await prisma.ciEntityMapping.findUnique({ where: { id: mappingId } })
          if (!existing) {
            throw new CiApiError(`Mapping ${mappingId} not found`, 404)
          }
          if (existing.entityId !== entityId) {
            throw new CiApiError(
              `Mapping ${mappingId} belongs to entity ${existing.entityId}, not ${entityId}. Refusing to remove - re-check with list_entity_mappings.`,
              400,
            )
          }

          const apiKeyId = extra.authInfo!.extra!.apiKeyId as string
          await enforceCiRateLimit(apiKeyId, "remove_entity_mapping")

          const result = await deleteEntityMapping(mappingId)
          if (!result.success) {
            throw new CiApiError(result.error || "Failed to remove mapping", 500)
          }

          await logCiApiAction({
            apiKeyId,
            action: "remove_entity_mapping",
            reasoning,
            targetType: "entity",
            entityId,
            beforeState: {
              mappingId: existing.id,
              senderEmail: existing.senderEmail,
              senderDomain: existing.senderDomain,
              senderPhone: existing.senderPhone,
              ctaDomain: existing.ctaDomain,
            },
          })

          return {
            content: [{ type: "text" as const, text: JSON.stringify({ success: true, entityId, mappingId }, null, 2) }],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Digest window helper ────────────────────────────────────────────────
    // Shared by tools 14-18. Defaults to the last 72 hours (covers the
    // longest Mon/Wed/Fri -> Fri/Mon gap) when no explicit window is passed.
    function resolveDigestWindow(fromDate?: string, toDate?: string) {
      const to = toDate ? new Date(toDate) : new Date()
      const from = fromDate ? new Date(fromDate) : new Date(to.getTime() - 72 * 60 * 60 * 1000)
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
        throw new CiApiError("fromDate/toDate must be valid ISO date strings", 400)
      }
      return { from, to }
    }

    const digestDateInputs = {
      fromDate: z.string().optional().describe("ISO date/time; window start. Defaults to 72 hours before toDate."),
      toDate: z.string().optional().describe("ISO date/time; window end. Defaults to now."),
    }

    // ── Tool 14: get_digest_inbox_pulse ─────���───────────────────────────────
    server.registerTool(
      "get_digest_inbox_pulse",
      {
        title: "Get Digest Inbox Pulse",
        description:
          "Read-only, global (all clients combined) volume and email/SMS mix over a date window, for the Mon/Wed/Fri CI digest's opening \"inbox pulse\" section. Returns total email count, total SMS count, and the email/SMS split as percentages. Defaults to the last 72 hours if no fromDate/toDate given.",
        inputSchema: digestDateInputs,
      },
      async ({ fromDate, toDate }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_READ)
          const { from, to } = resolveDigestWindow(fromDate, toDate)

          const [emailCount, smsCount] = await Promise.all([
            prisma.competitiveInsightCampaign.count({
              where: { isDeleted: false, dateReceived: { gte: from, lte: to } },
            }),
            prisma.smsQueue.count({
              where: { isDeleted: false, createdAt: { gte: from, lte: to } },
            }),
          ])

          const total = emailCount + smsCount

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    windowStart: from.toISOString(),
                    windowEnd: to.toISOString(),
                    totalEmails: emailCount,
                    totalSms: smsCount,
                    totalVolume: total,
                    emailPct: total > 0 ? Math.round((emailCount / total) * 1000) / 10 : 0,
                    smsPct: total > 0 ? Math.round((smsCount / total) * 1000) / 10 : 0,
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 15: get_digest_loudest_senders ─────���───────────────────────────
    server.registerTool(
      "get_digest_loudest_senders",
      {
        title: "Get Digest Loudest Senders",
        description:
          "Read-only, global (all clients combined) leaderboard of the entities that sent the most email + SMS in a date window, for the digest's \"loudest senders\" section. Each result includes a directory link (/directory/<slug>) so the write-up can cite/verify the entity. Defaults to the last 72 hours and top 10 if not specified. Set party to \"republican\" or \"democrat\" to filter (omit for both).",
        inputSchema: {
          ...digestDateInputs,
          limit: z.number().int().min(1).max(50).default(10),
          party: z.enum(["republican", "democrat"]).optional().describe("Filter to one party; omit for all entities"),
        },
      },
      async ({ fromDate, toDate, limit, party }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_READ)
          const { from, to } = resolveDigestWindow(fromDate, toDate)

          const [campaignCounts, smsCounts] = await Promise.all([
            prisma.competitiveInsightCampaign.groupBy({
              by: ["entityId"],
              where: { isDeleted: false, dateReceived: { gte: from, lte: to }, entityId: { not: null } },
              _count: { _all: true },
            }),
            prisma.smsQueue.groupBy({
              by: ["entityId"],
              where: { isDeleted: false, createdAt: { gte: from, lte: to }, entityId: { not: null } },
              _count: { _all: true },
            }),
          ])

          const byEntity = new Map<string, { emailCount: number; smsCount: number }>()
          for (const row of campaignCounts) {
            if (!row.entityId) continue
            byEntity.set(row.entityId, { emailCount: row._count._all, smsCount: 0 })
          }
          for (const row of smsCounts) {
            if (!row.entityId) continue
            const existing = byEntity.get(row.entityId) || { emailCount: 0, smsCount: 0 }
            existing.smsCount = row._count._all
            byEntity.set(row.entityId, existing)
          }

          const entityIds = Array.from(byEntity.keys())
          const entities = await prisma.ciEntity.findMany({
            where: { id: { in: entityIds }, ...(party ? { party } : {}) },
            select: { id: true, name: true, type: true, party: true, state: true },
          })

          const results = entities
            .map((e: { id: string; name: string; type: string; party: string | null; state: string | null }) => {
              const counts = byEntity.get(e.id)!
              return {
                entityId: e.id,
                entityName: e.name,
                type: e.type,
                party: e.party,
                state: e.state,
                emailCount: counts.emailCount,
                smsCount: counts.smsCount,
                totalVolume: counts.emailCount + counts.smsCount,
                directoryUrl: `/directory/${nameToSlug(e.name)}`,
              }
            })
            .sort((a: { totalVolume: number }, b: { totalVolume: number }) => b.totalVolume - a.totalVolume)
            .slice(0, limit)

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { windowStart: from.toISOString(), windowEnd: to.toISOString(), senders: results },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 16: get_digest_repeating_content ───────────────────────────────
    server.registerTool(
      "get_digest_repeating_content",
      {
        title: "Get Digest Repeating Content",
        description:
          "Read-only, global (all clients combined) list of the most-repeated email subject lines and SMS copy in a date window, for the digest's \"what's repeating\" section. Subjects are the already-sanitized subject field (merge tags like {{first_name}} are replaced with a placeholder, never raw). Only returns items sent 2+ times. Defaults to the last 72 hours and top 10 each.",
        inputSchema: {
          ...digestDateInputs,
          limit: z.number().int().min(1).max(25).default(10),
        },
      },
      async ({ fromDate, toDate, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_READ)
          const { from, to } = resolveDigestWindow(fromDate, toDate)

          const [subjectGroups, smsGroups] = await Promise.all([
            prisma.competitiveInsightCampaign.groupBy({
              by: ["subject"],
              where: { isDeleted: false, dateReceived: { gte: from, lte: to } },
              _count: { _all: true },
            }),
            prisma.smsQueue.groupBy({
              by: ["message"],
              where: { isDeleted: false, createdAt: { gte: from, lte: to }, message: { not: null } },
              _count: { _all: true },
            }),
          ])

          const topSubjects = subjectGroups
            .filter((g: { subject: string; _count: { _all: number } }) => g._count._all >= 2 && g.subject)
            .sort(
              (a: { _count: { _all: number } }, b: { _count: { _all: number } }) => b._count._all - a._count._all,
            )
            .slice(0, limit)
            .map((g: { subject: string; _count: { _all: number } }) => ({ subject: g.subject, count: g._count._all }))

          const topSmsCopy = smsGroups
            .filter((g: { message: string | null; _count: { _all: number } }) => g._count._all >= 2 && g.message)
            .sort(
              (a: { _count: { _all: number } }, b: { _count: { _all: number } }) => b._count._all - a._count._all,
            )
            .slice(0, limit)
            .map((g: { message: string | null; _count: { _all: number } }) => ({
              message: g.message,
              count: g._count._all,
            }))

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { windowStart: from.toISOString(), windowEnd: to.toISOString(), topSubjects, topSmsCopy },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 17: get_digest_patterns_and_types ─────��────────────────────────
    server.registerTool(
      "get_digest_patterns_and_types",
      {
        title: "Get Digest Patterns And Types",
        description:
          "Read-only, global (all clients combined) breakdown of subject-line patterns (all-caps, urgency, dollar signs, questions, emoji, etc.) and message types (urgency/deadline, attack, match offer, survey, petition, etc.) in a date window, for the digest's \"patterns and types\" section. Counts come from the same classification already stored on each campaign at ingest. Defaults to the last 72 hours.",
        inputSchema: digestDateInputs,
      },
      async ({ fromDate, toDate }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_READ)
          const { from, to } = resolveDigestWindow(fromDate, toDate)

          const campaigns = await prisma.competitiveInsightCampaign.findMany({
            where: { isDeleted: false, dateReceived: { gte: from, lte: to } },
            select: { subjectPatterns: true, messageTypes: true },
          })

          const patternCounts = new Map<string, number>()
          const typeCounts = new Map<string, number>()
          for (const c of campaigns) {
            for (const p of c.subjectPatterns || []) {
              patternCounts.set(p, (patternCounts.get(p) || 0) + 1)
            }
            for (const t of c.messageTypes || []) {
              typeCounts.set(t, (typeCounts.get(t) || 0) + 1)
            }
          }

          const total = campaigns.length
          const toResult = (map: Map<string, number>, labels: Record<string, { label: string } | string>) =>
            Array.from(map.entries())
              .sort((a, b) => b[1] - a[1])
              .map(([key, count]) => ({
                key,
                label: typeof labels[key] === "string" ? (labels[key] as string) : (labels[key] as { label: string } | undefined)?.label || key,
                count,
                pct: total > 0 ? Math.round((count / total) * 1000) / 10 : 0,
              }))

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    windowStart: from.toISOString(),
                    windowEnd: to.toISOString(),
                    totalEmails: total,
                    subjectPatterns: toResult(patternCounts, SUBJECT_PATTERNS),
                    messageTypes: toResult(typeCounts, MESSAGE_TYPE_LABELS),
                  },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 18: get_digest_dem_footnote ─────────────────────────────────────
    server.registerTool(
      "get_digest_dem_footnote",
      {
        title: "Get Digest Democrat Footnote",
        description:
          "Read-only, global list of the loudest Democrat-side entities in a date window, for the digest's optional thin \"Dem-watch\" footnote. Same shape as get_digest_loudest_senders but pre-filtered to party=democrat. Defaults to the last 72 hours and top 5.",
        inputSchema: {
          ...digestDateInputs,
          limit: z.number().int().min(1).max(25).default(5),
        },
      },
      async ({ fromDate, toDate, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.DIGEST_READ)
          const { from, to } = resolveDigestWindow(fromDate, toDate)

          const [campaignCounts, smsCounts] = await Promise.all([
            prisma.competitiveInsightCampaign.groupBy({
              by: ["entityId"],
              where: { isDeleted: false, dateReceived: { gte: from, lte: to }, entityId: { not: null } },
              _count: { _all: true },
            }),
            prisma.smsQueue.groupBy({
              by: ["entityId"],
              where: { isDeleted: false, createdAt: { gte: from, lte: to }, entityId: { not: null } },
              _count: { _all: true },
            }),
          ])

          const byEntity = new Map<string, { emailCount: number; smsCount: number }>()
          for (const row of campaignCounts) {
            if (!row.entityId) continue
            byEntity.set(row.entityId, { emailCount: row._count._all, smsCount: 0 })
          }
          for (const row of smsCounts) {
            if (!row.entityId) continue
            const existing = byEntity.get(row.entityId) || { emailCount: 0, smsCount: 0 }
            existing.smsCount = row._count._all
            byEntity.set(row.entityId, existing)
          }

          const entityIds = Array.from(byEntity.keys())
          const entities = await prisma.ciEntity.findMany({
            where: { id: { in: entityIds }, party: "democrat" },
            select: { id: true, name: true, type: true, state: true },
          })

          const results = entities
            .map((e: { id: string; name: string; type: string; state: string | null }) => {
              const counts = byEntity.get(e.id)!
              return {
                entityId: e.id,
                entityName: e.name,
                type: e.type,
                state: e.state,
                emailCount: counts.emailCount,
                smsCount: counts.smsCount,
                totalVolume: counts.emailCount + counts.smsCount,
                directoryUrl: `/directory/${nameToSlug(e.name)}`,
              }
            })
            .sort((a: { totalVolume: number }, b: { totalVolume: number }) => b.totalVolume - a.totalVolume)
            .slice(0, limit)

          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  { windowStart: from.toISOString(), windowEnd: to.toISOString(), senders: results },
                  null,
                  2,
                ),
              },
            ],
          }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 22: list_accounts ───────────────────────────────���������──────────
    server.registerTool(
      "list_accounts",
      {
        title: "List Client Accounts",
        description:
          "Lists rip-tool client accounts with their user contacts and Stripe payment status - name, slug, active flag, subscription plan/status, trial state, every user (name, email, role, lastActive) on the account, and live Stripe billing details (amount, currency, billing interval, current period end, cancel-at-period-end, past-due/latest invoice status) when the client has a Stripe subscription. Gated by its own scope (ci:accounts_read), separate from ci:read, since this exposes contact and billing data across every client rather than just CI workflow data.",
        inputSchema: {
          search: z.string().optional().describe("Case-insensitive substring match on client name or slug"),
          limit: z.number().int().min(1).max(200).default(50),
        },
      },
      async ({ search, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.ACCOUNTS_READ)

          const clients = await prisma.client.findMany({
            where: search
              ? {
                  product: "rip",
                  OR: [{ name: { contains: search, mode: "insensitive" } }, { slug: { contains: search, mode: "insensitive" } }],
                }
              : { product: "rip" },
            orderBy: { name: "asc" },
            take: limit,
            select: {
              id: true,
              name: true,
              slug: true,
              active: true,
              subscriptionPlan: true,
              subscriptionStatus: true,
              hasCompetitiveInsights: true,
              cancelAtPeriodEnd: true,
              trialExpiresAt: true,
              subscriptionRenewDate: true,
              createdAt: true,
              stripeCustomerId: true,
              stripeSubscriptionId: true,
              users: {
                select: { id: true, firstName: true, lastName: true, email: true, role: true, lastActive: true },
                orderBy: { createdAt: "asc" },
              },
            },
          })

          const { stripe } = await import("@/lib/stripe")

          const results = await Promise.all(
            clients.map(async (c) => {
              let payment: Record<string, unknown> | null = null

              if (c.stripeSubscriptionId) {
                try {
                  const sub = await stripe.subscriptions.retrieve(c.stripeSubscriptionId, {
                    expand: ["items.data.price", "latest_invoice"],
                  })
                  const item = sub.items.data[0]
                  const latestInvoice = sub.latest_invoice
                  payment = {
                    stripeStatus: sub.status, // "active", "past_due", "canceled", "trialing", etc.
                    amountCents: item?.price?.unit_amount ?? null,
                    currency: item?.price?.currency ?? null,
                    billingInterval: item?.price?.recurring?.interval ?? null,
                    currentPeriodEnd: sub.current_period_end
                      ? new Date(sub.current_period_end * 1000).toISOString()
                      : null,
                    cancelAtPeriodEnd: sub.cancel_at_period_end,
                    latestInvoiceStatus:
                      latestInvoice && typeof latestInvoice === "object" ? latestInvoice.status : null,
                  }
                } catch (err) {
                  console.error("[v0] list_accounts: failed to fetch Stripe subscription for", c.id, err)
                  payment = { error: "Failed to fetch Stripe subscription details" }
                }
              } else if (c.stripeCustomerId) {
                payment = { stripeStatus: "no_active_subscription" }
              }

              return {
                id: c.id,
                name: c.name,
                slug: c.slug,
                active: c.active,
                subscriptionPlan: c.subscriptionPlan,
                subscriptionStatus: c.subscriptionStatus,
                hasCompetitiveInsights: c.hasCompetitiveInsights,
                cancelAtPeriodEnd: c.cancelAtPeriodEnd,
                trialExpiresAt: c.trialExpiresAt,
                subscriptionRenewDate: c.subscriptionRenewDate,
                createdAt: c.createdAt,
                stripeCustomerId: c.stripeCustomerId,
                stripeSubscriptionId: c.stripeSubscriptionId,
                payment,
                users: c.users.map((u) => ({
                  id: u.id,
                  name: [u.firstName, u.lastName].filter(Boolean).join(" ") || null,
                  email: u.email,
                  role: u.role,
                  lastActive: u.lastActive,
                })),
              }
            }),
          )

          return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 23: list_site_visits ───────────────────────────────────────────
    server.registerTool(
      "list_site_visits",
      {
        title: "List Site Visits",
        description:
          "Read-only query of the raw SiteVisit traffic log - every recorded request's IP, path, HTTP method, status code, referer, user agent, geo (country/city), and - if the visitor was authenticated - userId/userEmail. Filter by path (substring), ip (exact), userId, isAuthenticated, and/or a date window; defaults to the most recent visits if no filters given. Gated by its own scope (ci:site_visits_read), separate from ci:read and ci:accounts_read, since this exposes raw per-visitor traffic data across the whole site, including anonymous visitors.",
        inputSchema: {
          path: z.string().optional().describe("Case-insensitive substring match on the visited path"),
          ip: z.string().optional().describe("Exact match on visitor IP address"),
          userId: z.string().optional().describe("Exact match on authenticated userId"),
          isAuthenticated: z.boolean().optional().describe("Filter to only authenticated (true) or only anonymous (false) visits"),
          fromDate: z.string().optional().describe("ISO date/time; window start"),
          toDate: z.string().optional().describe("ISO date/time; window end"),
          limit: z.number().int().min(1).max(200).default(50),
        },
      },
      async ({ path, ip, userId, isAuthenticated, fromDate, toDate, limit }, extra) => {
        try {
          requireCiScope(extra.authInfo?.scopes, CI_SCOPES.SITE_VISITS_READ)

          let createdAt: { gte?: Date; lte?: Date } | undefined
          if (fromDate || toDate) {
            const from = fromDate ? new Date(fromDate) : undefined
            const to = toDate ? new Date(toDate) : undefined
            if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
              throw new CiApiError("fromDate/toDate must be valid ISO date strings", 400)
            }
            createdAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) }
          }

          const visits = await prisma.siteVisit.findMany({
            where: {
              ...(path ? { path: { contains: path, mode: "insensitive" } } : {}),
              ...(ip ? { ip } : {}),
              ...(userId ? { userId } : {}),
              ...(typeof isAuthenticated === "boolean" ? { isAuthenticated } : {}),
              ...(createdAt ? { createdAt } : {}),
            },
            orderBy: { createdAt: "desc" },
            take: limit,
            select: {
              id: true,
              ip: true,
              userAgent: true,
              referer: true,
              path: true,
              method: true,
              statusCode: true,
              userId: true,
              userEmail: true,
              isAuthenticated: true,
              country: true,
              city: true,
              createdAt: true,
            },
          })

          return { content: [{ type: "text" as const, text: JSON.stringify(visits, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 29: search_content ─────────────────────────────────────────────
    server.registerTool(
      "search_content",
      {
        title: "Search Content",
        description:
          "Read-only keyword search across email (sender name, subject, preview, body) and SMS text in the shared RIP inbox, with optional date range, type (email/sms/both) and party (R/D) filters. Use match=\"any\" (default) for OR across keywords or \"all\" for AND. Returns one page of results (id, entity name/slug, party, state, type, received time, subject or SMS text, from address or short code, share link when one exists) plus totals and per-entity counts across ALL matches, so senders can be ranked without paging. Unassigned messages are included unless a party filter is set. Never returns client-private personal-subscription messages or full email bodies.",
        inputSchema: {
          query: z.string().min(1).max(200).describe('Keywords separated by spaces, e.g. "Musk Elon"'),
          match: z.enum(["any", "all"]).default("any").describe("any = message contains at least one keyword; all = contains every keyword"),
          startDate: z.string().optional().describe("ISO date/time; window start (inclusive)"),
          endDate: z.string().optional().describe("ISO date/time; window end (inclusive)"),
          type: z.enum(["email", "sms", "both"]).default("both"),
          party: z.enum(["R", "D"]).optional().describe("R = republican, D = democrat; omit for all"),
          limit: z.number().int().min(1).max(100).default(25),
          page: z.number().int().min(1).max(100).default(1),
          entityLimit: z.number().int().min(1).max(200).default(50).describe("Max entities in the byEntity ranking"),
        },
      },
      async ({ query, match, startDate, endDate, type, party, limit, page, entityLimit }, extra) => {
        try {
          const scopes = extra.authInfo?.scopes ?? []
          const hasAll = scopes.includes("*") || scopes.includes(CI_SCOPES.CONTENT_READ)
          const canEmail = hasAll || scopes.includes("campaigns:read")
          const canSms = hasAll || scopes.includes("sms:read")
          const wantEmail = type === "email" || type === "both"
          const wantSms = type === "sms" || type === "both"
          if ((wantEmail && !canEmail) || (wantSms && !canSms)) {
            throw new CiApiError(
              `This API key does not have the required scope: ${CI_SCOPES.CONTENT_READ} (or campaigns:read for email / sms:read for SMS)`,
              403,
            )
          }

          const result = await searchContent({
            query,
            match,
            startDate,
            endDate,
            type,
            party,
            limit,
            page,
            entityLimit,
            includePlacement: true,
            includeCorporate: true,
          })
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )

    // ── Tool 30: get_inbox_placement ────────────────────────────────────────
    server.registerTool(
      "get_inbox_placement",
      {
        title: "Get Inbox Placement",
        description:
          "Read-only report on where email is landing across the RIP seed inboxes: inbox vs spam (and not delivered). Counts are seed-inbox placements summed across campaigns, so one campaign can count in several inboxes; inboxRatePct = inbox / (inbox + spam + notDelivered). Filter by date range, party (R/D), entity name (substring) or sender email/name (substring), and break results out with groupBy: none (one overall total), entity, sender, sender_domain, party or day. Returns overall totals plus one row per group (campaigns, inbox, spam, notDelivered, rates). Aggregates only - no message bodies. To see placement on individual emails, use search_content, whose email results include a placement block.",
        inputSchema: {
          startDate: z.string().optional().describe("ISO date/time; window start (inclusive)"),
          endDate: z.string().optional().describe("ISO date/time; window end (inclusive)"),
          party: z.enum(["R", "D"]).optional().describe("R = republican, D = democrat; omit for all"),
          entityName: z.string().min(1).max(200).optional().describe("Case-insensitive substring match on entity name"),
          senderContains: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe("Case-insensitive substring match on sender email address or sender name"),
          groupBy: z
            .enum(["none", "entity", "sender", "sender_domain", "party", "day"])
            .default("none")
            .describe("How to break the results out; day is UTC and sorted oldest first, others sorted by volume"),
          limit: z.number().int().min(1).max(200).default(50).describe("Max group rows returned"),
        },
      },
      async ({ startDate, endDate, party, entityName, senderContains, groupBy, limit }, extra) => {
        try {
          const scopes = extra.authInfo?.scopes ?? []
          const allowed =
            scopes.includes("*") || scopes.includes(CI_SCOPES.CONTENT_READ) || scopes.includes("campaigns:read")
          if (!allowed) {
            throw new CiApiError(
              `This API key does not have the required scope: ${CI_SCOPES.CONTENT_READ} (or campaigns:read)`,
              403,
            )
          }

          const result = await getInboxPlacement({
            startDate,
            endDate,
            party,
            entityName,
            senderContains,
            groupBy,
            limit,
          })
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
        } catch (error) {
          return toolError(error)
        }
      },
    )
  },
  {
    serverInfo: { name: "rip-tool-ci-assignment", version: "1.0.0" },
  },
  // This route file lives at a single fixed path (app/api/mcp/ci-assignment/route.ts),
  // not a [transport] catch-all, so the handler must match the streamable HTTP
  // endpoint to this exact pathname rather than deriving "<basePath>/mcp" from it.
  { streamableHttpEndpoint: "/api/mcp/ci-assignment", disableSse: true },
)

const authHandler = withMcpAuth(
  handler,
  async (_req, bearerToken) => {
    const verified = await verifyBearerToken(bearerToken ? `Bearer ${bearerToken}` : null)
    if (!verified) return undefined
    return {
      token: bearerToken || "",
      clientId: verified.id,
      scopes: verified.scopes,
      extra: { apiKeyId: verified.id, apiKeyName: verified.name },
    }
  },
  { required: true },
)

export { authHandler as GET, authHandler as POST, authHandler as DELETE }
