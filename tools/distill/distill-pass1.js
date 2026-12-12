#!/usr/bin/env node
/**
 * MOSAIC /distill — Pass 1: Tool Strip + Action-Signature Preservation
 *
 * Strips non-conversation content from a JSONL session file:
 * - Tool results, tool_use blocks (EXCEPT the last N preserved via Action-Signature Preservation)
 * - Base64 images (replaced with a short marker; DISTILL_IMAGE_MARKER to customize)
 * - Progress records, file-history-snapshot, queue-operation
 * - Local command blocks, command-name/args blocks
 * - System reminders over 500 chars (compressed)
 *
 * Then fixes alternation violations by merging consecutive same-role messages.
 *
 * Action-Signature Preservation (anti-ghost-writing):
 * The last N tool exchanges (assistant tool_use + matching user tool_result) are
 * preserved verbatim. This maintains the pattern signature that cues the model to
 * INVOKE tools on resume rather than ghost-narrate them. Ghost-writing is the
 * failure mode where the model produces tool-shaped text without actually calling
 * the tools — observed to increase with successive distills as tool_use blocks
 * get stripped, leaving narrative descriptions without invocations.
 *
 * Configurable via ACTION_SIGNATURE_N environment variable (default: 10).
 * Set to 0 to disable (legacy behavior: strip all tool blocks).
 *
 * Usage: node distill-pass1.js <jsonl-path> [--dry-run]
 *
 * Creates a versioned backup before modifying the file.
 */

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

// Parse args
var args = process.argv.slice(2);
var dryRun = args.indexOf('--dry-run') > -1;
var jsonlPath = args.filter(function(a) { return a !== '--dry-run'; })[0];

if (!jsonlPath) {
    console.error('Usage: node distill-pass1.js <jsonl-path> [--dry-run]');
    process.exit(1);
}

// Resolve path
jsonlPath = path.resolve(jsonlPath);
if (!fs.existsSync(jsonlPath)) {
    console.error('File not found: ' + jsonlPath);
    process.exit(1);
}

// Extract session ID from filename
var filename = path.basename(jsonlPath, '.jsonl');
var sessionId = filename;

// Create backup directory.
// DISTILL_BACKUP_DIR overrides the default (found 2026-07-14: the default
// resolves relative to the SCRIPT's location, not the session's, so a copy of
// this script elsewhere would back up elsewhere — set the env var to pin it).
// Text that replaces a stripped image so the conversation still reads. Override
// with DISTILL_IMAGE_MARKER (e.g. '[image shared by <name>]').
var IMAGE_MARKER = process.env.DISTILL_IMAGE_MARKER || '[image shared]';
var backupBase = process.env.DISTILL_BACKUP_DIR
    ? path.resolve(process.env.DISTILL_BACKUP_DIR)
    : path.resolve(__dirname, '..', 'session-backups');
var backupDir = path.join(backupBase, sessionId);
if (!fs.existsSync(backupBase)) fs.mkdirSync(backupBase, { recursive: true });
if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

// Count existing versions
var existingVersions = fs.readdirSync(backupDir).filter(function(f) { return f.match(/^v\d+_/); });
var versionNum = existingVersions.length + 1;
var timestamp = new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
var backupName = 'v' + versionNum + '_' + timestamp + '_pre-distill.jsonl';
var backupPath = path.join(backupDir, backupName);

// Read file
var raw = fs.readFileSync(jsonlPath, 'utf8');
var lines = raw.split('\n').filter(function(l) { return l.trim(); });
var originalSize = fs.statSync(jsonlPath).size;
console.log('=== MOSAIC /distill — Pass 1: Tool Strip + Action-Signature ===');
console.log('Session: ' + sessionId);
console.log('Input: ' + lines.length + ' lines, ' + Math.round(originalSize / 1024) + 'KB');

// Backup
if (!dryRun) {
    fs.copyFileSync(jsonlPath, backupPath);
    console.log('Backup: ' + backupName);
} else {
    console.log('[DRY RUN] Would backup to: ' + backupName);
}

