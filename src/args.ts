/**
 * Prompt-template inline shell substitution.
 *
 * Pi prompt templates natively substitute argument placeholders but never
 * execute shell commands. This extension intercepts `/template <args>` at
 * the `input` hook — which Pi runs before its own `expandPromptTemplate`
 * (see `_preparePrompt` in dist/core/agent-session.js) — and emits the
 * fully expanded body. Pipeline:
 *   parse frontmatter → $N/$ARGUMENTS substitution → shell execution
 *   (```! blocks, then !`cmd` inlines)
 *
 * The argument tokenizer and substitution regex are faithful ports of Pi's
 * own `parseCommandArgs` / `substituteArgs` (dist/core/prompt-templates.js):
 * the hook takes over the whole expansion, so both halves must match native
 * semantics — notably `${…:-default}` forms, which Pi supports natively for
 * templates. A template without shell syntax is left for Pi to expand
 * natively, and inputs Pi would not expand (unknown names, the `/skill:`
 * namespace, extension-command names) pass through untouched.
 *
 * Shell execution is adapted from @graelo/pi-skill-args (MIT), itself
 * derived from @juicesharp/rpiv-args (MIT).
 */

import { readFileSync } from "node:fs";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExecResult,
  type ExtensionAPI,
  type ExtensionContext,
  formatSize,
  type InputEvent,
  type InputEventResult,
  parseFrontmatter,
  truncateTail,
} from "@earendil-works/pi-coding-agent";

/** Frontmatter `shell-timeout` (seconds) overrides; `0` disables. */
const DEFAULT_SHELL_TIMEOUT_MS = 120_000;

/** Inline shell: !`command`. Single-line, at least one char, so a literal
 *  !`` in prose is left alone. /g — only use with matchAll(). */
const SHELL_INLINE_PATTERN = /!`([^`\n]+)`/g;

/** Block shell: ```!\n…\n```. Content runs as a single program.
 *  /g — only use with matchAll(). */
const SHELL_BLOCK_PATTERN = /```!\n([\s\S]*?)\n```/g;

/** Stateless probes for the same syntax (the /g forms are matchAll-only). */
const SHELL_INLINE_TEST = /!`([^`\n]+)`/;
const SHELL_BLOCK_TEST = /```!\n[\s\S]*?\n```/;

/** Same whole-input match Pi's `expandPromptTemplate` applies. */
const TEMPLATE_COMMAND_PATTERN = /^\/([^\s]+)(?:\s+([\s\S]*))?$/;

// ---------------------------------------------------------------------------
// Arguments — ports of Pi's own template semantics (parseCommandArgs /
// substituteArgs in dist/core/prompt-templates.js). Keep byte-compatible.
// ---------------------------------------------------------------------------

/** Quotes open only at the start of a token, a backslash before the open
 *  quote's character keeps it as text, an unclosed quote is re-read as
 *  literal text, and quoted empty strings are kept as arguments. */
export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  // Tracks whether a token has started, so quoted empty strings are kept.
  let hasToken = false;
  let inQuote: string | null = null;
  // Where the open quote started, for the unclosed-quote rewind.
  let quoteStart = 0;
  for (let i = 0; i < argsString.length; i++) {
    const char = argsString[i]!;
    if (inQuote) {
      if (char === "\\" && argsString[i + 1] === inQuote) {
        current += inQuote;
        i++;
      } else if (char === inQuote) {
        inQuote = null;
      } else {
        current += char;
      }
    } else if ((char === '"' || char === "'") && !hasToken) {
      inQuote = char;
      quoteStart = i;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }
    if (inQuote && i === argsString.length - 1) {
      // Unclosed quote: keep the quote character as text and re-read the
      // rest normally (current was empty when the quote opened).
      inQuote = null;
      current = argsString[quoteStart]!;
      i = quoteStart;
    }
  }
  if (hasToken) args.push(current);
  return args;
}

/** Order matters: ${target:-default}, then ${@:N[:L]} slices, then the
 *  simple $N/$ARGUMENTS/$@ forms. Values are never re-substituted. */
export function substituteArgs(content: string, args: string[]): string {
  const allArgs = args.join(" ");
  return content.replace(
    /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (
      _match: string,
      defaultTarget?: string,
      defaultValue?: string,
      sliceStart?: string,
      sliceLength?: string,
      simple?: string,
    ): string => {
      if (defaultTarget !== undefined) {
        const value =
          defaultTarget === "@" || defaultTarget === "ARGUMENTS"
            ? allArgs
            : (args[parseInt(defaultTarget, 10) - 1] ?? "");
        return value ? value : (defaultValue ?? "");
      }
      if (sliceStart !== undefined) {
        let start = parseInt(sliceStart, 10) - 1; // user provides 1-indexed
        if (start < 0) start = 0; // bash convention: args start at 1
        if (sliceLength !== undefined) {
          const length = parseInt(sliceLength, 10);
          return args.slice(start, start + length).join(" ");
        }
        return args.slice(start).join(" ");
      }
      if (simple === "ARGUMENTS" || simple === "@") return allArgs;
      return args[parseInt(simple ?? "", 10) - 1] ?? "";
    },
  );
}

// ---------------------------------------------------------------------------
// Shell execution
// ---------------------------------------------------------------------------

/** YAML may yield any scalar. Non-finite values are rejected: NaN would
 *  silently disable pi.exec's timer, and setTimeout(Infinity) fires after
 *  1ms. `0` is an explicit disable. */
export function resolveShellTimeoutMs(frontmatter: { "shell-timeout"?: unknown }): number {
  const raw = frontmatter["shell-timeout"];
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return DEFAULT_SHELL_TIMEOUT_MS;
  }
  return raw * 1000;
}

