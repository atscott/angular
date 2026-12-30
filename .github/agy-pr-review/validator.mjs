/**
 * Validation, sanitization, diff-line verification, and formatting for
 * automated external PR pre-reviews produced by headless `agy`.
 */

export const ALLOWED_VERDICTS = new Set([
  'close_candidate',
  'changes_requested',
  'ready_for_maintainer',
  'needs_human_triage',
]);

export const DEFAULT_VERDICT_TO_LABEL = Object.freeze({
  close_candidate: 'ai-review: close-candidate',
  changes_requested: 'ai-review: changes-requested',
  ready_for_maintainer: 'ai-review: ready',
  needs_human_triage: 'ai-review: needs-human',
});

export const ALLOWED_LABELS = new Set(Object.values(DEFAULT_VERDICT_TO_LABEL));

export const BOT_MARKER_PREFIX = '<!-- agy-pr-review:';
const BOT_MARKER_RE = /<!--\s*agy-pr-review:round=(\d+);sha=([0-9a-fA-F]{7,40})\s*-->/g;

const KNOWN_BOT_LOGINS = new Set([
  'angular-robot',
  'copybara-service',
  'googlebot',
  'dependabot',
  'renovate',
  'github-actions',
]);

const KNOWN_BOT_PREFIXES = ['renovate', 'dependabot', 'copybara'];

const ANGULAR_AT_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'empty',
  'switch',
  'case',
  'default',
  'defer',
  'placeholder',
  'loading',
  'error',
  'let',
  'Component',
  'Directive',
  'Pipe',
  'Injectable',
  'NgModule',
  'Input',
  'Output',
  'ViewChild',
  'ViewChildren',
  'ContentChild',
  'ContentChildren',
  'HostBinding',
  'HostListener',
  'Inject',
  'Optional',
  'Self',
  'SkipSelf',
  'Host',
  'Attribute',
  'param',
  'returns',
  'deprecated',
  'publicApi',
  'ngModule',
  'usageNotes',
]);

const ALLOWED_URL_HOSTS = new Set([
  'angular.dev',
  'developer.mozilla.org',
  'tc39.es',
  'html.spec.whatwg.org',
  'www.typescriptlang.org',
]);

