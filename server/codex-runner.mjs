import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const ANSI_REGEX =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

export const LIMITS = Object.freeze({
  MAX_STDERR_BYTES: 64 * 1024,
  MAX_RAW_STDOUT_LINES: 200,
  MAX_RAW_LINE_CHARS: 2048,
  MAX_JSONL_LINE_BYTES: 2 * 1024 * 1024,
  MAX_AGENT_MESSAGE_CHARS: 512 * 1024,
  MAX_LAST_MESSAGE_FILE_BYTES: 512 * 1024,
  MAX_COMMANDS_RECORDED: 100,
  MAX_COMMAND_CHARS: 512,
  MAX_FILES_RECORDED: 200,
  MAX_FILE_PATH_CHARS: 512,
  MAX_ERRORS_RECORDED: 50,
  MAX_ERROR_CHARS: 2048,
  MAX_METADATA_TOTAL_CHARS: 64 * 1024,
  DEFAULT_TIMEOUT_SEC: 300,
  MIN_TIMEOUT_SEC: 10,
  MAX_TIMEOUT_SEC: 1800,
  KILL_SETTLE_GRACE_MS: 3000,
});

const VALID_SANDBOXES = new Set([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
const VALID_APPROVAL_MODES = new Set(["never", "auto-review"]);
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);
const VALID_WEB_SEARCH = new Set(["disabled", "cached", "indexed", "live"]);

// Strict UUID (v1-v8) regex to prevent CLI option injection via thread_id.
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WINDOWS_SHELL_SCRIPT_REGEX = /\.(cmd|bat|com|vbs|ps1)$/i;

let cachedResolution = null;
const activeChildren = new Set();

export function stripAnsi(text) {
  return typeof text === "string" ? text.replace(ANSI_REGEX, "") : "";
}

export function clampTimeoutMs(timeoutSec) {
  const num =
    typeof timeoutSec === "number" && Number.isFinite(timeoutSec)
      ? timeoutSec
      : LIMITS.DEFAULT_TIMEOUT_SEC;
  const clamped = Math.min(
    Math.max(num, LIMITS.MIN_TIMEOUT_SEC),
    LIMITS.MAX_TIMEOUT_SEC
  );
  return Math.round(clamped * 1000);
}

export function validateSafeFlagValue(value, fieldName) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${fieldName} must be non-empty.`);
  }
  if (trimmed.includes("\0") || /[\r\n]/.test(trimmed)) {
    throw new Error(`${fieldName} contains disallowed control characters.`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(
      `${fieldName} must not start with '-' (received "${trimmed}").`
    );
  }
  return trimmed;
}

export function validateThreadId(threadId) {
  if (typeof threadId !== "string") {
    throw new Error("thread_id must be a string.");
  }
  const trimmed = threadId.trim();
  if (!trimmed) {
    throw new Error("thread_id is required for codex_reply.");
  }
  if (trimmed === "--last" || trimmed === "last") {
    return "--last";
  }
  if (!UUID_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid thread_id "${trimmed}". Expected a session UUID or "--last".`
    );
  }
  return trimmed;
}

/**
 * Resolve Windows OpenAI Codex Desktop package via .NET Registry API inside
 * PowerShell with explicit UTF-8 stdout encoding, avoiding GBK/OEM codepage
 * corruption from `reg.exe` on non-English Windows installations.
 */
function resolveWindowsAppxCodex() {
  const psScript = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$root = 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages'",
    "if (-not (Test-Path -LiteralPath $root)) { exit 0 }",
    "$pkgs = Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like 'OpenAI.Codex_*__2p2nqsd0c76g0' } | Sort-Object PSChildName -Descending",
    "foreach ($pkg in $pkgs) {",
    "  $folder = (Get-ItemProperty -LiteralPath $pkg.PSPath -Name PackageRootFolder -ErrorAction SilentlyContinue).PackageRootFolder",
    "  if ($folder) {",
    "    $exe = Join-Path $folder 'app\\resources\\codex.exe'",
    "    if (Test-Path -LiteralPath $exe) { [Console]::Out.WriteLine($exe); exit 0 }",
    "  }",
    "}",
  ].join("; ");

  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    const exePath = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean);
    if (exePath && fs.existsSync(exePath)) {
      return {
        command: exePath,
        prefixArgs: [],
        via: "windows-appx-registry",
      };
    }
  } catch {
    // Fall through to pure PATH inspection.
  }
  return null;
}

