/**
 * lib/rules-eval-core.mjs — deterministic, zero-token job evaluation.
 *
 * The rule-based replacement for the LLM A-G evaluation (`modes/oferta.md`,
 * `ollama-eval.mjs`, `gemini-eval.mjs`, `openai-eval.mjs`). No network call and
 * no model call: every number in the report comes from regex and set
 * comparison over three inputs, the JD text, `cv.md` and `config/profile.yml`.
 * The same input always produces the same report.
 *
 * It scores the five dimensions `modes/_shared.md` defines (CV match, North
 * Star, Comp, Cultural signals, Red flags), each 1-5 or unknown, combines the
 * known ones with configurable weights into the 1-5 Global Score, and maps the
 * score to `final_decision` through `lib/score-action.mjs`, the repo's only
 * score-to-action table. The report keeps the A-H heading layout, the header
 * fields, `## Keywords extracted`, the verbatim JD archive and the
 * `## Machine Summary` YAML, so the tracker merge, the dashboard and every
 * downstream script read it like any other report.
 *
 * Tuning lives in `config/profile.yml` under `rules_eval:` (see
 * `config/profile.example.yml`). Every key is optional.
 *
 * What a rules engine cannot do, and does not pretend to: company research,
 * market salary data, story selection, cover letters. Those blocks say so and
 * point at the command that does the work, instead of inventing content.
 */

import { extractJdSkillsByClass, classifySkillGaps } from '../jd-skill-gap.mjs';
import { extractSkills, DISPLAY } from '../skill-extract.mjs';
import {
  detectTitle, scoreTitle, profileTargets, extractJdComp, profileFloor, scoreComp,
  normalizeRoleTitle, UNKNOWN_SCORE,
} from '../prescore.mjs';
import { parseYearsRequirement } from '../jd-years.mjs';
import { bandForScore, recommendationFor } from './score-action.mjs';
import { withJdArchiveSection } from './jd-archive-section.mjs';

export const ENGINE_NAME = 'rules';
export const ENGINE_LABEL = 'Rules engine (deterministic, no LLM)';

/** Default dimension weights. Renormalized over the dimensions with evidence. */
export const DEFAULT_WEIGHTS = Object.freeze({
  cv_match: 0.35,
  north_star: 0.25,
  comp: 0.15,
  culture: 0.15,
  red_flags: 0.10,
});

/** Region words that make a posting location open to any European applicant. */
export const DEFAULT_ELIGIBLE = Object.freeze(['Europe', 'EU', 'European Union', 'EMEA', 'Anywhere', 'Worldwide', 'Global']);

/** Global score cap when the posting location is outside the user's eligible regions: Consider at most. */
export const GEO_CAP = 3.4;

/** Global score cap when a hard stop (dealbreaker) fires. */
export const HARD_STOP_CAP = 2.0;

const round1 = (n) => Math.round(n * 10) / 10;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ── Config ───────────────────────────────────────────────────────────

function list(value) {
  if (value === undefined || value === null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.map((v) => String(v ?? '').trim()).filter(Boolean);
}

/**
 * Normalize `profile.rules_eval` into a complete config object.
 * Unknown or malformed values fall back to defaults; nothing here throws.
 */
export function resolveRulesConfig(profile) {
  const raw = (profile && typeof profile === 'object' && profile.rules_eval && typeof profile.rules_eval === 'object')
    ? profile.rules_eval : {};
  const weights = { ...DEFAULT_WEIGHTS };
  if (raw.weights && typeof raw.weights === 'object') {
    for (const key of Object.keys(DEFAULT_WEIGHTS)) {
      const n = Number(raw.weights[key]);
      if (Number.isFinite(n) && n >= 0) weights[key] = n;
    }
  }
  const workModes = ['remote', 'hybrid', 'onsite'];
  const workMode = list(raw.work_mode).map((m) => m.toLowerCase().replace(/[-\s]/g, '')).map((m) => (m === 'onsite' || m === 'office' ? 'onsite' : m))
    .filter((m) => workModes.includes(m));
  const years = Number(raw.experience_years);
  return {
    weights,
    mustHaveSkills: list(raw.must_have_skills),
    niceSkills: list(raw.bonus_skills),
    avoidSkills: list(raw.avoid_skills),
    dealbreakers: list(raw.dealbreakers),
    redFlags: list(raw.red_flags),
    positiveKeywords: list(raw.positive_keywords),
    workMode, // empty = no preference
    locations: list(raw.locations ?? profile?.location?.city),
    eligibleLocations: list(raw.eligible_locations).length
      ? list(raw.eligible_locations)
      : [...list(profile?.location?.country), ...list(profile?.location?.authorized_in), ...list(raw.locations), ...DEFAULT_ELIGIBLE],
    experienceYears: Number.isFinite(years) && years >= 0 ? years : null,
    targetSeniority: list(raw.target_seniority).map((s) => s.toLowerCase()),
    geoCap: Number.isFinite(Number(raw.geo_restricted_cap)) ? clamp(Number(raw.geo_restricted_cap), 0, 5) : GEO_CAP,
    strictWorkMode: raw.strict_work_mode === true,
    strictLocation: raw.strict_location === true,
    hardStopCap: Number.isFinite(Number(raw.hard_stop_cap)) ? clamp(Number(raw.hard_stop_cap), 0, 5) : HARD_STOP_CAP,
  };
}

// ── Text helpers ─────────────────────────────────────────────────────

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word, case-insensitive phrase test. */
export function mentions(text, phrase) {
  const p = String(phrase ?? '').trim();
  if (!p) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`, 'iu').test(String(text ?? ''));
}

/** First line of `text` containing `re`, trimmed and capped, as a verbatim quote. */
function quoteLine(text, re) {
  for (const line of String(text ?? '').split('\n')) {
    if (re.test(line)) return line.trim().replace(/\s+/g, ' ').slice(0, 200);
  }
  return null;
}

function phraseRe(phrase) {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(phrase)}(?![\\p{L}\\p{N}])`, 'iu');
}

const display = (skill) => DISPLAY?.[skill] ?? skill;

