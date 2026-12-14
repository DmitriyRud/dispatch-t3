import type { Candidate, CardLanguage, CurrentCheck, LanguageSetting, Recommendation, RouterConfig } from "./types.ts";

export function resolveLanguage(cfgLanguage: LanguageSetting, taskLanguage?: LanguageSetting): CardLanguage {
  if (taskLanguage === "ru" || taskLanguage === "en") return taskLanguage;
  if (cfgLanguage === "ru" || cfgLanguage === "en") return cfgLanguage;
  return "en";
}

const fmtTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const pct = (x: number) => `${Math.round(x * 100)}%`;
// Values arrive at full precision; they are rounded only here, for display.
const usd = (x: number) => (x < 0.01 ? "<$0.01" : `~$${Math.round(x * 100) / 100}`);
const fit = (x: number) => String(Math.round(x * 100) / 100);

function quotaIcon(c: Candidate): string {
  if (!c.pool.known) return "⚪";
  if (c.pool.remaining_after <= 0.15) return "🔴";
  if (c.pool.remaining_after <= 0.4) return "🟡";
  return "🟢";
}

const T = {
  ru: {
    discovery: {
      title: "Дополнительно, можно ответить позже",
      driver: "Драйвер неизвестен. Как поступить?",
      effort: "Нет подтверждённых параметров effort. Как поступить?",
      price: "Нет публичной цены. Как поступить?",
      conflict: "Цены расходятся. Какой тариф выбрать (вход/выход, USD за 1 млн токенов)?",
      change: "Цена заметно изменилась. Принять тариф (вход/выход, USD за 1 млн токенов)?",
      wait: "Ждать данных автоматически",
      exclude: "Исключить модель",
    },
    availability: { verified: "подтверждено", inferred: "по локальным данным", unverified: "не проверено" },
    prices: "тариф",
    estimate: "оценка цены",
    prior: "оценочный приор",
    pending: "ожидаются данные",
    measured: "измерено",
    imputed: "по приору",
    derived: "расчёт",
    stale: "устарело",
    risk: "риск",
    threshold: "порог",
    alternatives: "Альтернативы",
    colModel: "Модель",
    colEffort: "Effort",
    colFit: "Fit",
    colCost: "Цена",
    colQuota: "Лимит",
    tok: "ток.",
    unknown: "неизвестен",
    current: "текущий тред",
    belowThreshold: "НИЖЕ ПОРОГА",
    none: "Подходящих исполнителей нет. Проверьте лимиты, включённых провайдеров и политику.",
    noneAvailable:
      "Подходящих исполнителей нет: orchestrator_capabilities не вернул ни одной модели, способной запустить дочернюю задачу. " +
      "Проверьте, что провайдеры подключены и авторизованы в T3 Code.",
    choice: "Ваш выбор",
    ok: "«ок» (№1)",
    own: "своя `модель + effort`",
    askNone: "Выберите модель и effort сами или отмените задачу.",
    warnings: "Предупреждения",
    currentUnverified:
      "`current` не проверен: данных треда (`t3_thread_read`) нет, поэтому same_as_current отключён, пока пользователь не подтвердит тред (`approve_executor` с `confirm_current=true`).",
    currentMismatch: (diff: string) =>
      `\`current\` не совпадает с данными треда (${diff}). same_as_current отключён; передайте верный \`current\` (по t3_thread_read) и повторите recommend_executor, либо делегируйте.`,
  },
  en: {
    discovery: {
      title: "Optional, you can answer later",
      driver: "Unknown driver. What should Dispatch do?",
      effort: "Effort settings are missing. What should Dispatch do?",
      price: "No public price. What should Dispatch do?",
      conflict: "Prices disagree. Which rate should Dispatch use (input/output USD per million tokens)?",
      change: "Price changed significantly. Accept the rate (input/output USD per million tokens)?",
      wait: "Wait for automatic updates",
      exclude: "Exclude model",
    },
    availability: { verified: "confirmed", inferred: "locally inferred", unverified: "unverified" },
    prices: "listed rate",
    estimate: "estimated rate",
    prior: "estimated prior",
    pending: "enrichment pending",
    measured: "measured",
    imputed: "imputed",
    derived: "derived",
    stale: "stale",
    risk: "risk",
    threshold: "threshold",
    alternatives: "Alternatives",
    colModel: "Model",
    colEffort: "Effort",
    colFit: "Fit",
    colCost: "Cost",
    colQuota: "Quota",
    tok: "tok",
    unknown: "unknown",
    current: "current thread",
    belowThreshold: "BELOW THRESHOLD",
    none: "No suitable executor. Check quotas, enabled providers and policy.",
    noneAvailable:
      "No suitable executor: orchestrator_capabilities returned no model that can run a child task. " +
      "Check that providers are connected and signed in in T3 Code.",
    choice: "Your choice",
    ok: "“ok” (#1)",
    own: "own `model + effort`",
    askNone: "Pick a model and effort yourself, or cancel the task.",
    warnings: "Warnings",
    currentUnverified:
      "`current` not verified: no thread data (`t3_thread_read`) to compare with, so same_as_current is disabled until the user confirms the thread (`approve_executor` with `confirm_current=true`).",
    currentMismatch: (diff: string) =>
      `\`current\` does not match the thread data (${diff}). same_as_current is disabled; pass the correct \`current\` (from t3_thread_read) and call recommend_executor again, or delegate.`,
  },
};

