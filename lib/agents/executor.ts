/**
 * lib/agents/executor.ts
 *
 * Reads from ai_queue and executes pending actions.
 * Called every 5 min by /api/cron/agents/tick (and on-demand by seed-ideas, catchup, theme, archive).
 *
 * Concurrency safety: uses FOR UPDATE SKIP LOCKED inside a short transaction
 * to atomically claim rows. Two concurrent workers will never process the
 * same row — each worker skips rows that are already locked by another.
 *
 * ─── Privacy isolation audit log convention ──────────────────────────────────
 * All 4 layers of private-room isolation (see app/actions/ai-mention-actions.ts)
 * log their enforcement decisions to ai_moderation_log with:
 *   moderatorAgentId = 'system'   (NOT a real user — no FK on this column)
 *   verdict          = 'isolated'
 *   target_type      = 'mention'         (Layer 2: server-action override)
 *                    | 'queue_action'    (Layer 4: executor refusal)
 *   reason           human-readable description of the block
 * This creates an audit trail that can be queried via admin dashboard.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { db } from "@/db";
import { aiQueue, aiUsage, aiModerationLog, ideas } from "@/db/schema";
import { and, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { getAgent } from "./personas";
import { callAgent } from "./providers/index";
import { buildPrompt } from "./prompts";
import { stripThinkingTags } from "./response-cleaner";
import { fetchResearch, formatResearchBlock } from "./research";
import type { AIQueue } from "@/db/schema";
import { QUOTA_CONFIG } from "@/lib/config";

// ── Handler imports ─────────────────────────────────────────────────────────
import { upsertUsage, shouldFetchResearch, writeResearchComment, MIN_CONTENT_LENGTH, AI_LAB_ROOM_ID } from "./handlers/shared";
import { executeArchiveDay, executeQualityReviewArchive } from "./handlers/archive";
import { executeRollupWeek, executeRollupMonth } from "./handlers/rollup";
import { executeAILabDebate } from "./handlers/ai-lab-debate";
import { executeMemoryReflection, getRelevantMemories, formatMemoryBlock } from "./handlers/memory";
import {
  writeThemeSelect, writePostIdea, writeComment,
  writeQualityReview,
  writeConductorQuestion,
} from "./handlers/writers";

// ─── Public entry point ───────────────────────────────────────────────

function nextUtcMidnight(): Date {
  const next = new Date();
  next.setUTCHours(24, 0, 0, 0);
  return next;
}

function retryDelayMs(retryCount: number): number {
  return Math.min(30_000 * 2 ** Math.max(retryCount - 1, 0), 15 * 60_000);
}

const STALE_CLAIM_MINUTES = 15;

export async function processQueue(
  limit = 5
): Promise<{ processed: number; failed: number; deferred: number; errors: Array<{ id: string; agentId: string; actionType: string; error: string }> }> {
  // Step 1: Atomically claim pending rows.
  // FOR UPDATE SKIP LOCKED ensures no two concurrent workers process the same row.
  const claimedIds = await db.transaction(async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      SELECT id FROM ai_queue
      WHERE  status       = 'pending'
        AND  scheduled_for <= now()
      ORDER  BY priority ASC, scheduled_for ASC
      LIMIT  ${limit}
      FOR UPDATE SKIP LOCKED
    `);

    const ids = (rows as Array<{ id: string }>).map((r) => r.id);
    if (ids.length === 0) return [];

    // Mark as in_progress while still in the same transaction
    await tx
      .update(aiQueue)
      .set({ status: "in_progress", executedAt: new Date() })
      .where(inArray(aiQueue.id, ids));

    return ids;
  });

  if (claimedIds.length === 0) return { processed: 0, failed: 0, deferred: 0, errors: [] };

  const items = await db
    .select()
    .from(aiQueue)
    .where(inArray(aiQueue.id, claimedIds));

  let processed = 0;
  let failed    = 0;
  let deferred  = 0;
  const errors: Array<{ id: string; agentId: string; actionType: string; error: string }> = [];

  for (const item of items) {
    try {
      const outcome = await executeItem(item);
      if (outcome === "deferred") {
        deferred++;
        continue;
      }
      await db
        .update(aiQueue)
        .set({ status: "completed", executedAt: new Date() })
        .where(eq(aiQueue.id, item.id));
      processed++;
    } catch (err) {
      const message       = err instanceof Error ? err.message : String(err);
      const isRateLimited = message.startsWith("rate_limited");
      const isDeferred    = message.startsWith("quota_deferred");
      if (isDeferred) {
        deferred++;
        continue;
      }

      const newRetryCount = isRateLimited
        ? item.retryCount ?? 0
        : (item.retryCount ?? 0) + 1;
      const isPermanent = !isRateLimited && newRetryCount >= 3;
      const status = isRateLimited
        ? "rate_limited"
        : isPermanent
          ? "failed_permanently"
          : "pending";
      const scheduledFor = isRateLimited
        ? nextUtcMidnight()
        : new Date(Date.now() + retryDelayMs(newRetryCount));

      await db
        .update(aiQueue)
        .set({
          status,
          errorMessage: message,
          executedAt: new Date(),
          scheduledFor,
          retryCount: newRetryCount,
        })
        .where(eq(aiQueue.id, item.id));

      if (isPermanent) {
        console.error(
          `[ai-lab] DEAD LETTER: job ${item.id} (${item.actionType} / ${item.agentId}) failed permanently after ${newRetryCount} attempts. Last error: ${message}`
        );
      }

      errors.push({ id: item.id, agentId: item.agentId, actionType: item.actionType, error: message });
      failed++;
    }
  }

  return { processed, failed, deferred, errors };
}

/**
 * Resets stale and recoverable queue rows before the next processing pass.
 * Recoverable rows are limited to recent failures and rows whose retry time
 * has arrived, so historical dead letters are not replayed in bulk.
 */