// ── Detection ────────────────────────────────────────────────────────

const COMPANY_LABEL_RE = /^\s*(?:\*\*)?(?:company|employer|organi[sz]ation|empresa|unternehmen)(?:\*\*)?\s*[:\-–]\s*(?:\*\*)?(.+?)(?:\*\*)?\s*$/im;
const ABOUT_RE = /^\s*#{0,6}\s*about\s+(?!us\b|the\s+(?:role|team|job|position)\b|you\b|this\b)([A-Z][\w&.'\- ]{1,50}?)\s*:?\s*$/m;
const AT_RE = /\b(?:join|at)\s+([A-Z][\w&.'\-]+(?:\s+[A-Z][\w&.'\-]+){0,3})(?=[,.!\s])/;

export function detectCompany(jdText, explicit = null) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const text = String(jdText ?? '');
  const labelled = COMPANY_LABEL_RE.exec(text);
  if (labelled && labelled[1].trim().length <= 80) return labelled[1].trim();
  const about = ABOUT_RE.exec(text);
  if (about) return about[1].trim();
  const at = AT_RE.exec(text.slice(0, 3000));
  if (at && !/^(?:The|Our|We|This|A|An)$/.test(at[1])) return at[1].trim();
  return null;
}

/** Work arrangement stated by the posting: remote | hybrid | onsite | null. */
export function detectWorkMode(jdText, location = null) {
  const t = String(jdText ?? '');
  // The posting's own location field outranks prose: "Germany (Remote)" is a
  // remote role even when the body mentions an office or in-person offsites.
  const loc = String(location ?? '');
  if (/\bhybrid\b/i.test(loc)) return { mode: 'hybrid', quote: loc };
  if (/\bremote\b/i.test(loc)) return { mode: 'remote', quote: loc };
  const hybrid = /\bhybrid\b|\b\d\s*(?:days?|x)\s*(?:a|per|\/)\s*week\s+(?:in|at)\s+(?:the\s+)?office\b/i.test(t);
  const onsite = /\b(?:on[-\s]?site|in[-\s]office|office[-\s]based|in[-\s]person)\b(?![-\s]*(?:optional|events?|offsites?|meetups?))/i.test(t)
    && !/\bno\s+on[-\s]?site\b/i.test(t);
  const remote = /\b(?:fully\s+remote|100%\s+remote|remote[-\s](?:first|friendly|ok)|remote\b|work\s+from\s+(?:home|anywhere)|telecommut)/i.test(t)
    && !/\b(?:not|no)\s+(?:a\s+)?remote\b|\bremote\s+(?:is\s+)?not\s+(?:possible|available|an\s+option)\b/i.test(t);
  if (hybrid) return { mode: 'hybrid', quote: quoteLine(t, /\bhybrid\b|days?.{0,20}office/i) };
  if (remote && !onsite) return { mode: 'remote', quote: quoteLine(t, /remote|work\s+from/i) };
  if (onsite) return { mode: 'onsite', quote: quoteLine(t, /on[-\s]?site|in[-\s]office|office[-\s]based|in[-\s]person/i) };
  if (remote) return { mode: 'remote', quote: quoteLine(t, /remote|work\s+from/i) };
  return { mode: null, quote: null };
}

const SPONSOR_NO_RE = /\b(?:(?:unable|not able|cannot|can't|won't|will not|do(?:es)? not|no)\s+(?:to\s+)?(?:offer\s+|provide\s+)?(?:visa\s+)?sponsor(?:ship)?|without\s+(?:the\s+need\s+for\s+)?(?:visa\s+)?sponsorship|must\s+(?:already\s+)?(?:be\s+)?(?:authori[sz]ed|eligible)\s+to\s+work|no\s+visa\s+sponsorship)\b/i;
const SPONSOR_YES_RE = /\b(?:visa\s+sponsorship\s+(?:is\s+)?(?:available|provided|offered)|(?:we|will)\s+(?:can\s+)?sponsor\s+visas?|relocation\s+(?:support|package|assistance)|sponsorship\s+available)\b/i;

export function detectWorkAuth(jdText, profile) {
  const t = String(jdText ?? '');
  const needs = profile?.location?.needs_sponsorship;
  if (needs === false) return { tier: 'not_needed', label: '➖ Not needed', quote: null };
  const no = quoteLine(t, SPONSOR_NO_RE);
  if (no && needs === true) return { tier: 'no_sponsorship', label: '⛔ No sponsorship', quote: no };
  const yes = quoteLine(t, SPONSOR_YES_RE);
  if (yes) return { tier: 'sponsors', label: '✅ Sponsors', quote: yes };
  return { tier: 'unstated', label: '⚠️ Unstated', quote: no };
}

const SENIORITY_PATTERNS = [
  ['intern', /\b(?:intern(?:ship)?|trainee|praktikum|werkstudent)\b/i],
  ['junior', /\b(?:junior|jr\.?|entry[-\s]level|graduate|associate)\b/i],
  ['mid', /\b(?:mid[-\s]?level|intermediate)\b/i],
  ['senior', /\b(?:senior|sr\.?)\b/i],
  ['lead', /\b(?:lead|tech\s+lead|team\s+lead)\b/i],
  ['staff', /\b(?:staff|principal|distinguished)\b/i],
  ['manager', /\b(?:manager|head\s+of|director|vp|vice\s+president)\b/i],
];
const SENIORITY_RANK = { intern: 0, junior: 1, mid: 2, senior: 3, lead: 4, staff: 5, manager: 5 };

export function detectSeniority(title) {
  for (const [level, re] of [...SENIORITY_PATTERNS].reverse()) {
    if (re.test(String(title ?? ''))) return level;
  }
  return null;
}

