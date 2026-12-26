import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { AGENT_SUPERVISOR, buildProviderCommand, consumeBoundedLines, createAgentManager as createRuntimeAgentManager, defaultGroupMembers, escalateTree, hardenWindowsLaunchDirectory, LAUNCH_AUTHORIZED_CONTROL, LAUNCH_WRAPPER_SOURCE, processGroupAlive, terminateTree } from "./agent-manager.mjs";
import { claudeAdapter } from "./execution-adapters/claude.mjs";
import { codexAdapter } from "./execution-adapters/codex.mjs";
const normalizeClaude = (raw) => claudeAdapter.normalize(raw);
const normalizeCodex = (raw) => codexAdapter.normalize(raw);
import { streamingTextAfterRuntimeEvent } from "../src/recovery-policy.js";
import { createOutrightDatabase } from "./database.mjs";
import { RESOURCE_BUDGETS } from "./resource-budgets.mjs";

const conversation = { worktreePath: "/tmp/project", providerSessionId: null };
const fakeLaunchDirectory = mkdtempSync(path.join(os.tmpdir(), "outright-agent-test-"));
// A per-process token keeps one interrupted run's launchd label and private
// environment directory from wedging every later run of these fixtures.
const WRAPPER_OWNERSHIP_TOKEN = randomUUID();
const platformSupervisor = AGENT_SUPERVISOR;
// These manager fixtures exercise launch and shutdown ownership. Provider
// discovery has its own OS-visible tests; spawning two unrelated CLI probes
// for every fake manager makes shutdown timing depend on CI host process load.
const createAgentManager = (options) => createRuntimeAgentManager({
  ...options,
  providerDiscoveryFactory: () => ({
    list: () => [],
    refresh: async () => [],
    available: async () => false,
    close: async () => {},
  }),
});
// Direct wrapper probes are trusted leaf-only fixtures, never production
// launches. Production requires the platform supervisor's owned boundary.
process.env.OUTRIGHT_TEST_DIRECT_WRAPPER = "1";
const wrapperArgs = (handshakePath, ...providerArgs) => [
  "-e", LAUNCH_WRAPPER_SOURCE, handshakePath, WRAPPER_OWNERSHIP_TOKEN,
  process.platform === "darwin" ? `com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}` : "-",
  ...(["darwin", "win32"].includes(process.platform) ? [platformSupervisor] : []),
  ...(process.platform === "darwin" ? [`com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}`] : []),
  ...providerArgs,
];
test.after(() => rmSync(fakeLaunchDirectory, { recursive: true, force: true }));

test("macOS capability verification yields the event loop and cleans a failed owner", { skip: process.platform !== "darwin" }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-async-supervisor-"));
  const executable = path.join(directory, "supervisor");
  const cleanupLog = path.join(directory, "terminated");
  const original = process.env.OUTRIGHT_AGENT_SUPERVISOR_PATH;
  try {
    writeFileSync(executable, `#!/bin/sh\nif [ "$1" = "--self-test" ]; then sleep 0.25; if [ -f "${directory}/fail" ]; then exit 1; fi; echo supported; exit 0; fi\nif [ "$1" = "--terminate" ]; then echo "$2" > "${cleanupLog}"; fi\n`);
    chmodSync(executable, 0o700);
    process.env.OUTRIGHT_AGENT_SUPERVISOR_PATH = executable;
    const { defaultLaunchCommand: launch } = await import(`./agent-manager.mjs?async-probe=${Date.now()}`);
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 20);
    const command = { executable: process.execPath, args: ["-e", ""], display: "test" };
    try {
      const prepared = await launch(command, { id: "async-success" }, directory);
      assert.equal(prepared.ownsDescendants, true);
      assert.ok(ticks >= 5, `Capability check blocked the event loop; timer ticks: ${ticks}`);
      writeFileSync(path.join(directory, "fail"), "1");
      await assert.rejects(launch(command, { id: "async-fail" }, directory), /kernel ownership contract/);
      assert.match(readFileSync(cleanupLog, "utf8"), /^com\.21n\.outright\./);
    } finally { clearInterval(ticker); }
  } finally {
    if (original === undefined) delete process.env.OUTRIGHT_AGENT_SUPERVISOR_PATH;
    else process.env.OUTRIGHT_AGENT_SUPERVISOR_PATH = original;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a pending capability check cannot launch after trust revocation, target change or stop", async () => {
  for (const cancel of ["revoke", "target", "stop"]) {
    const database = fakeDatabase();
    const run = database.createRun(codexRun(`capability-${cancel}`));
    let trusted = true;
    let spawned = 0;
    let release;
    const capability = new Promise((resolve) => { release = resolve; });
    const manager = createAgentManager({ database, publish: () => {},
      validateConversation: async () => () => { if (!trusted) throw new Error("Project trust was revoked"); },
      launchCommand: () => capability,
      spawnProcess: () => { spawned += 1; return fakeChild(); },
    });
    const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (cancel === "revoke") trusted = false;
    else if (cancel === "target") database.updateConversation("conv-1", { worktreePath: "/tmp/elsewhere" });
    else await manager.stop(run.id);
    release({ executable: process.execPath, args: [], display: "test", handshakePath: "", ownsDescendants: true });
    await scheduled;
    assert.equal(spawned, 0, `A ${cancel} during the capability probe still spawned a provider`);
    assert.equal(database.getRun(run.id).status, cancel === "stop" ? "stopped" : "failed");
    await manager.shutdown();
  }
});

test("shutdown waits for an already stopped run's capability cleanup", async () => {
  const database = fakeDatabase();
  const run = database.createRun(codexRun("shutdown-capability"));
  let release;
  const capability = new Promise((resolve) => { release = resolve; });
  let spawned = 0;
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => capability,
    spawnProcess: () => { spawned += 1; return fakeChild(); },
  });
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  await new Promise((resolve) => setImmediate(resolve));
  await manager.stop(run.id);
  let settled = false;
  const shutdown = manager.shutdown().then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "stop released the active slot while the launch verifier still owned cleanup");
  release({ executable: process.execPath, args: [], display: "test", handshakePath: "", ownsDescendants: true });
  await Promise.all([scheduled, shutdown]);
  assert.equal(spawned, 0);
  assert.equal(database.getRun(run.id).status, "stopped");
});

test("a rejected queued cancellation remains retryable after maintenance", async () => {
  const database = fakeDatabase();
  database.canLaunchRun = () => false;
  const run = database.createRun({ ...codexRun("maintenance-queued"), status: "queued" });
  const manager = createAgentManager({ database, publish: () => {} });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  const finishRun = database.finishRun;
  database.finishRun = () => { throw Object.assign(new Error("Archive maintenance is running"), { statusCode: 503 }); };
  await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503);
  assert.equal(database.getRun(run.id).status, "queued");
  database.finishRun = finishRun;
  assert.equal(await manager.stop(run.id), true);
  assert.equal(database.getRun(run.id).status, "stopped");
  await manager.shutdown();
});

test("audit quota refusal defers an authorized queued run before spawning", async () => {
  const database = fakeDatabase();
  const run = database.createRun({ ...codexRun("audit-quota"), status: "queued" });
  let spawned = 0;
  database.auditAdmission = () => { throw Object.assign(new Error("Retained history is full"), { statusCode: 507 }); };
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "test" }),
    spawnProcess: () => { spawned += 1; return fakeChild(); },
  });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    assert.equal(spawned, 0);
    assert.equal(database.getRun(run.id).status, "queued");
    assert.equal(await manager.stop(run.id), true);
    assert.equal(database.getRun(run.id).status, "stopped");
  } finally { await manager.shutdown(); }
});

test("a queued, recovered or resumed run waits while its worktree's setup or teardown holds it, then launches", async () => {
  const database = fakeDatabase();
  const run = database.createRun({ ...codexRun("held-by-setup"), status: "queued" });
  const children = [];
  let held = true;
  const manager = createAgentManager({ database, publish: () => {},
    worktreeHeld: (worktreePath) => held && worktreePath === "/tmp/project",
    validateConversation: async () => () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    // schedule() is how submission, recovery retry and resume all launch.
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    assert.equal(children.length, 0, "a run launched into a worktree that setup holds");
    assert.equal(database.getRun(run.id).status, "queued");
    // Setup admission sees the waiting run.
    assert.equal(manager.hasWorktreeWork(["/tmp/project"]), true);
    assert.equal(manager.hasWorktreeWork(["/tmp/other"]), false);
    held = false;
    manager.resumeQueued();
    const deadline = Date.now() + 1500;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 1, "the run did not launch when the hold ended");
    assert.equal(manager.hasWorktreeWork(["/tmp/project"]), true, "a running run is worktree work");
    children[0].emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, "completed");
    assert.equal(manager.hasWorktreeWork(["/tmp/project"]), false);
  } finally { await manager.shutdown(); }
});

test("transient admission audit faults keep runs queued and revalidate before sibling launch", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  database.capacity = () => ({ diskUsageStatus: "measured", availableForNewWorkBytes: 1024 * 1024 });
  const first = database.createRun({ ...codexRun("audit-fault-first"), status: "queued" });
  const second = database.createRun({ ...codexRun("audit-fault-second"), status: "queued" });
  const originalAudit = database.auditAdmission;
  const admitted = [];
  const children = [];
  let validations = 0;
  let faults = ["SQLITE_BUSY", "SQLITE_IOERR_WRITE"];
  database.auditAdmission = (action, details) => {
    if (faults.length) throw Object.assign(new Error("transient audit write"), { code: faults.shift() });
    originalAudit(action, details);
    admitted.push(details.target);
  };
  const manager = createAgentManager({ database, publish: () => {},
    validateConversation: async () => { validations += 1; return () => {}; },
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: second });
    assert.equal(children.length, 0, "audit failure crossed the provider launch boundary");
    assert.equal(database.getRun(first.id).status, "queued");
    assert.equal(database.finishes.length, 0, "a transient pre-effect fault terminalized the queued run");
    const deadline = Date.now() + 1500;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 1, "bounded retry did not resume admission");
    assert.deepEqual(admitted, [first.id], "a provider launched without its required admission audit");
    assert.ok(validations >= 3, "the retried launch skipped authorization validation");
    children[0].emit("close", 0, null);
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "the waiting sibling did not receive the released slot");
    assert.deepEqual(admitted, [first.id, second.id]);
    children[1].emit("close", 0, null);
    assert.equal(database.getRun(first.id).status, "completed");
    assert.equal(database.getRun(second.id).status, "completed");
  } finally { await manager.shutdown(); }
});

test("an audit fault keeps retry ownership even while measured launch capacity is low", async () => {
  const database = fakeDatabase();
  const run = database.createRun({ ...codexRun("audit-low-space"), status: "queued" });
  const audit = database.auditAdmission;
  let room = true;
  let attempts = 0;
  let validations = 0;
  const children = [];
  database.canLaunchRun = () => room;
  database.capacity = () => ({ diskUsageStatus: "measured", availableForNewWorkBytes: room ? 1024 * 1024 : 0 });
  database.auditAdmission = (...args) => {
    attempts += 1;
    if (attempts === 1) {
      room = false;
      throw Object.assign(new Error("busy admission audit"), { code: "SQLITE_BUSY" });
    }
    audit(...args);
  };
  const manager = createAgentManager({ database, publish: () => {},
    validateConversation: async () => { validations += 1; return () => {}; },
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(children.length, 0, "the fault or low capacity launched work without an audit");
    assert.equal(database.getRun(run.id).status, "queued");
    room = true;
    const deadline = Date.now() + 1800;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 1, "low capacity discarded the fault retry owner");
    assert.equal(attempts, 2);
    assert.ok(validations >= 2, "retry skipped authorization validation");
    children[0].emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, "completed");
  } finally { await manager.shutdown(); }
});

test("a sibling admission cannot disarm a faulted queued run's retry", async () => {
  for (const [name, fault] of [
    ["busy", { code: "SQLITE_BUSY" }],
    ["io-error", { code: "SQLITE_IOERR_WRITE" }],
    ["quota", { statusCode: 507 }],
    ["read-only", { code: "SQLITE_READONLY" }],
    ["full", { code: "SQLITE_FULL" }],
    ["no-space", { code: "ENOSPC" }],
  ]) {
    const database = fakeDatabase();
    database.updateConversation("conv-2", { id: "conv-2", worktreePath: "/tmp/other-project" });
    database.getSettings = () => ({ maxConcurrentRuns: 2 });
    database.capacity = () => ({ diskUsageStatus: "measured", availableForNewWorkBytes: 1024 * 1024 });
    const first = database.createRun({ ...codexRun(`faulted-sibling-${name}`), status: "queued" });
    const second = database.createRun({ ...codexRun(`healthy-sibling-${name}`), conversationId: "conv-2", status: "queued" });
    const admitted = [];
    let faulted = false;
    database.auditAdmission = (_, details) => {
      if (details.target === first.id && !faulted) {
        faulted = true;
        throw Object.assign(new Error("storage admission fault"), fault);
      }
      admitted.push(details.target);
    };
    let releaseSibling;
    const siblingReady = new Promise((resolve) => { releaseSibling = resolve; });
    const children = [];
    const manager = createAgentManager({ database, publish: () => {},
      launchCommand: (_, run) => run.id === second.id ? siblingReady : { executable: process.execPath, args: [], display: "fixture" },
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    try {
      const firstSchedule = manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
      const secondSchedule = manager.schedule({ conversation: database.getConversation("conv-2"), run: second });
      await firstSchedule;
      assert.equal(database.getRun(first.id).status, "queued");
      releaseSibling({ executable: process.execPath, args: [], display: "fixture" });
      await secondSchedule;
      assert.ok(admitted.includes(second.id), "the sibling audit did not complete");
      const deadline = Date.now() + 1200;
      while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(children.length, 2, "faulted run stayed queued despite an available slot and retry timer");
      assert.deepEqual([...admitted].sort(), [second.id, first.id].sort(), "a run spawned without its own admission audit");
    } finally {
      children.forEach((child) => child.emit("close", 0, null));
      await manager.shutdown();
    }
  }
});

test("queue read faults retain their retry while a preparing sibling starts", async () => {
  for (const read of ["getSettings", "canLaunchRun"]) {
    for (const [name, fault] of [
      ["busy", { code: "SQLITE_BUSY" }],
      ["io-error", { code: "SQLITE_IOERR_READ" }],
      ["quota", { statusCode: 507 }],
      ["read-only", { code: "SQLITE_READONLY" }],
      ["full", { code: "SQLITE_FULL" }],
      ["no-space", { code: "ENOSPC" }],
    ]) {
      const database = fakeDatabase();
      database.updateConversation("conv-2", { id: "conv-2", worktreePath: "/tmp/other-project" });
      const first = database.createRun({ ...codexRun(`queue-read-${read}-${name}`), status: "queued" });
      const sibling = database.createRun({ ...codexRun(`preparing-${read}-${name}`), conversationId: "conv-2", status: "queued" });
      database.getSettings = () => ({ maxConcurrentRuns: 2 });
      database.canLaunchRun = () => true;
      // A measured low-capacity snapshot must not erase retry ownership for
      // a failed read; the next successful read is the admission authority.
      database.capacity = () => ({ diskUsageStatus: "measured", availableForNewWorkBytes: 1024 });
      const admitted = [];
      database.auditAdmission = (_, details) => { admitted.push(details.target); };
      let releaseSibling;
      let siblingPreparing;
      const preparing = new Promise((resolve) => { siblingPreparing = resolve; });
      const heldLaunch = new Promise((resolve) => { releaseSibling = resolve; });
      const children = [];
      const manager = createAgentManager({ database, publish: () => {},
        launchCommand: (_, run) => {
          if (run.id === sibling.id) { siblingPreparing(); return heldLaunch; }
          return { executable: process.execPath, args: [], display: "fixture" };
        },
        spawnProcess: () => { const child = fakeChild(); children.push(child); return child; },
      });
      try {
        const siblingSchedule = manager.schedule({ conversation: database.getConversation("conv-2"), run: sibling });
        await preparing;
        const original = database[read];
        let faulted = false;
        database[read] = (...args) => {
          if (!faulted) { faulted = true; throw Object.assign(new Error("queue read unavailable"), fault); }
          return original(...args);
        };
        await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
        assert.equal(database.getRun(first.id).status, "queued");
        assert.equal(children.length, 0, "read failure crossed the pre-audit launch boundary");
        releaseSibling({ executable: process.execPath, args: [], display: "fixture" });
        await siblingSchedule;
        assert.ok(admitted.includes(sibling.id), "the sibling audit did not complete");
        const deadline = Date.now() + 1200;
        while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(children.length, 2, `${read}/${name} lost its retry before the sibling exited`);
        assert.deepEqual([...admitted].sort(), [sibling.id, first.id].sort(), "a run spawned without its admission audit");
        assert.equal(database.getRun(first.id).status, "running");
      } finally {
        releaseSibling({ executable: process.execPath, args: [], display: "fixture" });
        children.forEach((child) => child.emit("close", 0, null));
        await manager.shutdown();
      }
    }
  }
});

test("persistent terminal storage refusal frees the process slot but protects its outcome", async () => {
  for (const [name, fault] of [["quota", { statusCode: 507 }], ["read-only", { code: "SQLITE_READONLY" }],
    ["no-space", { code: "ENOSPC" }], ["io-error", { code: "SQLITE_IOERR_WRITE" }], ["busy", { code: "SQLITE_BUSY" }]]) {
    const database = fakeDatabase();
    database.updateConversation("conv-2", { id: "conv-2", worktreePath: "/tmp/other-project" });
    database.getSettings = () => ({ maxConcurrentRuns: 1 });
    const first = database.createRun({ ...codexRun(`terminal-${name}`), status: "queued" });
    const second = database.createRun({ ...codexRun(`sibling-${name}`), status: "queued" });
    const unrelated = database.createRun({ ...codexRun(`unrelated-${name}`), conversationId: "conv-2", status: "queued" });
    const durableFinish = database.finishRun;
    let blocked = true;
    database.finishRun = (...args) => {
      if (args[0] === first.id && blocked) throw Object.assign(new Error("storage unavailable"), fault);
      return durableFinish(...args);
    };
    const children = [];
    const manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    try {
      await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
      await manager.schedule({ conversation: database.getConversation("conv-1"), run: second });
      await manager.schedule({ conversation: database.getConversation("conv-2"), run: unrelated });
      children[0].emit("close", 0, null);
      const pendingDeadline = Date.now() + 1000;
      while ((manager.pendingOutcomeCount() === 0 || children.length < 2) && Date.now() < pendingDeadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(manager.pendingOutcomeCount(), 1, "the exited run lost its pending outcome");
      assert.deepEqual(manager.activeRuns(), [unrelated.id, first.id], "the process slot did not admit unrelated work");
      assert.equal(database.getRun(first.id).status, "running", "a refused terminal commit was falsely reported as durable");
      assert.equal(database.getRun(second.id).status, "queued");
      children[1].emit("close", 0, null);
      blocked = false;
      manager.resumeQueued();
      const deadline = Date.now() + 1800;
      while (children.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(children.length, 3, "the restored store did not release the sibling");
      assert.equal(manager.pendingOutcomeCount(), 0);
      assert.equal(database.getRun(first.id).status, "completed");
      assert.equal(database.finishes.filter((entry) => entry.id === first.id).length, 1);
      children[2].emit("close", 0, null);
    } finally { await manager.shutdown(); }
  }
});

test("persistent terminal failures bound unresolved outcomes and resume after storage recovery", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  const originalFinish = database.finishRun;
  let blocked = true;
  database.finishRun = (...args) => {
    if (blocked) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return originalFinish(...args);
  };
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    for (let index = 0; index < 9; index += 1) {
      const id = `pending-outcome-${index}`;
      const conversationId = `conv-${index + 10}`;
      database.updateConversation(conversationId, { id: conversationId, worktreePath: `/tmp/${conversationId}` });
      const run = database.createRun({ ...codexRun(id), conversationId, status: "queued" });
      await manager.schedule({ conversation: database.getConversation(conversationId), run });
      if (index < 8) children[index].emit("close", 0, null);
    }
    assert.equal(children.length, 8, "unresolved outcomes exceeded their memory budget");
    assert.equal(manager.activeProcessCount(), 0);
    assert.equal(manager.pendingOutcomeCount(), 8);
    blocked = false;
    manager.resumeQueued();
    const deadline = Date.now() + 1500;
    while (children.length < 9 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 9, "recovery did not admit the bounded queued sibling");
    assert.equal(manager.pendingOutcomeCount(), 0);
    children[8].emit("close", 0, null);
    assert.equal(database.finishes.length, 9, "an outcome was duplicated or lost");
  } finally { await manager.shutdown(); }
});

test("a hard-fault maintenance timer cannot delay a new transient queue retry", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  database.updateConversation("conv-2", { id: "conv-2", worktreePath: "/tmp/other-project" });
  const failed = database.createRun({ ...codexRun("hard-timer-owner"), status: "queued" });
  const waiting = database.createRun({ ...codexRun("short-timer-owner"), conversationId: "conv-2", status: "queued" });
  const originalFinish = database.finishRun;
  let hardFinishAttempts = 0;
  database.finishRun = (...args) => {
    if (args[0] === failed.id) {
      hardFinishAttempts += 1;
      throw Object.assign(new Error("read-only store"), { code: "SQLITE_READONLY" });
    }
    return originalFinish(...args);
  };
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: failed });
    children[0].emit("close", 0, null);
    const probeDeadline = Date.now() + 1000;
    while (hardFinishAttempts < 2 && Date.now() < probeDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(hardFinishAttempts >= 2, "the first hard probe did not arm its slow retry");
    const originalRead = database.canLaunchRun ?? (() => true);
    let readFaults = 0;
    database.canLaunchRun = (...args) => {
      if (!readFaults++) throw Object.assign(new Error("busy queue read"), { code: "SQLITE_BUSY" });
      return originalRead(...args);
    };
    await manager.schedule({ conversation: database.getConversation("conv-2"), run: waiting });
    const deadline = Date.now() + 1000;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "the hard-fault timer delayed a transient queue owner");
    assert.equal(manager.pendingOutcomeCount(), 1);
    children[1].emit("close", 0, null);
  } finally {
    database.finishRun = originalFinish;
    manager.resumeQueued();
    await manager.shutdown();
  }
});

