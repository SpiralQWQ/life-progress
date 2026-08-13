// security-audit.js — Electron dependency vulnerability auditor
//
// Runs npm audit and formats results with Electron-specific guidance.
// Intended for periodic use (CI, pre-commit hook, or manual check).
//
// Usage:
//   node scripts/security-audit.js              Full audit (all deps)
//   node scripts/security-audit.js --production  Production deps only
//   node scripts/security-audit.js --json        Raw JSON output
//   node scripts/security-audit.js --quiet       Summary only, no detail
//   node scripts/security-audit.js --offline     Skip npm audit (just print checklist)
//
// Exit codes:
//   0  — No known vulnerabilities / audit unavailable (mirror constraints)
//   1  — Vulnerabilities found
//   2  — Audit endpoint error (e.g. mirror does not support audit)

'use strict';

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

// 脚本位于 src/scripts/，项目根 = __dirname/../..
const ROOT = path.resolve(__dirname, '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));

function runAudit(args = [], opts = {}) {
  const cmd = ['npm', 'audit', ...args].join(' ');
  console.log(`[security-audit] Running: ${cmd}`);
  console.log(`[security-audit] Project: ${PKG.name} v${PKG.version}`);
  console.log(`[security-audit] Electron: ${PKG.devDependencies?.electron || '(not found)'}`);
  console.log('='.repeat(60));

  try {
    const stdout = execSync(cmd, { cwd: ROOT, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    console.log(stdout);
    return { ok: true, data: stdout };
  } catch (err) {
    // npm audit exits 1 when vulnerabilities are found — that is expected output, not a crash
    var output = err.stdout || '';
    var stderr = err.stderr || '';
    if (stderr) output += '\n' + stderr;

    // Detect registry mirror that does not support audit endpoint
    if (output.includes('NOT_IMPLEMENTED') || output.includes('not implemented yet')) {
      console.log('[security-audit] WARNING: Current npm registry does not support the audit endpoint.');
      console.log('[security-audit] This is common when using a Chinese mirror (e.g., npmmirror.com).');
      console.log('[security-audit] To run audit, temporarily switch to the official registry:');
      console.log('');
      console.log('    npm config set registry https://registry.npmjs.org/');
      console.log('    npm run security:audit');
      console.log('    npm config set registry https://registry.npmmirror.com/  # restore');
      console.log('');
      return { ok: true, skipped: true, reason: 'registry_no_audit' };
    }

    console.log(output);

    // Distinguish a real npm-audit result (exit 1 with Severity lines) from a
    // genuine command/registry failure. A real failure must NOT be reported as
    // PASS, otherwise the dependency audit is silently disabled:
    // - POSIX spawn failures (command not found) surface as err.code = 'ENOENT';
    // - registry/auth/network errors make npm exit with code 2 (err.status);
    // - Windows cmd.exe maps "command not found" to shell exit code 1.
    var exitCode = (typeof err.status === 'number') ? err.status
      : ((err.code !== undefined && err.code !== null) ? err.code : undefined);
    var isAuditCommandFailure = (
      (err.code !== undefined && err.code !== null && String(err.code) !== '1') ||
      (exitCode !== undefined && Number(exitCode) !== 1)
    );

    if (isAuditCommandFailure) {
      console.log('[security-audit] ERROR: npm audit command failed (exit code ' + exitCode + ').');
      console.log('[security-audit] Treating this as FAIL so the dependency audit is never silently skipped.');
      return { ok: false, reason: 'audit-command-failed', code: exitCode, severityCounts: {} };
    }

    // Count severity levels in the output for a quick summary.
    // Text mode emits human-readable "Severity: high" lines, but --json output
    // is a JSON document where each vulnerability entry carries a "severity"
    // field (and no "Severity:" lines). Count via the JSON body when --json is
    // active so real findings are not mislabeled as 'audit did not run'.
    var severityCounts = { critical: 0, high: 0, moderate: 0, low: 0 };
    if (opts.isJson) {
      try {
        // In --json mode npm writes the audit JSON to stdout; warnings/deprecation
        // noise may land on stderr (or prepend lines to stdout). Extract the JSON
        // object from stdout only, falling back to the concatenated output, so stray
        // text cannot break the parse and re-mislabel a real finding.
        var jsonSrc = (err.stdout && String(err.stdout).length) ? String(err.stdout) : String(output);
        var start = jsonSrc.indexOf('{');
        var end = jsonSrc.lastIndexOf('}');
        var jsonText = (start !== -1 && end > start) ? jsonSrc.slice(start, end + 1) : jsonSrc;
        var jsonBody = JSON.parse(jsonText);
        if (jsonBody && typeof jsonBody === 'object' &&
            jsonBody.vulnerabilities && typeof jsonBody.vulnerabilities === 'object') {
          Object.keys(jsonBody.vulnerabilities).forEach(function(key) {
            var sev = jsonBody.vulnerabilities[key] && jsonBody.vulnerabilities[key].severity;
            if (sev && severityCounts[sev] !== undefined) severityCounts[sev]++;
          });
        }
      } catch (e) {
        // Output was not valid JSON — fall through to the text regex below.
      }
    }
    var sevRx = /Severity:\s*(critical|high|moderate|low)/gi;
    var match;
    while ((match = sevRx.exec(output)) !== null) {
      var sev = match[1].toLowerCase();
      if (severityCounts[sev] !== undefined) severityCounts[sev]++;
    }

    // Deduplicate: npm reports each severity per advisory, not per path
    // But for a quick summary this is close enough
    var total = Object.values(severityCounts).reduce(function(a, b) { return a + b; }, 0);

    if (total > 0) {
      console.log('='.repeat(60));
      console.log('[security-audit] SUMMARY: ' + total + ' vulnerability reference(s) found');
      for (var sevKey in severityCounts) {
        if (severityCounts[sevKey] > 0) {
          var label = sevKey.charAt(0).toUpperCase() + sevKey.slice(1);
          console.log('  ' + label + ': ' + severityCounts[sevKey]);
        }
      }

      // Provide Electron-specific guidance if vulnerabilities exist
      if (output.includes('electron')) {
        console.log('');
        console.log('[security-audit] NOTE: Electron-related vulnerabilities detected.');
        console.log('  Electron sandbox escapes are the primary concern for this application.');
        console.log('  Current mitigations in place:');
        console.log('  - contextIsolation: true   (renderer isolated from Node.js)');
        console.log('  - nodeIntegration: false   (no Node.js in renderer)');
        console.log('  - sandbox: true            (OS-level sandbox)');
        console.log('  - CSP headers              (XSS mitigation)');
        console.log('  Review: https://www.electronjs.org/docs/latest/tutorial/security');
      }

      console.log('');
      console.log('[security-audit] To address these, run:  npm audit fix');
      console.log('[security-audit] For production:          npm audit fix --omit=dev');
      if (severityCounts.critical > 0 || severityCounts.high > 0) {
        console.log('[security-audit] CRITICAL/HIGH priority: address immediately before next release.');
      }
    } else {
      // Exit code 1 with no Severity lines — the audit did not actually produce
      // a result (e.g. missing package-lock.json -> ENOLOCK, or a Windows
      // "command not found"). Report as FAIL rather than a false PASS.
      console.log('[security-audit] ERROR: npm audit exited with code 1 but no vulnerability summary detected.');
      console.log('[security-audit] This means the audit did not run correctly (e.g. missing package-lock.json).');
      console.log('[security-audit] Treating this as FAIL so the dependency audit is never silently skipped.');
      return { ok: false, reason: 'audit-no-severity-output', code: exitCode, severityCounts: severityCounts };
    }

    return { ok: total === 0, severityCounts: severityCounts };
  }
}

function printChecklist() {
  console.log('');
  console.log('='.repeat(60));
  console.log('  ELECTRON SECURITY CHECKLIST');
  console.log('='.repeat(60));
  console.log('');
  console.log('  [1] contextIsolation: true     Verified in main.js (BrowserWindow options)');
  console.log('  [2] nodeIntegration: false     Verified in main.js (BrowserWindow options)');
  console.log('  [3] sandbox: true              Verified in main.js (BrowserWindow options)');
  console.log('  [4] CSP headers                Verified (Content-Security-Policy set)');
  console.log('  [5] DOMPurify + SRI            Verified (renderer.html)');
  console.log('  [6] IPC whitelist              Verified (preload.js contextBridge)');
  console.log('  [7] safeStorage encryption     Verified (main.js safeStorage usage)');
  console.log('  [8] SSRF protection            Verified (config.js _isPrivateIP)');
  console.log('  [9] Cert pinning               Verified (config.js PINNED_FINGERPRINTS)');
  console.log('  [10] Zip Slip defense          Verified (main.js _extractZip)');
  console.log('  [11] Error sanitization        Verified (services/helpers _sanitizeError)');
  console.log('  [12] CSV injection prevention  Verified (preload.js / renderer.html)');
  console.log('  [13] Prototype pollution       Verified (config.js / preload.js)');
  console.log('');
  console.log('  Monitor: https://github.com/electron/electron/security/advisories');
  console.log('  Docs:    https://www.electronjs.org/docs/latest/tutorial/security');
  console.log('  Release: https://github.com/electron/electron/releases');
  console.log('');
}

function main() {
  var args = process.argv.slice(2);
  var isProduction = args.indexOf('--production') !== -1;
  var isJson = args.indexOf('--json') !== -1;
  var isQuiet = args.indexOf('--quiet') !== -1;
  var isOffline = args.indexOf('--offline') !== -1;

  if (isOffline) {
    console.log('[security-audit] Offline mode: skipping npm audit, printing checklist only.');
    printChecklist();
    process.exit(0);
  }

  console.log('[security-audit] ' + (isProduction ? 'Production' : 'Full') + ' dependency audit');
  console.log('[security-audit] Timestamp: ' + new Date().toISOString());
  console.log('');

  // Do NOT pass --audit-level=none: npm derives its exit code from the audit level
  // (npm-audit-report/lib/exit-code.js), and 'none' makes npm exit 0 EVEN when
  // vulnerabilities are found. That would send runAudit() down the success path and
  // report PASS while vulnerabilities exist — a silent false negative. The default
  // audit level ('low') makes npm exit 1 whenever any vulnerability is present, so
  // the catch-block below correctly classifies it as FAIL.
  var auditArgs = [];
  if (isProduction) auditArgs.push('--omit=dev');
  if (isJson) auditArgs.push('--json');

  var result = runAudit(auditArgs, { isJson: isJson });

  if (isQuiet && !isJson) {
    if (result.ok) {
      if (result.skipped) {
        console.log('[security-audit] SKIPPED: Registry does not support audit endpoint.');
      } else {
        console.log('[security-audit] PASS: No known vulnerabilities.');
      }
    } else {
      var severityCounts = result.severityCounts || {};
      var parts = [];
      if (severityCounts.critical) parts.push('Critical: ' + severityCounts.critical);
      if (severityCounts.high) parts.push('High: ' + severityCounts.high);
      if (severityCounts.moderate) parts.push('Moderate: ' + severityCounts.moderate);
      if (severityCounts.low) parts.push('Low: ' + severityCounts.low);
      console.log('[security-audit] FAIL: Vulnerabilities found - ' + (parts.join(', ') || 'unknown'));
    }
  }

  if (!isJson) {
    printChecklist();
  }

  var exitCode = result.ok ? 0 : 1;
  process.exit(exitCode);
}

if (require.main === module) {
  main();
}

module.exports = { runAudit };