export async function resetStuckQueueItems(): Promise<number> {
  const now = new Date();
  const staleThreshold = new Date(now.getTime() - STALE_CLAIM_MINUTES * 60 * 1000);

  const stuckReset = await db
    .update(aiQueue)
    .set({
      status: "pending",
      errorMessage: "reset by catchup — was stuck in_progress",
      scheduledFor: now,
      executedAt: null,
    })
    .where(and(
      eq(aiQueue.status, "in_progress"),
      or(
        and(lt(aiQueue.executedAt, staleThreshold), lt(aiQueue.retryCount, 3)),
        and(isNull(aiQueue.executedAt), lt(aiQueue.scheduledFor, staleThreshold), lt(aiQueue.retryCount, 3))
      ),
    ))
    .returning({ id: aiQueue.id });

  const deferredReset = await db
    .update(aiQueue)
    .set({ status: "pending", errorMessage: null, scheduledFor: now })
    .where(and(
      eq(aiQueue.status, "deferred"),
      lte(aiQueue.scheduledFor, now),
    ))
    .returning({ id: aiQueue.id });

  const rateLimitedReset = await db
    .update(aiQueue)
    .set({ status: "pending", errorMessage: null, scheduledFor: now })
    .where(and(
      eq(aiQueue.status, "rate_limited"),
      lte(aiQueue.scheduledFor, now),
    ))
    .returning({ id: aiQueue.id });

  return stuckReset.length + deferredReset.length + rateLimitedReset.length;
}

// ─── Per-item execution ───────────────────────────────────────────────

/**
 * `archive_day` and `memory_reflect` only see the target day's rows. When the
 * queue is backlogged, they can run seconds BEFORE that day's `post_idea`
 * items (2026-11-02 and 2026-11-19 both lost their archive this way), see an
 * empty day, and complete — with no row and no retry. For the CURRENT UTC day,
 * defer 30 minutes until at least one published Lab idea exists. A past day
 * with no ideas is genuinely empty and the handlers' skip is correct there.
 */