/**
 * Traverse `process.env.PATH` directly in Node.js (native UTF-16 -> UTF-8)
 * instead of spawning `where.exe` (which suffers OEM/GBK codepage corruption).
 * On Windows, strictly resolves real `.exe` binaries and refuses `.cmd`/`.bat`
 * wrappers to eliminate cmd.exe metacharacter injection.
 */
export function resolveFromPathPure(envPath = process.env.PATH || "", platform = process.platform) {
  const dirs = envPath
    .split(platform === "win32" ? ";" : ":")
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  if (platform === "win32") {
    let foundBlockedWrapper = null;
    for (const dir of dirs) {
      const exeCandidate = path.join(dir, "codex.exe");
      try {
        if (fs.existsSync(exeCandidate) && fs.statSync(exeCandidate).isFile()) {
          return {
            command: exeCandidate,
            prefixArgs: [],
            via: "path-exe",
          };
        }
      } catch {
        // Ignore unreadable PATH directory.
      }
      if (!foundBlockedWrapper) {
        for (const ext of [".cmd", ".bat"]) {
          const wrapper = path.join(dir, `codex${ext}`);
          try {
            if (fs.existsSync(wrapper) && fs.statSync(wrapper).isFile()) {
              foundBlockedWrapper = wrapper;
              break;
            }
          } catch {
            // Ignore.
          }
        }
      }
    }
    return { blockedWrapper: foundBlockedWrapper };
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, "codex");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return { command: candidate, prefixArgs: [], via: "path" };
      }
    } catch {
      // Try next PATH entry.
    }
  }
  return null;
}

