/**
 * pi-usage-bars — subscription quota for every provider you use, in one place.
 *
 * Windows shown:
 *   opencode-go  rolling (5h) / weekly / monthly
 *   anthropic    five_hour (5h) / seven_day (weekly)
 *   openai-codex subscription windows (typically 5h / weekly)
 *
 * Display is scoped to the selected model: a quota line appears only while a
 * model from one of these providers is active, and it is placed on the right
 * of the footer next to the model + effort text.
 *
 * Credentials are resolved through pi's own model registry
 * (`ctx.modelRegistry.getProviderAuth(provider)`), so there is no reading of
 * other applications' auth files and no separate config to keep in sync.
 *
 * UI:
 *   - footer: quota (5h/w/m, % and reset countdown) beside the model name
 *   - `/usage`: toggles a detail panel with bars and reset countdowns
 *   - non-TUI modes fall back to a footer status line
 *
 * No runtime deps: pure module, testable under
 * `node --experimental-strip-types`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface Quota {
  /** Window label: "5h", "w", "m". */
  key: string;
  /** Utilization percentage, 0-100. */
  pct: number;
  /** Epoch ms when the window resets, if known. */
  resetsAt?: number;
}

export interface QuotaReport {
  id: string;
  label: string;
  quotas: Quota[];
  error?: string;
  fetchedAt: number;
  /** Epoch ms before which the endpoint asked us not to poll again (429 + Retry-After). */
  retryAt?: number;
}

type AuthLike = { auth?: { apiKey?: string; headers?: Record<string, string> } } | undefined;

const TTL_MS = 60_000;
const TIMEOUT_MS = 10_000;

// ─── Parsing ─────────────────────────────────────────────────────────────────

/** opencode-go: { usage: { rolling, weekly, monthly: { percent, resetsAt } } } */
export function parseOpencode(json: unknown): Quota[] {
  const usage = (json as Record<string, any>)?.usage;
  if (!usage || typeof usage !== "object") throw new Error("response missing usage");

  const quotas: Quota[] = [];
  const map: Array<[string, string]> = [
    ["rolling", "5h"],
    ["weekly", "w"],
    ["monthly", "m"],
  ];
  for (const [field, key] of map) {
    const w = (usage as Record<string, any>)[field];
    if (!w || typeof w !== "object") continue;
    const pct = typeof w.percent === "number" ? w.percent : Number.NaN;
    if (!Number.isFinite(pct)) continue;
    const resetsAt = typeof w.resetsAt === "string" ? Date.parse(w.resetsAt) : undefined;
    quotas.push({ key, pct, resetsAt: Number.isFinite(resetsAt as number) ? resetsAt : undefined });
  }
  if (quotas.length === 0) throw new Error("response missing usage windows");
  return quotas;
}

/** anthropic oauth usage: { five_hour, seven_day: { utilization, resets_at } } */
export function parseAnthropic(json: unknown): Quota[] {
  const root = json as Record<string, any>;
  if (!root || typeof root !== "object") throw new Error("invalid response");

  const quotas: Quota[] = [];
  const map: Array<[string, string]> = [
    ["five_hour", "5h"],
    ["seven_day", "w"],
  ];
  for (const [field, key] of map) {
    const w = root[field];
    if (!w || typeof w !== "object") continue;
    const pct =
      typeof w.utilization_precise === "number"
        ? w.utilization_precise
        : typeof w.utilization === "number"
          ? w.utilization
          : Number.NaN;
    if (!Number.isFinite(pct)) continue;
    const resetsAt = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : undefined;
    quotas.push({ key, pct, resetsAt: Number.isFinite(resetsAt as number) ? resetsAt : undefined });
  }
  if (quotas.length === 0) throw new Error("response missing quota windows");
  return quotas;
}

