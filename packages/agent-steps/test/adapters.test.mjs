import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ADAPTER_CONTRACT_VERSION,
  buildExecutionEnvironment,
  buildExecutionLaunch,
  claudeAdapter,
  codexAdapter,
  createExecutionAdapterRegistry,
  defineAdapter,
  describeAdapter,
  DIRECT_PROVIDER_VARIABLES,
  EXECUTION_ADAPTER_IDS,
  EXECUTION_ADAPTERS,
  findExecutionAdapter,
  isModelName,
  isProviderSessionId,
  modelMatches,
  NORMALIZED_EVENT_TYPES,
  requestedModel,
  requireExecutionAdapter,
  validateExecutionConfiguration,
  versionCompatibility,
  withAccountHome,
  withoutDirectProviderCredentials,
} from "@outright/agent-steps";
import * as contractExports from "@outright/agent-steps/contract";
import { claudeAdapter as claudeSubpathAdapter } from "@outright/agent-steps/claude";
import { codexAdapter as codexSubpathAdapter } from "@outright/agent-steps/codex";

const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
const fixtureRun = {
  model: "",
  reasoningEffort: "medium",
  approvalPolicy: "workspace-write",
  prompt: "Summarize the staged diff",
};

test("@outright/agent-steps is standalone and exports codex and claude harness adapters", () => {
  const sourceFiles = readdirSync(srcDir, { recursive: true }).filter((name) => /\.(mjs|cjs|js)$/.test(name));
  assert.ok(sourceFiles.length >= 4);
  for (const name of sourceFiles) {
    const source = readFileSync(path.join(srcDir, name), "utf8");
    assert.doesNotMatch(source, /\b(?:from|import)\s*\(?\s*["'`][^"'`]*server\//, `${name} must not import from server/`);
    // These modules run inside the server process, so they follow the rule
    // server/child-process.test.mjs enforces there: none starts a process.
    assert.doesNotMatch(source, /child_process|node-pty|process\.binding\(|\bspawn_sync\b|\bspawnExecution\b/, `${name} must not start processes`);
  }

  assert.equal(ADAPTER_CONTRACT_VERSION, 1);
  assert.equal(contractExports.ADAPTER_CONTRACT_VERSION, 1);
  assert.equal(codexAdapter, codexSubpathAdapter);
  assert.equal(claudeAdapter, claudeSubpathAdapter);
  assert.deepEqual(EXECUTION_ADAPTER_IDS, ["codex", "claude"]);
  assert.deepEqual(EXECUTION_ADAPTERS.map((adapter) => adapter.id), ["codex", "claude"]);
  assert.deepEqual(DIRECT_PROVIDER_VARIABLES, []);
  assert.equal(findExecutionAdapter("codex"), codexAdapter);
  assert.equal(findExecutionAdapter("claude"), claudeAdapter);
  assert.equal(findExecutionAdapter("anthropic-api"), null);
  assert.equal(requireExecutionAdapter("codex"), codexAdapter);
  assert.throws(() => requireExecutionAdapter("anthropic-api"), { code: "PROVIDER_UNKNOWN", statusCode: 400 });
});

test("builds codex and claude launches for fresh and resumed fixture runs", () => {
  // Absolute on Windows too, where a path without a drive is not.
  const worktreePath = path.resolve("/tmp/fixture-worktree");

  const codexFresh = buildExecutionLaunch({
    worktreePath,
    run: { provider: "codex", ...fixtureRun, model: "gpt-5.4", prompt: "--help" },
  });
  assert.equal(codexFresh.executable, "codex");
  assert.deepEqual(codexFresh.args, [
    "exec", "--json", "-C", worktreePath, "--sandbox", "workspace-write",
    "--model", "gpt-5.4", "-c", 'model_reasoning_effort="medium"', "--", "--help",
  ]);

  const codexResume = buildExecutionLaunch({
    conversation: { worktreePath },
    run: { provider: "codex", ...fixtureRun, approvalPolicy: "danger-full-access" },
    sessionId: "01a12627-f09a-7fd1-acee-6058eb376e35",
  });
  assert.deepEqual(codexResume.args, [
    "exec", "resume", "--json",
    "-c", 'model_reasoning_effort="medium"',
    "--dangerously-bypass-approvals-and-sandbox",
    "--", "01a12627-f09a-7fd1-acee-6058eb376e35", fixtureRun.prompt,
  ]);

  const claudeFresh = buildExecutionLaunch({
    worktreePath,
    run: { provider: "claude", ...fixtureRun, model: "sonnet", approvalPolicy: "read-only" },
  });
  assert.equal(claudeFresh.executable, "claude");
  assert.deepEqual(claudeFresh.args, [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompts", "none", "--permission-mode", "plan",
    "--model", "sonnet", "--effort", "medium", "--", fixtureRun.prompt,
  ]);

  const claudeResume = buildExecutionLaunch({
    conversation: { worktreePath },
    run: { provider: "claude", ...fixtureRun, reasoningEffort: "high" },
    sessionId: "a1d55507-d4ad-43ef-8154-19b111bbed42",
  });
  assert.deepEqual(claudeResume.args, [
    "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--permission-prompts", "none", "--permission-mode", "acceptEdits",
    "--effort", "high", "--resume", "a1d55507-d4ad-43ef-8154-19b111bbed42", "--", fixtureRun.prompt,
  ]);

  // Only the fresh Codex argv names the worktree, so every launch carries it.
  for (const launch of [codexFresh, codexResume, claudeFresh, claudeResume]) assert.equal(launch.cwd, worktreePath);

  assert.throws(
    () => validateExecutionConfiguration({ provider: "claude", ...fixtureRun, model: "haiku", approvalPolicy: "read-only" }),
    { code: "PROVIDER_CONFIGURATION_UNSUPPORTED", statusCode: 409 },
  );
  assert.throws(
    () => buildExecutionLaunch({ worktreePath, run: { provider: "codex", ...fixtureRun }, sessionId: "--bad" }),
    { code: "PROVIDER_SESSION_INVALID", statusCode: 400 },
  );
});

test("a fresh codex launch without a worktree path is rejected", () => {
  const run = { provider: "codex", ...fixtureRun };
  for (const input of [{ run }, { run, worktreePath: "" }, { run, worktreePath: null }, { run, conversation: {} }, { run, conversation: { worktreePath: "" } }]) {
    assert.throws(() => buildExecutionLaunch(input), { code: "PROVIDER_CONFIGURATION_INVALID", statusCode: 400 });
  }
  // Neither of these puts a worktree path in its argv.
  assert.equal(buildExecutionLaunch({ run, sessionId: "fixture-session" }).args.includes(undefined), false);
  assert.equal(buildExecutionLaunch({ run: { ...run, provider: "claude" } }).args.includes(undefined), false);
});

test("launch directories are absolute and absolute worktree paths are kept as given", () => {
  const launchIn = (worktreePath, provider, sessionId) => buildExecutionLaunch({ worktreePath, run: { provider, ...fixtureRun }, sessionId });
  const fromProcessDirectory = (relative) => process.platform === "win32"
    ? path.resolve(relative)
    : `${process.cwd() === "/" ? "" : process.cwd()}/${relative}`;
  const absolute = `${path.resolve("fixture-checkout")}${path.sep}`;
  for (const [given, expected] of [["./fixture-checkout", fromProcessDirectory("./fixture-checkout")], [".", fromProcessDirectory(".")], [absolute, absolute]]) {
    const { args, cwd } = launchIn(given, "codex");
    assert.equal(cwd, expected);
    assert.equal(args[args.indexOf("-C") + 1], expected);
    // Codex resolves -C from the directory it is spawned in.
    assert.equal(path.resolve(cwd, args[args.indexOf("-C") + 1]), path.resolve(given));
    assert.equal(launchIn(given, "codex", "fixture-session").cwd, expected);
    assert.equal(launchIn(given, "claude").cwd, expected);
  }
  const { args, cwd } = buildExecutionLaunch({ conversation: { worktreePath: "fixture-checkout" }, run: { provider: "codex", ...fixtureRun } });
  const expected = fromProcessDirectory("fixture-checkout");
  assert.deepEqual([args[args.indexOf("-C") + 1], cwd], [expected, expected]);
});

test("POSIX launch paths preserve parent segments after symlinks and missing directories", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-steps-worktree-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const targetParent = path.join(root, "target");
  const targetChild = path.join(targetParent, "child");
  const targetCheckout = path.join(targetParent, "checkout");
  mkdirSync(targetChild, { recursive: true });
  mkdirSync(targetCheckout);
  mkdirSync(path.join(root, "checkout"));
  symlinkSync(targetChild, path.join(root, "linked"));

  const relativeRoot = path.relative(process.cwd(), root);
  const run = { provider: "codex", ...fixtureRun };
  const linked = buildExecutionLaunch({ worktreePath: `${relativeRoot}/linked/../checkout`, run });
  assert.ok(path.isAbsolute(linked.cwd));
  assert.equal(linked.args[linked.args.indexOf("-C") + 1], linked.cwd);
  assert.equal(realpathSync.native(linked.cwd), realpathSync.native(targetCheckout));

  // Codex shortens -C by text, so the text itself must name the folder the
  // file system reaches, for an absolute path and a resumed session too.
  assert.equal(path.normalize(linked.cwd), realpathSync.native(targetCheckout));
  const absolute = `${root}/linked/../checkout`;
  for (const launch of [buildExecutionLaunch({ worktreePath: absolute, run }), buildExecutionLaunch({ worktreePath: absolute, run, sessionId: "fixture-session" }),
    buildExecutionLaunch({ worktreePath: absolute, run: { ...run, provider: "claude" } })]) assert.equal(launch.cwd, realpathSync.native(targetCheckout));
  // Without "..", a link stays as given.
  assert.equal(buildExecutionLaunch({ worktreePath: path.join(root, "linked"), run }).cwd, path.join(root, "linked"));

  // Shortened by text, both would start in the existing root/checkout.
  for (const worktreePath of [`${relativeRoot}/missing/../checkout`, `${root}/missing/../checkout`]) {
    assert.throws(() => buildExecutionLaunch({ worktreePath, run }), { code: "PROVIDER_CONFIGURATION_INVALID", statusCode: 400, message: /ENOENT/ });
  }
});

test("Windows launch paths with a root but no drive get the current drive", { skip: process.platform !== "win32" }, () => {
  const launchIn = (worktreePath) => buildExecutionLaunch({ worktreePath, run: { provider: "codex", ...fixtureRun } });
  const drive = path.parse(process.cwd()).root;
  for (const given of ["\\fixture-checkout", "/fixture-checkout"]) {
    const { args, cwd } = launchIn(given);
    assert.equal(cwd, `${drive}fixture-checkout`);
    assert.equal(args[args.indexOf("-C") + 1], cwd);
  }
  for (const given of ["D:\\fixture-checkout\\", "D:/fixture-checkout", "\\\\server\\share\\fixture-checkout"]) assert.equal(launchIn(given).cwd, given);
});

// The fake codex reads standard input to its end first, as the real one does
// when it is not a terminal, then prints more than a pipe holds. With an open
// input pipe or an unread output pipe the example would never finish.
test("the README example runs an executable that reads all its input and prints a lot", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "agent-steps-readme-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, "codex");
  writeFileSync(fake, "#!/bin/sh\ncat > /dev/null\nhead -c 300000 /dev/zero | tr '\\0' x\necho started > started\n");
  chmodSync(fake, 0o755);
  const packageRoot = fileURLToPath(new URL("../", import.meta.url));
  const [, example] = readFileSync(path.join(packageRoot, "README.md"), "utf8").match(/```js\n([\s\S]*?)```/);
  const inputs = `const [worktreePath, run, sessionId] = ${JSON.stringify([root, { provider: "codex", ...fixtureRun }, null])};\n`;
  // Run from the package so the example's import resolves to it.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", inputs + example], {
    cwd: packageRoot, env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}` }, timeout: 10_000, encoding: "utf8",
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "x".repeat(300_000));
  assert.equal(readFileSync(path.join(root, "started"), "utf8"), "started\n");
});

test("harness environments never carry Outright's direct-provider settings", () => {
  const launch = { PATH: "/usr/bin", ANTHROPIC_API_KEY: "fixture-harness-key" };
  // A setting no registered adapter declares: other subprocesses keep it, but
  // no launch inherits it.
  const kept = { ...launch, OUTRIGHT_FIXTURE_KEPT: "kept", Outright_Fixture_Mixed: "kept" };
  const inherited = {
    ...kept,
    OUTRIGHT_ANTHROPIC_API_KEY: "fixture-direct-key",
    outright_anthropic_api_key: "fixture-direct-key",
    Outright_Anthropic_Api_Key: "fixture-direct-key",
    OUTRIGHT_ANTHROPIC_BASE_URL: "https://direct.example",
    outright_anthropic_base_url: "https://direct.example",
  };
  const custom = createExecutionAdapterRegistry([codexAdapter]);
  assert.deepEqual(withoutDirectProviderCredentials(inherited), kept);
  assert.deepEqual(custom.withoutDirectProviderCredentials(inherited), kept);
  assert.deepEqual(custom.buildExecutionEnvironment("codex", inherited), launch);
  for (const { id, accounts } of EXECUTION_ADAPTERS) {
    assert.deepEqual(buildExecutionEnvironment(id, inherited), launch, id);
    const scoped = buildExecutionEnvironment(id, inherited, inherited, { homePath: "/accounts/fixture" });
    assert.equal(scoped[accounts.homeVariable], "/accounts/fixture");
    assert.deepEqual(Object.keys(scoped).filter((name) => /^outright_/i.test(name)), [], id);
  }
});

test("filters harness account environments and composes custom registries with direct providers", () => {
  const inherited = {
    PATH: "/usr/bin",
    claude_config_dir: "/inherited/claude",
    ANTHROPIC_API_KEY: "fixture-env-key",
    ANTHROPIC_MODEL: "sonnet",
    CODEX_HOME: "/inherited/codex",
    CODEX_API_KEY: "fixture-codex-key",
  };

  assert.equal(buildExecutionEnvironment("claude", inherited).ANTHROPIC_API_KEY, "fixture-env-key");
  const claudeScoped = buildExecutionEnvironment("claude", inherited, inherited, { homePath: "/accounts/work-claude" });
  assert.equal(claudeScoped.CLAUDE_CONFIG_DIR, "/accounts/work-claude");
  assert.equal(claudeScoped.claude_config_dir, undefined);
  assert.equal(claudeScoped.ANTHROPIC_API_KEY, undefined);
  assert.equal(claudeScoped.ANTHROPIC_MODEL, "sonnet");

  const codexScoped = withAccountHome(inherited, codexAdapter.accounts, "/accounts/work-codex");
  assert.equal(codexScoped.CODEX_HOME, "/accounts/work-codex");
  assert.equal(codexScoped.CODEX_API_KEY, undefined);
  assert.equal(codexScoped.ANTHROPIC_API_KEY, "fixture-env-key");

  const directFixture = defineAdapter({
    id: "fixture-direct",
    label: "Fixture Direct",
    kind: "direct-provider",
    contractVersion: ADAPTER_CONTRACT_VERSION,
    modelProvider: "fixture",
    authority: { source: "env", variable: "OUTRIGHT_FIXTURE_KEY" },
    environment: ["OUTRIGHT_FIXTURE_KEY"],
    versions: { minimum: "1.0.0", belowMajor: 2 },
    capabilities: {
      permissionModes: { "read-only": "no-tools" },
      models: ["fixture-1"],
      reasoningEfforts: ["medium"],
      structuredOutput: "jsonl",
      hosted: true,
    },
    defaultModel: "fixture-1",
    detect: () => ({ available: true, version: "1.0.0", reason: "" }),
    buildLaunch: ({ run }) => ({ executable: "node", args: ["--", run.prompt], display: "fixture" }),
    normalize: (raw) => [{ type: "provider.event", payload: raw }],
  });

  const registry = createExecutionAdapterRegistry([codexAdapter, claudeAdapter, directFixture]);
  assert.deepEqual(registry.EXECUTION_ADAPTER_IDS, ["codex", "claude", "fixture-direct"]);
  assert.deepEqual(registry.DIRECT_PROVIDER_VARIABLES, ["OUTRIGHT_FIXTURE_KEY"]);

  const runtimeEnv = { PATH: "/usr/bin", outright_fixture_key: "fixture-secret", OUTRIGHT_FIXTURE_KEY: "fixture-secret" };
  assert.equal(registry.withoutDirectProviderCredentials(runtimeEnv).OUTRIGHT_FIXTURE_KEY, undefined);
  assert.equal(registry.withoutDirectProviderCredentials(runtimeEnv).outright_fixture_key, undefined);
  assert.equal(registry.buildExecutionEnvironment("codex", runtimeEnv).OUTRIGHT_FIXTURE_KEY, undefined);
  assert.equal(registry.buildExecutionEnvironment("fixture-direct", runtimeEnv).OUTRIGHT_FIXTURE_KEY, "fixture-secret");
  assert.throws(
    () => registry.buildExecutionEnvironment("fixture-direct", runtimeEnv, runtimeEnv, { homePath: "/accounts/none" }),
    { code: "PROVIDER_ACCOUNT_UNSUPPORTED" },
  );
  assert.throws(() => createExecutionAdapterRegistry([codexAdapter, codexAdapter]), /unique/);
  assert.throws(() => createExecutionAdapterRegistry("not-an-array"), TypeError);
});

const directSpec = (overrides = {}) => ({
  id: "fixture-direct",
  label: "Fixture Direct",
  kind: "direct-provider",
  contractVersion: ADAPTER_CONTRACT_VERSION,
  modelProvider: "fixture",
  authority: { source: "env", variable: "OUTRIGHT_TEST_SETTING" },
  environment: ["OUTRIGHT_TEST_SETTING"],
  versions: { minimum: "1.0.0", belowMajor: 2 },
  capabilities: { permissionModes: { "read-only": "no-tools" }, models: ["fixture-1"], reasoningEfforts: ["medium"], structuredOutput: "jsonl" },
  detect: () => ({ available: true, version: "1.0.0", reason: "" }),
  buildLaunch: () => ({ executable: "node", args: [] }),
  normalize: () => [],
  ...overrides,
});
const harnessSpec = (overrides = {}) => directSpec({
  id: "fixture-harness", kind: "harness", authority: { source: "harness-login" }, executable: "fixture", parseVersion: () => "1.0.0", detect: undefined, ...overrides,
});

test("a registry accepts only the objects defineAdapter returned", () => {
  const direct = defineAdapter(directSpec());
  const handBuilt = Object.freeze({ ...harnessSpec(), environment: Object.freeze(["OUTRIGHT_ANTHROPIC_API_KEY"]) });
  const refused = [
    handBuilt,
    Object.freeze({ ...codexAdapter }),
    { ...direct },
    Object.freeze(Object.create(codexAdapter)),
    new Proxy(codexAdapter, {}),
    Object.freeze({ id: "fixture-direct", buildLaunch: () => ({}), get environment() { return Object.freeze(["OUTRIGHT_TEST_SETTING"]); } }),
    ...[[123], ["Outright_Test_Setting"], ["TEST_SETTING"]].map((environment) => Object.freeze({ ...direct, environment: Object.freeze(environment) })),
    null, undefined, "codex",
  ];
  for (const adapter of refused) assert.throws(() => createExecutionAdapterRegistry([claudeAdapter, adapter]), { name: "TypeError", message: /defineAdapter/ });
  assert.deepEqual(createExecutionAdapterRegistry([codexAdapter, direct]).EXECUTION_ADAPTER_IDS, ["codex", "fixture-direct"]);
});

test("only a direct provider receives the variables it declares", () => {
  const direct = defineAdapter(directSpec());
  const harness = defineAdapter(harnessSpec({ environment: ["OUTRIGHT_ANTHROPIC_API_KEY", "OUTRIGHT_TEST_SETTING"] }));
  assert.deepEqual(harness.environment, []);
  const registry = createExecutionAdapterRegistry([harness, direct]);
  const inherited = { PATH: "/usr/bin", outright_test_setting: "test-inherited", OUTRIGHT_OTHER: "test-other", Outright_Mixed: "test-mixed" };
  const runtime = { OUTRIGHT_TEST_SETTING: "test-runtime", OUTRIGHT_ANTHROPIC_API_KEY: "test-api-key", OUTRIGHT_OTHER: "test-other" };
  assert.deepEqual(registry.DIRECT_PROVIDER_VARIABLES, ["OUTRIGHT_TEST_SETTING"]);
  assert.deepEqual(registry.buildExecutionEnvironment(harness.id, runtime, { ...inherited, OUTRIGHT_ANTHROPIC_API_KEY: "test-api-key" }), { PATH: "/usr/bin" });
  assert.deepEqual(registry.buildExecutionEnvironment(direct.id, runtime, inherited), { PATH: "/usr/bin", OUTRIGHT_TEST_SETTING: "test-runtime" });
  for (const variable of ["Outright_Test_Setting", "TEST_SETTING", 123]) {
    assert.throws(() => defineAdapter(directSpec({ environment: ["OUTRIGHT_TEST_SETTING", variable] })), /launch environment/, String(variable));
  }
});

test("a defined adapter keeps what was checked and cannot be changed", () => {
  // Each getter answers differently after the first read.
  const changing = (first, later) => { let reads = 0; return { enumerable: true, get: () => (reads++ ? later : first) }; };
  const spec = Object.defineProperties(harnessSpec(), {
    kind: changing("harness", "direct-provider"),
    environment: changing([], ["OUTRIGHT_ANTHROPIC_API_KEY"]),
  });
  const harness = defineAdapter(spec);
  assert.deepEqual([harness.kind, harness.environment], ["harness", []]);

  const source = directSpec();
  const direct = defineAdapter(source);
  source.environment.push("OUTRIGHT_ANTHROPIC_API_KEY");
  source.authority.variable = "OUTRIGHT_ANTHROPIC_API_KEY";
  assert.deepEqual([direct.environment, direct.authority.variable], [["OUTRIGHT_TEST_SETTING"], "OUTRIGHT_TEST_SETTING"]);
  const assertFrozen = (value, name) => {
    if (!value || typeof value !== "object") return;
    assert.ok(Object.isFrozen(value), name);
    for (const [key, item] of Object.entries(value)) assertFrozen(item, `${name}.${key}`);
  };
  for (const adapter of [codexAdapter, claudeAdapter, harness, direct]) assertFrozen(adapter, adapter.id);

  assert.throws(() => defineAdapter(directSpec({ id: ["fixture-direct"] })), /short lowercase identifier/);
});

test("a specification holds functions only where the contract asks for one", () => {
  const asFunction = (record) => Object.assign(() => {}, record);
  const { capabilities, versions, authority } = directSpec();
  const accounts = { ...codexAdapter.accounts, isCredential: undefined, overridesLogin: undefined, isCredentialSwitch: undefined, isUnreported: undefined };
  assert.equal(defineAdapter(harnessSpec({ accounts })).accounts.parseIdentity, accounts.parseIdentity);
  for (const [place, spec] of [
    ["capabilities", directSpec({ capabilities: asFunction(capabilities) })],
    ["capabilities.permissionModes", directSpec({ capabilities: { ...capabilities, permissionModes: asFunction(capabilities.permissionModes) } })],
    ["capabilities.unhonoredModels", directSpec({ capabilities: { ...capabilities, unhonoredModels: asFunction({}) } })],
    ["capabilities.models.1", directSpec({ capabilities: { ...capabilities, models: ["fixture-1", () => {}] } })],
    ["versions", directSpec({ versions: asFunction(versions) })],
    ["authority", directSpec({ authority: asFunction(authority) })],
    ["environment.1", directSpec({ environment: ["OUTRIGHT_TEST_SETTING", () => {}] })],
    ["accounts", harnessSpec({ accounts: asFunction(accounts) })],
    ["accounts.credentialVariables.0", harnessSpec({ accounts: { ...accounts, credentialVariables: [() => {}] } })],
    ["sessionIdentity", harnessSpec({ sessionIdentity: asFunction({ nativeField: "id" }) })],
    ["modelAliases", harnessSpec({ modelAliases: asFunction({}) })],
    ["other", harnessSpec({ other: () => {} })],
  ]) assert.throws(() => defineAdapter(spec), { name: "TypeError", message: `Invalid execution adapter: specification.${place} must be data, not a function` }, place);
});

test("reads versions with their prerelease suffix in linear time", () => {
  for (const [text, version] of [
    ["codex-cli 0.162.1", "0.162.1"], ["2.1.296 (Claude Code)", "2.1.296"], ["v1.2.3+build", "1.2.3"],
    ["codex-cli 0.162.1-rc.1", "0.162.1-rc.1"], ["0.162.1--x", "0.162.1--x"], ["0.162.1-rc.1. See 2.0.0", "0.162.1-rc.1"],
    ["1.2.3.4", null], ["1.2.3-", null], ["1.2.3-.4", null], ["development build", null], [null, null],
  ]) assert.equal(contractExports.parseSemanticVersion(text), version, String(text));
  const started = performance.now();
  contractExports.parseSemanticVersion(`0.0.0--${".-0.0.0--".repeat(40_000)}.`);
  contractExports.parseSemanticVersion(`0.0.0--.${"-0.0.0--.".repeat(40_000)}`);
  assert.ok(performance.now() - started < 5_000, "a long version text is read without rescanning it");
});

test("normalizes codex and claude events and checks contract helpers", () => {
  const codexEvents = [
    { type: "thread.started", thread_id: "thread-1" },
    { type: "item.started", item: { id: "i1", type: "command_execution", command: "pwd" } },
    { type: "item.completed", item: { id: "i2", type: "agent_message", text: "READY" } },
    { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 4 } },
    { type: "turn.failed", error: { message: "fixture failure" } },
  ].flatMap((record) => codexAdapter.normalize(record));
  for (const event of codexEvents) assert.ok(NORMALIZED_EVENT_TYPES.includes(event.type));
  assert.deepEqual(codexEvents.map((event) => event.type), [
    "session", "tool.started", "assistant.message", "usage", "provider.failure",
  ]);
  assert.equal(codexEvents.at(-1).payload.terminal, true);

  const claudeEvents = [
    { type: "system", subtype: "init", session_id: "sess-1" },
    { type: "stream_event", event: { delta: { type: "text_delta", text: "OK" } } },
    { type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t1", name: "Read" }] } },
    { type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", utilization: 0.25, resetsAt: 1791650400, status: "allowed" } },
    { type: "result", is_error: false, result: "OK", total_cost_usd: 0.01, usage: { input_tokens: 5, output_tokens: 2 } },
  ].flatMap((record) => claudeAdapter.normalize(record));
  for (const event of claudeEvents) assert.ok(NORMALIZED_EVENT_TYPES.includes(event.type));
  assert.deepEqual(claudeEvents.map((event) => event.type), [
    "session", "assistant.delta", "tool.started", "model", "rate_limit", "assistant.message", "usage",
  ]);

  assert.equal(describeAdapter(codexAdapter).id, "codex");
  assert.equal(describeAdapter(claudeAdapter).capabilities.usageLimits, true);
  assert.equal(versionCompatibility(codexAdapter, codexAdapter.parseVersion("codex-cli 0.162.1")).compatible, true);
  assert.equal(versionCompatibility(claudeAdapter, claudeAdapter.parseVersion("2.1.296 (Claude Code)")).compatible, true);
  assert.equal(modelMatches(claudeAdapter, "sonnet", "claude-sonnet-5-5-20261001"), true);
  assert.equal(requestedModel(codexAdapter, ""), "");
  assert.equal(isModelName("gpt-5.4"), true);
  assert.equal(isProviderSessionId("01a12627-f09a-7fd1-acee-6058eb376e35"), true);
});