// === ACTION-SIGNATURE PRESERVATION: identify last N tool exchanges ===
var PRESERVE_LAST_N = parseInt(process.env.ACTION_SIGNATURE_N || '10', 10);
var preserveUuids = Object.create(null);
var toolExchangeCount = 0;
var preservedTurnCount = 0;

if (PRESERVE_LAST_N > 0) {
    for (var s = lines.length - 1; s >= 0 && toolExchangeCount < PRESERVE_LAST_N; s--) {
        try {
            var scanObj = JSON.parse(lines[s]);
            if (scanObj.type !== 'assistant') continue;
            var scanContent = scanObj.message && scanObj.message.content;
            if (!Array.isArray(scanContent)) continue;
            var toolUseBlocks = scanContent.filter(function(b) { return b.type === 'tool_use'; });
            if (toolUseBlocks.length === 0) continue;

            // Preserve this assistant turn
            if (scanObj.uuid && !preserveUuids[scanObj.uuid]) {
                preserveUuids[scanObj.uuid] = true;
                preservedTurnCount++;
            }
            toolExchangeCount++;

            // Find matching tool_result turns (user-role) that follow,
            // until the next assistant turn
            var toolUseIds = {};
            toolUseBlocks.forEach(function(b) { if (b.id) toolUseIds[b.id] = true; });

            for (var f = s + 1; f < lines.length; f++) {
                try {
                    var fwdObj = JSON.parse(lines[f]);
                    if (fwdObj.type === 'assistant') break;  // stop at next assistant
                    if (fwdObj.type !== 'user') continue;
                    var fwdContent = fwdObj.message && fwdObj.message.content;
                    if (!Array.isArray(fwdContent)) continue;
                    var hasMatchingResult = fwdContent.some(function(b) {
                        return b.type === 'tool_result' && b.tool_use_id && toolUseIds[b.tool_use_id];
                    });
                    if (hasMatchingResult && fwdObj.uuid && !preserveUuids[fwdObj.uuid]) {
                        preserveUuids[fwdObj.uuid] = true;
                        preservedTurnCount++;
                    }
                } catch(e) { /* skip malformed */ }
            }
        } catch(e) { /* skip malformed */ }
    }
    console.log('Action-Signature Preservation: preserving last ' + toolExchangeCount + ' tool exchanges (' + preservedTurnCount + ' turns, N=' + PRESERVE_LAST_N + ')');
} else {
    console.log('Action-Signature Preservation: DISABLED (N=0, legacy behavior)');
}

