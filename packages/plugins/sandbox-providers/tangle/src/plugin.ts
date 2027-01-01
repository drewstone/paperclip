import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Sandbox, SandboxError, TimeoutError } from "@tangle-network/sandbox";
import type { CreateSandboxOptions, SandboxInstance } from "@tangle-network/sandbox";
import {
  definePlugin,
  PluginEnvironmentCreationCleanupError,
  readEnvironmentCreationCleanupError,
} from "@paperclipai/plugin-sdk";
import type {
  PluginEnvironmentCreationCleanup,
  PluginEnvironmentAcquireLeaseParams,
  PluginEnvironmentDestroyLeaseParams,
  PluginEnvironmentExecuteParams,
  PluginEnvironmentExecuteResult,
  PluginEnvironmentInspectLeaseParams,
  PluginEnvironmentLease,
  PluginEnvironmentLeaseObservation,
  PluginEnvironmentProbeParams,
  PluginEnvironmentProbeResult,
  PluginEnvironmentRealizeWorkspaceParams,
  PluginEnvironmentRealizeWorkspaceResult,
  PluginEnvironmentReleaseLeaseParams,
  PluginEnvironmentResumeLeaseParams,
  PluginEnvironmentTerminationReceipt,
  PluginEnvironmentValidateConfigParams,
  PluginEnvironmentValidationResult,
} from "@paperclipai/plugin-sdk";

interface TangleDriverConfig {
  apiKey: string | null;
  baseUrl: string | null;
  environment: string | null;
  runtime: "docker" | "firecracker" | null;
  cpuCores: number | null;
  memoryMB: number | null;
  diskGB: number | null;
  egressMode: "open" | "strict" | "blocked" | null;
  allowDomains: string[] | null;
  namePrefix: string;
  timeoutMs: number;
  reuseLease: boolean;
}

const DEFAULT_TIMEOUT_MS = 3_600_000;
const DEFAULT_BASE_URL = "https://sandbox.tangle.tools";
const EXEC_TIMEOUT_MIN_MS = 100;
const EXEC_TIMEOUT_MAX_MS = 600_000;
const FILE_WRITE_MAX_BYTES = 5 * 1024 * 1024;
const MIN_DELETE_AFTER_STOPPED_SECONDS = 300;
const PROBE_LIFETIME_SECONDS = 900;
const STATE_CONFIRM_TIMEOUT_MS = 60_000;
const STATE_POLL_INTERVAL_MS = 250;
const STDIN_MODE = 0o600;
const CREATION_CLEANUP_SCHEMA = "paperclip/environment-creation-cleanup/v1";
const CLEANUP_IDENTIFIER = /^[a-zA-Z0-9_-]{1,200}$/;
const WORKSPACE_DIR = "paperclip-workspace";
const FALLBACK_HOME = "/home/agent";
const ACTIVE_STATES = new Set(["pending", "provisioning", "running"]);
const STOPPED_STATES = new Set(["stopped"]);
const GONE_STATES = new Set(["expired", "deleted"]);

const clients = new Map<string, Sandbox>();

function parseOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseOptionalInteger(value: unknown): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const trimmed = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return trimmed.length > 0 ? trimmed : null;
}

function parseRuntime(value: unknown): "docker" | "firecracker" | null {
  return value === "docker" || value === "firecracker" ? value : null;
}

function parseEgressMode(value: unknown): "open" | "strict" | "blocked" | null {
  return value === "open" || value === "strict" || value === "blocked" ? value : null;
}

function normalizeNamePrefix(value: string | null): string {
  const normalized = (value ?? "paperclip")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  return normalized.length > 0 ? normalized.slice(0, 24).replace(/-+$/, "") : "paperclip";
}