test("a recovered hard terminal fault commits one SQLite outcome and audit across reopen", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-hard-finish-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  let database = createOutrightDatabase({ filename });
  let manager;
  try {
    const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
      title: "Hard finish recovery", provider: "codex" });
    const run = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "finish" });
    const durableFinish = database.finishRun;
    let blocked = true;
    database.finishRun = (...args) => {
      if (blocked) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return durableFinish(...args);
    };
    let child;
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { child = fakeChild(); return child; } });
    await manager.schedule({ conversation, run });
    child.emit("close", 0, null);
    assert.equal(manager.activeProcessCount(), 0);
    assert.equal(manager.pendingOutcomeCount(), 1);
    assert.equal(database.getRun(run.id).status, "running", "a failed transaction became a false terminal outcome");
    blocked = false;
    manager.resumeQueued();
    assert.equal(database.getRun(run.id).status, "completed");
    assert.equal(manager.pendingOutcomeCount(), 0);
    await manager.shutdown();
    await database.close();
    database = createOutrightDatabase({ filename });
    assert.equal(database.getRun(run.id).status, "completed");
    assert.equal(database.listAudit(100).filter((row) => row.action === "agent.run.completed" && row.target === run.id).length, 1);
  } finally {
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Stop cannot replace a provider's exit outcome while its terminal write is retrying", async () => {
  for (const fault of [{ code: "SQLITE_BUSY" }, { code: "SQLITE_IOERR_WRITE" }, { statusCode: 507 },
    { code: "SQLITE_READONLY" }, { code: "SQLITE_FULL" }, { code: "ENOSPC" }, { code: "SQLITE_BUSY", exitCode: 7 }]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-post-exit-stop-"));
    const filename = path.join(realpathSync(directory), "outright.db");
    let database = createOutrightDatabase({ filename });
    let manager;
    try {
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
        title: "Post-exit stop", provider: "codex" });
      const run = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "finish" });
      const durableFinish = database.finishRun;
      let blocked = true;
      database.finishRun = (...args) => {
        if (blocked) throw Object.assign(new Error("injected terminal fault"), fault);
        return durableFinish(...args);
      };
      let child;
      manager = createAgentManager({ database, publish: () => {},
        launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
        spawnProcess: () => { child = fakeChild(); return child; } });
      await manager.schedule({ conversation, run });
      const exitCode = fault.exitCode ?? 0;
      const expectedStatus = exitCode === 0 ? "completed" : "failed";
      child.emit("close", exitCode, null);
      await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503,
        `${JSON.stringify(fault)}: Stop claimed a terminal outcome while storage was unavailable`);
      assert.equal(database.getRun(run.id).status, "running");
      assert.equal(manager.activeRuns().includes(run.id), true);
      blocked = false;
      manager.resumeQueued();
      assert.equal(database.getRun(run.id).status, expectedStatus, JSON.stringify(fault));
      assert.equal(database.getRun(run.id).exitCode, exitCode);
      await manager.shutdown();
      await database.close();
      database = createOutrightDatabase({ filename });
      assert.equal(database.getRun(run.id).status, expectedStatus, JSON.stringify(fault));
      assert.equal(database.listAudit(100).filter((row) => row.action === `agent.run.${expectedStatus}` && row.target === run.id).length, 1);
      assert.equal(database.listAudit(100).filter((row) => row.action === "agent.run.stopped" && row.target === run.id).length, 0);
    } finally {
      await manager?.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("shutdown preserves exited provider outcomes across a terminal storage fault and restart", async () => {
  for (const [exitCode, fault] of [[0, "SQLITE_BUSY"], [7, "SQLITE_IOERR_WRITE"], [0, "ENOSPC"]]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-exit-restart-"));
    const filename = path.join(realpathSync(directory), "outright.db");
    let database = createOutrightDatabase({ filename });
    let manager;
    try {
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
        title: "Exit restart", provider: "codex" });
      const run = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "finish" });
      database.finishRun = () => { throw Object.assign(new Error("injected terminal fault"), { code: fault }); };
      let child;
      manager = createAgentManager({ database, publish: () => {},
        launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
        spawnProcess: () => { child = fakeChild(); return child; } });
      await manager.schedule({ conversation, run });
      child.emit("close", exitCode, null);
      assert.equal(database.getRun(run.id).status, "running");
      await manager.shutdown();
      assert.equal(manager.activeProcessCount(), 0, "an exited provider still occupied a process slot");
      assert.equal(manager.pendingOutcomeCount(), 1, "the terminal result lost its bounded retry owner");
      await database.close();
      database = createOutrightDatabase({ filename });
      assert.equal(database.reconcileInterruptedRuns().count, 1);
      assert.equal(database.reconcileInterruptedRuns().count, 0, "reconciliation repeated the terminal audit");
      const expected = exitCode === 0 ? "completed" : "failed";
      const recovered = database.getRun(run.id);
      assert.equal(recovered.status, expected);
      assert.equal(recovered.exitCode, exitCode);
      assert.equal(recovered.recoveryClass, null);
      assert.equal(database.listAudit(100).filter((row) => row.target === run.id && row.action === `agent.run.${expected}`).length, 1);
      assert.equal(database.listAudit(100).filter((row) => row.target === run.id && row.action === "agent.run.stopped").length, 0);
      assert.equal(existsSync(path.join(database.launchDirectory, `${run.id}.outcome.json`)), false);
    } finally {
      await manager?.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("shutdown reports a terminal outcome with neither SQLite nor journal durability", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-exit-no-storage-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  const database = createOutrightDatabase({ filename });
  let manager;
  try {
    const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
      title: "No outcome storage", provider: "codex" });
    const run = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "finish" });
    const durableFinish = database.finishRun;
    database.savePendingRunOutcome = () => { throw Object.assign(new Error("journal full"), { code: "ENOSPC" }); };
    database.finishRun = () => { throw Object.assign(new Error("SQLite busy"), { code: "SQLITE_BUSY" }); };
    let child;
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { child = fakeChild(); return child; } });
    await manager.schedule({ conversation, run });
    child.emit("close", 0, null);
    await assert.rejects(manager.shutdown(), /Run outcome could not be made durable before shutdown/);
    assert.equal(database.getRun(run.id).status, "running");
    assert.equal(manager.activeRuns().includes(run.id), true);
    // A later storage recovery must still have an owner even after shutdown
    // rejected. Resume explicitly to avoid timing the backoff in this test.
    database.finishRun = durableFinish;
    manager.resumeQueued();
    assert.equal(database.getRun(run.id).status, "completed");
    await manager.shutdown();
  } finally {
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("pre-spawn failure and final assistant tail survive a faulted terminal commit and restart", async () => {
  for (const scenario of ["pre-spawn", "assistant-tail"]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-exit-evidence-"));
    const filename = path.join(realpathSync(directory), "outright.db");
    let database = createOutrightDatabase({ filename });
    let manager;
    try {
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
        title: scenario, provider: "claude" });
      const run = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: scenario });
      database.finishRun = () => { throw Object.assign(new Error("SQLite busy"), { code: "SQLITE_BUSY" }); };
      let child;
      manager = createAgentManager({ database, publish: () => {},
        validateConversation: scenario === "pre-spawn" ? async () => { throw new Error("Trust revoked before spawn"); } : undefined,
        launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
        spawnProcess: () => { child = fakeChild(); return child; } });
      await manager.schedule({ conversation, run });
      if (scenario === "assistant-tail") {
        child.stdout.write(`${JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "uncommitted final tail" } } })}\n`);
        child.emit("close", 0, null);
      } else assert.equal(child, undefined, "a rejected pre-spawn run launched a process");
      assert.equal(database.getRun(run.id).status, scenario === "pre-spawn" ? "queued" : "running");
      await manager.shutdown();
      await database.close();
      database = createOutrightDatabase({ filename });
      assert.equal(database.reconcileInterruptedRuns().count, 1);
      const recovered = database.getRun(run.id);
      const expected = scenario === "pre-spawn" ? "failed" : "completed";
      assert.equal(recovered.status, expected);
      assert.equal(recovered.transcriptOmitted, 0);
      assert.equal(database.listAudit(100).filter((entry) => entry.target === run.id && entry.action === `agent.run.${expected}`).length, 1);
      assert.equal(database.listAudit(100).filter((entry) => entry.target === run.id && entry.action === "agent.run.stopped").length, 0);
      if (scenario === "assistant-tail") assert.deepEqual(database.listMessages(conversation.id).map((item) => item.body), ["uncommitted final tail"]);
    } finally {
      await manager?.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("repeated terminal storage faults retain the slot and retry the durable outcome", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  const first = database.createRun({ ...codexRun("terminal-fault-first"), status: "queued" });
  const second = database.createRun({ ...codexRun("terminal-fault-second"), status: "queued" });
  const originalFinish = database.finishRun;
  const children = [];
  let faults = ["SQLITE_BUSY", "SQLITE_IOERR_WRITE"];
  database.finishRun = (...args) => {
    if (faults.length) throw Object.assign(new Error("transient terminal write"), { code: faults.shift() });
    return originalFinish(...args);
  };
  database.auditCritical = (action) => {
    if (action === "agent.run.started" && database.getRun(first.id).status === "launching") {
      throw new Error("pre-spawn setup failed");
    }
  };
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: second });
    assert.deepEqual(manager.activeRuns(), [first.id], "a failed terminal commit released its capacity slot");
    assert.equal(database.getRun(first.id).status, "launching");
    assert.equal(database.getRun(second.id).status, "queued");
    assert.equal(children.length, 0, "a failed start audit spawned a provider");
    const deadline = Date.now() + 1500;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(database.getRun(first.id).status, "failed");
    assert.equal(database.finishes.filter(({ id }) => id === first.id).length, 1, "terminal outcome was duplicated");
    assert.equal(children.length, 1, "the sibling remained stranded after durable recovery");
    children[0].emit("close", 0, null);
  } finally { await manager.shutdown(); }
});

test("a completed run keeps its slot through repeated SQLite finish faults and survives reopen", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-finish-retry-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  let database = createOutrightDatabase({ filename });
  let manager;
  const children = [];
  try {
    database.updateSettings({ maxConcurrentRuns: 1 });
    const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
      title: "Finish retry", provider: "codex" });
    const first = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "first" });
    const second = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "second" });
    const durableFinish = database.finishRun;
    let faults = ["SQLITE_BUSY", "SQLITE_IOERR_WRITE"];
    database.finishRun = (...args) => {
      if (args[0] === first.id && faults.length) {
        throw Object.assign(new Error("injected terminal transaction failure"), { code: faults.shift() });
      }
      return durableFinish(...args);
    };
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    await manager.schedule({ conversation, run: first });
    await manager.schedule({ conversation, run: second });
    children[0].emit("close", 0, null);
    assert.deepEqual(manager.activeRuns(), [first.id], "the failed finish lost process-slot ownership");
    assert.equal(database.getRun(second.id).status, "queued");
    const deadline = Date.now() + 1500;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "the sibling stayed queued after terminal storage recovered");
    assert.equal(database.getRun(first.id).status, "completed");
    children[1].emit("close", 0, null);
    assert.equal(database.getRun(second.id).status, "completed");
    await manager.shutdown();
    await database.close();
    database = createOutrightDatabase({ filename });
    assert.equal(database.getRun(first.id).status, "completed", "restart lost the first durable outcome");
    assert.equal(database.getRun(second.id).status, "completed", "restart lost the sibling outcome");
    const audit = database.listAudit(100);
    assert.ok(audit.some((row) => row.action === "agent.run.completed" && row.target === first.id),
      "restart lost the first run's completion audit");
    assert.ok(audit.some((row) => row.action === "agent.run.start.requested" && row.target === second.id),
      "the sibling started without its required audit");
  } finally {
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an optional omission write fault after terminal commit does not repeat the audit", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-postcommit-omission-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  let database = createOutrightDatabase({ filename });
  let manager;
  const children = [];
  try {
    database.updateSettings({ maxConcurrentRuns: 1 });
    const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
      title: "Postcommit omission", provider: "claude" });
    const first = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: "first" });
    const second = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: "second" });
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    await manager.schedule({ conversation, run: first });
    await manager.schedule({ conversation, run: second });
    children[0].stdout.write(`${JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "partial answer" } } })}\n`);
    const upsertMessage = database.upsertMessage;
    const updateRun = database.updateRun;
    database.upsertMessage = () => { throw Object.assign(new Error("optional transcript full"), { statusCode: 507 }); };
    database.updateRun = (id, patch) => {
      if (id === first.id && Object.keys(patch).length === 1 && patch.transcriptOmitted === true) {
        throw Object.assign(new Error("postcommit omission write busy"), { code: "SQLITE_BUSY" });
      }
      return updateRun(id, patch);
    };
    children[0].emit("close", 0, null);
    assert.equal(database.getRun(first.id).status, "completed");
    assert.equal(Boolean(database.getRun(first.id).transcriptOmitted), true,
      "the terminal transaction lost its durable omission marker");
    const deadline = Date.now() + 1500;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "a postcommit notice fault stranded the sibling");
    database.upsertMessage = upsertMessage;
    database.updateRun = updateRun;
    children[1].emit("close", 0, null);
    await manager.shutdown();
    await database.close();
    database = createOutrightDatabase({ filename });
    assert.equal(database.getRun(first.id).status, "completed");
    assert.equal(Boolean(database.getRun(first.id).transcriptOmitted), true);
    assert.equal(database.listAudit(100).filter((row) => row.action === "agent.run.completed" && row.target === first.id).length, 1,
      "the committed finish was audited more than once");
  } finally {
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a terminal event storage fault after commit is contained and the queue still drains", async () => {
  for (const code of ["SQLITE_BUSY", "SQLITE_IOERR_WRITE"]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-postcommit-event-"));
    const database = createOutrightDatabase({ filename: path.join(realpathSync(directory), "outright.db") });
    let manager;
    const children = [];
    const published = [];
    try {
      database.updateSettings({ maxConcurrentRuns: 1 });
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
        title: "Postcommit event", provider: "claude" });
      const first = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: "first" });
      const second = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: "second" });
      const third = database.createRun({ conversationId: conversation.id, provider: "claude", approvalPolicy: "read-only", prompt: "third" });
      manager = createAgentManager({ database, publish: (event) => published.push(event),
        launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
        spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
      await manager.schedule({ conversation, run: first });
      await manager.schedule({ conversation, run: second });
      await manager.schedule({ conversation, run: third });
      const finishRun = database.finishRun;
      const finishes = [];
      database.finishRun = (id, ...rest) => { finishes.push(id); return finishRun.call(database, id, ...rest); };
      const appendRunEvent = database.appendRunEvent;
      database.appendRunEvent = (runId, type, ...rest) => {
        if (["run.completed", "run.stopped"].includes(type)) throw Object.assign(new Error(`terminal event ${code}`), { code });
        return appendRunEvent.call(database, runId, type, ...rest);
      };
      // The close listener is where the committed run's event used to throw.
      assert.doesNotThrow(() => children[0].emit("close", 0, null), code);
      assert.equal(database.getRun(first.id).status, "completed");
      assert.deepEqual(finishes, [first.id], `${code} retried the committed terminal transaction`);
      assert.ok(published.some((event) => event.type === "run.event" && event.runId === first.id && event.conversationId === conversation.id
        && event.payload?.type === "run.completed" && event.payload.transient === true && event.payload.seq === null), code);
      const deadline = Date.now() + 1500;
      while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(children.length, 2, `${code} after the terminal commit stranded the queued run`);
      assert.equal(database.getRun(second.id).status, "running");
      // A queued run's stop commits first too; its event fault is not the request's failure.
      await manager.stop(third.id);
      assert.equal(database.getRun(third.id).status, "stopped");
      assert.ok(published.some((event) => event.runId === third.id && event.payload?.type === "run.stopped" && event.payload.transient === true));
      database.appendRunEvent = appendRunEvent;
      children[1].emit("close", 0, null);
      // Each terminal event names its chat's worktree, so a client decides whose files changed without reading the chat.
      const terminal = published.filter((event) => event.type === "run.event" && ["run.completed", "run.stopped"].includes(event.payload?.type));
      assert.deepEqual(terminal.map((event) => [event.runId, event.projectId, event.worktreeId]), [[first.id, "p", "w"], [third.id, "p", "w"], [second.id, "p", "w"]], code);
      assert.equal(database.listAudit(100).filter((row) => row.action === "agent.run.completed" && row.target === first.id).length, 1,
        `${code} audited the committed finish more than once`);
    } finally {
      await manager?.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("cancellation retains the run slot until its stopped outcome is durable", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  const first = database.createRun({ ...codexRun("cancel-fault-first"), status: "queued" });
  const second = database.createRun({ ...codexRun("cancel-fault-second"), status: "queued" });
  const durableFinish = database.finishRun;
  let failed = false;
  database.finishRun = (...args) => {
    if (!failed && args[0] === first.id) {
      failed = true;
      throw Object.assign(new Error("transient cancellation write"), { code: "SQLITE_BUSY_SNAPSHOT" });
    }
    return durableFinish(...args);
  };
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: second });
    const stopping = manager.stop(first.id);
    children[0].emit("close", null, "SIGTERM");
    await assert.rejects(stopping, (error) => error.statusCode === 503);
    assert.deepEqual(manager.activeRuns(), [first.id]);
    assert.equal(database.getRun(second.id).status, "queued");
    const deadline = Date.now() + 1000;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(database.getRun(first.id).status, "stopped");
    assert.equal(children.length, 2, "cancellation retry did not release the slot");
    children[1].emit("close", 0, null);
  } finally { await manager.shutdown(); }
});

test("a sibling drain cannot cancel another run's pending terminal retry", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 2 });
  for (const id of ["conv-2", "conv-3"]) database.updateConversation(id, { id, worktreePath: `/tmp/${id}` });
  const first = database.createRun({ ...codexRun("parallel-fault-first"), status: "queued" });
  const second = database.createRun({ ...codexRun("parallel-fault-second"), conversationId: "conv-2", status: "queued" });
  const third = database.createRun({ ...codexRun("parallel-fault-third"), conversationId: "conv-3", status: "queued" });
  const durableFinish = database.finishRun;
  let faults = 2;
  database.finishRun = (...args) => {
    if (args[0] === first.id && faults-- > 0) throw Object.assign(new Error("busy terminal write"), { code: "SQLITE_BUSY" });
    return durableFinish(...args);
  };
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
    await manager.schedule({ conversation: database.getConversation("conv-2"), run: second });
    await manager.schedule({ conversation: database.getConversation("conv-3"), run: third });
    children[0].emit("close", 0, null);
    children[1].emit("close", 0, null);
    const deadline = Date.now() + 1500;
    while (children.length < 3 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 3, "the free sibling slot did not drain the queue");
    assert.equal(database.getRun(first.id).status, "running", "the failed owner was terminalized early");
    while (database.getRun(first.id).status !== "completed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(database.getRun(first.id).status, "completed", "sibling drainage cancelled the terminal retry");
    children[2].emit("close", 0, null);
  } finally { await manager.shutdown(); }
});

test("a prearmed disk retry and queue resume cannot drain a closed maintenance database", async () => {
  const database = fakeDatabase();
  let readable = true;
  let admissible = false;
  let settingsReadsDuringMaintenance = 0;
  let observedRetry;
  const diskRetryObserved = new Promise((resolve) => { observedRetry = resolve; });
  const getSettings = database.getSettings;
  const finishRun = database.finishRun;
  database.getSettings = () => {
    if (!readable) {
      settingsReadsDuringMaintenance += 1;
      throw Object.assign(new Error("Archive maintenance is running"), { statusCode: 503 });
    }
    return getSettings();
  };
  database.canLaunchRun = () => admissible;
  database.capacity = () => ({ diskUsageStatus: "unknown" });
  database.finishRun = (id, patch) => {
    if (!readable) throw Object.assign(new Error("Archive maintenance is running"), { statusCode: 503 });
    return finishRun(id, patch);
  };
  const manager = createAgentManager({ database, publish: () => {}, onDiskRetry: observedRetry });
  try {
    const run = database.createRun({ ...codexRun("disk-retry-cutover"), status: "queued" });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    database.maintenanceActive = true;
    readable = false;
    manager.resumeQueued();
    let timeout;
    try {
      await Promise.race([diskRetryObserved, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("prearmed disk retry did not fire")), 5_000);
      })]);
    } finally { clearTimeout(timeout); }
    assert.equal(settingsReadsDuringMaintenance, 0);
    await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503);
    assert.equal(database.getRun(run.id).status, "queued");
    readable = true;
    database.maintenanceActive = false;
    assert.equal(await manager.stop(run.id), true);
    assert.equal(database.getRun(run.id).status, "stopped");
    admissible = true;
    manager.resumeQueued();
    assert.deepEqual(manager.activeRuns(), []);
  } finally { await manager.shutdown(); }
});

test("shutdown preserves a childless validation run when maintenance rejects its terminal write", async () => {
  const database = fakeDatabase();
  const run = database.createRun({ ...codexRun("maintenance-validating"), status: "queued" });
  let releaseValidation;
  const validation = new Promise((resolve) => { releaseValidation = resolve; });
  let spawned = 0;
  const manager = createAgentManager({ database, publish: () => {},
    validateConversation: () => validation,
    spawnProcess: () => { spawned += 1; return fakeChild(); },
  });
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  await new Promise((resolve) => setImmediate(resolve));
  database.maintenanceActive = true;
  database.finishRun = () => { throw Object.assign(new Error("Archive maintenance is running"), { statusCode: 503 }); };
  const shutdown = manager.shutdown();
  releaseValidation(() => {});
  await Promise.all([scheduled, shutdown]);
  assert.equal(spawned, 0);
  assert.equal(database.getRun(run.id).status, "queued", "successor must classify the never-started row");
});

test("a refused childless terminal write can be cancelled again after maintenance", async () => {
  const database = fakeDatabase();
  const run = database.createRun({ ...codexRun("retry-validation-stop"), status: "queued" });
  let releaseValidation;
  const validation = new Promise((resolve) => { releaseValidation = resolve; });
  const manager = createAgentManager({ database, publish: () => {}, validateConversation: () => validation });
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  await new Promise((resolve) => setImmediate(resolve));
  const finishRun = database.finishRun;
  database.maintenanceActive = true;
  database.finishRun = () => { throw Object.assign(new Error("Archive maintenance is running"), { statusCode: 503 }); };
  await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503);
  assert.deepEqual(manager.activeRuns(), [run.id]);
  assert.equal(database.getRun(run.id).status, "queued");
  database.finishRun = finishRun;
  database.maintenanceActive = false;
  assert.equal(await manager.stop(run.id), true);
  assert.equal(database.getRun(run.id).status, "stopped");
  assert.deepEqual(manager.activeRuns(), []);
  releaseValidation(() => {});
  await scheduled;
  await manager.shutdown();
});

