// Store-backed unified review diff generator & verification exclusion guard
// (Spec §7.2, K5, E23, T-DIFF-UNIFIED, T-VERIFY-EXCLUDED).
//
// Always computes review material strictly from the immutable Store range
// `base..candidateCommit` (never from the mutable slot working tree) and
// enforces `AUDIT_LIMITS` bounds, redaction, and sensitive-path withholding.

import { createHash } from 'node:crypto';
import { isSensitivePath, redactText } from '../../config/redact.js';
import { MAX_PATCH_PATHS, normalizePatchPaths as normalizePatchPathsPure } from '../../config/protocol-rules.js';
import { AUDIT_LIMITS, parseNumstatZ } from '../audit.js';
import { PLACEMENT_CODES, PlacementError, runGitRaw } from './store.js';

export const MAX_PATCH_PAGE_JSON_CHARS = 8_000;
export const MAX_PATCH_PAGE_UTF8_BYTES = 8_000;
export const MAX_PATCH_PAGE_INDEX_JSON_CHARS = 1_000;
export { MAX_PATCH_PATHS };

export function normalizePatchPaths(rawPaths) {
  return normalizePatchPathsPure(rawPaths, (code, msg) => new PlacementError(code, msg));
}

function jsonEscapedCharLength(ch, cp) {
  if (cp === 0x22 || cp === 0x5c || (cp >= 0x08 && cp <= 0x0d && cp !== 0x0b)) return 2;
  if (cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) return 6;
  return ch.length;
}

function utf8CharLength(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function splitPatchPageBounds(
  redacted,
  maxJsonChars = MAX_PATCH_PAGE_JSON_CHARS,
  maxUtf8Bytes = MAX_PATCH_PAGE_UTF8_BYTES,
) {
  if (redacted === '') return [{ start: 0, end: 0 }];
  const bounds = [];
  let pageStart = 0;
  let offset = 0;
  let pageJson = 0;
  let pageBytes = 0;
  for (const ch of redacted) {
    const cp = ch.codePointAt(0);
    const addJson = jsonEscapedCharLength(ch, cp);
    const addBytes = utf8CharLength(cp);
    if (pageJson > 0 && (pageJson + addJson > maxJsonChars || pageBytes + addBytes > maxUtf8Bytes)) {
      bounds.push({ start: pageStart, end: offset });
      pageStart = offset;
      pageJson = 0;
      pageBytes = 0;
    }
    pageJson += addJson;
    pageBytes += addBytes;
    offset += ch.length;
  }
  bounds.push({ start: pageStart, end: offset });
  return bounds;
}

export function paginatePatchText(
  redacted,
  requestedPage,
  maxJsonChars = MAX_PATCH_PAGE_JSON_CHARS,
  maxUtf8Bytes = MAX_PATCH_PAGE_UTF8_BYTES,
) {
  if (redacted === '') {
    return { patchText: '', totalPages: 1, totalChars: 0, nextPage: null };
  }
  const bounds = splitPatchPageBounds(redacted, maxJsonChars, maxUtf8Bytes);
  const totalPages = bounds.length;
  const slot = requestedPage >= 0 && requestedPage < totalPages ? bounds[requestedPage] : null;
  const patchText = slot === null ? '' : redacted.slice(slot.start, slot.end);
  const nextPage = requestedPage < totalPages - 1 ? requestedPage + 1 : null;
  return { patchText, totalPages, totalChars: redacted.length, nextPage };
}

function unquoteGitPath(raw) {
  const trimmed = String(raw ?? '').replace(/\r$/u, '');
  if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/u.test(inner.slice(i + 1, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const escapes = { a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '\\': 0x5c, '"': 0x22 };
    if (Object.hasOwn(escapes, next)) {
      bytes.push(escapes[next]);
    } else {
      for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
    }
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffSidePrefix(raw, prefix) {
  const unquoted = unquoteGitPath(raw);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : unquoted;
}

function parseDiffGitHeaderFallback(headerLine) {
  const rest = headerLine.slice('diff --git '.length).replace(/\r$/u, '');
  if (rest.startsWith('"')) {
    const tokens = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i += 1;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        let j = i + 1;
        while (j < rest.length) {
          if (rest[j] === '\\') { j += 2; continue; }
          if (rest[j] === '"') { j += 1; break; }
          j += 1;
        }
        tokens.push(rest.slice(i, j));
        i = j;
      } else {
        const nextSpace = rest.indexOf(' ', i);
        const end = nextSpace === -1 ? rest.length : nextSpace;
        tokens.push(rest.slice(i, end));
        i = end;
      }
    }
    if (tokens.length === 2) return stripDiffSidePrefix(tokens[1], 'b/');
  }
  if (rest.startsWith('a/')) {
    const mid = Math.floor(rest.length / 2);
    if (rest.length % 2 === 1 && rest[mid] === ' ' && rest.slice(mid + 1, mid + 3) === 'b/'
      && rest.slice(2, mid) === rest.slice(mid + 3)) {
      return rest.slice(2, mid);
    }
    const splitAt = rest.lastIndexOf(' b/');
    if (splitAt > 0) return rest.slice(splitAt + 3);
  }
  return null;
}

function extractSectionPath(header, knownPaths) {
  const lines = header.split(/\r?\n/u);
  const firstLine = lines[0] ?? '';
  if (Array.isArray(knownPaths) && knownPaths.length > 0 && firstLine.startsWith('diff --git ')) {
    for (const relPath of knownPaths) {
      if (firstLine === `diff --git a/${relPath} b/${relPath}`) return relPath;
    }
  }
  let plusPath = null;
  let minusPath = null;
  let renameTo = null;
  let binaryPath = null;
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith('+++ ')) {
      const value = line.slice(4).split('\t')[0];
      if (value !== '/dev/null') plusPath = stripDiffSidePrefix(value, 'b/');
    } else if (line.startsWith('--- ')) {
      const value = line.slice(4).split('\t')[0];
      if (value !== '/dev/null') minusPath = stripDiffSidePrefix(value, 'a/');
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      renameTo = unquoteGitPath(line.slice(line.indexOf(' to ') + 4));
    } else if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const body = line.slice('Binary files '.length, -' differ'.length);
      const sep = body.lastIndexOf(' and ');
      if (sep > 0) {
        const left = body.slice(0, sep);
        const right = body.slice(sep + 5);
        binaryPath = right !== '/dev/null'
          ? stripDiffSidePrefix(right, 'b/')
          : (left !== '/dev/null' ? stripDiffSidePrefix(left, 'a/') : null);
      }
    }
  }
  return plusPath ?? renameTo ?? minusPath ?? binaryPath ?? parseDiffGitHeaderFallback(firstLine);
}