// === LEAN PASS ===
// 2026-09-16 lifeboat audit NEW-11: this tool used to drop every unrecognized
// record/block type silently — a vendor jsonl schema change would turn
// "distill" into "erase with exit 0". Unknowns are now counted and gate the
// in-place write (DISTILL_ACK_UNKNOWN=1 overrides after human inspection).
var KNOWN_DROPPED_TYPES = {
    'progress': 1, 'file-history-snapshot': 1, 'queue-operation': 1,
    'attachment': 1, 'bridge-session': 1, 'custom-title': 1, 'mode': 1,
    'summary': 1, 'compact-boundary': 1, 'task-notification': 1,
    // 2026-10-08 : the desktop-app era's eight, confirmed by a census of 178 session
    // files over 30 days:
    // none of these ever carries message/content/text/prompt. Pure harness state.
    'atis-latch': 1, 'agent-name': 1, 'file-history-delta': 1, 'cost-state': 1,
    'pr-link': 1, 'frame-link': 1, 'artifact-autoreact-ledger': 1, 'artifact-comment-monitor': 1,
    // 2026-10-24: request telemetry.
    // 'api-request' (params/shapeHash/requestDigest) and 'api-request-shape' carry no
    // speech. 'api-request-blob' is handled by name below (hash-aware): its message is a
    // COPY of what was sent to the API — duplicates of real turns + system reminders.
    'api-request': 1, 'api-request-shape': 1,
    // 2026-12-08 (Claude Code 2.1.335, the app's bundled CLI): session-owner (account/org uuids), atis-latch ({atis:''}),
    // data-flow-records ({v,records:[]}), derived-from (session lineage), cost-state (cost totals). Bookkeeping; no conversation text.
    // Caught by the NEW-11 guard on a throwaway room's journal; taught here after inspection.
    'session-owner': 1, 'atis-latch': 1, 'data-flow-records': 1, 'derived-from': 1, 'cost-state': 1,
    // 2026-12-04 (Mac hand): four harness-bookkeeping types new since 11-23 — tool-name lists,
    // resume lineage, event ids. No conversation text. The NEW-11 guard caught them; taught here.
    'tools-used': 1, 'derived-from': 1, 'data-flow-incomplete': 1, 'data-flow-records': 1
};
var unknownTypes = {};
var unknownBlocks = {};
// 2026-10-08: speech must never vanish wearing a plumbing costume (the 08-19 class).
var unknownSpeech = {};        // unknown type AND conversation-shaped content -> hard abort
var humanConverted = 0;        // type 'human' (the April bridge's speech) -> normalized to 'user'
var undeliveredQueued = 0;     // queue-operation enqueue never delivered in this file -> kept VERBATIM
var lastPromptCollapsed = 0;   // same-prompt last-prompt runs -> keep the newest leaf only
// 2026-12-09: 'relocated'
// ({type, relocatedCwd, sessionId}; 119 bytes; about two per turn) is the app's per-turn pointer to
// the session's working folder. No speech. The NEW-11 guard caught 72 of them; taught here after
// inspection. Kept: the NEWEST one, so a session that really was moved to another folder keeps its
// last-known folder through the cut; the rest are superseded rewrites of the same pointer. A record
// typed 'relocated' that carries conversation-shaped content is NOT this shape: it falls through
// to the unknown-type guard and aborts as speech in a plumbing costume.
var relocatedNewestIdx = -1, relocatedCollapsed = 0, relocatedCwds = Object.create(null);
function isRelocatedPointer(o) { return !!o && o.type === 'relocated' && typeof o.relocatedCwd === 'string' && !looksLikeSpeech(o); }
var blobStats = { records: 0, dupBlocks: 0, plumbingBlocks: 0, unmatchedBlocks: 0, unmatchedSamples: [] };
var convTextSet = Object.create(null); // normalized text of EVERY user/assistant text block in the input
var convTextLong = [];                 // the same texts, >= 80 chars, for containment tests (blobs bundle a turn with its reminders)
var PLUMBING_MARKS = ['<system-reminder>', '<local-command', '<command-', '<total_tokens>', '# environment', '<task-notification>', '<ci-monitor-event>', '[system notification', '<local-command-caveat>'];
function isPlumbingText(t) { var l = t.toLowerCase(); for (var i = 0; i < PLUMBING_MARKS.length; i++) { if (l.indexOf(PLUMBING_MARKS[i].toLowerCase()) > -1) return true; } return false; }
function normText(t) { return String(t).replace(/\s+/g, ' ').trim().toLowerCase(); }
function looksLikeSpeech(o) {
    if (o.message && o.message.content) return true;
    if (typeof o.text === 'string' && o.text.trim()) return true;
    if (typeof o.prompt === 'string' && o.prompt.trim()) return true;
    if (typeof o.content === 'string' && o.content.trim()) return true;
    return false;
}
// Pre-pass: every user/attachment text (normalized) with its line index, so an enqueued
// prompt can be checked for later delivery; and the last-prompt runs to collapse.
var userTextIndex = [];
var lastPromptDrop = Object.create(null);
(function prePass() {
    var prevLP = null;
    for (var pi = 0; pi < lines.length; pi++) {
        var o; try { o = JSON.parse(lines[pi]); } catch (e) { continue; }
        if ((o.type === 'user' || o.type === 'assistant' || o.type === 'human') && o.message && Array.isArray(o.message.content)) {
            o.message.content.forEach(function(b) { if (b && typeof b.text === 'string' && b.text.trim()) { var nt0 = normText(b.text); convTextSet[nt0] = 1; if (nt0.length >= 80) convTextLong.push(nt0); } });
        } else if ((o.type === 'user' || o.type === 'assistant' || o.type === 'human') && o.message && typeof o.message.content === 'string' && o.message.content.trim()) {
            var nt1 = normText(o.message.content); convTextSet[nt1] = 1; if (nt1.length >= 80) convTextLong.push(nt1);
        }
        if (o.type === 'user' || o.type === 'attachment' || o.type === 'human') {
            var parts = [];
            var m = o.message; var c = m && m.content;
            if (typeof c === 'string') parts.push(c);
            else if (Array.isArray(c)) c.forEach(function(b) { if (b && typeof b.text === 'string') parts.push(b.text); });
            if (o.attachment && typeof o.attachment.prompt === 'string') parts.push(o.attachment.prompt);
            if (parts.length) userTextIndex.push({ idx: pi, text: normText(parts.join(' ')) });
        }
        if (isRelocatedPointer(o)) { relocatedNewestIdx = pi; relocatedCwds[o.relocatedCwd] = (relocatedCwds[o.relocatedCwd] || 0) + 1; }
        if (o.type === 'last-prompt') {
            // a run of records with the SAME prompt text = the harness advancing the leaf pointer
            // inside one turn; the newest (last) carries the live leaf. Older ones are superseded
            // by construction. Runs are contiguous in the last-prompt sequence only.
            if (prevLP !== null && prevLP.text === String(o.lastPrompt || '')) { lastPromptDrop[prevLP.idx] = 1; }
            prevLP = { idx: pi, text: String(o.lastPrompt || '') };
        }
    }
})();
function deliveredLater(idx, content) {
    var needle = normText(content).slice(0, 80);
    if (needle.length < 12) return true; // too short to be anyone's words
    for (var k = 0; k < userTextIndex.length; k++) {
        if (userTextIndex[k].idx > idx && userTextIndex[k].text.indexOf(needle) >= 0) return true;
    }
    return false;
}
var convInputCount = 0;
var parseFailures = 0;