/** Codex usage windows identify their duration in seconds, regardless of ordering. */
export function parseOpenAI(json: unknown): Quota[] {
  const rateLimit = (json as Record<string, any>)?.rate_limit;
  const quotas: Quota[] = [];
  for (const w of [rateLimit?.primary_window, rateLimit?.secondary_window]) {
    if (!w || !Number.isFinite(w.used_percent) || !Number.isFinite(w.limit_window_seconds) || w.limit_window_seconds <= 0) continue;
    const seconds = w.limit_window_seconds;
    const key = seconds === 604800 ? "w" : seconds % 86400 === 0 ? `${seconds / 86400}d` : seconds % 3600 === 0 ? `${seconds / 3600}h` : `${seconds}s`;
    const resetsAt = typeof w.reset_at === "number" && Number.isFinite(w.reset_at) ? w.reset_at * 1000 : undefined;
    quotas.push({ key, pct: w.used_percent, resetsAt });
  }
  if (quotas.length === 0) throw new Error("response missing quota windows");
  return quotas;
}

// ─── Fetch ───────────────────────────────────────────────────────────────────

/** Rate limited: carries the wait the server asked for, so polling can back off. */
class RateLimited extends Error {
  retryAt: number | undefined;
  constructor(retryAt: number | undefined) {
    super("rate limited");
    this.retryAt = retryAt;
  }
}

