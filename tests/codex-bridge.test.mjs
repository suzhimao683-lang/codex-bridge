import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BoundedSemaphore,
  createBridgeController,
  SERVER_INFO,
  TOOLS,
} from "../server/codex-mcp-bridge.mjs";
import {
  buildAskArgs,
  buildGitReviewArgs,
  buildReplyArgs,
  consumeJsonlLine,
  createJsonlAccumulator,
  LIMITS,
  readFileBoundedUtf8,
  resolveCodexBinary,
  resolveFromPathPure,
  runCodexJsonl,
  validateSafeFlagValue,
  validateThreadId,
} from "../server/codex-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(REPO_ROOT, "server", "codex-mcp-bridge.mjs");

test("P1 #1: rejects .cmd/.bat shell wrappers in CODEX_BIN on Windows", () => {
  if (process.platform !== "win32") return;
  const prev = process.env.CODEX_BIN;
  try {
    process.env.CODEX_BIN = "C:\\Users\\demo\\codex.cmd";
    assert.throws(
      () => resolveCodexBinary({ forceRefresh: true }),
      /Refusing to execute shell wrapper/
    );
    process.env.CODEX_BIN = "C:\\Users\\demo\\codex.bat";
    assert.throws(
      () => resolveCodexBinary({ forceRefresh: true }),
      /Refusing to execute shell wrapper/
    );
  } finally {
    if (prev === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = prev;
  }
});

test("P1 #1 + P2 #3: pure PATH resolver handles Unicode paths and flags .cmd wrappers without spawning where.exe", () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "codex-测试路径-"));
  const dirCmdOnly = path.join(tmpBase, "cmd_only");
  const dirExe = path.join(tmpBase, "with_exe");
  fs.mkdirSync(dirCmdOnly, { recursive: true });
  fs.mkdirSync(dirExe, { recursive: true });
  fs.writeFileSync(path.join(dirCmdOnly, "codex.cmd"), "@echo off\n");
  fs.writeFileSync(path.join(dirExe, "codex.exe"), "");

  try {
    const blocked = resolveFromPathPure(dirCmdOnly, "win32");
    assert.equal(blocked.command, undefined);
    assert.ok(blocked.blockedWrapper.endsWith("codex.cmd"));

    const found = resolveFromPathPure(`${dirCmdOnly};${dirExe}`, "win32");
    assert.equal(found.via, "path-exe");
    assert.equal(found.command, path.join(dirExe, "codex.exe"));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("P1 #3: buildGitReviewArgs explicitly enforces read-only sandbox at CLI and config level", () => {
  const args = buildGitReviewArgs({ uncommitted: true }, "out.txt");
  assert.deepEqual(args.slice(0, 9), [
    "exec",
    "-s",
    "read-only",
    "review",
    "--json",
    "-c",
    'approval_policy="never"',
    "-c",
    'sandbox_mode="read-only"',
  ]);
  assert.ok(args.includes("--uncommitted"));

  // Rejects option injection in base / commit / title / model
  assert.throws(() => buildGitReviewArgs({ base: "--dangerously-bypass-approvals-and-sandbox" }));
  assert.throws(() => buildGitReviewArgs({ commit: "-rf" }));
  assert.throws(() => buildAskArgs({ model: "--evil" }));
});

test("P2 #4: strict thread_id validation blocks option injection", () => {
  const validUuid = "01a2bcd8-e2a7-79b0-84e3-eb83dae651e4";
  assert.equal(validateThreadId(validUuid), validUuid);
  assert.equal(validateThreadId("--last"), "--last");
  assert.equal(validateThreadId("last"), "--last");

  assert.throws(() => validateThreadId("--dangerously-bypass-approvals-and-sandbox"));
  assert.throws(() => validateThreadId("-m"));
  assert.throws(() => validateThreadId("not-a-uuid"));
  assert.throws(() => validateThreadId("01a2bcd8-e2a7-79b0-84e3-eb83dae651e4 --extra"));
  assert.throws(() => validateSafeFlagValue("abc\ndef", "model"));

  const replyArgs = buildReplyArgs({ thread_id: validUuid }, "out.txt");
  assert.equal(replyArgs[replyArgs.length - 2], validUuid);
  assert.equal(replyArgs[replyArgs.length - 1], "-");
});

test("P2 #5: JSONL accumulator bounds memory for messages, commands, files, and errors", () => {
  const acc = createJsonlAccumulator();
  const huge = "x".repeat(LIMITS.MAX_AGENT_MESSAGE_CHARS + 5000);
  consumeJsonlLine(
    acc,
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: huge } })
  );
  assert.equal(acc.agentMessageTruncated, true);
  assert.ok(acc.agentMessages[0].includes("[output truncated]"));

  for (let i = 0; i < LIMITS.MAX_COMMANDS_RECORDED + 25; i++) {
    consumeJsonlLine(
      acc,
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", command: `cmd ${i}`, exit_code: 0 },
      })
    );
  }
  assert.equal(acc.commandsRun.length, LIMITS.MAX_COMMANDS_RECORDED);

  for (let i = 0; i < LIMITS.MAX_ERRORS_RECORDED + 10; i++) {
    consumeJsonlLine(acc, JSON.stringify({ type: "error", message: `err ${i}` }));
  }
  assert.equal(acc.errors.length, LIMITS.MAX_ERRORS_RECORDED);
});

