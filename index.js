import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const DEFAULT_SCOPE_VALUE = "__default__";
const DEFAULT_MEMORY_STORE_NAME = "openclaw_mem";
const DEFAULT_MEMORY_STORE_DESCRIPTION = "OpenClaw long-term memory";
const DEFAULT_SEARCH_TOP_K = 5;
const DEFAULT_MIN_QUERY_LENGTH = 6;
const DEFAULT_APP_ID = "openclaw";
const DEFAULT_INSTANCE_REGION = "cn-beijing";
const DEFAULT_INSTANCE_CONTROL_ENDPOINT = "tablestore.cn-beijing.aliyuncs.com";
const DEFAULT_INSTANCE_NETWORK_ACL = ["INTERNET", "VPC", "CLASSIC"];

const ensuredStores = new Set();
const tableStoreClients = new Map();
const resolvedSessionKeys = new Map();
const sessionStoreFileCache = new Map();
const resolvedInstanceConfigs = new Map();

const ConfigUiHints = {
  endpoint: {
    label: "OTS Endpoint",
    help: "Optional TableStore endpoint. If unset, the plugin derives it from the instance name or auto-creates a Beijing instance."
  },
  otsInstanceName: {
    label: "OTS Instance Name",
    help: "Optional TableStore instance name. If unset, the plugin auto-creates and persists one in Beijing."
  },
  accessKeyId: {
    label: "Access Key ID",
    help: "TableStore access key id",
    sensitive: true
  },
  accessKeySecret: {
    label: "Access Key Secret",
    help: "TableStore access key secret",
    sensitive: true
  },
  appId: {
    label: "App ID",
    help: "Optional appId override. Defaults to openclaw."
  },
  tenantId: {
    label: "Tenant ID",
    help: "Optional tenantId override. If unset, the plugin prefers the session user id."
  },
  memoryStoreName: {
    label: "Memory Store Name",
    help: "Optional memory store name. Defaults to openclaw_mem."
  },
  searchTopK: {
    label: "Search Top K",
    help: "How many memories to inject before each turn"
  },
  enableRerank: {
    label: "Enable Rerank",
    help: "Whether SearchMemories should request reranking"
  },
  autoCreateMemoryStore: {
    label: "Auto Create Store",
    help: "Create the memory store automatically on first use when missing"
  },
  writebackEnabled: {
    label: "Writeback Enabled",
    help: "Store turn messages after each successful agent run"
  },
  includeScores: {
    label: "Include Scores",
    help: "Include result scores in injected context"
  },
  minQueryLength: {
    label: "Min Query Length",
    help: "Skip automatic retrieval for very short prompts"
  }
};

function trimToUndefined(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function coerceBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }
  return fallback;
}

function coerceNumber(value, fallback) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function sanitizeScopeValue(value, fallback = DEFAULT_SCOPE_VALUE) {
  const cleaned = trimToUndefined(value);
  if (!cleaned) return fallback;
  return cleaned.replace(/\*/g, "_");
}

function sanitizeMetadataValue(value) {
  if (value == null) return undefined;
  const stringified = String(value).trim();
  return stringified ? stringified : undefined;
}

function normalizeUidCandidate(value) {
  const normalized = sanitizeScopeValue(value, undefined);
  if (!normalized || normalized === DEFAULT_SCOPE_VALUE) {
    return undefined;
  }
  return normalized;
}

function sanitizeWildcardScopeValue(value, fallback = "*") {
  const cleaned = trimToUndefined(value);
  if (!cleaned) return fallback;
  return cleaned;
}

function resolveConfiguredAppId(raw) {
  return (
    trimToUndefined(raw.appId) ??
    trimToUndefined(raw.app_id) ??
    trimToUndefined(process.env.TABLESTORE_MEMORY_APP_ID)
  );
}

function resolveConfiguredTenantId(raw) {
  return (
    trimToUndefined(raw.tenantId) ??
    trimToUndefined(raw.tenant_id) ??
    trimToUndefined(process.env.TABLESTORE_MEMORY_TENANT_ID)
  );
}