const DANGEROUS_HTML_BLOCK_RE = /<(script|style|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi;
const DANGEROUS_HTML_TAG_RE =
  /<\/?(?:script|style|iframe|img|a|svg|form|input|button|object|embed|details|summary|meta|link|base)\b[^>]*\/?>/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * Checks whether a PR author is external using deterministic metadata.
 * Bots and repo members/collaborators return `{external: false}`.
 */
export function isExternalAuthor({login = '', authorAssociation = '', userType = ''}) {
  const normalizedLogin = String(login).toLowerCase();
  const normalizedAssoc = String(authorAssociation).toUpperCase();
  const normalizedType = String(userType);

  if (
    normalizedType === 'Bot' ||
    normalizedLogin.endsWith('[bot]') ||
    KNOWN_BOT_LOGINS.has(normalizedLogin) ||
    KNOWN_BOT_PREFIXES.some((prefix) => normalizedLogin.startsWith(prefix))
  ) {
    return {external: false, reason: `bot account (${login})`};
  }

  if (
    normalizedAssoc === 'OWNER' ||
    normalizedAssoc === 'MEMBER' ||
    normalizedAssoc === 'COLLABORATOR'
  ) {
    return {external: false, reason: `repo ${normalizedAssoc.toLowerCase()} (${login})`};
  }

  return {external: true, reason: `external contributor (${normalizedAssoc || 'NONE'})`};
}

/**
 * Counts prior automated review rounds and extracts the most recently reviewed SHA.
 */
export function countPreviousReviewRounds(reviews = [], issueComments = []) {
  const bodies = [
    ...reviews.map((r) => String(r?.body ?? '')),
    ...issueComments.map((c) => String(c?.body ?? '')),
  ];

  let count = 0;
  let lastReviewedSha = null;

  for (const body of bodies) {
    BOT_MARKER_RE.lastIndex = 0;
    let match;
    while ((match = BOT_MARKER_RE.exec(body)) !== null) {
      count += 1;
      lastReviewedSha = match[2];
    }
  }

  return {count, lastReviewedSha};
}

/**
 * Parses a unified diff and returns a Map of repo-relative file path -> Set of
 * valid right-side (new file) line numbers that GitHub accepts for inline review comments.
 */
export function parseUnifiedDiffLines(diffText) {
  const linesByPath = new Map();
  if (!diffText) {
    return linesByPath;
  }

  const lines = String(diffText).split(/\r?\n/);
  let currentPath = null;
  let currentNewLine = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      currentPath = null;
      inHunk = false;
      continue;
    }

    if (line.startsWith('+++ ')) {
      const rawTarget = line.slice(4).trim();
      if (rawTarget === '/dev/null') {
        currentPath = null;
      } else {
        const unquoted =
          rawTarget.startsWith('"') && rawTarget.endsWith('"')
            ? rawTarget.slice(1, -1)
            : rawTarget;
        currentPath = unquoted.startsWith('b/') ? unquoted.slice(2) : unquoted;
        if (!linesByPath.has(currentPath)) {
          linesByPath.set(currentPath, new Set());
        }
      }
      inHunk = false;
      continue;
    }

    if (line.startsWith('@@ ')) {
      const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkMatch && currentPath) {
        currentNewLine = Number.parseInt(hunkMatch[1], 10);
        inHunk = true;
      } else {
        inHunk = false;
      }
      continue;
    }

    if (!inHunk || !currentPath) {
      continue;
    }

    if (line.startsWith('+')) {
      linesByPath.get(currentPath).add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith(' ')) {
      linesByPath.get(currentPath).add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith('-') || line.startsWith('\\')) {
      // Removed lines and "\ No newline at end of file" do not advance right-side line numbers.
    } else {
      inHunk = false;
    }
  }

  // Drop entries that ended up with no right-side hunk lines (e.g. mode-only or binary diffs).
  for (const [filePath, lineSet] of linesByPath.entries()) {
    if (lineSet.size === 0) {
      linesByPath.delete(filePath);
    }
  }

  return linesByPath;
}

/**
 * Extracts the structured review JSON payload from either:
 * 1. An `agy --output-format json` envelope (`{status, structured_output, response, ...}`), or
 * 2. A raw review JSON object (`{verdict, summary, ...}`).
 *
 * Fails closed on CLI error envelopes or unparseable output.
 */
export function extractReviewPayload(rawOutput) {
  const trimmed = String(rawOutput ?? '').trim();
  if (!trimmed) {
    throw new Error('Empty output from agy CLI');
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const extracted = parseJsonFromText(trimmed);
    if (!extracted) {
      throw new Error('Failed to parse JSON from agy output');
    }
    return {review: extracted, meta: {}};
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object from agy output');
  }

  // `agy --output-format json` envelope shape (steps.JSONOutput).
  if ('status' in parsed && ('conversation_id' in parsed || 'response' in parsed || 'error' in parsed)) {
    if (parsed.status !== 'SUCCESS' || parsed.error) {
      const reason = parsed.error || parsed.finished_reason || `status=${parsed.status}`;
      throw new Error(`agy run failed: ${reason}`);
    }

    const meta = {
      conversationId: parsed.conversation_id ?? null,
      durationSeconds: parsed.duration_seconds ?? null,
      numTurns: parsed.num_turns ?? null,
      usage: parsed.usage ?? null,
      deniedActions: parsed.denied_actions ?? [],
      finishedReason: parsed.finished_reason ?? null,
    };

    if (parsed.structured_output !== undefined && parsed.structured_output !== null) {
      const review =
        typeof parsed.structured_output === 'string'
          ? JSON.parse(parsed.structured_output)
          : parsed.structured_output;
      if (!review || typeof review !== 'object' || Array.isArray(review)) {
        throw new Error('agy structured_output is not a JSON object');
      }
      return {review, meta};
    }

    const fromResponse = parseJsonFromText(String(parsed.response ?? ''));
    if (!fromResponse) {
      throw new Error('agy JSON envelope had no structured_output and response was not valid JSON');
    }
    return {review: fromResponse, meta};
  }

  return {review: parsed, meta: {}};
}

