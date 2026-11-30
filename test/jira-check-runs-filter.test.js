// jira-check-runs-filter.test.js — verify that fetchCheckRunsForSha passes
// an explicit `filter=latest` to the GitHub API check-runs request.
//
// The test asserts on the arguments passed to the real ghSpawn (via a
// gh stub), not on a hardcoded constant.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..');
const CLI = path.join(REPO_ROOT, 'tools', 'jira', 'claim.js');

// ==========================================================================
// Helpers
// ==========================================================================

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = createServer(handler);
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' ? addr.port : null;
      resolve({ server: srv, port, close: () => new Promise((res) => srv.close(res)) });
    });
  });
}

function writeCredsFile(dir, site) {
  const p = path.join(dir, 'jira-creds.json');
  fs.writeFileSync(p, JSON.stringify({ site, email: 'test@example.com', token: 'tok-123' }), 'utf8');
  return p;
}

function envForCli(tempDir, port, stubPath) {
  const credPath = writeCredsFile(tempDir, `http://127.0.0.1:${port}`);
  return {
    ...process.env,
    JIRA_CREDENTIALS_FILE: credPath,
    COORDINATOR_STATE_DIR: path.join(tempDir, 'state'),
    PICKUP_GH_EXEC: stubPath,
    PICKUP_GH_PREFIX_ARGS_JSON: JSON.stringify([process.execPath]),
  };
}

function runSpawn(scriptPath, args, env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const cmd = `"${process.execPath}" "${scriptPath}"${args.length ? ' ' + args.map(a => JSON.stringify(a)).join(' ') : ''}`;
    const ch = exec(cmd, { cwd: REPO_ROOT, env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const status = err ? err.code : 0;
      resolve({ status, stdout: stdout || '', stderr: stderr || '' });
    });
    ch.on('error', () => resolve({ status: null, stdout: '', stderr: 'spawn error' }));
  });
}

function drainBody(req) {
  return new Promise((resolve) => {
    if (req.method !== 'POST' && req.method !== 'PUT') { resolve(); return; }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { resolve(body); });
    req.on('error', () => { resolve(''); });
  });
}

// Build an adopt-existing server handler that tracks label mutations.
function adoptServer(mutationCalledRef) {
  const labelsRef = { current: ['project-test', 'review', 'ai-ready'] };
  return async function (req, res) {
    if (req.method === 'GET') {
      if (req.url.endsWith('/myself')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accountId: 'gate123' }));
        return;
      }
      if (req.url.endsWith('/comment')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          comments: [{
            id: '1',
            body: 'AI-REVIEW-VERDICT: ACCEPT sha=abcdef0123456789abcdef0123456789abcdef01 dispatch=ctx_abc task=task_abc run=run_abc',
            author: { accountId: 'gate123' },
          }],
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        fields: { summary: 'Test issue', status: { name: 'To Do' }, labels: labelsRef.current },
      }));
      return;
    }
    if (req.method === 'PUT') {
      const body = await drainBody(req);
      mutationCalledRef.value = true;
      if (body) {
        try {
          const parsed = JSON.parse(body);
          if (parsed.fields && Array.isArray(parsed.fields.labels)) {
            labelsRef.current = parsed.fields.labels;
          }
        } catch { /* ignore parse errors */ }
      }
      res.writeHead(204);
      res.end();
      return;
    }
    await drainBody(req);
    res.writeHead(200);
    res.end();
  };
}