function leanLine(line, idx) {
    try {
        var obj = JSON.parse(line);
        // 2026-10-08: the April MOSAIC bridge wrote speech under type 'human'. Speech in an
        // old costume is still speech -- normalize to 'user' and keep (never drop a message).
        if (obj.type === 'human' && obj.message && obj.message.content) { obj.type = 'user'; humanConverted++; line = JSON.stringify(obj); }
        var isPreserved = obj.uuid && preserveUuids[obj.uuid];
        if (obj.type === 'user' || obj.type === 'assistant') convInputCount++;

        // KEEP: user and assistant messages WITH text (or preserved tool blocks)
        if (obj.type === 'user' || obj.type === 'assistant') {
            var c = obj.message && obj.message.content;
            if (Array.isArray(c)) {
                var cleaned = JSON.parse(JSON.stringify(obj));
                cleaned.message.content = c.filter(function(b) {
                    // Action-Signature Preservation: keep tool blocks in preserved turns
                    if (isPreserved && (b.type === 'tool_use' || b.type === 'tool_result')) {
                        return true;
                    }
                    // Strip tool_use and tool_result blocks in non-preserved turns
                    if (b.type === 'tool_use') return false;
                    if (b.type === 'tool_result') return false;
                    // Replace images with markers
                    if (b.type === 'image') return false;
                    if (b.type === 'text' && b.text) {
                        // Strip local-command blocks
                        if (b.text.trim().indexOf('<local-command') === 0) return false;
                        if (b.text.trim().indexOf('<command-name>') === 0) return false;
                        if (b.text.trim().indexOf('<command-args>') === 0) return false;
                        if (b.text.trim().indexOf('<local-command-stdout>') === 0) return false;
                        if (b.text.trim().indexOf('<command-output>') === 0) return false;
                        // Strip skill loading blocks
                        if (b.text.trim().indexOf('<command-message>') === 0) return false;
                        // Compress system-reminders over 500 chars
                        if (b.text.indexOf('<system-reminder>') > -1 && b.text.length > 500) {
                            var start = b.text.indexOf('<system-reminder>');
                            var end = b.text.indexOf('</system-reminder>');
                            if (end > start) {
                                b.text = b.text.substring(0, start) + b.text.substring(end + 18);
                            }
                        }
                        return b.text.trim().length > 0;
                    }
                    // Known-stripped block types (scratchpad is plumbing here;
                    // the sacred check guards any loss that matters)
                    if (b.type === 'thinking' || b.type === 'redacted_thinking') return false;
                    // NEW-11 guard: an unrecognized block type is counted, never
                    // silently vanished
                    unknownBlocks[b.type] = (unknownBlocks[b.type] || 0) + 1;
                    return false;
                });

                // Check if any image blocks were removed — add marker
                var hadImages = c.some(function(b) { return b.type === 'image'; });
                if (hadImages) {
                    cleaned.message.content.push({ type: 'text', text: IMAGE_MARKER });
                }

                if (cleaned.message.content.length > 0) {
                    return JSON.stringify(cleaned);
                }
                return null;
            } else if (typeof c === 'string' && c.trim()) {
                if (c.trim().indexOf('<local-command') === 0) return null;
                if (c.trim().indexOf('<command-name>') === 0) return null;
                return line;
            }
            return null;
        }

        // KEEP: system messages (small, needed for session structure)
        if (obj.type === 'system') return line;

        // KEEP: last-prompt markers (session structure) -- 2026-10-08: collapse same-prompt
        // runs to the newest leaf (observed 2026-09-21: ~2-9 per turn, each a
        // pointer rewrite). The final record of the file is always kept by construction.
        if (obj.type === 'last-prompt') {
            if (lastPromptDrop[idx]) { lastPromptCollapsed++; return null; }
            return line;
        }

        // KEEP-AS-SPEECH: mid-turn human interjections wear an attachment
        // costume (type=queued_command, origin.kind=human, full text in
        // .prompt) — the OPERATOR'S WORDS, not plumbing. Convert to a clean
        // user record so the operator's voice lives in the conversation layer.
        // Found 2026-08-19: a verbatim-protect check halted a distill because a
        // pasted message rode one of these and the cut lost it.
        // The check caught its first real loss; this rule is the repair.
        if (obj.type === 'attachment' && obj.attachment &&
            obj.attachment.type === 'queued_command' &&
            obj.attachment.origin && obj.attachment.origin.kind === 'human' &&
            typeof obj.attachment.prompt === 'string' && obj.attachment.prompt.trim()) {
            var interjection = {
                parentUuid: obj.parentUuid || null,
                sessionId: obj.sessionId,
                timestamp: obj.timestamp,
                uuid: obj.uuid,
                type: 'user',
                cwd: obj.cwd,
                version: obj.version,
                gitBranch: obj.gitBranch,
                isSidechain: obj.isSidechain,
                userType: obj.userType || 'external',
                midTurnInterjection: true,
                message: {
                    role: 'user',
                    content: [{ type: 'text', text: obj.attachment.prompt }]
                }
            };
            return JSON.stringify(interjection);
        }

        // 2026-10-24: api-request-blob = a copy of what was SENT to the API. Hash-aware rule
        //: a text block that matches a real user/assistant record is a
        // duplicate (plumbing); <system-reminder> / empty blocks are plumbing; anything else
        // is counted and WARNED as unmatched speech-shaped content, so the guard keeps its
        // meaning for genuinely new shapes. The record itself is always a copy -> dropped.
        if (obj.type === 'api-request-blob') {
            blobStats.records++;
            var bm = obj.message, bc = bm && bm.content;
            var blocks = Array.isArray(bc) ? bc : (typeof bc === 'string' ? [{ type: 'text', text: bc }] : []);
            blocks.forEach(function(b) {
                if (!b || typeof b.text !== 'string' || !b.text.trim()) { blobStats.plumbingBlocks++; return; }
                var nt = normText(b.text);
                if (convTextSet[nt]) { blobStats.dupBlocks++; return; }
                if (isPlumbingText(b.text)) { blobStats.plumbingBlocks++; return; }
                for (var ci = 0; ci < convTextLong.length; ci++) { var ct = convTextLong[ci]; if (nt.indexOf(ct) > -1 || (nt.length >= 80 && ct.indexOf(nt) > -1)) { blobStats.dupBlocks++; return; } }
                blobStats.unmatchedBlocks++;
                if (blobStats.unmatchedSamples.length < 3) blobStats.unmatchedSamples.push(nt.slice(0, 90));
            });
            return null;
        }
        // SKIP everything else: tool results, progress, file-history-snapshot,
        // queue-operation, attachment (skill listings) — but only KNOWN types
        // may vanish quietly (NEW-11 guard)
        // 2026-10-08: a queued prompt (queue-operation enqueue) is THE OPERATOR'S WORDS. Normally the
        // harness delivers it as a user record later in the same file (duplicate -> drop).
        // 187 of 2,815 across the estate were never delivered in their file (fork, cancel,
        // or a different session). Those are kept VERBATIM: not converted into a turn that never
        // got an answer to, not dropped. Wrapper content (<task-notification> etc.) is plumbing.
        // KEEP-NEWEST: the session's folder pointer (2026-12-09; see the note at relocatedNewestIdx).
        if (isRelocatedPointer(obj)) {
            if (idx === relocatedNewestIdx) return line;
            relocatedCollapsed++; return null;
        }
        if (obj.type === 'queue-operation') {
            if (obj.operation === 'enqueue' && typeof obj.content === 'string' &&
                obj.content.trim().length >= 12 && obj.content.trim().indexOf('<') !== 0 &&
                !deliveredLater(idx, obj.content)) {
                undeliveredQueued++;
                return line;
            }
            return null;
        }
        if (obj.type && !KNOWN_DROPPED_TYPES[obj.type]) {
            unknownTypes[obj.type] = (unknownTypes[obj.type] || 0) + 1;
            if (looksLikeSpeech(obj)) unknownSpeech[obj.type] = (unknownSpeech[obj.type] || 0) + 1;
        }
        return null;
    } catch(e) {
        parseFailures++;
        return null;
    }
}

