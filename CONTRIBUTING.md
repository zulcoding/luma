# Contributing to Luma

Anyone can open issues, comment, and submit pull requests.

## Ground rules

- One PR per task/change; branch from `main` (`feat/...`, `fix/...`, `docs/...`).
- No direct pushes to `main` for contributors; maintainer merges after review.
- Never commit secrets: API keys, passwords, `.env` files. Use `.env.example` placeholders only.
- Keep UI monochrome (black/grey/white, no green/teal accents) and Bahasa Indonesia user-facing text.

## Before opening a PR

- `bun test` passes (includes client-script syntax regression test).
- `bun build src/main.ts` succeeds.
- UI changes: include desktop + mobile screenshots; verify rendered UI visually, not just health checks.
- Note honestly what is unverified (e.g. real voice E2E needs a microphone + Gemini key).

## PR description

What/why, exact verification output, screenshots for UI, known gaps.
No performance claims without a benchmark.

## Review

Reviews happen in PR comments — anyone may review and comment.
Address feedback with follow-up commits; maintainer gives final approval.
