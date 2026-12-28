import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

const MAX_STDERR_BYTES = 64 * 1024;
const MAX_RAW_STDOUT_LINES = 200;
const DEFAULT_TIMEOUT_SEC = 300;
const MIN_TIMEOUT_SEC = 10;
const MAX_TIMEOUT_SEC = 1800;

const VALID_SANDBOXES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
const VALID_APPROVAL_MODES = new Set(["never", "auto-review"]);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const VALID_WEB_SEARCH = new Set(["disabled", "cached", "indexed", "live"]);

let cachedResolution = null;
const activeChildren = new Set();

export function stripAnsi(text) {
  return typeof text === "string" ? text.replace(ANSI_REGEX, "") : "";
}

export function clampTimeoutMs(timeoutSec) {
  const num =
    typeof timeoutSec === "number" && Number.isFinite(timeoutSec)
      ? timeoutSec
      : DEFAULT_TIMEOUT_SEC;
  const clamped = Math.min(Math.max(num, MIN_TIMEOUT_SEC), MAX_TIMEOUT_SEC);
  return Math.round(clamped * 1000);
}

function resolveWindowsAppxCodex() {
  const repoKey =
    "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  let keysOut = "";
  try {
    keysOut = execFileSync(
      "reg.exe",
      ["query", repoKey, "/f", "OpenAI.Codex_*__2p2nqsd0c76g0", "/k"],
      { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }
    );
  } catch {
    return null;
  }

  const keys = keysOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^HKEY_CURRENT_USER\\/i.test(line))
    .sort()
    .reverse();

  for (const key of keys) {
    try {
      const valOut = execFileSync(
        "reg.exe",
        ["query", key, "/v", "PackageRootFolder"],
        {
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const match = valOut.match(/PackageRootFolder\s+REG_\w+\s+(.+)/i);
      if (match) {
        const folder = match[1].trim();
        const exePath = path.join(folder, "app", "resources", "codex.exe");
        if (fs.existsSync(exePath)) {
          return {
            command: exePath,
            via: "windows-appx-registry",
            needsCmdShell: false,
          };
        }
      }
    } catch {
      // Try next matching package key.
    }
  }
  return null;
}

function resolveFromPath() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync("where.exe", ["codex"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const candidates = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const exe = candidates.find((p) => /\.exe$/i.test(p));
      if (exe) {
        return { command: exe, via: "path-exe", needsCmdShell: false };
      }
      const cmd = candidates.find((p) => /\.(cmd|bat)$/i.test(p));
      if (cmd) {
        return { command: cmd, via: "path-cmd", needsCmdShell: true };
      }
      if (candidates.length > 0) {
        return { command: candidates[0], via: "path", needsCmdShell: false };
      }
    } catch {
      return null;
    }
    return null;
  }
  return { command: "codex", via: "path", needsCmdShell: false };
}

export function resolveCodexBinary({ forceRefresh = false } = {}) {
  if (cachedResolution && !forceRefresh) {
    if (
      cachedResolution.via === "path" ||
      fs.existsSync(cachedResolution.command)
    ) {
      return cachedResolution;
    }
  }

  const envBin = process.env.CODEX_BIN?.trim();
  if (envBin) {
    const needsCmdShell =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(envBin);
    cachedResolution = { command: envBin, via: "env:CODEX_BIN", needsCmdShell };
    return cachedResolution;
  }

  if (process.platform === "win32") {
    const appx = resolveWindowsAppxCodex();
    if (appx) {
      cachedResolution = appx;
      return cachedResolution;
    }
  }

  const fromPath = resolveFromPath();
  if (fromPath) {
    cachedResolution = fromPath;
    return cachedResolution;
  }

  throw new Error(
    "Codex CLI binary was not found. Install Codex CLI or set CODEX_BIN to the codex executable path."
  );
}

