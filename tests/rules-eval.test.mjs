// tests/rules-eval.test.mjs — deterministic, zero-token evaluator.
//
// Pure scoring functions from lib/rules-eval-core.mjs, then the real CLI in a
// hermetic temp dir: interactive save, --json, --batch final JSON, and the
// report contract (header fields, JD archive, Machine Summary last).
// All fixture data is fictional.
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pass, fail, rmSync, ROOT, NODE } from './helpers.mjs';
import {
  evaluate, combine, resolveRulesConfig, detectWorkMode, detectWorkAuth, detectSeniority,
  scoreRedFlags, renderReport, postingLocation, checkLocation, withArchive, DEFAULT_WEIGHTS, HARD_STOP_CAP,
} from '../lib/rules-eval-core.mjs';
import { loadYaml } from '../lib/yaml-document.mjs';
import { machineSummaryStart } from '../lib/machine-summary-section.mjs';

console.log('\nrules-eval.mjs — deterministic job evaluation (no LLM)');

const ok = (msg, cond, detail = '') => (cond ? pass(msg) : fail(`${msg}${detail ? ` — ${detail}` : ''}`));

const PROFILE = {
  target_roles: {
    primary: ['Senior Backend Engineer'],
    archetypes: [{ name: 'Platform Engineer', level: 'Senior', fit: 'primary' }],
  },
  compensation: { currency: 'EUR', minimum: '€70K' },
  location: { city: 'Berlin', authorized_in: ['Germany'], needs_sponsorship: false },
  rules_eval: {
    work_mode: ['remote', 'hybrid'],
    experience_years: 7,
    dealbreakers: ['security clearance'],
    avoid_skills: ['PHP'],
  },
};

const CV = [
  '# Dana Example', '',
  '## Experience',
  'Built Go and Python services on Kubernetes and AWS with PostgreSQL and Kafka.', '',
  '## Skills',
  'Go, Python, Kubernetes, AWS, PostgreSQL, Kafka, Terraform', '',
].join('\n');

const GOOD_JD = [
  '# Senior Backend Engineer',
  'Company: Northwind Labs', '',
  'We build logistics software. Hybrid: 2 days a week in our Berlin office.', '',
  '## Responsibilities',
  '- Design and operate Go services on Kubernetes',
  '- Own the PostgreSQL data layer and Kafka pipelines',
  '- Mentor engineers and drive technical decisions across the platform team', '',
  '## Requirements',
  '- 5+ years of backend experience',
  '- Go', '- PostgreSQL', '- Kubernetes', '- AWS', '',
  '## Nice to have',
  '- Terraform', '- Rust', '',
  'Salary: €85,000 – €100,000 per year. Equity, learning budget, 30 days vacation.',
  'You will join a small team that ships weekly and owns its services end to end, from design reviews to on-call.',
].join('\n');

const BAD_JD = [
  '# Junior PHP Developer',
  'Company: Shady Corp', '',
  'Fully on-site in Munich, no remote. Must have active security clearance.',
  'A registration fee of 50 EUR applies.', '',
  '## Requirements', '- PHP', '- WordPress', '',
  'Salary: €30,000 per year. Fast-paced environment, we are like a family.',
].join('\n');

// ── Pure functions ───────────────────────────────────────────────────