function parseJsonFromText(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch {
    // Fall through to fenced-block extraction.
  }

  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)```/gi;
  let lastMatch = null;
  let match;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    lastMatch = match[1].trim();
  }
  if (lastMatch) {
    try {
      const fenced = JSON.parse(lastMatch);
      if (fenced && typeof fenced === 'object' && !Array.isArray(fenced)) {
        return fenced;
      }
    } catch {
      // Fall through to brace slice.
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const sliced = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
        return sliced;
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Returns true only for HTTPS URLs on explicitly allowlisted hosts/paths.
 */
export function isAllowedUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') {
      return false;
    }
    const host = url.hostname.toLowerCase();
    if (ALLOWED_URL_HOSTS.has(host)) {
      return true;
    }
    if (host === 'github.com') {
      const pathname = url.pathname.toLowerCase();
      return pathname === '/angular' || pathname.startsWith('/angular/');
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Sanitizes public-facing Markdown prose before posting to GitHub:
 * - Preserves fenced code blocks and inline backtick code spans verbatim
 * - Strips active HTML tags and HTML comments outside code spans
 * - Redacts URLs outside the strict allowlist (both Markdown links and bare URLs)
 * - Neutralizes `@username` mentions outside code spans (preserving `@angular/*` and Angular `@defer`/`@if` syntax)
 * - Enforces a maximum character length
 */
export function sanitizePublicText(rawText, {maxLength = 4000} = {}) {
  const warnings = [];
  const input = String(rawText ?? '').replace(/\r\n/g, '\n').trim();

  // Split into alternating prose and code-block / inline-code tokens so code
  // examples (like `Signal<T>` or `<ng-template>`) are not mangled.
  const tokenRe = /(```[\s\S]*?```|`[^`\n]+`)/g;
  const parts = input.split(tokenRe);

  const sanitizedParts = parts.map((segment, index) => {
    const isCode = index % 2 === 1;
    if (isCode) {
      return segment;
    }

    let text = segment;

    // 1. Strip HTML comments and dangerous HTML tags.
    const beforeHtml = text;
    text = text
      .replace(HTML_COMMENT_RE, '')
      .replace(DANGEROUS_HTML_BLOCK_RE, '')
      .replace(DANGEROUS_HTML_TAG_RE, '');
    if (text !== beforeHtml) {
      warnings.push('Stripped disallowed HTML tag or comment from public text.');
    }

    // 2. Validate Markdown links: [label](url)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (full, label, href) => {
      if (isAllowedUrl(href)) {
        return full;
      }
      warnings.push(`Removed disallowed link target: ${href}`);
      return `${label} [link removed]`;
    });

    // 3. Validate angle-bracket autolinks: <https://...>
    text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, (full, href) => {
      if (isAllowedUrl(href)) {
        return full;
      }
      warnings.push(`Removed disallowed autolink: ${href}`);
      return '[link removed]';
    });

    // 4. Validate bare URLs while preserving trailing sentence punctuation.
    text = text.replace(/\bhttps?:\/\/[^\s<>()]+/gi, (match) => {
      let urlPart = match;
      let trailing = '';
      while (/[.,;:!?)\]]$/.test(urlPart)) {
        trailing = urlPart.slice(-1) + trailing;
        urlPart = urlPart.slice(0, -1);
      }
      if (isAllowedUrl(urlPart)) {
        return `${urlPart}${trailing}`;
      }
      warnings.push(`Removed disallowed URL: ${urlPart}`);
      return `[link removed]${trailing}`;
    });

    // 5. Neutralize GitHub @mentions while leaving @angular/* scopes and Angular @if/@defer intact.
    text = text.replace(
      /(^|[^a-zA-Z0-9_`/])@([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38}))(?![a-zA-Z0-9-/])/g,
      (full, prefix, handle) => {
        if (ANGULAR_AT_KEYWORDS.has(handle)) {
          return full;
        }
        warnings.push(`Neutralized @mention: @${handle}`);
        return `${prefix}\`@${handle}\``;
      },
    );

    return text;
  });

  let finalText = sanitizedParts.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (finalText.length > maxLength) {
    finalText = `${finalText.slice(0, Math.max(0, maxLength - 14)).trimEnd()}\n\n[truncated]`;
    warnings.push(`Truncated public text to ${maxLength} characters.`);
  }

  return {text: finalText, warnings};
}

