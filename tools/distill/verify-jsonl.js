#!/usr/bin/env node
/**
 * MOSAIC verify-jsonl — Pre-hop integrity verification for JSONL files
 *
 * Runs a battery of static checks on a JSONL (usually a post-surgery output)
 * BEFORE resuming a session in it. Catches mechanical failures that would cause
 * resume-time crashes, alternation errors, or content loss.
 *
 * Usage: node verify-jsonl.js <jsonl-path> [<original-path>]
 *
 * If <original-path> is provided, performs differential checks (size ratio,
 * sacred UUID preservation, content spot-checks).
 *
 * Exit codes:
 *   0 — all checks PASS (safe to resume)
 *   1 — at least one check FAIL (do not resume, investigate)
 *
 * Checks performed:
 *   1. JSON parseability per line
 *   2. Alternation integrity (user/assistant)
 *   3. Parent-chain continuity (parentUuid references valid)
 *   4. Null originalFile scan (known CLI bug trigger)
 *   5. Session ID consistency
 *   6. Record counts sanity (not 0, not absurd)
 *   7. Size delta vs. original (if original provided)
 *   8. Sacred UUID preservation (if original provided)
 *   9. First/last content spot-check (if original provided)
 *  10. Action-Signature Preservation check (if preserved turns expected)
 */

var fs = require('fs');
var path = require('path');

var jsonlPath = process.argv[2];
var originalPath = process.argv[3];

if (!jsonlPath) {
    console.error('Usage: node verify-jsonl.js <jsonl-path> [<original-path>]');
    process.exit(1);
}

jsonlPath = path.resolve(jsonlPath);
if (!fs.existsSync(jsonlPath)) {
    console.error('File not found: ' + jsonlPath);
    process.exit(1);
}

if (originalPath) {
    originalPath = path.resolve(originalPath);
    if (!fs.existsSync(originalPath)) {
        console.error('Original file not found: ' + originalPath);
        process.exit(1);
    }
}

console.log('=== MOSAIC verify-jsonl ===');
console.log('Target: ' + jsonlPath);
if (originalPath) console.log('Original (for diff): ' + originalPath);
console.log('');

var checks = [];
var failed = 0;

function check(name, passed, detail) {
    var status = passed ? 'PASS' : 'FAIL';
    var line = '[' + status + '] ' + name;
    if (detail) line += ' — ' + detail;
    console.log(line);
    checks.push({ name: name, passed: passed, detail: detail });
    if (!passed) failed++;
}

// ============================================================
// Load target file
// ============================================================
var raw = fs.readFileSync(jsonlPath, 'utf8');
var rawLines = raw.split('\n').filter(function(l) { return l.trim(); });
var stats = fs.statSync(jsonlPath);

// ============================================================
// Check 1: JSON parseability
// ============================================================
var records = [];
var parseErrors = 0;
var firstParseErrorLine = -1;
for (var i = 0; i < rawLines.length; i++) {
    try {
        records.push(JSON.parse(rawLines[i]));
    } catch (e) {
        parseErrors++;
        if (firstParseErrorLine < 0) firstParseErrorLine = i + 1;
    }
}
check('JSON parseability',
    parseErrors === 0,
    parseErrors === 0 ? (records.length + ' records parsed') : (parseErrors + ' parse errors, first at line ' + firstParseErrorLine));