// Built-in red-flag phrases: rules the posting itself states. Quoted verbatim.
const BUILTIN_RED_FLAGS = [
  { id: 'candidate_fee', re: /\b(?:registration|training|application|processing)\s+fee\b|\bpay\s+(?:a|an|the)\s+(?:\w+\s+)?fee\b/i, label: 'posting asks the candidate to pay a fee', severity: 2 },
  { id: 'unpaid', re: /\bunpaid\b|\bno\s+(?:salary|compensation|pay)\b|\bequity[-\s]only\b/i, label: 'role is unpaid or equity-only', severity: 2 },
  { id: 'commission_only', re: /\bcommission[-\s]only\b|\b100%\s+commission\b/i, label: 'commission-only pay', severity: 2 },
  { id: 'fixed_term', re: /\b(?:fixed[-\s]term|temporary\s+(?:contract|position)|\d+[-\s]month\s+contract)\b/i, label: 'fixed-term contract', severity: 0.5 },
  { id: 'rockstar', re: /\b(?:rock\s?star|ninja|wear\s+many\s+hats|work\s+hard[,\s]+play\s+hard|fast[-\s]paced\s+environment|like\s+a\s+family)\b/i, label: 'culture red-flag wording', severity: 0.5 },
  { id: 'overtime', re: /\b(?:unpaid\s+overtime|available\s+24\/7|on[-\s]call\s+24\/7|weekends?\s+required|long\s+hours)\b/i, label: 'overtime / availability expectations', severity: 1 },
];

// ── Dimensions ───────────────────────────────────────────────────────

function unknownDim(evidence) {
  return { score: null, unknown: true, status: 'unknown', evidence };
}
function dim(score, evidence, status = 'supported') {
  return { score: clamp(round1(score), 1, 5), unknown: false, status, evidence };
}

/** CV match: required-skill coverage, then whole-JD skill overlap as fallback. */
export function scoreCvMatch(jdText, cvText, cfg) {
  if (!String(cvText ?? '').trim()) {
    return { ...unknownDim('no cv.md to compare against'), rows: [], keywords: [], missing: [], present: [] };
  }
  const { required, preferred } = extractJdSkillsByClass(jdText);
  const jdCanon = [...extractSkills(jdText)];
  const cvCanon = extractSkills(cvText);

  const rows = [];
  let coverage = null;
  let evidence;
  let status = 'supported';

  if (required.length > 0) {
    const req = classifySkillGaps(required, cvText);
    const covered = req.existing.length + req.supportedByResume.length;
    coverage = covered / required.length;
    evidence = `cv.md covers ${covered} of ${required.length} must-have skills (${Math.round(coverage * 100)}%)`;
    for (const s of req.existing) rows.push({ requirement: s, importance: 'high', evidence: 'structural', match: 'strong' });
    for (const s of req.supportedByResume) rows.push({ requirement: s, importance: 'high', evidence: 'structural', match: 'partial' });
    for (const s of req.gap) rows.push({ requirement: s, importance: 'high', evidence: 'structural', match: 'missing' });
    if (preferred.length > 0) {
      const pref = classifySkillGaps(preferred, cvText);
      const pc = (pref.existing.length + pref.supportedByResume.length) / preferred.length;
      // Nice-to-haves move coverage by at most 10 points either way.
      coverage = clamp(coverage + (pc - 0.5) * 0.2, 0, 1);
      evidence += `; ${pref.existing.length + pref.supportedByResume.length} of ${preferred.length} nice-to-haves`;
      for (const s of pref.existing) rows.push({ requirement: s, importance: 'preferred', evidence: 'structural', match: 'strong' });
      for (const s of pref.supportedByResume) rows.push({ requirement: s, importance: 'preferred', evidence: 'structural', match: 'partial' });
      for (const s of pref.gap) rows.push({ requirement: s, importance: 'preferred', evidence: 'structural', match: 'missing' });
    }
  } else if (jdCanon.length > 0) {
    const hit = jdCanon.filter((s) => cvCanon.has(s));
    coverage = hit.length / jdCanon.length;
    status = 'partial';
    evidence = `no must-have section recognized; cv.md mentions ${hit.length} of ${jdCanon.length} skills named in the posting (${Math.round(coverage * 100)}%)`;
    for (const s of jdCanon) rows.push({ requirement: display(s), importance: 'meaningful', evidence: 'structural', match: cvCanon.has(s) ? 'strong' : 'missing' });
  }

  // User-declared skills: must-haves the JD names but the CV lacks are not the
  // CV's fault; skills the user wants to avoid count against the posting.
  const adjustments = [];
  let bonus = 0;
  const niceHits = cfg.niceSkills.filter((s) => mentions(jdText, s));
  if (niceHits.length) { bonus += Math.min(0.5, 0.25 * niceHits.length); adjustments.push(`+ bonus skills in JD: ${niceHits.join(', ')}`); }
  const avoidHits = cfg.avoidSkills.filter((s) => mentions(jdText, s));
  if (avoidHits.length) { bonus -= Math.min(1, 0.5 * avoidHits.length); adjustments.push(`- avoid-skills in JD: ${avoidHits.join(', ')}`); }

  const keywords = [...new Set([...required, ...preferred, ...jdCanon.map(display)])].slice(0, 20);
  const present = keywords.filter((k) => cvCanon.has(k.toLowerCase()) || mentions(cvText, k));
  const missing = keywords.filter((k) => !present.includes(k));

  if (coverage === null) {
    if (adjustments.length === 0) {
      return { ...unknownDim('no skills could be extracted from the posting'), rows, keywords, missing, present };
    }
    return { ...dim(3 + bonus, adjustments.join('; '), 'partial'), rows, keywords, missing, present };
  }
  // 0% → 1, 100% → 5, linear.
  const base = 1 + 4 * coverage;
  const ev = adjustments.length ? `${evidence}; ${adjustments.join('; ')}` : evidence;
  return { ...dim(base + bonus, ev, status), rows, keywords, missing, present };
}