{
  const sum = Object.values(DEFAULT_WEIGHTS).reduce((a, b) => a + b, 0);
  ok('default weights sum to 1.0', Math.abs(sum - 1) < 1e-9, String(sum));

  const cfg = resolveRulesConfig({ rules_eval: { weights: { comp: 'x', culture: 0.5 }, work_mode: ['On-site', 'REMOTE', 'mars'] } });
  ok('malformed weight falls back to default', cfg.weights.comp === DEFAULT_WEIGHTS.comp);
  ok('valid weight override is applied', cfg.weights.culture === 0.5);
  ok('work_mode is normalized and filtered', JSON.stringify(cfg.workMode) === '["onsite","remote"]', JSON.stringify(cfg.workMode));
  ok('empty profile yields a usable config', resolveRulesConfig(null).dealbreakers.length === 0);

  ok('detects hybrid', detectWorkMode('Hybrid, 3 days in office').mode === 'hybrid');
  ok('detects remote', detectWorkMode('This is a fully remote role.').mode === 'remote');
  ok('detects on-site', detectWorkMode('The role is on-site in Lyon.').mode === 'onsite');
  ok('"not remote" is not remote', detectWorkMode('This role is not remote. Office based in Lyon.').mode === 'onsite');
  ok('location field "Remote" outranks office prose', detectWorkMode('Join us in-person at our office.', 'Germany (Remote)').mode === 'remote');
  ok('no work mode stated → null', detectWorkMode('We build things.').mode === null);

  ok('no-sponsorship is a hard tier only when the user needs sponsorship',
    detectWorkAuth('We are unable to sponsor visas.', { location: { needs_sponsorship: true } }).tier === 'no_sponsorship'
    && detectWorkAuth('We are unable to sponsor visas.', { location: { needs_sponsorship: false } }).tier === 'not_needed');
  ok('silent posting is unstated, not a blocker', detectWorkAuth('Great team.', { location: { needs_sponsorship: true } }).tier === 'unstated');

  ok('seniority: staff', detectSeniority('Staff Software Engineer') === 'staff');
  ok('seniority: junior', detectSeniority('Junior Developer') === 'junior');
  ok('seniority: none', detectSeniority('Software Engineer') === null);

  const dims = {
    a: { score: 5, unknown: false }, b: { score: 1, unknown: false }, c: { score: null, unknown: true },
  };
  ok('combine renormalizes over known dimensions', combine(dims, { a: 1, b: 1, c: 10 }) === 3);
  ok('combine with no evidence is a neutral 3.0', combine({ x: { unknown: true } }, { x: 1 }) === 3);
  ok('hard stop caps the score', combine({ a: { score: 5, unknown: false } }, { a: 1 }, { hardStop: true }) === HARD_STOP_CAP);

  const geoCfg = resolveRulesConfig({ location: { country: 'Germany', authorized_in: ['Germany'] } });
  ok('location line read from the JD head', postingLocation('Location: Remote - Poland\n\nWe build.') === 'Remote - Poland');
  ok('explicit location wins', postingLocation('Location: Paris', 'Berlin, Germany') === 'Berlin, Germany');
  ok('country-bound remote elsewhere is restricted', checkLocation('Remote - Poland', geoCfg).status === 'restricted');
  ok('home country is eligible', checkLocation('Remote, Germany', geoCfg).status === 'eligible');
  ok('Europe-wide is eligible by default', checkLocation('Remote · Europe', geoCfg).status === 'eligible');
  ok('no location is unknown, not restricted', checkLocation(null, geoCfg).status === 'unknown');
  const restricted = evaluate({ jdText: `Location: Remote - Poland\n\n${GOOD_JD}`, cvText: CV, profile: { ...PROFILE, location: { ...PROFILE.location, country: 'Germany' } } });
  ok('restricted location adds a geo red flag', restricted.dims.red_flags.soft.some((f) => f.id === 'geo_restriction'));
  ok('restricted location caps the score at Consider', restricted.score <= 3.4 && restricted.decision === 'Consider', `${restricted.score} ${restricted.decision}`);

  const strictProfile = { ...PROFILE, location: { country: 'Germany', needs_sponsorship: false }, rules_eval: { work_mode: ['remote'], strict_work_mode: true, strict_location: true, eligible_locations: ['Germany', 'Europe'] } };
  const strictGeo = evaluate({ jdText: GOOD_JD, cvText: CV, profile: strictProfile, location: 'Remote - France' });
  ok('strict_location: other-country remote is a hard stop', strictGeo.hardStop && strictGeo.decision === 'Skip', `${strictGeo.score} ${strictGeo.decision}`);
  const strictMode = evaluate({ jdText: GOOD_JD, cvText: CV, profile: strictProfile, location: 'Berlin, Germany (Hybrid)' });
  ok('strict_work_mode: hybrid is a hard stop when only remote is accepted', strictMode.hardStop && strictMode.decision === 'Skip');
  const strictOk = evaluate({ jdText: GOOD_JD, cvText: CV, profile: strictProfile, location: 'Remote, Germany' });
  ok('strict rules pass remote Germany', !strictOk.hardStop, JSON.stringify(strictOk.dims.red_flags.evidence));

  const red = scoreRedFlags('Please pay a registration fee.', resolveRulesConfig(null), { tier: 'unstated' }, { seniorityGap: 0 });
  ok('candidate fee is a red flag', red.soft.some((f) => f.id === 'candidate_fee'));
}

