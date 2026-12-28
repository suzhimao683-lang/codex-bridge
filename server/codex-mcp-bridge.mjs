#!/usr/bin/env node
import { StringDecoder } from "node:string_decoder";
import {
  buildAskArgs,
  buildGitReviewArgs,
  buildReplyArgs,
  createTempOutputFile,
  formatCodexResult,
  killAllActiveChildren,
  resolveCodexBinary,
  runCodexJsonl,
  runCodexPlain,
  safeUnlink,
  validateWorkingDirectory,
} from "./codex-runner.mjs";

const SERVER_INFO = {
  name: "codex-bridge",
  version: "1.0.0",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

const TOOLS = [
  {
    name: "codex_health",
    description:
      "Check local OpenAI Codex CLI installation, resolved executable path, version, and doctor diagnostics (redacted, secret-free).",
    inputSchema: {
      type: "object",
      properties: {
        full: {
          type: "boolean",
          description:
            "Include full `codex doctor` output instead of compact `--summary` (default: false).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
  {
    name: "codex_ask",
    description:
      "Start a new non-interactive OpenAI Codex session (`codex exec`) and return its response plus `thread_id` for multi-turn continuation via `codex_reply`. Defaults to `read-only` sandbox for safety; pass `sandbox: 'workspace-write'` only when explicitly delegating file edits.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description:
            "Clear task, question, specification, or review instructions for Codex.",
        },
        cwd: {
          type: "string",
          description:
            "Absolute path to the working directory for Codex. Defaults to current working directory.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          description:
            "Sandbox mode for Codex tool execution (default: 'read-only'). Use 'workspace-write' only when delegating edits.",
        },
        approval_mode: {
          type: "string",
          enum: ["never", "auto-review"],
          description:
            "Non-interactive approval handling (default: 'never', bounded by `sandbox`).",
        },
        model: {
          type: "string",
          description:
            "Optional Codex model override (omit to use default configured model).",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort level.",
        },
        web_search: {
          type: "string",
          enum: ["disabled", "cached", "indexed", "live"],
          description: "Optional Codex built-in web search mode.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local image file paths to attach.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description:
            "Additional writable directory paths alongside `cwd` (when using workspace-write).",
        },
        ephemeral: {
          type: "boolean",
          description:
            "Do not persist session history on disk (default: false; keep false if you want to call `codex_reply`).",
        },
        skip_git_repo_check: {
          type: "boolean",
          description:
            "Allow running outside a Git repository (default: true).",
        },
        timeout_sec: {
          type: "number",
          description:
            "Timeout in seconds (default: 300, min: 10, max: 1800).",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "codex_reply",
    description:
      "Continue an existing OpenAI Codex session (`codex exec resume`) using the `thread_id` returned by `codex_ask` or `codex_review`, preserving full prior context and sandbox state.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: {
          type: "string",
          description:
            "Session UUID returned by a prior `codex_ask` / `codex_review` call, or '--last' for the most recent session.",
        },
        prompt: {
          type: "string",
          description:
            "Follow-up feedback, test failure output, debate points, or next instruction.",
        },
        cwd: {
          type: "string",
          description: "Optional working directory matching the session.",
        },
        approval_mode: {
          type: "string",
          enum: ["never", "auto-review"],
          description:
            "Non-interactive approval handling (default: 'never').",
        },
        model: {
          type: "string",
          description: "Optional model override for this turn.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort override.",
        },
        web_search: {
          type: "string",
          enum: ["disabled", "cached", "indexed", "live"],
          description: "Optional web search mode override.",
        },
        images: {
          type: "array",
          items: { type: "string" },
          description: "Optional local image file paths to attach.",
        },
        skip_git_repo_check: {
          type: "boolean",
          description:
            "Allow running outside a Git repository (default: true).",
        },
        timeout_sec: {
          type: "number",
          description:
            "Timeout in seconds (default: 300, min: 10, max: 1800).",
        },
      },
      required: ["thread_id", "prompt"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "codex_review",
    description:
      "Request an independent, read-only code review from OpenAI Codex. Supports both Git diff reviews (`uncommitted`, `base`, `commit` via `codex exec review`) and targeted file/custom reviews (via read-only `codex exec`, which also works outside Git repositories).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to the repository or folder to review.",
        },
        uncommitted: {
          type: "boolean",
          description:
            "Git review mode: inspect staged, unstaged, and untracked changes.",
        },
        base: {
          type: "string",
          description:
            "Git review mode: review changes relative to this base branch (e.g. 'main').",
        },
        commit: {
          type: "string",
          description:
            "Git review mode: review changes introduced by this commit SHA.",
        },
        title: {
          type: "string",
          description:
            "Optional commit title for `commit` review mode.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Specific file paths to review (uses read-only exec mode; works with or without Git).",
        },
        focus: {
          type: "string",
          description:
            "Custom review focus or rubric (e.g. 'concurrency, edge cases, Windows path handling').",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh"],
          description: "Optional reasoning effort level.",
        },
        ephemeral: {
          type: "boolean",
          description: "Do not persist session on disk (default: false).",
        },
        timeout_sec: {
          type: "number",
          description:
            "Timeout in seconds (default: 300, min: 10, max: 1800).",
        },
      },
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

async function handleCodexHealth(args) {
  const binary = resolveCodexBinary({ forceRefresh: true });
  const versionRes = await runCodexPlain({
    args: ["--version"],
    timeoutSec: 15,
  });
  const doctorArgs = args?.full ? ["doctor"] : ["doctor", "--summary"];
  const doctorRes = await runCodexPlain({
    args: doctorArgs,
    timeoutSec: 30,
  });

  const lines = [
    "[codex_bridge:health]",
    `binary: ${binary.command}`,
    `resolved_via: ${binary.via}`,
    `version: ${versionRes.stdout || versionRes.stderr || "unknown"}`,
    `doctor_exit_code: ${doctorRes.exitCode}`,
    "",
    doctorRes.stdout || doctorRes.stderr || "(no doctor output)",
  ];

  return {
    content: [{ type: "text", text: lines.join("\n") }],
    isError: !versionRes.ok,
  };
}

async function handleCodexAsk(args) {
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    return {
      content: [{ type: "text", text: "Error: `prompt` must be a non-empty string." }],
      isError: true,
    };
  }

  const workingDir = validateWorkingDirectory(args.cwd);
  const outFile = createTempOutputFile();
  try {
    const cliArgs = buildAskArgs({ ...args, cwd: workingDir }, outFile);
    const result = await runCodexJsonl({
      args: cliArgs,
      prompt,
      cwd: workingDir,
      timeoutSec: args.timeout_sec,
      outputLastMessageFile: outFile,
    });
    const text = formatCodexResult(result, {
      mode: "ask",
      sandbox: args.sandbox ?? "read-only",
      cwd: workingDir,
    });
    return {
      content: [{ type: "text", text }],
      isError: !result.ok,
    };
  } finally {
    safeUnlink(outFile);
  }
}

async function handleCodexReply(args) {
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    return {
      content: [{ type: "text", text: "Error: `prompt` must be a non-empty string." }],
      isError: true,
    };
  }

  const workingDir = validateWorkingDirectory(args.cwd);
  const outFile = createTempOutputFile();
  try {
    const cliArgs = buildReplyArgs(args, outFile);
    const result = await runCodexJsonl({
      args: cliArgs,
      prompt,
      cwd: workingDir,
      timeoutSec: args.timeout_sec,
      outputLastMessageFile: outFile,
    });
    const text = formatCodexResult(result, {
      mode: "reply",
      cwd: workingDir,
    });
    return {
      content: [{ type: "text", text }],
      isError: !result.ok,
    };
  } finally {
    safeUnlink(outFile);
  }
}

async function handleCodexReview(args = {}) {
  const workingDir = validateWorkingDirectory(args.cwd);
  const gitModeFlags = [
    args.uncommitted ? "uncommitted" : null,
    args.base ? "base" : null,
    args.commit ? "commit" : null,
  ].filter(Boolean);

  if (gitModeFlags.length > 1) {
    return {
      content: [
        {
          type: "text",
          text: `Error: specify at most one of uncommitted, base, or commit (received: ${gitModeFlags.join(", ")}).`,
        },
      ],
      isError: true,
    };
  }

  const outFile = createTempOutputFile();
  try {
    // Use native `codex exec review` when a Git target flag is specified and no extra custom prompt/files conflict.
    const useNativeGitReview =
      gitModeFlags.length === 1 &&
      !args.focus &&
      (!Array.isArray(args.files) || args.files.length === 0);

    if (useNativeGitReview) {
      const cliArgs = buildGitReviewArgs(args, outFile);
      const result = await runCodexJsonl({
        args: cliArgs,
        prompt: null,
        cwd: workingDir,
        timeoutSec: args.timeout_sec,
        outputLastMessageFile: outFile,
      });
      const text = formatCodexResult(result, {
        mode: `review:git:${gitModeFlags[0]}`,
        sandbox: "read-only",
        cwd: workingDir,
      });
      return {
        content: [{ type: "text", text }],
        isError: !result.ok,
      };
    }

    // Read-only structured review via `codex exec` (works with or without Git, supports custom focus & file lists).
    const promptParts = [
      "Perform an independent, rigorous code review in read-only mode. Do NOT modify files.",
      "Prioritize real bugs, correctness flaws, security/safety issues, edge cases, and architectural risks over style nits.",
      "Report findings grouped by severity ([P0 Critical], [P1 High], [P2 Medium], [P3 Low]) with exact file paths, line references, root causes, and concrete fixes. If no material issues exist, state that explicitly.",
    ];

    if (args.uncommitted) {
      promptParts.push(
        "Scope: inspect uncommitted changes in the workspace (staged, unstaged, untracked)."
      );
    } else if (args.base) {
      promptParts.push(`Scope: inspect changes relative to base branch \`${args.base}\`.`);
    } else if (args.commit) {
      promptParts.push(`Scope: inspect changes introduced by commit \`${args.commit}\`.`);
    }

    if (Array.isArray(args.files) && args.files.length > 0) {
      promptParts.push(
        "Target files to inspect:\n" +
          args.files.map((f) => `- ${f}`).join("\n")
      );
    }

    if (args.focus) {
      promptParts.push(`Additional review focus:\n${args.focus}`);
    }

    const reviewPrompt = promptParts.join("\n\n");
    const cliArgs = buildAskArgs(
      {
        cwd: workingDir,
        sandbox: "read-only",
        approval_mode: "never",
        model: args.model,
        effort: args.effort,
        ephemeral: args.ephemeral,
        skip_git_repo_check: true,
      },
      outFile
    );

    const result = await runCodexJsonl({
      args: cliArgs,
      prompt: reviewPrompt,
      cwd: workingDir,
      timeoutSec: args.timeout_sec,
      outputLastMessageFile: outFile,
    });
    const text = formatCodexResult(result, {
      mode: "review:read-only",
      sandbox: "read-only",
      cwd: workingDir,
    });
    return {
      content: [{ type: "text", text }],
      isError: !result.ok,
    };
  } finally {
    safeUnlink(outFile);
  }
}

async function handleToolCall(params) {
  const name = params?.name;
  const toolArgs = params?.arguments ?? {};

  switch (name) {
    case "codex_health":
      return await handleCodexHealth(toolArgs);
    case "codex_ask":
      return await handleCodexAsk(toolArgs);
    case "codex_reply":
      return await handleCodexReply(toolArgs);
    case "codex_review":
      return await handleCodexReview(toolArgs);
    default:
      return {
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
        isError: true,
      };
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
  const { id, method, params } = msg;

  // Notifications have no id and must not receive a response.
  if (!hasId) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : "2025-03-26";
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "tools/call": {
        const res = await handleToolCall(params);
        sendResult(id, res);
        return;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        return;
      }
    }
  } catch (err) {
    if (method === "tools/call") {
      sendResult(id, {
        content: [
          {
            type: "text",
            text: `Error executing ${params?.name || "tool"}: ${err?.message || String(err)}`,
          },
        ],
        isError: true,
      });
    } else {
      sendError(id, -32603, err?.message || "Internal error");
    }
  }
}

function startStdioServer() {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let inFlight = 0;
  let stdinEnded = false;

  const maybeExitAfterDrain = () => {
    if (stdinEnded && inFlight === 0) {
      process.exit(0);
    }
  };

  const dispatchMessage = (m) => {
    inFlight += 1;
    handleMessage(m)
      .catch((err) => {
        process.stderr.write(
          `[codex-bridge] Unhandled message error: ${err?.stack || err}\n`
        );
      })
      .finally(() => {
        inFlight -= 1;
        maybeExitAfterDrain();
      });
  };

  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      killAllActiveChildren();
      process.exit(0);
    }
  });

  process.stdin.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let nlIndex;
    while ((nlIndex = buffer.indexOf("\n")) !== -1) {
      const rawLine = buffer.slice(0, nlIndex).replace(/\r$/, "");
      buffer = buffer.slice(nlIndex + 1);
      if (!rawLine.trim()) continue;

      let parsed;
      try {
        parsed = JSON.parse(rawLine);
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err.message}`);
        continue;
      }

      // Support JSON-RPC single message (and defensively batch arrays).
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      for (const m of messages) {
        dispatchMessage(m);
      }
    }
  });

  process.stdin.on("end", () => {
    const tail = (buffer + decoder.end()).trim();
    if (tail) {
      try {
        const parsed = JSON.parse(tail);
        const messages = Array.isArray(parsed) ? parsed : [parsed];
        for (const m of messages) {
          dispatchMessage(m);
        }
      } catch {
        // Ignore incomplete trailing bytes on EOF.
      }
    }
    stdinEnded = true;
    maybeExitAfterDrain();
  });

  process.on("SIGINT", () => {
    killAllActiveChildren();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    killAllActiveChildren();
    process.exit(0);
  });
  process.on("exit", () => {
    killAllActiveChildren();
  });
}

startStdioServer();