function parseDriverConfig(raw: Record<string, unknown>): TangleDriverConfig {
  const timeoutMs = Number(raw.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  return {
    apiKey: parseOptionalString(raw.apiKey),
    baseUrl: parseOptionalString(raw.baseUrl),
    environment: parseOptionalString(raw.environment),
    runtime: parseRuntime(raw.runtime),
    cpuCores: parseOptionalInteger(raw.cpuCores),
    memoryMB: parseOptionalInteger(raw.memoryMB),
    diskGB: parseOptionalInteger(raw.diskGB),
    egressMode: parseEgressMode(raw.egressMode),
    allowDomains: parseStringArray(raw.allowDomains),
    namePrefix: normalizeNamePrefix(parseOptionalString(raw.namePrefix)),
    timeoutMs: Number.isFinite(timeoutMs) ? Math.trunc(timeoutMs) : DEFAULT_TIMEOUT_MS,
    reuseLease: raw.reuseLease === true,
  };
}

function resolveApiKey(config: TangleDriverConfig): string {
  if (config.apiKey) return config.apiKey;
  const envApiKey = process.env.TANGLE_API_KEY?.trim() ?? "";
  if (!envApiKey) {
    throw new Error("Tangle environments require an API key in config or TANGLE_API_KEY.");
  }
  return envApiKey;
}

function accountFingerprint(config: TangleDriverConfig): string {
  return createHash("sha256").update(`${resolveApiKey(config)}\n${config.baseUrl ?? DEFAULT_BASE_URL}`).digest("hex");
}

function clientFor(config: TangleDriverConfig): Sandbox {
  const cacheKey = accountFingerprint(config);
  let client = clients.get(cacheKey);
  if (!client) {
    client = new Sandbox({
      apiKey: resolveApiKey(config),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    });
    clients.set(cacheKey, client);
  }
  return client;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function isValidShellEnvKey(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function namePart(value: string): string {
  return value.replace(/[^a-z0-9]+/gi, "").slice(0, 8).toLowerCase();
}

function buildSandboxName(config: TangleDriverConfig, environmentId: string, runId: string): string {
  const envPart = namePart(environmentId) || "env";
  const runPart = namePart(runId) || randomUUID().slice(0, 8);
  return `${config.namePrefix}-${envPart}-${runPart}-${randomUUID().slice(0, 4)}`.slice(0, 256);
}

function sandboxMetadata(environmentId: string, runId: string): Record<string, string> {
  const metadata: Record<string, string> = { "paperclip-provider": "tangle" };
  const environment = environmentId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 63);
  const run = runId.replace(/[^A-Za-z0-9._-]+/g, "").slice(0, 63);
  if (environment) metadata["paperclip-environment"] = environment;
  if (run) metadata["paperclip-run"] = run;
  return metadata;
}

function lifetimeSeconds(requestedExpiresAt: string, now: number): number {
  const deadline = Date.parse(requestedExpiresAt);
  if (!Number.isFinite(deadline)) {
    throw new Error(`requestedExpiresAt is not a valid timestamp: ${requestedExpiresAt}`);
  }
  const seconds = Math.floor((deadline - now) / 1000);
  if (seconds < 1) {
    throw new Error("Tangle cannot bound a lease whose requested expiry is less than one second away.");
  }
  return seconds;
}

function createOptions(
  config: TangleDriverConfig,
  input: {
    name: string;
    metadata: Record<string, string>;
    requestedExpiresAt?: string | null;
    probe?: boolean;
  },
): CreateSandboxOptions {
  const resources = {
    ...(config.cpuCores != null ? { cpuCores: config.cpuCores } : {}),
    ...(config.memoryMB != null ? { memoryMB: config.memoryMB } : {}),
    ...(config.diskGB != null ? { diskGB: config.diskGB } : {}),
  };
  const options: CreateSandboxOptions = {
    name: input.name,
    agent: false,
    metadata: input.metadata,
    ...(config.environment ? { environment: config.environment } : {}),
    ...(config.runtime ? { runtime: config.runtime } : {}),
    ...(Object.keys(resources).length > 0 ? { resources } : {}),
    ...(config.egressMode
      ? {
          egressPolicy: {
            mode: config.egressMode,
            ...(config.allowDomains ? { allowDomains: config.allowDomains } : {}),
          },
        }
      : {}),
  };
  if (input.probe) {
    options.maxLifetimeSeconds = PROBE_LIFETIME_SECONDS;
    options.deleteAfterStoppedSeconds = MIN_DELETE_AFTER_STOPPED_SECONDS;
  } else if (input.requestedExpiresAt) {
    options.maxLifetimeSeconds = lifetimeSeconds(input.requestedExpiresAt, Date.now());
    options.deleteAfterStoppedSeconds = MIN_DELETE_AFTER_STOPPED_SECONDS;
  }
  return options;
}

function creationCleanup(
  config: TangleDriverConfig,
  sandboxId: string,
  owner: { companyId: string; environmentId: string; runId: string },
  metadata: Record<string, string>,
): PluginEnvironmentCreationCleanup {
  return {
    providerLeaseId: sandboxId,
    companyId: owner.companyId,
    environmentId: owner.environmentId,
    runId: owner.runId,
    attemptId: randomUUID(),
    accountFingerprint: accountFingerprint(config),
    labels: Object.fromEntries(Object.entries(metadata).filter(([, value]) => CLEANUP_IDENTIFIER.test(value))),
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof SandboxError && error.catalogCode === "NOT_FOUND";
}

function isInvalidState(error: unknown): boolean {
  return error instanceof SandboxError && error.catalogCode === "INVALID_STATE";
}

function isTimeout(error: unknown): boolean {
  return error instanceof TimeoutError
    || (error instanceof SandboxError && (error.catalogCode === "TIMEOUT" || /timed out/i.test(error.message)));
}

async function sandboxOrNull(client: Sandbox, sandboxId: string): Promise<SandboxInstance | null> {
  try {
    return await client.get(sandboxId);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

async function checkFailedCreation(
  client: Sandbox,
  config: TangleDriverConfig,
  params: PluginEnvironmentDestroyLeaseParams,
): Promise<void> {
  const cleanup = readEnvironmentCreationCleanupError({
    data: { schema: CREATION_CLEANUP_SCHEMA, cleanup: params.leaseMetadata?.failedCreateCleanup },
  });
  const matches = cleanup !== null
    && cleanup.companyId === params.companyId
    && cleanup.environmentId === params.environmentId
    && cleanup.providerLeaseId === params.providerLeaseId
    && cleanup.accountFingerprint === accountFingerprint(config);
  const sandbox = matches ? await sandboxOrNull(client, cleanup.providerLeaseId) : null;
  const metadata = sandbox?.metadata ?? {};
  if (!matches || (sandbox && Object.entries(cleanup.labels).some(([key, value]) => metadata[key] !== value))) {
    throw new Error("The failed-creation cleanup does not match a Tangle sandbox that this environment created.");
  }
}

async function confirmState(
  client: Sandbox,
  sandboxId: string,
  accept: (sandbox: SandboxInstance | null) => boolean,
  description: string,
): Promise<SandboxInstance | null> {
  const deadline = Date.now() + STATE_CONFIRM_TIMEOUT_MS;
  for (;;) {
    const sandbox = await sandboxOrNull(client, sandboxId);
    if (sandbox) await sandbox.refresh();
    const current = sandbox ? await sandboxOrNull(client, sandboxId) : null;
    if (accept(current)) return current;
    if (Date.now() >= deadline) {
      throw new Error(`Tangle did not confirm that sandbox ${sandboxId} is ${description} (last status: ${current?.status ?? "missing"}).`);
    }
    await sleep(STATE_POLL_INTERVAL_MS);
  }
}

async function destroySandbox(client: Sandbox, sandboxId: string): Promise<PluginEnvironmentTerminationReceipt> {
  const sandbox = await sandboxOrNull(client, sandboxId);
  if (sandbox) {
    try {
      await sandbox.delete();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  await confirmState(
    client,
    sandboxId,
    (current) => current === null || GONE_STATES.has(current.status),
    "destroyed",
  );
  return { providerLeaseId: sandboxId, state: "destroyed" };
}

async function stopSandbox(client: Sandbox, sandboxId: string): Promise<PluginEnvironmentTerminationReceipt> {
  const sandbox = await sandboxOrNull(client, sandboxId);
  if (!sandbox || GONE_STATES.has(sandbox.status)) {
    return { providerLeaseId: sandboxId, state: "destroyed" };
  }
  if (sandbox.status !== "stopped") await sandbox.stop();
  const confirmed = await confirmState(
    client,
    sandboxId,
    (current) => current === null || current.status === "stopped" || GONE_STATES.has(current.status),
    "stopped",
  );
  return { providerLeaseId: sandboxId, state: confirmed && !GONE_STATES.has(confirmed.status) ? "stopped" : "destroyed" };
}

async function ensureRunning(sandbox: SandboxInstance): Promise<void> {
  await sandbox.refresh();
  if (sandbox.status === "stopped") await sandbox.resume();
  if (sandbox.status !== "running") {
    await sandbox.refresh();
  }
  if (sandbox.status !== "running") {
    throw new Error(`Tangle sandbox ${sandbox.id} is ${sandbox.status} and cannot run commands.`);
  }
}

async function detectHome(sandbox: SandboxInstance): Promise<string> {
  const result = await sandbox.exec('printf "%s\\n" "${HOME:-$(pwd)}"', { timeoutMs: 30_000 });
  const home = result.exitCode === 0 ? result.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
  return home && home.startsWith("/") ? home : FALLBACK_HOME;
}

async function ensureWorkspace(sandbox: SandboxInstance, remoteCwd: string): Promise<void> {
  await ensureRunning(sandbox);
  await sandbox.fs.mkdir(remoteCwd, { recursive: true });
}

function leaseMetadata(input: {
  config: TangleDriverConfig;
  sandbox: Pick<SandboxInstance, "id" | "name" | "runtime">;
  remoteCwd: string;
  resumedLease: boolean;
}): Record<string, unknown> {
  return {
    provider: "tangle",
    sandboxId: input.sandbox.id,
    sandboxName: input.sandbox.name ?? null,
    runtime: input.sandbox.runtime ?? input.config.runtime,
    environment: input.config.environment,
    shellCommand: "sh",
    remoteCwd: input.remoteCwd,
    timeoutMs: input.config.timeoutMs,
    reuseLease: input.config.reuseLease,
    resumedLease: input.resumedLease,
  };
}

function buildLoginShellScript(input: {
  command: string;
  args: string[];
  env?: Record<string, string>;
}): string {
  const env = input.env ?? {};
  for (const key of Object.keys(env)) {
    if (!isValidShellEnvKey(key)) {
      throw new Error(`Invalid sandbox environment variable key: ${key}`);
    }
  }
  const envArgs = Object.entries(env)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  const commandParts = [shellQuote(input.command), ...input.args.map(shellQuote)].join(" ");
  const execLine = envArgs.length > 0
    ? `exec env ${envArgs.join(" ")} ${commandParts}`
    : `exec ${commandParts}`;
  return [
    'if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.zprofile" ]; then . "$HOME/.zprofile" >/dev/null 2>&1 || true; fi',
    execLine,
  ].join(" && ");
}

async function writeStdin(sandbox: SandboxInstance, stdinPath: string, stdin: string): Promise<void> {
  if (Buffer.byteLength(stdin) > FILE_WRITE_MAX_BYTES) {
    await sandbox.fs.uploadData(stdinPath, stdin, { mode: STDIN_MODE });
    return;
  }
  await sandbox.write(stdinPath, stdin, { mode: STDIN_MODE });
}

async function executeShort(
  sandbox: SandboxInstance,
  command: string,
  cwd: string | undefined,
  timeoutMs: number,
): Promise<PluginEnvironmentExecuteResult> {
  const result = await sandbox.exec(command, {
    ...(cwd ? { cwd } : {}),
    timeoutMs: Math.min(Math.max(timeoutMs, EXEC_TIMEOUT_MIN_MS), EXEC_TIMEOUT_MAX_MS),
  });
  return {
    exitCode: result.exitCode,
    timedOut: false,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function executeLong(
  sandbox: SandboxInstance,
  command: string,
  cwd: string | undefined,
  timeoutMs: number,
): Promise<PluginEnvironmentExecuteResult> {
  const proc = await sandbox.process.spawn(command, {
    ...(cwd ? { cwd } : {}),
    timeoutMs,
  });
  let stdout = "";
  let stderr = "";
  const logs = (async () => {
    for await (const entry of proc.logs()) {
      if (entry.type === "stdout") stdout += entry.data;
      else if (entry.type === "stderr") stderr += entry.data;
    }
  })();
  let timedOut = false;
  let exitCode: number | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    void proc.kill("SIGKILL", { tree: true }).catch(() => undefined);
  }, timeoutMs);
  try {
    exitCode = await proc.wait();
  } catch (error) {
    if (!isTimeout(error) && !timedOut) throw error;
    timedOut = true;
  } finally {
    clearTimeout(timer);
    await logs.catch(() => undefined);
  }
  if (timedOut) {
    return {
      exitCode: null,
      timedOut: true,
      stdout,
      stderr: stderr.length > 0 ? stderr : "Tangle command timed out.\n",
    };
  }
  return { exitCode, timedOut: false, stdout, stderr };
}

async function acquireSandbox(
  config: TangleDriverConfig,
  input: {
    companyId: string;
    environmentId: string;
    runId: string;
    requestedCwd?: string;
    requestedExpiresAt?: string | null;
  },
): Promise<PluginEnvironmentLease> {
  const client = clientFor(config);
  if (input.requestedExpiresAt) lifetimeSeconds(input.requestedExpiresAt, Date.now());
  const metadata = sandboxMetadata(input.environmentId, input.runId);
  const sandbox = await client.create(createOptions(config, {
    name: buildSandboxName(config, input.environmentId, input.runId),
    metadata,
    requestedExpiresAt: input.requestedExpiresAt,
  }));
  try {
    const remoteCwd = input.requestedCwd?.trim() || path.posix.join(await detectHome(sandbox), WORKSPACE_DIR);
    await ensureWorkspace(sandbox, remoteCwd);
    const expiresAt = input.requestedExpiresAt
      ? new Date(Date.parse(input.requestedExpiresAt)).toISOString()
      : undefined;
    return {
      providerLeaseId: sandbox.id,
      metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: false }),
      ...(expiresAt ? { expiresAt } : {}),
    };
  } catch (error) {
    try {
      await destroySandbox(client, sandbox.id);
    } catch (cleanupError) {
      throw new PluginEnvironmentCreationCleanupError(
        [error, cleanupError],
        `Tangle sandbox ${sandbox.id} could not be deleted after its acquisition failed.`,
        creationCleanup(config, sandbox.id, input, metadata),
      );
    }
    throw error;
  }
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.logger.info("Tangle sandbox provider plugin ready");
  },

  async onHealth() {
    return { status: "ok", message: "Tangle sandbox provider plugin healthy" };
  },

  async onShutdown() {
    clients.clear();
  },

  async onEnvironmentValidateConfig(
    params: PluginEnvironmentValidateConfigParams,
  ): Promise<PluginEnvironmentValidationResult> {
    const config = parseDriverConfig(params.config);
    const errors: string[] = [];

    if (config.timeoutMs < 1 || config.timeoutMs > 86_400_000) {
      errors.push("timeoutMs must be between 1 and 86400000.");
    }
    if (params.config.runtime != null && params.config.runtime !== "" && config.runtime == null) {
      errors.push("runtime must be docker or firecracker.");
    }
    if (config.cpuCores != null && config.cpuCores < 1) {
      errors.push("cpuCores must be a positive integer.");
    }
    if (config.memoryMB != null && config.memoryMB < 1) {
      errors.push("memoryMB must be a positive integer.");
    }
    if (config.diskGB != null && config.diskGB < 1) {
      errors.push("diskGB must be a positive integer.");
    }
    if (params.config.egressMode != null && params.config.egressMode !== "" && config.egressMode == null) {
      errors.push("egressMode must be open, strict, or blocked.");
    }
    if (config.egressMode === "strict" && !config.allowDomains) {
      errors.push("allowDomains is required when egressMode is strict.");
    }
    if (config.allowDomains && config.egressMode !== "strict") {
      errors.push("allowDomains applies only when egressMode is strict.");
    }
    if (!config.apiKey && !(process.env.TANGLE_API_KEY?.trim())) {
      errors.push("Tangle environments require an API key in config or TANGLE_API_KEY.");
    }

    if (errors.length > 0) {
      return { ok: false, errors };
    }

    return {
      ok: true,
      normalizedConfig: { ...config },
    };
  },

  async onEnvironmentProbe(
    params: PluginEnvironmentProbeParams,
  ): Promise<PluginEnvironmentProbeResult> {
    const config = parseDriverConfig(params.config);
    const configMetadata = {
      provider: "tangle",
      environment: config.environment,
      runtime: config.runtime,
      timeoutMs: config.timeoutMs,
      reuseLease: config.reuseLease,
    };
    let sandbox: SandboxInstance | null = null;
    let result: PluginEnvironmentProbeResult;
    try {
      const client = clientFor(config);
      sandbox = await client.create(createOptions(config, {
        name: `${config.namePrefix}-probe-${randomUUID().slice(0, 8)}`,
        metadata: sandboxMetadata(params.environmentId, "probe"),
        probe: true,
      }));
      const remoteCwd = path.posix.join(await detectHome(sandbox), WORKSPACE_DIR);
      await ensureWorkspace(sandbox, remoteCwd);
      result = {
        ok: true,
        summary: `Connected to Tangle sandbox ${sandbox.name ?? sandbox.id}.`,
        metadata: { ...configMetadata, sandboxId: sandbox.id, remoteCwd },
      };
    } catch (error) {
      result = {
        ok: false,
        summary: "Tangle environment probe failed.",
        metadata: { ...configMetadata, error: formatErrorMessage(error) },
      };
    }
    if (!sandbox) return result;
    try {
      await destroySandbox(clientFor(config), sandbox.id);
      return result;
    } catch (error) {
      return {
        ok: false,
        summary: `Tangle environment probe could not delete its sandbox ${sandbox.name ?? sandbox.id}.`,
        metadata: {
          ...result.metadata,
          sandboxId: sandbox.id,
          cleanupError: formatErrorMessage(error),
        },
      };
    }
  },

  async onEnvironmentAcquireLease(
    params: PluginEnvironmentAcquireLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    return await acquireSandbox(parseDriverConfig(params.config), {
      companyId: params.companyId,
      environmentId: params.environmentId,
      runId: params.runId,
      requestedCwd: params.requestedCwd,
      requestedExpiresAt: params.requestedExpiresAt,
    });
  },

  async onEnvironmentResumeLease(
    params: PluginEnvironmentResumeLeaseParams,
  ): Promise<PluginEnvironmentLease> {
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    const sandbox = await sandboxOrNull(client, params.providerLeaseId);
    if (!sandbox || GONE_STATES.has(sandbox.status) || sandbox.status === "failed") {
      return { providerLeaseId: null, metadata: { expired: true } };
    }
    await ensureRunning(sandbox);
    const remoteCwd = parseOptionalString(params.leaseMetadata?.remoteCwd)
      ?? path.posix.join(await detectHome(sandbox), WORKSPACE_DIR);
    await ensureWorkspace(sandbox, remoteCwd);
    return {
      providerLeaseId: sandbox.id,
      metadata: leaseMetadata({ config, sandbox, remoteCwd, resumedLease: true }),
    };
  },

  async onEnvironmentReleaseLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    if (params.resourceDisposition === "stop_and_retain") {
      return await stopSandbox(client, params.providerLeaseId);
    }
    if (config.reuseLease) {
      if (params.cancelActiveWork) return await stopSandbox(client, params.providerLeaseId);
      return await stopSandbox(client, params.providerLeaseId);
    }
    return await destroySandbox(client, params.providerLeaseId);
  },

  async onEnvironmentStopLease(
    params: PluginEnvironmentReleaseLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt> {
    if (!params.providerLeaseId) {
      throw new Error("No provider lease ID available to stop.");
    }
    const config = parseDriverConfig(params.config);
    return await stopSandbox(clientFor(config), params.providerLeaseId);
  },

  async onEnvironmentDestroyLease(
    params: PluginEnvironmentDestroyLeaseParams,
  ): Promise<PluginEnvironmentTerminationReceipt | void> {
    if (!params.providerLeaseId) return;
    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    if (params.leaseMetadata?.failedCreateCleanup !== undefined) await checkFailedCreation(client, config, params);
    return await destroySandbox(client, params.providerLeaseId);
  },

  async onEnvironmentInspectLease(
    params: PluginEnvironmentInspectLeaseParams,
  ): Promise<PluginEnvironmentLeaseObservation> {
    const config = parseDriverConfig(params.config);
    const sandbox = await sandboxOrNull(clientFor(config), params.providerLeaseId);
    if (!sandbox || GONE_STATES.has(sandbox.status)) {
      return { providerLeaseId: params.providerLeaseId, state: "destroyed" };
    }
    if (ACTIVE_STATES.has(sandbox.status)) return { providerLeaseId: params.providerLeaseId, state: "active" };
    if (STOPPED_STATES.has(sandbox.status)) return { providerLeaseId: params.providerLeaseId, state: "stopped" };
    return { providerLeaseId: params.providerLeaseId, state: "unknown" };
  },

  async onEnvironmentRealizeWorkspace(
    params: PluginEnvironmentRealizeWorkspaceParams,
  ): Promise<PluginEnvironmentRealizeWorkspaceResult> {
    const config = parseDriverConfig(params.config);
    const remoteCwd =
      parseOptionalString(params.lease.metadata?.remoteCwd)
      ?? params.workspace.remotePath
      ?? path.posix.join(FALLBACK_HOME, WORKSPACE_DIR);

    if (params.lease.providerLeaseId) {
      const sandbox = await sandboxOrNull(clientFor(config), params.lease.providerLeaseId);
      if (!sandbox) {
        throw new Error(`Tangle sandbox ${params.lease.providerLeaseId} was not found.`);
      }
      await ensureWorkspace(sandbox, remoteCwd);
    }

    return {
      cwd: remoteCwd,
      metadata: {
        provider: "tangle",
        remoteCwd,
      },
    };
  },

  async onEnvironmentExecute(
    params: PluginEnvironmentExecuteParams,
  ): Promise<PluginEnvironmentExecuteResult> {
    const sandboxId = params.lease.providerLeaseId;
    if (!sandboxId) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: "No provider lease ID available for execution.",
      };
    }

    const config = parseDriverConfig(params.config);
    const client = clientFor(config);
    const sandbox = await sandboxOrNull(client, sandboxId);
    if (!sandbox) {
      return {
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: `Tangle sandbox ${sandboxId} was not found.`,
      };
    }

    const script = buildLoginShellScript({
      command: params.command,
      args: params.args ?? [],
      env: params.env,
    });
    const timeoutMs = params.timeoutMs != null && params.timeoutMs > 0 ? params.timeoutMs : config.timeoutMs;
    const cwd = params.cwd ?? parseOptionalString(params.lease.metadata?.remoteCwd) ?? undefined;
    const stdinPath = params.stdin != null ? `/tmp/paperclip-stdin-${randomUUID()}` : null;
    const command = stdinPath ? `${script} < ${shellQuote(stdinPath)}` : script;

    try {
      await ensureRunning(sandbox);
      if (stdinPath) await writeStdin(sandbox, stdinPath, params.stdin ?? "");
      if (timeoutMs > EXEC_TIMEOUT_MAX_MS) {
        return await executeLong(sandbox, command, cwd, timeoutMs);
      }
      return await executeShort(sandbox, command, cwd, timeoutMs);
    } catch (error) {
      if (isTimeout(error)) {
        return {
          exitCode: null,
          timedOut: true,
          stdout: "",
          stderr: `${formatErrorMessage(error)}\n`,
        };
      }
      if (isInvalidState(error)) {
        await sandbox.resume();
        if (stdinPath) await writeStdin(sandbox, stdinPath, params.stdin ?? "");
        if (timeoutMs > EXEC_TIMEOUT_MAX_MS) {
          return await executeLong(sandbox, command, cwd, timeoutMs);
        }
        return await executeShort(sandbox, command, cwd, timeoutMs);
      }
      throw error;
    } finally {
      if (stdinPath) {
        await sandbox.fs.delete(stdinPath).catch(() => undefined);
      }
    }
  },
});

export default plugin;
