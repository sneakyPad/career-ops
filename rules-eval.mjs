#!/usr/bin/env node
/**
 * rules-eval.mjs — evaluate a job posting with deterministic rules. No LLM, no tokens.
 *
 * Drop-in alternative to ollama-eval.mjs / gemini-eval.mjs / openai-eval.mjs:
 * same inputs (JD text or file, cv.md, config/profile.yml), same outputs (a
 * report in reports/ with the A-H layout and Machine Summary, plus a tracker
 * addition in batch/tracker-additions/). The scoring lives in
 * lib/rules-eval-core.mjs and is tuned under `rules_eval:` in config/profile.yml.
 *
 * Usage:
 *   node rules-eval.mjs --file jds/acme.md
 *   node rules-eval.mjs "Paste full JD text here"
 *   node rules-eval.mjs --file jds/acme.md --company Acme --title "Senior Engineer" --posting-url https://...
 *   node rules-eval.mjs --file jds/acme.md --json --no-save    # print the evaluation as JSON
 *   node rules-eval.mjs --url https://jobs.ashbyhq.com/acme/123   # fetch via known ATS APIs
 *
 * Batch worker mode (used by batch/batch-runner.sh --cli rules):
 *   node rules-eval.mjs --batch --file <jd> --posting-url <url> --report-num 042 --date 2026-12-10 --batch-id 7
 *   Writes reports/{num}-{slug}-{date}.md and batch/tracker-additions/{id}.tsv
 *   and prints the batch-prompt.md Step 6 final JSON in a ```json fence.
 */

import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { getCareerOpsRoot, getProfilePath } from './path-resolver.mjs';
import { flagValue, hasFlag } from './lib/cli-flags.mjs';
import { localToday } from './lib/local-today.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { htmlToText } from './providers/_html-to-text.mjs';
import {
  formatReportNumber, releaseReportNumbers, reserveReportNumbers,
} from './reserve-report-num.mjs';
import {
  isPostingUrl, slugifyCompany, tsvSafe,
} from './lib/tracker-addition.mjs';
import { evaluate, renderReport, withArchive, ENGINE_LABEL } from './lib/rules-eval-core.mjs';

const HELP = `
career-ops — Rules Evaluator (deterministic, no LLM, zero tokens)

USAGE
  node rules-eval.mjs --file ./jds/job.md
  node rules-eval.mjs "<JD text>"
  node rules-eval.mjs --url <posting-url>

OPTIONS
  --file <path>         Read the JD from a file (HTML is converted to text)
  --url <url>           Fetch the JD through the known ATS APIs (no browser)
  --posting-url <url>   Posting URL for the report header and tracker dedup
  --company <name>      Company name (otherwise detected from the JD)
  --title <role>        Role title (otherwise detected from the JD)
  --location <text>     Posting location (otherwise a Location: line in the JD)
  --json                Print the evaluation as JSON
  --no-save             Do not write the report or tracker addition
  --batch               Batch worker mode (needs --report-num, --date, --batch-id)
  --help                Show this help

TUNING
  config/profile.yml → rules_eval: (weights, dealbreakers, work_mode, skills…)
  See config/profile.example.yml.
`;

const VALUE_FLAGS = ['--file', '--url', '--posting-url', '--company', '--title', '--location', '--report-num', '--date', '--batch-id'];

export function parseArgs(argv) {
  const opts = { jdParts: [], save: true, json: false, batch: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--no-save') { opts.save = false; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--batch') { opts.batch = true; continue; }
    const flag = VALUE_FLAGS.find((name) => hasFlag([arg], name));
    if (!flag) {
      if (arg.startsWith('--')) throw new Error(`unknown flag ${arg}`);
      opts.jdParts.push(arg);
      continue;
    }
    const value = arg === flag ? argv[++i] : flagValue([arg], flag);
    if (value === undefined || !String(value).trim() || String(value).startsWith('--')) throw new Error(`${flag} requires a value`);
    opts[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
  }
  return opts;
}