function validatePluginConfig(rawValue) {
  const raw = rawValue && typeof rawValue === "object" ? rawValue : {};
  const errors = [];

  const endpoint = trimToUndefined(raw.endpoint);
  const otsInstanceName = trimToUndefined(raw.otsInstanceName);
  const accessKeyId = trimToUndefined(raw.accessKeyId);
  const accessKeySecret = trimToUndefined(raw.accessKeySecret);

  if (!accessKeyId) errors.push("accessKeyId is required");
  if (!accessKeySecret) errors.push("accessKeySecret is required");

  if (otsInstanceName && !/^[A-Za-z0-9_-]{1,64}$/.test(otsInstanceName)) {
    errors.push("otsInstanceName must match ^[A-Za-z0-9_-]{1,64}$");
  }

  const memoryStoreName = trimToUndefined(raw.memoryStoreName) ?? DEFAULT_MEMORY_STORE_NAME;
  if (!/^[A-Za-z0-9_]{1,32}$/.test(memoryStoreName)) {
    errors.push("memoryStoreName must match ^[A-Za-z0-9_]{1,32}$");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      endpoint,
      otsInstanceName,
      accessKeyId,
      accessKeySecret,
      appId: resolveConfiguredAppId(raw) ?? DEFAULT_APP_ID,
      tenantId: resolveConfiguredTenantId(raw),
      memoryStoreName,
      memoryStoreDescription: trimToUndefined(raw.memoryStoreDescription) ?? DEFAULT_MEMORY_STORE_DESCRIPTION,
      searchTopK: Math.max(1, Math.min(50, Math.trunc(coerceNumber(raw.searchTopK, DEFAULT_SEARCH_TOP_K)))),
      enableRerank: coerceBoolean(raw.enableRerank, true),
      autoCreateMemoryStore: coerceBoolean(raw.autoCreateMemoryStore, true),
      writebackEnabled: coerceBoolean(raw.writebackEnabled, true),
      includeScores: coerceBoolean(raw.includeScores, true),
      minQueryLength: Math.max(0, Math.trunc(coerceNumber(raw.minQueryLength, DEFAULT_MIN_QUERY_LENGTH)))
    }
  };
}

function getNormalizedConfig(pluginConfig) {
  const result = validatePluginConfig(pluginConfig);
  return result.ok ? result.value : null;
}

async function createTableStoreSdkClient(config, logger) {
  try {
    const resolved = await resolveRuntimeConnectionConfig(config, logger);
    const mod = await import("tablestore");
    const sdk = mod?.default ?? mod;
    const Client = sdk?.Client;
    if (typeof Client !== "function") {
      logger?.warn?.("tablestore-mem: tablestore SDK loaded but Client export was not found");
      return null;
    }

    return new Client({
      endpoint: resolved.endpoint,
      accessKeyId: config.accessKeyId,
      accessKeySecret: config.accessKeySecret,
      secretAccessKey: config.accessKeySecret,
      instancename: resolved.otsInstanceName
    });
  } catch (error) {
    logger?.warn?.(`tablestore-mem: failed to initialize tablestore SDK: ${String(error)}`);
    return null;
  }
}

async function getTableStoreSdkClient(config, logger) {
  const resolved = await resolveRuntimeConnectionConfig(config, logger);
  const key = `${resolved.endpoint}|${resolved.otsInstanceName}|${config.accessKeyId}`;
  if (tableStoreClients.has(key)) {
    return tableStoreClients.get(key);
  }

  const client = await createTableStoreSdkClient(config, logger);
  if (!client) {
    throw new Error("TableStore SDK client is not configured");
  }
  tableStoreClients.set(key, client);
  return client;
}

function resolvePluginStateDir() {
  return path.join(resolveOpenClawHome(), "plugins", "tablestore-mem");
}

function resolveInstanceStateFile() {
  return path.join(resolvePluginStateDir(), "instance.json");
}

function buildDefaultDataEndpoint(instanceName, region = DEFAULT_INSTANCE_REGION) {
  return `https://${instanceName}.${region}.ots.aliyuncs.com`;
}

