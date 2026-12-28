#!/usr/bin/env node
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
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

export const SERVER_INFO = Object.freeze({
  name: "codex-bridge",
  version: "1.1.0",
});

export const BRIDGE_LIMITS = Object.freeze({
  MAX_FRAME_BYTES: 4 * 1024 * 1024, // 4 MiB per JSON-RPC line
  MAX_BATCH_SIZE: 32,
  DEFAULT_MAX_CONCURRENCY: 4,
  MAX_CONCURRENCY_CAP: 8,
  MAX_QUEUED_RUNS: 16,
});

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

export const TOOLS = [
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
      "Request an independent, strictly read-only code review from OpenAI Codex. Supports both Git diff reviews (`uncommitted`, `base`, `commit` via read-only `codex exec -s read-only review`) and targeted file/custom reviews (via read-only `codex exec`, which also works outside Git repositories).",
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

/**
 * Bounded concurrency semaphore with AbortSignal-aware FIFO queue so callers
 * cannot exhaust OS processes or memory with unbounded parallel tool calls.
 */
export class BoundedSemaphore {
  constructor(maxConcurrent, maxQueued) {
    this.maxConcurrent = maxConcurrent;
    this.maxQueued = maxQueued;
    this.active = 0;
    this.queue = [];
  }

  acquire(signal) {
    if (signal?.aborted) {
      return Promise.reject(new Error("Request cancelled before acquiring slot."));
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(
        new Error(
          `Codex bridge overloaded: ${this.active} active and ${this.queue.length} queued requests (limits: concurrency=${this.maxConcurrent}, queue=${this.maxQueued}).`
        )
      );
    }

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(new Error("Request cancelled while waiting in queue."));
          }
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(new Error("Request cancelled while waiting in queue."));
        continue;
      }
      this.active += 1;
      next.resolve();
      break;
    }
  }
}

function getConfiguredMaxConcurrency() {
  const raw = Number(process.env.CODEX_BRIDGE_MAX_CONCURRENCY);
  if (Number.isInteger(raw) && raw >= 1) {
    return Math.min(raw, BRIDGE_LIMITS.MAX_CONCURRENCY_CAP);
  }
  return BRIDGE_LIMITS.DEFAULT_MAX_CONCURRENCY;
}

function isValidJsonRpcId(id) {
  return (
    typeof id === "string" ||
    (typeof id === "number" && Number.isFinite(id))
  );
}