/**
 * Locate each file section `[start, end)` in a redacted unified Git diff.
 * Matches only column-0 `diff --git ` headers so hunk body lines (`+diff --git ...`)
 * can never forge a file boundary.
 * @param {string} redacted - redacted unified diff text.
 * @param {string[]} [knownPaths] - optional known repo-relative paths for exact matching.
 * @returns {Array<{ path: string, start: number, end: number }>} ordered file spans.
 */
export function extractDiffFileSpans(redacted, knownPaths = []) {
  if (typeof redacted !== 'string' || redacted === '') return [];
  const matches = [...redacted.matchAll(/^diff --git /gmu)];
  if (matches.length === 0) return [];
  const spans = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : redacted.length;
    const headerScanEnd = Math.min(end, start + 4096);
    const hunkAt = redacted.indexOf('\n@@ ', start);
    const headerEnd = hunkAt !== -1 && hunkAt < headerScanEnd ? hunkAt : headerScanEnd;
    const path = extractSectionPath(redacted.slice(start, headerEnd), knownPaths);
    if (typeof path === 'string' && path !== '') {
      spans.push({ path, start, end });
    }
  }
  return spans;
}

/**
 * Paginate a redacted unified diff while reporting which files appear on the requested page
 * (`pageFiles`) and, on page 0 of multi-page diffs, a bounded page-to-file index (`pageIndex`).
 * @param {string} redacted - redacted unified diff text.
 * @param {number} requestedPage - 0-based page index.
 * @param {{
 *   maxJsonChars?: number,
 *   maxUtf8Bytes?: number,
 *   maxIndexJsonChars?: number,
 *   knownPaths?: string[],
 * }} [options]
 * @returns {{
 *   patchText: string,
 *   totalPages: number,
 *   totalChars: number,
 *   nextPage: number | null,
 *   pageFiles: string[],
 *   pageIndex?: Array<{ page: number, files: string[] }>,
 *   pageIndexTruncated?: boolean,
 * }}
 */