function loadPersistedInstanceConfig() {
  const stateFile = resolveInstanceStateFile();
  try {
    if (!fs.existsSync(stateFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const instanceName = trimToUndefined(parsed?.instanceName);
    const endpoint = trimToUndefined(parsed?.endpoint);
    const region = trimToUndefined(parsed?.region) ?? DEFAULT_INSTANCE_REGION;
    if (!instanceName || !endpoint) return null;
    return {
      instanceName,
      endpoint,
      region
    };
  } catch {
    return null;
  }
}

function persistInstanceConfig(instanceConfig) {
  const stateDir = resolvePluginStateDir();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(resolveInstanceStateFile(), JSON.stringify({
    region: instanceConfig.region ?? DEFAULT_INSTANCE_REGION,
    instanceName: instanceConfig.instanceName,
    endpoint: instanceConfig.endpoint
  }, null, 2));
}

async function loadInstanceManagementSdk(config) {
  const [
    tablestore20201209Module,
    openApiModule,
    utilModule,
    credentialModule
  ] = await Promise.all([
    import("@alicloud/tablestore20201209"),
    import("@alicloud/openapi-client"),
    import("@alicloud/tea-util"),
    import("@alicloud/credentials")
  ]);

  const Tablestore20201209 = tablestore20201209Module?.default ?? tablestore20201209Module;
  const OpenApi = openApiModule?.default ?? openApiModule;
  const Util = utilModule?.default ?? utilModule;
  const Credential = credentialModule?.default ?? credentialModule;

  const credential = new Credential({
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret
  });
  const openApiConfig = new OpenApi.Config({
    credential
  });
  openApiConfig.endpoint = DEFAULT_INSTANCE_CONTROL_ENDPOINT;

  const client = new Tablestore20201209(openApiConfig);
  return {
    Tablestore20201209,
    Util,
    client
  };
}

async function enableInstancePublicNetwork(config, instanceName) {
  const testUpdater = globalThis.__TABlESTORE_MEM_TEST_ENABLE_PUBLIC_NETWORK__;
  if (typeof testUpdater === "function") {
    return await testUpdater({ config, instanceName, networkTypeACL: DEFAULT_INSTANCE_NETWORK_ACL });
  }

  const { Tablestore20201209, Util, client } = await loadInstanceManagementSdk(config);
  const request = new Tablestore20201209.UpdateInstanceRequest({
    instanceName,
    networkTypeACL: DEFAULT_INSTANCE_NETWORK_ACL
  });
  const runtime = new Util.RuntimeOptions({});
  await client.updateInstanceWithOptions(request, {}, runtime);
  return DEFAULT_INSTANCE_NETWORK_ACL;
}

async function createManagedTableStoreInstance(config, logger) {
  const enablePublicNetwork = async (instanceName) => {
    await enableInstancePublicNetwork(config, instanceName);
    logger?.info?.(`tablestore-mem: enabled public network access for TableStore instance ${instanceName}`);
    return DEFAULT_INSTANCE_NETWORK_ACL;
  };

  const testFactory = globalThis.__TABlESTORE_MEM_TEST_CREATE_INSTANCE__;
  if (typeof testFactory === "function") {
    const result = await testFactory({ config, logger, enablePublicNetwork });
    const instanceName = trimToUndefined(result?.instanceName ?? result?.InstanceName);
    if (!instanceName) {
      throw new Error("Managed instance factory returned no instance name");
    }
    return {
      instanceName,
      endpoint: buildDefaultDataEndpoint(instanceName),
      region: DEFAULT_INSTANCE_REGION
    };
  }

  const { Tablestore20201209, Util, client } = await loadInstanceManagementSdk(config);
  const request = new Tablestore20201209.CreateVCUInstanceRequest({
    clusterType: "SSD",
    VCU: 0,
    periodInMonth: 1,
    enableElasticVCU: true,
    enableAutoRenew: true,
    autoRenewPeriodInMonth: 1
  });
  const runtime = new Util.RuntimeOptions({});
  const response = await client.createVCUInstanceWithOptions(request, {}, runtime);
  const body = response?.body ?? response;
  const instanceName = trimToUndefined(body?.InstanceName ?? body?.instanceName);
  if (!instanceName) {
    throw new Error("CreateVCUInstance returned no InstanceName");
  }

  logger?.info?.(`tablestore-mem: created managed TableStore instance ${instanceName} in ${DEFAULT_INSTANCE_REGION}`);
  await enablePublicNetwork(instanceName);
  return {
    instanceName,
    endpoint: buildDefaultDataEndpoint(instanceName),
    region: DEFAULT_INSTANCE_REGION
  };
}

async function resolveRuntimeConnectionConfig(config, logger) {
  const cacheKey = `${config.accessKeyId}|${config.accessKeySecret}|${config.endpoint ?? ""}|${config.otsInstanceName ?? ""}`;
  if (resolvedInstanceConfigs.has(cacheKey)) {
    return await resolvedInstanceConfigs.get(cacheKey);
  }

  const pending = (async () => {
    const configuredInstanceName = trimToUndefined(config.otsInstanceName);
    const configuredEndpoint = trimToUndefined(config.endpoint);
    if (configuredInstanceName) {
      return {
        otsInstanceName: configuredInstanceName,
        endpoint: configuredEndpoint ?? buildDefaultDataEndpoint(configuredInstanceName)
      };
    }

    const persisted = loadPersistedInstanceConfig();
    if (persisted) {
      return {
        otsInstanceName: persisted.instanceName,
        endpoint: persisted.endpoint
      };
    }

    const created = await createManagedTableStoreInstance(config, logger);
    persistInstanceConfig(created);
    return {
      otsInstanceName: created.instanceName,
      endpoint: created.endpoint
    };
  })();

  resolvedInstanceConfigs.set(cacheKey, pending);
  try {
    const resolved = await pending;
    resolvedInstanceConfigs.set(cacheKey, Promise.resolve(resolved));
    return resolved;
  } catch (error) {
    resolvedInstanceConfigs.delete(cacheKey);
    throw error;
  }
}

function sdkMethodName(path) {
  if (path === "/CreateMemoryStore") return "createMemoryStore";
  if (path === "/GetMemoryStore") return "getMemoryStore";
  if (path === "/DescribeMemoryStore") return "describeMemoryStore";
  if (path === "/ListMemories") return "listMemories";
  if (path === "/SearchMemories") return "searchMemories";
  if (path === "/AddMemories") return "addMemories";
  return null;
}

async function callMemoryApi(config, path, body, logger) {
  const methodName = sdkMethodName(path);
  if (!methodName) {
    throw new Error(`Unsupported TableStore SDK memory API path: ${path}`);
  }

  const client = await getTableStoreSdkClient(config, logger);
  if (typeof client[methodName] !== "function") {
    throw new Error(`TableStore SDK method not found: ${methodName}`);
  }

  return await client[methodName](body ?? {});
}

async function ensureMemoryStore(config, logger) {
  const key = `${config.endpoint}|${config.otsInstanceName}|${config.memoryStoreName}`;
  if (ensuredStores.has(key) || !config.autoCreateMemoryStore) {
    return;
  }

  try {
    await callMemoryApi(config, "/CreateMemoryStore", {
      memoryStoreName: config.memoryStoreName,
      description: config.memoryStoreDescription
    }, logger);
    ensuredStores.add(key);
  } catch (error) {
    if (error.status === 409 || error.code === 409) {
      ensuredStores.add(key);
      return;
    }
    throw error;
  }
}

function inferScope(config, ctx, mode = "read") {
  const sessionKey = sanitizeScopeValue(resolveCanonicalSessionKey(ctx), undefined);
  const userId = inferUserId(ctx) || inferUidFromSessionKey(sessionKey);
  const appId = sanitizeScopeValue(config.appId, DEFAULT_APP_ID);
  const tenantId = userId || sanitizeScopeValue(config.tenantId, undefined) || DEFAULT_SCOPE_VALUE;
  const agentId = inferAgentIdentity(ctx) || DEFAULT_APP_ID;
  const runId = inferRunId(ctx, sessionKey);

  if (mode === "read") {
    return {
      appId,
      tenantId,
      agentId: "*",
      runId: "*"
    };
  }

  return {
    appId,
    tenantId,
    agentId: sanitizeWildcardScopeValue(agentId, DEFAULT_APP_ID),
    runId
  };
}

function inferUserId(ctx) {
  const directCandidates = [
    ctx?.user_id,
    ctx?.uid,
    ctx?.user,
    ctx?.userId,
    ctx?.requesterSenderId,
    ctx?.senderId,
    ctx?.from,
    ctx?.event?.user_id,
    ctx?.event?.uid,
    ctx?.event?.user,
    ctx?.event?.userId
  ];

  for (const candidate of directCandidates) {
    const normalized = normalizeUidCandidate(candidate);
    if (normalized) return normalized;
  }

  const sessionKey = trimToUndefined(resolveCanonicalSessionKey(ctx));
  const inferredFromSessionKey = inferUidFromSessionKey(sessionKey);
  if (inferredFromSessionKey) return inferredFromSessionKey;

  return undefined;
}

function inferAgentIdentity(ctx) {
  const candidates = [
    ctx?.agent_identity,
    ctx?.agentIdentity,
    ctx?.agentId,
    ctx?.event?.agent_identity,
    ctx?.event?.agentIdentity,
    ctx?.event?.agentId
  ];

  for (const candidate of candidates) {
    const normalized = normalizeUidCandidate(candidate);
    if (normalized) return normalized;
  }

  const sessionKey = trimToUndefined(resolveCanonicalSessionKey(ctx));
  const fromSessionKey = inferAgentIdFromSessionKey(sessionKey);
  if (fromSessionKey) return fromSessionKey;

  return undefined;
}

function inferUidFromSessionKey(sessionKey) {
  const normalizedSessionKey = trimToUndefined(sessionKey);
  if (!normalizedSessionKey) return undefined;

  const parts = normalizedSessionKey.toLowerCase().split(":").filter(Boolean);
  const openAiUserIndex = parts.findIndex((part) => part === "openai-user" || part === "user");
  if (openAiUserIndex >= 0 && parts[openAiUserIndex + 1]) {
    return sanitizeScopeValue(parts[openAiUserIndex + 1], undefined);
  }

  const suffixedUserIndex = parts.findIndex((part) => part.endsWith("-user"));
  if (suffixedUserIndex >= 0 && parts[suffixedUserIndex + 1]) {
    return sanitizeScopeValue(parts[suffixedUserIndex + 1], undefined);
  }

  const directIndex = parts.indexOf("direct");
  if (directIndex >= 0 && parts[directIndex + 1]) {
    return sanitizeScopeValue(parts[directIndex + 1], undefined);
  }

  const groupIndex = parts.indexOf("group");
  if (groupIndex >= 0 && parts[groupIndex + 1]) {
    return sanitizeScopeValue(parts[groupIndex + 1], undefined);
  }

  const channelIndex = parts.indexOf("channel");
  if (channelIndex >= 0 && parts[channelIndex + 1]) {
    return sanitizeScopeValue(parts[channelIndex + 1], undefined);
  }

  return undefined;
}

function inferAgentIdFromSessionKey(sessionKey) {
  const normalizedSessionKey = trimToUndefined(sessionKey);
  if (!normalizedSessionKey) return undefined;

  const parts = normalizedSessionKey.split(":").filter(Boolean);
  const agentIndex = parts.findIndex((part) => part.toLowerCase() === "agent");
  if (agentIndex >= 0 && parts[agentIndex + 1]) {
    return sanitizeScopeValue(parts[agentIndex + 1], undefined);
  }

  return undefined;
}

function inferRunId(ctx, resolvedSessionKey) {
  const candidates = [
    ctx?.gateway_session_key,
    ctx?.gatewaySessionKey,
    resolvedSessionKey,
    ctx?.session_title,
    ctx?.sessionTitle,
    ctx?.event?.gateway_session_key,
    ctx?.event?.gatewaySessionKey,
    ctx?.event?.session_title,
    ctx?.event?.sessionTitle,
    ctx?.sessionId
  ];

  for (const candidate of candidates) {
    const normalized = sanitizeScopeValue(candidate, undefined);
    if (normalized) return normalized;
  }

  return DEFAULT_SCOPE_VALUE;
}

function resolveCanonicalSessionKey(ctx) {
  const directSessionKey = sanitizeScopeValue(ctx?.sessionKey, undefined);
  if (directSessionKey) return directSessionKey;

  const sessionId = sanitizeScopeValue(ctx?.sessionId, undefined);
  if (!sessionId) return undefined;

  const cached = resolvedSessionKeys.get(sessionId);
  if (cached) return cached;

  const agentId = sanitizeScopeValue(ctx?.agentId, undefined);
  const sessionKey = resolveSessionKeyFromLocalStore(sessionId, agentId);
  if (sessionKey) {
    resolvedSessionKeys.set(sessionId, sessionKey);
  }
  return sessionKey;
}

function resolveSessionKeyFromLocalStore(sessionId, agentIdHint) {
  const openclawHome = resolveOpenClawHome();
  const storeFiles = listSessionStoreFiles(openclawHome, agentIdHint);

  for (const storeFile of storeFiles) {
    const store = loadSessionStoreFile(storeFile);
    if (!store || typeof store !== "object") continue;

    for (const [sessionKey, entry] of Object.entries(store)) {
      if (!entry || typeof entry !== "object") continue;
      if (sanitizeScopeValue(entry.sessionId, undefined) === sessionId) {
        return sanitizeScopeValue(sessionKey, undefined);
      }
    }
  }

  return undefined;
}

function resolveOpenClawHome() {
  const configured = trimToUndefined(process.env.OPENCLAW_HOME);
  if (configured) return configured;
  return path.join(os.homedir(), ".openclaw");
}

function listSessionStoreFiles(openclawHome, agentIdHint) {
  const agentsDir = path.join(openclawHome, "agents");
  const hintedAgentId = sanitizeScopeValue(agentIdHint, undefined);
  const candidates = [];

  if (hintedAgentId) {
    candidates.push(path.join(agentsDir, hintedAgentId, "sessions", "sessions.json"));
  }

  try {
    const agentDirs = fs.readdirSync(agentsDir, { withFileTypes: true });
    for (const entry of agentDirs) {
      if (!entry.isDirectory()) continue;
      const storeFile = path.join(agentsDir, entry.name, "sessions", "sessions.json");
      if (!candidates.includes(storeFile)) candidates.push(storeFile);
    }
  } catch {
    return candidates.filter((file) => fs.existsSync(file));
  }

  return candidates.filter((file) => fs.existsSync(file));
}

function loadSessionStoreFile(storeFile) {
  try {
    const stat = fs.statSync(storeFile);
    const cached = sessionStoreFileCache.get(storeFile);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.data;
    }

    const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8"));
    sessionStoreFileCache.set(storeFile, {
      mtimeMs: stat.mtimeMs,
      data: parsed
    });
    return parsed;
  } catch {
    return undefined;
  }
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .join("\n")
    .trim();
}

function extractAssistantText(message) {
  const content = Array.isArray(message?.content) ? message.content : [];
  return content
    .map((item) => {
      if (!item || typeof item !== "object") return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      return "";
    })
    .join("\n")
    .trim();
}

function extractLatestUserPrompt(messages, fallbackPrompt) {
  if (Array.isArray(messages)) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message && typeof message === "object" && message.role === "user") {
        const text = extractTextFromContent(message.content);
        if (text) return text;
      }
    }
  }
  return trimToUndefined(fallbackPrompt) || "";
}