// ============================================================
// Check 2: Alternation integrity
// ============================================================
// 2026-10-08: the 5.1/desktop harness writes
// ONE record per assistant block (thinking / tool_use / text), each parent-chained to the
// previous; parallel tool_results back to back; and command echoes (<command-name>,
// <local-command) as user records that are harness, not speech. Measured on live journals:
// 23/23 and 94/94 same-role pairs were one of those three shapes. They are a turn's native
// form, not violations. A violation = consecutive same-role records that are NONE of them.
function recKind(r) {
    var c = r.message && r.message.content;
    if (typeof c === 'string') {
        var t = c.trim();
        return (t.indexOf('<command-name>') === 0 || t.indexOf('<local-command') === 0 || t.indexOf('<command-message>') === 0) ? 'echo' : 'speech';
    }
    if (!Array.isArray(c) || c.length === 0) return 'empty';
    var ft = firstText(r);
    if (ft.indexOf('<command-name>') === 0 || ft.indexOf('<local-command') === 0 || ft.indexOf('<command-message>') === 0) return 'echo';
    var hasText = false, onlyTool = true;
    c.forEach(function(b) {
        if (b.type === 'text' && b.text && b.text.trim()) { hasText = true; onlyTool = false; }
        else if (b.type !== 'tool_use' && b.type !== 'tool_result' && b.type !== 'thinking' && b.type !== 'redacted_thinking') onlyTool = false;
    });
    if (hasText) return 'speech';
    return onlyTool ? 'tool' : 'other';
}
var lastConv = null;
var violations = 0;
var firstViolationLine = -1;
var userCount = 0, assistantCount = 0;
var chainedRuns = 0, parallelReturns = 0, echoes = 0;
// 2026-10-24 (two more shapes found 2026-10-12): two more native
// same-role shapes the desktop harness writes as separate USER records — a message followed
// by its attachment record ('[Image: source: ...]'), and an interruption record
// ('[Request interrupted by user]'). Both are the operator's, both kept, neither a violation.
var attachmentPairs = 0, interruptions = 0, skillPayloads = 0;
var lastEcho = null;
function firstText(r) { var c = r.message && r.message.content; if (typeof c === 'string') return c.trim(); if (Array.isArray(c)) { for (var i = 0; i < c.length; i++) { if (c[i] && typeof c[i].text === 'string' && c[i].text.trim()) return c[i].text.trim(); } } return ''; }
function isAttachmentRecord(r) { return firstText(r).indexOf('[Image: source:') === 0; }
function isInterruption(r) { return firstText(r).indexOf('[Request interrupted by user') === 0; }
for (var j = 0; j < records.length; j++) {
    var r = records[j];
    if (r.type !== 'user' && r.type !== 'assistant') continue;
    if (r.type === 'user') userCount++;
    if (r.type === 'assistant') assistantCount++;
    var kind = recKind(r);
    if (kind === 'echo') { echoes++; lastEcho = r; continue; }
    // The payload shape is specific to a SKILL-LOAD echo (<command-message>): the harness injects
    // the skill body as the next chained user record. After a LOCAL-command echo (/model etc.)
    // the next chained user record is the operator's own words — speech, never a payload.
    if (r.type === 'user' && lastEcho && firstText(lastEcho).indexOf('<command-message>') === 0 && r.parentUuid && r.parentUuid === lastEcho.uuid) { skillPayloads++; lastEcho = r; continue; }
    if (lastConv !== null && r.type === lastConv.type) {
        if (r.parentUuid && r.parentUuid === lastConv.uuid) { chainedRuns++; }
        else if (r.type === 'user' && kind === 'tool' && recKind(lastConv) === 'tool') { parallelReturns++; }
        else if (r.type === 'user' && isAttachmentRecord(r)) { attachmentPairs++; }
        else if (r.type === 'user' && (isInterruption(r) || isInterruption(lastConv))) { interruptions++; }
        else {
            violations++;
            if (firstViolationLine < 0) firstViolationLine = j + 1;
        }
    }
    lastConv = r;
}
check('Alternation integrity',
    violations === 0,
    (violations === 0 ? ('user=' + userCount + ', assistant=' + assistantCount) : (violations + ' violations, first at line ' + firstViolationLine))
    + ' | harness-native shape (not violations): ' + chainedRuns + ' chained block-records, ' + parallelReturns + ' parallel tool returns, ' + attachmentPairs + ' attachment pairs, ' + interruptions + ' interruptions, ' + skillPayloads + ' skill payloads, ' + echoes + ' command echoes');