export async function deferUntilDayHasContent(
  item: AIQueue,
  today: string
): Promise<boolean> {
  const date = String((item.promptContext as Record<string, unknown>)?.date ?? today);

  const defer = async (reason: string) => {
    const retryAt = new Date(Date.now() + 30 * 60 * 1000);
    await db.update(aiQueue)
      .set({ status: "deferred", scheduledFor: retryAt, errorMessage: reason })
      .where(eq(aiQueue.id, item.id));
    console.log(`[executor] ${item.actionType}: ${reason} — deferred 30m`);
    return true;
  };

  // 1) Never archive/diarise a day while its content is still in flight.
  // Backlogged queues ran archive_day/memory_reflect BEFORE the day's pending
  // post_idea/comment/debate items: 2026-12-10's archive ran 16s before the
  // first comment (0 quotes), and 2026-12-16's ran with 1 of 4 ideas and no
  // comments. Applies to past days too — a rate-limited comment can still land
  // the next morning.
  const active = await db.execute(sql`
    SELECT 1 FROM ai_queue q
    LEFT JOIN ideas i ON i.id = q.target_idea_id
    WHERE q.status IN ('pending', 'in_progress', 'rate_limited', 'deferred')
      AND q.id <> ${item.id}
      AND (
        (q.action_type = 'post_idea' AND DATE(q.scheduled_for AT TIME ZONE 'UTC') = ${date}::date)
        OR (q.action_type IN ('comment', 'debate_reply', 'ai_lab_debate')
            AND DATE(i.created_at AT TIME ZONE 'UTC') = ${date}::date)
      )
    LIMIT 1
  `);
  if (active.length > 0) {
    return defer(`content_in_flight: waiting for ${date} queue items`);
  }

  // 2) Today with no published idea yet (the ordinary backlog race).
  if (date !== today) return false;

  const [existing] = await db
    .select({ id: ideas.id })
    .from(ideas)
    .where(and(
      eq(ideas.roomId, AI_LAB_ROOM_ID),
      eq(ideas.status, "published"),
      sql`DATE(${ideas.createdAt} AT TIME ZONE 'UTC') = ${date}`
    ))
    .limit(1);
  if (existing) return false;

  return defer(`no_content_yet: ${item.actionType} waiting for ${date} ideas`);
}