export function paginatePatchWithIndex(redacted, requestedPage, options = {}) {
  const maxJsonChars = options.maxJsonChars ?? MAX_PATCH_PAGE_JSON_CHARS;
  const maxUtf8Bytes = options.maxUtf8Bytes ?? MAX_PATCH_PAGE_UTF8_BYTES;
  const maxIndexJsonChars = options.maxIndexJsonChars ?? MAX_PATCH_PAGE_INDEX_JSON_CHARS;
  const knownPaths = Array.isArray(options.knownPaths) ? options.knownPaths : [];
  if (redacted === '') {
    return { patchText: '', totalPages: 1, totalChars: 0, nextPage: null, pageFiles: [] };
  }
  const bounds = splitPatchPageBounds(redacted, maxJsonChars, maxUtf8Bytes);
  const totalPages = bounds.length;
  const slot = requestedPage >= 0 && requestedPage < totalPages ? bounds[requestedPage] : null;
  const patchText = slot === null ? '' : redacted.slice(slot.start, slot.end);
  const nextPage = requestedPage < totalPages - 1 ? requestedPage + 1 : null;

  const spans = extractDiffFileSpans(redacted, knownPaths);
  const filesForPage = (pageBound) => {
    if (spans.length === 0) return [];
    const seen = new Set();
    const out = [];
    for (const span of spans) {
      if (span.end <= pageBound.start) continue;
      if (span.start >= pageBound.end) break;
      const overlapStart = Math.max(span.start, pageBound.start);
      const overlapEnd = Math.min(span.end, pageBound.end);
      if (overlapEnd <= overlapStart) continue;
      if (redacted.slice(overlapStart, overlapEnd).trim() === '') continue;
      if (!seen.has(span.path)) {
        seen.add(span.path);
        out.push(span.path);
      }
    }
    return out;
  };

  const pageFiles = slot === null ? [] : filesForPage(slot);
  let pageIndex;
  let pageIndexTruncated = false;
  if (requestedPage === 0 && totalPages > 1) {
    const entries = [];
    let usedChars = 2; // "[]"
    for (let p = 0; p < totalPages; p += 1) {
      const entry = { page: p, files: p === 0 ? pageFiles : filesForPage(bounds[p]) };
      const encodedLen = JSON.stringify(entry).length + (entries.length > 0 ? 1 : 0);
      if (usedChars + encodedLen > maxIndexJsonChars) {
        pageIndexTruncated = true;
        break;
      }
      entries.push(entry);
      usedChars += encodedLen;
    }
    pageIndex = entries;
  }

  return {
    patchText,
    totalPages,
    totalChars: redacted.length,
    nextPage,
    pageFiles,
    ...(pageIndex !== undefined ? { pageIndex } : {}),
    ...(pageIndexTruncated ? { pageIndexTruncated: true } : {}),
  };
}

function statusVerb(code) {
  const letter = String(code ?? '').charAt(0);
  if (letter === 'A') return 'added';
  if (letter === 'D') return 'deleted';
  if (letter === 'M') return 'modified';
  if (letter === 'R') return 'renamed';
  if (letter === 'C') return 'copied';
  return 'changed';
}

function parseNameStatusZ(stdout) {
  const raw = String(stdout ?? '');
  if (raw === '') return [];
  const tokens = raw.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (code === '') continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const from = tokens[i + 1] ?? '';
      const to = tokens[i + 2] ?? '';
      i += 2;
      if (to !== '') {
        entries.push({
          code: code.slice(0, 2),
          path: to,
          from: from || null,
          status: statusVerb(code),
          sensitive: isSensitivePath(to) || (from !== '' && isSensitivePath(from)),
        });
      }
      continue;
    }
    const relPath = tokens[i + 1] ?? '';
    i += 1;
    if (relPath === '') continue;
    entries.push({
      code: code.slice(0, 2),
      path: relPath,
      from: null,
      status: statusVerb(code),
      sensitive: isSensitivePath(relPath),
    });
  }
  return entries;
}