test("validation refusal and success survive a real archive cutover without losing run capacity", { timeout: 20000 }, async () => {
  for (const outcome of ["refused", "accepted", "cancelled"]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), `outright-validation-cutover-${outcome}-`));
    const filename = path.join(directory, "outright.db");
    const gate = new Int32Array(new SharedArrayBuffer(4));
    let manager;
    const database = createOutrightDatabase({ filename, runtimeLease: true, deletionWorkerGate: gate.buffer,
      onDeletionWorkerExit: () => manager?.resumeQueued() });
    let releaseValidation;
    const validation = new Promise((resolve, reject) => { releaseValidation = { resolve, reject }; });
    let validations = 0;
    let spawns = 0;
    let child;
    try {
      const survivor = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: "Pending", provider: "codex" });
      const run = database.createRun({ conversationId: survivor.id, provider: "codex", approvalPolicy: "read-only", prompt: "pending validation" });
      manager = createAgentManager({ database, publish: () => {},
        validateConversation: () => { validations++; return validations === 1 ? validation : Promise.resolve(() => {}); },
        launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture", ownsDescendants: false }),
        spawnProcess: () => { spawns++; child = fakeChild(); return child; },
      });
      const scheduling = manager.schedule({ conversation: survivor, run });
      await new Promise((resolve) => setImmediate(resolve));
      const archived = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: "Old", provider: "codex" });
      const message = database.addMessage({ conversationId: archived.id, role: "assistant", body: "small" });
      const legacy = new Database(filename);
      legacy.prepare("UPDATE messages SET body = ? WHERE id = ?").run("x".repeat(4 * 1024 * 1024), message.id);
      legacy.close();
      database.updateConversation(archived.id, { archived: true });
      const deletion = database.deleteArchivedConversation(archived.id, archived.id);
      const deadline = Date.now() + 5000;
      while (Atomics.load(gate, 0) !== 1) {
        assert.ok(Date.now() < deadline, "archive worker did not reach cutover");
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (outcome === "refused") releaseValidation.reject(new Error("Trust was revoked"));
      else releaseValidation.resolve(() => {});
      await new Promise((resolve) => setImmediate(resolve));
      if (outcome === "cancelled") {
        await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503);
        assert.deepEqual(manager.activeRuns(), [run.id], "refused terminal write retains its capacity reservation");
      }
      Atomics.store(gate, 0, 2);
      Atomics.notify(gate, 0);
      assert.equal((await deletion).deleted, 1);
      await scheduling;
      assert.equal(spawns, outcome === "accepted" ? 1 : 0);
      assert.equal(database.getRun(run.id).status, outcome === "accepted" ? "running" : outcome === "cancelled" ? "stopped" : "failed");
      if (outcome === "accepted") {
        child.emit("close", 0, null);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(database.getRun(run.id).status, "completed");
      }
      assert.deepEqual(manager.activeRuns(), []);
      assert.equal(database.canLaunchRun(), true);
    } finally {
      Atomics.store(gate, 0, 2);
      Atomics.notify(gate, 0);
      releaseValidation?.resolve(() => {});
      await manager?.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a queued disk retry survives real archive cutover and cancellation releases capacity", { timeout: 20000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-queued-cutover-"));
  const filename = path.join(directory, "outright.db");
  const copyGate = new Int32Array(new SharedArrayBuffer(4));
  const cutoverGate = new Int32Array(new SharedArrayBuffer(4));
  let manager;
  const database = createOutrightDatabase({ filename, runtimeLease: true,
    deletionCopyGate: copyGate.buffer, deletionWorkerGate: cutoverGate.buffer,
    onDeletionWorkerExit: () => manager?.resumeQueued() });
  const canLaunchRun = database.canLaunchRun;
  const capacity = database.capacity;
  try {
    const survivor = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: "Queued", provider: "codex" });
    const archived = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: "Old", provider: "codex" });
    const message = database.addMessage({ conversationId: archived.id, role: "assistant", body: "small" });
    const legacy = new Database(filename);
    legacy.prepare("UPDATE messages SET body = ? WHERE id = ?").run("x".repeat(4 * 1024 * 1024), message.id);
    legacy.close();
    database.updateConversation(archived.id, { archived: true });
    manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => { throw new Error("queued run launched during maintenance"); } });
    const run = database.createRun({ conversationId: survivor.id, provider: "codex", approvalPolicy: "read-only", prompt: "queued during copy" });
    database.canLaunchRun = () => false;
    database.capacity = () => ({ ...capacity(), diskUsageStatus: "unknown" });
    await manager.schedule({ conversation: survivor, run }); // Arms the 100 ms disk retry before the shadow snapshot.
    const deletion = database.deleteArchivedConversation(archived.id, archived.id);
    const copyDeadline = Date.now() + 5000;
    while (Atomics.load(copyGate, 0) !== 1) {
      assert.ok(Date.now() < copyDeadline, "archive copy did not reach the queue gate");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    Atomics.store(copyGate, 0, 2);
    Atomics.notify(copyGate, 0);
    const cutoverDeadline = Date.now() + 5000;
    while (Atomics.load(cutoverGate, 0) !== 1) {
      assert.ok(Date.now() < cutoverDeadline, "archive did not enter SQLite cutover");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    database.capacity = capacity;
    manager.resumeQueued();
    await new Promise((resolve) => setTimeout(resolve, 1000)); // The armed retry fires while SQLite is closed.
    await assert.rejects(manager.stop(run.id), (error) => error.statusCode === 503);
    Atomics.store(cutoverGate, 0, 2);
    Atomics.notify(cutoverGate, 0);
    assert.equal((await deletion).deleted, 1);
    assert.equal(database.getRun(run.id).status, "queued");
    assert.equal(await manager.stop(run.id), true);
    assert.equal(database.getRun(run.id).status, "stopped");
    database.canLaunchRun = canLaunchRun;
    manager.resumeQueued();
    assert.deepEqual(manager.activeRuns(), []);
    assert.equal(database.canLaunchRun(), true);
  } finally {
    Atomics.store(copyGate, 0, 2);
    Atomics.notify(copyGate, 0);
    Atomics.store(cutoverGate, 0, 2);
    Atomics.notify(cutoverGate, 0);
    database.canLaunchRun = canLaunchRun;
    database.capacity = capacity;
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function fakeChild({ autoAcknowledge = true } = {}) {
  const child = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdio = [child.stdin, child.stdout, child.stderr, new PassThrough()];
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, ...args) => {
    const written = write(chunk, ...args);
    if (autoAcknowledge && String(chunk).includes("go\n")) {
      queueMicrotask(() => child.stdio[3].write(`${LAUNCH_AUTHORIZED_CONTROL}\n`));
    }
    return written;
  };
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  return child;
}

async function waitForProcessGone(pid, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === "ESRCH") return; throw error; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`process ${pid} was not reaped within ${timeout}ms`);
}

function processGroupId(pid) {
  const result = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 });
  const group = Number(result.stdout.trim());
  return result.status === 0 && Number.isSafeInteger(group) && group > 0 ? group : null;
}

function liveProcessGroupMembers(groupId) {
  const result = spawnSync("/bin/ps", ["-axo", "pgid=,stat="], { encoding: "utf8", timeout: 1000 });
  assert.equal(result.status, 0, `Could not inspect process group ${groupId}: ${result.error?.message ?? result.stderr}`);
  return result.stdout.split("\n").filter((line) => {
    const fields = line.trim().match(/^(\d+)\s+(\S+)/);
    return fields && Number(fields[1]) === groupId && !fields[2].startsWith("Z");
  });
}

if (process.env.CI && process.platform !== "win32") {
  const signalGroup = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (Number.isSafeInteger(pid) && pid < 0 && signal && signal !== 0) {
      const ownGroup = processGroupId(process.pid);
      writeSync(2, `POSIX group signal: sender=${process.pid}/${ownGroup} target=${pid} signal=${signal}\n`);
      if (-pid === ownGroup) throw new Error("Refusing to signal the test runner process group");
    }
    return signalGroup(pid, signal);
  };
  test.after(() => { process.kill = signalGroup; });
  process.once("SIGTERM", () => {
    writeSync(2, `Agent-manager test received SIGTERM: pid=${process.pid} ppid=${process.ppid} pgid=${processGroupId(process.pid)}\n`);
    process.exit(143);
  });
  process.on("exit", (code) => writeSync(2, `Agent-manager test process exited: pid=${process.pid} code=${code}\n`));
  process.on("uncaughtExceptionMonitor", (error) => writeSync(2, `Agent-manager test uncaught exception: pid=${process.pid} ${error.stack ?? error}\n`));
}

function fakeDatabase(initialConversation = { id: "conv-1", worktreePath: "/tmp/project" }) {
  const messages = [];
  const finishes = [];
  const runs = new Map();
  const conversations = new Map([[initialConversation.id, initialConversation]]);
  return {
    launchDirectory: fakeLaunchDirectory,
    messages,
    finishes,
    runs,
    getSettings: () => ({ maxConcurrentRuns: 8 }),
    getConversation: (id) => conversations.get(id),
    updateConversation: (id, patch) => {
      const current = conversations.get(id);
      // Mirrors the real session epoch: a provider or session edit fences runs.
      const edited = (patch.provider !== undefined && patch.provider !== current.provider)
        || (patch.providerSessionId !== undefined && (patch.providerSessionId || null) !== (current.providerSessionId || null));
      conversations.set(id, { ...current, ...patch, ...(edited ? { sessionEpoch: (current.sessionEpoch ?? 0) + 1 } : {}) });
    },
    adoptConversationSession: (id, { provider, sessionEpoch, providerSessionId }) => {
      const current = conversations.get(id);
      if (current?.provider !== provider || current.sessionEpoch !== sessionEpoch) return false;
      conversations.set(id, { ...current, providerSessionId });
      return true;
    },
    getRun: (id) => runs.get(id) ?? null,
    createRun: (run) => {
      // Mirrors the reasoning_effort column default of the real schema.
      const stored = { reasoningEffort: "medium", ...run, worktreePath: run.worktreePath ?? conversations.get(run.conversationId)?.worktreePath };
      runs.set(run.id, stored);
      return stored;
    },
    updateRun: (id, patch) => { runs.set(id, { ...runs.get(id), ...patch }); return runs.get(id); },
    addMessage: (input) => { messages.push(input); return input; },
    upsertMessage: (input) => {
      const index = messages.findIndex((message) => message.id === input.id);
      if (index >= 0) messages[index] = { ...messages[index], ...input };
      else messages.push(input);
      return messages[index >= 0 ? index : messages.length - 1];
    },
    finishRun: (id, patch, transcriptMessage) => {
      const message = transcriptMessage ? (() => {
        const index = messages.findIndex((item) => item.id === transcriptMessage.id);
        if (index >= 0) messages[index] = { ...messages[index], ...transcriptMessage };
        else messages.push(transcriptMessage);
        return messages[index >= 0 ? index : messages.length - 1];
      })() : null;
      runs.set(id, { ...runs.get(id), ...patch });
      finishes.push({ id, patch, transcriptMessage });
      return { run: runs.get(id), message };
    },
    appendRunEvent: (runId, type, payload) => ({ id: messages.length + 1, runId, seq: 1, type, payload, createdAt: "" }),
    appendRunEventWithMessage: (runId, type, payload, transcriptMessage) => {
      const event = { id: messages.length + 1, runId, seq: 1, type, payload, createdAt: "" };
      const message = { ...transcriptMessage, payload: { ...transcriptMessage.payload, checkpointEventSeq: event.seq } };
      const index = messages.findIndex((item) => item.id === message.id);
      if (index >= 0) messages[index] = message;
      else messages.push(message);
      return { event, message };
    },
    audit: () => {},
    auditAdmission: () => {},
    auditCritical: () => {},
  };
}

function codexRun(id) {
  return { id, conversationId: "conv-1", provider: "codex", prompt: "prompt", approvalPolicy: "read-only" };
}

for (const concurrency of [3, 8]) {
  test(`concurrent exits reserve the eight pending-outcome slots at concurrency ${concurrency}`, async () => {
    const database = fakeDatabase();
    database.getSettings = () => ({ maxConcurrentRuns: concurrency });
    database.getConversation = (id) => ({ id, worktreePath: `/tmp/${id}` });
    database.canLaunchRun = () => true;
    const completed = database.finishRun;
    const sidecars = new Map();
    let unavailable = true;
    database.savePendingRunOutcome = (id, outcome) => { sidecars.set(id, outcome); };
    database.removePendingRunOutcome = (id) => { sidecars.delete(id); };
    database.finishRun = (...args) => {
      if (unavailable) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return completed(...args);
    };
    const children = [];
    const manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; },
    });
    const runs = Array.from({ length: 16 }, (_, index) => database.createRun({ ...codexRun(`reserved-${concurrency}-${index}`),
      conversationId: `conversation-${index}` }));
    try {
      await Promise.all(runs.map((run) => manager.schedule({ conversation: database.getConversation(run.conversationId), run })));
      let exited = 0;
      const deadline = Date.now() + 5000;
      while (exited < RESOURCE_BUDGETS.maxPendingRunOutcomes && Date.now() < deadline) {
        if (children[exited]) {
          children[exited].emit("close", 0, null);
          exited += 1;
        } else await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(exited, 8, "burst did not fill the pending-outcome budget");
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(children.length, 8, "a queued sibling launched without reserving its possible outcome");
      assert.equal(manager.pendingOutcomeCount(), 8);
      assert.equal(sidecars.size, 8);
      assert.equal(manager.activeProcessCount(), 0);
      await assert.rejects(manager.stop(runs[15].id), (error) => error.code === "ENOSPC");
      assert.equal(database.getRun(runs[15].id).status, undefined, "failed cancellation discarded a queued sibling");
      unavailable = false;
      assert.equal(await manager.stop(runs[15].id), true);
      manager.resumeQueued();
      let closed = 8;
      const recoveryDeadline = Date.now() + 5000;
      while (database.finishes.length < 16 && Date.now() < recoveryDeadline) {
        if (children[closed]) {
          children[closed].emit("close", 0, null);
          closed += 1;
        } else await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(database.finishes.length, 16, "queued work did not resume after durable clearance");
      assert.equal(database.finishes.filter((entry) => entry.patch.status === "completed").length, 15);
      assert.equal(sidecars.size, 0);
      assert.equal(manager.pendingOutcomeCount(), 0);
    } finally {
      unavailable = false;
      await manager.shutdown();
    }
  });
}

test("real SQLite ENOSPC burst keeps sidecars within the reserved outcome budget", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-outcome-burst-"));
  const database = createOutrightDatabase({ filename: path.join(realpathSync(directory), "outright.db") });
  let manager;
  const children = [];
  const durableFinish = database.finishRun;
  let unavailable = true;
  try {
    database.updateSettings({ maxConcurrentRuns: 8 });
    const runs = Array.from({ length: 16 }, (_, index) => {
      const conversation = database.createConversation({ projectId: "p", worktreeId: `w-${index}`,
        worktreePath: path.join(directory, `worktree-${index}`), title: `Burst ${index}`, provider: "codex" });
      return { conversation, run: database.createRun({ conversationId: conversation.id, provider: "codex",
        approvalPolicy: "read-only", prompt: `burst ${index}` }) };
    });
    database.finishRun = (...args) => {
      if (unavailable) throw Object.assign(new Error("SQLite disk full"), { code: "ENOSPC" });
      return durableFinish(...args);
    };
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    await Promise.all(runs.map(({ conversation, run }) => manager.schedule({ conversation, run })));
    assert.equal(children.length, 8);
    for (const child of children.slice(0, 8)) child.emit("close", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const files = () => fs.readdirSync(database.launchDirectory).filter((name) => name.endsWith(".outcome.json"));
    assert.equal(files().length, 8, "more than eight durable recovery sidecars were retained");
    assert.equal(children.length, 8, "a ninth provider started without a recovery reservation");
    assert.equal(manager.pendingOutcomeCount(), 8);
    unavailable = false;
    manager.resumeQueued();
    const deadline = Date.now() + 5000;
    let closed = 8;
    while (closed < 16 && Date.now() < deadline) {
      if (children[closed]) children[closed++].emit("close", 0, null);
      else await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(closed, 16, "queued siblings did not resume after SQLite recovery");
    assert.equal(runs.filter(({ run }) => database.getRun(run.id).status === "completed").length, 16);
    assert.equal(files().length, 0);
    const terminalAudit = database.listAudit(200).filter((entry) => entry.action === "agent.run.completed");
    assert.equal(terminalAudit.length, 16, "a resumed terminal outcome lost or duplicated its audit");
  } finally {
    unavailable = false;
    database.finishRun = durableFinish;
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a newly exited hard fault advances an older transient admission backoff", async () => {
  const database = fakeDatabase();
  const getSettings = database.getSettings;
  const finishRun = database.finishRun;
  const children = [];
  const first = database.createRun({ ...codexRun("timer-first"), worktreePath: "/tmp/conv-1" });
  const second = database.createRun({ ...codexRun("timer-second"), conversationId: "conv-2", worktreePath: "/tmp/conv-2" });
  database.getConversation = (id) => ({ id, worktreePath: `/tmp/${id}` });
  let transient = false;
  let reads = 0;
  database.getSettings = () => {
    if (transient) {
      reads += 1;
      throw Object.assign(new Error("SQLite busy"), { code: "SQLITE_BUSY" });
    }
    return getSettings();
  };
  let hardFault = true;
  database.finishRun = (...args) => {
    if (hardFault) {
      hardFault = false;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return finishRun(...args);
  };
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    await manager.schedule({ conversation: database.getConversation(first.conversationId), run: first });
    assert.equal(children.length, 1);
    transient = true;
    await manager.schedule({ conversation: database.getConversation(second.conversationId), run: second });
    const deadline = Date.now() + 2000;
    while (reads < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(reads >= 4, "transient admission never reached its long backoff");
    children[0].emit("close", 0, null);
    const completionDeadline = Date.now() + 350;
    while (database.getRun(first.id).status !== "completed" && Date.now() < completionDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(database.getRun(first.id).status, "completed",
      "the exited outcome waited behind an unrelated transient admission timer");
    transient = false;
    manager.resumeQueued();
    const launchDeadline = Date.now() + 1000;
    while (children.length < 2 && Date.now() < launchDeadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(children.length, 2);
    children[1].emit("close", 0, null);
  } finally {
    transient = false;
    database.finishRun = finishRun;
    await manager.shutdown();
  }
});

test("builds sandboxed provider commands with model and reasoning settings", () => {
  const codex = buildProviderCommand(conversation, { provider: "codex", model: "gpt-5.4", reasoningEffort: "high", approvalPolicy: "read-only", prompt: "Review" });
  assert.deepEqual(codex.args.slice(0, 6), ["exec", "--json", "-C", path.resolve("/tmp/project"), "--sandbox", "read-only"]);
  assert.ok(codex.args.includes("model_reasoning_effort=\"high\""));

  const claude = buildProviderCommand(conversation, { provider: "claude", model: "sonnet", reasoningEffort: "xhigh", approvalPolicy: "workspace-write", prompt: "Implement" });
  assert.ok(claude.args.includes("acceptEdits"));
  assert.deepEqual(claude.args.slice(claude.args.indexOf("--effort"), claude.args.indexOf("--effort") + 2), ["--effort", "xhigh"]);
});

test("keeps the selected sandbox policy when resuming Codex sessions", () => {
  const resumedConversation = { ...conversation, providerSessionId: "session-1" };
  const readOnly = buildProviderCommand(resumedConversation, { provider: "codex", reasoningEffort: "medium", approvalPolicy: "read-only", prompt: "Review" });
  assert.ok(readOnly.args.includes('sandbox_mode="read-only"'));
  assert.equal(readOnly.args.includes("--dangerously-bypass-approvals-and-sandbox"), false);

  const workspaceWrite = buildProviderCommand(resumedConversation, { provider: "codex", reasoningEffort: "medium", approvalPolicy: "workspace-write", prompt: "Implement" });
  assert.ok(workspaceWrite.args.includes('sandbox_mode="workspace-write"'));

  const fullAccess = buildProviderCommand(resumedConversation, { provider: "codex", reasoningEffort: "medium", approvalPolicy: "danger-full-access", prompt: "Run" });
  assert.ok(fullAccess.args.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.equal(fullAccess.args.some((argument) => argument.startsWith("sandbox_mode=")), false);
});

test("normalizes Codex and Claude streaming records", () => {
  assert.deepEqual(normalizeCodex({ type: "thread.started", thread_id: "thread-1" })[0], { type: "session", payload: { sessionId: "thread-1" } });
  assert.deepEqual(normalizeCodex({ type: "item.completed", item: { type: "agent_message", text: "done" } })[0], { type: "assistant.message", payload: { text: "done" } });
  assert.deepEqual(normalizeClaude({ type: "stream_event", event: { delta: { type: "text_delta", text: "hello" } } })[0], { type: "assistant.delta", payload: { text: "hello" } });
  assert.deepEqual(normalizeClaude({ type: "stream_event", event: { delta: { type: "text_delta", text: "" } } }), [],
    "empty deltas must not grow the run buffer or durable event stream");
  assert.deepEqual(normalizeClaude({ type: "stream_event", event: { delta: { type: "text_delta" } } }), [],
    "missing delta text must not create an empty assistant segment");
  assert.equal(normalizeClaude({ type: "result", result: "finished", total_cost_usd: 0.01, usage: { input_tokens: 2, output_tokens: 3 } }).at(-1).payload.costUsd, 0.01);
});

test("keeps recovered session ids run-local when the conversation switched providers", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "claude", providerSessionId: "claude-session" });
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });

  child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "codex-session" }) + "\n");
  assert.equal(database.getRun(run.id).providerSessionId, "codex-session");
  assert.equal(database.getConversation("conv-1").providerSessionId, "claude-session");
  child.emit("close", 0, null);
});