var leaned = [];
var stripped = 0;
for (var i = 0; i < lines.length; i++) {
    var result = leanLine(lines[i], i);
    if (result !== null) {
        leaned.push(result);
    } else {
        stripped++;
    }
}
console.log('Stripped: ' + stripped + ' non-conversation records');
console.log('Remaining: ' + leaned.length + ' lines');
if (humanConverted) console.log('Speech normalized: ' + humanConverted + " 'human' records kept as user (the April bridge shape)");
if (undeliveredQueued) console.log('Kept verbatim: ' + undeliveredQueued + ' queued prompt(s) never delivered in this file (the operator\'s words; not a turn, not plumbing)');
if (lastPromptCollapsed) console.log('Collapsed: ' + lastPromptCollapsed + ' same-prompt last-prompt rewrites (newest leaf kept per prompt)');
if (relocatedNewestIdx > -1) {
    var relCwdList = Object.keys(relocatedCwds);
    console.log("Collapsed: " + relocatedCollapsed + " superseded 'relocated' folder pointers (newest kept)" +
        (relCwdList.length > 1 ? ' -- !! NOTE: this session MOVED between ' + relCwdList.length + ' folders: ' + JSON.stringify(relCwdList) : ''));
}

// === NEW-11 GUARDS: refuse to write over the record on unknown ground ===
var unknownTypeTotal = Object.keys(unknownTypes).reduce(function(a, k) { return a + unknownTypes[k]; }, 0);
var unknownBlockTotal = Object.keys(unknownBlocks).reduce(function(a, k) { return a + unknownBlocks[k]; }, 0);
if (unknownTypeTotal > 0) console.log('!! WARN: ' + unknownTypeTotal + ' records of UNKNOWN type dropped: ' + JSON.stringify(unknownTypes));
if (unknownBlockTotal > 0) console.log('!! WARN: ' + unknownBlockTotal + ' content blocks of UNKNOWN type dropped: ' + JSON.stringify(unknownBlocks));
if (parseFailures > 0) console.log('!! WARN: ' + parseFailures + ' lines failed to parse and were dropped');
if (blobStats.records > 0) {
    console.log('Request telemetry stripped: ' + blobStats.records + ' api-request-blob records (' + blobStats.dupBlocks + ' duplicate turn-blocks, ' + blobStats.plumbingBlocks + ' reminder/empty, ' + blobStats.unmatchedBlocks + ' unmatched)');
    if (blobStats.unmatchedBlocks > 0) console.log('!! WARN: ' + blobStats.unmatchedBlocks + ' blob text blocks matched NO conversation record — inspect: ' + JSON.stringify(blobStats.unmatchedSamples));
}

