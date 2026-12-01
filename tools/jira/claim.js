#!/usr/bin/env node
// claim.js — Mechanical gate guarding against repeated pickup.
//
// Returns exit code 0 only when the claim is confirmed via readback.
// Exit codes:
//   0 — claimed, readback confirmed
//   2 — usage error or issue not found
//   3 — ai-ready label absent (not ready to claim)
//   4 — work already exists (PR found, awaiting merge or without --adopt-existing)
//   5 — mutation succeeded but readback did not confirm
//   6 — source unavailable or authentication failed
//   7 — the mutation request itself failed (no readback was performed)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { ghSpawn, searchPrsByKey, keyInTitle } from './find-pr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ==========================================================================
// Arg parsing
// ==========================================================================

const VALUE_FLAGS = {
  '--project': 'project',
  '--issue': 'issue',
  '--repo': 'repo',
  '--transition-id': 'transitionId',
  '--expect-status': 'expectStatus',
};

// An unknown argument, or a flag without a value, sets `invalid`: the caller asked for
// something other than what would run, so the gate must stop (code 2) instead of guessing.
function parseArgs(argv) {
  const a = {
    project: null,
    issue: null,
    repo: null,
    transitionId: null,
    expectStatus: null,
    adoptExisting: false,
    invalid: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--adopt-existing') { a.adoptExisting = true; continue; }
    const field = Object.prototype.hasOwnProperty.call(VALUE_FLAGS, x) ? VALUE_FLAGS[x] : null;
    const value = argv[i + 1];
    if (!field || value === undefined || value === '' || value.startsWith('--')) {
      a.invalid = true;
      break;
    }
    a[field] = value;
    i++;
  }
  return a;
}

// ==========================================================================
// Output helper
// ==========================================================================

// Set to true immediately BEFORE the first request that can change Jira (labels or status), so that
// it is already true when that request is cut short. Every answer states it explicitly: the exit code
// cannot (6 is returned both before any mutation and after one), and the route must not guess.
let mutationAttempted = false;

function exitJson(statusCode, body) {
  // `state` is mandatory in every output and equals `reason`.
  const out = { ...body, mutationAttempted };
  if (out.reason !== undefined) out.state = out.reason;
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(statusCode);
}

// ==========================================================================
// ciCheck — mandatory check-runs gate
// ==========================================================================

// Documented max per_page for REST API endpoints is 100; exceeding it silently
// drops to 100 with no error (docs: "Using pagination in the REST API").
const CHECK_RUNS_PER_PAGE = 100;
const CHECK_RUNS_MAX_PAGES = 50;

function ciUnavailable(why) {
  const err = new Error('check-runs unavailable: ' + why);
  err.code = 'SOURCE_UNAVAILABLE';
  return err;
}

/**
 * Parse the response from `gh api -i` into separate headers object and body string.
 * `gh api -i` outputs headers (starting with "HTTP/"), then a blank line, then the JSON body.
 * When headers are absent (e.g. stubs that don't support -i), the entire stdout is the body.
 * When the HTTP status line is missing entirely, we cannot reliably distinguish "no headers"
 * from "headers with no link" — so we throw SOURCE_UNAVAILABLE.
 */
function parseHeadersAndBody(stdout) {
  const lines = stdout.split('\n');
  const headers = {};
  let i = 0;
  // Check if the first non-empty line looks like an HTTP status line.
  // If not, treat the entire output as the JSON body.
  let hasStatusLine = false;
  if (i < lines.length && /^HTTP\/\d\.\d\s+\d/.test(lines[i])) {
    hasStatusLine = true;
    i++;
    // Parse header lines until blank line
    while (i < lines.length && lines[i].trim() !== '') {
      const match = lines[i].match(/^([^:]+):\s*(.*)/);
      if (match) {
        headers[match[1].toLowerCase()] = match[2].trim();
      }
      i++;
    }
    // Skip the blank line and join the rest as body
    const bodyStart = (i < lines.length && lines[i].trim() === '') ? i + 1 : i;
    const body = lines.slice(bodyStart).join('\n').trim();
    return { headers, body, hasStatusLine: true };
  }
  // No HTTP status line — entire output is the body
  const body = stdout.trim();
  return { headers, body, hasStatusLine: false };
}

