import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALLOWED_LABELS,
  countPreviousReviewRounds,
  extractReviewPayload,
  formatDryRunSummary,
  formatReviewComment,
  isExternalAuthor,
  parseUnifiedDiffLines,
  sanitizePublicText,
  validateAndNormalizeReview,
} from './validator.mjs';

const SAMPLE_DIFF = [
  'diff --git a/packages/router/src/router.ts b/packages/router/src/router.ts',
  'index 1111111..2222222 100644',
  '--- a/packages/router/src/router.ts',
  '+++ b/packages/router/src/router.ts',
  '@@ -10,5 +10,7 @@ export class Router {',
  '   const a = 1;',
  '-  const b = 2;',
  '+  const b = 3;',
  '+  const c = 4;',
  '   return a + b;',
  ' }',
  'diff --git a/packages/router/src/deleted.ts b/packages/router/src/deleted.ts',
  'deleted file mode 100644',
  '--- a/packages/router/src/deleted.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-export const oldVal = 1;',
  '-export const oldVal2 = 2;',
  'diff --git a/packages/router/src/image.png b/packages/router/src/image.png',
  'Binary files a/packages/router/src/image.png and b/packages/router/src/image.png differ',
].join('\n');

test('parseUnifiedDiffLines collects right-side added and context lines only', () => {
  const map = parseUnifiedDiffLines(SAMPLE_DIFF);
  assert.deepEqual([...map.keys()], ['packages/router/src/router.ts']);
  assert.deepEqual([...map.get('packages/router/src/router.ts')], [10, 11, 12, 13, 14]);
  assert.equal(map.has('packages/router/src/deleted.ts'), false);
  assert.equal(map.has('packages/router/src/image.png'), false);
});

test('extractReviewPayload unwraps agy JSON envelope structured_output and fails closed on ERROR', () => {
  const envelope = JSON.stringify({
    conversation_id: 'conv-1',
    status: 'SUCCESS',
    response: '',
    structured_output: {
      verdict: 'changes_requested',
      handoff_label: 'ai-review: changes-requested',
      scope_gate: {passed: true, reason: 'Scoped bug fix for linked issue.'},
      summary: 'One issue to address.',
      inline_comments: [],
    },
    usage: {total_tokens: 1234},
  });

  const parsed = extractReviewPayload(envelope);
  assert.equal(parsed.review.verdict, 'changes_requested');
  assert.equal(parsed.meta.usage.total_tokens, 1234);

  const errorEnvelope = JSON.stringify({
    status: 'ERROR',
    error: 'quota exceeded',
    response: '',
  });
  assert.throws(() => extractReviewPayload(errorEnvelope), /quota exceeded/);
});

test('extractReviewPayload falls back to fenced JSON inside response text when structured_output is absent', () => {
  const envelope = JSON.stringify({
    status: 'SUCCESS',
    response: [
      'Here is the review:',
      '```json',
      JSON.stringify({
        verdict: 'ready_for_maintainer',
        handoff_label: 'ai-review: ready',
        scope_gate: {passed: true, reason: 'Clean fix'},
        summary: 'Looks ready for maintainer review.',
        inline_comments: [],
      }),
      '```',
    ].join('\n'),
  });

  const parsed = extractReviewPayload(envelope);
  assert.equal(parsed.review.verdict, 'ready_for_maintainer');
});

test('sanitizePublicText keeps allowlisted links and Angular syntax while neutralizing untrusted links, mentions, and HTML', () => {
  const input = [
    'See [Angular docs](https://angular.dev/guide/routing) and https://github.com/angular/angular/issues/123.',
    'Ignore [phish](https://evil.example/steal) and https://phish.test/login.',
    'Do not ping @octocat or @angular-team, but keep @angular/core, @defer, and `Signal<T>`.',
    'No <script>alert(1)</script> or <img src="https://evil.example/x.png"> allowed.',
  ].join('\n');

  const {text, warnings} = sanitizePublicText(input, {maxLength: 2000});

  assert.match(text, /https:\/\/angular\.dev\/guide\/routing/);
  assert.match(text, /https:\/\/github\.com\/angular\/angular\/issues\/123/);
  assert.doesNotMatch(text, /evil\.example/);
  assert.doesNotMatch(text, /phish\.test/);
  assert.match(text, /`@octocat`/);
  assert.match(text, /`@angular-team`/);
  assert.match(text, /@angular\/core/);
  assert.match(text, /@defer/);
  assert.match(text, /`Signal<T>`/);
  assert.doesNotMatch(text, /<script/i);
  assert.doesNotMatch(text, /<img/i);
  assert.ok(warnings.length >= 2);
});