/** Warning text for a `current` that is unverified or contradicted by the thread data (card dictionary). */
export function currentWarning(lang: CardLanguage, check: CurrentCheck): string {
  const t = T[lang];
  if (check.status === "mismatch") {
    const diff = check.mismatches.map((m) => `${m.field}: ${m.current} ≠ ${m.actual}`).join("; ");
    return t.currentMismatch(diff);
  }
  return t.currentUnverified;
}

function topBlock(c: Candidate, t: (typeof T)["ru"]): string {
  const icon = quotaIcon(c);
  const quota = c.pool.known
    ? `${icon} ${c.pool.label} **${pct(c.pool.remaining)} → ~${pct(c.pool.remaining_after)}**`
    : `${icon} ${c.pool.label}: ${t.unknown}`;
  const flags = [c.below_threshold ? `⚠️ ${t.belowThreshold}` : "", c.same_as_current ? `*(${t.current})*` : ""]
    .filter(Boolean)
    .join(" ");
  const lines = [
    `> ### ★ ${c.rank}. ${c.label} · \`${c.effort}\` *(${c.provider})*${flags ? " " + flags : ""}`,
    `> **Fit \`${fit(c.fit)}\`** · \`${usd(c.est_api_usd)}\` (~${fmtTokens(c.est_tokens)} ${t.tok}) · ${quota}`,
  ];
  for (const r of c.reasons) lines.push(`> - ${r}`);
  return lines.join("\n");
}

function altRow(c: Candidate, t: (typeof T)["ru"]): string {
  const icon = quotaIcon(c);
  const quota = c.pool.known
    ? `${icon} ${pct(c.pool.remaining)} → ~${pct(c.pool.remaining_after)}`
    : `${icon} ${t.unknown}`;
  const currentTag = c.same_as_current ? ` · ${t.current}` : "";
  const fitCell = `${fit(c.fit)}${c.below_threshold ? " ⚠️" : ""}`;
  // First cell uses the candidate's real `rank`, the same one approve_executor takes.
  return `| **${c.rank}** | ${c.label} *(${c.provider}${currentTag})* | \`${c.effort}\` | ${fitCell} | ${usd(c.est_api_usd)} | ${quota} |`;
}

function evidenceLine(c: Candidate, t: (typeof T)["ru"]) {
  const e = c.evidence;
  const sources = e.price_sources ?? ["yaml"];
  const listed = sources.every((s) => s === "catalog:litellm" || s === "catalog:openrouter");
  const parts = [
    t.availability[c.availability] + " (" + (e.availability_source ?? "config") + ")",
    (listed ? t.prices : t.estimate) + " (" + sources.map((s) => s.replace("catalog:", "")).join("/") + ")",
  ];
  if (e.provisional_prior !== undefined) parts.push(t.prior + " " + e.provisional_prior);
  const measured = e.measured;
  const derived = e.derived ?? [];
  const compact = (s: string) => s.replace(/\((?:vendor|independent|derived), /, "(");
  if (measured.length) parts.push(t.measured + " " + measured.map(compact).join(", "));
  if (derived.length) parts.push(t.derived + " " + derived.map(compact).join(", "));
  if (e.imputed.length) parts.push(t.imputed + " " + e.imputed.join(", "));
  if (e.pending) parts.push(t.pending);
  if (e.stale.length) parts.push(t.stale);
  return "**#" + c.rank + "** " + parts.join(" · ");
}

export function renderCard(cfg: RouterConfig, rec: Recommendation, lang?: CardLanguage): string {
  const t = T[lang ?? resolveLanguage(cfg.language, rec.task.language)];
  const sections: string[] = [];
  const task = rec.task;
  sections.push(
    `#### 🎯 \`${task.task_type}\` · \`${task.size}\` · ${t.risk} \`${task.risk}\` (${t.threshold} \`${rec.threshold}\`)`,
  );

  if (!rec.candidates.length) {
    sections.push(task.available !== undefined && !task.available.length ? t.noneAvailable : t.none);
  } else {
    const [top, ...alts] = rec.candidates;
    sections.push(topBlock(top, t));
    if (alts.length) {
      const table = [
        `**${t.alternatives}:**`,
        `| # | ${t.colModel} | ${t.colEffort} | ${t.colFit} | ${t.colCost} | ${t.colQuota} |`,
        `|---|---|---|---|---|---|`,
        ...alts.map((c) => altRow(c, t)),
      ].join("\n");
      sections.push(table);
    }
    sections.push(rec.candidates.map((c) => evidenceLine(c, t)).join("  \n"));
  }

  if (rec.warnings.length === 1) {
    sections.push(`⚠️ *${rec.warnings[0]}*`);
  } else if (rec.warnings.length > 1) {
    sections.push([`⚠️ **${t.warnings}:**`, ...rec.warnings.map((w) => `- ${w}`)].join("\n"));
  }

  if (rec.candidates.length) {
    const alts = rec.candidates.slice(1);
    const parts = [t.ok, ...(alts.length ? [alts.map((c) => `\`${c.rank}\``).join(" / ")] : []), t.own];
    sections.push(`**${t.choice}:** ${parts.join(" · ")}`);
  } else {
    sections.push(t.askNone);
  }

  for (const q of cfg.catalog.questions) {
    const labels = q.options.map((o) => {
      if (o === "wait" || o === "exclude") return t.discovery[o];
      const price = q.prices![o]!;
      return o + " " + price.input + "/" + price.output;
    });
    sections.push(
      "**" + t.discovery.title + "** · `" + q.target + "` · " + t.discovery[q.reason] + " " + labels.join(" / "),
    );
  }
  return sections.join("\n\n");
}