/** Tail-truncate to Pi's tool output budget, with a footer when cut. */
function truncateForLLM(content: string): string {
  const trunc = truncateTail(content, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });
  if (!trunc.truncated) return trunc.content;
  const limit =
    trunc.truncatedBy === "lines" ? `${trunc.maxLines} lines` : formatSize(trunc.maxBytes);
  return `${trunc.content}\n[truncated: hit ${limit}]`;
}

function formatShellOutput(res: ExecResult): string {
  let combined = res.stdout;
  if (res.stderr) {
    const sep = combined.length === 0 || combined.endsWith("\n") ? "" : "\n";
    combined = `${combined}${sep}[stderr]\n${res.stderr}`;
  }
  return truncateForLLM(combined);
}

/** pi.exec never rejects and spawns without a shell, hence the shim. */
async function runOneShellCommand(
  command: string,
  pi: ExtensionAPI,
  cwd: string,
  timeoutMs: number,
): Promise<string> {
  const [shCmd, shFlag] =
    process.platform === "win32" ? ["powershell.exe", "-Command"] : ["sh", "-c"];
  const res = await pi.exec(shCmd, [shFlag, command], { cwd, timeout: timeoutMs });
  // `truncated` first: output over the buffer also kills the child, but the
  // command ran — keep the partial output rather than reporting a timeout.
  if (res.truncated) {
    return `${formatShellOutput(res)}\n[truncated: output exceeded the exec buffer]`;
  }
  // `killed` next: a timed-out child may also report a non-zero code.
  if (res.killed) {
    const sec = Math.max(1, Math.round(timeoutMs / 1000));
    return `[Shell error: timed out after ${sec}s]`;
  }
  if (res.code !== 0) {
    return `[Shell error: exit code ${res.code}]\n${truncateForLLM(res.stderr)}`;
  }
  return formatShellOutput(res);
}

/**
 * Runs blocks first, then inlines, sequentially (authors rely on ordering).
 * The body is split into literal segments and block outputs; inlines are
 * expanded only over the literal segments, so neither a !`…` inside a block
 * nor one printed by a block's output is ever executed by the inline pass,
 * and no placeholder string can collide with real content.
 */
export async function executeShellInBody(
  body: string,
  pi: ExtensionAPI,
  cwd: string,
  timeoutMs: number,
): Promise<string> {
  const segments: Array<{ isLiteral: boolean; text: string }> = [];
  let last = 0;
  for (const m of body.matchAll(SHELL_BLOCK_PATTERN)) {
    segments.push({ isLiteral: true, text: body.slice(last, m.index) });
    segments.push({
      isLiteral: false,
      text: await runOneShellCommand(m[1] ?? "", pi, cwd, timeoutMs),
    });
    last = m.index + m[0].length;
  }
  segments.push({ isLiteral: true, text: body.slice(last) });

  let result = "";
  for (const segment of segments) {
    if (!segment.isLiteral) {
      result += segment.text;
      continue;
    }
    let current = "";
    let cursor = 0;
    for (const m of segment.text.matchAll(SHELL_INLINE_PATTERN)) {
      current += segment.text.slice(cursor, m.index);
      // Inline output sits mid-sentence: drop one trailing newline, like $(…).
      const output = await runOneShellCommand(m[1] ?? "", pi, cwd, timeoutMs);
      current += output.endsWith("\n") ? output.slice(0, -1) : output;
      cursor = m.index + m[0].length;
    }
    result += current + segment.text.slice(cursor);
  }
  return result;
}