test("P1 #2 + P2 #1: AbortSignal cancels running process tree cleanly (including spawned grandchildren)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tree-"));
  const childPidFile = path.join(tmpDir, "grandchild.pid");
  const sleeperScript = path.join(tmpDir, "sleeper.mjs");
  fs.writeFileSync(
    sleeperScript,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(gc.pid));
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "11111111-2222-3333-4444-555555555555" }) + "\\n");
setInterval(() => {}, 1000);
`
  );

  try {
    const controller = new AbortController();
    const runPromise = runCodexJsonl({
      args: [],
      cwd: tmpDir,
      timeoutSec: 30,
      signal: controller.signal,
      binaryOverride: { command: process.execPath, prefixArgs: [sleeperScript] },
    });

    // Wait until grandchild PID file is written
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(childPidFile), "Grandchild should have started");
    const gcPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);

    controller.abort("Client cancelled");
    const res = await runPromise;
    assert.equal(res.cancelled, true);
    assert.equal(res.ok, false);
    assert.equal(res.threadId, "11111111-2222-3333-4444-555555555555");

    // Verify grandchild process is actually dead
    await new Promise((r) => setTimeout(r, 250));
    let gcAlive = true;
    try {
      process.kill(gcPid, 0);
    } catch {
      gcAlive = false;
    }
    assert.equal(gcAlive, false, `Grandchild PID ${gcPid} should be terminated with tree`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("P2 #1 + P2 #5: notifications/cancelled aborts in-flight request, suppresses response, and semaphore bounds concurrency", async () => {
  const sent = [];
  let releaseMock;
  let abortedObserved = false;

  const mockRunner = {
    resolveCodexBinary: () => ({ command: "mock", prefixArgs: [], via: "mock" }),
    runCodexPlain: async () => ({ ok: true, exitCode: 0, stdout: "ok", stderr: "" }),
    runCodexJsonl: async ({ signal }) => {
      return await new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          abortedObserved = true;
          resolve({
            ok: false,
            timedOut: false,
            cancelled: true,
            exitCode: null,
            durationMs: 5,
            threadId: null,
            message: "",
            commandsRun: [],
            filesChanged: [],
            usage: null,
            errors: [],
            stderr: "",
          });
        });
        releaseMock = () =>
          resolve({
            ok: true,
            timedOut: false,
            cancelled: false,
            exitCode: 0,
            durationMs: 5,
            threadId: "11111111-2222-3333-4444-555555555555",
            message: "done",
            commandsRun: [],
            filesChanged: [],
            usage: null,
            errors: [],
            stderr: "",
          });
      });
    },
  };

  const bridge = createBridgeController({
    writeLine: (line) => sent.push(JSON.parse(line)),
    runner: mockRunner,
    maxConcurrency: 1,
    maxQueued: 1,
  });

  // Start request 1 (occupies active slot)
  const p1 = bridge.handleMessage({
    jsonrpc: "2.0",
    id: 101,
    method: "tools/call",
    params: { name: "codex_ask", arguments: { prompt: "first" } },
  });
  // Start request 2 (occupies 1 queue slot)
  const p2 = bridge.handleMessage({
    jsonrpc: "2.0",
    id: 102,
    method: "tools/call",
    params: { name: "codex_ask", arguments: { prompt: "second" } },
  });
  // Start request 3 (exceeds concurrency + queue => immediate overload error)
  await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 103,
    method: "tools/call",
    params: { name: "codex_ask", arguments: { prompt: "third" } },
  });

  const resp3 = sent.find((m) => m.id === 103);
  assert.ok(resp3?.result?.isError);
  assert.match(resp3.result.content[0].text, /overloaded/i);

  // Cancel queued request 102 and active request 101
  await bridge.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 102, reason: "user cancelled queued" },
  });
  await bridge.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 101, reason: "user cancelled active" },
  });

  await Promise.all([p1, p2]);
  assert.equal(abortedObserved, true);
  // Cancelled requests must NOT emit responses
  assert.equal(sent.find((m) => m.id === 101), undefined);
  assert.equal(sent.find((m) => m.id === 102), undefined);

  // Sanity check semaphore drained cleanly
  const sem = new BoundedSemaphore(1, 1);
  await sem.acquire();
  sem.release();
  assert.equal(sem.active, 0);
});

test("P2 #2 + P2 #5: real stdio MCP server handles initialize, tools/list, oversized frame, and clean EOF drain", async () => {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));

  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    }) + "\n"
  );
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
  );
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"
  );
  // Send an oversized frame (>4 MiB) and confirm server rejects it cleanly and recovers for id=3
  child.stdin.write("x".repeat(4 * 1024 * 1024 + 64) + "\n");
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }) + "\n"
  );
  // Immediately close stdin to verify clean flush without premature process.exit truncation
  child.stdin.end();

  const exitCode = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0);
  assert.equal(stderr, "");

  const messages = stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(messages.length, 4);
  assert.equal(messages[0].id, 1);
  assert.equal(messages[0].result.protocolVersion, "2025-11-25");
  assert.equal(messages[0].result.serverInfo.version, SERVER_INFO.version);
  assert.equal(messages[1].id, 2);
  assert.equal(messages[1].result.tools.length, TOOLS.length);
  assert.equal(messages[2].id, null);
  assert.equal(messages[2].error.code, -32600);
  assert.equal(messages[3].id, 3);
  assert.deepEqual(messages[3].result, {});
});

test("Round-2 P1: kills orphaned grandchild even when direct parent exits early while grandchild holds stdout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-orphan-"));
  const gcPidFile = path.join(tmpDir, "orphan.pid");
  const parentScript = path.join(tmpDir, "early-exit-parent.mjs");
  // Parent spawns grandchild that inherits stdout and keeps it open, then parent exits immediately!
  fs.writeFileSync(
    parentScript,
    `import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: ["ignore", "inherit", "ignore"],
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid));
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "22222222-3333-4444-5555-666666666666" }) + "\\n");
process.exit(0);
`
  );

  try {
    const controller = new AbortController();
    const runPromise = runCodexJsonl({
      args: [],
      cwd: tmpDir,
      timeoutSec: 30,
      signal: controller.signal,
      binaryOverride: { command: process.execPath, prefixArgs: [parentScript] },
    });

    const deadline = Date.now() + 5000;
    while (!fs.existsSync(gcPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(gcPidFile), "Grandchild PID file should exist");
    const gcPid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0);

    // Give parent time to fully exit while grandchild keeps stdout open
    await new Promise((r) => setTimeout(r, 250));
    controller.abort("Cancel after parent exited");
    const res = await runPromise;
    assert.equal(res.cancelled, true);

    await new Promise((r) => setTimeout(r, 300));
    let gcAlive = true;
    try {
      process.kill(gcPid, 0);
    } catch {
      gcAlive = false;
    }
    assert.equal(gcAlive, false, `Orphaned grandchild PID ${gcPid} should be killed even after parent exited`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round-2 P2: numeric id 1 and string id '1' are strictly isolated for cancellation and duplicate ids are rejected", async () => {
  const sent = [];
  const pending = [];
  const bridge = createBridgeController({
    writeLine: (line) => sent.push(JSON.parse(line)),
    runner: {
      resolveCodexBinary: () => ({ command: "mock", prefixArgs: [], via: "mock" }),
      runCodexPlain: async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "" }),
      runCodexJsonl: ({ signal, prompt }) =>
        new Promise((resolve) => pending.push({ signal, prompt, resolve })),
    },
    maxConcurrency: 4,
    maxQueued: 4,
  });

  const pNum = bridge.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "codex_ask", arguments: { prompt: "num-1" } },
  });
  const pStr = bridge.handleMessage({
    jsonrpc: "2.0",
    id: "1",
    method: "tools/call",
    params: { name: "codex_ask", arguments: { prompt: "str-1" } },
  });

  // Duplicate active numeric id 1 must be rejected cleanly
  await bridge.handleMessage({
    jsonrpc: "2.0",
    id: 1,
    method: "ping",
  });
  assert.equal(sent.some((m) => m.id === 1 && m.error?.code === -32600), true);

  // Cancel ONLY numeric 1; string "1" must remain NOT aborted!
  await bridge.handleMessage({
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 1 },
  });

  const numTask = pending.find((p) => p.prompt === "num-1");
  const strTask = pending.find((p) => p.prompt === "str-1");
  assert.equal(numTask.signal.aborted, true);
  assert.equal(strTask.signal.aborted, false);

  pending.forEach((p) =>
    p.resolve({
      ok: !p.signal.aborted,
      timedOut: false,
      cancelled: p.signal.aborted,
      exitCode: 0,
      durationMs: 1,
      threadId: null,
      message: p.prompt,
      commandsRun: [],
      filesChanged: [],
      usage: null,
      errors: [],
      stderr: "",
    })
  );
  await Promise.all([pNum, pStr]);

  // Only string "1" should receive a tool result response; numeric 1 was cancelled
  assert.equal(sent.filter((m) => m.id === "1" && m.result).length, 1);
  assert.equal(sent.filter((m) => m.id === 1 && m.result).length, 0);
});

test("Round-2 P2: bounded file read caps oversized output files and stdio rejects oversized batches", async () => {
  const tmpFile = path.join(os.tmpdir(), `codex-big-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, "A".repeat(1024), "utf8");
  try {
    const partial = readFileBoundedUtf8(tmpFile, 128);
    assert.ok(partial.startsWith("A".repeat(128)));
    assert.ok(partial.includes("[output truncated]"));
  } finally {
    fs.unlinkSync(tmpFile);
  }

  // Test oversized JSON-RPC batch rejection (>32 items)
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: REPO_ROOT,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => (stdout += d));
  const bigBatch = Array.from({ length: 40 }, (_, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: "ping",
  }));
  child.stdin.write(JSON.stringify(bigBatch) + "\n");
  child.stdin.end();
  const code = await new Promise((r) => child.on("close", r));
  assert.equal(code, 0);
  const resp = JSON.parse(stdout.trim());
  assert.equal(resp.error.code, -32600);
  assert.match(resp.error.message, /batch size/i);
});

