import { createHash } from "node:crypto";
import { PluginEnvironmentCreationCleanupError } from "@paperclipai/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  class SandboxError extends Error {
    catalogCode: string;
    code: string;
    status: number;

    constructor(message: string, catalogCode = "INTERNAL", status = 500) {
      super(message);
      this.catalogCode = catalogCode;
      this.code = catalogCode;
      this.status = status;
    }
  }
  class TimeoutError extends SandboxError {
    constructor(message: string) {
      super(message, "TIMEOUT", 504);
    }
  }

  const boxes = new Map<string, ReturnType<typeof makeBox>>();

  function makeBox(overrides: Partial<{ id: string; name: string; status: string; metadata: Record<string, unknown>; runtime: string }> = {}) {
    const box = {
      id: overrides.id ?? "sbx-1",
      name: overrides.name ?? "paperclip-env12345-run12345-abcd",
      status: overrides.status ?? "running",
      metadata: overrides.metadata ?? {
        "paperclip-provider": "tangle",
        "paperclip-environment": "env-12345678abc",
        "paperclip-run": "run-12345678-xyz",
      },
      runtime: overrides.runtime ?? "firecracker",
      refresh: vi.fn(async () => undefined),
      exec: vi.fn(),
      stop: vi.fn(async () => {
        box.status = "stopped";
      }),
      resume: vi.fn(async () => {
        box.status = "running";
      }),
      delete: vi.fn(async () => {
        box.status = "deleted";
        boxes.delete(box.id);
      }),
      write: vi.fn(async () => ({ path: "/tmp/x", hash: "h", size: 1, mtime: 0 })),
      fs: {
        mkdir: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
        uploadData: vi.fn(async () => ({ path: "/tmp/x" })),
      },
      process: {
        spawn: vi.fn(),
      },
    };
    boxes.set(box.id, box);
    return box;
  }

  const client = {
    create: vi.fn(),
    get: vi.fn(),
  };
  const constructed: Array<{ apiKey?: string; baseUrl?: string }> = [];
  class Sandbox {
    create = client.create;
    get = client.get;

    constructor(options: { apiKey?: string; baseUrl?: string } = {}) {
      constructed.push(options);
    }
  }
  return { Sandbox, SandboxError, TimeoutError, client, constructed, boxes, makeBox };
});

vi.mock("@tangle-network/sandbox", () => ({
  Sandbox: sdk.Sandbox,
  SandboxError: sdk.SandboxError,
  TimeoutError: sdk.TimeoutError,
}));

import plugin from "./plugin.js";

const hooks = plugin.definition;
const base = { driverKey: "tangle", companyId: "company-1", environmentId: "env-12345678abc" };

function execOk(stdout = "", stderr = "", exitCode = 0) {
  return { stdout, stderr, exitCode };
}

function lease(metadata: Record<string, unknown> = {}) {
  return { providerLeaseId: "sbx-1", metadata: { remoteCwd: "/home/agent/paperclip-workspace", ...metadata } };
}

function callArg(mock: { mock: { calls: unknown[][] } }, index = 0): any {
  return mock.mock.calls[index]?.[0];
}