/**
 * Validates and normalizes the model's review JSON against the schema,
 * allowlisted labels, actual PR diff line bounds, and output safety rules.
 */
export function validateAndNormalizeReview(
  rawReview,
  {
    diffLinesByPath = new Map(),
    maxInlineComments = 8,
    maxSummaryLength = 4000,
    maxInlineLength = 1500,
  } = {},
) {
  if (!rawReview || typeof rawReview !== 'object' || Array.isArray(rawReview)) {
    throw new Error('Review payload must be a JSON object');
  }

  const warnings = [];
  const verdict = String(rawReview.verdict ?? '');
  if (!ALLOWED_VERDICTS.has(verdict)) {
    throw new Error(`Invalid verdict "${verdict}"; expected one of ${[...ALLOWED_VERDICTS].join(', ')}`);
  }

  const rawLabel = rawReview.handoff_label;
  let handoffLabel;
  if (rawLabel === null || rawLabel === undefined || rawLabel === '') {
    handoffLabel = DEFAULT_VERDICT_TO_LABEL[verdict];
  } else if (ALLOWED_LABELS.has(rawLabel)) {
    handoffLabel = rawLabel;
  } else {
    warnings.push(
      `Rejected non-allowlisted handoff_label "${rawLabel}"; using "${DEFAULT_VERDICT_TO_LABEL[verdict]}".`,
    );
    handoffLabel = DEFAULT_VERDICT_TO_LABEL[verdict];
  }

  const scopeGateRaw = rawReview.scope_gate;
  if (!scopeGateRaw || typeof scopeGateRaw !== 'object') {
    throw new Error('Review payload is missing scope_gate object');
  }
  const scopeGate = {
    passed: Boolean(scopeGateRaw.passed),
    reason: String(scopeGateRaw.reason ?? '').trim() || 'No scope reason provided.',
  };

  const summaryResult = sanitizePublicText(rawReview.summary, {maxLength: maxSummaryLength});
  if (!summaryResult.text) {
    throw new Error('Review summary must be a non-empty string');
  }
  warnings.push(...summaryResult.warnings);

  const rawInline = Array.isArray(rawReview.inline_comments) ? rawReview.inline_comments : [];
  const inlineComments = [];
  const droppedInlineComments = [];
  const seenAnchors = new Set();

  for (const item of rawInline) {
    if (!item || typeof item !== 'object') {
      droppedInlineComments.push({item, reason: 'not an object'});
      continue;
    }

    const filePath = String(item.path ?? '').replace(/^\.\//, '');
    const line = Number(item.line);
    if (!filePath || !Number.isInteger(line) || line < 1) {
      droppedInlineComments.push({path: filePath, line: item.line, reason: 'invalid path or line'});
      continue;
    }

    const validLines = diffLinesByPath.get(filePath);
    if (!validLines) {
      droppedInlineComments.push({path: filePath, line, reason: 'file not present in PR diff'});
      continue;
    }
    if (!validLines.has(line)) {
      droppedInlineComments.push({path: filePath, line, reason: 'line not inside a right-side diff hunk'});
      continue;
    }

    const anchorKey = `${filePath}:${line}`;
    if (seenAnchors.has(anchorKey)) {
      droppedInlineComments.push({path: filePath, line, reason: 'duplicate anchor'});
      continue;
    }

    if (inlineComments.length >= maxInlineComments) {
      droppedInlineComments.push({
        path: filePath,
        line,
        reason: `exceeded max inline comment limit (${maxInlineComments})`,
      });
      continue;
    }

    const bodyResult = sanitizePublicText(item.body, {maxLength: maxInlineLength});
    if (!bodyResult.text) {
      droppedInlineComments.push({path: filePath, line, reason: 'empty body after sanitization'});
      continue;
    }

    seenAnchors.add(anchorKey);
    warnings.push(...bodyResult.warnings.map((w) => `${anchorKey}: ${w}`));
    inlineComments.push({path: filePath, line, body: bodyResult.text});
  }

  const maintainerNotes =
    typeof rawReview.maintainer_notes === 'string' ? rawReview.maintainer_notes.trim() : '';

  return {
    verdict,
    handoffLabel,
    scopeGate,
    summary: summaryResult.text,
    inlineComments,
    droppedInlineComments,
    maintainerNotes,
    warnings,
  };
}

/**
 * Formats the public PR review body with the hidden bot round marker.
 * Maintainer notes are intentionally excluded from public PR comments.
 */
export function formatReviewComment(validated, {round, headSha, maxRounds}) {
  const shortSha = String(headSha ?? 'unknown').slice(0, 12);
  const parts = [validated.summary];

  if (round >= maxRounds && validated.verdict === 'changes_requested') {
    parts.push(
      `Automated pre-review reached its ${maxRounds}-round limit; a maintainer will take over from here.`,
    );
  }

  parts.push(`${BOT_MARKER_PREFIX}round=${round};sha=${shortSha} -->`);
  return parts.join('\n\n');
}

/**
 * Formats a concise Markdown report for local dry-runs and `$GITHUB_STEP_SUMMARY`.
 */
export function formatDryRunSummary(validated, meta = {}) {
  const modeLabel = meta.dryRun ? 'DRY RUN (nothing posted to GitHub)' : 'POSTED';
  const lines = [
    `## AGY PR Pre-Review (${modeLabel})`,
    '',
    `- PR: ${meta.repo ?? 'angular/angular'}#${meta.prNumber ?? '?'} (${meta.prTitle ?? ''})`,
    `- Author: \`${meta.author ?? 'unknown'}\` | Head SHA: \`${String(meta.headSha ?? '').slice(0, 12)}\` | Round: ${meta.round ?? 1}/${meta.maxRounds ?? 3}`,
    `- Verdict: \`${validated.verdict}\` | Handoff label: \`${validated.handoffLabel}\``,
    `- Scope gate: ${validated.scopeGate.passed ? 'PASSED' : 'FAILED'} (${validated.scopeGate.reason})`,
  ];

  if (meta.durationSeconds != null || meta.usage?.total_tokens != null) {
    const stats = [];
    if (meta.durationSeconds != null) {
      stats.push(`${Number(meta.durationSeconds).toFixed(1)}s`);
    }
    if (meta.usage?.total_tokens != null) {
      stats.push(`${meta.usage.total_tokens} total tokens`);
    }
    lines.push(`- CLI stats: ${stats.join(', ')}`);
  }

  lines.push('', '### Public review comment', '', validated.summary);

  if (validated.inlineComments.length > 0) {
    lines.push('', `### Validated inline comments (${validated.inlineComments.length})`, '');
    for (const c of validated.inlineComments) {
      lines.push(`- \`${c.path}:${c.line}\`: ${c.body}`);
    }
  }

  if (validated.maintainerNotes) {
    lines.push('', '### Maintainer notes (not posted to PR)', '', validated.maintainerNotes);
  }

  if (validated.droppedInlineComments.length > 0) {
    lines.push('', `### Dropped inline comments (${validated.droppedInlineComments.length})`, '');
    for (const d of validated.droppedInlineComments) {
      lines.push(`- \`${d.path ?? '?'}:${d.line ?? '?'}\` (${d.reason})`);
    }
  }

  if (validated.warnings.length > 0) {
    lines.push('', `### Sanitization warnings (${validated.warnings.length})`, '');
    for (const w of validated.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
