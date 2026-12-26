import path from "node:path";
import { claudeAdapter } from "./claude.mjs";
import { codexAdapter } from "./codex.mjs";
import { configurationError, isDirectProviderVariableName, validateRunConfiguration } from "./contract.mjs";

export * from "./contract.mjs";
export { claudeAdapter } from "./claude.mjs";
export { codexAdapter } from "./codex.mjs";

// Outright's own direct-provider settings. The adapter that reads them lives
// in the app, but they are removed from every environment built here, so a
// registry without that adapter never hands them to a harness.
const OUTRIGHT_DIRECT_PROVIDER_VARIABLES = Object.freeze(["OUTRIGHT_ANTHROPIC_API_KEY", "OUTRIGHT_ANTHROPIC_BASE_URL"]);

// An added account's login is the one in its home: every inherited
// credential source (accounts.isCredential) is removed.
export function withAccountHome(environment, { homeVariable, isCredential }, homePath) {
  // Windows names are case-insensitive; never leave a second spelling behind.
  const scoped = Object.fromEntries(Object.entries(environment).filter(([key]) => key.toUpperCase() !== homeVariable && !isCredential(key.toUpperCase())));
  scoped[homeVariable] = homePath;
  return scoped;
}

export function createExecutionAdapterRegistry(adapters) {
  if (!Array.isArray(adapters)) throw new TypeError("Execution adapters must be an array");
  const EXECUTION_ADAPTERS = Object.freeze([...adapters]);
  const adapterEnvironments = new Map();
  for (const adapter of EXECUTION_ADAPTERS) {
    if (!adapter || typeof adapter !== "object" || typeof adapter.id !== "string" || !adapter.id
      || typeof adapter.buildLaunch !== "function" || !Object.isFrozen(adapter)) {
      throw new TypeError("Each execution adapter must be created with defineAdapter");
    }
    // Even a frozen adapter can declare its environment with a getter. Use the
    // same snapshot when removing and restoring direct-provider variables.
    const declaredEnvironment = adapter.environment;
    if (!Array.isArray(declaredEnvironment) || !Object.isFrozen(declaredEnvironment)) {
      throw new TypeError("The execution adapter environment must be a frozen array from defineAdapter");
    }
    const environment = [...declaredEnvironment];
    if (!environment.every((variable) => typeof variable === "string")) {
      throw new TypeError("Execution adapter environment names must be strings");
    }
    if (!environment.every(isDirectProviderVariableName)) {
      throw new TypeError("Execution adapter environment must use uppercase OUTRIGHT_ names");
    }
    adapterEnvironments.set(adapter, environment);
  }
  const EXECUTION_ADAPTER_IDS = Object.freeze(EXECUTION_ADAPTERS.map((adapter) => adapter.id));
  if (new Set(EXECUTION_ADAPTER_IDS).size !== EXECUTION_ADAPTER_IDS.length) {
    throw new TypeError("Execution adapter ids must be unique");
  }

  function findExecutionAdapter(id) {
    return EXECUTION_ADAPTERS.find((adapter) => adapter.id === id) ?? null;
  }

  function requireExecutionAdapter(id) {
    const adapter = findExecutionAdapter(id);
    // The submitted value is not echoed; it may be any JSON type or length.
    if (!adapter) throw configurationError(`Provider must be one of ${EXECUTION_ADAPTER_IDS.join(", ")}`, "PROVIDER_UNKNOWN", 400);
    return adapter;
  }

  // Static preflight shared by enqueue and launch. Availability and version
  // compatibility are separate, asynchronous discovery checks.
  function validateExecutionConfiguration(config) {
    const adapter = requireExecutionAdapter(config.provider);
    validateRunConfiguration(adapter, config);
    return adapter;
  }

  // Only a fresh Codex argv names the worktree. Every other launch works in the
  // directory it is spawned in, so the result carries it as `cwd` for spawn.
  // Make relative paths absolute so Codex's -C names the same directory as
  // cwd. On POSIX the filesystem must resolve parent segments and symlinks.
  function buildExecutionLaunch({ conversation, worktreePath = conversation?.worktreePath, run, sessionId } = {}) {
    const adapter = validateExecutionConfiguration({ ...run, sessionId });
    let directory = worktreePath;
    if (typeof worktreePath === "string" && worktreePath && !path.isAbsolute(worktreePath)) {
      directory = process.platform === "win32"
        ? path.resolve(worktreePath)
        : `${process.cwd().replace(/\/$/, "")}/${worktreePath}`;
    }
    const launch = adapter.buildLaunch({ worktreePath: directory, run, sessionId: sessionId || null });
    return directory ? { ...launch, cwd: directory } : launch;
  }

  // Direct-provider variables are removed from every spawn and handed only to
  // the adapter that declares them. A harness keeps its CLI's own authority,
  // including any credentials the user configured for that CLI.
  const DIRECT_PROVIDER_VARIABLES = Object.freeze([...adapterEnvironments.values()].flat());
  const directProviderVariables = new Set([...OUTRIGHT_DIRECT_PROVIDER_VARIABLES, ...DIRECT_PROVIDER_VARIABLES]);

  // The base environment for any subprocess that is not a direct-provider run.
  // Windows names are case-insensitive.
  function withoutDirectProviderCredentials(environment = process.env) {
    return Object.fromEntries(Object.entries(environment).filter(([key]) => !directProviderVariables.has(key.toUpperCase())));
  }

  // A configured account selects its CLI home directory; the default account
  // keeps whatever home and credentials the inherited environment selects.
  function buildExecutionEnvironment(id, runtimeEnvironment = process.env, inherited = runtimeEnvironment, account = null) {
    const adapter = requireExecutionAdapter(id);
    const environment = withoutDirectProviderCredentials(inherited);
    for (const variable of adapterEnvironments.get(adapter)) if (runtimeEnvironment[variable]) environment[variable] = runtimeEnvironment[variable];
    if (account?.homePath) {
      if (!adapter.accounts) throw configurationError(`${adapter.label} has no selectable accounts`, "PROVIDER_ACCOUNT_UNSUPPORTED");
      return withAccountHome(environment, adapter.accounts, account.homePath);
    }
    return environment;
  }

  return Object.freeze({
    EXECUTION_ADAPTERS,
    EXECUTION_ADAPTER_IDS,
    DIRECT_PROVIDER_VARIABLES,
    findExecutionAdapter,
    requireExecutionAdapter,
    validateExecutionConfiguration,
    buildExecutionLaunch,
    withoutDirectProviderCredentials,
    buildExecutionEnvironment,
  });
}

export const {
  EXECUTION_ADAPTERS,
  EXECUTION_ADAPTER_IDS,
  DIRECT_PROVIDER_VARIABLES,
  findExecutionAdapter,
  requireExecutionAdapter,
  validateExecutionConfiguration,
  buildExecutionLaunch,
  withoutDirectProviderCredentials,
  buildExecutionEnvironment,
} = createExecutionAdapterRegistry([codexAdapter, claudeAdapter]);
