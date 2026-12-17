import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PROVIDERS,
  fetchReport,
  footerCandidates,
  parseAnthropic,
  parseOpencode,
  parseOpenAI,
  parseRetryAfter,
  quotaText,
  renderBar,
  statusFor,
  sumUsage,
  truncateVis,
  visWidth,
  type QuotaReport,
} from "../extensions/pi-usage-bars/index.ts";

// ─── Parsing ─────────────────────────────────────────────────────────────────

test("parseOpencode maps rolling/weekly/monthly to 5h/w/m", () => {
  const quotas = parseOpencode({
    usage: {
      rolling: { status: "ok", percent: 12, resetsAt: "2026-12-06T06:55:01.000Z" },
      weekly: { status: "ok", percent: 34, resetsAt: "2026-12-07T00:00:00.000Z" },
      monthly: { status: "ok", percent: 56, resetsAt: "2027-01-03T17:12:45.000Z" },
    },
  });
  assert.deepEqual(
    quotas.map((q) => [q.key, q.pct]),
    [
      ["5h", 12],
      ["w", 34],
      ["m", 56],
    ],
  );
  assert.equal(quotas[0].resetsAt, Date.parse("2026-12-06T06:55:01.000Z"));
});

test("parseOpencode tolerates missing windows", () => {
  const quotas = parseOpencode({ usage: { rolling: { percent: 5 }, weekly: null } });
  assert.deepEqual(
    quotas.map((q) => q.key),
    ["5h"],
  );
});

test("parseOpencode rejects a payload without usage windows", () => {
  assert.throws(() => parseOpencode({}), /missing usage/);
  assert.throws(() => parseOpencode({ usage: {} }), /missing usage windows/);
});

test("parseAnthropic prefers utilization_precise and maps five_hour/seven_day", () => {
  const quotas = parseAnthropic({
    five_hour: { utilization: 3, utilization_precise: 2.7, resets_at: "2026-12-06T05:20:00.25+00:00" },
    seven_day: { utilization: 7, resets_at: "2026-12-12T13:00:00.25+00:00" },
  });
  assert.deepEqual(
    quotas.map((q) => [q.key, q.pct]),
    [
      ["5h", 2.7],
      ["w", 7],
    ],
  );
});

test("parseAnthropic rejects a payload without quota windows", () => {
  assert.throws(() => parseAnthropic({}), /missing quota windows/);
});

test("parseOpenAI identifies windows by duration and converts reset timestamps", () => {
  const quotas = parseOpenAI({ rate_limit: {
    primary_window: { used_percent: 34, limit_window_seconds: 604800, reset_at: 1800000000 },
    secondary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: 1800000100 },
  } });
  assert.deepEqual(quotas, [
    { key: "w", pct: 34, resetsAt: 1800000000000 },
    { key: "5h", pct: 12, resetsAt: 1800000100000 },
  ]);
  assert.deepEqual(parseOpenAI({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 2592000 }, secondary_window: null } }), [
    { key: "30d", pct: 0, resetsAt: undefined },
  ]);
  assert.throws(() => parseOpenAI({ rate_limit: {} }), /missing quota windows/);
  assert.throws(() => parseOpenAI({ rate_limit: { primary_window: { used_percent: 5 } } }), /missing quota windows/);
});

// ─── Formatting ──────────────────────────────────────────────────────────────

const goReport: QuotaReport = {
  id: "opencode-go",
  label: "Go",
  fetchedAt: Date.now(),
  quotas: [
    { key: "5h", pct: 0, resetsAt: Date.now() + 4 * 3600_000 },
    { key: "w", pct: 12, resetsAt: Date.now() + 22 * 3600_000 },
    { key: "m", pct: 41, resetsAt: Date.now() + 28 * 86400_000 },
  ],
};

const claudeReport: QuotaReport = {
  id: "anthropic",
  label: "Claude",
  fetchedAt: Date.now(),
  quotas: [
    { key: "5h", pct: 3, resetsAt: Date.now() + 3 * 3600_000 },
    { key: "w", pct: 6, resetsAt: Date.now() + 6 * 86400_000 },
  ],
};

test("quotaText includes reset countdowns by default", () => {
  const text = quotaText(goReport);
  assert.match(text, /^Go 5h 0%\(\d+h\d\dm\) w 12%\(\d+h\d\dm\) m 41%\(\d+d\d+h\)$/);
});

test("quotaText can omit resets", () => {
  assert.equal(quotaText(goReport, { resets: false }), "Go 5h 0% w 12% m 41%");
});

test("quotaText renders errors instead of windows", () => {
  assert.equal(quotaText({ ...goReport, quotas: [], error: "not configured" }), "Go —");
  assert.equal(quotaText({ ...goReport, quotas: [], error: "HTTP 500" }), "Go !");
});

test("renderBar fills proportionally and clamps", () => {
  assert.equal(renderBar(0, 10), "░░░░░░░░░░");
  assert.equal(renderBar(100, 10), "██████████");
  assert.equal(renderBar(50, 10), "█████░░░░░");
  assert.equal(renderBar(250, 10), "██████████");
  assert.equal(renderBar(-10, 4), "░░░░");
});

// ─── Provider scoping ────────────────────────────────────────────────────────

const reports = new Map([
  [goReport.id, goReport],
  [claudeReport.id, claudeReport],
  ["openai-codex", { ...claudeReport, id: "openai-codex", label: "Codex" }],
]);

