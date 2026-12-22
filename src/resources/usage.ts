import type { Core } from "../core/core";
import { withSignal } from "./_internal/request";

/**
 * `plans.id` (and `users.me().account_type`) for the Free row. Confirmed by
 * PROTOCOL.md `/me` (`account_type: 0`) and the billing source of truth in
 * unified-db. Do not invent other plan ids in this client — Pro is a higher
 * id; entitlement is `plan.id > PLAN_FREE_ID` with the server authoritative
 * via `plan_required`.
 */
export const PLAN_FREE_ID = 0;

/**
 * Whether `plan` satisfies the Pro cloud-persistence gate. Free is
 * {@link PLAN_FREE_ID} (`0`). Any higher `plans.id` is treated as entitled
 * (this repo's usage fixtures name that paid row `"Pro"` with `id: 2`; the
 * SDK does not hard-code that id). The server is authoritative.
 */
export function isCloudPlan(plan: Pick<UsagePlan, "id">): boolean {
  return Number.isFinite(plan.id) && plan.id > PLAN_FREE_ID;
}

export interface UsagePlan {
  id: number;
  name: string;
  limit: number;
  limit_period_seconds: number;
  monthly_price: number | null;
  annual_price: number | null;
  /**
   * Current subscription term end (ISO), or `null` for Free / no term / a
   * lapsed plan. Already resolved to the effective tier server-side.
   */
  plan_expires_at: string | null;
  /**
   * The instant the term auto-renews — equal to {@link plan_expires_at} while
   * {@link auto_renew} is on, and `null` once the user has cancelled (access
   * then runs out at `plan_expires_at`) or when there is no term.
   */
  renews_at: string | null;
  /** Whether the term extends at its end rather than lapsing to Free. */
  auto_renew: boolean;
}

export interface UsagePeriod {
  input_tokens: number;
  output_tokens: number;
  request_count: number;
  cost: number;
  started_at: string | null;
  resets_at: string;
  days_remaining: number | null;
}

export interface UsageDaily {
  used: number;
  limit: number;
  resets_at: string;
}

export interface UsageCredits {
  /**
   * Persistent prepaid top-up reserve, in USD. Spent automatically once the
   * plan's daily limit is exhausted (a fallback, not part of the limit window).
   * Accrues each subscription period and via rollover of unused daily credits,
   * so unlike the limit window it does not reset. `0` when the user has none.
   */
  balance: number;
}

export interface UsageResponse {
  plan: UsagePlan;
  period: UsagePeriod;
  daily: UsageDaily;
  credits: UsageCredits;
}

export interface GetUsageOptions {
  signal?: AbortSignal;
  /**
   * Aggregation scope. `"app"` (default) returns usage for the calling token's
   * app only. `"account"` returns the user's total across all of their apps —
   * honored only for first-party / own-credential callers (a direct trusted
   * token or `uapi_` key); a third-party OAuth client always stays app-scoped
   * regardless of this value.
   */
  scope?: "app" | "account";
}

export class Usage {
  constructor(private readonly client: Core) {}

  get(options: GetUsageOptions = {}): Promise<UsageResponse> {
    const req = withSignal({ method: "GET" }, options.signal);
    if (options.scope) req.query = { scope: options.scope };
    return this.client.request<UsageResponse>("/api/v1/usage", req);
  }
}

// ─── Display helpers ────────────────────────────────────────────────────────
//
// Pure, framework-agnostic formatting + a view-model builder so every host
// (React, Vue, a CLI, the desktop app) renders usage consistently without
// re-deriving the same math. These power the optional UI packages
// (see UI-COMPONENTS-PLAN.md) and can be used directly by any custom UI.

/**
 * Compact count label: 950 → "950", 1_234 → "1.2k", 3_400_000 → "3.4M".
 * Counts are non-negative; non-finite or negative input clamps to "0" rather
 * than emitting a nonsensical "-1.5k".
 */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/** USD label with two decimals: 1.5 → "$1.50", NaN → "$0.00". */