/**
 * The FULL set of check-runs of a SHA (every page). A failed or unreadable answer is a
 * failure of a mandatory source and throws SOURCE_UNAVAILABLE: it must never become an
 * empty list, because an unknown result is not a negative one.
 * (`gh api` has no --repo flag: the repository is part of the endpoint path.)
 *
 * Documented limit of this endpoint (GitHub Docs, "List check runs for a Git reference"):
 * "If there are more than 1000 check suites on a single git reference, this endpoint will
 * limit check runs to the 1000 most recent check suites."
 *
 * The `filter` parameter accepts `latest` (default) and `all`; per the docs:
 * "Filters check runs by their completed_at timestamp. latest returns the most recent
 * check runs." We pass `filter=latest` explicitly so behaviour does not depend on the
 * server's default.
 *
 * Pagination is driven by the `Link` response header (per GitHub Docs,
 * "Using pagination in the REST API"): each paginated response includes a `link`
 * header with `rel="next"` referencing the following page.  A short page that
 * still carries `rel="next"` means the API intends to serve more; only when
 * `rel="next"` is absent do we stop.  When stopping, if the total items
 * collected is less than `total_count`, the answer is incomplete and
 * `SOURCE_UNAVAILABLE` is thrown.
 */
export async function fetchCheckRunsForSha(sha, repo, env) {
  const all = [];
  for (let page = 1; page <= CHECK_RUNS_MAX_PAGES; page++) {
    const res = await ghSpawn(
      ['api', 'repos/' + repo + '/commits/' + sha + '/check-runs',
       '--method', 'GET', '-i',
       '-F', 'per_page=' + CHECK_RUNS_PER_PAGE, '-F', 'page=' + page, '-F', 'filter=latest'],
      env
    );
    if (res.status !== 0) throw ciUnavailable('gh api failed');
    const { headers, body, hasStatusLine } = parseHeadersAndBody(res.stdout || '');
    // An entirely missing HTTP status line (e.g. pre-kb bug or custom stub) means we
    // cannot reliably parse headers — treat it as a mandatory source failure.
    if (hasStatusLine === false) throw ciUnavailable('response missing HTTP status line');
    if (!body) throw ciUnavailable('empty response');
    let data;
    try { data = JSON.parse(body); } catch { throw ciUnavailable('unreadable response'); }
    if (Array.isArray(data)) return data; // already a flat list, nothing to page through
    if (!data || !Array.isArray(data.check_runs)) throw ciUnavailable('unexpected response');
    all.push(...data.check_runs);
    // An empty page means we've reached the end.  If we already have enough
    // (or total_count is zero), return what we have; otherwise the page
    // disappeared and the source misreported.
    if (data.check_runs.length === 0) {
      if (typeof data.total_count === 'number' && all.length < data.total_count) {
        throw ciUnavailable('empty page before reading all ' + data.total_count + ' checks');
      }
      return all;
    }
    // Check the Link header for rel="next" to decide whether to continue.
    // Per GitHub Docs: "Using pagination in the REST API", the link header
    // uses the format: <URL>; rel="next"
    const linkHeader = headers['link'] || '';
    const hasNext = /rel="next"/i.test(linkHeader);
    if (!hasNext) {
      // No more pages.  If total_count is present and we collected fewer
      // items, the answer is incomplete.
      if (typeof data.total_count === 'number' && all.length < data.total_count) {
        throw ciUnavailable('short page before reading all ' + data.total_count + ' checks');
      }
      return all;
    }
    // Rel="next" present: continue to the next page.
  }
  throw ciUnavailable('too many pages');
}

const DEFAULT_REQUIRED_CHECKS = ['Tests (ubuntu-latest)', 'Tests (windows-latest)'];

