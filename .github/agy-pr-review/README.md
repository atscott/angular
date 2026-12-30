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

Set these repository variables before running the workflow via `workflow_dispatch`:

- `AGY_GCP_PROJECT_ID`: `angular-dev-infra`
- `AGY_WIF_PROVIDER`: `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github-actions/providers/angular-angular`
- `AGY_SERVICE_ACCOUNT`: `agy-pr-reviewer@angular-dev-infra.iam.gserviceaccount.com`
- `AGY_MODEL` (optional): model slug (defaults to CLI default when unset)
- `AGY_EFFORT` (optional): `low`, `medium` (default), or `high`
- `AGY_MAX_ROUNDS` (optional): per-PR automated review cap (default `3`)

Optional private review-rules repository:

- Variable `AGY_REVIEW_RULES_REPO`: `<org>/<private-rules-repo>`
- Secret `AGY_REVIEW_RULES_TOKEN`: fine-grained PAT or GitHub App token with
  read-only `contents` access to `AGY_REVIEW_RULES_REPO`