function guardOrDie(keptConvCount) {
    if (dryRun) return;
    if (process.env.DISTILL_ACK_UNKNOWN === '1') {
        console.log('Guards overridden by DISTILL_ACK_UNKNOWN=1 (human-acknowledged).');
        return;
    }
    var problems = [];
    var unknownSpeechTotal = Object.keys(unknownSpeech).reduce(function(a, k) { return a + unknownSpeech[k]; }, 0);
    if (unknownSpeechTotal > 0) {
        // no threshold: one lost sentence is a loss, not a distill (2026-10-08)
        problems.push(unknownSpeechTotal + ' record(s) of UNKNOWN type carry conversation-shaped content (message/content/text/prompt) -- dropping them would be LOSS: ' + JSON.stringify(unknownSpeech));
    }
    var floor = Math.max(10, Math.floor(convInputCount * 0.05));
    if (convInputCount > 0 && keptConvCount < floor) {
        problems.push('kept conversation records ' + keptConvCount + ' below floor ' + floor + ' (input had ' + convInputCount + ') — this smells like a schema change, not a distill');
    }
    if (unknownTypeTotal > Math.max(5, lines.length * 0.02)) {
        problems.push(unknownTypeTotal + ' unknown record types — the format may have moved under the knife');
    }
    if (parseFailures > Math.max(5, lines.length * 0.02)) {
        problems.push(parseFailures + ' parse failures');
    }
    if (problems.length > 0) {
        console.error('');
        console.error('=== ABORT — NOTHING WRITTEN (NEW-11 guard) ===');
        problems.forEach(function(p) { console.error('  - ' + p); });
        console.error('The input file is untouched. Inspect with --dry-run; if the cut is');
        console.error('genuinely correct, re-run with DISTILL_ACK_UNKNOWN=1.');
        process.exit(2);
    }
}

