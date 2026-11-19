import type { Candidate, Recommendation, RouterConfig } from "./types.ts";

const fmtTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const pct = (x: number) => `${Math.round(x * 100)}%`;
// Values arrive at full precision; they are rounded only here, for display.
const usd = (x: number) => (x < 0.01 ? "<$0.01" : `~$${Math.round(x * 100) / 100}`);
const fit = (x: number) => String(Math.round(x * 100) / 100);

const T = {
  ru: {
    task: "Задача",
    risk: "риск",
    threshold: "порог",
    recommend: "Рекомендую",
    alternatives: "Альтернативы",
    tokens: "токенов",
    api: "API-экв.",
    quota: "лимит",
    unknown: "неизвестен",
    why: "Почему",
    current: "это модель текущего треда — делегирование не обязательно",
    belowThreshold: "НИЖЕ ПОРОГА",
    none: "Подходящих исполнителей нет. Проверьте лимиты, включённых провайдеров и политику.",
    noneAvailable:
      "Подходящих исполнителей нет: orchestrator_capabilities не вернул ни одной модели, способной запустить дочернюю задачу. " +
      "Проверьте, что провайдеры подключены и авторизованы в T3 Code.",
    ask: "Ответьте «ок» (вариант 1), номер варианта или свой вариант (модель + effort).",
    askNone: "Выберите модель и effort сами или отмените задачу.",
    warnings: "Предупреждения",
  },
  en: {
    task: "Task",
    risk: "risk",
    threshold: "threshold",
    recommend: "Recommended",
    alternatives: "Alternatives",
    tokens: "tokens",
    api: "API-equiv.",
    quota: "quota",
    unknown: "unknown",
    why: "Why",
    current: "same model as the current thread — delegation is optional",
    belowThreshold: "BELOW THRESHOLD",
    none: "No suitable executor. Check quotas, enabled providers and policy.",
    noneAvailable:
      "No suitable executor: orchestrator_capabilities returned no model that can run a child task. " +
      "Check that providers are connected and signed in in T3 Code.",
    ask: "Reply “ok” (option 1), an option number, or your own choice (model + effort).",
    askNone: "Pick a model and effort yourself, or cancel the task.",
    warnings: "Warnings",
  },
};

function line(c: Candidate, t: (typeof T)["ru"]): string {
  const quota = c.pool.known ? `${pct(c.pool.remaining)} → ~${pct(c.pool.remaining_after)}` : t.unknown;
  const flags = [
    c.below_threshold ? `⚠️ ${t.belowThreshold}` : "",
    c.same_as_current ? `(${t.current})` : "",
  ].filter(Boolean).join(" ");
  // The number shown is the candidate's real `rank`, the same one approve_executor takes.
  return `${c.rank}. ${c.provider} · **${c.label}** · effort **${c.effort}** — fit ${fit(c.fit)} · ~${fmtTokens(c.est_tokens)} ${t.tokens} (${usd(c.est_api_usd)} ${t.api}) · ${t.quota} ${c.pool.label}: ${quota}${flags ? " " + flags : ""}`;
}

export function renderCard(cfg: RouterConfig, rec: Recommendation): string {
  const t = T[cfg.language];
  const out: string[] = [];
  const task = rec.task;
  out.push(`**${t.task}:** ${task.task_type} · ${task.size} · ${t.risk} ${task.risk} (${t.threshold} ${rec.threshold})`);
  if (!rec.candidates.length) {
    out.push(task.available !== undefined && !task.available.length ? t.noneAvailable : t.none);
  } else {
    const [top, ...alts] = rec.candidates;
    out.push(`**${t.recommend}:** ${line(top, t)}`);
    if (top.reasons.length) out.push(`${t.why}: ${top.reasons.join("; ")}.`);
    if (alts.length) {
      out.push(`**${t.alternatives}:**`);
      for (const c of alts) out.push(line(c, t));
    }
  }
  if (rec.warnings.length) out.push(`**${t.warnings}:** ${rec.warnings.join(" ")}`);
  out.push(rec.candidates.length ? t.ask : t.askNone);
  return out.join("\n");
}
