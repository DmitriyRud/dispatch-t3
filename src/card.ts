import type { Candidate, Recommendation, RouterConfig } from "./types.ts";

const fmtTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const pct = (x: number) => `${Math.round(x * 100)}%`;
const usd = (x: number) => (x < 0.01 ? "<$0.01" : `~$${x}`);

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
    ask: "Ответьте «ок», номер альтернативы или свой вариант (модель + effort).",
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
    ask: "Reply “ok”, an alternative number, or your own choice (model + effort).",
    warnings: "Warnings",
  },
};

function line(c: Candidate, t: (typeof T)["ru"]): string {
  const quota = c.pool.known ? `${pct(c.pool.remaining)} → ~${pct(c.pool.remaining_after)}` : t.unknown;
  const flags = [c.below_threshold ? `⚠️ ${t.belowThreshold}` : "", c.same_as_current ? `(${t.current})` : ""].filter(Boolean).join(" ");
  return `${c.provider} · **${c.label}** · effort **${c.effort}** — fit ${c.fit} · ~${fmtTokens(c.est_tokens)} ${t.tokens} (${usd(c.est_api_usd)} ${t.api}) · ${t.quota} ${c.pool.label}: ${quota}${flags ? " " + flags : ""}`;
}

export function renderCard(cfg: RouterConfig, rec: Recommendation): string {
  const t = T[cfg.language];
  const out: string[] = [];
  const task = rec.task;
  out.push(`**${t.task}:** ${task.task_type} · ${task.size} · ${t.risk} ${task.risk} (${t.threshold} ${rec.threshold})`);
  if (!rec.candidates.length) {
    out.push(t.none);
  } else {
    const [top, ...alts] = rec.candidates;
    out.push(`**${t.recommend}:** ${line(top, t)}`);
    if (top.reasons.length) out.push(`${t.why}: ${top.reasons.join("; ")}.`);
    if (alts.length) {
      out.push(`**${t.alternatives}:**`);
      alts.forEach((c, i) => out.push(`${i + 1}. ${line(c, t)}`));
    }
  }
  if (rec.warnings.length) out.push(`**${t.warnings}:** ${rec.warnings.join(" ")}`);
  out.push(t.ask);
  return out.join("\n");
}