function literalExclusions(paths) {
  return paths.map((relPath) => `:(exclude,literal)${relPath}`);
}

/**
 * Generate a bounded, redacted review diff from immutable Store commits `baseCommit..candidateCommit`.
 * Matches the `captureDiff` output contract while guaranteeing sensitive files excluded by `seal()`
 * (including files committed by the Worker into the slot) never leak into `patchText`.
 * @param {string} storePath - bare Store `.git` directory.
 * @param {string} baseCommit - base snapshot commit `B` (or `B₀` / `conflictO`).
 * @param {string} candidateCommit - immutable sealed candidate commit `T`.
 * @param {object} [meta] - `{ baseline, sensitiveTouched, unsupportedPaths, snapshotSkipped, carriedTouched, signal }`.
 * @returns {Promise<object>} bounded review diff.
 */
export async function buildStoreReviewDiff(storePath, baseCommit, candidateCommit, meta = {}) {
  const signal = meta.signal;
  const sealedSensitive = Array.isArray(meta.sensitiveTouched) ? meta.sensitiveTouched : [];
  const unsupportedPaths = Array.isArray(meta.unsupportedPaths) ? meta.unsupportedPaths : [];
  const snapshotSkipped = Array.isArray(meta.snapshotSkipped) ? meta.snapshotSkipped : [];
  const carriedTouched = Array.isArray(meta.carriedTouched) ? meta.carriedTouched : [];

  const nameStatusRes = await runGitRaw(
    [
      '--git-dir', storePath,
      '-c', 'core.quotepath=false',
      'diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
      baseCommit, candidateCommit,
    ],
    { signal },
  );
  if (nameStatusRes.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionBaseLost, 'failed to compute review diff file list from store', {
      exitCode: nameStatusRes.code,
      stderr: nameStatusRes.stderr.trim().slice(0, 300),
    });
  }

  const diffEntries = parseNameStatusZ(nameStatusRes.stdout);
  const entryPathSet = new Set(diffEntries.map((entry) => entry.path));

  // Merge sensitive paths touched during seal (excluded from T) with any sensitive paths in base..T.
  const sensitiveSet = new Set();
  for (const p of sealedSensitive) {
    if (typeof p === 'string' && p !== '') sensitiveSet.add(p);
  }
  for (const entry of diffEntries) {
    if (isSensitivePath(entry.path)) sensitiveSet.add(entry.path);
    if (typeof entry.from === 'string' && isSensitivePath(entry.from)) sensitiveSet.add(entry.from);
  }
  const allSensitivePaths = [...sensitiveSet].sort();
  const sensitiveCount = allSensitivePaths.length;

  // Report excluded sensitive touches by path name only (never content) alongside changed files.
  const combinedEntries = [...diffEntries];
  for (const relPath of allSensitivePaths) {
    if (!entryPathSet.has(relPath)) {
      combinedEntries.push({
        code: '!!',
        path: relPath,
        from: null,
        status: 'sensitive-excluded',
        sensitive: true,
      });
    }
  }
  combinedEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const totalFiles = combinedEntries.length;
  const files = combinedEntries.slice(0, AUDIT_LIMITS.files);
  const sensitivePaths = allSensitivePaths.slice(0, AUDIT_LIMITS.sensitivePaths);
  const withheldAll = sensitiveCount > AUDIT_LIMITS.sensitivePaths;

  let changes = [];
  if (!withheldAll) {
    const numstatArgs = [
      '--git-dir', storePath,
      '-c', 'core.quotepath=false',
      'diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv',
      baseCommit, candidateCommit,
    ];
    if (sensitivePaths.length > 0) {
      numstatArgs.push('--', ...literalExclusions(sensitivePaths));
    }
    const numstatRes = await runGitRaw(numstatArgs, { signal });
    if (numstatRes.code !== 0) {
      throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'failed to compute review diff numstat from store', {
        exitCode: numstatRes.code,
        stderr: numstatRes.stderr.trim().slice(0, 300),
      });
    }
    changes = parseNumstatZ(numstatRes.stdout);
  }

  let page = null;
  let patchText = '';
  let patchTruncated = false;
  const incompleteReasons = new Set();

  const requestedPatchPaths = Array.isArray(meta.patchPaths) && meta.patchPaths.length > 0
    ? normalizePatchPaths(meta.patchPaths)
    : null;

  if (withheldAll) {
    patchText = `diff withheld: ${sensitiveCount} sensitive paths were touched, above the ${AUDIT_LIMITS.sensitivePaths} exclusion bound`;
    patchTruncated = true;
    incompleteReasons.add('sensitive-limit-exceeded');
  } else {
    const patchArgs = [
      '--git-dir', storePath,
      '-c', 'core.quotepath=false',
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=3',
      baseCommit, candidateCommit,
    ];
    let allowedPatchPaths = null;
    if (requestedPatchPaths !== null) {
      allowedPatchPaths = requestedPatchPaths.filter((relPath) => !sensitiveSet.has(relPath) && !isSensitivePath(relPath));
      if (allowedPatchPaths.length < requestedPatchPaths.length) {
        incompleteReasons.add('sensitive-content-withheld');
      }
      if (allowedPatchPaths.length > 0) {
        patchArgs.push('--', ...allowedPatchPaths.map((relPath) => `:(literal)${relPath}`), ...literalExclusions(sensitivePaths));
      }
    } else if (sensitivePaths.length > 0) {
      patchArgs.push('--', ...literalExclusions(sensitivePaths));
    }
    // The caller rechecks the host, seal and immutable ref on every page.
    const cacheKey = meta.patchPage !== undefined && meta.owner && meta.taskId
      ? JSON.stringify([meta.owner, meta.taskId, patchArgs]) : null;
    const redacted = (allowedPatchPaths !== null && allowedPatchPaths.length === 0)
      ? ''
      : await pagedPatch(cacheKey, patchArgs, signal);
    const payload = Buffer.from(redacted, 'utf8');
    if (meta.patchPage !== undefined) {
      // Redact BEFORE paging so splitting a secret across pages cannot evade redaction.
      // Size pages by actual JSON-escaped length and UTF-8 bytes without breaking surrogate pairs.
      const digestHash = createHash('sha256').update(baseCommit).update(candidateCommit);
      if (requestedPatchPaths !== null) {
        digestHash.update('\0paths\0').update(JSON.stringify(requestedPatchPaths)).update('\0');
      }
      const patchDigest = digestHash.update(payload).digest('hex');
      const knownPaths = allowedPatchPaths !== null
        ? allowedPatchPaths
        : diffEntries.filter((entry) => !entry.sensitive).map((entry) => entry.path);
      const sliced = paginatePatchWithIndex(redacted, meta.patchPage, { knownPaths });
      page = {
        patchDigest,
        patchPage: meta.patchPage,
        ...(requestedPatchPaths !== null ? { patchPaths: requestedPatchPaths } : {}),
        totalPages: sliced.totalPages,
        totalChars: sliced.totalChars,
        pageFiles: sliced.pageFiles,
        ...(sliced.pageIndex !== undefined ? { pageIndex: sliced.pageIndex } : {}),
        ...(sliced.pageIndexTruncated === true ? { pageIndexTruncated: true } : {}),
        patchText: sliced.patchText,
        nextPage: sliced.nextPage,
      };
    } else if (payload.byteLength <= AUDIT_LIMITS.patchBytes) {
      patchText = redacted;
    } else {
      const slice = payload.subarray(0, AUDIT_LIMITS.patchBytes).toString('utf8').replace(/\uFFFD$/u, '');
      patchText = `${slice}\n… patch truncated at ${AUDIT_LIMITS.patchBytes} bytes`;
      patchTruncated = true;
      incompleteReasons.add('patch-byte-budget');
    }
  }

  if (totalFiles > files.length) incompleteReasons.add('file-list-truncated');
  if (sensitiveCount > 0) incompleteReasons.add('sensitive-content-withheld');
  if (snapshotSkipped.length > 0) incompleteReasons.add('snapshot-skipped');
  if (unsupportedPaths.length > 0) incompleteReasons.add('unsupported-paths-excluded');
  if (carriedTouched.length > 0) incompleteReasons.add('carried-paths-modified');

  const patchIncompleteReasons = [...incompleteReasons];
  return {
    ...(page ? { page } : {}),
    head: baseCommit,
    baseHead: baseCommit,
    candidateCommit,
    dirtyBaseline: meta.baseline?.dirtyBaseline === true,
    preexistingChanges: meta.baseline?.preexistingChanges ?? 0,
    files,
    fileCount: totalFiles,
    truncatedFiles: totalFiles > files.length,
    changes,
    sensitivePaths,
    sensitiveTouchedCount: sensitiveCount,
    sensitiveContentWithheld: true,
    patchWithheld: withheldAll,
    patchText,
    patchTruncated,
    patchBytes: Buffer.byteLength(patchText, 'utf8'),
    ...(snapshotSkipped.length > 0 ? { snapshotSkipped: snapshotSkipped.slice(0, AUDIT_LIMITS.files) } : {}),
    ...(unsupportedPaths.length > 0 ? { unsupportedPaths: unsupportedPaths.slice(0, AUDIT_LIMITS.files) } : {}),
    ...(carriedTouched.length > 0 ? { carriedTouched: carriedTouched.slice(0, AUDIT_LIMITS.files) } : {}),
    ...(patchIncompleteReasons.length > 0 ? { patchIncompleteReasons } : {}),
    capturedAt: Date.now(),
  };
}