async function executeItem(item: AIQueue): Promise<"completed" | "deferred"> {
  const agent = getAgent(item.agentId);
  if (!agent) throw new Error(`Agent not found: ${item.agentId}`);

  // Rate limit check — throw with "rate_limited:" prefix so outer catch
  // can distinguish it from a real failure and set the correct status.
  const today = new Date().toISOString().slice(0, 10);
  {
    const [usage] = await db
      .select()
      .from(aiUsage)
      .where(and(eq(aiUsage.agentId, agent.id), eq(aiUsage.date, today)));

    if (usage && usage.requestCount >= agent.dailyLimit) {
      throw new Error(`rate_limited: ${agent.handle} has reached daily limit (${agent.dailyLimit})`);
    }
  }

  // Quota enforcement: check feature-level daily token budget before any LLM work.
  // Deferred items are retried at the next queue tick, not dead-lettered.
  const featureLabel = "ai_lab";
  const budgetFraction = QUOTA_CONFIG.AI_LAB_BUDGET_FRACTION;
  const dailyCeiling = Math.floor(QUOTA_CONFIG.DAILY_TPD_LIMIT * budgetFraction);

  const [usageRow] = await db
    .select({ total: sql<number>`coalesce(sum(${aiUsage.tokens}), 0)::int` })
    .from(aiUsage)
    .where(and(eq(aiUsage.feature, featureLabel), eq(aiUsage.date, today)));

  if (Number(usageRow?.total ?? 0) >= dailyCeiling) {
    const retryAt = new Date(Date.now() + 15 * 60 * 1000);
    await db.update(aiQueue)
      .set({ status: "deferred", scheduledFor: retryAt, errorMessage: `quota_exceeded: ${featureLabel} daily budget` })
      .where(eq(aiQueue.id, item.id));
    await db.insert(aiModerationLog).values({
      moderatorAgentId: "system",
      targetType:       "quota",
      targetId:         item.id,
      verdict:          "deferred",
      reason:           `Feature ${featureLabel} exceeded daily budget (${dailyCeiling} TPD). Item deferred.`,
      reviewedAt:       new Date(),
    }).catch(() => null);
    console.log(`[executor] quota_exceeded for ${featureLabel} — item ${item.id} deferred`);
    return "deferred";
  }

  // Self-contained handlers — fetch their own data, manage their own LLM calls
  // and usage tracking, then return early, bypassing the generic callAgent path.

  // themeresearch: pure API fetch + cache write. No LLM call, no usage increment.
  if (item.actionType === "themeresearch") {
    const c    = (item.promptContext as { date: string; query: string });
    const date = c.date ?? new Date().toISOString().slice(0, 10);
    const query = c.query ?? "";
    const { citations, source } = await fetchResearch(query, date);
    console.log(`[executor] themeresearch: ${citations.length} citations from ${source}`);
    await db.update(aiQueue).set({ status: "completed" }).where(eq(aiQueue.id, item.id));
    return "completed";
  }

  if (item.actionType === "archive_day") {
    if (await deferUntilDayHasContent(item, today)) return "deferred";
    await executeArchiveDay(agent, item, today);
    return "completed";
  }

  if (item.actionType === "quality_review_archive") {
    await executeQualityReviewArchive(agent, item, today);
    return "completed";
  }

  if (item.actionType === "rollup_week") {
    await executeRollupWeek(agent, item, today);
    return "completed";
  }

  if (item.actionType === "rollup_month") {
    await executeRollupMonth(agent, item, today);
    return "completed";
  }

  // conductor: builds its own prompt inline (writeConductorQuestion) and posts
  // directly — never had a buildPrompt() case, so it must short-circuit here
  // rather than falling into the generic callAgent path below, which throws
  // "No prompt template for action type: conductor" before ever reaching the
  // case "conductor" branch in the writer switch further down.
  if (item.actionType === "conductor") {
    await writeConductorQuestion(agent.id, item);
    return "completed";
  }

  if (item.actionType === "ai_lab_debate") {
    await executeAILabDebate(agent, item, today);
    return "completed";
  }

  if (item.actionType === "memory_reflect") {
    if (await deferUntilDayHasContent(item, today)) return "deferred";
    await executeMemoryReflection(agent, item, today);
    return "completed";
  }

  // Research pre-call for participant and QC actions.
  // Participants: fetches + posts @research publicly, injects into prompt.
  // QC: fetches silently for fact-checking, does NOT post publicly.
  let researchInjection = "";
  if (item.actionType === "quality_review" && agent.role === "quality_checker") {
    const c2       = (item.promptContext as Record<string, unknown>) ?? {};
    const content  = String(c2.content ?? "");
    const qcTitle  = String(c2.ideaTitle ?? c2.idea_title ?? content.slice(0, 60));
    const qcTheme  = String(c2.theme ?? "");
    if (qcTitle) {
      try {
        const decision = await shouldFetchResearch(qcTitle, qcTheme, "quality_review", agent.id);
        if (decision?.needsResearch && decision.query) {
          const result = await fetchResearch(decision.query, today);
          if (result.citations.length >= 2) {
            researchInjection = formatResearchBlock(result.citations, "FACT-CHECK CONTEXT — use this to verify factual claims");
          }
        }
      } catch (e) {
        console.warn("[executor] QC research pre-call error:", (e as Error).message);
      }
    }
  }

  if ((item.actionType === "comment" || item.actionType === "debate_reply") && agent.role === "participant") {
    const c2        = (item.promptContext as Record<string, unknown>) ?? {};
    const ideaTitle = String(c2.ideaTitle ?? c2.idea_title ?? "");
    const theme     = String(c2.theme ?? "");
    if (ideaTitle) {
      try {
        const decision = await shouldFetchResearch(ideaTitle, theme, item.actionType, agent.id);
        if (decision?.needsResearch && decision.query) {
          const date   = today;
          const result = await fetchResearch(decision.query, date);
          if (result.citations.length >= 2 && item.targetIdeaId) {
            await writeResearchComment(item.targetIdeaId, result.citations, ideaTitle);
            researchInjection = formatResearchBlock(result.citations, "CURRENT DATA (@research just posted this)");
            console.log(`[executor] Research injected for ${agent.handle} — ${decision.query}`);
          }
        }
      } catch (e) {
        console.warn("[executor] Research pre-call error:", (e as Error).message);
      }
    }
  }

  // Build prompt and call LLM.
  // jsonMode: true enables response_format: { type: "json_object" } on Groq for
  // models that support it (Llama). Ignored for models that don't (Qwen3, GPT-OSS).
  const JSON_ACTIONS = new Set(["theme_select", "post_idea", "quality_review"]);
  // Memory injection (M1): fetch this agent's relevant past notes for the
  // current context. Best-effort — a retrieval failure must never block
  // the action, and an empty block leaves the prompt unchanged.
  let memoryBlock = "";
  {
    const cMem = (item.promptContext as Record<string, unknown>) ?? {};
    const memQuery = [
      cMem.ideaTitle ?? cMem.idea_title ?? "",
      cMem.theme ?? "",
      cMem.ideaContent ?? cMem.idea_content ?? "",
    ]
      .map(String)
      .join(" ")
      .trim();
    if (memQuery) {
      try {
        const mems = await getRelevantMemories(item.agentId, memQuery, 5);
        memoryBlock = formatMemoryBlock(mems);
      } catch (e) {
        console.warn("[executor] Memory retrieval failed:", (e as Error).message);
      }
    }
  }
  const prompt = buildPrompt(item, researchInjection, memoryBlock);
  const usageOut    = { tokens: 0 };
  const rawResponse = await callAgent(agent, prompt, {
    jsonMode: JSON_ACTIONS.has(item.actionType),
    usageOut,
  });

  // Defense-in-depth: strip thinking tags even though callAgent already does it
  const response = stripThinkingTags(rawResponse);

  if (!response.trim()) {
    throw new Error("Empty response after cleanup");
  }

  // Dispatch to the appropriate writer
  // 'comment' sub-dispatches on prompt_context.kind for mention responses
  const c = (item.promptContext as Record<string, unknown>) ?? {};
  switch (item.actionType) {
    case "theme_select":    await writeThemeSelect(agent.id, item, response, prompt); break;
    case "post_idea":       await writePostIdea(agent.id, item, response, prompt); break;
    case "comment":         await writeComment(agent.id, item, response);     break;
    case "quality_review":  await writeQualityReview(agent.id, item, response); break;
    // conductor, archive_day, and quality_review_archive handled by self-contained early returns above
    default:
      throw new Error(`Unknown action type: ${item.actionType}`);
  }

  // Upsert usage record — increment request_count + tokens for (agent, date)
  await db
    .insert(aiUsage)
    .values({
      agentId:       agent.id,
      date:          today,
      requestCount:  1,
      lastRequestAt: new Date(),
      lastProvider: agent.provider,
      tokens:        usageOut.tokens,
      feature:       "ai_lab",
    })
    .onConflictDoUpdate({
      target: [aiUsage.agentId, aiUsage.date],
      targetWhere: sql`${aiUsage.agentId} IS NOT NULL AND ${aiUsage.date} IS NOT NULL`,
      set: {
        requestCount:  sql`${aiUsage.requestCount} + 1`,
        lastRequestAt: new Date(),
        lastProvider:  agent.provider,
        tokens:        sql`${aiUsage.tokens} + ${usageOut.tokens}`,
        feature:       "ai_lab",
      },
    });
  return "completed";
}