// ── evaluate() ───────────────────────────────────────────────────────

{
  const good = evaluate({ jdText: GOOD_JD, cvText: CV, profile: PROFILE });
  ok('good fit: company detected', good.company === 'Northwind Labs', good.company);
  ok('good fit: role detected', good.role === 'Senior Backend Engineer', good.role);
  ok('good fit: score in Apply band', good.score >= 4.0, String(good.score));
  ok('good fit: decision Apply', good.decision === 'Apply', good.decision);
  ok('good fit: no hard stop', good.hardStop === false);
  ok('good fit: all must-haves covered', /4 of 4 must-have/.test(good.dims.cv_match.evidence), good.dims.cv_match.evidence);
  ok('good fit: comp clears floor', good.dims.comp.score === 5, good.dims.comp.evidence);

  const again = evaluate({ jdText: GOOD_JD, cvText: CV, profile: PROFILE });
  ok('deterministic: same input, same output', JSON.stringify(again) === JSON.stringify(good));

  const bad = evaluate({ jdText: BAD_JD, cvText: CV, profile: PROFILE });
  ok('bad fit: dealbreaker is a hard stop', bad.hardStop === true);
  ok('bad fit: decision Skip', bad.decision === 'Skip', bad.decision);
  ok('bad fit: score capped', bad.score <= HARD_STOP_CAP, String(bad.score));
  ok('bad fit: on-site culture fails', bad.dims.culture.verdict === 'fail');
  ok('bad fit: fee makes it Suspicious', bad.legitimacy.tier === 'Suspicious', bad.legitimacy.tier);
  ok('bad fit: discard reasons are canonical ids', bad.discardReasons.includes('salary_too_low') && bad.discardReasons.includes('hybrid_required'), JSON.stringify(bad.discardReasons));

  const blind = evaluate({ jdText: GOOD_JD, cvText: '', profile: null });
  ok('no cv/profile: CV match and North Star unknown', blind.dims.cv_match.unknown && blind.dims.north_star.unknown);
  ok('no cv/profile: confidence Low', blind.confidence === 'Low');

  const md = withArchive(renderReport(good, { date: '2026-01-02', url: 'https://example.com/j/1' }), GOOD_JD);
  for (const field of ['**Date:** 2026-01-02', '**Score:**', '**Decision:** Apply', '**Legitimacy:**', '**Archetype:**', '**URL:** https://example.com/j/1']) {
    ok(`report header carries ${field.replace(/\*/g, '')}`, md.includes(field));
  }
  for (const heading of ['## A) Role Summary', '## B) Match with CV', '## G) Posting Legitimacy', '## Score Evidence', '## Keywords extracted', '## Job Description (archived verbatim)']) {
    ok(`report has ${heading}`, md.includes(heading));
  }
  ok('JD archived verbatim', md.includes(GOOD_JD.trim()));
  const start = machineSummaryStart(md);
  ok('Machine Summary is found after the archive', start > md.indexOf('## Job Description'));
  const yaml = md.slice(start).match(/```yaml\n([\s\S]*?)```/);
  let summary = null;
  try { summary = loadYaml(yaml[1]); } catch (err) { fail(`Machine Summary YAML parses — ${err.message}`); }
  if (summary) {
    ok('Machine Summary score matches header', Number(summary.score) === good.score);
    ok('Machine Summary final_decision', summary.final_decision === 'Apply');
    ok('requirement_importance never critical/high when inferred',
      summary.requirement_importance.every((r) => r.evidence !== 'inferred' || !['critical', 'high'].includes(r.importance)));
    ok('advertised_comp is the posting figure', /85,000/.test(summary.advertised_comp ?? ''), String(summary.advertised_comp));
  }
}

// ── CLI ──────────────────────────────────────────────────────────────