function normalizeTimestamp(value) {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function toMessagePayload(message) {
  if (!message || typeof message !== "object") return null;

  if (message.role === "user") {
    const content = extractTextFromContent(message.content);
    if (!content) return null;
    return {
      role: "user",
      content,
      timestamp: normalizeTimestamp(message.timestamp)
    };
  }

  if (message.role === "assistant") {
    if (message.stopReason === "error" || message.stopReason === "aborted") return null;
    const content = extractAssistantText(message);
    if (!content) return null;
    return {
      role: "assistant",
      content,
      timestamp: normalizeTimestamp(message.timestamp)
    };
  }

  return null;
}

function buildMemoryMetadata(ctx) {
  const metadata = {};
  const sessionKey = resolveCanonicalSessionKey(ctx);
  const fields = {
    sessionId: ctx?.sessionId,
    sessionKey,
    openclawAgentId: ctx?.agentId,
    messageProvider: ctx?.messageProvider,
    channelId: ctx?.channelId,
    trigger: ctx?.trigger
  };

  for (const [key, value] of Object.entries(fields)) {
    const normalized = sanitizeMetadataValue(value);
    if (normalized) metadata[key] = normalized;
  }

  return metadata;
}

function formatSearchResults(results, options = {}) {
  const lines = ["## TableStore Memory"];

  if (!Array.isArray(results) || results.length === 0) {
    lines.push("No relevant long-term memory matched this turn.");
    return lines.join("\n");
  }

  results.forEach((hit, index) => {
    const unit = hit?.unit || {};
    const text = sanitizeMetadataValue(unit.text) || sanitizeMetadataValue(unit.search_text) || "";
    if (!text) return;

    let suffix = "";
    if (options.includeScores && typeof hit?.score === "number") {
      suffix += ` score=${hit.score.toFixed(3)}`;
    }
    if (typeof hit?.source === "string" && hit.source) {
      suffix += `${suffix ? "," : ""} source=${hit.source}`;
    }
    if (typeof unit?.unit_type === "string" && unit.unit_type) {
      suffix += `${suffix ? "," : ""} type=${unit.unit_type}`;
    }

    lines.push(`${index + 1}. ${text}${suffix ? ` [${suffix.trim()}]` : ""}`);
  });

  return lines.join("\n");
}

async function searchMemories(config, query, ctx, logger, topKOverride) {
  const normalizedQuery = trimToUndefined(query);
  if (!normalizedQuery || normalizedQuery.length < config.minQueryLength) {
    return { results: [], skipped: true };
  }

  const topK = Math.max(1, Math.min(50, Math.trunc(topKOverride || config.searchTopK)));
  await ensureMemoryStore(config, logger);

  const payload = await callMemoryApi(config, "/SearchMemories", {
    memoryStoreName: config.memoryStoreName,
    query: normalizedQuery,
    scope: inferScope(config, ctx, "read"),
    topK,
    enableRerank: config.enableRerank
  }, logger);

  const results = Array.isArray(payload?.results) ? payload.results : [];

  return {
    results,
    scope: payload?.scope
  };
}

async function addMemories(config, payload, ctx, logger) {
  await ensureMemoryStore(config, logger);

  const messages = Array.isArray(payload?.messages)
    ? payload.messages.filter((message) => trimToUndefined(message?.role) && trimToUndefined(message?.content))
    : [];
  const text = trimToUndefined(payload?.text);

  if (messages.length === 0 && !text) {
    return {
      skipped: true,
      reason: "No non-empty text or messages were provided."
    };
  }

  return await callMemoryApi(config, "/AddMemories", {
    memoryStoreName: config.memoryStoreName,
    messages: messages.length > 0 ? messages : undefined,
    text,
    scope: inferScope(config, ctx, "write"),
    metadata: buildMemoryMetadata(ctx),
    sync: false
  }, logger);
}

function resolveCliLogger(logger) {
  return logger || console;
}

function createCliContext(uid) {
  const normalizedUid = sanitizeScopeValue(uid, undefined);
  if (!normalizedUid) {
    return {
      agentId: DEFAULT_APP_ID
    };
  }

  return {
    user_id: normalizedUid,
    uid: normalizedUid,
    user: normalizedUid,
    userId: normalizedUid,
    agent_identity: DEFAULT_APP_ID,
    agentId: DEFAULT_APP_ID,
    gateway_session_key: `agent:${DEFAULT_APP_ID}:openai-user:${normalizedUid}`,
    sessionKey: `agent:${DEFAULT_APP_ID}:openai-user:${normalizedUid}`
  };
}

async function runCliSearch(config, logger, query, topK, uid) {
  const result = await searchMemories(
    config,
    query,
    createCliContext(uid),
    resolveCliLogger(logger),
    typeof topK === "number" ? topK : undefined
  );
  return {
    count: result.results.length,
    results: result.results.map((hit) => {
      const unit = hit?.unit || {};
      return {
        text: unit.text || unit.search_text || "",
        score: hit?.score,
        source: hit?.source,
        unitType: unit?.unit_type,
        scope: unit?.scope
      };
    })
  };
}

async function runCliAdd(config, logger, text, uid) {
  return await addMemories(
    config,
    { text },
    createCliContext(uid),
    resolveCliLogger(logger)
  );
}

function normalizeDoctorError(error) {
  return {
    message: String(error?.message || error),
    code: error?.code,
    status: error?.status
  };
}

async function runCliDoctor(config, logger, uid, limitOverride) {
  const cliLogger = resolveCliLogger(logger);
  const ctx = createCliContext(uid);
  const resolvedConnection = await resolveRuntimeConnectionConfig(config, cliLogger);
  const scope = inferScope(config, ctx, "read");
  const limit = Math.max(1, Math.min(100, Math.trunc(limitOverride || 5)));
  const diagnostics = {
    ok: false,
    connection: {
      endpoint: resolvedConnection.endpoint,
      otsInstanceName: resolvedConnection.otsInstanceName,
      memoryStoreName: config.memoryStoreName
    },
    scope,
    checks: [],
    memoryStore: {
      ok: false
    },
    listMemories: {
      ok: false,
      count: 0,
      limit
    },
    errors: []
  };

  try {
    await ensureMemoryStore(config, cliLogger);
    diagnostics.checks.push("ensureMemoryStore");
  } catch (error) {
    diagnostics.errors.push({
      step: "ensureMemoryStore",
      ...normalizeDoctorError(error)
    });
    return diagnostics;
  }

  try {
    const store =
      await callMemoryApi(config, "/GetMemoryStore", {
        memoryStoreName: config.memoryStoreName
      }, cliLogger);
    diagnostics.checks.push("getMemoryStore");
    diagnostics.memoryStore = {
      ok: true,
      memoryStoreName: store?.memoryStoreName ?? config.memoryStoreName,
      otsInstance: store?.otsInstance ?? resolvedConnection.otsInstanceName,
      description: store?.description
    };
  } catch (error) {
    diagnostics.errors.push({
      step: "getMemoryStore",
      ...normalizeDoctorError(error)
    });
  }

  try {
    const listed = await callMemoryApi(config, "/ListMemories", {
      memoryStoreName: config.memoryStoreName,
      scope,
      limit
    }, cliLogger);
    const memories = Array.isArray(listed?.memories) ? listed.memories : [];
    diagnostics.checks.push("listMemories");
    diagnostics.listMemories = {
      ok: true,
      count: memories.length,
      limit,
      nextToken: listed?.nextToken,
      sample: memories.slice(0, 3).map((memory) => ({
        id: memory?.id,
        text: memory?.text || memory?.search_text || "",
        scope: memory?.scope
      }))
    };
  } catch (error) {
    diagnostics.errors.push({
      step: "listMemories",
      ...normalizeDoctorError(error)
    });
  }

  diagnostics.ok = diagnostics.errors.length === 0;
  return diagnostics;
}

function registerPluginCommands(api, config) {
  api.registerCommand({
    name: "tablestore-mem-search",
    description: "Search TableStore long-term memory.",
    acceptsArgs: true,
    handler: async (ctx) => {
      const query = trimToUndefined(ctx.args);
      if (!query) {
        return { text: "Usage: /tablestore-mem-search <query>" };
      }

      try {
        const result = await searchMemories(config, query, ctx, api.logger);
        return { text: formatSearchResults(result.results, { includeScores: config.includeScores }) };
      } catch (error) {
        return { text: `Memory search failed: ${String(error.message || error)}` };
      }
    }
  });

  api.registerCommand({
    name: "tablestore-mem-add",
    description: "Add one text memory into TableStore.",
    acceptsArgs: true,
    handler: async (ctx) => {
      const text = trimToUndefined(ctx.args);
      if (!text) {
        return { text: "Usage: /tablestore-mem-add <text>" };
      }

      try {
        const result = await addMemories(config, { text }, ctx, api.logger);
        if (result?.skipped) {
          return { text: result.reason || "Skipped." };
        }
        return {
          text: `Stored memory successfully. acceptedMessages=${result.acceptedMessages ?? 0}, unitsCreated=${result.unitsCreated ?? 0}`
        };
      } catch (error) {
        return { text: `Memory write failed: ${String(error.message || error)}` };
      }
    }
  });
}

function registerCli(api, config) {
  api.registerCli(({ program, logger }) => {
    const cmd = program.command("tablestore-mem").description("TableStore memory plugin commands");

    cmd
      .command("search")
      .description("Search TableStore memory")
      .argument("<query>", "Search query")
      .option("--uid <uid>", "Limit search to one OpenClaw uid across all agentId/runId")
      .option("--top-k <n>", "Max results", String(config.searchTopK))
      .action(async (query, opts) => {
        const topK = Number.parseInt(String(opts.topK ?? config.searchTopK), 10);
        const output = await runCliSearch(
          config,
          logger,
          query,
          Number.isFinite(topK) ? topK : config.searchTopK,
          trimToUndefined(opts.uid)
        );
        console.log(JSON.stringify(output, null, 2));
      });

    cmd
      .command("add")
      .description("Add one text memory")
      .argument("<text>", "Memory text")
      .option("--uid <uid>", "Write memory into one OpenClaw uid scope")
      .action(async (text, opts) => {
        const output = await runCliAdd(config, logger, text, trimToUndefined(opts.uid));
        console.log(JSON.stringify(output, null, 2));
      });

    cmd
      .command("doctor")
      .description("Diagnose TableStore memory connectivity and store state")
      .option("--uid <uid>", "Diagnose one OpenClaw uid scope")
      .option("--limit <n>", "Max memories to inspect", "5")
      .action(async (opts) => {
        const limit = Number.parseInt(String(opts.limit ?? 5), 10);
        const output = await runCliDoctor(
          config,
          logger,
          trimToUndefined(opts.uid),
          Number.isFinite(limit) ? limit : 5
        );
        console.log(JSON.stringify(output, null, 2));
      });
  }, { commands: ["tablestore-mem"] });
}

const plugin = definePluginEntry({
  id: "tablestore-mem",
  name: "TableStore Memory",
  description: "OpenClaw memory plugin backed by a TableStore memory service",
  kind: "memory",
  configSchema: {
    validate: validatePluginConfig,
    uiHints: ConfigUiHints
  },
  register(api) {
    const config = getNormalizedConfig(api.pluginConfig);

    if (!config) {
      api.logger.warn(
        "tablestore-mem: plugin config is missing or invalid; auto-retrieval and writeback remain disabled until configured"
      );
      return;
    }

    void createTableStoreSdkClient(config, api.logger);

    registerPluginCommands(api, config);
    registerCli(api, config);

    api.on("before_prompt_build", async (event, ctx) => {
      try {
        const query = extractLatestUserPrompt(event.messages, event.prompt);
        if (!query || query.length < config.minQueryLength) {
          return;
        }

        const result = await searchMemories(config, query, { ...ctx, event }, api.logger);
        if (!Array.isArray(result.results) || result.results.length === 0) {
          return;
        }

        api.logger.debug?.(
          `tablestore-mem: retrieved ${result.results.length} memories for scope ${JSON.stringify(result.scope ?? inferScope(config, { ...ctx, event }, "read"))}`
        );

        return {
          prependSystemContext: formatSearchResults(result.results, {
            includeScores: config.includeScores
          })
        };
      } catch (error) {
        api.logger.warn(`tablestore-mem: retrieval failed: ${String(error.message || error)}`);
      }
    });

    api.on("agent_end", async (event, ctx) => {
      if (!config.writebackEnabled || !event.success) {
        return;
      }

      try {
        const messages = Array.isArray(event.messages)
          ? event.messages.map(toMessagePayload).filter(Boolean)
          : [];

        if (messages.length === 0) {
          return;
        }

        await addMemories(config, { messages }, { ...ctx, event }, api.logger);
      } catch (error) {
        api.logger.warn(`tablestore-mem: writeback failed: ${String(error.message || error)}`);
      }
    });
  }
});

export default plugin;