/** True when the body contains ```! blocks or !`cmd` inlines to expand. */
export function hasShellSyntax(body: string): boolean {
  return SHELL_INLINE_TEST.test(body) || SHELL_BLOCK_TEST.test(body);
}

// ---------------------------------------------------------------------------
// Command index — built lazily from Pi's command registry, so templates
// shipped by other packages are recognised too.
// ---------------------------------------------------------------------------

interface TemplateIndexEntry {
  readonly name: string;
  readonly filePath: string;
}

interface CommandIndex {
  readonly templates: Map<string, TemplateIndexEntry>;
  readonly extensionCommands: Set<string>;
}

let commandIndex: CommandIndex | null = null;

export function invalidateCommandIndex(): void {
  commandIndex = null;
}

function getCommandIndex(pi: ExtensionAPI): CommandIndex {
  if (commandIndex) return commandIndex;
  const templates = new Map<string, TemplateIndexEntry>();
  const extensionCommands = new Set<string>();
  for (const cmd of pi.getCommands()) {
    if (cmd.source === "prompt") {
      templates.set(cmd.name, { name: cmd.name, filePath: cmd.sourceInfo.path });
    } else if (cmd.source === "extension") {
      extensionCommands.add(cmd.name);
    }
  }
  commandIndex = { templates, extensionCommands };
  return commandIndex;
}

// ---------------------------------------------------------------------------
// Input handler
// ---------------------------------------------------------------------------

export async function handleInput(
  event: InputEvent,
  ctx: ExtensionContext,
  pi: ExtensionAPI,
): Promise<InputEventResult> {
  // Same whole-input match Pi's `expandPromptTemplate` applies; anything it
  // would not expand passes through untouched.
  const match = event.text.match(TEMPLATE_COMMAND_PATTERN);
  if (!match) return { action: "continue" };
  const name = match[1] ?? "";
  const argsString = match[2] ?? "";

  // The /skill: namespace belongs to Pi and pi-skill-args.
  if (name.startsWith("skill:")) return { action: "continue" };

  const { templates, extensionCommands } = getCommandIndex(pi);
  const entry = templates.get(name);
  if (!entry) return { action: "continue" };
  // An extension command with the same name takes precedence (Pi docs).
  if (extensionCommands.has(name)) return { action: "continue" };

  let content: string;
  try {
    content = readFileSync(entry.filePath, "utf-8");
  } catch {
    return { action: "continue" }; // let Pi expand its in-memory copy
  }

  let frontmatter: { "shell-timeout"?: unknown };
  let body: string;
  try {
    ({ frontmatter, body } = parseFrontmatter<{ "shell-timeout"?: unknown }>(content));
  } catch {
    return { action: "continue" }; // unreadable frontmatter: native path
  }

  // No shell syntax: Pi's native expansion is byte-identical, stay out of
  // the way (placeholders, including :-defaults, work natively).
  if (!hasShellSyntax(body)) return { action: "continue" };

  let expanded = substituteArgs(body, parseCommandArgs(argsString));
  expanded = await executeShellInBody(expanded, pi, ctx.cwd, resolveShellTimeoutMs(frontmatter));

  // Guard: Pi runs its own expansion pass over our output, so a body
  // starting with "/name" would be expanded a second time (native Pi
  // expands a template exactly once). Fall back to the native args-only
  // expansion instead.
  if (expanded.startsWith("/")) return { action: "continue" };

  return { action: "transform", text: expanded };
}

export function registerTemplateHandler(pi: ExtensionAPI): void {
  pi.on("input", (event, ctx) => handleInput(event, ctx, pi));
  pi.on("session_start", () => invalidateCommandIndex());
}