{
  const dir = mkdtempSync(join(tmpdir(), 'rules-eval-'));
  try {
    mkdirSync(join(dir, 'config'), { recursive: true });
    writeFileSync(join(dir, 'config', 'profile.yml'), [
      'target_roles:', '  primary: ["Senior Backend Engineer"]',
      'compensation:', '  currency: "EUR"', '  minimum: "€70K"',
      'location:', '  needs_sponsorship: false',
      'rules_eval:', '  work_mode: [remote, hybrid]', '',
    ].join('\n'));
    writeFileSync(join(dir, 'cv.md'), CV);
    writeFileSync(join(dir, 'good.md'), GOOD_JD);
    const html = `<html><body><h1>Senior Backend Engineer</h1><p>Company: Northwind Labs</p>${GOOD_JD.split('\n').slice(2).map((l) => (l.startsWith('- ') ? `<li>${l.slice(2)}</li>` : l.startsWith('## ') ? `<h2>${l.slice(3)}</h2>` : `<p>${l}</p>`)).join('')}</body></html>`;
    writeFileSync(join(dir, 'good.html'), html);
    const env = { ...process.env, CAREER_OPS_ROOT: dir, CAREER_OPS_PROFILE: join(dir, 'config', 'profile.yml'), CAREER_OPS_ADDITIONS: '' };
    const cli = (args) => spawnSync(NODE, [join(ROOT, 'rules-eval.mjs'), ...args], { cwd: dir, env, encoding: 'utf-8', timeout: 30_000, windowsHide: true });

    const help = cli(['--help']);
    ok('--help exits 0', help.status === 0);

    const json = cli(['--file', 'good.md', '--json', '--no-save']);
    let parsed = null;
    try { parsed = JSON.parse(json.stdout); } catch { /* reported below */ }
    ok('--json prints the evaluation', parsed?.engine === 'rules' && parsed.decision === 'Apply', json.stdout.slice(0, 200) + json.stderr.slice(0, 200));
    ok('--no-save writes nothing', !existsSync(join(dir, 'reports')) || readdirSync(join(dir, 'reports')).filter((f) => f.endsWith('.md') && !f.includes('RESERVED')).length === 0);

    const saved = cli(['--file', 'good.md', '--posting-url', 'https://example.com/jobs/1']);
    ok('interactive run exits 0', saved.status === 0, saved.stderr);
    const reports = existsSync(join(dir, 'reports')) ? readdirSync(join(dir, 'reports')).filter((f) => /^\d{3}-.*\.md$/.test(f) && !f.includes('RESERVED')) : [];
    ok('report written as {num}-{slug}-{date}.md', reports.length === 1 && /^001-northwind-labs-\d{4}-\d{2}-\d{2}\.md$/.test(reports[0]), JSON.stringify(reports));
    const adds = join(dir, 'batch', 'tracker-additions');
    const tsvs = existsSync(adds) ? readdirSync(adds).filter((f) => f.endsWith('.tsv')) : [];
    ok('tracker addition written', tsvs.length === 1, JSON.stringify(tsvs));
    if (tsvs.length === 1) {
      const [header, row] = readFileSync(join(adds, tsvs[0]), 'utf-8').trim().split('\n');
      ok('tracker header has labels', header.startsWith('num\tdate\tcompany\trole\tstatus\tscore'));
      ok('tracker score is X.X/5', /\t\d\.\d\/5\t/.test(row), row);
    }

    const batch = cli(['--batch', '--file', 'good.html', '--posting-url', 'https://example.com/jobs/2', '--report-num', '007', '--date', '2026-01-02', '--batch-id', '42']);
    const fence = batch.stdout.match(/```json\n([\s\S]*?)```/);
    let result = null;
    try { result = JSON.parse(fence[1]); } catch { /* reported below */ }
    ok('batch: final JSON status completed', result?.status === 'completed', batch.stdout.slice(-400));
    ok('batch: HTML JD converted and parsed', result?.company === 'Northwind Labs' && result?.role === 'Senior Backend Engineer', JSON.stringify(result));
    ok('batch: report at the reserved number', existsSync(join(dir, 'reports', '007-northwind-labs-2026-01-02.md')));
    ok('batch: tracker addition named by batch id', existsSync(join(adds, '42.tsv')));

    writeFileSync(join(dir, 'empty.md'), '');
    const empty = cli(['--batch', '--file', 'empty.md', '--report-num', '008', '--date', '2026-01-02', '--batch-id', '43']);
    const failFence = empty.stdout.match(/```json\n([\s\S]*?)```/);
    let failed = null;
    try { failed = JSON.parse(failFence[1]); } catch { /* reported below */ }
    ok('batch: empty JD reports status failed, never fabricates', failed?.status === 'failed' && failed.score === null && empty.status !== 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