/** North Star: title vs target roles/archetypes, plus seniority and years. */
export function scoreNorthStar(title, profile, cfg, jdText) {
  const targets = profileTargets(profile);
  const t = scoreTitle(title, targets);
  const notes = [t.evidence];
  let score = t.unknown ? null : t.score;
  let status = t.unknown ? 'unknown' : 'supported';

  // Seniority vs what the user targets.
  const level = detectSeniority(title);
  let targetLevels = cfg.targetSeniority;
  if (!targetLevels.length) {
    const fromTargets = [...targets.primary].map(detectSeniority).filter(Boolean);
    targetLevels = [...new Set(fromTargets)];
  }
  let seniorityGap = 0;
  if (level && targetLevels.length) {
    const want = targetLevels.map((l) => SENIORITY_RANK[l]).filter((n) => n !== undefined);
    if (want.length) {
      const nearest = Math.min(...want.map((w) => Math.abs(w - SENIORITY_RANK[level])));
      seniorityGap = nearest;
      if (nearest >= 2) notes.push(`seniority "${level}" is ${nearest} levels from target (${targetLevels.join('/')})`);
      else if (nearest === 0) notes.push(`seniority "${level}" matches target`);
    }
  }
  if (score !== null && seniorityGap >= 2) score -= Math.min(2, seniorityGap - 1);

  // Years of experience required vs the user's.
  let yearsNote = null;
  if (cfg.experienceYears !== null) {
    const req = parseYearsRequirement(jdText);
    if (req.status === 'stated' && Number.isFinite(req.min)) {
      const gap = req.min - cfg.experienceYears;
      if (gap > 2) { yearsNote = `requires ${req.display} years, you have ${cfg.experienceYears}`; if (score !== null) score -= gap > 4 ? 1.5 : 0.75; }
      else if (req.max !== null && cfg.experienceYears - req.max > 5) { yearsNote = `asks ${req.display} years, you have ${cfg.experienceYears} (likely under-levelled)`; if (score !== null) score -= 0.5; }
      else yearsNote = `requires ${req.display} years, you have ${cfg.experienceYears}`;
      notes.push(yearsNote);
    }
  }

  // User positive keywords anywhere in the JD nudge alignment up.
  const pos = cfg.positiveKeywords.filter((k) => mentions(jdText, k));
  if (pos.length) {
    notes.push(`positive keywords: ${pos.join(', ')}`);
    score = (score ?? 3) + Math.min(1, 0.25 * pos.length);
    if (status === 'unknown') status = 'partial';
  }

  if (score === null) return { ...unknownDim(notes.join('; ')), level, seniorityGap };
  return { ...dim(score, notes.join('; '), status), level, seniorityGap };
}

/** Comp: posting's stated pay vs `compensation.minimum` / `target_range`. */
export function scoreCompensation(jdText, profile) {
  const comp = extractJdComp(jdText);
  const r = scoreComp(comp, profileFloor(profile));
  const figures = (comp?.annual ?? []).filter((f) => !f.nonSalary && (f.max ?? f.min ?? 0) >= 1000).map((f) => f.raw).filter(Boolean);
  const advertised = figures.length ? [...new Set(figures)].join(', ') : null;
  if (r.unknown) return { ...unknownDim(r.evidence), advertised };
  return { ...dim(r.score, r.evidence), advertised };
}

/** Culture: work mode and location vs preference, plus positive culture signals. */
export function scoreCulture(jdText, profile, cfg, location = null) {
  const wm = detectWorkMode(jdText, location);
  const notes = [];
  let score = null;
  let fail = false;

  if (wm.mode && cfg.workMode.length) {
    if (cfg.workMode.includes(wm.mode)) { score = 5; notes.push(`work mode "${wm.mode}" matches preference`); }
    else if (wm.mode === 'hybrid' && cfg.workMode.includes('remote')) { score = 3; notes.push('hybrid where remote is preferred'); }
    else { score = 1.5; fail = true; notes.push(`work mode "${wm.mode}" not in preference (${cfg.workMode.join('/')})`); }
  } else if (wm.mode) {
    notes.push(`work mode: ${wm.mode} (no preference set in rules_eval.work_mode)`);
  }

  if (cfg.locations.length && wm.mode !== 'remote') {
    const hit = cfg.locations.find((l) => mentions(jdText, l));
    if (hit) { score = Math.max(score ?? 0, 4); notes.push(`location "${hit}" matches`); }
  }

  const good = [
    [/\b(?:4[-\s]day\s+(?:work\s*)?week|flexible\s+(?:hours|working)|async)\b/i, 'flexible hours / async'],
    [/\b(?:learning\s+budget|education\s+budget|conference\s+budget|training\s+budget)\b/i, 'learning budget'],
    [/\b(?:parental\s+leave|paid\s+time\s+off|unlimited\s+pto|\d{2}\s+days\s+(?:of\s+)?(?:vacation|holiday|pto))\b/i, 'leave benefits'],
    [/\b(?:equity|stock\s+options|esop|rsus?)\b/i, 'equity'],
  ].filter(([re]) => re.test(jdText)).map(([, l]) => l);
  if (good.length) {
    notes.push(`positive signals: ${good.join(', ')}`);
    score = score === null ? 3 + Math.min(1, 0.35 * good.length) : score + (fail ? 0 : Math.min(0.5, 0.2 * good.length));
  }

  if (score === null) return { ...unknownDim(notes.length ? notes.join('; ') : 'posting states no work mode, location match or culture signals'), workMode: wm, verdict: 'not_evaluated' };
  const s = clamp(score, 1, 5);
  return { ...dim(s, notes.join('; '), cfg.workMode.length ? 'supported' : 'partial'), workMode: wm, verdict: fail ? 'fail' : s >= 3.5 ? 'pass' : 'caution' };
}

/** Red flags: user dealbreakers (hard stops), user red flags, built-in patterns. */
/**
 * The posting's own location line: `--location`, else a `Location:` label in
 * the first lines of the JD. null when neither states one.
 */
export function postingLocation(jdText, explicit = null) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const head = String(jdText ?? '').split('\n').slice(0, 15).join('\n');
  const m = /^\s*(?:\*\*)?(?:location|locations|standort|job location)(?:\*\*)?\s*:\s*(?:\*\*)?(.+?)\s*$/im.exec(head);
  return m && m[1].trim().length <= 300 ? m[1].trim() : null;
}

/**
 * Whether the stated location is open to the user: it names one of
 * `eligible_locations` (default: profile country, authorized_in, and
 * Europe-wide words). A location naming only other countries is a
 * geo restriction, the common "Remote - Poland" case. No location stated is
 * unknown, never a restriction.
 */