export function formatUsd(n: number): string {
  return `$${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

/**
 * Coarse "time until" token (m / h / d) for a future timestamp, or `null` when
 * the target is missing, unparseable, or already in the past. Returns only the
 * short numeric token (e.g. `"5h"`) — the host's i18n layer wraps it in
 * localized wording like "Resets in {x}". `now` is injectable for deterministic
 * rendering and tests (defaults to `Date.now()`).
 *
 * Each unit is floored ("time remaining", not nearest), so the token decreases
 * monotonically as the deadline nears and never rounds *up* across a boundary
 * (e.g. 59m30s reads "59m", not "1h").
 */
export function formatTimeUntil(
  target: string | number | Date | null | undefined,
  now: number = Date.now(),
): string | null {
  if (target == null) return null;
  const t = target instanceof Date ? target.getTime() : new Date(target).getTime();
  if (!Number.isFinite(t)) return null;
  const ms = t - now;
  if (ms <= 0) return null;
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export interface SummarizeUsageOptions {
  /** Daily ratio at/above which `isNearLimit` is set. Default `0.9`. */
  warnThreshold?: number;
  /** Reference time (epoch ms) for "resets in" tokens. Default `Date.now()`. */
  now?: number;
}

export interface UsageSummaryDaily {
  used: number;
  /** `null` when the plan has no daily cap. */
  limit: number | null;
  usedLabel: string;
  limitLabel: string | null;
  /** Clamped 0..1, or `null` when uncapped. */
  ratio: number | null;
  /** 0..100 integer, or `null` when uncapped. */
  percent: number | null;
  isMetered: boolean;
  isNearLimit: boolean;
  isOverLimit: boolean;
  resetsInLabel: string | null;
}

export interface UsageSummaryPeriod {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  requestCount: number;
  cost: number;
  inputLabel: string;
  outputLabel: string;
  totalLabel: string;
  requestsLabel: string;
  costLabel: string;
  resetsInLabel: string | null;
  daysRemaining: number | null;
}

export interface UsageSummaryCredits {
  balance: number;
  balanceLabel: string;
  hasBalance: boolean;
}

export interface UsageSummarySubscription {
  /** ISO term end, or `null` for Free / no term / lapsed. */
  expiresAt: string | null;
  /** ISO renewal instant (term end while auto-renew is on), else `null`. */
  renewsAt: string | null;
  autoRenew: boolean;
  /** True when there is an active paid term (i.e. `expiresAt` is set). */
  hasTerm: boolean;
  /**
   * Which wording the host should render for the term boundary:
   * `"renews"` (auto-renew on) or `"expires"` (cancelled), or `null` when there
   * is no term. The host pairs it with the localized date of
   * {@link renewsAt}/{@link expiresAt} — e.g. "Renews on {date}".
   */
  status: "renews" | "expires" | null;
  /**
   * Short "time until" token for the term boundary (e.g. `"12d"`), or `null`
   * when there is no future term. Same monotonic flooring as the other
   * `*InLabel` tokens.
   */
  endsInLabel: string | null;
}

export interface UsageSummary {
  planName: string;
  daily: UsageSummaryDaily;
  period: UsageSummaryPeriod;
  credits: UsageSummaryCredits;
  subscription: UsageSummarySubscription;
}

/**
 * Turn a raw {@link UsageResponse} into display-ready fields: compact labels, a
 * clamped daily ratio/percent, near/over-limit flags, and "resets in" tokens.
 * Pure and framework-agnostic — the same view-model can drive a React
 * `<UsageMeter>`, a Vue widget, or a CLI table. Locale-specific wording stays in
 * the host's i18n layer; this only produces values + short numeric/duration
 * tokens.
 */
export function summarizeUsage(
  usage: UsageResponse,
  options: SummarizeUsageOptions = {},
): UsageSummary {
  const warnThreshold = options.warnThreshold ?? 0.9;
  const now = options.now ?? Date.now();
  const { plan, period, daily, credits } = usage;

  const dailyMetered = daily.limit > 0;
  const ratio = dailyMetered ? Math.min(1, Math.max(0, daily.used / daily.limit)) : null;
  const totalTokens = period.input_tokens + period.output_tokens;

  return {
    planName: plan.name,
    daily: {
      used: daily.used,
      limit: dailyMetered ? daily.limit : null,
      usedLabel: formatTokenCount(daily.used),
      limitLabel: dailyMetered ? formatTokenCount(daily.limit) : null,
      ratio,
      percent: ratio === null ? null : Math.round(ratio * 100),
      isMetered: dailyMetered,
      isNearLimit: ratio !== null && ratio >= warnThreshold,
      isOverLimit: ratio !== null && ratio >= 1,
      resetsInLabel: formatTimeUntil(daily.resets_at, now),
    },
    period: {
      inputTokens: period.input_tokens,
      outputTokens: period.output_tokens,
      totalTokens,
      requestCount: period.request_count,
      cost: period.cost,
      inputLabel: formatTokenCount(period.input_tokens),
      outputLabel: formatTokenCount(period.output_tokens),
      totalLabel: formatTokenCount(totalTokens),
      requestsLabel: formatTokenCount(period.request_count),
      costLabel: formatUsd(period.cost),
      resetsInLabel: formatTimeUntil(period.resets_at, now),
      daysRemaining: period.days_remaining,
    },
    credits: {
      balance: credits.balance,
      balanceLabel: formatUsd(credits.balance),
      // Any non-zero balance is worth surfacing — including a negative one
      // (e.g. an owed / refund state), which formatUsd renders as "$-X.XX".
      hasBalance: credits.balance !== 0,
    },
    subscription: {
      expiresAt: plan.plan_expires_at,
      renewsAt: plan.renews_at,
      autoRenew: plan.auto_renew,
      hasTerm: plan.plan_expires_at !== null,
      status: plan.plan_expires_at === null ? null : plan.auto_renew ? "renews" : "expires",
      endsInLabel: formatTimeUntil(plan.plan_expires_at, now),
    },
  };
}