test("a session reset during a run survives the run's late session writes and the next send starts fresh", async () => {
  for (const reset of ["switch away and back", "explicit clear"]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-session-epoch-"));
    const database = createOutrightDatabase({ filename: path.join(realpathSync(directory), "outright.db") });
    const launched = [];
    const children = [];
    const manager = createAgentManager({ database, publish: () => {},
      launchCommand: (command) => { launched.push(command.args); return { executable: process.execPath, args: [], display: "fixture" }; },
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
    try {
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: reset, provider: "codex" });
      database.updateConversation(conversation.id, { providerSessionId: "019a-session-a" });
      const first = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "first" });
      await manager.schedule({ conversation: database.getConversation(conversation.id), run: first });
      assert.ok(launched[0].includes("019a-session-a"), "control: the first run resumes the attached session");
      if (reset === "explicit clear") database.updateConversation(conversation.id, { providerSessionId: null });
      else { database.updateConversation(conversation.id, { provider: "claude" }); database.updateConversation(conversation.id, { provider: "codex" }); }
      // The session event and the terminal copy both arrive after the reset.
      children[0].stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "019a-session-a" })}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      children[0].emit("close", 0, null);
      assert.equal(database.getRun(first.id).status, "completed");
      assert.equal(database.getRun(first.id).providerSessionId, "019a-session-a", reset);
      assert.equal(database.getConversation(conversation.id).providerSessionId, null, `${reset}: a stale run restored the discarded session`);
      const second = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "second" });
      await manager.schedule({ conversation: database.getConversation(conversation.id), run: second });
      assert.equal(launched[1].includes("019a-session-a"), false, `${reset}: the next send resumed the discarded session`);
      children[1].stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "019a-session-c" })}\n`);
      children[1].emit("close", 0, null);
      assert.equal(database.getConversation(conversation.id).providerSessionId, "019a-session-c", "a run in the current epoch still records its session");
    } finally {
      await manager.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a session attached while a recovery run waits to launch survives that run's late session writes", async () => {
  for (const policy of ["resume-session", "retry"]) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "outright-recovery-epoch-"));
    const database = createOutrightDatabase({ filename: path.join(realpathSync(directory), "outright.db") });
    const launched = [];
    const children = [];
    let gate = null;
    const manager = createAgentManager({ database, publish: () => {},
      validateConversation: async () => { await gate?.promise; return () => {}; },
      launchCommand: (command) => { launched.push(command.args); return { executable: process.execPath, args: [], display: "fixture" }; },
      spawnProcess: () => { const child = fakeChild(); child.once("close", () => { child.exited = true; }); children.push(child); return child; } });
    try {
      const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: policy, provider: "codex" });
      database.updateConversation(conversation.id, { providerSessionId: "019a-session-a" });
      const interrupted = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "half done" });
      database.updateRun(interrupted.id, { status: "interrupted", recoveryClass: "never-started", providerSessionId: "019a-session-a" });
      const recovery = database.beginInterruptedRunRecovery(interrupted.id, policy, { providerSessionId: "019a-session-a" });
      // The recovery run is held before launch while the user attaches X.
      let release;
      gate = { promise: new Promise((resolve) => { release = resolve; }) };
      const scheduled = manager.schedule({ conversation: recovery.conversation, run: recovery.run,
        forceFreshSession: policy === "retry", providerSessionId: policy === "retry" ? null : "019a-session-a" });
      await new Promise((resolve) => setImmediate(resolve));
      database.updateConversation(conversation.id, { providerSessionId: "019a-session-x" });
      gate = null;
      release();
      await scheduled;
      const runSession = policy === "retry" ? "019a-session-s" : "019a-session-a";
      assert.equal(launched[0].includes("019a-session-a"), policy === "resume-session", "control: recovery launches from its decided session");
      assert.equal(launched[0].includes("019a-session-x"), false);
      children[0].stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: runSession })}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(database.getConversation(conversation.id).providerSessionId, "019a-session-x", `${policy}: the session event replaced the attached session`);
      children[0].emit("close", 0, null);
      assert.equal(database.getRun(recovery.run.id).status, "completed");
      assert.equal(database.getRun(recovery.run.id).providerSessionId, runSession, policy);
      assert.equal(database.getConversation(conversation.id).providerSessionId, "019a-session-x", `${policy}: the finish replaced the attached session`);
      const next = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "next" });
      await manager.schedule({ conversation: database.getConversation(conversation.id), run: next });
      assert.ok(launched[1].includes("019a-session-x"), "the next send resumes the attached session");
      children[1].stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "019a-session-c" })}\n`);
      children[1].emit("close", 0, null);
      assert.equal(database.getConversation(conversation.id).providerSessionId, "019a-session-c", "an ordinary send still records its session");
    } finally {
      // A failed assertion must not surface as a shutdown timeout.
      for (const child of children) if (!child.exited) child.emit("close", 0, null);
      await manager.shutdown();
      await database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("a provider-emitted session id that could never be resumed is not stored", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "codex", providerSessionId: null });
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  // Before, any id up to 4096 bytes was stored and every later send was rejected.
  for (const id of ["--resume-last", " leading-space", "s".repeat(300)]) child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: id }) + "\n");
  assert.equal(database.getRun(run.id).providerSessionId ?? null, null);
  assert.equal(database.getConversation("conv-1").providerSessionId, null);
  child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "019a-valid" }) + "\n");
  assert.equal(database.getRun(run.id).providerSessionId, "019a-valid");
  child.emit("close", 0, null);
});

test("a run never resumes another provider's session and reports its normalized failure", async () => {
  const claudeSession = "a1d55507-d4ad-43ef-8154-19b111bbed42";
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "claude", providerSessionId: claudeSession });
  const launched = [];
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
    launchCommand: async (command) => { launched.push(command); return { executable: "fake-owner", args: [], display: command.display }; } });
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.createRun(codexRun("run-1")) });
    // Before adapters the scheduler passed the chat's Claude token to `codex exec resume`.
    assert.deepEqual(launched[0].args.slice(0, 2), ["exec", "--json"]);
    assert.equal(launched[0].args.includes(claudeSession), false);
    child.stderr.write("Reading additional input from stdin...\n");
    child.stdout.write("null\n[1]\n");
    child.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message: "The selected model is not supported" } })}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("close", 1, null);
    assert.equal(database.getRun("run-1").status, "failed");
    assert.equal(database.getRun("run-1").error, "The selected model is not supported", "the provider's failure outranks stderr noise");
  } finally { await manager.shutdown(); }
});

test("a terminal provider failure fails the run even when the process exits 0", async () => {
  const cases = [
    { provider: "claude", lines: [{ type: "result", subtype: "success", is_error: true, result: "Claude Code reported an API error" }], status: "failed", error: "Claude Code reported an API error" },
    { provider: "anthropic-api", lines: [{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }], status: "failed", error: "Overloaded" },
    // An answer cut off at the output cap is not a completed run.
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 8192 } }, { type: "message_stop" }],
      status: "failed", error: "Anthropic API stopped at the 8192-token output limit; the answer is truncated" },
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, { type: "message_delta", delta: { stop_reason: "model_context_window_exceeded" }, usage: { output_tokens: 90 } }, { type: "message_stop" }],
      status: "failed", error: "Anthropic API stopped at the model's context window; the answer is truncated" },
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "whole" } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }],
      status: "completed", error: null },
    // A text delta without text is an incomplete answer, not a completed one.
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: 7 } }, { type: "message_stop" }],
      status: "failed", error: "Anthropic API sent a malformed text delta; the answer is incomplete" },
    // A final delta without a stop reason is not a completed answer either.
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, { type: "message_delta", delta: {}, usage: { output_tokens: 1 } }, { type: "message_stop" }],
      status: "failed", error: "Anthropic API ended the message without a stop reason; the answer may be incomplete" },
    { provider: "anthropic-api", lines: [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } }, { type: "message_delta", delta: { stop_reason: 7 }, usage: { output_tokens: 1 } }, { type: "message_stop" }],
      status: "failed", error: "Anthropic API ended the message without a stop reason; the answer may be incomplete" },
    // A retried Codex stream notice is not the end of the turn.
    { provider: "codex", lines: [{ type: "error", message: "Reconnecting... 1/5" }, { type: "item.completed", item: { type: "agent_message", text: "done" } }], status: "completed", error: null },
  ];
  for (const { provider, lines, status, error } of cases) {
    const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider });
    const child = fakeChild();
    const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
      launchCommand: async (command) => ({ executable: "fake-owner", args: [], display: command.display }) });
    try {
      const run = database.createRun({ ...codexRun(`run-${provider}`), provider });
      await manager.schedule({ conversation: database.getConversation("conv-1"), run });
      for (const line of lines) child.stdout.write(`${JSON.stringify(line)}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      child.emit("close", 0, null);
      // Before, exit 0 always completed the run and discarded the failure.
      assert.equal(database.getRun(run.id).status, status, provider);
      assert.equal(database.getRun(run.id).error || null, error, provider);
    } finally { await manager.shutdown(); }
  }
});

test("a model the provider reports in place of the requested one is recorded visibly, once", async () => {
  const fixture = readFileSync(new URL("../tests/fixtures/execution-adapters/claude/model-substitution.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);
  const assistant = (model, parent = null) => JSON.stringify({ type: "assistant", parent_tool_use_id: parent, message: { model, content: [{ type: "text", text: "ok" }] } });
  const result = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" });
  const start = (model) => JSON.stringify({ type: "message_start", message: { model, usage: { input_tokens: 1 } } });
  const cases = [
    // Init says Haiku while every message and the bill say Sonnet.
    { provider: "claude", model: "haiku", lines: fixture, reported: "claude-sonnet-5-5" },
    { provider: "claude", model: "haiku", lines: [assistant("claude-sonnet-5-5"), assistant("claude-opus-5-5"), assistant("claude-sonnet-5-5"), result], reported: "claude-sonnet-5-5,claude-opus-5-5" },
    { provider: "claude", model: "haiku", lines: [assistant("claude-haiku-5-5"), result], reported: "" },
    { provider: "claude", model: "sonnet", lines: fixture, reported: "" },
    { provider: "claude", model: "", lines: fixture, reported: "" },
    { provider: "anthropic-api", model: "claude-opus-5-5", lines: [start("claude-sonnet-5-5")], reported: "claude-sonnet-5-5" },
    { provider: "anthropic-api", model: "claude-opus-5-5", lines: [start("claude-opus-5-5")], reported: "" },
    // Before, a different release sharing the requested prefix, and anything
    // answering a blank direct request, matched and raised no notice.
    { provider: "anthropic-api", model: "claude-opus-5", lines: [start("claude-opus-5-5")], reported: "claude-opus-5-5" },
    { provider: "anthropic-api", model: "", lines: [start("claude-sonnet-5-5"), start("claude-sonnet-5-5")], reported: "claude-sonnet-5-5", requested: "claude-opus-5-5" },
    { provider: "anthropic-api", model: "", lines: [start("claude-opus-5-5-20261001")], reported: "" },
    { provider: "claude", model: "haiku", lines: [assistant("claude-haiku-4-5"), result], reported: "claude-haiku-4-5" },
    // A missing-model failure is a CLI-written message, not another model answering.
    { provider: "claude", model: "outright-missing-model", lines: readFileSync(new URL("../tests/fixtures/execution-adapters/claude/error-result.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean), reported: "" },
  ];
  for (const { provider, model, lines, reported, requested = model } of cases) {
    const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider });
    const child = fakeChild();
    const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
      launchCommand: async (command) => ({ executable: "fake-owner", args: [], display: command.display }) });
    try {
      // haiku under read-only is refused before launch, so the CLI path uses workspace-write.
      const run = database.createRun({ ...codexRun(`model-${provider}-${model}-${reported}`), provider, model, approvalPolicy: provider === "claude" ? "workspace-write" : "read-only" });
      await manager.schedule({ conversation: database.getConversation("conv-1"), run });
      for (const line of lines) child.stdout.write(`${line}\n`);
      await new Promise((resolve) => setImmediate(resolve));
      child.emit("close", 0, null);
      const notices = database.messages.filter((message) => message.payload?.substitution);
      const label = `${provider} ${model || "default"}`;
      assert.equal(notices.map((message) => message.payload.substitution.reported).join(","), reported, label);
      for (const notice of notices) {
        assert.equal(notice.payload.substitution.requested, requested, label);
        assert.match(notice.body, new RegExp(`${notice.payload.substitution.reported} answered, not the requested model ${requested}\\.`), label);
      }
      if (lines === fixture) assert.equal(database.messages.filter((message) => message.body === "Only README.md.").length, 1, `${label} keeps one final answer`);
    } finally { await manager.shutdown(); }
  }
});

test("a direct-provider credential reaches only its own adapter's spawn", async () => {
  const environment = { PATH: "/usr/bin", ANTHROPIC_API_KEY: "harness-own-key", OUTRIGHT_ANTHROPIC_API_KEY: "direct-key",
    OUTRIGHT_ANTHROPIC_BASE_URL: "http://127.0.0.1:9", OUTRIGHT_OTHER: "runtime-only" };
  for (const provider of ["claude", "codex", "anthropic-api"]) {
    const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider });
    const spawned = [];
    const child = fakeChild();
    const manager = createAgentManager({ database, publish: () => {}, environment,
      spawnProcess: (executable, args, options) => { spawned.push(options.env); return child; },
      launchCommand: async (command) => ({ executable: "fake-owner", args: [], display: command.display }) });
    try {
      await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.createRun({ ...codexRun(`run-${provider}`), provider }) });
      const env = spawned[0];
      // Before scoping, every harness inherited the direct provider's key and endpoint.
      const direct = provider === "anthropic-api";
      assert.equal(env.OUTRIGHT_ANTHROPIC_API_KEY, direct ? "direct-key" : undefined, provider);
      assert.equal(env.OUTRIGHT_ANTHROPIC_BASE_URL, direct ? "http://127.0.0.1:9" : undefined, provider);
      assert.equal(env.OUTRIGHT_OTHER, undefined, "other runtime settings stay private");
      // A harness keeps the authority its user configured for that CLI.
      assert.equal(env.ANTHROPIC_API_KEY, "harness-own-key");
      assert.equal(env.PATH, "/usr/bin");
    } finally {
      child.emit("close", 0, null);
      await manager.shutdown();
    }
  }
});

test("a full conversation metadata budget does not fail a provider session event", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "codex", providerSessionId: null });
  database.adoptConversationSession = () => { const error = new Error("Retained history is full"); error.statusCode = 507; throw error; };
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("quota-session"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "session-at-quota" }) + "\n");
  assert.equal(database.getRun(run.id).providerSessionId, "session-at-quota");
  assert.equal(database.getConversation("conv-1").providerSessionId, null);
  child.emit("close", 0, null);
  await manager.shutdown();
  assert.equal(database.getRun(run.id).status, "completed");
});

test("a retained-budget session refusal is final and arms no storage retry for the live run", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "codex", providerSessionId: null });
  let conversationWrites = 0;
  database.adoptConversationSession = () => {
    conversationWrites += 1;
    throw Object.assign(new Error("Retained history is full"), { statusCode: 507 });
  };
  const child = fakeChild();
  let diskRetries = 0;
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child, onDiskRetry: () => { diskRetries += 1; } });
  const run = database.createRun(codexRun("quota-final"));
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "session-at-quota" }) + "\n");
    assert.equal(conversationWrites, 1);
    // A transient fault would be probed after 100 ms. A policy refusal is not.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(diskRetries, 0, "a 507 session refusal re-armed the disk retry timer");
    assert.equal(conversationWrites, 1, "the refused copy was retried while the run stayed live");
    assert.deepEqual(child.signals, []);
    assert.equal(database.getRun(run.id).providerSessionId, "session-at-quota");
    child.emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, "completed");
  } finally { await manager.shutdown(); }
});

test("a provider metadata storage fault retries without ending its live provider", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "codex" });
  const adoptConversationSession = database.adoptConversationSession;
  let refused = true;
  database.adoptConversationSession = (...args) => {
    if (refused) throw Object.assign(new Error("metadata write failed"), { code: "SQLITE_IOERR_WRITE" });
    return adoptConversationSession(...args);
  };
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("metadata-fault"));
  try {
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    assert.doesNotThrow(() => child.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "session" }) + "\n"));
    assert.deepEqual(child.signals, [], "optional session metadata killed the provider");
    assert.deepEqual(manager.activeRuns(), [run.id]);
    refused = false;
    const deadline = Date.now() + 2000;
    while (database.getConversation("conv-1").providerSessionId !== "session" && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(database.getConversation("conv-1").providerSessionId, "session");
    child.emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, "completed");
    assert.equal(database.getRun(run.id).providerSessionId, "session");
  } finally { await manager.shutdown(); }
});

test("handles asynchronous authorization-pipe errors without an uncaught stream error", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", provider: "codex" });
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });

  assert.doesNotThrow(() => child.stdin.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" })));
  child.emit("close", 1, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(database.getRun(run.id).status, "failed");
});

test("discards oversized provider lines and resumes at the next record", async () => {
  const stream = new PassThrough();
  const lines = [];
  let overflows = 0;
  consumeBoundedLines(stream, { maxLineBytes: 12, onLine: (line) => lines.push(line), onOverflow: () => { overflows += 1; } });
  stream.write("first\nway-too-");
  stream.write("large-line\nvalid\nlast");
  stream.end();
  await new Promise((resolve) => stream.once("end", resolve));
  assert.deepEqual(lines, ["first", "valid", "last"]);
  assert.equal(overflows, 1);
});

test("serializes runs per conversation even with free global capacity", async () => {
  const database = fakeDatabase();
  const published = [];
  const children = [];
  const manager = createAgentManager({ database, publish: (event) => published.push(event), spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });

  database.createRun(codexRun("run-1"));
  database.createRun(codexRun("run-2"));
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-2") });
  assert.equal(manager.activeRuns().length, 1);
  assert.equal(children.length, 1);

  children[0].emit("close", 0, null);
  for (let retry = 0; children.length < 2 && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(manager.activeRuns(), ["run-2"]);
  assert.equal(children.length, 2);
});

test("serializes runs across conversations that share a worktree", async () => {
  const database = fakeDatabase();
  database.updateConversation("conv-2", { id: "conv-2", worktreePath: "/tmp/project" });
  const children = [];
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  database.createRun(codexRun("run-1"));
  database.createRun({ ...codexRun("run-2"), conversationId: "conv-2" });

  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("run-1") });
  const second = manager.schedule({ conversation: database.getConversation("conv-2"), run: database.getRun("run-2") });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(manager.activeRuns(), ["run-1"]);
  assert.equal(children.length, 1, "the second worktree writer remains queued even with global capacity");

  children[0].emit("close", 0, null);
  await second;
  for (let retry = 0; children.length < 2 && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(manager.activeRuns(), ["run-2"]);
  assert.equal(children.length, 2);
  children[1].emit("close", 0, null);
});

test("persists ordered transcript items instead of one accumulated answer", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "First update" } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls -la" } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Final answer" } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.deepEqual(database.messages.map((message) => message.body), ["First update", "Tool completed: ls -la", "Final answer"]);
  assert.deepEqual(database.messages.map((message) => message.kind), ["text", "tool", "text"]);
});

test("Codex and Claude tool transcripts bound the final serialized payload", async () => {
  for (const provider of ["codex", "claude"]) {
    const database = fakeDatabase();
    const child = fakeChild();
    const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
    const id = `large-${provider}-tool`;
    database.createRun({ ...codexRun(id), provider });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun(id) });
    const escaped = '\\"\n🪼'.repeat(32 * 1024);
    const item = provider === "codex"
      ? { type: "command_execution", command: escaped, output: { nested: escaped } }
      : { type: "tool_result", content: [{ type: "text", text: escaped }] };
    child.stdout.write(JSON.stringify(provider === "codex"
      ? { type: "item.completed", item }
      : { type: "user", message: { content: [item] } }) + "\n");
    child.emit("close", 0, null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(database.messages.length, 1, `${provider} tool output was not persisted`);
    assert.ok(Buffer.byteLength(database.messages[0].body) <= 16 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(database.messages[0].payload)) <= 16 * 1024,
      `${provider} final payload exceeded its serialized quota`);
    assert.equal(database.messages[0].payload.item.truncated, true);
  }
});

test("sustained tool output stops growing the durable run transcript", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("budget-run"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("budget-run") });
  for (let index = 0; index < 2100; index += 1) {
    child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: `command-${index}` } }) + "\n");
  }
  child.emit("close", 0, null);
  assert.equal(database.messages.length, 1999);
  assert.match(database.messages.at(-1).body, /retention budget/);
  assert.equal(database.getRun("budget-run").status, "completed");
});

test("reserves a final assistant segment after the item cap is reached", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun({ ...codexRun("final-budget-run"), provider: "claude" });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("final-budget-run") });
  for (let index = 0; index < 2000; index += 1) {
    child.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: `tool-${index}` }] } }) + "\n");
  }
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Final segment" } } }) + "\n");
  child.emit("close", 0, null);
  assert.equal(database.getRun("final-budget-run").status, "completed");
  assert.ok(database.messages.length <= 2000);
  assert.ok(database.messages.some((message) => message.body === "Final segment"));
});

test("aggregate event refusal does not crash a streaming run", async () => {
  const database = fakeDatabase();
  database.appendRunEvent = () => null;
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child, checkpointIntervalMs: Date.now() + 60_000 });
  database.createRun({ ...codexRun("aggregate-stream-run"), provider: "claude" });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("aggregate-stream-run") });
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "hello" } } }) + "\n");
  child.emit("close", 0, null);
  assert.equal(database.getRun("aggregate-stream-run").status, "completed");
});

for (const provider of ["codex", "claude"]) {
  test(`${provider} quota-refused usage cannot interrupt provider output or terminal state`, async () => {
    const database = fakeDatabase();
    const originalUpdate = database.updateRun.bind(database);
    let refused = 0;
    database.updateRun = (id, patch) => {
      if (patch.inputTokens !== undefined || patch.costUsd !== undefined) {
        refused += 1;
        throw Object.assign(new Error("retained quota"), { statusCode: 507 });
      }
      return originalUpdate(id, patch);
    };
    const child = fakeChild();
    const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
    const run = database.createRun({ ...codexRun(`usage-${provider}`), provider });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    const usage = provider === "codex"
      ? { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 7 } }
      : { type: "result", usage: { input_tokens: 12, output_tokens: 7 }, total_cost_usd: 0.02 };
    assert.doesNotThrow(() => child.stdout.write(`${JSON.stringify(usage)}\n`));
    child.stdout.write(`${JSON.stringify(provider === "codex"
      ? { type: "item.completed", item: { type: "agent_message", text: "after usage" } }
      : { type: "stream_event", event: { delta: { type: "text_delta", text: "after usage" } } })}\n`);
    child.emit("close", 0, null);
    assert.equal(refused, 1);
    assert.equal(database.getRun(run.id).status, "completed");
    assert.ok(database.messages.some((message) => message.body.includes("after usage")));
  });
}

test("unexpected usage persistence errors fail only the owned provider run", async () => {
  const database = fakeDatabase();
  const originalUpdate = database.updateRun.bind(database);
  database.updateRun = (id, patch) => {
    if (patch.inputTokens !== undefined) throw Object.assign(new Error("usage I/O failed"), { statusCode: 500 });
    return originalUpdate(id, patch);
  };
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("usage-io-error"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  assert.doesNotThrow(() => child.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}\n`));
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.emit("close", 0, null);
  assert.equal(database.getRun(run.id).status, "failed");
  assert.match(database.getRun(run.id).error, /usage I\/O failed/);
});

