import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import type {
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
} from "@earendil-works/pi-coding-agent";
import {
  executeShellInBody,
  handleInput,
  hasShellSyntax,
  invalidateCommandIndex,
  parseCommandArgs,
  registerTemplateHandler,
  resolveShellTimeoutMs,
  substituteArgs,
} from "../src/args.js";

type ExecFn = (cmd: string, args: string[], opts?: { cwd?: string; timeout?: number }) => Promise<ExecResult>;

const ok = (stdout: string, stderr = ""): ExecResult => ({ stdout, stderr, code: 0, killed: false, truncated: false });

/** Echoes the shell program back as stdout, recording each call. */
function echoExec(calls: string[]): ExecFn {
  return async (_cmd, args) => {
    calls.push(args[1] ?? "");
    return ok(`<${args[1]}>`);
  };
}

function mockPi(
  templates: Array<{ name: string; filePath: string }>,
  extensionCommands: string[] = [],
  exec: ExecFn = echoExec([]),
) {
  const handlers: Record<string, unknown> = {};
  const pi = {
    getCommands: () => [
      ...templates.map((t) => ({
        name: t.name,
        source: "prompt",
        sourceInfo: { path: t.filePath },
      })),
      ...extensionCommands.map((name) => ({
        name,
        source: "extension",
        sourceInfo: { path: "/ext" },
      })),
      ...templates.map((t) => ({
        name: `skill:${t.name}`,
        source: "skill",
        sourceInfo: { path: t.filePath },
      })),
    ],
    exec,
    on: (name: string, handler: unknown) => {
      handlers[name] = handler;
    },
  } as unknown as ExtensionAPI;
  return { pi, handlers };
}

const ctx = {
  cwd: "/work",
} as unknown as ExtensionContext;

const input = (text: string): InputEvent => ({ type: "input", text, source: "interactive" });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-template-args-"));
  invalidateCommandIndex();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeTemplate(name: string, content: string): { name: string; filePath: string } {
  const filePath = join(dir, `${name}.md`);
  writeFileSync(filePath, content);
  return { name, filePath };
}

// ---------------------------------------------------------------------------
// Argument semantics — must match Pi's native prompt-template expansion.
// ---------------------------------------------------------------------------

describe("parseCommandArgs", () => {
  test("splits on runs of whitespace", () => {
    assert.deepEqual(parseCommandArgs("a  b\tc"), ["a", "b", "c"]);
  });

  test("quotes only open at the start of a token", () => {
    // Apostrophes inside words stay text; a mid-token quote stays text too.
    assert.deepEqual(parseCommandArgs("it doesn't"), ["it", "doesn't"]);
    assert.deepEqual(parseCommandArgs('pre"abc"'), ['pre"abc"']);
  });

  test("quoted groups become single arguments", () => {
    assert.deepEqual(parseCommandArgs('a "b c" \'d e\''), ["a", "b c", "d e"]);
  });

  test("backslash before the open quote's character keeps it as text", () => {
    assert.deepEqual(parseCommandArgs('"say \\"hi\\\""'), ['say "hi"']);
  });

  test("quoted empty strings are kept as arguments", () => {
    assert.deepEqual(parseCommandArgs('""'), [""]);
    assert.deepEqual(parseCommandArgs('a "" b'), ["a", "", "b"]);
  });

  test("unclosed quote is kept as text", () => {
    assert.deepEqual(parseCommandArgs('"abc'), ['"abc']);
  });

  test("unclosed quote rewinds and re-reads the rest as separate tokens", () => {
    assert.deepEqual(parseCommandArgs('"a b'), ['"a', "b"]);
  });

  test("empty input yields no args", () => {
    assert.deepEqual(parseCommandArgs("   "), []);
  });
});

describe("substituteArgs", () => {
  const args = ["one", "two", "three"];

  test("positional, missing positional empty", () => {
    assert.equal(substituteArgs("$1-$3-$4", args), "one-three-");
  });

  test("defaults when the value is missing or empty", () => {
    assert.equal(substituteArgs("${1:-def}|${4:-def}", args), "one|def");
    assert.equal(substituteArgs("${1:-def}", [""]), "def");
  });

  test("ARGUMENTS and @ with defaults", () => {
    assert.equal(substituteArgs("${ARGUMENTS:-none}|${@:-none}", args), "one two three|one two three");
    assert.equal(substituteArgs("${ARGUMENTS:-none}", []), "none");
  });

  test("slices", () => {
    assert.equal(substituteArgs("${@:2}|${@:1:2}|${@:0}", args), "two three|one two|one two three");
  });

  test("$ARGUMENTS and $@", () => {
    assert.equal(substituteArgs("$ARGUMENTS / $@", args), "one two three / one two three");
  });

  test("no placeholders is a no-op", () => {
    assert.equal(substituteArgs("plain $ text", args), "plain $ text");
  });

  test("values are not recursively substituted", () => {
    assert.equal(substituteArgs("$1", ["$2"]), "$2");
  });
});