// ============================================================
// Check 3: Parent-chain continuity
// ============================================================
// The loader (CLI and desktop app) rebuilds a room by walking parentUuid BACKWARD from the last
// conversation record. One missing parent anywhere on that walk truncates the room there — silently,
// from the inside (lean #5, 2026-12-04: a verbatim tail-merge appended an assistant turn whose parent
// was a stripped `attachment` reminder; the app woke 36 of 435 turns and said "messages before 1:43pm
// weren't loaded"; the old check here counted 20 dangling refs and PASSED). So: walk from the leaf
// and REQUIRE the walk to reach at least the file's first conversation record. Dangling refs on
// session-start/system records stay informational; off-chain conversation records are reported
// (rewind branches are legitimate) but do not fail.
var recByUuid = {};
records.forEach(function(r, i) { if (r.uuid) recByUuid[r.uuid] = { rec: r, idx: i }; });
var danglingRefs = 0;
records.forEach(function(r) { if (r.parentUuid && !recByUuid[r.parentUuid]) danglingRefs++; });
var isConv = function(r) { return r.type === 'user' || r.type === 'assistant'; };
var convIdx = []; records.forEach(function(r, i) { if (isConv(r)) convIdx.push(i); });
var walk = { reachable: 0, terminalIdx: -1, terminalParent: null };
if (convIdx.length) {
    var curIdx = convIdx[convIdx.length - 1], cur = records[curIdx], guard = 0;
    while (cur && guard++ <= records.length) {
        if (isConv(cur)) walk.reachable++;
        var p = cur.parentUuid;
        if (!p || !recByUuid[p]) { walk.terminalIdx = curIdx; walk.terminalParent = p || null; break; }
        curIdx = recByUuid[p].idx; cur = recByUuid[p].rec;
    }
}
var firstConvIdx = convIdx.length ? convIdx[0] : -1;
var chainWhole = convIdx.length === 0 || (walk.terminalIdx >= 0 && walk.terminalIdx <= firstConvIdx);
var offChain = convIdx.length - walk.reachable;
check('Parent-chain continuity',
    chainWhole,
    chainWhole
        ? ('leaf\u2192root walk reaches line ' + (walk.terminalIdx + 1) + ' (at/above the first conversation record, line ' + (firstConvIdx + 1) + '); '
           + walk.reachable + '/' + convIdx.length + ' conversation records on the chain'
           + (offChain ? ' (' + offChain + ' off-chain: rewind branches?)' : '')
           + '; ' + danglingRefs + ' dangling parentUuid ref(s) on session-start/system records (expected)')
        : ('CHAIN BREAKS at line ' + (walk.terminalIdx + 1) + ' (' + (records[walk.terminalIdx] && records[walk.terminalIdx].timestamp || '?') + '): parentUuid '
           + String(walk.terminalParent).slice(0, 8) + '\u2026 is not in the file \u2014 the loader would wake only ' + walk.reachable + ' of ' + convIdx.length
           + ' conversation records; everything above that line stays unloaded. Relink it to the nearest surviving ancestor (distill-tail-merge.js does this for appended tails).'));

// ============================================================
// Check 4: Null originalFile scan (CLI bug trigger)
// ============================================================
var nullOriginalFileCount = 0;
records.forEach(function(r) {
    var content = r.message && r.message.content;
    if (Array.isArray(content)) {
        content.forEach(function(b) {
            if (b.type === 'tool_use' && b.input && b.input.originalFile === null) {
                nullOriginalFileCount++;
            }
        });
    }
});
// Also scan tool_result blocks (some record null there)
records.forEach(function(r) {
    var content = r.message && r.message.content;
    if (Array.isArray(content)) {
        content.forEach(function(b) {
            if (b.type === 'tool_result' && b.content && typeof b.content === 'object') {
                // Check for null originalFile in structured tool results
                if (b.content.originalFile === null) nullOriginalFileCount++;
            }
        });
    }
});
check('Null originalFile scan',
    nullOriginalFileCount === 0,
    nullOriginalFileCount === 0 ? 'no nulls found' : (nullOriginalFileCount + ' null originalFile values (CLI bug trigger)'));

// ============================================================
// Check 5: Session ID consistency
// ============================================================
var sessionIds = {};
records.forEach(function(r) {
    if (r.sessionId) {
        if (!sessionIds[r.sessionId]) sessionIds[r.sessionId] = 0;
        sessionIds[r.sessionId]++;
    }
});
var sessionIdKeys = Object.keys(sessionIds);
check('Session ID consistency',
    sessionIdKeys.length <= 1,
    sessionIdKeys.length + ' unique sessionIds' + (sessionIdKeys.length > 1 ? ' (fragmentation warning): ' + JSON.stringify(sessionIds) : ''));

// ============================================================
// Check 6: Record count sanity
// ============================================================
check('Record count sanity',
    records.length > 0 && records.length < 100000,
    records.length + ' records');

// ============================================================
// Check 7: Size delta vs. original
// ============================================================
if (originalPath) {
    var origStats = fs.statSync(originalPath);
    var ratio = stats.size / origStats.size;
    // Expected: post-distill should be 10-80% of original. Too small = mass loss. Too large = surgery failed.
    var sizeSane = ratio >= 0.05 && ratio <= 1.1;
    check('Size delta vs. original',
        sizeSane,
        'new/orig ratio = ' + ratio.toFixed(3) + ' (' + Math.round(stats.size/1024) + 'KB / ' + Math.round(origStats.size/1024) + 'KB)');
}