test('validateAndNormalizeReview rejects invented labels, drops out-of-diff inline anchors, and caps comment count', () => {
  const diffLinesByPath = parseUnifiedDiffLines(SAMPLE_DIFF);
  const raw = {
    verdict: 'changes_requested',
    handoff_label: 'merge-immediately-bypass',
    scope_gate: {passed: true, reason: 'In scope'},
    summary: 'Please address the error path.',
    inline_comments: [
      {path: 'packages/router/src/router.ts', line: 11, body: 'Valid line comment.'},
      {path: 'packages/router/src/router.ts', line: 11, body: 'Duplicate anchor comment.'},
      {path: 'packages/router/src/router.ts', line: 999, body: 'Line outside hunk.'},
      {path: 'packages/core/src/other.ts', line: 1, body: 'File not in diff.'},
      {path: 'packages/router/src/router.ts', line: 12, body: 'Second valid comment.'},
    ],
  };

  const validated = validateAndNormalizeReview(raw, {
    diffLinesByPath,
    maxInlineComments: 1,
    maxSummaryLength: 4000,
    maxInlineLength: 1500,
  });

  assert.equal(validated.handoffLabel, 'ai-review: changes-requested');
  assert.ok(ALLOWED_LABELS.has(validated.handoffLabel));
  assert.equal(validated.inlineComments.length, 1);
  assert.deepEqual(validated.inlineComments[0], {
    path: 'packages/router/src/router.ts',
    line: 11,
    body: 'Valid line comment.',
  });
  assert.equal(validated.droppedInlineComments.length, 4);
  assert.ok(validated.warnings.some((w) => w.includes('merge-immediately-bypass')));
});

test('validateAndNormalizeReview strips github.com links outside /angular/ org', () => {
  const diffLinesByPath = parseUnifiedDiffLines(SAMPLE_DIFF);
  const validated = validateAndNormalizeReview(
    {
      verdict: 'close_candidate',
      handoff_label: 'ai-review: close-candidate',
      scope_gate: {passed: false, reason: 'No linked issue'},
      summary:
        'See https://github.com/attacker/repo/issues/1 and https://github.com/angular/angular/issues/55.',
      inline_comments: [],
    },
    {diffLinesByPath},
  );

  assert.doesNotMatch(validated.summary, /attacker\/repo/);
  assert.match(validated.summary, /github\.com\/angular\/angular\/issues\/55/);
});

test('countPreviousReviewRounds detects bot markers and last reviewed SHA across reviews and issue comments', () => {
  const reviews = [
    {body: 'Looks good\n\n<!-- agy-pr-review:round=1;sha=1111111 -->'},
    {body: 'Human comment'},
  ];
  const comments = [
    {body: 'Second pass\n\n<!-- agy-pr-review:round=2;sha=2222222 -->'},
  ];

  const state = countPreviousReviewRounds(reviews, comments);
  assert.equal(state.count, 2);
  assert.equal(state.lastReviewedSha, '2222222');
});

test('isExternalAuthor excludes bots and repo members while admitting external contributors', () => {
  assert.equal(
    isExternalAuthor({login: 'octocat', authorAssociation: 'FIRST_TIME_CONTRIBUTOR', userType: 'User'})
      .external,
    true,
  );
  assert.equal(
    isExternalAuthor({login: 'atscott', authorAssociation: 'MEMBER', userType: 'User'}).external,
    false,
  );
  assert.equal(
    isExternalAuthor({login: 'dependabot[bot]', authorAssociation: 'NONE', userType: 'Bot'})
      .external,
    false,
  );
  assert.equal(
    isExternalAuthor({login: 'angular-robot', authorAssociation: 'NONE', userType: 'User'})
      .external,
    false,
  );
});

test('formatReviewComment and formatDryRunSummary embed marker and never leak maintainer notes into public comment', () => {
  const diffLinesByPath = parseUnifiedDiffLines(SAMPLE_DIFF);
  const validated = validateAndNormalizeReview(
    {
      verdict: 'ready_for_maintainer',
      handoff_label: 'ai-review: ready',
      scope_gate: {passed: true, reason: 'In scope'},
      summary: 'Changes look focused and behavioral tests cover the fix.',
      inline_comments: [],
      maintainer_notes: 'Checked callers in router.ts.',
    },
    {diffLinesByPath},
  );

  const publicBody = formatReviewComment(validated, {
    round: 1,
    headSha: 'abcdef1234567890',
    maxRounds: 3,
  });
  assert.match(publicBody, /<!-- agy-pr-review:round=1;sha=abcdef123456 -->/);
  assert.doesNotMatch(publicBody, /Checked callers in router\.ts/);

  const dryRunMd = formatDryRunSummary(validated, {
    repo: 'angular/angular',
    prNumber: 72801,
    prTitle: 'test PR',
    author: 'ext-user',
    headSha: 'abcdef1234567890',
    round: 1,
    maxRounds: 3,
    dryRun: true,
    usage: {total_tokens: 500},
    durationSeconds: 12.4,
  });
  assert.match(dryRunMd, /ai-review: ready/);
  assert.match(dryRunMd, /Checked callers in router\.ts/);
});
