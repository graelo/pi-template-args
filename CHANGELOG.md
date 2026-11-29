# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-29

### Added

- Inline shell substitution in Pi prompt templates: `!`cmd`` for single-line
  output and fenced ` ```! ` blocks for multi-line output.
- Native argument placeholder support (`$1`, `$ARGUMENTS`,
  `${1:-default}`, `${@:N:L}`, …), faithfully ported from Pi's own
  template expansion.
- `shell-timeout` frontmatter option for a per-template timeout override
  (`0` disables; default 120 s).
- Sequential block-then-inline execution with `sh -c` (PowerShell on
  Windows), tail-truncated output, `[stderr]` appending, and explicit
  `[Shell error: …]` / `[truncated: …]` markers.
- Commands with no shell syntax are never intercepted, so Pi expands them
  natively, byte-identically.
- The `/skill:` namespace is never intercepted, allowing coexistence with
  `@graelo/pi-skill-args`.
- Extension commands with the same name take precedence, matching Pi's
  documented behaviour.
- Command index built from Pi's prompt-template registry, refreshed on
  every `session_start`.