export function resolveCodexBinary({ forceRefresh = false } = {}) {
  if (cachedResolution && !forceRefresh) {
    if (fs.existsSync(cachedResolution.command)) {
      return cachedResolution;
    }
  }

  const envBin = process.env.CODEX_BIN?.trim();
  if (envBin) {
    if (process.platform === "win32" && WINDOWS_SHELL_SCRIPT_REGEX.test(envBin)) {
      throw new Error(
        `Refusing to execute shell wrapper "${envBin}" from CODEX_BIN on Windows to prevent cmd.exe argument injection. Point CODEX_BIN to the real codex.exe binary (or unset CODEX_BIN for automatic discovery).`
      );
    }
    const looksLikePath = path.isAbsolute(envBin) || /[\\/]/.test(envBin);
    const resolvedEnv = looksLikePath ? path.resolve(envBin) : envBin;
    if (looksLikePath && !fs.existsSync(resolvedEnv)) {
      throw new Error(`CODEX_BIN does not exist: ${resolvedEnv}`);
    }
    cachedResolution = {
      command: resolvedEnv,
      prefixArgs: [],
      via: "env:CODEX_BIN",
    };
    return cachedResolution;
  }

  if (process.platform === "win32") {
    const appx = resolveWindowsAppxCodex();
    if (appx) {
      cachedResolution = appx;
      return cachedResolution;
    }
  }

  const fromPath = resolveFromPathPure();
  if (fromPath && fromPath.command) {
    cachedResolution = fromPath;
    return cachedResolution;
  }

  if (fromPath && fromPath.blockedWrapper) {
    throw new Error(
      `Only a Windows batch wrapper (${fromPath.blockedWrapper}) was found on PATH and no real codex.exe could be resolved. For security, codex-bridge refuses to pass dynamic arguments through cmd.exe. Install the OpenAI Codex Windows app or set CODEX_BIN to the real codex.exe path.`
    );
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
  if (cwd.includes("\0")) {
    throw new Error("cwd contains disallowed NUL byte.");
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

function appendValidatedImages(args, images) {
  if (!Array.isArray(images)) return;
  for (const img of images) {
    if (typeof img === "string" && img.trim()) {
      if (img.includes("\0")) {
        throw new Error("Image path contains disallowed NUL byte.");
      }
      args.push("-i", path.resolve(img.trim()));
    }
  }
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
    args.push("-m", validateSafeFlagValue(params.model, "model"));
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

  appendValidatedImages(args, params.images);

  if (Array.isArray(params.add_dirs)) {
    for (const dir of params.add_dirs) {
      if (typeof dir === "string" && dir.trim()) {
        if (dir.includes("\0")) {
          throw new Error("add_dirs entry contains disallowed NUL byte.");
        }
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

  // Read prompt from stdin to avoid command-line length & escaping pitfalls.
  args.push("-");
  return args;
}

export function buildReplyArgs(params, outputLastMessageFile) {
  const safeThreadId = validateThreadId(params.thread_id);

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
    args.push("-m", validateSafeFlagValue(params.model, "model"));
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

  appendValidatedImages(args, params.images);

  if (params.skip_git_repo_check !== false) {
    args.push("--skip-git-repo-check");
  }

  args.push(safeThreadId, "-");
  return args;
}

export function buildGitReviewArgs(params, outputLastMessageFile) {
  // Explicitly enforce read-only sandbox at BOTH exec CLI level and config level.
  const args = [
    "exec",
    "-s",
    "read-only",
    "review",
    "--json",
    "-c",
    'approval_policy="never"',
    "-c",
    'sandbox_mode="read-only"',
  ];

  if (outputLastMessageFile) {
    args.push("-o", outputLastMessageFile);
  }

  if (params.model) {
    args.push("-m", validateSafeFlagValue(params.model, "model"));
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
    args.push("--base", validateSafeFlagValue(params.base, "base"));
  } else if (params.commit) {
    args.push("--commit", validateSafeFlagValue(params.commit, "commit"));
    if (params.title) {
      args.push("--title", validateSafeFlagValue(params.title, "title"));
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
    agentMessageChars: 0,
    agentMessageTruncated: false,
    metadataChars: 0,
    hadFailure: false,
    commandsRun: [],
    filesChanged: [],
    errors: [],
    usage: null,
    eventCount: 0,
    rawStdoutLines: [],
  };
}

function truncateField(value, maxChars) {
  const s = typeof value === "string" ? value : String(value ?? "");
  return s.length > maxChars ? `${s.slice(0, maxChars)}...[truncated]` : s;
}

function appendErrorBounded(acc, msg) {
  acc.hadFailure = true;
  if (!msg) return;
  const clean = truncateField(msg, LIMITS.MAX_ERROR_CHARS);
  if (acc.errors.includes(clean)) return;
  // Errors use their own dedicated slot cap, independent of command/file metadata budget.
  if (acc.errors.length < LIMITS.MAX_ERRORS_RECORDED) {
    acc.errors.push(clean);
  }
}

export function consumeJsonlLine(acc, rawLine) {
  const line = rawLine.trim();
  if (!line) return;

  if (!line.startsWith("{")) {
    if (acc.rawStdoutLines.length < LIMITS.MAX_RAW_STDOUT_LINES) {
      const clean = stripAnsi(line);
      acc.rawStdoutLines.push(
        clean.length > LIMITS.MAX_RAW_LINE_CHARS
          ? `${clean.slice(0, LIMITS.MAX_RAW_LINE_CHARS)}...[truncated]`
          : clean
      );
    }
    return;
  }

  let ev;
  try {
    ev = JSON.parse(line);
  } catch {
    if (acc.rawStdoutLines.length < LIMITS.MAX_RAW_STDOUT_LINES) {
      const clean = stripAnsi(line);
      acc.rawStdoutLines.push(
        clean.length > LIMITS.MAX_RAW_LINE_CHARS
          ? `${clean.slice(0, LIMITS.MAX_RAW_LINE_CHARS)}...[truncated]`
          : clean
      );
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
    appendErrorBounded(acc, msg);
    return;
  }

  if (ev.type === "error" && typeof ev.message === "string") {
    appendErrorBounded(acc, ev.message);
    return;
  }

  if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
    const item = ev.item;
    if (item.type === "agent_message" && typeof item.text === "string") {
      const remaining = LIMITS.MAX_AGENT_MESSAGE_CHARS - acc.agentMessageChars;
      if (remaining > 0) {
        if (item.text.length <= remaining) {
          acc.agentMessages.push(item.text);
          acc.agentMessageChars += item.text.length;
        } else {
          acc.agentMessages.push(
            `${item.text.slice(0, remaining)}\n...[output truncated]`
          );
          acc.agentMessageChars = LIMITS.MAX_AGENT_MESSAGE_CHARS;
          acc.agentMessageTruncated = true;
        }
      } else {
        acc.agentMessageTruncated = true;
      }
    } else if (item.type === "command_execution") {
      if (acc.commandsRun.length < LIMITS.MAX_COMMANDS_RECORDED) {
        const cmd = truncateField(item.command || "", LIMITS.MAX_COMMAND_CHARS);
        if (acc.metadataChars + cmd.length <= LIMITS.MAX_METADATA_TOTAL_CHARS) {
          acc.commandsRun.push({
            command: cmd,
            exit_code: item.exit_code ?? null,
            status: truncateField(item.status || "completed", 64),
          });
          acc.metadataChars += cmd.length;
        }
      }
    } else if (item.type === "file_change" && Array.isArray(item.changes)) {
      for (const ch of item.changes) {
        if (ch?.path && acc.filesChanged.length < LIMITS.MAX_FILES_RECORDED) {
          const entry = truncateField(
            `${ch.kind || "modified"}: ${ch.path}`,
            LIMITS.MAX_FILE_PATH_CHARS
          );
          if (acc.metadataChars + entry.length <= LIMITS.MAX_METADATA_TOTAL_CHARS) {
            acc.filesChanged.push(entry);
            acc.metadataChars += entry.length;
          }
        }
      }
    } else if (item.type === "error" && typeof item.message === "string") {
      appendErrorBounded(acc, item.message);
    }
  }
}

function killWindowsOrphanedDescendants(parentPid, startedAtMs, exitedAtMs) {
  if (!Number.isInteger(parentPid) || parentPid <= 0) return;
  // Fail-closed: require a known bounded parent lifetime [startedAtMs, exitedAtMs]
  // so an unrelated process reusing parentPid later can NEVER be targeted.
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(exitedAtMs)) return;

  const minEpochMs = Math.max(0, startedAtMs - 1500);
  const maxDirectEpochMs = exitedAtMs + 1500;
  const psScript = [
    `$rootPid = ${parentPid}`,
    `$minTime = [DateTimeOffset]::FromUnixTimeMilliseconds(${minEpochMs}).UtcDateTime`,
    `$maxDirectTime = [DateTimeOffset]::FromUnixTimeMilliseconds(${maxDirectEpochMs}).UtcDateTime`,
    "$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, CreationDate",
    // If rootPid is currently alive again with a newer CreationDate, it was reused: abort safely.
    "$reused = $procs | Where-Object { $_.ProcessId -eq $rootPid -and $_.CreationDate -and $_.CreationDate.ToUniversalTime() -gt $maxDirectTime }",
    "if ($reused) { exit 0 }",
    "$matched = @{}",
    "$frontier = New-Object 'System.Collections.Generic.Queue[object]'",
    // Direct children of rootPid MUST have CreationDate strictly inside [minTime, maxDirectTime] (fail-closed if null).
    "foreach ($p in $procs) {",
    "  if ($p.ParentProcessId -eq $rootPid -and $p.CreationDate) {",
    "    $ct = $p.CreationDate.ToUniversalTime()",
    "    if ($ct -ge $minTime -and $ct -le $maxDirectTime) {",
    "      $pidInt = [int]$p.ProcessId",
    "      if (-not $matched.ContainsKey($pidInt)) {",
    "        $matched[$pidInt] = $ct",
    "        $frontier.Enqueue([pscustomobject]@{ Pid = $pidInt; Created = $ct })",
    "      }",
    "    }",
    "  }",
    "}",
    // Transitive descendants must have non-null CreationDate >= their matched parent's CreationDate.
    "while ($frontier.Count -gt 0) {",
    "  $cur = $frontier.Dequeue()",
    "  foreach ($p in $procs) {",
    "    if ($p.ParentProcessId -eq $cur.Pid -and $p.CreationDate) {",
    "      $ct = $p.CreationDate.ToUniversalTime()",
    "      $pidInt = [int]$p.ProcessId",
    "      if ($ct -ge $cur.Created -and -not $matched.ContainsKey($pidInt)) {",
    "        $matched[$pidInt] = $ct",
    "        $frontier.Enqueue([pscustomobject]@{ Pid = $pidInt; Created = $ct })",
    "      }",
    "    }",
    "  }",
    "}",
    // Re-verify ProcessId + exact CreationDate right before terminating each matched process.
    "foreach ($kv in $matched.GetEnumerator()) {",
    "  $live = Get-CimInstance Win32_Process -Filter \"ProcessId = $($kv.Key)\" -ErrorAction SilentlyContinue",
    "  if ($live -and $live.CreationDate -and $live.CreationDate.ToUniversalTime() -eq $kv.Value) {",
    "    Invoke-CimMethod -InputObject $live -MethodName Terminate -ErrorAction SilentlyContinue | Out-Null",
    "  }",
    "}",
  ].join("; ");

  try {
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { windowsHide: true, timeout: 6000, stdio: "ignore" }
    );
  } catch {
    // Best-effort orphan sweep.
  }
}

/**
 * Terminate a child and its entire descendant tree — even when the direct child
 * has already exited early while orphaned descendants still hold stdio pipes.
 */
export function killProcessTree(child, startedAtMs = null) {
  if (!child) return;

  if (process.platform === "win32" && child.pid) {
    if (child.exitCode === null) {
      try {
        execFileSync(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          {
            windowsHide: true,
            timeout: 5000,
            stdio: "ignore",
          }
        );
      } catch {
        // Parent may have just exited; sweep any orphaned descendants below.
      }
      if (child.exitCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill race.
        }
      }
    }
    // Sweep orphaned descendants ONLY within the verified parent lifetime window.
    if (child.exitCode !== null && child._bridgeExitedAt) {
      killWindowsOrphanedDescendants(
        child.pid,
        startedAtMs ?? child._bridgeStartedAt,
        child._bridgeExitedAt
      );
    }
    return;
  }

  // POSIX: kill negative PID process group even if direct leader exited early.
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      if (child.exitCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore.
        }
      }
    }
    const forceTimer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }
    }, 2000);
    forceTimer.unref?.();
  }
}

