# AGY External PR Pre-Review (Prototype)

This directory contains the local dry-run harness, output validator/sanitizer,
JSON schema, and unit tests paired with `.github/workflows/agy-pr-review.yml`.

## Local dry-run

Run a read-only dry-run against any open `angular/angular` PR using `gh` and
`agy` (or `/google/bin/releases/jetski-devs/tools/cli` on a Google workstation):

```bash
node .github/agy-pr-review/run-review.mjs \
  --pr 72801 \
  --dry-run \
  --rules-dir /path/to/angular-pr-reviews
```

Useful flags:

- `--rules-dir <path>`: Point to a local checkout of the private review-rules
  repository (falls back to `default-rules.md` when omitted).
- `--include-internal`: Allow running on member/collaborator PRs during testing.
- `--input-review <file>`: Skip invoking `agy` and test validation/formatting
  against a saved JSON file.
- `--model <slug> --effort <low|medium|high>`: Pin model and reasoning effort.
- `--keep-tmp`: Preserve the temporary work directory (`context.json`,
  `pr.diff`, `raw-review.json`, `validated-review.json`, `agy.stderr.log`).

## Unit tests

```bash
node --test .github/agy-pr-review/validate-and-post.test.mjs
```

## Required GitHub repository configuration (CI)

Set this repository secret before running the workflow via `workflow_dispatch`:

- Secret `AGY_GCP_SA_KEY`: 90-day rotating JSON key for the dedicated
  `agy-pr-reviewer` GCP service account (with only `roles/aiplatform.user`,
  `roles/cloudaicompanion.user`, and `roles/serviceusage.serviceUsageConsumer`).

Optional repository variables:

- `AGY_GCP_PROJECT_ID`: GCP project ID override (defaults to `project_id` in
  `AGY_GCP_SA_KEY`)
- `AGY_MODEL`: model slug (defaults to CLI default when unset)
- `AGY_EFFORT`: `low`, `medium`, or `high` (only when supported by `AGY_MODEL`)
- `AGY_MAX_ROUNDS`: per-PR automated review cap (default `3`)

Optional private review-rules repository:

- Variable `AGY_REVIEW_RULES_REPO`: `<org>/<private-rules-repo>`
- Secret `AGY_REVIEW_RULES_TOKEN`: fine-grained PAT or GitHub App token with
  read-only `contents` access to `AGY_REVIEW_RULES_REPO`