test("quota-refused transcript writes mark omission while replay-only stdout loss does not", async () => {
  for (const scenario of ["stdout", "tool", "tool-cancel", "assistant-message", "assistant-delta"]) {
    const database = fakeDatabase();
    const child = fakeChild();
    const provider = scenario === "assistant-delta" ? "claude" : "codex";
    const run = { ...codexRun(`quota-${scenario}`), provider };
    database.createRun(run);
    const full = Object.assign(new Error("Retained history is full"), { statusCode: 507 });
    database.addMessage = () => { throw full; };
    database.upsertMessage = () => { throw full; };
    database.appendRunEventWithMessage = () => ({ event: null, message: null });
    database.finishRun = (id, patch, transcriptMessage) => {
      const next = { ...database.getRun(id), ...patch, transcriptOmitted: transcriptMessage ? true : database.getRun(id).transcriptOmitted };
      database.runs.set(id, next);
      return { run: next, message: null };
    };
    const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun(run.id) });
    database.appendRunEvent = () => null;
    const line = scenario === "stdout" ? null : scenario.startsWith("tool")
      ? { type: "item.completed", item: { type: "command_execution", command: "echo hello" } }
      : scenario === "assistant-message"
        ? { type: "item.completed", item: { type: "agent_message", text: "answer" } }
        : { type: "stream_event", event: { delta: { type: "text_delta", text: "answer" } } };
    child.stdout.write(scenario === "stdout" ? "malformed output\n" : `${JSON.stringify(line)}\n`);
    assert.equal(Boolean(database.getRun(run.id).transcriptOmitted), scenario !== "stdout",
      `${scenario} must distinguish replay loss from transcript loss before process exit`);
    if (scenario === "tool-cancel") {
      const stopped = manager.stop(run.id);
      child.emit("close", null, "SIGTERM");
      await stopped;
    } else child.emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, scenario === "tool-cancel" ? "stopped" : "completed");
    assert.equal(Boolean(database.getRun(run.id).transcriptOmitted), scenario !== "stdout");
  }
});

test("a terminal run still notifies connected clients when its event cannot be retained", async () => {
  const database = fakeDatabase();
  const published = [];
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: (event) => published.push(event), spawnProcess: () => child });
  database.createRun(codexRun("terminal-at-quota"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("terminal-at-quota") });
  database.appendRunEvent = () => null;
  child.emit("close", 0, null);
  assert.equal(database.getRun("terminal-at-quota").status, "completed");
  assert.ok(published.some((event) => event.type === "run.event" && event.payload?.type === "run.completed"
    && event.payload?.transient === true && event.runId === "terminal-at-quota"));
});

test("queued siblings defer after output exhausts quota, then resume or cancel safely", async () => {
  const database = fakeDatabase();
  let room = true;
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  database.canLaunchRun = () => room;
  database.createRun(codexRun("first"));
  database.createRun({ ...codexRun("second"), conversationId: "conv-2", worktreePath: "/tmp/second" });
  database.getConversation = (id) => ({ id, worktreePath: id === "conv-1" ? "/tmp/project" : "/tmp/second" });
  const children = [];
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => {
    const child = fakeChild(); children.push(child); return child;
  } });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("first") });
  await manager.schedule({ conversation: database.getConversation("conv-2"), run: database.getRun("second") });
  room = false;
  children[0].emit("close", 0, null);
  assert.equal(database.getRun("first").status, "completed");
  assert.equal(database.getRun("second").status, undefined);
  assert.equal(children.length, 1, "queued sibling spawned after its budget was spent");
  room = true;
  manager.resumeQueued();
  for (let retry = 0; children.length < 2 && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 2);
  assert.equal(database.getRun("second").status, "running");
  children[1].emit("close", 0, null);

  database.createRun({ ...codexRun("cancelled"), conversationId: "conv-2", worktreePath: "/tmp/second" });
  room = false;
  await manager.schedule({ conversation: database.getConversation("conv-2"), run: database.getRun("cancelled") });
  assert.equal(await manager.stop("cancelled"), true);
  room = true;
  manager.resumeQueued();
  assert.equal(children.length, 2, "cancelled queued run was launched after capacity returned");
  assert.equal(database.getRun("cancelled").status, "stopped");
});

test("a failed WAL checkpoint during child-close drainage defers the queued run until disk recovery", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-admission-checkpoint-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  const database = createOutrightDatabase({ filename });
  database.updateSettings({ maxConcurrentRuns: 1, maxRetainedMiB: 64 });
  const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
    title: "Checkpoint admission", provider: "codex" });
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  const originalStat = fs.lstatSync;
  const originalPragma = Database.prototype.pragma;
  let checkpoints = 0;
  let first;
  let second;
  try {
    first = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "first" });
    second = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "second" });
    await manager.schedule({ conversation, run: first });
    await manager.schedule({ conversation, run: second });
    assert.equal(children.length, 1);

    fs.lstatSync = (part, ...args) => {
      const info = originalStat(part, ...args);
      return part === filename ? new Proxy(info, { get(target, key) {
        return key === "blocks" ? 1024 * 1024 : Reflect.get(target, key, target);
      } }) : info;
    };
    Database.prototype.pragma = function (command, ...args) {
      if (command === "wal_checkpoint(TRUNCATE)") {
        checkpoints += 1;
        throw Object.assign(new Error("injected WAL checkpoint failure"), { code: "SQLITE_FULL" });
      }
      return originalPragma.call(this, command, ...args);
    };
    children[0].emit("close", 0, null);
    assert.equal(database.getRun(first.id).status, "completed");
    assert.equal(database.getRun(second.id).status, "queued");
    assert.equal(children.length, 1, "checkpoint failure launched the queued provider");
    await new Promise((resolve) => setTimeout(resolve, 150)); // Exercise the armed disk retry.
    assert.equal(checkpoints, 1, "checkpoint failure caused a synchronous retry storm");
    assert.equal(database.getRun(second.id).status, "queued");

    fs.lstatSync = originalStat;
    Database.prototype.pragma = originalPragma;
    const deadline = Date.now() + 1500;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "timer wake did not retry the retained queued run after disk recovery");
    assert.equal(database.getRun(second.id).status, "running");
    children[1].emit("close", 0, null);
    assert.equal(database.getRun(second.id).status, "completed");
  } finally {
    fs.lstatSync = originalStat;
    Database.prototype.pragma = originalPragma;
    if (manager.activeRuns().includes(first?.id)) children[0]?.emit("close", 0, null);
    if (manager.activeRuns().includes(second?.id)) children[1]?.emit("close", 0, null);
    await manager.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed storage stat during child-close and timer drainage preserves the queued run", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-admission-stat-"));
  const filename = path.join(realpathSync(directory), "outright.db");
  const database = createOutrightDatabase({ filename });
  database.updateSettings({ maxConcurrentRuns: 1 });
  const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory,
    title: "Storage stat admission", provider: "codex" });
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture" }),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  const originalStat = fs.lstatSync;
  let failedStats = 0;
  let first;
  let second;
  try {
    first = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "first" });
    second = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "second" });
    await manager.schedule({ conversation, run: first });
    await manager.schedule({ conversation, run: second });
    assert.equal(children.length, 1);
    fs.lstatSync = (part, ...args) => {
      if (part === filename) {
        failedStats += 1;
        throw Object.assign(new Error("injected storage read failure"), { code: "EIO" });
      }
      return originalStat(part, ...args);
    };
    children[0].emit("close", 0, null);
    assert.equal(database.getRun(first.id).status, "completed", "storage measurement changed the exiting run's outcome");
    assert.equal(database.getRun(second.id).status, "queued");
    assert.equal(children.length, 1, "unknown storage usage launched the waiting provider");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(failedStats >= 2, "the bounded timer did not retry the unknown measurement");
    assert.equal(database.getRun(second.id).status, "queued", "timer wake lost the queued run");
    fs.lstatSync = originalStat;
    const deadline = Date.now() + 1500;
    while (children.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 2, "the bounded retry did not launch after storage recovery");
    assert.equal(database.getRun(second.id).status, "running");
    children[1].emit("close", 0, null);
    assert.equal(database.getRun(second.id).status, "completed");
  } finally {
    fs.lstatSync = originalStat;
    if (manager.activeRuns().includes(first?.id)) children[0]?.emit("close", 0, null);
    if (manager.activeRuns().includes(second?.id)) children[1]?.emit("close", 0, null);
    await manager.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unknown journal usage retries a queued launch and leaves cancellation terminal", async () => {
  const database = fakeDatabase();
  let measurable = false;
  database.canLaunchRun = () => measurable;
  database.capacity = () => ({ diskUsageStatus: measurable ? "measured" : "unknown" });
  const cancelled = database.createRun(codexRun("journal-cancelled"));
  const waiting = database.createRun(codexRun("journal-waiting"));
  const children = [];
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => {
    const child = fakeChild(); children.push(child); return child;
  } });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: cancelled });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: waiting });
  assert.equal(children.length, 0);
  assert.equal(await manager.stop(cancelled.id), true);
  measurable = true;
  const deadline = Date.now() + 1000;
  while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 1, "journal access recovered without a new request but queue did not drain");
  assert.equal(database.getRun(cancelled.id).status, "stopped");
  assert.equal(database.getRun(waiting.id).status, "running");
  children[0].emit("close", 0, null);
  await manager.shutdown();
});

test("journal access recovered between admission and capacity reads still wakes the queue", async () => {
  const database = fakeDatabase();
  let attempts = 0;
  database.canLaunchRun = () => ++attempts > 1;
  database.capacity = () => ({ diskUsageStatus: "measured", availableForNewWorkBytes: 1024 * 1024 });
  const run = database.createRun(codexRun("journal-race"));
  const children = [];
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => {
    const child = fakeChild(); children.push(child); return child;
  } });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  assert.equal(children.length, 0);
  const deadline = Date.now() + 1000;
  while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 1, "a resolved journal access race stranded the queued run");
  children[0].emit("close", 0, null);
  await manager.shutdown();
});

test("capacity spent during asynchronous capability setup cannot authorize a queued launch", async () => {
  const database = fakeDatabase();
  let room = true;
  let release;
  const capability = new Promise((resolve) => { release = resolve; });
  database.canLaunchRun = () => room;
  const run = database.createRun(codexRun("late-budget"));
  const children = [];
  const manager = createAgentManager({ database, publish: () => {}, launchCommand: () => capability,
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  await new Promise((resolve) => setTimeout(resolve, 0));
  room = false;
  release({ executable: process.execPath, args: [], display: "test", handshakePath: "", ownsDescendants: true });
  await scheduled;
  assert.equal(children.length, 0);
  assert.equal(database.getRun(run.id).status, undefined, "deferred run crossed the durable launch transition");
  room = true;
  manager.resumeQueued();
  for (let retry = 0; children.length < 1 && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(children.length, 1);
  children[0].emit("close", 0, null);
});

test("unknown usage after async launch preparation retries without a new request", async () => {
  const database = fakeDatabase();
  let measurable = true;
  let release;
  let validations = 0;
  let launchPreparations = 0;
  const capability = new Promise((resolve) => { release = resolve; });
  const command = { executable: process.execPath, args: [], display: "test", handshakePath: "", ownsDescendants: true };
  database.canLaunchRun = () => measurable;
  database.capacity = () => ({ diskUsageStatus: measurable ? "measured" : "unknown",
    availableForNewWorkBytes: measurable ? 1024 * 1024 : 0 });
  const first = database.createRun(codexRun("late-unknown"));
  const cancelled = database.createRun(codexRun("late-unknown-cancelled"));
  const children = [];
  const manager = createAgentManager({ database, publish: () => {},
    validateConversation: async () => { validations += 1; return () => {}; },
    launchCommand: () => (++launchPreparations === 1 ? capability : command),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
    await new Promise((resolve) => setImmediate(resolve));
    await manager.schedule({ conversation: database.getConversation("conv-1"), run: cancelled });
    measurable = false;
    release(command);
    await scheduled;
    assert.equal(database.getRun(first.id).status, undefined, "unknown usage crossed the durable launch transition");
    assert.equal(children.length, 0);
    assert.equal(await manager.stop(cancelled.id), true);
    measurable = true;
    const deadline = Date.now() + 1000;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 1, "the final admission deferral stranded a recoverable queued run");
    assert.equal(database.getRun(first.id).status, "running");
    assert.equal(database.getRun(cancelled.id).status, "stopped");
    assert.equal(validations, 2, "retry skipped authorization revalidation");
    assert.equal(launchPreparations, 2, "the deferred run was not prepared exactly twice");
    children[0].emit("close", 0, null);
  } finally { await manager.shutdown(); }
});

test("storage read failure after async launch preparation defers and revalidates on retry", async () => {
  const database = fakeDatabase();
  let fault = false;
  let release;
  let validations = 0;
  const capability = new Promise((resolve) => { release = resolve; });
  const failure = Object.assign(new Error("injected SQLite read failure"), { code: "SQLITE_IOERR_READ" });
  database.canLaunchRun = () => { if (fault) throw failure; return true; };
  database.capacity = () => { if (fault) throw failure; return { diskUsageStatus: "measured", availableForNewWorkBytes: 1024 * 1024 }; };
  const run = database.createRun(codexRun("late-storage-read"));
  const children = [];
  let preparations = 0;
  const command = { executable: process.execPath, args: [], display: "test", handshakePath: "", ownsDescendants: true };
  const manager = createAgentManager({ database, publish: () => {},
    validateConversation: async () => { validations += 1; return () => {}; },
    launchCommand: () => (++preparations === 1 ? capability : command),
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; } });
  try {
    const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
    await new Promise((resolve) => setImmediate(resolve));
    fault = true;
    release(command);
    await scheduled;
    assert.equal(database.getRun(run.id).status, undefined, "a failed storage read terminalized queued work");
    assert.equal(children.length, 0, "a failed storage read launched a provider");
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(children.length, 0, "a timer wake bypassed the storage failure");
    fault = false;
    const deadline = Date.now() + 1500;
    while (!children.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(children.length, 1, "bounded retry did not resume after storage recovery");
    assert.equal(validations, 2, "retry skipped authorization revalidation");
    children[0].emit("close", 0, null);
  } finally { await manager.shutdown(); }
});

test("many assistant segments share one durable transcript byte budget", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("byte-budget-run"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.getRun("byte-budget-run") });
  for (let index = 0; index < 40; index += 1) {
    child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: `${index}:${"x".repeat(512 * 1024)}` } }) + "\n");
  }
  child.emit("close", 0, null);
  const bytes = database.messages.reduce((sum, message) => sum + Buffer.byteLength(message.body) + Buffer.byteLength(JSON.stringify(message.payload)), 0);
  assert.ok(bytes <= 16 * 1024 * 1024);
  assert.equal(database.messages.some((message) => /retention budget/.test(message.body)), true);
  assert.equal(database.getRun("byte-budget-run").status, "completed");
});

test("near the item cap, real SQLite transcript rows stay within the retained byte budget", { timeout: 30000 }, async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "outright-transcript-rows-"));
  const filename = path.join(directory, "outright.db");
  const database = createOutrightDatabase({ filename });
  let manager;
  try {
    const conversation = database.createConversation({ projectId: "p", worktreeId: "w", worktreePath: directory, title: "Transcript budget", provider: "codex" });
    const run = database.createRun({ conversationId: conversation.id, provider: "codex", approvalPolicy: "read-only", prompt: "produce many items" });
    const child = fakeChild();
    manager = createAgentManager({ database, publish: () => {},
      launchCommand: () => ({ executable: process.execPath, args: [], display: "fixture", ownsDescendants: false }),
      spawnProcess: () => child });
    await manager.schedule({ conversation, run });
    const item = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "x".repeat(8300) } }) + "\n";
    for (let index = 0; index < RESOURCE_BUDGETS.maxRunTranscriptItems; index += 1) child.stdout.write(item);
    child.emit("close", 0, null);
    assert.equal(database.getRun(run.id).status, "completed");
    assert.equal(Boolean(database.getRun(run.id).transcriptOmitted), true);

    const probe = new Database(filename, { readonly: true });
    try {
      const rows = probe.prepare(`SELECT COUNT(*) AS items, SUM(128 + octet_length(id) + octet_length(conversation_id)
        + octet_length(role) + octet_length(kind) + octet_length(body) + octet_length(payload)
        + octet_length(created_at)) AS bytes FROM messages WHERE conversation_id = ?`).get(conversation.id);
      assert.ok(rows.items <= RESOURCE_BUDGETS.maxRunTranscriptItems);
      assert.ok(rows.bytes <= RESOURCE_BUDGETS.maxRunTranscriptBytes,
        `durable transcript charged ${rows.bytes} bytes against ${RESOURCE_BUDGETS.maxRunTranscriptBytes}`);
      assert.ok(probe.prepare("SELECT bytes FROM retained_usage WHERE id = 1").get().bytes >= rows.bytes,
        "aggregate accounting still includes the bounded transcript rows");
    } finally { probe.close(); }
  } finally {
    await manager?.shutdown();
    await database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persists partial transcript output before the provider exits", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });
  child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Partial answer" } }) + "\n");
  // The run is still active, yet the completed segment is already durable.
  assert.deepEqual(database.messages.map((message) => message.body), ["Partial answer"]);
  assert.deepEqual(manager.activeRuns(), ["run-1"]);
});

test("checkpoints Claude delta-only output durably without duplicating it", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Partial" } } }) + "\n");
  // The first delta of a segment flushes immediately, so a crash right after a
  // stream starts still leaves a durable, inspectable checkpoint.
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].body, "Partial");
  assert.equal(database.messages[0].id, "run-1:1");

  // Small follow-up deltas coalesce instead of rewriting the transcript, and
  // a byte-bounded batch flushes one updated checkpoint under the same id.
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: " answer" } } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: ` ${"x".repeat(8192)}` } } }) + "\n");

  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].id, "run-1:1");
  assert.equal(database.messages[0].body, `Partial answer ${"x".repeat(8192)}`);
  assert.deepEqual(manager.activeRuns(), ["run-1"]);
});

test("bounds checkpoint writes and write amplification for high-delta streams", async () => {
  const database = fakeDatabase();
  const upserts = [];
  const originalUpsert = database.upsertMessage.bind(database);
  database.upsertMessage = (input) => { upserts.push(input); return originalUpsert(input); };
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child, checkpointMinBytes: 4096, checkpointIntervalMs: 500 });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  const deltas = 10_000;
  const chunk = "x".repeat(100);
  for (let index = 0; index < deltas; index += 1) {
    child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: chunk } } }) + "\n");
  }
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const totalBytes = deltas * 100;
  const writtenBytes = upserts.reduce((sum, message) => sum + Buffer.byteLength(message.body), 0);
  // One write per ~4 KiB of new stream bytes (plus the first flush), never
  // one per delta; cumulative rewritten bytes stay bounded, not quadratic
  // per token.
  assert.ok(upserts.length <= 400, `expected at most 400 checkpoint writes, got ${upserts.length}`);
  assert.ok(writtenBytes <= 192 * 1024 * 1024, `expected bounded cumulative writes, got ${writtenBytes}`);
  // Exact-once final content: the terminal commit lands on the same message id.
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].id, "run-1:1");
  assert.equal(Buffer.byteLength(database.messages[0].body), totalBytes);
  assert.equal(database.getRun("run-1").status, "completed");
});

test("flushes a stalled sub-threshold delta tail after the checkpoint interval", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child, checkpointMinBytes: 4096, checkpointIntervalMs: 50 });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "first" } } }) + "\n");
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].body, "first");

  // A sub-threshold tail with no further deltas must still become durable
  // within the checkpoint interval via the coalescing timer, not only when
  // the next delta happens to arrive.
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: " second" } } }) + "\n");
  assert.equal(database.messages[0].body, "first", "the tail coalesces in memory first");
  // Poll with a deadline instead of a fixed sleep so CPU contention cannot
  // flake the 50 ms coalescing-timer assertion.
  const deadline = Date.now() + 1000;
  while (database.messages[0].body !== "first second" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].body, "first second");
  assert.equal(database.messages[0].id, "run-1:1");
  assert.deepEqual(manager.activeRuns(), ["run-1"]);
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(database.getRun("run-1").status, "completed");
});

test("keeps every streamed byte in exactly one durable-prefix or live-tail owner", async () => {
  const database = fakeDatabase();
  const operations = [];
  const originalUpsert = database.upsertMessage.bind(database);
  database.upsertMessage = (message) => {
    operations.push(`persist:${message.body}`);
    return originalUpsert(message);
  };
  const originalAtomicCheckpoint = database.appendRunEventWithMessage.bind(database);
  database.appendRunEventWithMessage = (runId, type, payload, message) => {
    operations.push(`persist:${message.body}`);
    return originalAtomicCheckpoint(runId, type, payload, message);
  };
  const child = fakeChild();
  const published = [];
  const manager = createAgentManager({ database, publish: (event) => {
    published.push(event);
    if (event.type === "run.event" && event.payload?.type === "assistant.delta") operations.push(`delta:${event.payload.payload.text}`);
  }, spawnProcess: () => child, checkpointMinBytes: 5, checkpointIntervalMs: 40 });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });
  published.length = 0;

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "A" } } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "bcde" } } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "f" } } }) + "\n");
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "g" } } }) + "\n");
  const timerDeadline = Date.now() + 1000;
  while (database.messages[0]?.body !== "Abcdefg" && Date.now() < timerDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(database.messages[0]?.body, "Abcdefg", "the timer advances the durable prefix");
  assert.deepEqual(operations.slice(0, 2), ["persist:A", "delta:A"], "a due checkpoint commits before its durable delta event");
  assert.equal(published.some((event) => event.type === "message.created"), false, "intermediate checkpoints do not duplicate live deltas in the UI");

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "h" } } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  let durableBody = "";
  let streamingText = "";
  let expectedBody = "";
  const relevant = published.filter((event) => event.type === "message.created"
    || (event.type === "run.event" && ["assistant.delta", "assistant.message"].includes(event.payload?.type)));
  for (const event of relevant) {
    if (event.type === "run.event" && event.payload.type === "assistant.delta") {
      expectedBody += event.payload.payload.text ?? "";
    }
    if (event.type === "message.created") durableBody = event.payload.body;
    streamingText = streamingTextAfterRuntimeEvent(streamingText, event);
    assert.equal(`${durableBody}${streamingText}`, expectedBody, `assistant bytes are exact after ${event.type === "run.event" ? event.payload.type : event.type}`);
  }
  assert.equal(expectedBody, "Abcdefgh");
  assert.equal(database.messages[0].body, expectedBody, "the terminal checkpoint remains exact");
});