// Build a gh stub that logs every invocation to a JSONL file,
// and answers check-runs from env data or inline defaults.
//
// For multi-page: when CHECK_RUNS_TOTAL is set, the stub returns
// total_count=CHECK_RUNS_TOTAL and pages pages worth of check_runs
// via env vars CHECK_RUNS_P1, CHECK_RUNS_P2, …
function makeStubWithLogging(logPath) {
  return [
    'var fs = require("fs");',
    // Always write argv to log
    'var p = ' + JSON.stringify(logPath) + ';',
    'if (p) fs.appendFileSync(p, JSON.stringify(process.argv.slice(2)) + "\\n");',
    // Check if -i (or --include) is present to decide whether to print headers
    'var printHeaders = process.argv.slice(2).includes("-i") || process.argv.slice(2).includes("--include");',
    // Extract page number from argv
    'function getPageNum() {',
    '  for (var i = 0; i < process.argv.length; i++) {',
    '    if (process.argv[i] === "-F" && typeof process.argv[i + 1] === "string" && /^page=\\d+$/.test(process.argv[i + 1])) {',
    '      return parseInt(process.argv[i + 1].substring(5), 10);',
    '    }',
    '  }',
    '  return 1;',
    '}',
    // check-runs response — read per-page env or use defaults
    'if (process.argv.slice(2).some(function (a) { return a.slice(-11) === "/check-runs"; })) {',
    '  var total = parseInt(process.env.CHECK_RUNS_TOTAL || "3", 10);',
    '  var perPage = parseInt(process.env.CHECK_RUNS_PER_PAGE || "2", 10);',
    '  if (total > 0 && total <= 100) {',
    '    var page = getPageNum();',
    '    var start = (page - 1) * perPage;',
    '    var end = Math.min(start + perPage, total);',
    '    var runs = [];',
    '    for (var i = start; i < end; i++) {',
    '      runs.push({ id: i + 1, name: i % 2 === 0 ? "Tests (ubuntu-latest)" : "Tests (windows-latest)",',
    '        status: "completed", conclusion: "success" });',
    '    }',
    '    var body = JSON.stringify({ total_count: total, check_runs: runs });',
    '    if (printHeaders) {',
    '      process.stdout.write("HTTP/1.1 200 OK\\r\\n");',
    '      process.stdout.write("content-type: application/json; charset=utf-8\\r\\n");',
    '      var totalPages = Math.ceil(total / perPage);',
    '      if (page < totalPages) {',
    '        process.stdout.write("link: <https://api.github.com/repos/test/commits/abc/check-runs?page=" + (page + 1) + ">; rel=" + "\\x22next\\x22, <https://api.github.com/repos/test/commits/abc/check-runs?page=" + totalPages + ">; rel=" + "\\x22last\\x22\\r\\n");',
    '      }',
    '      process.stdout.write("\\r\\n");',
    '    }',
    '    process.stdout.write(body + "\\n");',
    '  } else {',
    '    var body2 = JSON.stringify({ total_count: total, check_runs: [] });',
    '    if (printHeaders) { process.stdout.write("HTTP/1.1 200 OK\\r\\ncontent-type: application/json; charset=utf-8\\r\\n\\r\\n"); }',
    '    process.stdout.write(body2 + "\\n");',
    '  }',
    '} else if (process.argv.indexOf("pr") !== -1 && process.argv.indexOf("list") !== -1) {',
    '  process.stdout.write(JSON.stringify([{',
    '    number: 42, state: "OPEN",',
    '    title: "[KAN-1] Fix bug",',
    '    url: "https://gh.test/Riniro/test/pull/42"',
    '  }]) + "\\n");',
    '} else if (process.argv.indexOf("pr") !== -1 && process.argv.indexOf("view") !== -1) {',
    '  process.stdout.write(JSON.stringify({',
    '    number: 42, state: "OPEN",',
    '    headRefOid: "abcdef0123456789abcdef0123456789abcdef01",',
    '    statusCheckRollup: null',
    '  }) + "\\n");',
    '} else {',
    '  process.stdout.write("[]" + "\\n");',
    '}',
    'process.exit(0);',
  ].join('');
}

// Parse the logged argv lines and check that every check-runs page
// contains the expected `-F filter=<value>`.
function verifyFilterPresent(logPath, expectedFilter, minCalls) {
  const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(JSON.parse);

  // Find all check-runs calls
  const checkRunsCalls = lines.filter((args) => {
    return Array.isArray(args) && args[0] === 'api'
      && args.some((a) => typeof a === 'string' && a.includes('/check-runs'));
  });

  assert.ok(checkRunsCalls.length >= minCalls,
    'Expected at least ' + minCalls + ' check-runs calls, found ' + checkRunsCalls.length);

  for (const args of checkRunsCalls) {
    // args is the full argv passed to gh, e.g.:
    // [api, repos/Riniro/test/commits/abc/check-runs, --method, GET,
    //  -F, per_page=100, -F, page=1, -F, filter=latest]
    // Iterate through all -F occurrences
    let idx = 0;
    let foundFilter = false;
    while (true) {
      const fIdx = args.indexOf('-F', idx);
      if (fIdx === -1) break;
      const fVal = args[fIdx + 1];
      if (fVal && fVal.startsWith('filter=')) {
        assert.strictEqual(fVal, 'filter=' + expectedFilter,
          'check-runs call should have -F filter=' + expectedFilter);
        foundFilter = true;
      }
      idx = fIdx + 2;
    }
    if (!foundFilter) {
      assert.fail('Each check-runs call must include -F filter=' + expectedFilter);
    }
  }
}

// ==========================================================================
// Test
// ==========================================================================

describe('fetchCheckRunsForSha — explicit filter=latest', () => {
  test('filter=latest is present on every check-runs page', async () => {
    const gh = fs.mkdtempSync(path.join(tmpdir(), 'kan23-'));
    const logPath = path.join(gh, 'gh-argv.jsonl');
    fs.writeFileSync(path.join(gh, 'gh.js'), makeStubWithLogging(logPath));

    const mutationCalled = { value: false };
    const { server: srv, close: cs } = await startServer(adoptServer(mutationCalled));

    const port = srv.address().port;
    // total_count=3, per_page=2 → 2 pages: page 1 gets 2 runs, page 2 gets 1 run
    const env = {
      ...envForCli(gh, port, path.join(gh, 'gh.js')),
      CHECK_RUNS_TOTAL: '3',
      CHECK_RUNS_PER_PAGE: '2',
    };

    try {
      await runSpawn(CLI, [
        '--project', 'KAN', '--issue', 'KAN-1',
        '--repo', 'Riniro/test', '--adopt-existing',
      ], env, 15000);
    } finally {
      await cs();
    }

    // Verify both pages carried -F filter=latest
    verifyFilterPresent(logPath, 'latest', 2);
  });
});