export function checkLocation(location, cfg) {
  if (!location) return { status: 'unknown', location: null };
  const hit = cfg.eligibleLocations.find((l) => mentions(location, l));
  return hit ? { status: 'eligible', location, match: hit } : { status: 'restricted', location };
}

export function scoreRedFlags(jdText, cfg, workAuth, northStar, geo = { status: 'unknown' }, workMode = null) {
  const hardStops = [];
  const soft = [];
  // strict_work_mode / strict_location turn a preference into a requirement.
  if (cfg.strictWorkMode && cfg.workMode.length && workMode?.mode && !cfg.workMode.includes(workMode.mode)) {
    hardStops.push({ id: 'hybrid_required', label: `work mode "${workMode.mode}" (you require ${cfg.workMode.join('/')})`, quote: workMode.quote });
  }
  if (cfg.strictLocation && geo.status === 'restricted') {
    hardStops.push({ id: 'geo_restriction', label: `location "${geo.location}" is outside your eligible regions`, quote: geo.location });
  } else if (geo.status === 'restricted') soft.push({ id: 'geo_restriction', label: `location "${geo.location}" is outside your eligible regions`, severity: 2, quote: geo.location });
  for (const d of cfg.dealbreakers) {
    if (mentions(jdText, d)) hardStops.push({ id: 'dealbreaker', label: `dealbreaker "${d}"`, quote: quoteLine(jdText, phraseRe(d)) });
  }
  if (workAuth.tier === 'no_sponsorship') hardStops.push({ id: 'geo_restriction', label: 'no visa sponsorship and you need it', quote: workAuth.quote });
  for (const f of cfg.redFlags) {
    if (mentions(jdText, f)) soft.push({ id: 'user_red_flag', label: `red flag "${f}"`, severity: 1, quote: quoteLine(jdText, phraseRe(f)) });
  }
  for (const f of BUILTIN_RED_FLAGS) {
    const q = quoteLine(jdText, f.re);
    if (q) soft.push({ id: f.id, label: f.label, severity: f.severity, quote: q });
  }
  if (northStar.seniorityGap >= 3) soft.push({ id: 'seniority_mismatch', label: `seniority "${northStar.level}" far from target`, severity: 1, quote: null });

  const penalty = soft.reduce((a, f) => a + f.severity, 0) + hardStops.length * 3;
  const score = clamp(5 - penalty, 1, 5);
  const evidence = [...hardStops.map((h) => `HARD STOP: ${h.label}`), ...soft.map((f) => f.label)].join('; ') || 'no red flags matched';
  return { ...dim(score, evidence), hardStops, soft };
}