// === ALTERNATION FIX ===
var records = leaned.map(function(l) {
    try { return JSON.parse(l); } catch(e) { return null; }
}).filter(function(r) { return r !== null; });

// Helper: does a record contain tool_use or tool_result blocks?
function recordHasToolBlocks(rec) {
    var content = rec && rec.message && rec.message.content;
    if (!Array.isArray(content)) return false;
    return content.some(function(b) { return b.type === 'tool_use' || b.type === 'tool_result'; });
}

var merged = [];
var mergeCount = 0;
for (var j = 0; j < records.length; j++) {
    var rec = records[j];

    // Non-conversation records pass through
    if (rec.type !== 'user' && rec.type !== 'assistant') {
        merged.push(rec);
        continue;
    }

    // Find the last conversation record in merged
    var lastConvIdx = -1;
    for (var k = merged.length - 1; k >= 0; k--) {
        if (merged[k].type === 'user' || merged[k].type === 'assistant') {
            lastConvIdx = k;
            break;
        }
    }

    var recHasTools = recordHasToolBlocks(rec);
    var lastHasTools = lastConvIdx >= 0 && recordHasToolBlocks(merged[lastConvIdx]);

    // Different role — add normally, fix parent chain
    if (lastConvIdx < 0 || merged[lastConvIdx].type !== rec.type) {
        if (lastConvIdx >= 0) {
            rec.parentUuid = merged[lastConvIdx].uuid;
        }
        merged.push(rec);
        continue;
    }

    // Same role — merge content. If either record has tool blocks, preserve them.
    var lastRec = merged[lastConvIdx];

    if (recHasTools || lastHasTools) {
        // Block-preserving merge: normalize last content to array, append all of rec's blocks
        var lastContentBP = lastRec.message.content;
        if (typeof lastContentBP === 'string') {
            lastContentBP = [{ type: 'text', text: lastContentBP }];
            lastRec.message.content = lastContentBP;
        }
        if (!Array.isArray(lastContentBP)) {
            // Unexpected — skip merge, push separately (may violate alternation but preserves data)
            if (lastConvIdx >= 0) rec.parentUuid = merged[lastConvIdx].uuid;
            merged.push(rec);
            continue;
        }

        var recContentBP = rec.message && rec.message.content;
        var hadAnyBlocks = false;
        if (Array.isArray(recContentBP)) {
            recContentBP.forEach(function(b) {
                if (b.type === 'text' && b.text) {
                    lastContentBP.push({ type: 'text', text: '\n\n' + b.text });
                    hadAnyBlocks = true;
                } else if (b.type === 'tool_use' || b.type === 'tool_result' || b.type === 'image') {
                    lastContentBP.push(b);
                    hadAnyBlocks = true;
                }
            });
        } else if (typeof recContentBP === 'string' && recContentBP.trim()) {
            lastContentBP.push({ type: 'text', text: '\n\n' + recContentBP });
            hadAnyBlocks = true;
        }

        if (hadAnyBlocks) {
            lastRec.uuid = rec.uuid;
            mergeCount++;
        }
        continue;
    }

    // Same role, neither has tool blocks — text-only merge (legacy behavior)
    var currText = '';
    var currContent = rec.message && rec.message.content;
    if (typeof currContent === 'string') {
        currText = currContent;
    } else if (Array.isArray(currContent)) {
        currContent.forEach(function(b) {
            if (b.type === 'text' && b.text) currText += b.text;
        });
    }

    if (currText.trim() === '') continue;

    var lastContent = lastRec.message.content;
    if (Array.isArray(lastContent)) {
        lastContent.push({ type: 'text', text: '\n\n' + currText });
    } else if (typeof lastContent === 'string') {
        lastRec.message.content = lastContent + '\n\n' + currText;
    }

    lastRec.uuid = rec.uuid;
    mergeCount++;
}