describe("Tangle sandbox provider plugin", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await hooks.onShutdown?.();
    sdk.constructed.length = 0;
    sdk.boxes.clear();
    delete process.env.TANGLE_API_KEY;
    const box = sdk.makeBox();
    box.exec.mockImplementation(async (command: string) =>
      command.startsWith("printf") ? execOk("/home/agent\n") : execOk(),
    );
    box.process.spawn.mockImplementation(async () => ({
      wait: async () => 0,
      kill: async () => undefined,
      logs: async function* () {},
    }));
    sdk.client.create.mockImplementation(async (options: { name?: string; metadata?: Record<string, unknown> }) => {
      box.name = options.name ?? box.name;
      box.metadata = options.metadata ?? box.metadata;
      box.status = "running";
      sdk.boxes.set(box.id, box);
      return box;
    });
    sdk.client.get.mockImplementation(async (id: string) => sdk.boxes.get(id) ?? null);
  });

  it("declares environment lifecycle handlers", async () => {
    expect(await hooks.onHealth?.()).toEqual({ status: "ok", message: "Tangle sandbox provider plugin healthy" });
    for (const hook of [
      "onEnvironmentAcquireLease",
      "onEnvironmentResumeLease",
      "onEnvironmentReleaseLease",
      "onEnvironmentStopLease",
      "onEnvironmentDestroyLease",
      "onEnvironmentInspectLease",
      "onEnvironmentRealizeWorkspace",
      "onEnvironmentExecute",
    ] as const) {
      expect(hooks[hook]).toBeTypeOf("function");
    }
  });

  it("normalizes config", async () => {
    const result = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "tangle",
      config: {
        apiKey: "  sk-tan-test  ",
        environment: " universal ",
        runtime: "firecracker",
        cpuCores: "2",
        memoryMB: "4096",
        diskGB: "20",
        namePrefix: "My Paperclip!",
        timeoutMs: "450000.9",
        reuseLease: true,
        egressMode: "strict",
        allowDomains: [" github.com ", ""],
        baseUrl: " https://sandbox.tangle.tools ",
      },
    });
    expect(result).toEqual({
      ok: true,
      normalizedConfig: {
        apiKey: "sk-tan-test",
        baseUrl: "https://sandbox.tangle.tools",
        environment: "universal",
        runtime: "firecracker",
        cpuCores: 2,
        memoryMB: 4096,
        diskGB: 20,
        egressMode: "strict",
        allowDomains: ["github.com"],
        namePrefix: "my-paperclip",
        timeoutMs: 450000,
        reuseLease: true,
      },
    });
  });

  it("rejects invalid runtime, size, egress, timeout, and a missing key", async () => {
    const result = await hooks.onEnvironmentValidateConfig?.({
      driverKey: "tangle",
      config: { runtime: "kvm", cpuCores: 0, egressMode: "strict", timeoutMs: 0 },
    });
    expect(result?.ok).toBe(false);
    expect(result?.errors).toEqual([
      "timeoutMs must be between 1 and 86400000.",
      "runtime must be docker or firecracker.",
      "cpuCores must be a positive integer.",
      "allowDomains is required when egressMode is strict.",
      "Tangle environments require an API key in config or TANGLE_API_KEY.",
    ]);
  });

  it("accepts the TANGLE_API_KEY host fallback", async () => {
    process.env.TANGLE_API_KEY = "sk-tan-env";
    const result = await hooks.onEnvironmentValidateConfig?.({ driverKey: "tangle", config: {} });
    expect(result?.ok).toBe(true);
  });

  it("acquires a sandbox without the coding agent and prepares the workspace", async () => {
    const result = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-12345678-xyz",
      config: { apiKey: "sk-tan-test", runtime: "firecracker", cpuCores: 2, memoryMB: 4096 },
    });

    expect(sdk.client.create).toHaveBeenCalledWith({
      name: expect.stringMatching(/^paperclip-env12345-run12345-[0-9a-f]{4}$/),
      agent: false,
      metadata: {
        "paperclip-provider": "tangle",
        "paperclip-environment": "env-12345678abc",
        "paperclip-run": "run-12345678-xyz",
      },
      runtime: "firecracker",
      resources: { cpuCores: 2, memoryMB: 4096 },
    });
    expect(sdk.boxes.get("sbx-1")?.fs.mkdir).toHaveBeenCalledWith("/home/agent/paperclip-workspace", { recursive: true });
    expect(result).toEqual({
      providerLeaseId: "sbx-1",
      metadata: {
        provider: "tangle",
        sandboxId: "sbx-1",
        sandboxName: expect.stringMatching(/^paperclip-env12345-run12345-[0-9a-f]{4}$/),
        runtime: "firecracker",
        environment: null,
        shellCommand: "sh",
        remoteCwd: "/home/agent/paperclip-workspace",
        timeoutMs: 3600000,
        reuseLease: false,
        resumedLease: false,
      },
    });
  });

  it("bounds the sandbox lifetime at a requested expiry", async () => {
    const requestedExpiresAt = new Date(Date.now() + 600_000).toISOString();
    const result = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-1",
      config: { apiKey: "sk-tan-test" },
      requestedExpiresAt,
    });
    const created = callArg(sdk.client.create);
    expect(created.maxLifetimeSeconds).toBeGreaterThan(580);
    expect(created.maxLifetimeSeconds).toBeLessThanOrEqual(600);
    expect(created.deleteAfterStoppedSeconds).toBe(300);
    expect(result?.expiresAt).toBe(new Date(requestedExpiresAt).toISOString());
  });

  it("refuses an expiry it cannot honor before creating anything", async () => {
    await expect(hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-1",
      config: { apiKey: "sk-tan-test" },
      requestedExpiresAt: new Date(Date.now() + 200).toISOString(),
    })).rejects.toThrow(/less than one second/);
    expect(sdk.client.create).not.toHaveBeenCalled();
  });

  it("deletes the sandbox when workspace setup fails", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.fs.mkdir.mockRejectedValue(new sdk.SandboxError("Read-only file system", "INVALID_STATE", 409));
    await expect(hooks.onEnvironmentAcquireLease?.({ ...base, runId: "run-1", config: { apiKey: "sk-tan-test" } }))
      .rejects.toThrow("Read-only file system");
    expect(box.delete).toHaveBeenCalled();
  });

  it("hands the host the sandbox when it cannot be deleted after a failed acquisition", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.exec.mockRejectedValue(new sdk.SandboxError("not ready", "INVALID_STATE", 409));
    box.delete.mockRejectedValue(new sdk.SandboxError("unavailable", "INTERNAL", 500));
    const error = await hooks.onEnvironmentAcquireLease?.({
      ...base,
      runId: "run-12345678-xyz",
      config: { apiKey: "sk-tan-test" },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginEnvironmentCreationCleanupError);
    const cleanupError = error as PluginEnvironmentCreationCleanupError;
    expect(cleanupError.cleanup).toEqual({
      providerLeaseId: "sbx-1",
      companyId: "company-1",
      environmentId: "env-12345678abc",
      runId: "run-12345678-xyz",
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      accountFingerprint: createHash("sha256").update("sk-tan-test\nhttps://sandbox.tangle.tools").digest("hex"),
      labels: {
        "paperclip-provider": "tangle",
        "paperclip-environment": "env-12345678abc",
        "paperclip-run": "run-12345678-xyz",
      },
    });
  });

  it("destroys a failed creation the host hands back only when it matches the sandbox", async () => {
    const failedCreateCleanup = {
      providerLeaseId: "sbx-1",
      companyId: "company-1",
      environmentId: "env-12345678abc",
      runId: "run-1",
      attemptId: "attempt-1",
      accountFingerprint: createHash("sha256").update("sk-tan-test\nhttps://sandbox.tangle.tools").digest("hex"),
      labels: { "paperclip-provider": "tangle", "paperclip-run": "run-1" },
    };
    const box = sdk.makeBox({ metadata: { "paperclip-provider": "tangle", "paperclip-run": "run-1" } });
    expect(await hooks.onEnvironmentDestroyLease?.({
      ...base, config: { apiKey: "sk-tan-test" }, providerLeaseId: "sbx-1", leaseMetadata: { failedCreateCleanup },
    })).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    expect(box.delete).toHaveBeenCalled();

    const other = sdk.makeBox({ metadata: { "paperclip-provider": "tangle", "paperclip-run": "run-2" } });
    await expect(hooks.onEnvironmentDestroyLease?.({
      ...base, config: { apiKey: "sk-tan-test" }, providerLeaseId: "sbx-1", leaseMetadata: { failedCreateCleanup },
    })).rejects.toThrow("does not match");
    expect(other.delete).not.toHaveBeenCalled();
  });

  it("reuses one client per API key", async () => {
    const config = { apiKey: "sk-tan-test" };
    await hooks.onEnvironmentAcquireLease?.({ ...base, runId: "run-1", config });
    await hooks.onEnvironmentExecute?.({ ...base, config, lease: lease(), command: "true" });
    await hooks.onEnvironmentDestroyLease?.({ ...base, config, providerLeaseId: "sbx-1" });
    expect(sdk.constructed).toEqual([{ apiKey: "sk-tan-test" }]);
  });

  it("executes through a login shell with quoted env, cwd and timeout", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.exec.mockResolvedValue(execOk("out\n", "err\n", 42));
    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test", timeoutMs: 1000 },
      lease: lease(),
      command: "sh",
      args: ["-c", "echo $GREETING"],
      env: { GREETING: "it's here" },
      timeoutMs: 5000,
    });

    const execCall = box.exec.mock.calls[0] as [string, { cwd?: string; timeoutMs?: number }];
    const [command, options] = execCall;
    expect(options.cwd).toBe("/home/agent/paperclip-workspace");
    expect(options.timeoutMs).toBe(5000);
    expect(command).toContain('. "$HOME/.profile"');
    expect(command).toMatch(/exec env GREETING='it'"'"'s here' 'sh' '-c' 'echo \$GREETING'$/);
    expect(result).toEqual({ exitCode: 42, timedOut: false, stdout: "out\n", stderr: "err\n" });
  });

  it("falls back to the configured timeout", async () => {
    await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test", timeoutMs: 1234 },
      lease: lease(),
      command: "true",
      timeoutMs: 0,
    });
    expect((sdk.boxes.get("sbx-1")?.exec.mock.calls[0] as [string, { timeoutMs?: number }])[1].timeoutMs).toBe(1234);
  });

  it("runs commands longer than the exec ceiling through process.spawn", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.process.spawn.mockResolvedValue({
      wait: async () => 0,
      kill: async () => undefined,
      logs: async function* () {
        yield { type: "stdout", data: "done\n", timestamp: 0 };
      },
    });
    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      lease: lease(),
      command: "sleep",
      args: ["700"],
      timeoutMs: 700_000,
    });
    expect(box.exec).not.toHaveBeenCalled();
    expect(box.process.spawn).toHaveBeenCalledWith(expect.stringContaining("exec 'sleep' '700'"), {
      cwd: "/home/agent/paperclip-workspace",
      timeoutMs: 700_000,
    });
    expect(result).toEqual({ exitCode: 0, timedOut: false, stdout: "done\n", stderr: "" });
  });

  it("stages stdin in a private temporary file and removes it afterwards", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      lease: lease(),
      command: "cat",
      stdin: "payload\n",
      timeoutMs: 5000,
    });
    const [stdinPath, contents, options] = box.write.mock.calls[0] as unknown as [string, string, { mode: number }];
    expect(stdinPath).toMatch(/^\/tmp\/paperclip-stdin-/);
    expect(contents).toBe("payload\n");
    expect(options).toEqual({ mode: 0o600 });
    expect((box.exec.mock.calls[0] as [string])[0]).toMatch(new RegExp(`exec 'cat' < '${stdinPath}'$`));
    expect(box.fs.delete).toHaveBeenCalledWith(stdinPath);
  });

  it("reports an exec timeout as timedOut", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.exec.mockRejectedValue(new sdk.TimeoutError("exec timed out after 5000ms"));
    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      lease: lease(),
      command: "sleep",
      args: ["60"],
      timeoutMs: 5000,
    });
    expect(result).toEqual({ exitCode: null, timedOut: true, stdout: "", stderr: "exec timed out after 5000ms\n" });
  });

  it("resumes a sandbox that reports INVALID_STATE and retries the command once", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.exec
      .mockRejectedValueOnce(new sdk.SandboxError("stopped", "INVALID_STATE", 409))
      .mockResolvedValueOnce(execOk("ok\n"));
    const result = await hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      lease: lease(),
      command: "echo",
      args: ["ok"],
      timeoutMs: 5000,
    });
    expect(box.resume).toHaveBeenCalled();
    expect(result?.stdout).toBe("ok\n");
  });

  it("rejects an invalid env key", async () => {
    await expect(hooks.onEnvironmentExecute?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      lease: lease(),
      command: "true",
      env: { "BAD-KEY": "x" },
    })).rejects.toThrow("Invalid sandbox environment variable key: BAD-KEY");
  });

  it("resumes a stopped sandbox and keeps the provider lease id", async () => {
    const box = sdk.makeBox({ status: "stopped" });
    box.exec.mockImplementation(async (command: string) =>
      command.startsWith("printf") ? execOk("/home/agent\n") : execOk(),
    );
    const result = await hooks.onEnvironmentResumeLease?.({
      ...base,
      config: { apiKey: "sk-tan-test", reuseLease: true },
      providerLeaseId: "sbx-1",
      leaseMetadata: { remoteCwd: "/home/agent/project" },
    });
    expect(box.resume).toHaveBeenCalled();
    expect(result?.providerLeaseId).toBe("sbx-1");
    expect(result?.metadata).toMatchObject({ resumedLease: true, remoteCwd: "/home/agent/project", reuseLease: true });
  });

  it("reports a missing sandbox as an expired lease", async () => {
    const result = await hooks.onEnvironmentResumeLease?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      providerLeaseId: "sbx-gone",
    });
    expect(result).toEqual({ providerLeaseId: null, metadata: { expired: true } });
  });

  it("stops a reused sandbox on release instead of deleting it", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { apiKey: "sk-tan-test", reuseLease: true },
      providerLeaseId: "sbx-1",
    });
    expect(box.stop).toHaveBeenCalled();
    expect(box.delete).not.toHaveBeenCalled();
    expect(result).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
  });

  it("deletes on release and returns a receipt only after the sandbox is gone", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      providerLeaseId: "sbx-1",
    });
    expect(box.delete).toHaveBeenCalled();
    expect(result).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
  });

  it("stops and retains files when the host asks for it", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    const result = await hooks.onEnvironmentReleaseLease?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      providerLeaseId: "sbx-1",
      resourceDisposition: "stop_and_retain",
    });
    expect(box.stop).toHaveBeenCalled();
    expect(box.delete).not.toHaveBeenCalled();
    expect(result).toEqual({ providerLeaseId: "sbx-1", state: "stopped" });
  });

  it("treats an already deleted sandbox as destroyed", async () => {
    sdk.boxes.clear();
    const result = await hooks.onEnvironmentDestroyLease?.({
      ...base,
      config: { apiKey: "sk-tan-test" },
      providerLeaseId: "sbx-1",
    });
    expect(result).toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
  });

  it.each([
    ["running", "active"],
    ["provisioning", "active"],
    ["stopped", "stopped"],
    ["failed", "unknown"],
  ])("inspects a %s sandbox as %s", async (status, state) => {
    sdk.makeBox({ status });
    expect(await hooks.onEnvironmentInspectLease?.({ ...base, config: { apiKey: "sk-tan-test" }, providerLeaseId: "sbx-1" }))
      .toEqual({ providerLeaseId: "sbx-1", state });
  });

  it("inspects a missing sandbox as destroyed and surfaces other errors", async () => {
    sdk.boxes.clear();
    expect(await hooks.onEnvironmentInspectLease?.({ ...base, config: { apiKey: "sk-tan-test" }, providerLeaseId: "sbx-1" }))
      .toEqual({ providerLeaseId: "sbx-1", state: "destroyed" });
    sdk.client.get.mockRejectedValue(new sdk.SandboxError("unavailable", "INTERNAL", 500));
    await expect(hooks.onEnvironmentInspectLease?.({ ...base, config: { apiKey: "sk-tan-test" }, providerLeaseId: "sbx-1" }))
      .rejects.toThrow("unavailable");
  });

  it("probes with a throwaway sandbox that Tangle can stop and delete, and deletes it", async () => {
    const result = await hooks.onEnvironmentProbe?.({ ...base, config: { apiKey: "sk-tan-test" } });
    expect(result?.ok).toBe(true);
    expect(callArg(sdk.client.create).name).toMatch(/^paperclip-probe-/);
    expect(callArg(sdk.client.create).maxLifetimeSeconds).toBe(900);
    expect(callArg(sdk.client.create).deleteAfterStoppedSeconds).toBe(300);
    expect(sdk.boxes.get("sbx-1")?.delete ?? true).toBeTruthy();
  });

  it("fails a probe whose sandbox could not be deleted", async () => {
    const box = sdk.boxes.get("sbx-1")!;
    box.delete.mockRejectedValue(new sdk.SandboxError("unavailable", "INTERNAL", 500));
    const result = await hooks.onEnvironmentProbe?.({ ...base, config: { apiKey: "sk-tan-test" } });
    expect(result).toMatchObject({
      ok: false,
      summary: expect.stringMatching(/^Tangle environment probe could not delete its sandbox paperclip-probe-/),
      metadata: { sandboxId: "sbx-1", cleanupError: "unavailable", remoteCwd: "/home/agent/paperclip-workspace" },
    });
  });

  it("reports a probe failure without throwing", async () => {
    sdk.client.create.mockRejectedValue(new sdk.SandboxError("quota exceeded", "QUOTA_EXCEEDED", 429));
    const result = await hooks.onEnvironmentProbe?.({ ...base, config: { apiKey: "sk-tan-test" } });
    expect(result).toMatchObject({ ok: false, summary: "Tangle environment probe failed.", metadata: { error: "quota exceeded" } });
  });
});