test("statusFor shows only the selected provider", () => {
  assert.match(statusFor(reports, "opencode-go"), /^Go /);
  assert.match(statusFor(reports, "anthropic"), /^Claude /);
  assert.match(statusFor(reports, "openai-codex"), /^Codex /);
});

test("statusFor hides quota for unrelated providers", () => {
  assert.equal(statusFor(reports, "openai"), "");
  assert.equal(statusFor(reports, undefined), "");
});

test("footerCandidates degrades: resets, then no resets, then model only", () => {
  const candidates = footerCandidates(goReport, "glm-5.4 • high", "(opencode-go) ");
  assert.match(candidates[0], /^Go 5h .+  \(opencode-go\) glm-5\.4 • high$/);
  assert.match(candidates[1], /^Go 5h .+  glm-5\.4 • high$/);
  assert.ok(candidates.some((c) => c === "(opencode-go) glm-5.4 • high"));
  assert.ok(candidates.includes("glm-5.4 • high"));
});

test("footerCandidates without a report is just the model text", () => {
  assert.deepEqual(footerCandidates(undefined, "glm-5.4 • high", "(opencode-go) "), [
    "(opencode-go) glm-5.4 • high",
    "glm-5.4 • high",
  ]);
});

// ─── Width math ──────────────────────────────────────────────────────────────

test("visWidth ignores ANSI escapes", () => {
  assert.equal(visWidth("\x1b[31mabc\x1b[0m"), 3);
});

test("truncateVis keeps ANSI and closes colour", () => {
  const out = truncateVis("\x1b[31mabcdef\x1b[0m", 4, "…");
  assert.equal(visWidth(out), 4);
  assert.ok(out.includes("\x1b[31m"));
  assert.ok(out.endsWith("\x1b[0m") || out.endsWith("…"));
});

test("truncateVis leaves short strings alone", () => {
  assert.equal(truncateVis("abc", 10), "abc");
  assert.equal(truncateVis("abc", 0), "");
});

// ─── Usage totals ────────────────────────────────────────────────────────────

test("sumUsage totals assistant, usage, toolResult and summary entries", () => {
  const stats = sumUsage([
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, cost: { total: 0.25 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        usage: { input: 5, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
      },
    },
    { type: "usage", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } },
    { type: "compaction", usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } } },
  ]);
  assert.equal(stats.input, 109);
  assert.equal(stats.output, 56);
  assert.equal(stats.cacheRead, 10);
  assert.equal(stats.cost.toFixed(2), "0.28");
  assert.ok(stats.cacheHitRate !== undefined && stats.cacheHitRate > 9 && stats.cacheHitRate < 10);
});

// ─── fetchReport (no network) ────────────────────────────────────────────────

test("fetchReport sends Codex OAuth token and account ID", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } })).toString("base64url")}.signature`;
  const spec = PROVIDERS.find((p) => p.id === "openai-codex")!;
  globalThis.fetch = (async (url, options) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    const headers = new Headers(options?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${token}`);
    assert.equal(headers.get("chatgpt-account-id"), "account-1");
    return Response.json({ rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } } });
  }) as typeof fetch;
  const report = await fetchReport(spec, async (provider) => {
    assert.equal(provider, "openai-codex");
    return { auth: { apiKey: token } };
  });
  assert.deepEqual(report.quotas, [{ key: "5h", pct: 12, resetsAt: undefined }]);
  const missing = await fetchReport(spec, async () => ({ auth: { apiKey: "header.e30.signature" } }));
  assert.match(missing.error!, /missing ChatGPT account ID/);
});

test("fetchReport reports missing credentials", async () => {
  const report = await fetchReport(PROVIDERS[0], async () => undefined);
  assert.equal(report.error, "not configured");
  assert.deepEqual(report.quotas, []);
});

// ─── Rate limiting ───────────────────────────────────────────────────────────

test("parseRetryAfter accepts delta-seconds and HTTP-dates", () => {
  const now = Date.parse("2026-12-07T00:00:00.000Z");
  assert.equal(parseRetryAfter("120", now), now + 120_000);
  assert.equal(parseRetryAfter(" 0 ", now), now);
  assert.equal(parseRetryAfter("Mon, 07 Dec 2026 00:05:00 GMT", now), now + 300_000);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter("", now), undefined);
  assert.equal(parseRetryAfter("soon", now), undefined);
});

test("fetchReport carries Retry-After from a 429 and ignores other statuses", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const auth = async () => ({ auth: { apiKey: "k" } });

  globalThis.fetch = (async () =>
    new Response("slow down", { status: 429, headers: { "retry-after": "300" } })) as typeof fetch;
  const before = Date.now();
  const throttled = await fetchReport(PROVIDERS[1], auth);
  assert.equal(throttled.error, "rate limited");
  assert.ok(throttled.retryAt! >= before + 300_000 && throttled.retryAt! <= Date.now() + 300_000);

  globalThis.fetch = (async () => new Response("", { status: 429 })) as typeof fetch;
  assert.equal((await fetchReport(PROVIDERS[1], auth)).retryAt, undefined);

  globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;
  const failed = await fetchReport(PROVIDERS[1], auth);
  assert.equal(failed.error, "HTTP 500: nope");
  assert.equal(failed.retryAt, undefined);
});

test("fetchReport surfaces auth failures", async () => {
  const report = await fetchReport(PROVIDERS[1], async () => {
    throw new Error("boom");
  });
  assert.equal(report.error, "auth: boom");
});