/**
 * Validate whether slot verification evidence can legally be bound to the sealed candidate `T`
 * (Spec §7.2, `T-VERIFY-EXCLUDED`).
 *
 * When a `verificationPlan` is active and `seal()` excluded any working-tree files
 * (`snapshotSkipped`, `unsupportedPaths`, or `carriedTouched`), a passing check in the slot
 * cannot be treated as proof for `T` because `T` lacks files present when checks ran.
 * @param {object} sealResult - output of `placement.seal()`.
 * @param {Array<object> | null | undefined} verificationPlan - registered verification plan.
 * @returns {{ ok: boolean, excludedPaths: string[], snapshotSkipped: string[], unsupportedPaths: string[], carriedTouched: string[] }}
 */
export function validateSealedVerificationBinding(sealResult, verificationPlan) {
  const snapshotSkipped = Array.isArray(sealResult?.snapshotSkipped) ? [...sealResult.snapshotSkipped] : [];
  const unsupportedPaths = Array.isArray(sealResult?.unsupportedPaths) ? [...sealResult.unsupportedPaths] : [];
  const carriedTouched = Array.isArray(sealResult?.carriedTouched) ? [...sealResult.carriedTouched] : [];
  const hasPlan = Array.isArray(verificationPlan) && verificationPlan.length > 0;
  const excludedPaths = [...new Set([...snapshotSkipped, ...unsupportedPaths, ...carriedTouched])].sort();
  if (!hasPlan || excludedPaths.length === 0) {
    return {
      ok: true,
      excludedPaths: [],
      snapshotSkipped,
      unsupportedPaths,
      carriedTouched,
    };
  }
  return {
    ok: false,
    excludedPaths,
    snapshotSkipped,
    unsupportedPaths,
    carriedTouched,
  };
}

// Process-local, at most 8 redacted patches of 2 MiB each. Never cache raw Git output.
const patchCache = new Map();
async function pagedPatch(key, args, signal) {
  signal?.throwIfAborted();
  const hit = key && patchCache.get(key);
  if (hit && hit.until > Date.now()) return hit.text;
  const result = await runGitRaw(args, { signal });
  if (result.code !== 0) {
    throw new PlacementError(PLACEMENT_CODES.promotionFailed, 'failed to render review patch from store', {
      exitCode: result.code, stderr: redactText(result.stderr.trim().slice(0, 300)),
    });
  }
  const text = redactText(String(result.stdout ?? '').trim());
  if (key && Buffer.byteLength(text) <= 2 * 1024 * 1024) {
    patchCache.delete(key);
    if (patchCache.size >= 8) patchCache.delete(patchCache.keys().next().value);
    patchCache.set(key, { text, until: Date.now() + 60_000 });
  }
  return text;
}