/** Retry-After is delta-seconds or an HTTP-date; anything else means "no hint". */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return now + Math.max(0, secs) * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? at : undefined;
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  if (res.status === 429) throw new RateLimited(parseRetryAfter(res.headers.get("retry-after")));
  if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 80)}` : ""}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("response was not JSON");
  }
}

/** Provider specs. Endpoints are public quota APIs, keyed by the caller's own credentials. */
export const PROVIDERS: Array<{
  id: string;
  label: string;
  url: string;
  extraHeaders: Record<string, string>;
  parse: (json: unknown) => Quota[];
}> = [
  {
    id: "opencode-go",
    label: "Go",
    url: "https://opencode.ai/zen/go/v1/usage",
    extraHeaders: {},
    parse: parseOpencode,
  },
  {
    id: "anthropic",
    label: "Claude",
    url: "https://api.anthropic.com/api/oauth/usage",
    extraHeaders: { "anthropic-beta": "oauth-2025-04-20" },
    parse: parseAnthropic,
  },
  {
    id: "openai-codex",
    label: "Codex",
    url: "https://chatgpt.com/backend-api/wham/usage",
    extraHeaders: {},
    parse: parseOpenAI,
  },
];

export async function fetchReport(
  spec: (typeof PROVIDERS)[number],
  resolveAuth: (provider: string) => Promise<AuthLike>,
): Promise<QuotaReport> {
  const fetchedAt = Date.now();
  const base = { id: spec.id, label: spec.label, fetchedAt };

  let resolved: AuthLike;
  try {
    resolved = await resolveAuth(spec.id);
  } catch (err) {
    return { ...base, quotas: [], error: `auth: ${msg(err)}` };
  }

  const apiKey = resolved?.auth?.apiKey;
  if (!apiKey) return { ...base, quotas: [], error: "not configured" };

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    "User-Agent": "pi-usage-bars",
    ...spec.extraHeaders,
    ...(resolved?.auth?.headers ?? {}),
  };

  try {
    if (spec.id === "openai-codex") {
      const payload = JSON.parse(Buffer.from(apiKey.split(".")[1] || "", "base64url").toString("utf8"));
      const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
      if (typeof accountId !== "string" || !accountId) throw new Error("missing ChatGPT account ID");
      headers["ChatGPT-Account-Id"] = accountId;
    }
    const json = await getJson(spec.url, headers);
    return { ...base, quotas: spec.parse(json) };
  } catch (err) {
    if (err instanceof RateLimited) return { ...base, quotas: [], error: msg(err), retryAt: err.retryAt };
    return { ...base, quotas: [], error: msg(err) };
  }
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─── Formatting ──────────────────────────────────────────────────────────────

export function colorFor(pct: number): "success" | "warning" | "error" {
  if (pct >= 80) return "error";
  if (pct >= 50) return "warning";
  return "success";
}

export function renderBar(pct: number, cells: number): string {
  const v = Math.max(0, Math.min(100, pct));
  const filled = Math.round((v / 100) * cells);
  return "█".repeat(filled) + "░".repeat(Math.max(0, cells - filled));
}

export function roundPct(pct: number): number {
  return Math.round(Math.max(0, Math.min(100, pct)));
}

/** Long form: "4h46m", "6d10h", "now". */
export function formatRemain(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "now";
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  return `${m}m`;
}

/** Short form for the footer: "4h46", "6d10", "42m". */
export function shortRemain(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "now";
  const total = Math.floor(ms / 1000);
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d${h}`;
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}`;
  return `${m}m`;
}

export interface QuotaTextOptions {
  /** Include reset countdowns, e.g. `5h 0%(4h38)`. */
  resets?: boolean;
  /** Use the compact countdown form. */
  compact?: boolean;
}

/** Plain-text quota summary for one provider, e.g. `Go 5h 0%(4h46) w 0%(21h51) m 0%(28d15)`. */
export function quotaText(report: QuotaReport, opts: QuotaTextOptions = {}): string {
  const { resets = true, compact = false } = opts;
  if (report.error) return `${report.label} ${report.error === "not configured" ? "—" : "!"}`;

  const parts = report.quotas.map((q) => {
    const pct = `${roundPct(q.pct)}%`;
    if (!resets || !q.resetsAt) return `${q.key} ${pct}`;
    const remain = compact ? shortRemain(q.resetsAt - Date.now()) : formatRemain(q.resetsAt - Date.now());
    return `${q.key} ${pct}(${remain})`;
  });
  if (parts.length === 0) return report.label;
  return `${report.label} ${parts.join(" ")}`;
}

/** Footer status text for the selected model's provider only ("" when unrelated). */
export function statusFor(reports: Map<string, QuotaReport>, providerId: string | undefined): string {
  if (!providerId) return "";
  const report = reports.get(providerId);
  return report ? quotaText(report, { resets: true }) : "";
}

/** Multi-line detail view used by the `/usage` panel. */
export function panelLines(reports: QuotaReport[], color: (c: string, s: string) => string): string[] {
  const lines: string[] = [];
  const stamp = reports.length ? Math.max(...reports.map((r) => r.fetchedAt)) : 0;
  const age = stamp ? `${formatRemain(Date.now() - stamp)} ago` : "—";
  lines.push(color("dim", `usage  ${age}`));

  for (const r of reports) {
    if (r.error) {
      lines.push(`  ${r.label.padEnd(7)} ${color("warning", r.error)}`);
      continue;
    }
    r.quotas.forEach((q, i) => {
      const pct = roundPct(q.pct);
      const bar = color(colorFor(pct), renderBar(pct, 10));
      const label = i === 0 ? r.label.padEnd(7) : " ".repeat(7);
      const reset = q.resetsAt ? color("dim", `  resets in ${formatRemain(q.resetsAt - Date.now())}`) : "";
      lines.push(`  ${label} ${q.key.padStart(2)} ${bar} ${String(pct).padStart(3)}%${reset}`);
    });
  }
  lines.push(color("dim", "  /usage to hide"));
  return lines;
}

// ─── ANSI-aware width helpers (no runtime imports) ───────────────────────────

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const ANSI_ANY = /\x1b\[[0-9;]*m/;

export function visWidth(s: string): number {
  return s.replace(ANSI_RE, "").length;
}

export function truncateVis(s: string, max: number, ellipsis = ""): string {
  if (max <= 0) return "";
  if (visWidth(s) <= max) return s;
  const budget = Math.max(0, max - visWidth(ellipsis));
  let out = "";
  let used = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (used >= budget) break;
    out += s[i];
    used += 1;
    i += 1;
  }
  // Avoid leaking a color into the rest of the line if we cut mid-sequence.
  if (ANSI_ANY.test(out) && !out.endsWith("\x1b[0m")) out += "\x1b[0m";
  return out + ellipsis;
}

// ─── Built-in footer stats (mirrors pi's FooterComponent) ────────────────────

interface FooterStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  cacheHitRate?: number;
}

function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function sumUsage(entries: ReadonlyArray<any>): FooterStats {
  const t: FooterStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
  const add = (u: any) => {
    if (!u) return;
    t.input += u.input ?? 0;
    t.output += u.output ?? 0;
    t.cacheRead += u.cacheRead ?? 0;
    t.cacheWrite += u.cacheWrite ?? 0;
    t.cost += u.cost?.total ?? 0;
  };
  for (const e of entries) {
    if (e.type === "usage") add(e.usage);
    else if (e.type === "message") {
      if (e.message?.role === "assistant") {
        add(e.message.usage);
        const u = e.message.usage;
        if (u) {
          const prompt = u.input + u.cacheRead + u.cacheWrite;
          if (prompt > 0) t.cacheHitRate = (u.cacheRead / prompt) * 100;
        }
      } else if (e.message?.role === "toolResult") add(e.message.usage);
    } else if ((e.type === "branch_summary" || e.type === "compaction") && e.usage) add(e.usage);
  }
  return t;
}

/** Compact quota segments for the footer, richest first; the first that fits wins. */
export function footerCandidates(
  report: QuotaReport | undefined,
  modelText: string,
  providerPrefix: string,
): string[] {
  const out: string[] = [];
  if (report) {
    const withResets = quotaText(report, { resets: true, compact: true });
    const plain = quotaText(report, { resets: false });
    out.push(`${withResets}  ${providerPrefix}${modelText}`);
    if (providerPrefix) out.push(`${withResets}  ${modelText}`);
    out.push(`${plain}  ${providerPrefix}${modelText}`);
    if (providerPrefix) out.push(`${plain}  ${modelText}`);
  }
  out.push(`${providerPrefix}${modelText}`);
  out.push(modelText);
  return out;
}

// Module-level cache: the footer renders every frame, so usage totals are
// memoized on session identity plus entry count.
let statsCache: { key: string; stats: FooterStats } | null = null;

export function sumUsageCached(sessionManager: any): FooterStats {
  const entries = sessionManager.getEntries();
  const key = `${sessionManager.getSessionId()}:${sessionManager.getEntryCount?.() ?? entries.length}`;
  if (statsCache && statsCache.key === key) return statsCache.stats;
  const stats = sumUsage(entries);
  statsCache = { key, stats };
  return stats;
}

// ─── Extension ───────────────────────────────────────────────────────────────

const KEY = "pi-usage-bars";

export default function (pi: ExtensionAPI) {
  const reports = new Map<string, QuotaReport>();
  let uiCtx: any = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let panelOpen = false;
  let inFlight = false;
  let requestRender: (() => void) | null = null;
  let footerInstalled = false;

  function activeId(): string | undefined {
    const provider = uiCtx?.model?.provider;
    return PROVIDERS.some((p) => p.id === provider) ? provider : undefined;
  }

  function activeReport(): QuotaReport | undefined {
    const id = activeId();
    return id ? reports.get(id) : undefined;
  }

  /** Non-TUI fallback: one status line in the footer/status area. */
  function pushStatus() {
    if (!uiCtx || footerInstalled) return;
    const line = statusFor(reports, activeId());
    try {
      uiCtx.ui.setStatus(KEY, line || undefined);
    } catch {
      /* UI unavailable (print/json mode) */
    }
  }

  function repaint() {
    if (footerInstalled && requestRender) {
      try {
        requestRender();
      } catch {
        /* ignore */
      }
    }
    pushStatus();
  }

  async function refresh(ctx: any) {
    const provider = ctx?.model?.provider;
    const id = PROVIDERS.some((p) => p.id === provider) ? provider : undefined;
    uiCtx = ctx;

    // No quota provider selected: nothing to show, and nothing to poll.
    if (!id) {
      reports.clear();
      repaint();
      return;
    }
    if (inFlight) return;

    const cached = reports.get(id);
    if (cached && Date.now() < (cached.retryAt ?? cached.fetchedAt + TTL_MS)) {
      repaint();
      return;
    }

    const spec = PROVIDERS.find((p) => p.id === id)!;
    inFlight = true;
    try {
      const report = await fetchReport(spec, (provider2) => ctx.modelRegistry.getProviderAuth(provider2));
      // Throttled: keep the last known numbers on screen instead of blanking the footer.
      const prev = reports.get(id);
      reports.set(
        id,
        report.error === "rate limited" && prev?.quotas.length
          ? { ...prev, fetchedAt: report.fetchedAt, retryAt: report.retryAt }
          : report,
      );
      repaint();
    } finally {
      inFlight = false;
    }
  }

  // ─── Footer ────────────────────────────────────────────────────────────────

  function installFooter(ctx: any) {
    if (typeof ctx?.ui?.setFooter !== "function") return;
    ctx.ui.setFooter((tui: any, theme: any, footerData: any) => {
      try {
        requestRender = () => tui.requestRender();
      } catch {
        requestRender = null;
      }
      const unsub = footerData.onBranchChange(() => tui.requestRender());

      return {
        dispose: unsub,
        invalidate() {},
        render(width: number): string[] {
          // Line 1: cwd (branch, session name)
          let pwd = ctx.sessionManager.getCwd();
          const home = process.env.HOME || process.env.USERPROFILE;
          if (home && pwd.startsWith(home)) pwd = `~${pwd.slice(home.length)}`;
          const branch = footerData.getGitBranch();
          if (branch) pwd = `${pwd} (${branch})`;
          const sessionName = ctx.sessionManager.getSessionName();
          if (sessionName) pwd = `${pwd} • ${sessionName}`;
          const pwdLine = truncateVis(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

          // Line 2: stats on the left, quota + model/effort on the right
          const stats = sumUsageCached(ctx.sessionManager);
          const contextUsage = ctx.getContextUsage?.();
          const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
          const contextPercentValue = contextUsage?.percent ?? 0;

          const parts: string[] = [];
          if (stats.input) parts.push(`↑${formatTokens(stats.input)}`);
          if (stats.output) parts.push(`↓${formatTokens(stats.output)}`);
          if (stats.cacheRead) parts.push(`R${formatTokens(stats.cacheRead)}`);
          if (stats.cacheWrite) parts.push(`W${formatTokens(stats.cacheWrite)}`);
          if ((stats.cacheRead > 0 || stats.cacheWrite > 0) && stats.cacheHitRate !== undefined) {
            parts.push(`CH${stats.cacheHitRate.toFixed(1)}%`);
          }
          let usingOAuth = false;
          try {
            usingOAuth = ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;
          } catch {
            /* ignore */
          }
          if (stats.cost && !usingOAuth) parts.push(`$${stats.cost.toFixed(3)}`);

          const contextDisplay =
            contextUsage?.percent === null
              ? `?/${formatTokens(contextWindow)}`
              : `${contextPercentValue.toFixed(1)}%/${formatTokens(contextWindow)}`;
          const contextStr =
            contextPercentValue > 90
              ? theme.fg("error", contextDisplay)
              : contextPercentValue > 70
                ? theme.fg("warning", contextDisplay)
                : contextDisplay;
          parts.push(contextStr);

          let statsLeft = parts.join(" ");
          const statsWidth = visWidth(statsLeft);

          // Right side: quota (colored) then model • effort (dim)
          const report = activeReport();

          let modelText = ctx.model?.id || "no-model";
          if (ctx.model?.reasoning) {
            const level = ctx.thinkingLevel || "off";
            modelText = level === "off" ? `${modelText} • thinking off` : `${modelText} • ${level}`;
          }
          let providerPrefix = "";
          if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
            providerPrefix = `(${ctx.model.provider}) `;
          }

          const budget = width - statsWidth - 2;
          const variants = footerCandidates(report, modelText, providerPrefix);

          let right = variants[variants.length - 1];
          for (const candidate of variants) {
            if (visWidth(candidate) <= budget) {
              right = candidate;
              break;
            }
          }

          // Color the quota segment, keep the model dim
          let rightStyled: string;
          const quotaFull = report ? quotaText(report, { resets: true, compact: true }) : "";
          const quotaPlain = report ? quotaText(report, { resets: false }) : "";
          if (quotaFull && right.startsWith(quotaFull)) {
            const tail = right.slice(quotaFull.length);
            rightStyled = colorizeQuota(theme, report!, { resets: true, compact: true }) + theme.fg("dim", tail);
          } else if (quotaPlain && right.startsWith(quotaPlain)) {
            const tail = right.slice(quotaPlain.length);
            rightStyled = colorizeQuota(theme, report!, { resets: false }) + theme.fg("dim", tail);
          } else {
            rightStyled = theme.fg("dim", right);
          }

          const rightWidth = visWidth(right);
          let statsLine: string;
          if (statsWidth + 2 + rightWidth <= width) {
            statsLine = theme.fg("dim", statsLeft) + " ".repeat(width - statsWidth - rightWidth) + rightStyled;
          } else {
            const truncated = truncateVis(right, Math.max(0, width - statsWidth - 2), "");
            const truncatedWidth = visWidth(truncated);
            statsLine =
              theme.fg("dim", statsLeft) +
              " ".repeat(Math.max(0, width - statsWidth - truncatedWidth)) +
              truncated;
          }

          const lines = [pwdLine, statsLine];

          // Other extensions' statuses (kept so unrelated extensions still show)
          const statuses = footerData.getExtensionStatuses();
          if (statuses.size > 0) {
            const text = Array.from(statuses.entries())
              .sort(([a]: any, [b]: any) => String(a).localeCompare(String(b)))
              .map(([, v]: any) => String(v).replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
              .join(" ");
            lines.push(truncateVis(text, width, theme.fg("dim", "...")));
          }
          return lines;
        },
      };
    });
    footerInstalled = true;
  }

  function colorizeQuota(theme: any, report: QuotaReport, opts: QuotaTextOptions): string {
    if (report.error) return theme.fg("warning", quotaText(report, opts));
    const { resets = true, compact = false } = opts;
    let out = theme.fg("dim", `${report.label} `);
    const segs = report.quotas.map((q) => {
      const pct = `${roundPct(q.pct)}%`;
      const colored = theme.fg(colorFor(q.pct), pct);
      const reset =
        resets && q.resetsAt
          ? theme.fg("dim", `(${compact ? shortRemain(q.resetsAt - Date.now()) : formatRemain(q.resetsAt - Date.now())})`)
          : "";
      return `${theme.fg("dim", `${q.key} `)}${colored}${reset}`;
    });
    out += segs.join(" ");
    return out;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  function startPolling(ctx: any) {
    if (pollTimer) clearInterval(pollTimer);
    void refresh(ctx);
    pollTimer = setInterval(() => void refresh(ctx), TTL_MS);
  }

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    if (ctx.mode === "tui") installFooter(ctx);
    startPolling(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    uiCtx = ctx;
    await refresh(ctx);
  });

  pi.on("session_shutdown", async () => {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    requestRender = null;
    try {
      if (footerInstalled) uiCtx?.ui?.setFooter(undefined);
      else uiCtx?.ui?.setStatus(KEY, undefined);
      uiCtx?.ui?.setWidget(KEY, undefined);
    } catch {
      /* ignore */
    }
  });

  pi.registerCommand("usage", {
    description: "Show subscription quota for opencode-go, Anthropic and OpenAI Codex",
    handler: async (_args, ctx) => {
      uiCtx = ctx;
      panelOpen = !panelOpen;

      if (!panelOpen) {
        ctx.ui.setWidget(KEY, undefined);
        return;
      }

      ctx.ui.setWidget(KEY, (_tui: any, theme: any) => ({
        invalidate() {},
        render(width: number): string[] {
          const report = activeReport();
          if (!report) {
            return [theme.fg("dim", "usage  no subscription model selected")];
          }
          return panelLines([report], (c: string, s: string) => theme.fg(c, s)).map((l: string) =>
            truncateVis(l, width),
          );
        },
      }));

      await refresh(ctx);
    },
  });
}