/** Block G, text-only: deterministic legitimacy tier. */
export function assessLegitimacy(jdText, redFlags) {
  const words = String(jdText ?? '').split(/\s+/).filter(Boolean).length;
  const signals = [];
  if (redFlags.soft.some((f) => f.id === 'candidate_fee')) signals.push('asks the candidate for a fee');
  if (words < 80) signals.push(`very short posting (${words} words)`);
  if (!/\b(?:responsibilit|what you(?:'ll| will) do|you will|your role|tasks|aufgaben)\b/i.test(jdText)) signals.push('no responsibilities section');
  if (!/\b(?:requirements?|qualifications?|you have|we(?:'re| are) looking for|must have|profile|anforderungen)\b/i.test(jdText)) signals.push('no requirements section');
  if (/\b(?:urgent(?:ly)?\s+hiring|immediate\s+start|whatsapp|telegram)\b/i.test(jdText)) signals.push('urgency / off-platform contact wording');
  let tier = 'High Confidence';
  if (signals.includes('asks the candidate for a fee') || signals.length >= 3) tier = 'Suspicious';
  else if (signals.length >= 1) tier = 'Proceed with Caution';
  return { tier, signals, words };
}

// ── Global ───────────────────────────────────────────────────────────

export function combine(dims, weights, { hardStop = false, hardStopCap = HARD_STOP_CAP } = {}) {
  let sum = 0;
  let wsum = 0;
  for (const [key, d] of Object.entries(dims)) {
    if (d.unknown) continue;
    const w = weights[key] ?? 0;
    sum += w * d.score;
    wsum += w;
  }
  // No evidence at all: neutral 3.0, which lands in Consider, never Apply.
  let score = wsum > 0 ? sum / wsum : 3.0;
  if (hardStop) score = Math.min(score, hardStopCap);
  return clamp(round1(score), 1, 5);
}

function confidenceTier(dims, hasJd) {
  const statuses = Object.values(dims).map((d) => d.status);
  const unknowns = statuses.filter((s) => s === 'unknown').length;
  if (!hasJd || dims.cv_match.status === 'unknown' || dims.north_star.status === 'unknown' || unknowns >= 2) return 'Low';
  if (statuses.some((s) => s !== 'supported')) return 'Medium';
  return 'High';
}

function archetypeFor(title, profile) {
  const archetypes = (profile?.target_roles?.archetypes ?? []).filter((a) => a && typeof a === 'object' && a.name);
  if (!title) return 'Not a target — no close match';
  const jd = normalizeRoleTitle(title);
  let best = null;
  let bestShared = 0;
  for (const a of archetypes) {
    const shared = normalizeRoleTitle(a.name).tokens.filter((tok) => jd.tokens.includes(tok)).length;
    if (shared > bestShared) { best = a.name; bestShared = shared; }
  }
  if (best) return best;
  for (const p of profile?.target_roles?.primary ?? []) {
    if (scoreTitle(title, { primary: [p], archetypes: [] }).score >= 3) return p;
  }
  return 'Not a target — no close match';
}

/**
 * Evaluate one posting. Pure: no I/O.
 *
 * @param {object} input
 * @param {string} input.jdText
 * @param {string} [input.cvText]
 * @param {object|null} [input.profile] - parsed config/profile.yml
 * @param {string|null} [input.title]
 * @param {string|null} [input.company]
 * @returns {object} evaluation
 */
export function evaluate({ jdText, cvText = '', profile = null, title = null, company = null, location = null }) {
  const jd = String(jdText ?? '');
  const cfg = resolveRulesConfig(profile);
  const detectedCompany = detectCompany(jd, company);
  let detectedTitle = null;
  try { detectedTitle = detectTitle(jd, title, detectedCompany); } catch { detectedTitle = title || null; }
  // A title is a short line; anything longer is collapsed body text.
  if (detectedTitle && !title && (detectedTitle.length > 100 || /\n/.test(detectedTitle))) detectedTitle = null;

  const workAuth = detectWorkAuth(jd, profile);
  const cv = scoreCvMatch(jd, cvText, cfg);
  const ns = scoreNorthStar(detectedTitle, profile, cfg, jd);
  const comp = scoreCompensation(jd, profile);
  const culture = scoreCulture(jd, profile, cfg, postingLocation(jd, location));
  const geoLocation = postingLocation(jd, location);
  // A title such as "... - EMEA Remote" widens a location that names one city.
  const geo = checkLocation(geoLocation, cfg);
  if (geo.status === 'restricted' && detectedTitle && checkLocation(detectedTitle, cfg).status === 'eligible') {
    Object.assign(geo, { status: 'eligible', match: 'title' });
  }
  const red = scoreRedFlags(jd, cfg, workAuth, ns, geo, culture.workMode);

  // Must-have skills the user declared: missing from the JD is not a gap, but
  // the user can make them a requirement for applying.
  const missingMust = cfg.mustHaveSkills.filter((s) => !mentions(jd, s));
  if (cfg.mustHaveSkills.length && missingMust.length === cfg.mustHaveSkills.length) {
    red.soft.push({ id: 'tech_stack_mismatch', label: `none of your must-have skills (${cfg.mustHaveSkills.join(', ')}) appear in the posting`, severity: 1.5, quote: null });
    red.score = clamp(round1(red.score - 1.5), 1, 5);
    red.evidence = red.evidence === 'no red flags matched' ? red.soft.at(-1).label : `${red.evidence}; ${red.soft.at(-1).label}`;
  }

  const dims = { cv_match: cv, north_star: ns, comp, culture, red_flags: red };
  const hardStop = red.hardStops.length > 0;
  const legitimacy = assessLegitimacy(jd, red);
  let score = combine(dims, cfg.weights, { hardStop, hardStopCap: cfg.hardStopCap });
  if (geo.status === 'restricted') score = Math.min(score, cfg.geoCap);
  const decision = recommendationFor(score, { hardStop, suspicious: legitimacy.tier === 'Suspicious' }) ?? 'Skip';
  const band = bandForScore(score);

  const discardReasons = [];
  if (decision === 'Skip' || decision === 'Consider') {
    if (!comp.unknown && comp.score < 3) discardReasons.push('salary_too_low');
    if (culture.verdict === 'fail') discardReasons.push(culture.workMode.mode === 'onsite' || culture.workMode.mode === 'hybrid' ? 'hybrid_required' : 'company_culture');
    if (!cv.unknown && cv.score < 3) discardReasons.push('tech_stack_mismatch');
    if (ns.seniorityGap >= 2) discardReasons.push('seniority_mismatch');
    if (workAuth.tier === 'no_sponsorship' || geo.status === 'restricted') discardReasons.push('geo_restriction');
    for (const h of red.hardStops) if (h.id === 'dealbreaker') discardReasons.push(h.label);
  }

  const strengths = [];
  if (!cv.unknown && cv.score >= 4) strengths.push(cv.evidence);
  if (!ns.unknown && ns.score >= 4) strengths.push(`title fit: ${ns.evidence}`);
  if (!comp.unknown && comp.score >= 4) strengths.push(`comp: ${comp.evidence}`);
  if (!culture.unknown && culture.score >= 4) strengths.push(`culture: ${culture.evidence}`);

  const softGaps = [
    ...cv.rows.filter((r) => r.match === 'missing' && r.importance === 'high').map((r) => `missing must-have: ${r.requirement}`),
    ...red.soft.map((f) => f.label),
  ].slice(0, 8);

  const confidence = confidenceTier(dims, jd.trim().length > 0);
  const confidenceGaps = Object.entries(dims).filter(([, d]) => d.unknown).map(([k]) => ({
    cv_match: 'Add a must-have skills section to cv.md or check the JD requirements by hand',
    north_star: 'Set target_roles in config/profile.yml or pass --title',
    comp: 'Posting states no comparable salary; check the band before the first interview',
    culture: 'Set rules_eval.work_mode / locations in config/profile.yml',
    red_flags: 'Red flags could not be checked',
  }[k])).slice(0, 3);

  const riskLevel = hardStop || legitimacy.tier === 'Suspicious' ? 'High' : (red.soft.length >= 2 || legitimacy.tier !== 'High Confidence') ? 'Medium' : 'Low';
  const positioning = ns.unknown ? 'unknown'
    : ns.score < 2.5 ? 'out_of_scope'
      : ns.seniorityGap >= 1 && SENIORITY_RANK[ns.level] > Math.max(...(cfg.targetSeniority.length ? cfg.targetSeniority : ['senior']).map((l) => SENIORITY_RANK[l] ?? 3)) ? 'challenge'
        : ns.seniorityGap >= 1 ? 'safety_net' : 'target';

  return {
    engine: ENGINE_NAME,
    company: detectedCompany || 'Unknown',
    role: detectedTitle || 'Unknown',
    archetype: archetypeFor(detectedTitle, profile),
    score,
    band: band?.label ?? null,
    decision,
    hardStop,
    dims,
    geo,
    workAuth,
    legitimacy,
    confidence,
    confidenceGaps,
    riskLevel,
    positioning,
    strengths,
    softGaps,
    discardReasons: [...new Set(discardReasons)],
    keywords: cv.keywords,
    keywordPresent: cv.present,
    keywordMissing: cv.missing,
    weights: cfg.weights,
    unknownScore: UNKNOWN_SCORE,
  };
}

// ── Report rendering ─────────────────────────────────────────────────

const yq = (v) => (v === null || v === undefined ? 'null' : JSON.stringify(String(v)));
const ylist = (arr, indent = '  ') => (arr.length ? '\n' + arr.map((v) => `${indent}- ${yq(v)}`).join('\n') : ' []');
const fmt = (d) => (d.unknown ? 'unknown' : `${d.score.toFixed(1)}/5`);
const MATCH_ICON = { strong: '✅ Strong', partial: '⚠️ Partial', missing: '❌ Missing', na: '➖ N/A' };
const DIM_LABEL = { cv_match: 'CV match', north_star: 'North Star alignment', comp: 'Compensation', culture: 'Cultural signals', red_flags: 'Red flags' };

function verdictSentence(ev) {
  const lead = ev.hardStop ? `Skip: ${ev.dims.red_flags.hardStops.map((h) => h.label).join('; ')}.`
    : `${ev.decision} (${ev.band}, ${ev.score.toFixed(1)}/5).`;
  const best = Object.entries(ev.dims).filter(([, d]) => !d.unknown).sort((a, b) => b[1].score - a[1].score)[0];
  const worst = Object.entries(ev.dims).filter(([, d]) => !d.unknown).sort((a, b) => a[1].score - b[1].score)[0];
  const parts = [lead];
  if (best) parts.push(`Strongest: ${DIM_LABEL[best[0]]} ${fmt(best[1])}.`);
  if (worst && worst !== best) parts.push(`Weakest: ${DIM_LABEL[worst[0]]} ${fmt(worst[1])}.`);
  return parts.join(' ');
}

/**
 * Render the full report markdown (without the JD archive, which the caller
 * appends with `withJdArchiveSection`, and with the Machine Summary last).
 */
export function renderReport(ev, { date, url = '', toolLabel = ENGINE_LABEL, jdText = '' } = {}) {
  const d = ev.dims;
  const rows = [...d.cv_match.rows].sort((a, b) => {
    const order = { critical: 0, high: 1, meaningful: 2, preferred: 3, low_signal: 4 };
    const mo = { missing: 0, partial: 1, strong: 2, na: 3 };
    return (order[a.importance] - order[b.importance]) || (mo[a.match] - mo[b.match]);
  });
  const shown = rows.slice(0, 12);
  const dropped = rows.length - shown.length;
  const verdict = verdictSentence(ev);

  const tableRows = shown.map((r) => `| ${r.requirement} | ${r.importance} (${r.evidence}) | ${MATCH_ICON[r.match]} | ${r.importance === 'preferred' ? 'Nice-to-have section' : r.importance === 'high' ? 'Requirements section' : 'Named in posting'} | ${r.match === 'missing' ? 'Not found in cv.md' : r.match === 'partial' ? 'Mentioned in cv.md prose, not in Skills' : 'Listed in cv.md'} |`);
  const gaps = rows.filter((r) => r.match !== 'strong' && r.importance === 'high');

  const riskRows = [
    ['Legitimacy', ev.legitimacy.tier],
    ['Culture screen', ev.dims.culture.verdict ?? 'not_evaluated'],
    ['Work authorization', ev.workAuth.label],
    ['Hard stops', ev.dims.red_flags.hardStops.length ? ev.dims.red_flags.hardStops.map((h) => h.label).join('; ') : 'none'],
    ['Red flags', ev.dims.red_flags.soft.length ? ev.dims.red_flags.soft.map((f) => f.label).join('; ') : 'none'],
    ['Fixed term', ev.dims.red_flags.soft.some((f) => f.id === 'fixed_term') ? 'detected' : 'not detected'],
  ];

  const yamlReqs = shown.length
    ? '\n' + shown.map((r) => `  - requirement: ${yq(r.requirement)}\n    jd_signal: null\n    evidence: ${yq(r.evidence)}\n    importance: ${yq(r.importance)}\n    match: ${yq(r.match)}`).join('\n')
    : ' []';
  const evStatus = (k) => d[k].status;
  const fixedTerm = d.red_flags.soft.some((f) => f.id === 'fixed_term') ? 'detected' : 'not_detected';
  const nextAction = ev.decision === 'Apply' ? 'Tailor the CV (pdf mode) and apply'
    : ev.decision === 'Consider' ? 'Read the posting and decide; close the missing must-haves first'
      : ev.decision === 'Research first' ? 'Verify the posting is legitimate before spending time on it'
        : 'Skip this posting';

  return `# Evaluation: ${ev.company} — ${ev.role}

**Date:** ${date}
**URL:** ${url || '(pasted)'}
**Via:** —
**Archetype:** ${ev.archetype}
**Score:** ${ev.score.toFixed(1)}/5
**Decision:** ${ev.decision}
**Legitimacy:** ${ev.legitimacy.tier}
**Work Auth:** ${ev.workAuth.label}
**PDF:** pending
**Tool:** ${toolLabel}

${verdict}

---

## A) Role Summary

| Field | Value |
|---|---|
| Archetype | ${ev.archetype} |
| Seniority | ${d.north_star.level ?? 'not stated in title'} |
| Work mode | ${d.culture.workMode?.mode ?? 'not stated'}${d.culture.workMode?.quote ? ` — "${d.culture.workMode.quote}"` : ''} |
| Location | ${ev.geo.location ? `${ev.geo.location} (${ev.geo.status})` : 'not stated'} |
| Work authorization | ${ev.workAuth.label}${ev.workAuth.quote ? ` — "${ev.workAuth.quote}"` : ''} |
| Posting length | ${ev.legitimacy.words} words |
| TL;DR | ${verdict} |

## B) Match with CV

| Requirement | Importance | Match | JD signal | Evidence / gap |
|---|---|---|---|---|
${tableRows.length ? tableRows.join('\n') : '| (no skills extracted from the posting) | — | ➖ N/A | — | — |'}
${dropped > 0 ? `\n+${dropped} lower-importance requirements not listed\n` : ''}
**Coverage:** ${d.cv_match.evidence}

### Gaps
${gaps.length ? gaps.map((g) => `- **${g.requirement}** (${MATCH_ICON[g.match]}): interview risk — expect a direct question on it. Mitigation: name adjacent experience from cv.md, or skip if it is core to the role.`).join('\n') : '- No must-have gaps detected by keyword matching.'}

## C) Level and Strategy

- ${d.north_star.evidence}
- Positioning band: **${ev.positioning}**

## D) Comp and Demand

- ${d.comp.evidence}
- Advertised: ${d.comp.advertised ? `"${d.comp.advertised}"` : 'not stated in the posting'}
- Market research is not part of the rules engine. Unknown compensation does not move the global score.

## E) Customization Plan

${ev.keywordMissing.length ? `Keywords the posting names that cv.md does not: ${ev.keywordMissing.join(', ')}. Reformulate real experience to use them; never fabricate.` : 'cv.md already covers the extracted keywords.'}

## F) Interview Plan

${gaps.length ? `Prepare a story for each gap: ${gaps.map((g) => g.requirement).join(', ')}.` : 'Prepare stories for the top requirements in Block B.'}

## G) Posting Legitimacy

**${ev.legitimacy.tier}** (text-only check).
${ev.legitimacy.signals.length ? ev.legitimacy.signals.map((s) => `- ${s}`).join('\n') : '- No legitimacy concerns in the posting text.'}

## Verdict (lead)

${verdict}

## Risk Summary

| Signal | Result |
|---|---|
${riskRows.map(([a, b]) => `| ${a} | ${b} |`).join('\n')}

## Score Evidence

| Dimension | Score | Weight | Status | Evidence |
|---|---|---|---|---|
${Object.keys(DIM_LABEL).map((k) => `| ${DIM_LABEL[k]} | ${fmt(d[k])} | ${ev.weights[k]} | ${d[k].status} | ${String(d[k].evidence).replace(/\|/g, '\\|')} |`).join('\n')}

Global score = weighted mean of the dimensions with evidence${ev.hardStop ? `, capped at ${HARD_STOP_CAP.toFixed(1)} by a hard stop` : ''}${ev.geo.status === 'restricted' ? `, capped at ${GEO_CAP.toFixed(1)} because the location is outside your eligible regions` : ''}. Unknown dimensions are left out, not scored neutral.

**Evidence confidence:** ${ev.confidence} — ${ev.confidenceGaps[0] ?? 'every dimension has evidence'}

---

## Keywords extracted

${ev.keywords.length ? ev.keywords.map((k) => `- ${k}`).join('\n') : '- (none extracted)'}

## Keyword Coverage

${ev.keywords.length ? `${Math.round((ev.keywordPresent.length / ev.keywords.length) * 100)}% (${ev.keywordPresent.length}/${ev.keywords.length})\n\n- Present: ${ev.keywordPresent.join(', ') || '—'}\n- Missing: ${ev.keywordMissing.join(', ') || '—'}` : 'No keywords to check.'}

## Job Description (archived verbatim)

(pending)

## Machine Summary

\`\`\`yaml
company: ${yq(ev.company)}
role: ${yq(ev.role)}
job_facts_cache: null
score: ${ev.score.toFixed(1)}
legitimacy_tier: ${yq(ev.legitimacy.tier)}
archetype: ${yq(ev.archetype)}
final_decision: ${yq(ev.decision)}
hard_stops:${ylist(d.red_flags.hardStops.map((h) => h.label))}
soft_gaps:${ylist(ev.softGaps)}
top_strengths:${ylist(ev.strengths)}
risk_level: ${yq(ev.riskLevel)}
confidence: ${yq(ev.confidence)}
score_evidence:
  cv_match: ${yq(evStatus('cv_match'))}
  north_star: ${yq(evStatus('north_star'))}
  compensation: ${yq(evStatus('comp'))}
  culture: ${yq(evStatus('culture'))}
  red_flags: ${yq(evStatus('red_flags'))}
confidence_gaps:${ylist(ev.confidenceGaps)}
positioning_band: ${yq(ev.positioning)}
positioning_band_reason: ${yq(d.north_star.evidence)}
positioning_band_evidence:
  role_family: ${yq(d.north_star.unknown ? 'unknown' : 'partial')}
  seniority: ${yq(d.north_star.level ? 'partial' : 'unknown')}
  required_experience: ${yq('unknown')}
  scope: ${yq('unknown')}
evidence_freshness: "not_evaluated"
next_action: ${yq(nextAction)}
work_auth: ${yq(ev.workAuth.tier)}
discard_reasons:${ylist(ev.discardReasons)}
via: null
company_confidential: false
advertised_comp: ${yq(d.comp.advertised)}
reports_to: null
posting_location: ${yq(ev.geo.location)}
requirement_importance:${yamlReqs}
risk_summary:
  legitimacy: ${yq(ev.legitimacy.tier.toLowerCase().replace(/ /g, '_'))}
  classification: "not_evaluated"
  culture: ${yq(d.culture.verdict ?? 'not_evaluated')}
  interview_redflags: "not_evaluated"
  ai_infra: "not_evaluated"
  ai_screening_disclosure: "not_evaluated"
  fixed_term: ${yq(fixedTerm)}
  relocation_purchasing_power: "not_evaluated"
  vacancy_disclosure: "not_evaluated"
  unpaid_placement: ${yq(d.red_flags.soft.some((f) => f.id === 'unpaid') ? 'states_unpaid' : 'not_evaluated')}
  candidate_fees: ${yq(d.red_flags.soft.some((f) => f.id === 'candidate_fee') ? 'states_fee' : 'not_evaluated')}
  accommodation_notice: "not_evaluated"
evaluation_engine: "rules"
\`\`\`
`;
}

/**
 * Insert the verbatim JD archive where the placeholder sits, so the Machine
 * Summary stays the report's last section (lib/machine-summary-section.mjs).
 */
export function withArchive(report, jdText) {
  const body = String(jdText ?? '').trim();
  if (!body) return report;
  const posted = /^posted:/im.test(body) ? '' : 'Posted: not visible in source\n\n';
  return withJdArchiveSection(report, `${posted}${body}`);
}