export function createBridgeController({
  writeLine,
  runner = {
    resolveCodexBinary,
    runCodexJsonl,
    runCodexPlain,
  },
  maxConcurrency = getConfiguredMaxConcurrency(),
  maxQueued = BRIDGE_LIMITS.MAX_QUEUED_RUNS,
} = {}) {
  const semaphore = new BoundedSemaphore(maxConcurrency, maxQueued);
  const inFlight = new Map(); // raw id (number | string) -> { controller, cancelled }

  const sendMessage = (msg) => writeLine(`${JSON.stringify(msg)}\n`);
  const sendResult = (id, result) => sendMessage({ jsonrpc: "2.0", id, result });
  const sendError = (id, code, message, data) => {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    sendMessage({ jsonrpc: "2.0", id, error: err });
  };

  async function withSlot(signal, fn) {
    await semaphore.acquire(signal);
    try {
      return await fn();
    } finally {
      semaphore.release();
    }
  }

  async function handleCodexHealth(args, signal) {
    return await withSlot(signal, async () => {
      const binary = runner.resolveCodexBinary({ forceRefresh: true });
      const versionRes = await runner.runCodexPlain({
        args: ["--version"],
        timeoutSec: 15,
        signal,
      });
      if (signal?.aborted) {
        return { content: [{ type: "text", text: "Cancelled." }], isError: true };
      }
      const doctorArgs = args?.full ? ["doctor"] : ["doctor", "--summary"];
      const doctorRes = await runner.runCodexPlain({
        args: doctorArgs,
        timeoutSec: 30,
        signal,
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
    });
  }

  async function handleCodexAsk(args, signal) {
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        content: [
          { type: "text", text: "Error: `prompt` must be a non-empty string." },
        ],
        isError: true,
      };
    }

    const workingDir = validateWorkingDirectory(args.cwd);
    const outFile = createTempOutputFile();
    const cliArgs = buildAskArgs({ ...args, cwd: workingDir }, outFile);

    return await withSlot(signal, async () => {
      try {
        const result = await runner.runCodexJsonl({
          args: cliArgs,
          prompt,
          cwd: workingDir,
          timeoutSec: args.timeout_sec,
          outputLastMessageFile: outFile,
          signal,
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
    });
  }

  async function handleCodexReply(args, signal) {
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        content: [
          { type: "text", text: "Error: `prompt` must be a non-empty string." },
        ],
        isError: true,
      };
    }

    const workingDir = validateWorkingDirectory(args.cwd);
    const outFile = createTempOutputFile();
    const cliArgs = buildReplyArgs(args, outFile);

    return await withSlot(signal, async () => {
      try {
        const result = await runner.runCodexJsonl({
          args: cliArgs,
          prompt,
          cwd: workingDir,
          timeoutSec: args.timeout_sec,
          outputLastMessageFile: outFile,
          signal,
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
    });
  }

  async function handleCodexReview(args = {}, signal) {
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
    const useNativeGitReview =
      gitModeFlags.length === 1 &&
      !args.focus &&
      (!Array.isArray(args.files) || args.files.length === 0);

    let cliArgs;
    let prompt = null;
    let modeLabel;

    if (useNativeGitReview) {
      cliArgs = buildGitReviewArgs(args, outFile);
      modeLabel = `review:git:${gitModeFlags[0]}`;
    } else {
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
        promptParts.push(
          `Scope: inspect changes relative to base branch \`${args.base}\`.`
        );
      } else if (args.commit) {
        promptParts.push(
          `Scope: inspect changes introduced by commit \`${args.commit}\`.`
        );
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

      prompt = promptParts.join("\n\n");
      cliArgs = buildAskArgs(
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
      modeLabel = "review:read-only";
    }

    return await withSlot(signal, async () => {
      try {
        const result = await runner.runCodexJsonl({
          args: cliArgs,
          prompt,
          cwd: workingDir,
          timeoutSec: args.timeout_sec,
          outputLastMessageFile: outFile,
          signal,
        });
        const text = formatCodexResult(result, {
          mode: modeLabel,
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
    });
  }

  async function handleToolCall(params, signal) {
    const name = params?.name;
    const toolArgs = params?.arguments ?? {};

    switch (name) {
      case "codex_health":
        return await handleCodexHealth(toolArgs, signal);
      case "codex_ask":
        return await handleCodexAsk(toolArgs, signal);
      case "codex_reply":
        return await handleCodexReply(toolArgs, signal);
      case "codex_review":
        return await handleCodexReview(toolArgs, signal);
      default:
        return {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  }

  function handleCancelNotification(params) {
    if (!params || !Object.prototype.hasOwnProperty.call(params, "requestId")) {
      return;
    }
    const reqId = params.requestId;
    if (!isValidJsonRpcId(reqId)) {
      return;
    }
    const entry = inFlight.get(reqId);
    if (entry && !entry.cancelled) {
      entry.cancelled = true;
      entry.controller.abort(params.reason || "Cancelled by client");
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      if (msg && isValidJsonRpcId(msg.id)) {
        sendError(msg.id, -32600, "Invalid Request");
      }
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id");
    const { id, method, params } = msg;

    // Notifications (no id): handle cancellation, ignore others with no response.
    if (!hasId) {
      if (method === "notifications/cancelled") {
        handleCancelNotification(params);
      }
      return;
    }

    if (!isValidJsonRpcId(id)) {
      sendError(null, -32600, "Invalid Request: id must be a string or finite number.");
      return;
    }

    if (inFlight.has(id)) {
      sendError(id, -32600, `Duplicate active request id: ${JSON.stringify(id)}`);
      return;
    }

    const controller = new AbortController();
    const entry = { controller, cancelled: false };
    inFlight.set(id, entry);

    try {
      switch (method) {
        case "initialize": {
          const requested = params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
            ? requested
            : "2025-03-26";
          if (!entry.cancelled) {
            sendResult(id, {
              protocolVersion,
              capabilities: {
                tools: {},
              },
              serverInfo: SERVER_INFO,
            });
          }
          return;
        }

        case "ping": {
          if (!entry.cancelled) {
            sendResult(id, {});
          }
          return;
        }

        case "tools/list": {
          if (!entry.cancelled) {
            sendResult(id, { tools: TOOLS });
          }
          return;
        }

        case "tools/call": {
          const res = await handleToolCall(params, controller.signal);
          // Per MCP cancellation spec, suppress responses for cancelled requests.
          if (!entry.cancelled) {
            sendResult(id, res);
          }
          return;
        }

        default: {
          if (!entry.cancelled) {
            sendError(id, -32601, `Method not found: ${method}`);
          }
          return;
        }
      }
    } catch (err) {
      if (entry.cancelled) {
        return;
      }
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
    } finally {
      inFlight.delete(id);
    }
  }

  function cancelAllInFlight(reason = "Server shutting down") {
    for (const entry of inFlight.values()) {
      entry.cancelled = true;
      entry.controller.abort(reason);
    }
  }

  return {
    handleMessage,
    cancelAllInFlight,
    sendError,
    getInFlightCount: () => inFlight.size,
  };
}

export function startStdioServer(options = {}) {
  const maxFrameBytes = options.maxFrameBytes ?? BRIDGE_LIMITS.MAX_FRAME_BYTES;
  const maxBatchSize = options.maxBatchSize ?? BRIDGE_LIMITS.MAX_BATCH_SIZE;
  let stdoutBackpressured = false;

  const writeLineWithBackpressure = (line) => {
    const ok = process.stdout.write(line);
    if (!ok && !stdoutBackpressured) {
      stdoutBackpressured = true;
      process.stdin.pause();
    }
  };

  process.stdout.on("drain", () => {
    if (stdoutBackpressured) {
      stdoutBackpressured = false;
      if (!stdinEnded) {
        process.stdin.resume();
      }
    }
  });

  const controller = createBridgeController({
    ...options,
    writeLine: writeLineWithBackpressure,
  });

  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let skippingOversizedFrame = false;
  let pendingTasks = 0;
  let stdinEnded = false;

  const maybeFinalize = () => {
    if (stdinEnded && pendingTasks === 0) {
      // Allow Node.js to flush stdout naturally instead of abrupt process.exit(0).
      process.exitCode = 0;
    }
  };

  const dispatchMessage = (m) => {
    pendingTasks += 1;
    controller
      .handleMessage(m)
      .catch((err) => {
        process.stderr.write(
          `[codex-bridge] Unhandled message error: ${err?.stack || err}\n`
        );
      })
      .finally(() => {
        pendingTasks -= 1;
        maybeFinalize();
      });
  };

  const processRawFrame = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      controller.sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        controller.sendError(null, -32600, "Invalid Request: empty batch.");
        return;
      }
      if (parsed.length > maxBatchSize) {
        controller.sendError(
          null,
          -32600,
          `Invalid Request: batch size ${parsed.length} exceeds limit of ${maxBatchSize}.`
        );
        return;
      }
      for (const m of parsed) {
        dispatchMessage(m);
      }
      return;
    }
    dispatchMessage(parsed);
  };

  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      controller.cancelAllInFlight("stdout closed");
      killAllActiveChildren();
      process.exitCode = 0;
      process.stdin.destroy();
    }
  });

  process.stdin.on("data", (chunk) => {
    const text = decoder.write(chunk);
    let offset = 0;
    while (offset < text.length) {
      const nlIndex = text.indexOf("\n", offset);
      if (nlIndex === -1) {
        if (!skippingOversizedFrame) {
          buffer += text.slice(offset);
          if (Buffer.byteLength(buffer, "utf8") > maxFrameBytes) {
            buffer = "";
            skippingOversizedFrame = true;
            controller.sendError(
              null,
              -32600,
              `JSON-RPC frame exceeds maximum size of ${maxFrameBytes} bytes.`
            );
          }
        }
        break;
      }

      const segment = text.slice(offset, nlIndex).replace(/\r$/, "");
      offset = nlIndex + 1;

      if (skippingOversizedFrame) {
        skippingOversizedFrame = false;
        continue;
      }

      const fullLine = buffer + segment;
      buffer = "";

      if (Buffer.byteLength(fullLine, "utf8") > maxFrameBytes) {
        controller.sendError(
          null,
          -32600,
          `JSON-RPC frame exceeds maximum size of ${maxFrameBytes} bytes.`
        );
        continue;
      }

      processRawFrame(fullLine);
    }
  });

  process.stdin.on("end", () => {
    const tail = (buffer + decoder.end()).trim();
    buffer = "";
    if (!skippingOversizedFrame && tail) {
      if (Buffer.byteLength(tail, "utf8") > maxFrameBytes) {
        controller.sendError(
          null,
          -32600,
          `JSON-RPC frame exceeds maximum size of ${maxFrameBytes} bytes.`
        );
      } else {
        processRawFrame(tail);
      }
    }
    stdinEnded = true;
    maybeFinalize();
  });

  const handleSignal = (sig) => {
    controller.cancelAllInFlight(`Received ${sig}`);
    killAllActiveChildren();
    process.stdin.destroy();
    process.exitCode = 0;
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("exit", () => {
    killAllActiveChildren();
  });

  return controller;
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === "win32"
    ? entry.toLowerCase() === self.toLowerCase()
    : entry === self;
}

if (isDirectEntrypoint()) {
  startStdioServer();
}