const looksLikeHtml = (text) => /<(?:html|body|div|p|li|ul|br|h[1-6])\b/i.test(text);

export function normalizeJd(text) {
  const raw = String(text ?? '');
  if (!looksLikeHtml(raw)) return raw.trim();
  // Keep the block structure (headings, list items, paragraphs) as markdown
  // lines: the requirement extractor reads sections and bullets.
  const blocks = raw
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => `\n${'#'.repeat(Number(level))} `)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/?(?:br|p|div|ul|ol|tr|section|article|header|footer|h[1-6]|li)\b[^>]*>/gi, '\n');
  return blocks.split('\n')
    .map((line) => htmlToText(line, { cap: 20_000 }))
    .join('\n')
    .replace(/^(#+|-)\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n\n(?=- )/g, '\n')
    .trim();
}

function readYamlSafe(path) {
  if (!existsSync(path)) return null;
  try {
    const v = loadYaml(readFileSync(path, 'utf-8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch (err) {
    console.warn(`⚠️   could not parse ${path}: ${err.message}`);
    return null;
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`❌  ${err.message}`);
    return 1;
  }
  if (opts.help || argv.length === 0) { console.log(HELP); return 0; }

  const DATA_ROOT = getCareerOpsRoot();
  const reportsDir = join(DATA_ROOT, 'reports');
  const additionsDir = process.env.CAREER_OPS_ADDITIONS || join(DATA_ROOT, 'batch', 'tracker-additions');
  const postingUrl = opts.postingUrl || opts.url || '';
  if (postingUrl && !isPostingUrl(postingUrl)) {
    console.error(`❌  posting URL must be a complete http(s) URL: "${postingUrl}"`);
    return 1;
  }

  // Batch mode always answers with a final JSON block, failure included.
  const batchFail = (error, extra = {}) => {
    const payload = {
      status: 'failed', id: opts.batchId ?? null, report_num: opts.reportNum ?? null,
      company: 'unknown', role: 'unknown', score: null, legitimacy: null, pdf: null, report: null, error, ...extra,
    };
    console.log('```json\n' + JSON.stringify(payload, null, 2) + '\n```');
    return 1;
  };
  if (opts.batch && (!opts.reportNum || !opts.date || !opts.batchId)) {
    return batchFail('--batch needs --report-num, --date and --batch-id');
  }

  let jdText = opts.jdParts.join('\n');
  if (opts.file) {
    if (!existsSync(opts.file)) {
      if (opts.batch) return batchFail(`JD file not found: ${opts.file}`);
      console.error(`❌  File not found: ${opts.file}`);
      return 1;
    }
    jdText = readFileSync(opts.file, 'utf-8');
  }
  jdText = normalizeJd(jdText);

  if (!jdText && postingUrl) {
    try {
      const { fetchJdViaKnownApi } = await import('./browser-extract.mjs');
      const got = await fetchJdViaKnownApi(postingUrl);
      if (got?.closed) {
        if (opts.batch) return batchFail(`posting closed: ${got.evidence ?? ''}`.trim());
        console.error(`❌  The posting is closed (${got.evidence ?? 'ATS reports it unlisted'}).`);
        return 1;
      }
      jdText = normalizeJd(got?.text ?? '');
    } catch (err) {
      console.warn(`⚠️   ATS fetch failed: ${err.message}`);
    }
  }

  const words = jdText.split(/\s+/).filter(Boolean).length;
  if (words < 40) {
    const msg = jdText ? `JD text too thin to evaluate (${words} words)` : 'no job description text (pass --file, text, or a fetchable --url)';
    if (opts.batch) return batchFail(msg);
    console.error(`❌  ${msg}`);
    return 1;
  }

  const profile = readYamlSafe(getProfilePath());
  if (!profile) console.warn('⚠️   config/profile.yml missing or unreadable: North Star, comp and culture will be unknown.');
  const cvPath = join(DATA_ROOT, 'cv.md');
  const cvText = existsSync(cvPath) ? readFileSync(cvPath, 'utf-8') : '';
  if (!cvText.trim()) console.warn('⚠️   cv.md not found: CV match will be unknown.');

  const ev = evaluate({ jdText, cvText, profile, title: opts.title ?? null, company: opts.company ?? null, location: opts.location ?? null });
  const today = opts.date || localToday();

  if (opts.json && !opts.batch) {
    console.log(JSON.stringify(ev, null, 2));
  } else if (!opts.batch) {
    console.log(`\n${ev.company} — ${ev.role}`);
    console.log(`Score ${ev.score.toFixed(1)}/5 · ${ev.decision} · ${ev.legitimacy.tier}`);
    for (const [k, d] of Object.entries(ev.dims)) {
      console.log(`  ${k.padEnd(10)} ${d.unknown ? '  ?  ' : d.score.toFixed(1).padStart(4) + ' '} ${d.evidence}`);
    }
  }

  if (!opts.save) return 0;

  const slug = slugifyCompany(ev.company) || 'unknown';
  const trackable = ev.company !== 'Unknown' && ev.role !== 'Unknown';
  let reserved = [];
  try {
    mkdirSync(reportsDir, { recursive: true });
    let num;
    if (opts.batch) {
      num = opts.reportNum;
    } else {
      reserved = await reserveReportNumbers(1, { rootDir: DATA_ROOT, reportsDir });
      num = formatReportNumber(reserved[0]);
    }
    const filename = `${num}-${slug}-${today}.md`;
    const report = withArchive(renderReport(ev, { date: today, url: postingUrl, toolLabel: ENGINE_LABEL }), jdText);
    writeFileSync(join(reportsDir, filename), report, 'utf-8');

    let trackerFile = null;
    if (trackable || opts.batch) {
      mkdirSync(additionsDir, { recursive: true });
      const note = `Rules eval: ${ev.decision}${ev.hardStop ? ' (hard stop)' : ''}`;
      trackerFile = join(additionsDir, opts.batch ? `${opts.batchId}.tsv` : `${num}-${slug}.tsv`);
      const labels = ['num', 'date', 'company', 'role', 'status', 'score', 'pdf', 'report', 'notes'];
      const fields = [String(parseInt(num, 10)), today, tsvSafe(ev.company), tsvSafe(ev.role), 'Evaluated',
        `${ev.score.toFixed(1)}/5`, '❌', `[${num}](reports/${filename})`, tsvSafe(note)];
      if (postingUrl) { labels.push('url'); fields.push(tsvSafe(postingUrl)); }
      writeFileSync(trackerFile, `${labels.join('\t')}\n${fields.join('\t')}\n`, 'utf-8');
    }

    if (opts.batch) {
      const payload = {
        status: 'completed', id: opts.batchId, report_num: num, company: ev.company, role: ev.role,
        score: ev.score, legitimacy: ev.legitimacy.tier, pdf: null, report: `reports/${filename}`, error: null,
      };
      console.log('```json\n' + JSON.stringify(payload, null, 2) + '\n```');
    } else {
      console.log(`\n✅  Report saved: reports/${filename}`);
      if (trackerFile) console.log(`📊  Tracker addition: ${trackerFile.replace(DATA_ROOT + '/', '')} (run \`node merge-tracker.mjs\`)`);
      else console.log('⚠️   Company or role not detected, so no tracker row was written. Re-run with --company/--title.');
      console.log('🪙  Tokens used: 0');
    }
    return 0;
  } catch (err) {
    if (opts.batch) return batchFail(`could not save evaluation: ${err.message}`);
    console.error(`❌  Could not save evaluation: ${err.message}`);
    return 1;
  } finally {
    if (reserved.length) {
      try { await releaseReportNumbers(reserved, { reportsDir }); } catch { /* best effort */ }
    }
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