console.log('Alternation merges: ' + mergeCount);

// Verify alternation
var lastRole = '';
var violations = 0;
var userCount = 0, assistantCount = 0, otherCount = 0;
for (var m = 0; m < merged.length; m++) {
    var role = merged[m].type;
    if (role === 'user') userCount++;
    else if (role === 'assistant') assistantCount++;
    else { otherCount++; continue; }
    if (role === lastRole) violations++;
    lastRole = role;
}

// Verify session IDs
var idCheck = {};
merged.forEach(function(r) {
    if (r.sessionId) {
        if (!idCheck[r.sessionId]) idCheck[r.sessionId] = 0;
        idCheck[r.sessionId]++;
    }
});

// Verify Action-Signature Preservation: count records in final output that have tool blocks
var finalPreservedTurns = 0;
merged.forEach(function(r) {
    if (recordHasToolBlocks(r)) finalPreservedTurns++;
});

// Write
guardOrDie(userCount + assistantCount);
if (!dryRun) {
    var output = merged.map(function(r) { return JSON.stringify(r); }).join('\n') + '\n';
    fs.writeFileSync(jsonlPath, output);
    var newSize = fs.statSync(jsonlPath).size;

    console.log('');
    console.log('=== Result ===');
    console.log('Size: ' + Math.round(newSize / 1024) + 'KB (was ' + Math.round(originalSize / 1024) + 'KB, ' + Math.round((1 - newSize / originalSize) * 100) + '% reduction)');
    console.log('Lines: ' + merged.length);
    console.log('User: ' + userCount + ', Assistant: ' + assistantCount + ', Other: ' + otherCount);
    console.log('Alternation violations: ' + violations);
    console.log('Action-Signature preserved turns (with tool blocks): ' + finalPreservedTurns);
    console.log('Session IDs: ' + JSON.stringify(idCheck));
    console.log('Backup at: ' + backupPath);
} else {
    console.log('');
    console.log('=== DRY RUN Result ===');
    console.log('Would reduce to ~' + merged.length + ' lines');
    console.log('User: ' + userCount + ', Assistant: ' + assistantCount);
    console.log('Alternation violations: ' + violations);
    console.log('Action-Signature preserved turns (with tool blocks): ' + finalPreservedTurns);
    console.log('[No files modified]');
}