// ---------------------------------------------------------------------------
// Shell execution — shared machinery with pi-skill-args.
// ---------------------------------------------------------------------------

describe("resolveShellTimeoutMs", () => {
  test("default, seconds, disable, and invalid values", () => {
    assert.equal(resolveShellTimeoutMs({}), 120_000);
    assert.equal(resolveShellTimeoutMs({ "shell-timeout": 5 }), 5000);
    assert.equal(resolveShellTimeoutMs({ "shell-timeout": 0 }), 0);
    for (const bad of ["5", -1, Number.NaN, Number.POSITIVE_INFINITY, true, null]) {
      assert.equal(resolveShellTimeoutMs({ "shell-timeout": bad }), 120_000);
    }
  });
});

describe("hasShellSyntax", () => {
  test("detects inlines and blocks", () => {
    assert.ok(hasShellSyntax("a !`cmd` b"));
    assert.ok(hasShellSyntax("```\nplain\n```\n```!\ncmd\n```"));
  });

  test("prose and empty backticks are not shell syntax", () => {
    assert.ok(!hasShellSyntax("plain text"));
    assert.ok(!hasShellSyntax("literal !`` and ```!x``` inline"));
  });
});

describe("executeShellInBody", () => {
  test("runs blocks then inlines, sequentially, with cwd and timeout", async () => {
    const calls: string[] = [];
    let opts: unknown;
    const exec: ExecFn = async (_c, args, o) => {
      opts = o;
      calls.push(args[1] ?? "");
      return ok(`<${args[1]}>`);
    };
    const { pi } = mockPi([], [], exec);
    const out = await executeShellInBody("a !`x` b\n```!\ny\n```\nc !`z`", pi, "/w", 7);
    assert.deepEqual(calls, ["y", "x", "z"]);
    assert.equal(out, "a <x> b\n<y>\nc <z>");
    assert.deepEqual(opts, { cwd: "/w", timeout: 7 });
  });

  test("inline syntax inside a block or its output is not re-executed", async () => {
    const calls: string[] = [];
    const exec: ExecFn = async (_c, args) => {
      calls.push(args[1] ?? "");
      return ok("printed !`evil`");
    };
    const { pi } = mockPi([], [], exec);
    const out = await executeShellInBody("```!\necho !`nested`\n```", pi, "/w", 1000);
    assert.deepEqual(calls, ["echo !`nested`"]);
    assert.equal(out, "printed !`evil`");
  });

  test("inline output drops one trailing newline, block output keeps it", async () => {
    const { pi } = mockPi([], [], async () => ok("x\n\n"));
    assert.equal(await executeShellInBody("a !`i` b", pi, "/w", 1000), "a x\n b");
    assert.equal(await executeShellInBody("```!\nb\n```", pi, "/w", 1000), "x\n\n");
  });

  test("empty !`` is left alone", async () => {
    const calls: string[] = [];
    const { pi } = mockPi([], [], echoExec(calls));
    assert.equal(await executeShellInBody("literal !`` here", pi, "/w", 1000), "literal !`` here");
    assert.deepEqual(calls, []);
  });

  test("stderr, non-zero exit, and timeout formatting", async () => {
    const results: ExecResult[] = [
      ok("out", "warn"),
      { stdout: "", stderr: "boom", code: 2, killed: false, truncated: false },
      { stdout: "", stderr: "", code: 1, killed: true, truncated: false },
    ];
    const { pi } = mockPi([], [], async () => results.shift()!);
    const out = await executeShellInBody("!`a`|!`b`|!`c`", pi, "/w", 500);
    assert.equal(out, "out\n[stderr]\nwarn|[Shell error: exit code 2]\nboom|[Shell error: timed out after 1s]");
  });

  test("buffer-truncated output keeps partial stdout/stderr, is not a timeout", async () => {
    const { pi } = mockPi([], [], async () => ({
      stdout: "partial",
      stderr: "partial-err",
      code: 1,
      killed: true,
      truncated: true,
    }));
    const out = await executeShellInBody("!`x`", pi, "/w", 500);
    assert.equal(out, "partial\n[stderr]\npartial-err\n[truncated: output exceeded the exec buffer]");
  });

  test("literal sentinel-like text and block output are never re-scanned", async () => {
    const { pi } = mockPi([], [], async (_c, args) => ok(`out-of ${args[1]}`));
    const out = await executeShellInBody("literal \0BLOCK0\0\n```!\nc\n```", pi, "/w", 1000);
    assert.equal(out, "literal \0BLOCK0\0\nout-of c");
  });
});

// ---------------------------------------------------------------------------
// Input handler.
// ---------------------------------------------------------------------------