test("stops checkpoint rewrites after the transcript cap is durably flushed", async () => {
  const database = fakeDatabase();
  const upserts = [];
  const originalUpsert = database.upsertMessage.bind(database);
  database.upsertMessage = (input) => { upserts.push(input); return originalUpsert(input); };
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child, checkpointMinBytes: 4096, checkpointIntervalMs: 500 });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  // Stream well past the 1 MiB transcript cap: discarded deltas after the cap
  // must not keep rewriting the capped body.
  const chunk = "x".repeat(100);
  const totalDeltas = 20_000; // 2,000,000 stream bytes vs a 1 MiB cap
  let cappedAtIndex = -1;
  let streamBytes = 0;
  for (let index = 0; index < totalDeltas; index += 1) {
    child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: chunk } } }) + "\n");
    streamBytes += chunk.length;
    if (cappedAtIndex < 0 && streamBytes > 1024 * 1024) cappedAtIndex = upserts.length;
  }
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const postCapUpserts = upserts.length - cappedAtIndex;
  const writtenBytes = upserts.reduce((sum, message) => sum + Buffer.byteLength(message.body), 0);
  assert.ok(postCapUpserts <= 1, `expected at most one post-cap checkpoint write, got ${postCapUpserts}`);
  assert.ok(writtenBytes <= 192 * 1024 * 1024, `expected bounded cumulative writes, got ${writtenBytes}`);
  // Exact-once final content: the capped body plus the truncation marker.
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].id, "run-1:1");
  assert.ok(database.messages[0].body.endsWith("[Output truncated by Outright at 1 MiB]"));
  assert.ok(Buffer.byteLength(database.messages[0].body) <= 1024 * 1024 + Buffer.byteLength("\n\n[Output truncated by Outright at 1 MiB]"));
  assert.equal(database.getRun("run-1").status, "completed");
});

test("commits the final transcript checkpoint with terminal run state", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });
  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "Final segment" } } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(database.finishes.length, 1);
  assert.equal(database.finishes[0].transcriptMessage.body, "Final segment");
  assert.equal(database.getRun("run-1").status, "completed");
  assert.deepEqual(database.messages.map((message) => message.body), ["Final segment"]);
});

// Regression: checkpoints used to trim the assembled body before persisting,
// so a crash after a checkpoint recovered altered text — leading indentation
// and partial trailing whitespace were irreversibly lost.
test("persists streamed assistant edge whitespace exactly at checkpoints", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "  indented start\n" } } }) + "\n");
  // The first delta of a segment flushes immediately, so this checkpoint is
  // exactly what a restart would recover.
  assert.equal(database.messages.length, 1);
  assert.equal(database.messages[0].body, "  indented start\n", "the checkpoint must preserve leading indentation and the trailing newline");

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "tail " } } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(database.getRun("run-1").status, "completed");
  assert.equal(database.messages[0].body, "  indented start\ntail ", "the final commit must preserve the partial trailing space");
});

// Regression (PR remediation round 2): after the trim removal, a body of pure
// whitespace (stray "\n\n" deltas between tool calls) was persisted and
// recovered as an empty-looking transcript bubble. Only entirely-whitespace
// bodies are suppressed; text-bearing content is stored byte-for-byte.
test("suppresses a whitespace-only assistant body without trimming text", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun({ ...codexRun("run-1"), provider: "claude" });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  child.stdout.write(JSON.stringify({ type: "stream_event", event: { delta: { type: "text_delta", text: "\n\n" } } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(database.messages, [], "an entirely-whitespace body is not persisted as a transcript message");
  assert.equal(database.getRun("run-1").status, "completed");
});

test("records the provider pid while running and clears it at finish", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  child.pid = 4321;
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });
  assert.equal(database.getRun("run-1").pid, 4321);
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(database.getRun("run-1").pid, null);
});

test("stop signals the process tree and resolves after termination", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.getRun("run-1") });

  const stopping = manager.stop("run-1");
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.emit("close", 137, "SIGTERM");
  assert.equal(await stopping, true);
  assert.equal(database.getRun("run-1").status, "stopped");
});

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

for (const change of ["move", "revoke", "mismatch"]) {
  test(`queued runs revalidate execution authorization after ${change}`, async () => {
    const database = fakeDatabase({ id: "conv-1", projectId: "A", worktreeId: "A", worktreePath: "/tmp/A" });
    let trusted = true;
    const children = [];
    const manager = createAgentManager({
      database, publish: () => {},
      validateConversation: async (target) => {
        if (target.projectId !== "A" || target.worktreePath !== "/tmp/A") throw new Error("Invalid worktree identity");
        return () => { if (!trusted) throw new Error("Project trust is required"); };
      },
      spawnProcess: () => { const child = fakeChild(); children.push(child); return child; },
    });
    for (const id of ["first", "queued"]) {
      const run = database.createRun(codexRun(id));
      await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    }
    if (change === "revoke") trusted = false;
    else database.updateConversation("conv-1", change === "move" ? { projectId: "B", worktreeId: "B", worktreePath: "/tmp/B" } : { worktreePath: "/tmp/B" });
    children[0].emit("close", 0, null);
    await turn();
    assert.equal(children.length, 1, "the queued run must not spawn");
    assert.equal(database.getRun("queued").status, "failed");
    assert.match(database.getRun("queued").error, /trust|identity|target changed/);
    assert.deepEqual(manager.activeRuns(), []);
  });
}

test("queued runs cannot retarget even when both worktrees independently validate", async () => {
  const database = fakeDatabase({ id: "conv-1", projectId: "A", worktreeId: "A", worktreePath: "/tmp/A" });
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  const children = [];
  const manager = createAgentManager({
    database,
    publish: () => {},
    validateConversation: async () => () => {},
    spawnProcess: () => { const child = fakeChild(); children.push(child); return child; },
  });
  const first = database.createRun(codexRun("first"));
  const queued = database.createRun(codexRun("queued"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: first });
  await manager.schedule({ conversation: database.getConversation("conv-1"), run: queued });

  database.updateConversation("conv-1", { projectId: "B", worktreeId: "B", worktreePath: "/tmp/B" });
  children[0].emit("close", 0, null);
  await turn();

  assert.equal(children.length, 1, "the queued run never spawns in the new valid target");
  assert.equal(database.getRun("queued").worktreePath, "/tmp/A");
  assert.equal(database.getRun("queued").status, "failed");
  assert.match(database.getRun("queued").error, /target changed/);
});

test("validation reserves capacity and cancellation prevents a late spawn", async () => {
  const database = fakeDatabase();
  database.getSettings = () => ({ maxConcurrentRuns: 1 });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let spawns = 0;
  const manager = createAgentManager({ database, publish: () => {}, validateConversation: () => gate, spawnProcess: () => { spawns++; return fakeChild(); } });
  const run = database.createRun(codexRun("pending"));
  const scheduling = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  assert.deepEqual(manager.activeRuns(), ["pending"]);
  const stopping = manager.stop(run.id);
  release();
  await Promise.all([scheduling, stopping]);
  assert.equal(spawns, 0);
  assert.equal(database.getRun(run.id).status, "stopped");
});

test("a target moved during asynchronous validation never spawns", async () => {
  const database = fakeDatabase();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let spawns = 0;
  const manager = createAgentManager({ database, publish: () => {}, validateConversation: () => gate, spawnProcess: () => { spawns++; return fakeChild(); } });
  const run = database.createRun(codexRun("pending"));
  const scheduling = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  database.updateConversation("conv-1", { worktreePath: "/tmp/changed" });
  release();
  await scheduling;
  assert.equal(spawns, 0);
  assert.equal(database.getRun(run.id).status, "failed");
  assert.match(database.getRun(run.id).error, /target changed/);
});

for (const action of ["stop", "shutdown"]) {
  test(`${action} waits for a descendant that ignores SIGTERM`, { skip: process.platform === "win32", timeout: 10000 }, async (t) => {
    const database = fakeDatabase();
    let child;
    let ownsDetachedGroup = false;
    const manager = createAgentManager({
      database, publish: () => {}, terminationGraceMs: 150, terminationTimeoutMs: 5000,
      // This injected process is deliberately not the Linux subreaper launch,
      // so retain the generic process-group liveness and escalation contract.
      launchCommand: (command) => ({ ...command, ownsDescendants: false }),
      spawnProcess: () => {
        const descendant = `process.on("SIGTERM", () => {}); process.send("ready"); setInterval(() => {}, 1000);`;
        const parent = `const fs = require("node:fs"); const {spawn} = require("node:child_process"); const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {stdio:["ignore","ignore","ignore","ipc"]}); fs.writeSync(3, ${JSON.stringify(`${LAUNCH_AUTHORIZED_CONTROL}\n`)}); child.once("message", () => setTimeout(() => process.stdout.write("ready\\n"), 10)); setInterval(() => {}, 1000);`;
        child = spawn(process.execPath, ["-e", parent], { detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
        return child;
      },
    });
    t.after(() => {
      try {
        if (ownsDetachedGroup) process.kill(-child.pid, "SIGKILL");
        else child?.kill("SIGKILL");
      } catch { /* The owned child already exited. */ }
    });
    const run = database.createRun(codexRun("tree"));
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    await once(child.stdout, "data");
    const ownGroup = processGroupId(process.pid);
    const childGroup = processGroupId(child.pid);
    ownsDetachedGroup = childGroup === child.pid && childGroup !== ownGroup;
    if (process.env.CI) console.error(`POSIX shutdown ownership: action=${action} test=${process.pid}/${ownGroup} child=${child.pid}/${childGroup} detached=${ownsDetachedGroup}`);
    assert.equal(ownsDetachedGroup, true, "the fixture must own a detached group distinct from the test runner before signaling it");
    let resolved = false;
    const stopping = (action === "stop" ? manager.stop(run.id) : manager.shutdown()).then(() => { resolved = true; });
    await once(child, "close");
    assert.equal(resolved, false, "provider close is not process-tree completion");
    assert.equal(database.getRun(run.id).status, "running");
    assert.ok(liveProcessGroupMembers(child.pid).length, "a live descendant keeps the detached group active");
    await stopping;
    assert.equal(database.getRun(run.id).status, "stopped");
    assert.deepEqual(liveProcessGroupMembers(child.pid), [], "stop waits for every executing group member");
    assert.deepEqual(manager.activeRuns(), []);
  });
}

test("a recovery retry explicitly starts a fresh provider session", async () => {
  const database = fakeDatabase({ id: "conv-1", worktreePath: "/tmp/project", providerSessionId: "session-9" });
  const spawnedArgs = [];
  const child = fakeChild();
  const manager = createAgentManager({
    database, publish: () => {},
    // Inspect the provider command directly; the default launch command wraps
    // it in the crash-safe launch wrapper.
    launchCommand: (command) => ({ ...command }),
    spawnProcess: (executable, args) => { spawnedArgs.push(args); return child; },
  });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run, forceFreshSession: true });
  assert.deepEqual(spawnedArgs[0].slice(0, 2), ["exec", "--json"]);
  assert.equal(spawnedArgs[0].includes("resume"), false);
  child.emit("close", 0, null);
});

test("a termination timeout retains ownership and does not drain queued work", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  let spawns = 0;
  const manager = createAgentManager({ database, publish: () => {}, terminationGraceMs: 0, terminationTimeoutMs: 40, spawnProcess: () => { spawns++; return child; } });
  for (const id of ["running", "queued"]) await manager.schedule({ conversation: database.getConversation("conv-1"), run: database.createRun(codexRun(id)) });
  await assert.rejects(manager.stop("running"), /did not terminate/);
  assert.equal(database.getRun("running").status, "running");
  assert.deepEqual(manager.activeRuns(), ["running"]);
  assert.equal(spawns, 1);
  await manager.stop("queued");
  child.emit("close", 137, "SIGKILL");
  assert.equal(await manager.stop("running"), true);
  assert.deepEqual(manager.activeRuns(), []);
});

// The crash-safe launch handshake: the run row reaches 'launching' before any
// spawn and 'running' with a durable pid before the provider is authorized,
// so every crash window reconciles to a provable state.
test("launch phases are durable before the provider is authorized", async () => {
  const database = fakeDatabase();
  // A single ordered event log proves the sequencing itself: a regression
  // that authorizes before the durable 'running' commit (the core crash-window
  // invariant) reorders entries here, which separate after-the-fact arrays
  // could never detect.
  const events = [];
  const originalUpdate = database.updateRun.bind(database);
  database.updateRun = (id, patch) => {
    if (patch.status) events.push(`update:${patch.status}`);
    return originalUpdate(id, patch);
  };
  const child = fakeChild();
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk) => { events.push(`authorize:${String(chunk).trim()}`); return originalWrite(chunk); };
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => { events.push("spawn"); return child; } });
  await manager.schedule({ conversation: { id: "conv-1", worktreePath: "/tmp/project" }, run: database.createRun(codexRun("run-1")) });

  assert.deepEqual(events, [
    "update:launching", // durable "possibly started" marker, before the spawn
    "spawn",             // spawnProcess is called with the marker committed
    "update:running",    // durable pid + running commit, before authorization
    "authorize:go",      // only now may the provider start side effects
  ], "the launch handshake must commit each phase before the next step");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(database.getRun("run-1").status, "completed");
});

test("schedule waits for the launch owner to acknowledge durable authorization", async () => {
  const database = fakeDatabase();
  const child = fakeChild({ autoAcknowledge: false });
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  let settled = false;
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run }).then((value) => {
    settled = true;
    return value;
  });

  for (let retry = 0; database.getRun(run.id).status !== "running" && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false, "a one-way go write is not proof that the launch owner authorized the provider");
  assert.equal(database.getRun(run.id).status, "running");

  child.stdio[3].write(`${LAUNCH_AUTHORIZED_CONTROL}\n`);
  await scheduled;
  assert.equal(settled, true);
  child.emit("close", 0, null);
});