export function validateWorkingDirectory(cwd) {
  if (cwd === undefined || cwd === null || cwd === "") {
    return process.cwd();
  }
  if (typeof cwd !== "string") {
    throw new Error("cwd must be a string path.");
  }
  const resolved = path.resolve(cwd);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${resolved}`);
  }
  return resolved;
}

export function buildAskArgs(params, outputLastMessageFile) {
  const sandbox = params.sandbox ?? "read-only";
  if (!VALID_SANDBOXES.has(sandbox)) {
    throw new Error(
      `Invalid sandbox "${sandbox}". Expected one of: ${[...VALID_SANDBOXES].join(", ")}`
    );
  }

  const approvalMode = params.approval_mode ?? "never";
  if (!VALID_APPROVAL_MODES.has(approvalMode)) {
    throw new Error(
      `Invalid approval_mode "${approvalMode}". Expected one of: ${[...VALID_APPROVAL_MODES].join(", ")}`
    );
  }

  const args = ["exec", "--json", "--color", "never", "-s", sandbox];

  if (approvalMode === "never") {
    args.push("-c", 'approval_policy="never"');
  } else {
    args.push("--approvals-reviewer", "auto-review");
  }

  if (outputLastMessageFile) {
    args.push("-o", outputLastMessageFile);
  }

  if (params.cwd) {
    args.push("-C", params.cwd);
  }

  if (params.model) {
    args.push("-m", String(params.model));
  }

  if (params.effort) {
    if (!VALID_EFFORTS.has(params.effort)) {
      throw new Error(
        `Invalid effort "${params.effort}". Expected one of: ${[...VALID_EFFORTS].join(", ")}`
      );
    }
    args.push("--effort", params.effort);
  }

  if (params.web_search) {
    if (!VALID_WEB_SEARCH.has(params.web_search)) {
      throw new Error(
        `Invalid web_search "${params.web_search}". Expected one of: ${[...VALID_WEB_SEARCH].join(", ")}`
      );
    }
    args.push("--web-search", params.web_search);
  }

  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      if (typeof img === "string" && img.trim()) {
        args.push("-i", img.trim());
      }
    }
  }

  if (Array.isArray(params.add_dirs)) {
    for (const dir of params.add_dirs) {
      if (typeof dir === "string" && dir.trim()) {
        args.push("--add-dir", path.resolve(dir.trim()));
      }
    }
  }

  if (params.ephemeral === true) {
    args.push("--ephemeral");
  }

  if (params.skip_git_repo_check !== false) {
    args.push("--skip-git-repo-check");
  }

  // Read prompt from stdin to avoid shell/argument-length/Unicode escaping pitfalls.
  args.push("-");
  return args;
}

export function buildReplyArgs(params, outputLastMessageFile) {
  const threadId = typeof params.thread_id === "string" ? params.thread_id.trim() : "";
  if (!threadId) {
    throw new Error("thread_id is required for codex_reply.");
  }

  const approvalMode = params.approval_mode ?? "never";
  if (!VALID_APPROVAL_MODES.has(approvalMode)) {
    throw new Error(
      `Invalid approval_mode "${approvalMode}". Expected one of: ${[...VALID_APPROVAL_MODES].join(", ")}`
    );
  }

  const args = ["exec", "resume", "--json"];

  if (approvalMode === "never") {
    args.push("-c", 'approval_policy="never"');
  } else {
    args.push("--approvals-reviewer", "auto-review");
  }

  if (outputLastMessageFile) {
    args.push("-o", outputLastMessageFile);
  }

  if (params.model) {
    args.push("-m", String(params.model));
  }

  if (params.effort) {
    if (!VALID_EFFORTS.has(params.effort)) {
      throw new Error(
        `Invalid effort "${params.effort}". Expected one of: ${[...VALID_EFFORTS].join(", ")}`
      );
    }
    args.push("--effort", params.effort);
  }

  if (params.web_search) {
    if (!VALID_WEB_SEARCH.has(params.web_search)) {
      throw new Error(
        `Invalid web_search "${params.web_search}". Expected one of: ${[...VALID_WEB_SEARCH].join(", ")}`
      );
    }
    args.push("--web-search", params.web_search);
  }

  if (Array.isArray(params.images)) {
    for (const img of params.images) {
      if (typeof img === "string" && img.trim()) {
        args.push("-i", img.trim());
      }
    }
  }

  if (params.skip_git_repo_check !== false) {
    args.push("--skip-git-repo-check");
  }

  if (threadId === "--last" || threadId === "last") {
    args.push("--last");
  } else {
    args.push(threadId);
  }

  args.push("-");
  return args;
}

export function buildGitReviewArgs(params, outputLastMessageFile) {
  const args = ["exec", "review", "--json", "-c", 'approval_policy="never"'];

  if (outputLastMessageFile) {
    args.push("-o", outputLastMessageFile);
  }

  if (params.model) {
    args.push("-m", String(params.model));
  }

  if (params.effort) {
    if (!VALID_EFFORTS.has(params.effort)) {
      throw new Error(
        `Invalid effort "${params.effort}". Expected one of: ${[...VALID_EFFORTS].join(", ")}`
      );
    }
    args.push("--effort", params.effort);
  }

  if (params.uncommitted) {
    args.push("--uncommitted");
  } else if (params.base) {
    args.push("--base", String(params.base));
  } else if (params.commit) {
    args.push("--commit", String(params.commit));
    if (params.title) {
      args.push("--title", String(params.title));
    }
  }

  if (params.ephemeral === true) {
    args.push("--ephemeral");
  }

  if (params.skip_git_repo_check === true) {
    args.push("--skip-git-repo-check");
  }

  return args;
}

export function createJsonlAccumulator() {
  return {
    threadId: null,
    agentMessages: [],
    commandsRun: [],
    filesChanged: [],
    errors: [],
    usage: null,
    eventCount: 0,
    rawStdoutLines: [],
  };
}

export function consumeJsonlLine(acc, rawLine) {
  const line = rawLine.trim();
  if (!line) return;

  if (!line.startsWith("{")) {
    if (acc.rawStdoutLines.length < MAX_RAW_STDOUT_LINES) {
      acc.rawStdoutLines.push(stripAnsi(line));
    }
    return;
  }

  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    if (acc.rawStdoutLines.length < MAX_RAW_STDOUT_LINES) {
      acc.rawStdoutLines.push(stripAnsi(line));
    }
    return;
  }

  acc.eventCount += 1;

  if (ev.type === "thread.started" && typeof ev.thread_id === "string") {
    acc.threadId = ev.thread_id;
    return;
  }

  if (ev.type === "turn.completed" && ev.usage) {
    acc.usage = ev.usage;
    return;
  }

  if (ev.type === "turn.failed") {
    const msg =
      ev.error?.message ||
      (typeof ev.error === "string" ? ev.error : JSON.stringify(ev.error || ev));
    if (msg && !acc.errors.includes(msg)) {
      acc.errors.push(msg);
    }
    return;
  }

  if (ev.type === "error" && typeof ev.message === "string") {
    if (!acc.errors.includes(ev.message)) {
      acc.errors.push(ev.message);
    }
    return;
  }

  if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
    const item = ev.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      acc.agentMessages.push(item.text);
    } else if (item.type === "command_execution") {
      acc.commandsRun.push({
        command: item.command || "",
        exit_code: item.exit_code ?? null,
        status: item.status || "completed",
      });
    } else if (item.type === "file_change" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch?.path) {
          acc.filesChanged.push(`${ch.kind || "modified"}: ${ch.path}`);
        }
      }
    } else if (item.type === "error" && typeof item.message === "string") {
      if (!acc.errors.includes(item.message)) {
        acc.errors.push(item.message);
      }
    }
  }
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore kill race.
  }

  if (process.platform === "win32" && child.pid) {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        try {
          execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
        } catch {
          // Process already exited.
        }
      }
    }, 2500);
    timer.unref?.();
  }
}

export function killAllActiveChildren() {
  for (const child of activeChildren) {
    killProcessTree(child);
  }
  activeChildren.clear();
}

function spawnCodexProcess(binary, args, { cwd, env }) {
  const spawnEnv = {
    ...process.env,
    TERM: "dumb",
    NO_COLOR: "1",
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  if (binary.needsCmdShell && process.platform === "win32") {
    return spawn("cmd.exe", ["/d", "/s", "/c", binary.command, ...args], {
      cwd,
      env: spawnEnv,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  return spawn(binary.command, args, {
    cwd,
    env: spawnEnv,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export async function runCodexJsonl({
  args,
  prompt = null,
  cwd,
  timeoutSec,
  outputLastMessageFile = null,
  binaryOverride = null,
}) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(timeoutSec);
  const workingDir = validateWorkingDirectory(cwd);
  let binary = binaryOverride || resolveCodexBinary();

  const executeOnce = (bin) =>
    new Promise((resolve, reject) => {
      const child = spawnCodexProcess(bin, args, { cwd: workingDir });
      activeChildren.add(child);

      const acc = createJsonlAccumulator();
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdoutBuf = "";
      let stderrText = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on("data", (chunk) => {
        stdoutBuf += stdoutDecoder.write(chunk);
        let nlIdx;
        while ((nlIdx = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, nlIdx);
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          consumeJsonlLine(acc, line);
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrText.length < MAX_STDERR_BYTES) {
          stderrText += stderrDecoder.write(chunk);
          if (stderrText.length > MAX_STDERR_BYTES) {
            stderrText = `${stderrText.slice(0, MAX_STDERR_BYTES)}\n...[stderr truncated]`;
          }
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        activeChildren.delete(child);
        reject(err);
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        activeChildren.delete(child);

        stdoutBuf += stdoutDecoder.end();
        if (stdoutBuf.trim()) {
          consumeJsonlLine(acc, stdoutBuf);
        }
        stderrText += stderrDecoder.end();

        let lastMessageFromFile = "";
        if (outputLastMessageFile && fs.existsSync(outputLastMessageFile)) {
          try {
            lastMessageFromFile = fs
              .readFileSync(outputLastMessageFile, "utf8")
              .trim();
          } catch {
            // Fall back to parsed JSONL agent_message events.
          }
        }

        const finalMessage =
          lastMessageFromFile ||
          acc.agentMessages.join("\n\n").trim() ||
          acc.rawStdoutLines.join("\n").trim();

        resolve({
          ok: !timedOut && code === 0 && acc.errors.length === 0,
          timedOut,
          exitCode: code,
          signal,
          durationMs: Date.now() - startedAt,
          threadId: acc.threadId,
          message: finalMessage,
          commandsRun: acc.commandsRun,
          filesChanged: [...new Set(acc.filesChanged)],
          usage: acc.usage,
          errors: acc.errors,
          stderr: stripAnsi(stderrText).trim(),
          binaryUsed: bin.command,
        });
      });

      // Avoid unhandled EPIPE if child exits before consuming stdin.
      child.stdin.on("error", () => {});
      if (typeof prompt === "string" && prompt.length > 0) {
        child.stdin.write(prompt, "utf8");
      }
      child.stdin.end();
    });

  try {
    return await executeOnce(binary);
  } catch (err) {
    if (err?.code === "ENOENT" && !binaryOverride) {
      binary = resolveCodexBinary({ forceRefresh: true });
      return await executeOnce(binary);
    }
    throw err;
  }
}

export async function runCodexPlain({ args, cwd, timeoutSec = 30 }) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(timeoutSec);
  const workingDir = validateWorkingDirectory(cwd);
  const binary = resolveCodexBinary();

  return await new Promise((resolve, reject) => {
    const child = spawnCodexProcess(binary, args, { cwd: workingDir });
    activeChildren.add(child);

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_STDERR_BYTES) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += d;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({
        ok: !timedOut && code === 0,
        timedOut,
        exitCode: code,
        durationMs: Date.now() - startedAt,
        stdout: stripAnsi(stdout).trim(),
        stderr: stripAnsi(stderr).trim(),
        binary,
      });
    });

    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}

export function createTempOutputFile() {
  const name = `codex-bridge-last-${crypto.randomBytes(8).toString("hex")}.txt`;
  return path.join(os.tmpdir(), name);
}

export function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing temp file.
  }
}

export function formatCodexResult(result, meta = {}) {
  const lines = ["[codex_bridge]"];
  lines.push(`status: ${result.ok ? "ok" : result.timedOut ? "timeout" : "error"}`);
  if (result.threadId) lines.push(`thread_id: ${result.threadId}`);
  if (meta.mode) lines.push(`mode: ${meta.mode}`);
  if (meta.sandbox) lines.push(`sandbox: ${meta.sandbox}`);
  if (meta.cwd) lines.push(`cwd: ${meta.cwd}`);
  lines.push(`duration_ms: ${result.durationMs}`);
  if (result.exitCode !== null && result.exitCode !== undefined) {
    lines.push(`exit_code: ${result.exitCode}`);
  }
  if (result.usage) {
    const parts = Object.entries(result.usage)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `${k}=${v}`);
    if (parts.length > 0) lines.push(`usage: ${parts.join(", ")}`);
  }

  const sections = [lines.join("\n")];

  if (result.message) {
    sections.push(result.message);
  }

  if (result.filesChanged.length > 0) {
    sections.push(
      "### Files Changed\n" +
        result.filesChanged.map((f) => `- ${f}`).join("\n")
    );
  }

  if (result.commandsRun.length > 0) {
    sections.push(
      "### Commands Executed by Codex\n" +
        result.commandsRun
          .map(
            (c) =>
              `- \`${c.command}\` (status=${c.status}, exit=${c.exit_code ?? "n/a"})`
          )
          .join("\n")
    );
  }

  if (result.timedOut) {
    sections.push(
      "### Error\nCodex command timed out before finishing." +
        (result.threadId
          ? ` You may resume this thread with codex_reply using thread_id="${result.threadId}".`
          : "")
    );
  } else if (result.errors.length > 0) {
    sections.push(
      "### Errors\n" + result.errors.map((e) => `- ${e}`).join("\n")
    );
  } else if (!result.ok && result.stderr) {
    sections.push("### Stderr\n" + result.stderr);
  }

  return sections.join("\n\n---\n\n");
}