test("Round-3 P2: turn.failed is never masked as ok=true even after metadata budget is exhausted", async () => {
  const code = `
    console.log(JSON.stringify({
      type: "item.completed",
      item: {
        type: "file_change",
        changes: Array.from({ length: 140 }, (_, i) => ({
          kind: "modified",
          path: "x".repeat(500) + i
        }))
      }
    }));
    console.log(JSON.stringify({
      type: "turn.failed",
      error: { message: "quota exceeded" }
    }));
  `;
  const res = await runCodexJsonl({
    binaryOverride: { command: process.execPath, prefixArgs: [] },
    args: ["-e", code],
    timeoutSec: 15,
  });
  assert.equal(res.exitCode, 0);
  assert.equal(res.ok, false, "Failed turn must report ok=false even when exitCode=0 and metadata budget is full");
  assert.ok(res.errors.includes("quota exceeded"));
});

test("Round-3 P1: orphan cleanup is fail-closed and never touches unrelated live processes", async () => {
  if (process.platform !== "win32") return;
  // Spawn an unrelated bystander process and verify a synthetic exited child
  // with missing/stale lifetime window NEVER affects the bystander.
  const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  try {
    assert.ok(bystander.pid > 0);
    const { killProcessTree } = await import("../server/codex-runner.mjs");
    // Synthetic exited child with a past exit window prior to bystander creation
    const past = Date.now() - 60000;
    killProcessTree({ pid: process.pid, exitCode: 0, _bridgeStartedAt: past - 1000, _bridgeExitedAt: past });
    // Bystander must still be alive!
    let alive = true;
    try {
      process.kill(bystander.pid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, true, "Unrelated bystander process created outside exited parent window must not be terminated");
  } finally {
    try {
      bystander.kill("SIGKILL");
    } catch {
      // Ignore.
    }
  }
});

test("codex_health reports the resolved binary, version, and summary/full doctor output", async () => {
  const sent = [];
  const plainCalls = [];
  const bridge = createBridgeController({
    writeLine: (line) => sent.push(JSON.parse(line)),
    runner: {
      resolveCodexBinary: ({ forceRefresh }) => {
        assert.equal(forceRefresh, true);
        return { command: "/mock/codex", prefixArgs: [], via: "mock" };
      },
      runCodexPlain: async ({ args, timeoutSec, signal }) => {
        plainCalls.push({ args, timeoutSec });
        assert.ok(signal instanceof AbortSignal);
        if (args[0] === "--version") {
          return {
            ok: true,
            exitCode: 0,
            stdout: "codex-cli 0.0.0-test",
            stderr: "",
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: args.includes("--summary")
            ? "doctor summary: ok"
            : "doctor full report: ok",
          stderr: "",
        };
      },
      runCodexJsonl: async () => {
        throw new Error("codex_health must not start a Codex session");
      },
    },
  });

  await bridge.handleMessage({
    jsonrpc: "2.0",
    id: "health-summary",
    method: "tools/call",
    params: { name: "codex_health", arguments: {} },
  });
  await bridge.handleMessage({
    jsonrpc: "2.0",
    id: "health-full",
    method: "tools/call",
    params: { name: "codex_health", arguments: { full: true } },
  });

  assert.deepEqual(plainCalls, [
    { args: ["--version"], timeoutSec: 15 },
    { args: ["doctor", "--summary"], timeoutSec: 30 },
    { args: ["--version"], timeoutSec: 15 },
    { args: ["doctor"], timeoutSec: 30 },
  ]);

  const summary = sent.find((message) => message.id === "health-summary");
  assert.equal(summary.result.isError, false);
  assert.match(summary.result.content[0].text, /\[codex_bridge:health\]/);
  assert.match(summary.result.content[0].text, /binary: \/mock\/codex/);
  assert.match(summary.result.content[0].text, /resolved_via: mock/);
  assert.match(summary.result.content[0].text, /version: codex-cli 0\.0\.0-test/);
  assert.match(summary.result.content[0].text, /doctor_exit_code: 0/);
  assert.match(summary.result.content[0].text, /doctor summary: ok/);

  const full = sent.find((message) => message.id === "health-full");
  assert.equal(full.result.isError, false);
  assert.match(full.result.content[0].text, /doctor full report: ok/);
});