test("provider stdout cannot merge with or forge launch authorization", async () => {
  const database = fakeDatabase();
  const child = fakeChild({ autoAcknowledge: false });
  const published = [];
  const manager = createAgentManager({ database, publish: (event) => published.push(event), spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  let settled = false;
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run }).then(() => { settled = true; });

  for (let retry = 0; database.getRun(run.id).status !== "running" && retry < 100; retry += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  child.stdout.write(`provider-prefix${LAUNCH_AUTHORIZED_CONTROL}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "provider data-plane output is never accepted as launch control");
  assert.equal(published.some((event) => event.payload?.payload?.text?.includes("provider-prefix")), true, "the merged line remains ordinary provider output");

  child.stdio[3].write(`${LAUNCH_AUTHORIZED_CONTROL}\n`);
  await scheduled;
  child.emit("close", 0, null);
});

test("shutdown is bounded when authorization acknowledgement never arrives", async () => {
  const database = fakeDatabase();
  const child = fakeChild({ autoAcknowledge: false });
  const writes = [];
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, ...args) => {
    writes.push(String(chunk));
    const written = originalWrite(chunk, ...args);
    if (String(chunk) === "stop\n") setImmediate(() => child.emit("close", null, "SIGTERM"));
    return written;
  };
  const manager = createAgentManager({
    database,
    publish: () => {},
    spawnProcess: () => child,
    launchCommand: (command) => ({ ...command, ownsDescendants: true }),
    terminationTimeoutMs: 250,
  });
  const run = database.createRun(codexRun("run-1"));
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });
  const deadline = Date.now() + 1000;
  while (!writes.includes("go\n") && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));

  await Promise.all([scheduled, manager.shutdown()]);
  assert.equal(writes.includes("stop\n"), true, "teardown is requested without waiting for the missing acknowledgement");
  assert.equal(database.getRun(run.id).status, "stopped");
  assert.deepEqual(manager.activeRuns(), []);
});

test("shutdown between the authorization write and owner acknowledgement still completes", async () => {
  const database = fakeDatabase();
  const child = fakeChild({ autoAcknowledge: false });
  const writes = [];
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, ...args) => {
    writes.push(String(chunk));
    if (process.platform === "win32" && String(chunk).includes("stop\n")) {
      // This fake owner has no Job Object. Model its control-pipe completion;
      // a real Windows supervisor is checked by the native fixture below.
      setImmediate(() => child.emit("close", 0, null));
    }
    return originalWrite(chunk, ...args);
  };
  child.kill = (signal) => {
    child.signals.push(signal);
    setImmediate(() => child.emit("close", null, signal));
    return true;
  };
  // This is an authorization race with a fake child. Keep launch capability
  // fake too: the Darwin default runs a real launchd self-test and bootout.
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
    launchCommand: (command) => ({ ...command, handshakePath: "", ownsDescendants: true }), terminationTimeoutMs: 1000 });
  const run = database.createRun(codexRun("run-1"));
  const scheduled = manager.schedule({ conversation: database.getConversation("conv-1"), run });

  const deadline = Date.now() + 1000;
  while (!writes.includes("go\n") && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes.includes("go\n"), true, "the launch reached the unacknowledged authorization boundary");

  await Promise.all([scheduled, manager.shutdown()]);
  assert.equal(database.getRun(run.id).status, "stopped");
  assert.deepEqual(manager.activeRuns(), []);
});

test("a failed running-state commit reaps the unauthorized wrapper before releasing the run", async () => {
  const database = fakeDatabase();
  const originalUpdate = database.updateRun.bind(database);
  database.updateRun = (id, patch) => {
    if (patch.status === "running") throw new Error("simulated launch persistence failure");
    return originalUpdate(id, patch);
  };
  const child = fakeChild();
  const writes = [];
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk) => { writes.push(String(chunk)); return originalWrite(chunk); };
  child.kill = (signal) => {
    child.signals.push(signal);
    setImmediate(() => child.emit("close", null, signal));
    return true;
  };
  const manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
    launchCommand: (command) => ({ ...command, handshakePath: "", ownsDescendants: true }), terminationTimeoutMs: 1000 });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });

  assert.equal(writes.includes("go\n"), false, "the provider is never authorized after the durable running commit fails");
  assert.deepEqual(child.signals, ["SIGKILL"], "the unauthorized wrapper is reaped before terminalization");
  assert.equal(database.getRun(run.id).status, "failed");
  assert.deepEqual(manager.activeRuns(), []);
});

test("shutdown racing the running-state commit never authorizes the provider", async () => {
  if (process.env.CI && process.platform !== "win32") {
    console.error(`POSIX shutdown race begin: test=${process.pid}/${processGroupId(process.pid)} parent=${process.ppid}`);
  }
  const database = fakeDatabase();
  const child = fakeChild();
  if (process.env.CI && process.platform !== "win32") console.error(`POSIX shutdown race fake child: pid=${child.pid ?? "none"} group=${child.pid ? processGroupId(child.pid) : "none"}`);
  const writes = [];
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk) => { writes.push(String(chunk)); return originalWrite(chunk); };
  child.kill = (signal) => {
    child.signals.push(signal);
    setImmediate(() => child.emit("close", null, signal));
    return true;
  };
  let manager;
  let shutdownPromise;
  const originalUpdate = database.updateRun.bind(database);
  database.updateRun = (id, patch) => {
    const updated = originalUpdate(id, patch);
    if (patch.status === "running" && !shutdownPromise) shutdownPromise = manager.shutdown();
    return updated;
  };
  manager = createAgentManager({ database, publish: () => {}, spawnProcess: () => child,
    launchCommand: (command) => ({ ...command, handshakePath: "", ownsDescendants: true }), terminationTimeoutMs: 1000 });
  const run = database.createRun(codexRun("run-1"));
  if (process.env.CI && process.platform !== "win32") console.error(`POSIX shutdown race scheduling: test=${process.pid}`);
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  if (process.env.CI && process.platform !== "win32") console.error(`POSIX shutdown race scheduled: test=${process.pid} childSignals=${child.signals.join(",")}`);
  await shutdownPromise;

  assert.equal(writes.includes("go\n"), false, "shutdown cannot authorize a provider after cancellation");
  assert.equal(database.getRun(run.id).status, "stopped");
  assert.deepEqual(manager.activeRuns(), []);
  if (process.env.CI && process.platform !== "win32") console.error("POSIX shutdown race complete: fake child had no process-group identity");
});

test("shutdown retains ownership when a closed supervisor leaves a stale handshake", async () => {
  const database = fakeDatabase();
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-stale-handshake-"));
  const handshakePath = path.join(root, "run-1.json");
  const child = fakeChild();
  // This fixture verifies durable handshake ownership. Keep the fake child
  // pid-less so it cannot signal any external process group. The real wrapper
  // and descendant tests below verify OS-visible tree termination separately.
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk) => {
    const written = originalWrite(chunk);
    if (String(chunk) === "stop\n") setImmediate(() => child.emit("close", null, "SIGTERM"));
    return written;
  };
  try {
    const manager = createAgentManager({
      database,
      publish: () => {},
      spawnProcess: () => child,
      launchDirectory: root,
      launchCommand: (command) => ({ ...command, handshakePath, ownsDescendants: true }),
      terminationTimeoutMs: 250,
    });
    const run = database.createRun(codexRun("run-1"));
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });
    writeFileSync(handshakePath, JSON.stringify({ authorized: true, processIdentity: "test:owned" }));

    await assert.rejects(manager.shutdown(), /Agent process tree did not terminate/);

    assert.deepEqual(child.signals, ["SIGTERM"], "shutdown still requests termination of its owned child");
    assert.equal(existsSync(handshakePath), true, "a closed child cannot erase the supervisor's durable ownership record");
    assert.equal(database.getRun(run.id).status, "running");
    assert.deepEqual(manager.activeRuns(), [run.id], "the run slot remains owned until the supervisor proves its complete tree is gone");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publishes durable assistant messages before the terminal run event", async () => {
  const database = fakeDatabase();
  const child = fakeChild();
  const published = [];
  const manager = createAgentManager({ database, publish: (event) => published.push(event), spawnProcess: () => child });
  const run = database.createRun(codexRun("run-1"));
  await manager.schedule({ conversation: database.getConversation("conv-1"), run });
  child.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Durable answer" } }) + "\n");
  child.emit("close", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const messageEvents = published.filter((event) => event.type === "message.created" && event.payload?.id === "run-1:1");
  assert.ok(messageEvents.length >= 1, "the persisted assistant message is published");
  const lastMessageIndex = published.findLastIndex((event) => event.type === "message.created" && event.payload?.id === "run-1:1");
  const terminalIndex = published.findIndex((event) => event.type === "run.event" && event.payload?.type === "run.completed");
  assert.ok(lastMessageIndex >= 0 && lastMessageIndex < terminalIndex, "the final durable message is visible before completion");
});

// Regression (platform-injectable): on Windows there is no owned process
// group, so stopping a run must tear down the wrapper's whole tree via the
// tree-aware taskkill mechanism instead of signaling only the leader.
test("windows termination tears down the provider tree with taskkill", () => {
  const calls = [];
  const run = (executable, args) => { calls.push([executable, ...args]); return { status: 0 }; };
  const child = { pid: 4242 };
  terminateTree(child, "SIGTERM", "win32", run);
  assert.deepEqual(calls, [["taskkill", "/PID", "4242", "/T", "/F"]], "the whole wrapper tree is terminated, not just the leader");

  // POSIX still signals the owned process group; a pid-less child falls back
  // to child.kill so injected fakes keep working.
  const signals = [];
  const kills = [];
  const fake = { pid: 99, kill: (signal) => signals.push(signal) };
  terminateTree(fake, "SIGTERM", "linux", run, (pid, signal) => kills.push([pid, signal]));
  assert.deepEqual(calls, [["taskkill", "/PID", "4242", "/T", "/F"]], "POSIX never shells out to taskkill");
  assert.deepEqual(signals, []);
  assert.deepEqual(kills, [[-99, "SIGTERM"]], "POSIX signals only the injected owned group");
  const pidLess = { kill: (signal) => signals.push(signal) };
  terminateTree(pidLess, "SIGTERM", "linux", run);
  assert.deepEqual(signals, ["SIGTERM"], "a pid-less child falls back to child.kill");
});

test("windows launch ACLs remove inherited broad access before handshakes are written", () => {
  const calls = [];
  hardenWindowsLaunchDirectory("C:\\Users\\owner\\AppData\\Local\\Outright\\launches", (...args) => {
    calls.push(args);
    return { status: 0 };
  }, { USERDOMAIN: "WORKSTATION", USERNAME: "owner" });
  assert.deepEqual(calls, [[
    "icacls",
    [
      "C:\\Users\\owner\\AppData\\Local\\Outright\\launches",
      "/inheritance:r",
      "/grant:r",
      "WORKSTATION\\owner:(OI)(CI)F",
      "*S-1-5-18:(OI)(CI)F",
      "*S-1-5-32-544:(OI)(CI)F",
      "/remove:g",
      "*S-1-1-0",
      "*S-1-5-11",
      "*S-1-5-32-545",
      "/C",
      "/Q",
    ],
    { stdio: "ignore" },
  ]]);
  assert.throws(
    () => hardenWindowsLaunchDirectory("C:\\launches", () => ({ status: 5 }), { USERNAME: "owner" }),
    /Unable to secure/,
  );
});

test("wrapper rejects an unsupervised provider that could escape through a detached descendant", { timeout: 10000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-wrapper-boundary-"));
  const handshakePath = path.join(root, "launch.json");
  const marker = path.join(root, "detached-descendant-pid");
  const provider = `const { spawn } = require("node:child_process"); const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(marker)}, String(child.pid)); child.unref();`;
  const child = spawn(process.execPath, ["-e", LAUNCH_WRAPPER_SOURCE, handshakePath, WRAPPER_OWNERSHIP_TOKEN, "-", process.execPath, "-e", provider], {
    stdio: ["pipe", "ignore", "ignore", "pipe"],
    env: { ...process.env, OUTRIGHT_TEST_DIRECT_WRAPPER: "" },
  });
  let timer;
  try {
    child.stdin.end("go\n");
    const [code] = await Promise.race([
      once(child, "close"),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Unsupervised wrapper did not reject promptly")), 5000); }),
    ]);
    assert.equal(code, 127, "unsupervised launch cannot appear to complete successfully");
    assert.equal(existsSync(marker), false, "the unsupervised provider did not create an escaped descendant");
    assert.equal(existsSync(handshakePath), false, "the rejected launch left no ownership claim");
  } finally {
    clearTimeout(timer);
    try { child.kill("SIGKILL"); } catch {}
    if (existsSync(marker)) {
      const descendantPid = Number(readFileSync(marker, "utf8"));
      if (Number.isSafeInteger(descendantPid) && descendantPid > 0) try { process.kill(descendantPid, "SIGKILL"); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
});

// The real launch wrapper must durably record its own pid and only start the
// provider after the runtime's authorization byte.
test("the launch wrapper records durable identity before authorization and cleans up on exit", { timeout: 20000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-launch-"));
  const launchDirectory = path.join(root, "launches");
  const marker = path.join(root, "provider-ran");
  const runId = "launch-run";
  const handshakePath = path.join(launchDirectory, `${runId}.json`);
  const provider = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`;
  const children = [];
  let detachedDescendantPid = null;
  // Fail fast with cleanup instead of hanging until the suite timeout leaks
  // processes and temp directories.
  const withDeadline = async (promise, label, kill = () => {}, timeoutMs = 5000) => {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); kill(); }
  };
  try {
    // Spawn the wrapper exactly as the runtime does, but never authorize:
    // closing stdin must exit it without running the provider.
    const child = spawn(process.execPath, wrapperArgs(handshakePath, process.execPath, "-e", provider), { detached: process.platform !== "win32", stdio: ["pipe", "ignore", "ignore", "pipe"] });
    children.push(child);
    const deadline = Date.now() + 10_000;
    while (!existsSync(handshakePath) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    const record = JSON.parse(readFileSync(handshakePath, "utf8"));
    assert.equal(record.pid, child.pid, "the wrapper records its own pid durably before anything can execute");
    assert.equal(record.authorized, false);
    assert.equal(record.ownershipToken, WRAPPER_OWNERSHIP_TOKEN);
    if (process.platform === "darwin") {
      const command = spawnSync("/bin/ps", ["-o", "command=", "-p", String(child.pid)], { encoding: "utf8" });
      assert.equal(command.status, 0);
      assert.equal(command.stdout.trim(), `outright-agent-${WRAPPER_OWNERSHIP_TOKEN}`, "the live macOS wrapper proves possession of the handshake token");
    }
    if (["linux", "darwin", "win32"].includes(process.platform)) {
      assert.equal(record.processIdentity?.startsWith(`${process.platform}:`), true, "the handshake binds ownership to the wrapper's immutable start identity");
    }

    child.stdin.end();
    await withDeadline(new Promise((resolve) => child.once("exit", resolve)), "unauthorized wrapper exit", () => { try { child.kill("SIGKILL"); } catch {} });
    assert.equal(existsSync(marker), false, "an unauthorized wrapper must never start the provider");
    assert.equal(existsSync(handshakePath), false, "the wrapper removes its handshake record when it exits unauthorized");

    // Authorized: the same wrapper starts the provider and passes the exit code.
    const marker2 = path.join(root, "provider-ran-2");
    const handshakePath2 = path.join(launchDirectory, "launch-run-2.json");
    const provider2 = `require("node:fs").writeFileSync(${JSON.stringify(marker2)}, "ran"); setTimeout(() => {}, 750);`;
    const child2 = spawn(process.execPath, wrapperArgs(handshakePath2, process.execPath, "-e", provider2), { detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore", "pipe"] });
    children.push(child2);
    const child2Exited = new Promise((resolve) => child2.once("exit", resolve));
    const deadline2 = Date.now() + 10_000;
    while (!existsSync(handshakePath2) && Date.now() < deadline2) await new Promise((resolve) => setTimeout(resolve, 10));
    const authorizationAcknowledged = once(child2.stdio[3], "data");
    child2.stdin.write("go\n");
    const [controlOutput] = await withDeadline(authorizationAcknowledged, "generic wrapper authorization acknowledgement");
    assert.equal(controlOutput.toString(), `${LAUNCH_AUTHORIZED_CONTROL}\n`, "the generic wrapper acknowledges only after it owns the authorized provider");
    if (process.platform === "darwin") {
      const outputPipes = ["stdout", "stderr"].map((stream) => `/tmp/outright-agent-com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}-${stream}.fifo`);
      const pipeDeadline = Date.now() + 5_000;
      while (!outputPipes.every(existsSync) && Date.now() < pipeDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(outputPipes.every((filename) => existsSync(filename) && lstatSync(filename).isFIFO()), true, "provider output uses kernel-bounded pipes rather than disk spools");
    }
    let authorizedRecord;
    while (Date.now() < deadline2) {
      try {
        const candidate = JSON.parse(readFileSync(handshakePath2, "utf8"));
        if (candidate.authorized) { authorizedRecord = candidate; break; }
      } catch { /* Atomic replacement may briefly move the file. */ }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (["linux", "darwin", "win32"].includes(process.platform)) {
      const identityPrefix = process.platform === "darwin" ? "darwin-process:" : `${process.platform}:`;
      assert.equal(authorizedRecord?.providerProcessIdentity?.startsWith(identityPrefix), true, "the authorized record binds the provider pid to its own boot-scoped start identity");
    } else {
      assert.equal(authorizedRecord?.providerProcessIdentity, undefined);
    }
    const code = await withDeadline(child2Exited, "authorized wrapper exit", () => { try { child2.kill("SIGKILL"); } catch {} }, 10_000);
    assert.equal(code, 0);
    assert.equal(existsSync(marker2), true, "the authorized wrapper starts the provider");
    if (process.platform === "win32") {
      const completedRecord = JSON.parse(readFileSync(handshakePath2, "utf8"));
      assert.equal(completedRecord.completed, true, "Windows preserves the empty Job Object proof for restart recovery");
    } else {
      assert.equal(existsSync(handshakePath2), false, "the handshake record is cleaned up after completion");
    }
    if (process.platform === "darwin") {
      assert.equal(existsSync(`/tmp/outright-agent-com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}-stdout.fifo`), false);
      assert.equal(existsSync(`/tmp/outright-agent-com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}-stderr.fifo`), false);
    }

    if (process.platform === "darwin") {
      // A provider can exit after launching a background descendant. The
      // wrapper is the durable process-group identity on macOS, so it must
      // retain its handshake until that descendant is gone rather than making
      // restart recovery permanently unverifiable.
      const descendantMarker = path.join(root, "background-descendant");
      const handshakePath4 = path.join(launchDirectory, "launch-run-4.json");
      const descendantSource = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
      const provider4 = [
        `const { spawn } = require("node:child_process");`,
        `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}], { detached: true, stdio: "ignore" });`,
        `require("node:fs").writeFileSync(${JSON.stringify(descendantMarker)}, String(child.pid));`,
        `child.unref();`,
      ].join("\n");
      const child4 = spawn(process.execPath, wrapperArgs(handshakePath4, process.execPath, "-e", provider4), {
        detached: true,
        stdio: ["pipe", "ignore", "ignore", "pipe"],
      });
      children.push(child4);
      const child4Exited = new Promise((resolve) => child4.once("exit", resolve));
      const deadline4 = Date.now() + 10_000;
      while (!existsSync(handshakePath4) && Date.now() < deadline4) await new Promise((resolve) => setTimeout(resolve, 10));
      child4.stdin.write("go\n");
      while (!existsSync(descendantMarker) && Date.now() < deadline4) await new Promise((resolve) => setTimeout(resolve, 10));
      const descendantPid = Number(readFileSync(descendantMarker, "utf8"));
      detachedDescendantPid = descendantPid;
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(child4.exitCode, null, "the wrapper retains the kernel coalition while a detached descendant is active");
      assert.equal(existsSync(handshakePath4), true, "the durable ownership record remains available for crash recovery");
      child4.stdin.write("stop\n");
      await withDeadline(child4Exited, "background descendant teardown", () => {
        try { process.kill(-child4.pid, "SIGKILL"); } catch {}
        try { process.kill(descendantPid, "SIGKILL"); } catch {}
      });
      assert.equal(existsSync(handshakePath4), false, "the wrapper removes ownership only after the process coalition is empty");
      await waitForProcessGone(descendantPid);
      detachedDescendantPid = null;

      // A hard crash can kill both wrapper and supervisor before either runs
      // cleanup. The launchd label and resource coalition in the handshake
      // must still let the restarted runtime prove and terminate the escaped
      // descendant without relying on its former parent pid.
      const descendantMarker5 = path.join(root, "background-descendant-after-crash");
      const handshakePath5 = path.join(launchDirectory, "launch-run-5.json");
      const provider5 = [
        `const { spawn } = require("node:child_process");`,
        `const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantSource)}], { detached: true, stdio: "ignore" });`,
        `require("node:fs").writeFileSync(${JSON.stringify(descendantMarker5)}, String(child.pid));`,
        `child.unref();`,
      ].join("\n");
      const child5 = spawn(process.execPath, wrapperArgs(handshakePath5, process.execPath, "-e", provider5), {
        detached: true,
        stdio: ["pipe", "ignore", "ignore", "pipe"],
      });
      children.push(child5);
      const child5Exited = new Promise((resolve) => child5.once("exit", resolve));
      const handshakeDeadline5 = Date.now() + 10_000;
      while (!existsSync(handshakePath5) && Date.now() < handshakeDeadline5) await new Promise((resolve) => setTimeout(resolve, 10));
      const acknowledged5 = once(child5.stdio[3], "data");
      child5.stdin.write("go\n");
      await withDeadline(acknowledged5, "crash-recovery authorization acknowledgement");
      const deadline5 = Date.now() + 10_000;
      while (!existsSync(descendantMarker5) && Date.now() < deadline5) await new Promise((resolve) => setTimeout(resolve, 10));
      const descendantPid5 = Number(readFileSync(descendantMarker5, "utf8"));
      detachedDescendantPid = descendantPid5;
      await new Promise((resolve) => setTimeout(resolve, 150));
      process.kill(-child5.pid, "SIGKILL");
      await withDeadline(child5Exited, "hard-killed wrapper exit");
      assert.equal(existsSync(handshakePath5), true, "a hard crash leaves the durable coalition identity for restart recovery");
      const label = `com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}`;
      const probe = spawnSync(platformSupervisor, ["--probe", label], { encoding: "utf8" });
      assert.equal(probe.stdout.trim(), "alive", "recovery finds the detached process through its kernel coalition");
      const terminated = spawnSync(platformSupervisor, ["--terminate", label], { encoding: "utf8" });
      assert.equal(terminated.status, 0, `coalition recovery failed: ${terminated.stderr}`);
      await waitForProcessGone(descendantPid5);
      detachedDescendantPid = null;
    }

    // Pipe writes may be coalesced. A stop command arriving in the same chunk
    // as authorization must still be consumed instead of being dropped by an
    // early return after "go".
    const handshakePath3 = path.join(launchDirectory, "launch-run-3.json");
    const provider3 = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
    const child3 = spawn(process.execPath, wrapperArgs(handshakePath3, process.execPath, "-e", provider3), { detached: process.platform !== "win32", stdio: ["pipe", "ignore", "ignore", "pipe"] });
    children.push(child3);
    const deadline3 = Date.now() + 10_000;
    while (!existsSync(handshakePath3) && Date.now() < deadline3) await new Promise((resolve) => setTimeout(resolve, 10));
    child3.stdin.write("go\nstop\n");
    await withDeadline(new Promise((resolve) => child3.once("exit", resolve)), "coalesced authorization and stop", () => { try { child3.kill("SIGKILL"); } catch {} });
    assert.equal(existsSync(handshakePath3), false, "a forced stop never claims the Windows Job Object completed normally");
    if (process.platform === "darwin") {
      const absent = spawnSync(platformSupervisor, ["--probe", `com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}`], { encoding: "utf8" });
      assert.equal(absent.status, 3);
      assert.equal(absent.stdout.trim(), "absent", "a missing launchd job is distinct from an existing empty coalition");
    }
  } finally {
    if (detachedDescendantPid) { try { process.kill(detachedDescendantPid, "SIGKILL"); } catch { /* Already gone. */ } }
    for (const child of children) { try { child.kill("SIGKILL"); } catch { /* Already gone. */ } }
    // The native terminate path boots the job out, empties its coalition, and
    // removes its FIFOs and private environment directory.
    if (process.platform === "darwin") spawnSync(platformSupervisor, ["--terminate", `com.21n.outright.${WRAPPER_OWNERSHIP_TOKEN}`], { stdio: "ignore", timeout: 10_000 });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the Windows supervisor preserves quoted and slash-terminated arguments", { skip: process.platform !== "win32" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-windows-argv-"));
  const marker = path.join(root, "argv.json");
  const expected = ["plain", "embedded \"quote\"", "slash-before-quote\\\"value", "trailing-slash\\"];
  try {
    const source = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(1)))`;
    // This fixture verifies quoting without simulating a runtime control
    // pipe. Production mode correctly interprets spawnSync's stdin EOF as
    // owner exit and terminates the Job Object before the child finishes.
    const result = spawnSync(AGENT_SUPERVISOR, ["--test-runner", path.join(root, "stop"), process.execPath, "-e", source, ...expected], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the generic wrapper never runs or acknowledges after its authorized handshake rewrite fails", { timeout: 15000 }, async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-wrapper-handshake-failure-"));
  const handshakePath = path.join(root, "launch.json");
  const marker = path.join(root, "provider-ran");
  const provider = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`;
  const child = spawn(process.execPath, wrapperArgs(handshakePath, process.execPath, "-e", provider), { stdio: ["pipe", "ignore", "pipe", "pipe"] });
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(handshakePath) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(JSON.parse(readFileSync(handshakePath, "utf8")).authorized, false);
    rmSync(handshakePath);
    mkdirSync(handshakePath);

    let acknowledgement = "";
    child.stdio[3].setEncoding("utf8");
    child.stdio[3].on("data", (chunk) => { acknowledgement += chunk; });
    child.stdin.end("go\n");
    const [code] = await once(child, "close");

    assert.equal(code, 127);
    assert.equal(acknowledgement, "", "authorization is never acknowledged without a durable authorized record");
    assert.equal(existsSync(marker), false, "the provider cannot execute after the ownership rewrite fails");
  } finally {
    try { child.kill("SIGKILL"); } catch { /* Already gone. */ }
    rmSync(root, { recursive: true, force: true });
  }
});