export function requiredChecks(env) {
  const raw = env && env.CLAIM_REQUIRED_CHECKS;
  if (typeof raw !== 'string') return DEFAULT_REQUIRED_CHECKS;
  return raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * Parse a single time string; return a numeric timestamp or NaN.
 */
function parseTime(value) {
  if (!value || typeof value !== 'string') return NaN;
  const t = Date.parse(value);
  return isNaN(t) ? NaN : t;
}

/**
 * Compare two check-run records for freshness: return positive if a is fresher,
 * negative if b, 0 if equal.
 *
 * 1. If both have effective time (completed_at ?? started_at) and they differ → time decides.
 * 2. Otherwise (at least one lacks time, or times are equal) → index decides.
 */
function isFresher(a, b) {
  const aTime = parseTime(a.run.completed_at ?? a.run.started_at);
  const bTime = parseTime(b.run.completed_at ?? b.run.started_at);
  if (!isNaN(aTime) && !isNaN(bTime) && aTime !== bTime) {
    return aTime - bTime;
  }
  return a.idx - b.idx;
}

/**
 * True only when EVERY required check is present, completed and successful.
 *
 * For each required name: among completed records, pick the freshest.
 * If the freshest completed record is not success → false.
 * If a more recent record exists but is not yet completed (in_progress / queued),
 * the check is NOT green (the stale completed success does not count).
 */
export function allRequiredChecksGreen(runs, required) {
  if (!Array.isArray(runs) || required.length === 0) return false;
  for (const name of required) {
    const collected = [];
    for (let j = 0; j < runs.length; j++) {
      const r = runs[j];
      if (r && r.name === name) collected.push({ run: r, idx: j });
    }
    if (collected.length === 0) return false;

    let bestCompleted = null;
    let freshestIncomplete = null;

    for (const entry of collected) {
      if (entry.run.status === 'completed') {
        if (bestCompleted === null || isFresher(entry, bestCompleted) > 0) {
          bestCompleted = entry;
        }
      } else {
        if (freshestIncomplete === null || isFresher(entry, freshestIncomplete) > 0) {
          freshestIncomplete = entry;
        }
      }
    }

    if (bestCompleted === null) return false;
    if (freshestIncomplete && isFresher(freshestIncomplete, bestCompleted) > 0) return false;
    if (bestCompleted.run.conclusion !== 'success') return false;
  }
  return true;
}

/**
 * Mandatory CI gate for a commit SHA via `gh api check-runs`.
 *
 * @returns {Promise<boolean>}
 */
export async function checkCiStatus(headSha, repo, env) {
  const runs = await fetchCheckRunsForSha(headSha, repo, env);
  return allRequiredChecksGreen(runs, requiredChecks(env));
}

// ==========================================================================
// Verdict SHA extraction from comments
// ==========================================================================

const VERDICT_RE = /^AI-REVIEW-VERDICT:\s*(ACCEPT|CHANGES_REQUIRED)\s+sha=([0-9a-fA-F]{40})\s+dispatch=(ctx_[^\s]+)\s+task=(task_[^\s]+)\s+run=(run_[^\s]+)\s*$/;

/**
 * Extract the verdict for the current PR head SHA from comments.
 *
 * Rules:
 * 1. Only consider comments authored by the gate's own account (from getMyself).
 * 2. Parse the full machine-format string; lines missing any of the three
 *    identifiers (dispatch, task, run) are ignored entirely.
 * 3. Among matching lines, select only those whose sha matches the current
 *    head PR (case-insensitive). Verdicts for other SHA are ignored.
 * 4. The last matching line in Jira order decides: ACCEPT is positive,
 *    CHANGES_REQUIRED is negative. An earlier ACCEPT does not override a
 *    later negative verdict.
 * 5. If no positive verdict exists → review_pending.
 * 6. If getMyself or the comment fetch failed, main() stops with code 6 before this
 *    function is reached: a failed source is not an empty list of comments.
 *
 * @param {Array<{ body: string, authorAccountId: string }>} comments — comment objects from getComments.
 * @param {string} accountId — the gate's own accountId from getMyself.
 * @param {string} headSha — current PR head SHA.
 * @returns {{ sha: string | null, verdict: string | null }}
 */
function extractVerdictSha(comments, accountId, headSha) {
  // 1. Filter to comments by the gate's own account
  const ownComments = comments.filter((c) => c.authorAccountId === accountId);

  // 2. Parse machine-format strings from own comments
  let lastVerdict = null; // { sha, verdict }
  for (const c of ownComments) {
    if (typeof c.body !== 'string') continue;
    // Search each line in the body
    const lines = c.body.split('\n');
    for (const line of lines) {
      const m = VERDICT_RE.exec(line);
      if (!m) continue;
      // m[1] = ACCEPT|CHANGES_REQUIRED, m[2] = sha, m[3] = dispatch, m[4] = task, m[5] = run
      const verdict = m[1];
      const sha = m[2];
      // 3. Only consider matching SHA
      if (sha.toLowerCase() === headSha.toLowerCase()) {
        lastVerdict = { sha, verdict };
      }
    }
  }

  return lastVerdict || { sha: null, verdict: null };
}

// ==========================================================================
// Label mutation helper
// ==========================================================================

// The label set to send: `remove` dropped, each `add` present exactly once.
function planLabels(beforeLabels, remove, add) {
  const after = beforeLabels.filter((l) => !remove.includes(l));
  for (const l of add) if (!after.includes(l)) after.push(l);
  return after;
}

function sameLabelSet(a, b) {
  return a.length === b.length && a.every((l) => b.includes(l));
}

async function mutateLabels({ creds, key, labels }) {
  const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
  await client.setLabels({ creds, key, labels });
}

// ==========================================================================
// Readback helper
// ==========================================================================

async function readIssueBack({ creds, key }) {
  const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
  return client.getIssue({ creds, key });
}

// Synchronous: the body does no I/O, and the call site uses the boolean directly.
function verifyReadback(readbackLabels, beforeLabels, mustContain, mustNotContain) {
  if (mustContain.some((l) => !readbackLabels.includes(l))) return false;
  if (mustNotContain.some((l) => readbackLabels.includes(l))) return false;
  // Every foreign label survives; labels the gate removed on purpose are not "foreign".
  for (const lb of beforeLabels) {
    if (lb === 'ai-ready' || mustNotContain.includes(lb)) continue;
    if (!readbackLabels.includes(lb)) return false;
  }
  return true;
}

// ==========================================================================
// Main logic
// ==========================================================================

export async function main({ argv, env } = {}) {
  const args = parseArgs(argv || process.argv.slice(2));
  const e = env || process.env;

  // --- Validate args ---
  if (args.invalid || !args.project || !args.issue || !args.repo) {
    exitJson(2, { success: false, reason: 'usage' });
  }

  if (args.transitionId && !args.expectStatus) {
    exitJson(2, { success: false, reason: 'usage' });
  }

  // --- Load credentials ---
  let creds;
  try {
    const mod = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
    creds = mod.loadCredentials(e);
  } catch (err) {
    if (err.code === 'SOURCE_UNAVAILABLE') {
      exitJson(6, { success: false, reason: 'source_unavailable' });
    }
    exitJson(6, { success: false, reason: 'source_unavailable' });
  }

  // --- Step 1: Read the issue ---
  let issue;
  try {
    const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
    issue = await client.getIssue({ creds, key: args.issue });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      exitJson(2, { success: false, reason: 'not_found' });
    }
    if (err.code === 'AUTH_FAILED' || err.code === 'SOURCE_UNAVAILABLE') {
      exitJson(6, { success: false, reason: 'source_unavailable' });
    }
    exitJson(6, { success: false, reason: 'source_unavailable' });
  }

  if (!issue) {
    exitJson(2, { success: false, reason: 'not_found' });
  }

  // --- Check ai-blocked: before any PR search or mutation ---
  if ((issue.fields && issue.fields.labels && issue.fields.labels.includes('ai-blocked')) ||
      (issue.labels && issue.labels.includes('ai-blocked'))) {
    exitJson(3, { success: false, reason: 'blocked', state: 'blocked' });
  }

  // --- Step 2: Check existing work BEFORE any mutations ---
  const labelsBefore = issue.labels || [];
  let prList;
  try {
    prList = await searchPrsByKey(args.issue, args.repo, e);
  } catch {
    exitJson(6, { success: false, reason: 'source_unavailable' });
  }

  if (prList === null) {
    exitJson(6, { success: false, reason: 'source_unavailable' });
  }

  // Look for OPEN or MERGED PR with matching issue key in title
  let foundPr = null;
  for (const pr of prList) {
    if ((pr.state === 'OPEN' || pr.state === 'MERGED') && keyInTitle(args.issue, pr.title)) {
      foundPr = pr;
      break;
    }
  }

  // ----------------------------------------------------------------
  // No PR found
  // ----------------------------------------------------------------
  if (!foundPr) {
    const hasReady = labelsBefore.includes('ai-ready');
    if (!hasReady) {
      // No PR, no ai-ready → code 3
      exitJson(3, { success: false, reason: 'not_ready' });
    }

    // No PR, has ai-ready → normal claim flow
    const labelsAfter = labelsBefore.filter((l) => l !== 'ai-ready');

    let setResult;
    try {
      const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
      mutationAttempted = true;
      await client.setLabels({ creds, key: args.issue, labels: labelsAfter });
      setResult = { ok: true };
    } catch (err) {
      if (err.code === 'AUTH_FAILED') {
        exitJson(6, { success: false, reason: 'source_unavailable' });
      }
      exitJson(7, { success: false, reason: 'mutation_failed' });
    }

    // Readback
    let issueReadback;
    try {
      const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
      issueReadback = await client.getIssue({ creds, key: args.issue });
    } catch {
      exitJson(5, { success: false, reason: 'readback_failed' });
    }

    const readbackLabels = issueReadback.labels || [];
    if (readbackLabels.includes('ai-ready')) {
      exitJson(5, { success: false, reason: 'readback_failed' });
    }
    for (const lb of labelsBefore) {
      if (lb === 'ai-ready') continue;
      if (!readbackLabels.includes(lb)) {
        exitJson(5, { success: false, reason: 'readback_failed' });
      }
    }

    // Transition (optional)
    const statusBefore = issue.status;
    if (args.transitionId) {
      try {
        const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
        mutationAttempted = true;
        await client.transition({ creds, key: args.issue, transitionId: args.transitionId });
      } catch (err) {
        if (err.code === 'AUTH_FAILED') {
          exitJson(6, { success: false, reason: 'source_unavailable' });
        }
        exitJson(7, { success: false, reason: 'mutation_failed' });
      }
      try {
        const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
        issueReadback = await client.getIssue({ creds, key: args.issue });
      } catch {
        exitJson(5, { success: false, reason: 'readback_failed' });
      }

      // If --expect-status was given, verify the actual status matches.
      if (args.expectStatus) {
        const actualName = typeof issueReadback.status === 'string'
          ? issueReadback.status
          : (issueReadback.status && issueReadback.status.name) || '';
        if (actualName.trim().toLowerCase() !== args.expectStatus.trim().toLowerCase()) {
          exitJson(5, { success: false, reason: 'readback_failed' });
        }
      }
    }

    exitJson(0, {
      success: true,
      reason: 'claimed',
      key: args.issue,
      summary: issueReadback.summary || '',
      labelsBefore: labelsBefore,
      labelsAfter: readbackLabels,
      statusBefore: statusBefore,
      statusAfter: issueReadback.status || '',
      claimedAt: new Date().toISOString(),
      pr: null,
      state: 'claimed',
      mode: 'implement',
    });
  }

  // ----------------------------------------------------------------
  // PR found
  // ----------------------------------------------------------------

  // Without --adopt-existing: return code 4, no mutations
  if (!args.adoptExisting) {
    // work_exists carries no `mode`: the decision to continue belongs to the caller,
    // and a permissive mode in a refusal would read as permission.
    exitJson(4, {
      success: false,
      reason: 'work_exists',
      adopted: false,
      labelsBefore: labelsBefore,
      labelsAfter: labelsBefore,
      pr: { number: foundPr.number, state: foundPr.state, url: foundPr.url, headSha: null },
      readiness: null,
    });
  }

  // With --adopt-existing: query gh pr view for status check
  const prViewRes = await ghSpawn(
    ['pr', 'view', String(foundPr.number), '--repo', args.repo, '--json', 'number,state,headRefOid,statusCheckRollup'],
    e
  );

  if (prViewRes.status !== 0) {
    // gh pr view failed → source_unavailable, zero mutations
    exitJson(6, {
      success: false,
      reason: 'source_unavailable',
      adopted: false,
      labelsBefore: labelsBefore,
      labelsAfter: labelsBefore,
      pr: { number: foundPr.number, state: foundPr.state, url: foundPr.url, headSha: null },
      readiness: null,
    });
  }

  // The answer is usable only if it is an object carrying a PR. The check runs BEFORE any field
  // access: JSON.parse("null") does not throw. A list, string, number, null or an object carrying
  // neither requested field (`number`, `state`) is an unreadable mandatory source → code 6.
  let prView = null;
  try {
    prView = JSON.parse(prViewRes.stdout);
  } catch {
    prView = null;
  }
  const prViewUsable = prView !== null && typeof prView === 'object' && !Array.isArray(prView)
    && (prView.number !== undefined || prView.state !== undefined);
  if (!prViewUsable) {
    exitJson(6, {
      success: false,
      reason: 'source_unavailable',
      adopted: false,
      labelsBefore: labelsBefore,
      labelsAfter: labelsBefore,
      pr: { number: foundPr.number, state: foundPr.state, url: foundPr.url, headSha: null },
      readiness: null,
    });
  }

  const headRefOid = (typeof prView.headRefOid === 'string' && prView.headRefOid) ? prView.headRefOid : null;
  const statusCheckRollup = prView.statusCheckRollup || null;

  // ----------------------------------------------------------------
  // Determine readiness
  // ----------------------------------------------------------------
  let verdictSha = null;
  let ciStatus = null; // null until a positive verdict triggers the CI request
  let confirmed = false;

  // A merged PR needs no verdict, no comments and no CI: merge was done by a human.
  // For an open PR every source is read BEFORE the first mutation, and a failed source
  // stops the gate (code 6) instead of being treated as an empty result.
  if (foundPr.state !== 'MERGED') {
    let accountId = null;
    let comments = [];
    try {
      const client = await import(pathToFileURL(path.join(__dirname, 'client.js')).href);
      const myself = await client.getMyself({ creds });
      accountId = myself.accountId;
      comments = await client.getComments({ creds, key: args.issue });
    } catch {
      exitJson(6, { success: false, reason: 'source_unavailable' });
    }

    if (comments.length > 0 && headRefOid && accountId) {
      const result = extractVerdictSha(comments, accountId, headRefOid);
      verdictSha = result.sha;
      if (result.verdict === 'ACCEPT') {
        try {
          ciStatus = await checkCiStatus(headRefOid, args.repo, e);
        } catch {
          exitJson(6, { success: false, reason: 'source_unavailable' });
        }
        if (verdictSha && verdictSha.toLowerCase() === headRefOid.toLowerCase() && ciStatus === true) {
          confirmed = true;
        }
      }
    }
  }

  // ----------------------------------------------------------------
  // Build state table
  // ----------------------------------------------------------------
  let state;
  let mode;
  let targetLabel;
  let removeLabels;

  if (foundPr.state === 'MERGED') {
    state = 'closing';
    mode = 'close';
    targetLabel = 'ai-awaiting-merge';
    removeLabels = ['ai-ready', 'ai-in-review'];
  } else if (confirmed) {
    state = 'awaiting_merge';
    mode = null;
    targetLabel = 'ai-awaiting-merge';
    removeLabels = ['ai-ready', 'ai-in-review'];
  } else {
    // OPEN, not confirmed
    state = 'review_pending';
    mode = 'review';
    targetLabel = 'ai-in-review';
    removeLabels = ['ai-ready', 'ai-awaiting-merge'];
  }

  // readiness.ci: null — CI не запрашивался (нет ACCEPT для этого SHA);
  // false — запрашивался, не все прошли; true — все прошли.
  const readinessCi = ciStatus;

  const readiness = {
    verdictSha: verdictSha,
    headSha: headRefOid,
    ci: readinessCi,
  };

  // ----------------------------------------------------------------
  // If merged, exit code 0
  // If awaiting_merge, exit code 4
  // If review_pending, exit code 0 (continue processing)
  // ----------------------------------------------------------------
  let exitCode;
  if (state === 'closing') {
    exitCode = 0;
  } else if (state === 'awaiting_merge') {
    exitCode = 4;
  } else {
    exitCode = 0;
  }

  // ----------------------------------------------------------------
  // Perform label mutation
  // ----------------------------------------------------------------
  const plannedLabels = planLabels(labelsBefore, removeLabels, [targetLabel]);
  let readbackLabels;

  if (sameLabelSet(plannedLabels, labelsBefore)) {
    // Nothing to change: no change request and nothing to confirm by readback.
    readbackLabels = labelsBefore;
  } else {
    try {
      mutationAttempted = true;
      await mutateLabels({ creds, key: args.issue, labels: plannedLabels });
    } catch (err) {
      if (err.code === 'AUTH_FAILED') {
        exitJson(6, { success: false, reason: 'source_unavailable' });
      }
      exitJson(7, { success: false, reason: 'mutation_failed' });
    }

    // ----------------------------------------------------------------
    // Readback verification
    // ----------------------------------------------------------------
    let issueReadback;
    try {
      issueReadback = await readIssueBack({ creds, key: args.issue });
    } catch {
      exitJson(5, { success: false, reason: 'readback_failed' });
    }

    readbackLabels = issueReadback.labels || [];

    if (!verifyReadback(readbackLabels, labelsBefore, [targetLabel], removeLabels)) {
      exitJson(5, { success: false, reason: 'readback_failed' });
    }
  }

  exitJson(exitCode, {
    success: exitCode === 0,
    reason: state,
    adopted: true,
    state: state,
    mode: mode,
    labelsBefore: labelsBefore,
    labelsAfter: readbackLabels,
    pr: { number: foundPr.number, state: foundPr.state, url: foundPr.url, headSha: headRefOid },
    readiness: readiness,
  });
}

// ==========================================================================
// CLI entry
// ==========================================================================

const _isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (_isDirectRun) main();
