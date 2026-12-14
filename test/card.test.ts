import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { parse } from "yaml";
import { resolveLanguage } from "../src/card.ts";
import { ROOT, buildConfig } from "../src/config.ts";
import { recommend } from "../src/router.ts";
import { poolStatuses } from "../src/store.ts";
import type { LanguageSetting, Recommendation, RouterConfig, TaskInput } from "../src/types.ts";

const now = new Date("2026-11-19T12:00:00Z");
const CYRILLIC = /[а-яА-ЯёЁ]/;
const FIXTURES = join(ROOT, "test", "fixtures", "config");
const task: TaskInput = { task_summary: "fix", task_type: "bugfix", size: "small", risk: "normal" };

let cfg: RouterConfig;
const card = (language: LanguageSetting, t: TaskInput = task): Recommendation => {
  const c = { ...cfg, language };
  return recommend(c, t, { now, pools: poolStatuses(c, { pools: {} }, now), stats: {}, decisionId: "test" });
};

before(async () => {
  const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
  const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
  cfg = buildConfig(raw, bench, undefined, now);
});

describe("approval card language", () => {
  it("a config without a language setting defaults to English", () => {
    const raw = parse(readFileSync(join(FIXTURES, "router.yaml"), "utf8"));
    const bench = parse(readFileSync(join(FIXTURES, "benchmarks.yaml"), "utf8"));
    delete raw.language;
    assert.equal(buildConfig(raw, bench, undefined, now).language, "en");
  });

  it("English card: no Cyrillic, English labels and “ok” prompt", () => {
    const rec = card("en");
    assert.ok(rec.candidates.length > 1);
    assert.doesNotMatch(rec.card_markdown, CYRILLIC);
    assert.match(rec.card_markdown, /risk/);
    assert.match(rec.card_markdown, /Alternatives/);
    assert.match(rec.card_markdown, /Your choice/);
    assert.match(rec.card_markdown, /“ok” \(#1\)/);
    for (const r of rec.candidates.flatMap((c) => c.reasons)) assert.doesNotMatch(r, CYRILLIC);
  });

  it("Russian card: Russian labels and «ок» prompt", () => {
    const rec = card("ru");
    assert.match(rec.card_markdown, /риск/);
    assert.match(rec.card_markdown, /Альтернативы/);
    assert.match(rec.card_markdown, /Ваш выбор/);
    assert.match(rec.card_markdown, /«ок» \(№1\)/);
  });

  it("both languages render the same structure", () => {
    const en = card("en").card_markdown;
    const ru = card("ru").card_markdown;
    const shape = (s: string) =>
      s
        .split("\n")
        .map((l) => (l.replace(/[^|>#\-*]/g, "").length > 0 ? l.charAt(0) : ""))
        .join("");
    assert.equal(shape(en), shape(ru));
  });

  it("empty `available`: both languages explain there is nothing to delegate to", () => {
    const en = card("en", { ...task, available: [] });
    const ru = card("ru", { ...task, available: [] });
    assert.equal(en.candidates.length, 0);
    assert.match(en.card_markdown, /No suitable executor/);
    assert.doesNotMatch(en.card_markdown, CYRILLIC);
    assert.match(ru.card_markdown, /Подходящих исполнителей нет/);
    for (const w of en.warnings) assert.doesNotMatch(w, CYRILLIC);
  });

  it("missing `available`: warning is localised", () => {
    assert.match(card("en").warnings.join(" "), /No `available` list/);
    assert.match(card("ru").warnings.join(" "), /не передан/);
  });

  it("resolveLanguage: call parameter overrides config; auto falls back to config, then en", () => {
    assert.equal(resolveLanguage("en", "ru"), "ru");
    assert.equal(resolveLanguage("ru", "en"), "en");
    assert.equal(resolveLanguage("auto", "ru"), "ru");
    assert.equal(resolveLanguage("auto", "en"), "en");
    assert.equal(resolveLanguage("ru", "auto"), "ru");
    assert.equal(resolveLanguage("en", "auto"), "en");
    assert.equal(resolveLanguage("auto", "auto"), "en");
    assert.equal(resolveLanguage("auto", undefined), "en");
    assert.equal(resolveLanguage("ru", undefined), "ru");
    assert.equal(resolveLanguage("en", undefined), "en");
  });

  it("task.language overrides config language in card, reasons and warnings", () => {
    const ruOverEn = card("en", { ...task, language: "ru" });
    assert.match(ruOverEn.card_markdown, /Ваш выбор/);
    assert.match(ruOverEn.warnings.join(" "), /не передан/);

    const enOverRu = card("ru", { ...task, language: "en" });
    assert.doesNotMatch(enOverRu.card_markdown, CYRILLIC);
    assert.match(enOverRu.card_markdown, /Your choice/);
    assert.match(enOverRu.warnings.join(" "), /No `available` list/);
  });

  it("config language=auto uses task.language and falls back to en when omitted or auto", () => {
    const withRu = card("auto", { ...task, language: "ru" });
    assert.match(withRu.card_markdown, /Ваш выбор/);

    const withEn = card("auto", { ...task, language: "en" });
    assert.doesNotMatch(withEn.card_markdown, CYRILLIC);
    assert.match(withEn.card_markdown, /Your choice/);

    const withAuto = card("auto", { ...task, language: "auto" });
    assert.doesNotMatch(withAuto.card_markdown, CYRILLIC);
    assert.match(withAuto.card_markdown, /Your choice/);

    const withoutParam = card("auto");
    assert.doesNotMatch(withoutParam.card_markdown, CYRILLIC);
    assert.match(withoutParam.card_markdown, /Your choice/);
  });

  it("task.language=auto defers to config language", () => {
    const rec = card("ru", { ...task, language: "auto" });
    assert.match(rec.card_markdown, /Ваш выбор/);
  });
});

it("distinguishes measured scores, estimates and availability in both languages", () => {
  const t = { ...task, available: [{ providerInstanceId: "claudeAgent", model: "claude-opus-5-5" }] };
  const en = card("en", t).card_markdown;
  const ru = card("ru", t).card_markdown;
  assert.match(en, /confirmed \(orchestrator_capabilities\).*estimated rate \(yaml\).*measured .*\d{4}-\d{2}-\d{2}/);
  assert.match(ru, /подтверждено .*оценка цены .*измерено .*\d{4}-\d{2}-\d{2}/);
  const c = structuredClone(cfg);
  delete c.scores["claude-opus-5-5"].swe_bench_pro;
  const m = c.models.find((x) => x.model === "claude-opus-5-5")!;
  m.provisional = true;
  for (const side of ["price.input", "price.output"]) m.origin![side].source = "catalog:litellm";
  for (const language of ["en", "ru"] as const) {
    const result = recommend(c, { ...t, language }, { now, pools: poolStatuses(c, { pools: {} }, now), stats: {} });
    assert.match(
      result.card_markdown,
      language === "en"
        ? /listed rate .*estimated prior .*imputed swe_bench_pro/
        : /тариф .*оценочный приор .*по приору swe_bench_pro/,
    );
    assert.doesNotMatch(result.card_markdown, /swe_bench_pro \d/);
  }
});
