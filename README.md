# pi-template-args

A Pi extension that brings inline shell commands — `!`cmd`` and ` ```! `
blocks — to Pi prompt templates.

Pi prompt templates natively substitute argument placeholders (`$1`,
`$ARGUMENTS`, `${1:-default}`, …) but never execute anything. This extension
adds Claude Code-style shell substitution to templates, without touching the
system prompt. Argument semantics are replicated from Pi itself, so
placeholders behave exactly as before.

Companion of [`@graelo/pi-skill-args`](https://github.com/graelo/pi-skill-args),
which does the same for skills; shell execution is adapted from it (itself
derived from `@juicesharp/rpiv-args`).

## Syntax

In a prompt template (e.g. `~/.pi/agent/prompts/prepare-release.md`):

| Syntax | Expands to |
| --- | --- |
| `` !`cmd` `` | stdout of `cmd` (single line) |
| ```` ```! ```` … ```` ``` ```` | stdout of the fenced program (multi-line) |
| `$1`, `$ARGUMENTS`, `${1:-default}`, `${@:N:L}`, … | arguments, exactly as Pi expands them natively |

| Frontmatter | Effect |
| --- | --- |
| `shell-timeout: <seconds>` | per-template timeout override (`0` disables; default 120) |

Example:

````markdown
---
description: Prepare the next release
argument-hint: "[instructions]"
---

I'm now ready to release a new version.

- Today's date is !`date +%F`
- Ten most recent commits:
```!
git log --oneline -n 10
```
Additional instructions: ${ARGUMENTS:-none}
````

Invoked as `/prepare-release <instructions>`.

## How it works

Pi runs extension `input` handlers before its own template expansion
(`expandPromptTemplate`). This extension intercepts `/template <args>`,
reads the template file, applies argument substitution and shell
execution, and returns the expanded body.

The argument tokenizer and substitution regex are faithful ports of Pi's
own (`parseCommandArgs` / `substituteArgs` in `dist/core/prompt-templates.js`):
since the hook takes over the whole expansion, both halves must match native
semantics — in particular the `${…:-default}` forms, which Pi supports
natively for templates.

To stay out of the way whenever possible:

- A template **without shell syntax** is never intercepted; Pi expands it
  natively, byte-identically.
- The `/skill:` namespace is never intercepted (belongs to Pi and
  `pi-skill-args`), so both extensions coexist.
- An **extension command** with the same name takes precedence, matching
  Pi's documented behaviour.
- If the expanded body itself starts with `/` (so Pi would expand it a
  second time — Pi expands a template exactly once), the input falls back
  to the native args-only expansion; the shell syntax is then not expanded.

Commands run with `sh -c` (PowerShell on Windows) in the session's working
directory, sequentially, blocks before inlines. Output is tail-truncated to
Pi's tool output budget; stderr is appended under `[stderr]`. Failures render
as `[Shell error: exit code N]` or `[Shell error: timed out after Ns]`;
output beyond Pi's exec buffer is kept partial, with a
`[truncated: output exceeded the exec buffer]` marker.

The command index is built from Pi's command registry (`source: "prompt"`),
so templates shipped by other packages are recognised too, and it is
refreshed on every `session_start`.

## Installation

Place this package in one of Pi's extension locations, or reference it
from a package manifest via its `pi.extensions` field:

- Project-local: `.pi/extensions/pi-template-args/`
- Global: `~/.pi/agent/extensions/pi-template-args/`

Then run `/reload` inside pi, or restart.

Quick test without installing:

```bash
pi -e ./src/index.ts
```

## Security

Shell commands in a template run with your privileges as soon as the
template is invoked, including shell syntax injected through argument
values. Only install templates you trust.

Template files are read from disk at invocation — like `pi-skill-args` for
skills — so mid-session edits take effect immediately, before `/reload`
re-loads them into Pi. Only install templates you trust.

## Development

```bash
npm run check   # type-check
npm test        # run tests
```

## License

MIT — see [LICENSE](LICENSE). Shell execution adapted from
[`@graelo/pi-skill-args`](https://github.com/graelo/pi-skill-args),
derived from `@juicesharp/rpiv-args` (MIT).