export function killAllActiveChildren() {
  for (const child of activeChildren) {
    killProcessTree(child, child._bridgeStartedAt);
  }
  activeChildren.clear();
}

export function readFileBoundedUtf8(filePath, maxBytes = LIMITS.MAX_LAST_MESSAGE_FILE_BYTES) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes + 1, 0);
    if (bytesRead <= 0) return "";
    const truncated = bytesRead > maxBytes;
    const text = buf.subarray(0, Math.min(bytesRead, maxBytes)).toString("utf8").trim();
    return truncated ? `${text}\n...[output truncated]` : text;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function spawnCodexProcess(binary, args, { cwd, env }) {
  const spawnEnv = {
    ...process.env,
    TERM: "dumb",
    NO_COLOR: "1",
    PYTHONIOENCODING: "utf-8",
    ...env,
  };

  const fullArgs = [...(binary.prefixArgs || []), ...args];

  return spawn(binary.command, fullArgs, {
    cwd,
    env: spawnEnv,
    shell: false,
    detached: process.platform !== "win32",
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
  signal = null,
}) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(timeoutSec);
  const workingDir = validateWorkingDirectory(cwd);
  let binary = binaryOverride || resolveCodexBinary();

  if (signal?.aborted) {
    return {
      ok: false,
      timedOut: false,
      cancelled: true,
      exitCode: null,
      signal: null,
      durationMs: 0,
      threadId: null,
      message: "",
      commandsRun: [],
      filesChanged: [],
      usage: null,
      errors: ["Request was cancelled before execution started."],
      stderr: "",
      binaryUsed: binary.command,
    };
  }

  const executeOnce = (bin) =>
    new Promise((resolve, reject) => {
      const child = spawnCodexProcess(bin, args, { cwd: workingDir });
      child._bridgeStartedAt = startedAt;
      child.once("exit", () => {
        child._bridgeExitedAt = Date.now();
      });
      activeChildren.add(child);

      const acc = createJsonlAccumulator();
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let stdoutBuf = "";
      let skippingOversizedLine = false;
      let stderrText = "";
      let timedOut = false;
      let cancelled = false;
      let settled = false;
      let settleGraceTimer = null;

      const finish = (code, exitSignal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (settleGraceTimer) clearTimeout(settleGraceTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        activeChildren.delete(child);

        stdoutBuf += stdoutDecoder.end();
        if (!skippingOversizedLine && stdoutBuf.trim()) {
          consumeJsonlLine(acc, stdoutBuf);
        }
        stderrText += stderrDecoder.end();

        const lastMessageFromFile = readFileBoundedUtf8(
          outputLastMessageFile,
          LIMITS.MAX_LAST_MESSAGE_FILE_BYTES
        );

        const finalMessage =
          lastMessageFromFile ||
          acc.agentMessages.join("\n\n").trim() ||
          acc.rawStdoutLines.join("\n").trim();

        resolve({
          ok:
            !timedOut &&
            !cancelled &&
            code === 0 &&
            !acc.hadFailure &&
            acc.errors.length === 0,
          timedOut,
          cancelled,
          exitCode: code,
          signal: exitSignal,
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
      };

      const terminateAndEnsureSettle = (reason) => {
        if (reason === "timeout") timedOut = true;
        if (reason === "cancel") cancelled = true;
        killProcessTree(child, startedAt);

        // Guard against any lingering descendant holding stdio pipes open.
        if (!settleGraceTimer) {
          settleGraceTimer = setTimeout(() => {
            try {
              child.stdin?.destroy();
              child.stdout?.destroy();
              child.stderr?.destroy();
            } catch {
              // Ignore stream destroy errors.
            }
            finish(child.exitCode, child.signalCode);
          }, LIMITS.KILL_SETTLE_GRACE_MS);
          settleGraceTimer.unref?.();
        }
      };

      const timer = setTimeout(() => {
        terminateAndEnsureSettle("timeout");
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        terminateAndEnsureSettle("cancel");
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout.on("data", (chunk) => {
        const text = stdoutDecoder.write(chunk);
        let offset = 0;
        while (offset < text.length) {
          const nlIdx = text.indexOf("\n", offset);
          if (nlIdx === -1) {
            if (!skippingOversizedLine) {
              stdoutBuf += text.slice(offset);
              if (Buffer.byteLength(stdoutBuf, "utf8") > LIMITS.MAX_JSONL_LINE_BYTES) {
                stdoutBuf = "";
                skippingOversizedLine = true;
                appendErrorBounded(
                  acc,
                  "Skipped oversized Codex stdout line exceeding 2 MiB limit."
                );
              }
            }
            break;
          }
          const segment = text.slice(offset, nlIdx);
          offset = nlIdx + 1;
          if (skippingOversizedLine) {
            skippingOversizedLine = false;
            continue;
          }
          const fullLine = stdoutBuf + segment;
          stdoutBuf = "";
          if (Buffer.byteLength(fullLine, "utf8") > LIMITS.MAX_JSONL_LINE_BYTES) {
            appendErrorBounded(
              acc,
              "Skipped oversized Codex stdout line exceeding 2 MiB limit."
            );
            continue;
          }
          consumeJsonlLine(acc, fullLine);
        }
      });

      child.stderr.on("data", (chunk) => {
        if (stderrText.length < LIMITS.MAX_STDERR_BYTES) {
          stderrText += stderrDecoder.write(chunk);
          if (stderrText.length > LIMITS.MAX_STDERR_BYTES) {
            stderrText = `${stderrText.slice(0, LIMITS.MAX_STDERR_BYTES)}\n...[stderr truncated]`;
          }
        }
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (settleGraceTimer) clearTimeout(settleGraceTimer);
        if (signal) signal.removeEventListener("abort", onAbort);
        activeChildren.delete(child);
        reject(err);
      });

      child.on("close", (code, exitSignal) => {
        finish(code, exitSignal);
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

export async function runCodexPlain({
  args,
  cwd,
  timeoutSec = 30,
  binaryOverride = null,
  signal = null,
}) {
  const startedAt = Date.now();
  const timeoutMs = clampTimeoutMs(timeoutSec);
  const workingDir = validateWorkingDirectory(cwd);
  const binary = binaryOverride || resolveCodexBinary();

  if (signal?.aborted) {
    return {
      ok: false,
      timedOut: false,
      cancelled: true,
      exitCode: null,
      durationMs: 0,
      stdout: "",
      stderr: "Cancelled.",
      binary,
    };
  }

  return await new Promise((resolve, reject) => {
    const child = spawnCodexProcess(binary, args, { cwd: workingDir });
    child._bridgeStartedAt = startedAt;
    child.once("exit", () => {
      child._bridgeExitedAt = Date.now();
    });
    activeChildren.add(child);

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let settleGraceTimer = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleGraceTimer) clearTimeout(settleGraceTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      activeChildren.delete(child);
      resolve({
        ok: !timedOut && !cancelled && code === 0,
        timedOut,
        cancelled,
        exitCode: code,
        durationMs: Date.now() - startedAt,
        stdout: stripAnsi(stdout).trim(),
        stderr: stripAnsi(stderr).trim(),
        binary,
      });
    };

    const terminate = (reason) => {
      if (reason === "timeout") timedOut = true;
      if (reason === "cancel") cancelled = true;
      killProcessTree(child, startedAt);
      if (!settleGraceTimer) {
        settleGraceTimer = setTimeout(() => {
          try {
            child.stdin?.destroy();
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // Ignore.
          }
          finish(child.exitCode);
        }, LIMITS.KILL_SETTLE_GRACE_MS);
        settleGraceTimer.unref?.();
      }
    };

    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    timer.unref?.();

    const onAbort = () => terminate("cancel");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      if (stdout.length < LIMITS.MAX_STDERR_BYTES) stdout += d;
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < LIMITS.MAX_STDERR_BYTES) stderr += d;
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleGraceTimer) clearTimeout(settleGraceTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      activeChildren.delete(child);
      reject(err);
    });

    child.on("close", (code) => finish(code));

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
  const status = result.ok
    ? "ok"
    : result.cancelled
      ? "cancelled"
      : result.timedOut
        ? "timeout"
        : "error";
  lines.push(`status: ${status}`);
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

  if (result.cancelled) {
    sections.push("### Status\nRequest was cancelled by the MCP client.");
  } else if (result.timedOut) {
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