describe("handleInput", () => {
  test("passes through plain text, unknown commands, and the skill: namespace", async () => {
    const { pi } = mockPi([writeTemplate("known", "Hi !`x`")]);
    for (const text of ["hello", "/nope a", "/skill:known", "/skill:known !`x`"]) {
      assert.deepEqual(await handleInput(input(text), ctx, pi), { action: "continue" });
    }
  });

  test("passes through when an extension command has the same name", async () => {
    const tpl = writeTemplate("clash", "Hi !`x`");
    const { pi } = mockPi([tpl], ["clash"]);
    assert.deepEqual(await handleInput(input("/clash"), ctx, pi), { action: "continue" });
  });

  test("passes through when the template file is unreadable", async () => {
    const { pi } = mockPi([{ name: "gone", filePath: join(dir, "missing.md") }]);
    assert.deepEqual(await handleInput(input("/gone"), ctx, pi), { action: "continue" });
  });

  test("passes through templates without shell syntax (native expansion path)", async () => {
    const tpl = writeTemplate("plain", "---\ndescription: d\n---\n\nDo the thing with ${ARGUMENTS:-nothing}.\n");
    const calls: string[] = [];
    const { pi } = mockPi([tpl], [], echoExec(calls));
    assert.deepEqual(await handleInput(input("/plain now"), ctx, pi), { action: "continue" });
    assert.deepEqual(calls, []);
  });

  test("expands shell, args, and defaults; no wrapper, no arg trailer", async () => {
    const tpl = writeTemplate(
      "full",
      "---\ndescription: d\nshell-timeout: 3\n---\nToday: !`date +%F`\nArgs: ${ARGUMENTS:-none}\n",
    );
    const calls: string[] = [];
    let opts: unknown;
    const { pi } = mockPi([tpl], [], async (_c, args, o) => {
      opts = o;
      calls.push(args[1] ?? "");
      return ok("2026-07-13\n");
    });
    const res = await handleInput(input("/full a b"), ctx, pi);
    assert.deepEqual(res, { action: "transform", text: "Today: 2026-07-13\nArgs: a b" });
    assert.deepEqual(calls, ["date +%F"]);
    assert.deepEqual(opts, { cwd: "/work", timeout: 3000 });
  });

  test("no args: defaults apply, placeholders emptied", async () => {
    const tpl = writeTemplate("noargs", "Input: [$1] (${ARGUMENTS:-none}) !`pwd`");
    const { pi } = mockPi([tpl], [], async () => ok("/work\n"));
    const res = await handleInput(input("/noargs"), ctx, pi);
    assert.deepEqual(res, { action: "transform", text: "Input: [] (none) /work" });
  });

  test("block and inline shell run in order inside a template", async () => {
    const tpl = writeTemplate("blocks", "```!\ngit log -1\n```\nNow: !`date`");
    const calls: string[] = [];
    const { pi } = mockPi([tpl], [], async (_c, args) => {
      calls.push(args[1] ?? "");
      return ok(`<${args[1]}>`);
    });
    const res = await handleInput(input("/blocks"), ctx, pi);
    assert.equal((res as { text: string }).text, "<git log -1>\nNow: <date>");
    assert.deepEqual(calls, ["git log -1", "date"]);
  });

  test("frontmatter is never executed and is stripped from the output", async () => {
    const tpl = writeTemplate("fm", "---\ndescription: uses !`fake` here\n---\nReal: !`echo hi`");
    const calls: string[] = [];
    const { pi } = mockPi([tpl], [], echoExec(calls));
    const res = await handleInput(input("/fm"), ctx, pi);
    assert.deepEqual(calls, ["echo hi"]);
    assert.equal((res as { text: string }).text, "Real: <echo hi>");
  });

  test("an expanded body starting with '/' falls back to the native path", async () => {
    const tpl = writeTemplate("slash", "```!\ncat /etc/hosts\n```\nthen more");
    const { pi } = mockPi([tpl], [], async () => ok("/first-line\nrest"));
    assert.deepEqual(await handleInput(input("/slash"), ctx, pi), { action: "continue" });
  });

  test("a body that is itself a command-like line falls back too", async () => {
    const tpl = writeTemplate("cmdlike", "/other template body !`x`");
    const { pi } = mockPi([tpl], [], async () => ok("y"));
    assert.deepEqual(await handleInput(input("/cmdlike"), ctx, pi), { action: "continue" });
  });
});

describe("registerTemplateHandler", () => {
  test("registers only input and session_start (no system prompt hook)", () => {
    const { pi, handlers } = mockPi([]);
    registerTemplateHandler(pi);
    assert.deepEqual(Object.keys(handlers).sort(), ["input", "session_start"]);
  });

  test("session_start invalidates the command index", async () => {
    const templates: Array<{ name: string; filePath: string }> = [];
    const { pi, handlers } = mockPi(templates);
    registerTemplateHandler(pi);
    assert.deepEqual(await handleInput(input("/late"), ctx, pi), { action: "continue" });
    templates.push(writeTemplate("late", "Hi !`x`"));
    assert.deepEqual(await handleInput(input("/late"), ctx, pi), { action: "continue" });
    (handlers.session_start as () => void)();
    assert.equal((await handleInput(input("/late"), ctx, pi)).action, "transform");
  });
});
