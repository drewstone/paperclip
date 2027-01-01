import { randomUUID } from "node:crypto";
import { Sandbox } from "@tangle-network/sandbox";
import { describe, expect, it } from "vitest";
import plugin from "./plugin.js";

const live = process.env.TANGLE_LIVE_TEST === "1";
const hooks = plugin.definition;
const params = {
  driverKey: "tangle",
  companyId: "tangle-plugin-smoke",
  environmentId: "tangle-plugin-smoke",
  config: {
    namePrefix: "paperclip-e2e",
    reuseLease: true,
    timeoutMs: 120_000,
  },
};

async function acquire(extra: Record<string, unknown> = {}) {
  return await hooks.onEnvironmentAcquireLease!({
    ...params,
    runId: `smoke-${randomUUID().slice(0, 8)}`,
    ...extra,
  });
}

describe.skipIf(!live)("Tangle sandbox provider live hooks", () => {
  it("validates config, probes, runs a command, stops, resumes, and deletes", async () => {
    expect(process.env.TANGLE_API_KEY?.trim()).toBeTruthy();
    const validated = await hooks.onEnvironmentValidateConfig!({ driverKey: "tangle", config: params.config });
    expect(validated?.ok).toBe(true);

    const probe = await hooks.onEnvironmentProbe!({ ...params, config: { ...params.config, reuseLease: false } });
    expect(probe?.ok).toBe(true);

    const lease = await acquire();
    const sandboxId = lease.providerLeaseId!;
    const client = new Sandbox({ apiKey: process.env.TANGLE_API_KEY });
    try {
      const created = await client.get(sandboxId);
      expect(created?.metadata).toMatchObject({ "paperclip-provider": "tangle" });

      const executed = await hooks.onEnvironmentExecute!({
        ...params,
        lease,
        command: "sh",
        args: ["-c", "printf '%s' \"$GREETING\""],
        env: { GREETING: "hello" },
        stdin: "ignored\n",
      });
      expect(executed).toMatchObject({ exitCode: 0, timedOut: false, stdout: "hello" });

      const stopped = await hooks.onEnvironmentReleaseLease!({
        ...params,
        providerLeaseId: sandboxId,
      });
      expect(stopped).toEqual({ providerLeaseId: sandboxId, state: "stopped" });
      expect(await hooks.onEnvironmentInspectLease!({ ...params, providerLeaseId: sandboxId }))
        .toEqual({ providerLeaseId: sandboxId, state: "stopped" });

      const resumed = await hooks.onEnvironmentResumeLease!({
        ...params,
        providerLeaseId: sandboxId,
        leaseMetadata: lease.metadata,
      });
      expect(resumed.providerLeaseId).toBe(sandboxId);

      const destroyed = await hooks.onEnvironmentDestroyLease!({
        ...params,
        providerLeaseId: sandboxId,
      });
      expect(destroyed).toEqual({ providerLeaseId: sandboxId, state: "destroyed" });
    } finally {
      await client.delete(sandboxId).catch(() => undefined);
    }
  }, 180_000);
});
