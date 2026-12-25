import { claudeAdapter, codexAdapter, createExecutionAdapterRegistry } from "@outright/agent-steps";
import { anthropicApiAdapter } from "./anthropic-api.mjs";

export {
  describeAdapter,
  isModelName,
  isProviderSessionId,
  MODEL_NAME_REQUIREMENT,
  modelMatches,
  requestedModel,
  versionCompatibility,
  withAccountHome,
} from "@outright/agent-steps";

// Adding a provider means adding an adapter here. Persisted runs and
// conversations store only the adapter id, so ids are permanent.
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
} = createExecutionAdapterRegistry([codexAdapter, claudeAdapter, anthropicApiAdapter]);