// Escalation may target the provider alone only after the wrapper's durable
// provider identity revalidates. Missing or stale identity falls back to the
// still-owned group instead of risking a recycled unrelated PID.
test("escalation targets only a provider whose durable identity still matches", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-escalate-"));
  try {
    const handshakePath = path.join(root, "run-1.json");
    const kills = [];
    const kill = (pid, signal) => kills.push([pid, signal]);
    const child = { pid: 4242, kill: (signal) => kills.push(["child", signal]) };

    writeFileSync(handshakePath, JSON.stringify({ pid: 4242, authorized: true, providerPid: 777, providerProcessIdentity: "linux:boot:123" }));
    assert.equal(escalateTree(child, handshakePath, "linux", null, kill, () => "linux:boot:123"), "provider");
    assert.deepEqual(kills, [[777, "SIGKILL"]], "the provider pid is killed, never the group or the wrapper");

    kills.length = 0;
    assert.equal(escalateTree(child, handshakePath, "darwin", null, kill, () => "darwin:boot:recycled"), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "a mismatched Darwin provider identity never signals the recycled pid");

    kills.length = 0;
    writeFileSync(handshakePath, JSON.stringify({ pid: 4242, authorized: true, providerPid: 777 }));
    assert.equal(escalateTree(child, handshakePath, "darwin", null, kill, () => "darwin:boot:any"), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "Darwin fails closed when no immutable provider identity was persisted");

    kills.length = 0;
    writeFileSync(handshakePath, JSON.stringify({ pid: 4242, authorized: false }));
    assert.equal(escalateTree(child, handshakePath, "linux", null, kill), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "without a provider pid the owned group is killed");

    // A malformed or tampered record must never reach kill: a negative pid
    // would translate to kill(-1, "SIGKILL") and terminate every process the
    // runtime user owns.
    kills.length = 0;
    writeFileSync(handshakePath, JSON.stringify({ pid: 4242, authorized: true, providerPid: -1 }));
    assert.equal(escalateTree(child, handshakePath, "linux", null, kill), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "an unsafe provider pid falls back to the owned group, never kill(-1)");

    for (const providerPid of [0, Number.MAX_SAFE_INTEGER + 1]) {
      kills.length = 0;
      writeFileSync(handshakePath, JSON.stringify({ pid: 4242, authorized: true, providerPid }));
      assert.equal(escalateTree(child, handshakePath, "linux", null, kill), "group");
      assert.deepEqual(kills, [[-4242, "SIGKILL"]], `provider pid ${providerPid} is never signaled directly`);
    }

    kills.length = 0;
    writeFileSync(handshakePath, JSON.stringify({ pid: 9999, authorized: true, providerPid: 777 }));
    assert.equal(escalateTree(child, handshakePath, "linux", null, kill), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "a record for another supervisor cannot authorize a provider kill");

    kills.length = 0;
    assert.equal(escalateTree(child, path.join(root, "missing.json"), "linux", null, kill), "group");
    assert.deepEqual(kills, [[-4242, "SIGKILL"]], "a missing handshake record falls back to the group");

    kills.length = 0;
    const calls = [];
    assert.equal(escalateTree(child, handshakePath, "win32", (executable, args) => { calls.push([executable, ...args]); return { status: 0 }; }, kill), "group");
    assert.deepEqual(calls, [["taskkill", "/PID", "4242", "/T", "/F"]], "windows escalation tears down the whole tree");
    assert.deepEqual(kills, [], "windows never signals POSIX pids directly");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A zombie cannot execute side effects: on /proc platforms a group whose every
// member is a killed-but-unreaped zombie must not count as alive, or
// stop/shutdown never complete on hosts whose PID 1 does not reap orphans.
test("a zombie-only process group is not alive", { skip: process.platform === "win32" }, async () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore" });
  try {
    assert.doesNotThrow(() => process.kill(-holder.pid, 0), "the probe group must exist for a meaningful verdict");
    assert.equal(processGroupAlive({ pid: holder.pid }, "linux", () => [{ pid: 1, state: "Z" }]), false, "an all-zombie group is not alive");
    assert.equal(processGroupAlive({ pid: holder.pid }, "linux", () => [{ pid: 1, state: "Z" }, { pid: 2, state: "R" }]), true, "a group with any live member stays alive");
    assert.equal(processGroupAlive({ pid: holder.pid }, "linux", () => null), true, "unavailable member enumeration keeps the conservative verdict");
    assert.equal(processGroupAlive({ pid: holder.pid }), true, "the default verdict for a live group is alive");
    if (process.platform === "linux") {
      const members = defaultGroupMembers(holder.pid);
      assert.ok(Array.isArray(members) && members.some((member) => member.state !== "Z"), "default enumeration finds the live holder");
    }
  } finally {
    try { process.kill(-holder.pid, "SIGKILL"); } catch { /* Already gone. */ }
  }
});

// The real launch wrapper must durably record the provider pid once
// authorized, and stopping a SIGTERM-ignoring provider must complete with the
// whole owned group gone while the wrapper — not a group-wide SIGKILL —
// performs the teardown and reaping. The faithful non-reaping-host regression
// (descendants included) is the container test below.
test("wrapper teardown kills the provider and the wrapper reaps it", { skip: process.platform === "win32", timeout: 20000 }, async (t) => {
  const database = fakeDatabase();
  const root = mkdtempSync(path.join(os.tmpdir(), "outright-escalate-live-"));
  const handshakePath = path.join(root, "escalate.json");
  const provider = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`;
  let child;
  const manager = createAgentManager({
    database, publish: () => {}, terminationGraceMs: 150, terminationTimeoutMs: 8000,
    // The launch directory must match the wrapper's handshake path so
    // escalation reads the provider pid the wrapper durably recorded; a
    // mismatched path would silently fall back to the group-wide kill.
    launchDirectory: root,
    spawnProcess: () => {
      child = spawn(process.execPath, wrapperArgs(handshakePath, process.execPath, "-e", provider), { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
      return child;
    },
  });
  t.after(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ } });
  try {
    const run = database.createRun(codexRun("escalate"));
    await manager.schedule({ conversation: database.getConversation("conv-1"), run });

    const deadline = Date.now() + 10_000;
    let providerPid = null;
    while (Date.now() < deadline) {
      try { providerPid = JSON.parse(readFileSync(handshakePath, "utf8")).providerPid; } catch { /* Not written yet. */ }
      if (providerPid) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(providerPid, "the wrapper durably records the provider pid after authorization");

    const stopping = manager.stop(run.id);
    // Poll both pids: the provider must be observed fully gone (reaped by the
    // wrapper) no later than the wrapper itself. A group-wide SIGKILL would
    // kill both at once; the faithful non-reaping-host regression is the
    // container test below.
    const gone = Date.now() + 10_000;
    let providerGoneAt = null;
    let wrapperGoneAt = null;
    while (Date.now() < gone && wrapperGoneAt == null) {
      if (providerGoneAt == null) { try { process.kill(providerPid, 0); } catch { providerGoneAt = Date.now(); } }
      try { process.kill(child.pid, 0); } catch { wrapperGoneAt = Date.now(); }
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    assert.ok(providerGoneAt != null, "the provider is killed by escalation");
    assert.ok(wrapperGoneAt != null, "the wrapper exits after reaping the provider");
    assert.ok(providerGoneAt <= wrapperGoneAt, "the wrapper reaps the provider before exiting");

    assert.equal(await stopping, true, "stop completes instead of timing out on the tree");
    assert.equal(database.getRun(run.id).status, "stopped");
    assert.deepEqual(liveProcessGroupMembers(child.pid), [], "the whole owned process group has stopped executing");
    assert.deepEqual(manager.activeRuns(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The production/container path: on a host whose PID 1 does not reap orphaned
// grandchildren, stopping (or shutting down) a run whose provider spawned a
// SIGTERM-ignoring descendant must leave NO member in the wrapper's process
// group — not even a killed-but-unreaped zombie, which would otherwise
// accumulate one process-table entry per stop until PID exhaustion.
// Reproduced faithfully in node:22-bookworm with `sh` as PID 1 (no reaping):
// the container compiles and runs the checked-in Linux subreaper supervisor,
// the stop is issued only after the descendant has installed its signal
// handler (ready marker), and the assertion scans /proc directly instead of
// trusting the implementation's own liveness verdict.
test("stop and shutdown leave no provider-tree members on a non-reaping PID 1", { skip: process.platform === "win32", timeout: 180000 }, async (t) => {
  const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 20000 });
  if (docker.status !== 0) return t.skip(`docker unavailable: ${(docker.stderr || "").trim()}`);
  const descendant = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.env.READY, String(process.pid)); setInterval(() => {}, 1000);";
  const script = `
import { pathToFileURL } from "node:url";
const { spawn, spawnSync } = await import("node:child_process");
const { existsSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, renameSync, writeFileSync } = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");
const manager = await import(pathToFileURL("/app/server/agent-manager.mjs"));
const root = mkdtempSync(path.join(os.tmpdir(), "reap-"));
const handshakeFor = (id) => path.join(root, \`\${id}.json\`);
// The descendant only counts as ready once it has installed its SIGTERM
// handler and said so: stopping earlier could race past the leak entirely.
// It arrives through the environment because the provider below evaluates
// inside its own process, where driver-scope variables do not exist.
const runs = new Map();
const database = {
  getSettings: () => ({ maxConcurrentRuns: 8 }),
  getConversation: (id) => ({ id, worktreePath: "/tmp" }),
  updateConversation: () => {},
  adoptConversationSession: () => false,
  getRun: (id) => runs.get(id) ?? null,
  createRun: (run) => { runs.set(run.id, run); return run; },
  updateRun: (id, patch) => { runs.set(id, { ...runs.get(id), ...patch }); return runs.get(id); },
  addMessage: (input) => input,
  upsertMessage: (input) => input,
  finishRun: (id, patch) => { runs.set(id, { ...runs.get(id), ...patch }); return { run: runs.get(id) }; },
  appendRunEvent: () => ({}),
  audit: () => {},
  auditAdmission: () => {},
  auditCritical: () => {},
};
const children = new Map();
const agent = manager.createAgentManager({
  database,
  publish: () => {},
  terminationGraceMs: 300,
  terminationTimeoutMs: 8000,
  launchDirectory: root,
  // The container has no codex/claude CLI: supervise a real Node provider that
  // cannot service SIGCHLD while it spins, so descendants-first signaling
  // alone would strand its killed child as a zombie after the provider dies.
  launchCommand: (_command, run, directory) => {
    const handshakePath = path.join(directory, \`\${run.id}.json\`);
    const provider = [
      "const { spawn } = require('node:child_process');",
      "process.on('SIGTERM', () => {});",
      \`spawn(process.execPath, ['-e', process.env.DESCENDANT], { detached: true, stdio: 'ignore', env: { ...process.env, READY: process.env.READY + '.\${run.id}.' + process.pid } });\`,
      "while (true) {}",
    ].join(" ");
    return manager.defaultLaunchCommand({ executable: process.execPath, args: ["-e", provider], display: "test provider" }, run, directory);
  },
  spawnProcess: (executable, args) => {
    const child = spawn(executable, args, { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    children.set(path.basename(args[0], ".json"), child);
    return child;
  },
});
// Enumerates the raw OS members of a process group from /proc: zombies
// included, so the assertion cannot be satisfied by a zombie-filtered
// implementation verdict.
const groupMembers = (pgid) => {
  const members = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\\d+$/.test(entry)) continue;
    let stat;
    try { stat = readFileSync(\`/proc/\${entry}/stat\`, "utf8"); } catch { continue; }
    const close = stat.lastIndexOf(")");
    if (close < 0) continue;
    const fields = stat.slice(close + 2).split(" ");
    if (Number(fields[2]) === pgid) members.push({ pid: Number(entry), ppid: Number(fields[1]), state: fields[0] });
  }
  return members;
};
const processInfo = (pid) => {
  try {
    const stat = readFileSync(\`/proc/\${pid}/stat\`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    return { pid, ppid: Number(fields[1]), state: fields[0] };
  } catch { return null; }
};
const waitForExit = (child, label) => Promise.race([
  new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal }))),
  new Promise((_, reject) => setTimeout(() => reject(new Error(label + " timed out")), 10000)),
]);

// The authorization record must commit before provider code can execute. Make
// the rewrite fail after the initial unauthorized record and prove the child
// blocked behind the private authorization pipe never reaches its marker.
const failedRoot = path.join(root, "failed-authorization");
const failedHandshake = path.join(failedRoot, "run.json");
const failedMarker = path.join(root, "provider-must-not-run");
const failed = spawn("/tmp/agent-supervisor", [failedHandshake, process.execPath, "-e", \`require('node:fs').writeFileSync(\${JSON.stringify(failedMarker)}, 'ran')\`], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(failedHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
const nativeIdentitySafe = /^linux:[0-9a-f-]+:[1-9]\\d*$/.test(JSON.parse(readFileSync(failedHandshake, "utf8")).processIdentity || "");
renameSync(failedRoot, failedRoot + "-moved");
writeFileSync(failedRoot, "blocks directory recreation");
failed.stdin.write("go\\n");
const failedExit = await waitForExit(failed, "failed authorization");
const authorizationSafe = failedExit.code === 75 && !existsSync(failedMarker) && groupMembers(failed.pid).length === 0;

// The native command parser, like the JS fallback, must consume both commands
// when a pipe write delivers go and stop in one chunk.
const coalescedHandshake = path.join(root, "coalesced.json");
const coalesced = spawn("/tmp/agent-supervisor", [coalescedHandshake, process.execPath, "-e", "process.on('SIGTERM', () => {}); while (true) {}"], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(coalescedHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
coalesced.stdin.write("go\\nstop\\n");
await waitForExit(coalesced, "coalesced native commands");
const coalescedSafe = groupMembers(coalesced.pid).length === 0;

// Provider stdin is data-plane input, not the supervisor control channel. A
// provider that reads fd 0 must see EOF from /dev/null and cannot consume a
// later stop command intended for the supervisor.
const stdinHandshake = path.join(root, "stdin.json");
const stdinMarker = path.join(root, "stdin-marker");
const stdinProvider = \`const fs = require('node:fs'); fs.writeFileSync(\${JSON.stringify(stdinMarker)}, fs.readFileSync(0, 'utf8'));\`;
const stdinChild = spawn("/tmp/agent-supervisor", [stdinHandshake, process.execPath, "-e", stdinProvider], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(stdinHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
stdinChild.stdin.write("go\\n");
const stdinExit = await waitForExit(stdinChild, "provider stdin isolation");
const stdinSafe = stdinExit.code === 0 && readFileSync(stdinMarker, "utf8") === "" && groupMembers(stdinChild.pid).length === 0;

// fd 3 is launch-owner control, not provider data. The provider must observe
// it closed while the manager still receives the supervisor's acknowledgement.
const controlHandshake = path.join(root, "control.json");
const controlMarker = path.join(root, "control-marker");
const controlProvider = \`const fs = require('node:fs'); let target = 'closed'; try { target = fs.readlinkSync('/proc/self/fd/3'); } catch {} fs.writeFileSync(\${JSON.stringify(controlMarker)}, target);\`;
const controlChild = spawn("/tmp/agent-supervisor", [controlHandshake, process.execPath, "-e", controlProvider], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(controlHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
const ownerControlTarget = readlinkSync(\`/proc/\${controlChild.pid}/fd/3\`);
const controlAck = Promise.race([
  new Promise((resolve) => controlChild.stdio[3].once("data", (chunk) => resolve(chunk.toString()))),
  new Promise((resolve) => setTimeout(() => resolve("timeout"), 10000)),
]);
controlChild.stdin.write("go\\n");
const [controlOutput, controlExit] = await Promise.all([controlAck, waitForExit(controlChild, "provider control isolation")]);
const controlMarkerValue = readFileSync(controlMarker, "utf8");
const controlFdSafe = controlExit.code === 0
  && controlOutput === manager.LAUNCH_AUTHORIZED_CONTROL + "\\n"
  && controlMarkerValue !== ownerControlTarget
  && groupMembers(controlChild.pid).length === 0;

// Linux clone children created without a SIGCHLD exit signal require __WALL
// for waitpid/waitid. The supervisor must reap an adopted clone child before
// it releases ownership, rather than hanging forever on its zombie.
const cloneSourcePath = path.join(root, "clone-provider.c");
const cloneProvider = path.join(root, "clone-provider");
writeFileSync(cloneSourcePath, [
  "#define _GNU_SOURCE",
  "#include <sched.h>",
  "#include <stdlib.h>",
  "#include <unistd.h>",
  "static int clone_child(void *unused) { (void)unused; usleep(200000); return 0; }",
  "int main(void) {",
  "  const size_t size = 1024 * 1024;",
  "  char *stack = malloc(size);",
  "  if (!stack) return 2;",
  "  if (clone(clone_child, stack + size, 0, NULL) < 0) return 3;",
  "  return 0;",
  "}",
].join("\\n"));
const cloneBuild = spawnSync("cc", [cloneSourcePath, "-O2", "-o", cloneProvider], { encoding: "utf8" });
if (cloneBuild.status !== 0) throw new Error("clone helper failed to compile: " + cloneBuild.stderr);
const cloneHandshake = path.join(root, "clone.json");
const cloned = spawn("/tmp/agent-supervisor", [cloneHandshake, cloneProvider], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(cloneHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
cloned.stdin.write("go\\n");
cloned.stdin.end();
const cloneExit = await waitForExit(cloned, "clone child reaping");
const cloneSafe = cloneExit.code === 0 && !existsSync(cloneHandshake) && groupMembers(cloned.pid).length === 0;

// After a runtime crash closes the control pipe, an operator must still be
// able to terminate the authorized supervisor with SIGTERM. It must retain
// subreaper ownership until an escaped descendant is gone and reaped.
const signalHandshake = path.join(root, "signal.json");
const signalReady = path.join(root, "signal-ready");
const signalProvider = [
  "const { spawn } = require('node:child_process');",
  "process.on('SIGTERM', () => {});",
  \`spawn(process.execPath, ['-e', process.env.DESCENDANT], { detached: true, stdio: 'ignore', env: { ...process.env, READY: \${JSON.stringify(signalReady)} } });\`,
  "while (true) {}",
].join(" ");
const signaled = spawn("/tmp/agent-supervisor", [signalHandshake, process.execPath, "-e", signalProvider], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(signalHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
signaled.stdin.write("go\\n");
while (!existsSync(signalReady)) await new Promise((resolve) => setTimeout(resolve, 10));
const signalDescendantPid = Number(readFileSync(signalReady, "utf8"));
signaled.stdin.end();
process.kill(-signaled.pid, "SIGTERM");
await waitForExit(signaled, "post-disconnect supervisor signal");
const signalSafe = !existsSync(signalHandshake) && groupMembers(signaled.pid).length === 0 && processInfo(signalDescendantPid) == null;

// A privileged provider may drop a descendant to another uid. Ownership is
// still ancestry-based: the supervisor must not omit that process from its
// zero-descendant proof merely because its credentials changed.
const foreignHandshake = path.join(root, "foreign-uid.json");
const foreignReady = \`/tmp/outright-foreign-ready-\${process.pid}\`;
const foreignDescendant = \`process.setuid(65534); process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(\${JSON.stringify(foreignReady)}, String(process.pid)); setInterval(() => {}, 1000);\`;
const foreignProvider = [
  "const { spawn } = require('node:child_process');",
  "process.on('SIGTERM', () => {});",
  \`spawn(process.execPath, ['-e', \${JSON.stringify(foreignDescendant)}], { detached: true, stdio: 'ignore' });\`,
  "while (true) {}",
].join(" ");
const foreign = spawn("/tmp/agent-supervisor", [foreignHandshake, process.execPath, "-e", foreignProvider], { detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
while (!existsSync(foreignHandshake)) await new Promise((resolve) => setTimeout(resolve, 10));
foreign.stdin.write("go\\n");
const foreignReadyDeadline = Date.now() + 10000;
while (!existsSync(foreignReady)) {
  if (Date.now() >= foreignReadyDeadline) throw new Error("foreign-uid descendant never signaled readiness (setuid(65534) requires a root container): " + foreignReady);
  await new Promise((resolve) => setTimeout(resolve, 10));
}
const foreignDescendantPid = Number(readFileSync(foreignReady, "utf8"));
foreign.stdin.write("stop\\n");
await waitForExit(foreign, "foreign-uid descendant cleanup");
const foreignUidSafe = !existsSync(foreignHandshake) && groupMembers(foreign.pid).length === 0 && processInfo(foreignDescendantPid) == null;

const waitForReady = async (runId) => {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    let providerPid = null;
    try { providerPid = JSON.parse(readFileSync(handshakeFor(runId), "utf8")).providerPid; } catch {}
    const ready = \`\${process.env.READY}.\${runId}.\${providerPid}\`;
    if (providerPid && existsSync(ready)) return { child: children.get(runId), descendantPid: Number(readFileSync(ready, "utf8")) };
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the provider/descendant pair never became signal-ready");
};
const schedule = async (runId) => {
  const run = database.createRun({ id: runId, conversationId: "conv-1", provider: "codex", prompt: "p", approvalPolicy: "read-only", reasoningEffort: "medium" });
  await agent.schedule({ conversation: database.getConversation("conv-1"), run });
  return waitForReady(runId);
};
const outcome = {};
try {
  const first = await schedule("stop-run");
  await agent.stop("stop-run");
  outcome.membersAfterStop = groupMembers(first.child.pid);
  outcome.descendantAfterStop = processInfo(first.descendantPid);
} catch (error) { outcome.stopError = String(error && error.message); }
try {
  const second = await schedule("shutdown-run");
  await agent.shutdown();
  outcome.membersAfterShutdown = groupMembers(second.child.pid);
  outcome.descendantAfterShutdown = processInfo(second.descendantPid);
} catch (error) { outcome.shutdownError = String(error && error.message); }
const clean = nativeIdentitySafe && authorizationSafe && coalescedSafe && stdinSafe && controlFdSafe && cloneSafe && signalSafe && foreignUidSafe && !outcome.stopError && !outcome.shutdownError
  && outcome.membersAfterStop.length === 0 && outcome.membersAfterShutdown.length === 0
  && outcome.descendantAfterStop == null && outcome.descendantAfterShutdown == null;
console.log("RESULT " + JSON.stringify({ nativeIdentitySafe, authorizationSafe, coalescedSafe, stdinSafe, controlFdSafe, controlOutput, controlExit, controlMarkerValue, ownerControlTarget, cloneSafe, signalSafe, foreignUidSafe, ...outcome, clean }));
process.exit(clean ? 0 : 1);
`;
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const result = spawnSync("docker", [
    "run", "--rm", "-i",
    "-e", `DESCENDANT=${descendant}`,
    "-e", "READY=/tmp/descendant-ready",
    "-e", "OUTRIGHT_AGENT_SUPERVISOR_PATH=/tmp/agent-supervisor",
    "-v", `${repo}:/app:ro`,
    "node:22-bookworm",
    // `sh` as PID 1: it does not reap orphaned grandchildren, which is the
    // production condition this regression must survive.
    "sh", "-c", "OUTRIGHT_AGENT_SUPERVISOR_OUTPUT=/tmp/agent-supervisor node /app/scripts/build-agent-supervisor.mjs && node --input-type=module -",
  ], { input: script, encoding: "utf8", timeout: 150000, maxBuffer: 16 * 1024 * 1024 });
  const line = (result.stdout || "").split("\n").find((entry) => entry.startsWith("RESULT ")) ?? "";
  // `docker info` can succeed while `docker run` still cannot reach the
  // daemon; treat that connectivity failure as an unavailable environment
  // (skip), not a failing regression.
  if (!line) {
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    if (/cannot connect|docker daemon|error during connect|no such image/i.test(output)) return t.skip(`docker run could not reach the daemon: ${output.trim().slice(0, 300)}`);
    assert.fail(`container run produced no result: exit=${result.status} stdout=${(result.stdout || "").slice(-2000)} stderr=${(result.stderr || "").slice(-2000)}`);
  }
  const payload = JSON.parse(line.slice("RESULT ".length));
  assert.equal(payload.authorizationSafe, true, "a failed authorized-handshake write must not release provider execution");
  assert.equal(payload.coalescedSafe, true, "coalesced native go/stop commands must tear down the provider");
  assert.equal(payload.stdinSafe, true, "provider stdin must be isolated from the supervisor control pipe");
  assert.equal(payload.controlFdSafe, true, `provider code must not inherit or forge the launch-owner control channel: ${JSON.stringify(payload)}`);
  assert.equal(payload.cloneSafe, true, "clone children without SIGCHLD must be reaped before ownership is released");
  assert.equal(payload.signalSafe, true, "SIGTERM after a runtime disconnect must reap the complete provider tree");
  assert.equal(payload.foreignUidSafe, true, "credential changes must not remove descendants from the ownership proof");
  assert.equal(payload.stopError, undefined, `stop did not resolve: ${payload.stopError}`);
  assert.equal(payload.shutdownError, undefined, `shutdown did not resolve: ${payload.shutdownError}`);
  assert.deepEqual(payload.membersAfterStop, [], `the process group still has members after stop: ${JSON.stringify(payload.membersAfterStop)}`);
  assert.deepEqual(payload.membersAfterShutdown, [], `the process group still has members after shutdown: ${JSON.stringify(payload.membersAfterShutdown)}`);
  assert.equal(payload.descendantAfterStop, null, `a detached descendant survived stop: ${JSON.stringify(payload.descendantAfterStop)}`);
  assert.equal(payload.descendantAfterShutdown, null, `a detached descendant survived shutdown: ${JSON.stringify(payload.descendantAfterShutdown)}`);
  assert.equal(payload.clean, true);
});