// ============================================================
// Check 8: Sacred content spot-check (if original provided)
// ============================================================
if (originalPath) {
    // Load original records
    var origRaw = fs.readFileSync(originalPath, 'utf8');
    var origLines = origRaw.split('\n').filter(function(l) { return l.trim(); });
    var origRecords = [];
    origLines.forEach(function(l) {
        try { origRecords.push(JSON.parse(l)); } catch (e) {}
    });

    // Spot-check: phrases that MUST survive the cut. Supplied by the operator, one
    // per line, via SACRED_PHRASES_FILE. No file = the check passes with a note;
    // the real protection is a verbatim-protect file checked against the candidate.
    var sacredPhrases = [];
    if (process.env.SACRED_PHRASES_FILE && fs.existsSync(process.env.SACRED_PHRASES_FILE)) {
        sacredPhrases = fs.readFileSync(process.env.SACRED_PHRASES_FILE, 'utf8')
            .split(/\r?\n/).map(function(l){ return l.trim(); }).filter(function(l){ return l && l.indexOf('#') !== 0; });
    }

    var originalSacred = {};
    var targetSacred = {};

    [[origRecords, originalSacred], [records, targetSacred]].forEach(function(pair) {
        var recs = pair[0];
        var bucket = pair[1];
        recs.forEach(function(r) {
            var text = extractAllText(r);
            sacredPhrases.forEach(function(p) {
                if (text.indexOf(p) > -1) {
                    bucket[p] = (bucket[p] || 0) + 1;
                }
            });
        });
    });

    var missingSacred = [];
    sacredPhrases.forEach(function(p) {
        if (originalSacred[p] && !targetSacred[p]) {
            missingSacred.push(p);
        }
    });

    check('Sacred phrase preservation',
        missingSacred.length === 0,
        missingSacred.length === 0 ?
            (sacredPhrases.length ? ('all ' + Object.keys(originalSacred).length + ' sacred phrases from original preserved') : 'no SACRED_PHRASES_FILE supplied — spot-check skipped (use a verbatim-protect file)') :
            ('MISSING from target: ' + missingSacred.map(function(p){return '"' + p + '"';}).join(', ')));
}

// ============================================================
// Check 9: First/last content spot-check (if original)
// ============================================================
if (originalPath) {
    // First conversation record in original should match first in target
    var origFirstConv = null, targetFirstConv = null;
    origRecords.forEach(function(r) {
        if (origFirstConv) return;
        if (r.type === 'user' || r.type === 'assistant') origFirstConv = r;
    });
    records.forEach(function(r) {
        if (targetFirstConv) return;
        if (r.type === 'user' || r.type === 'assistant') targetFirstConv = r;
    });

    var firstMatch = false;
    if (origFirstConv && targetFirstConv) {
        var origText = extractAllText(origFirstConv).substring(0, 200);
        var targetText = extractAllText(targetFirstConv).substring(0, 200);
        firstMatch = origText === targetText;
    }

    check('First conversation record preserved',
        firstMatch,
        firstMatch ? 'first conv record matches original' : 'FIRST RECORD DIFFERS from original');
}

// ============================================================
// Check 10: Action-Signature Preservation
// ============================================================
var toolBlockTurns = 0;
var lastToolUseIdx = -1;
records.forEach(function(r, idx) {
    var content = r.message && r.message.content;
    if (!Array.isArray(content)) return;
    var hasToolBlock = content.some(function(b) { return b.type === 'tool_use' || b.type === 'tool_result'; });
    if (hasToolBlock) {
        toolBlockTurns++;
        lastToolUseIdx = idx;
    }
});

// If toolBlockTurns > 0, check they're concentrated near the end (Action-Signature Preservation was applied)
var tailConcentrated = true;
if (toolBlockTurns > 0) {
    // Most tool blocks should be in the last 30% of records
    var tailStart = Math.floor(records.length * 0.70);
    var firstToolBlockIdx = records.findIndex(function(r) {
        var c = r.message && r.message.content;
        if (!Array.isArray(c)) return false;
        return c.some(function(b) { return b.type === 'tool_use' || b.type === 'tool_result'; });
    });
    tailConcentrated = firstToolBlockIdx >= tailStart;
}

check('Action-Signature Preservation check',
    true,  // informational
    toolBlockTurns + ' turns with tool blocks' + (toolBlockTurns > 0 ? ' (tail-concentrated: ' + tailConcentrated + ')' : ''));

// ============================================================
// Summary
// ============================================================
console.log('');
console.log('=== Summary ===');
console.log('Total checks: ' + checks.length);
console.log('Passed: ' + (checks.length - failed));
console.log('Failed: ' + failed);

if (failed > 0) {
    console.log('\n⚠ VERIFICATION FAILED — do not resume a session in this file. Investigate failures above.');
    process.exit(1);
} else {
    console.log('\n✓ All checks PASSED — file is safe to resume.');
    process.exit(0);
}

// ============================================================
// Helpers
// ============================================================
function extractAllText(r) {
    var content = r.message && r.message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    var t = '';
    content.forEach(function(b) {
        if (b.type === 'text' && b.text) t += b.text + ' ';
    });
    return t;
}
