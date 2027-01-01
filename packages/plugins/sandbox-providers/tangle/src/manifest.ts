import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";

const PLUGIN_ID = "paperclip.tangle-sandbox-provider";
const PLUGIN_VERSION = "0.1.0";

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: PLUGIN_VERSION,
  displayName: "Tangle Sandbox Provider",
  description:
    "Sandbox provider plugin that runs Paperclip environments on Tangle sandboxes, with stop and resume for reused leases.",
  author: "Tangle",
  categories: ["automation"],
  capabilities: ["environment.drivers.register"],
  entrypoints: {
    worker: "./dist/worker.js",
  },
  environmentDrivers: [
    {
      driverKey: "tangle",
      kind: "sandbox_provider",
      displayName: "Tangle Sandbox",
      description:
        "Creates a Tangle sandbox for each run. With reuse on, the sandbox is stopped after a run and resumed with its disk for the next run.",
      sandboxCapabilities: { reusableLeases: true },
      configSchema: {
        type: "object",
        properties: {
          apiKey: {
            type: "string",
            format: "secret-ref",
            description:
              "Paste a Tangle Sandbox API key (`sk-tan-...`) or pick a saved Paperclip secret. Create one at https://id.tangle.tools/app/keys. Falls back to TANGLE_API_KEY if omitted.",
          },
          reuseLease: {
            type: "boolean",
            description:
              "Stop the sandbox after a run and resume it for the next run on the same issue, instead of deleting it. Disk is kept. Compute is not billed while the sandbox is stopped.",
            default: false,
          },
          environment: {
            type: "string",
            description:
              "Optional Tangle environment, template, or image reference. Leave blank to use the default universal image.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          runtime: {
            type: "string",
            enum: ["docker", "firecracker"],
            description:
              "Optional runtime. docker runs a container. firecracker runs a microVM. Leave blank for the platform default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          cpuCores: {
            type: "number",
            description: "Optional CPU core count. Leave blank for the account default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          memoryMB: {
            type: "number",
            description: "Optional memory size in MiB. Leave blank for the account default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          diskGB: {
            type: "number",
            description: "Optional disk size in GiB. Leave blank for the account default.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          egressMode: {
            type: "string",
            enum: ["open", "strict", "blocked"],
            description:
              "Optional outbound network mode. open allows every host. strict allows only allowDomains. blocked refuses outbound traffic.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Network",
          },
          allowDomains: {
            type: "array",
            items: { type: "string" },
            description: "Host names the sandbox may reach when egressMode is strict.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Network",
          },
          baseUrl: {
            type: "string",
            description: "Optional Sandbox API URL. Leave blank to use https://sandbox.tangle.tools.",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          namePrefix: {
            type: "string",
            description: "Prefix for sandbox names.",
            default: "paperclip",
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Sandbox",
          },
          timeoutMs: {
            type: "number",
            description: "Default command timeout in milliseconds. Paperclip also uses it as the default run timeout for this environment.",
            default: 3600000,
            "x-paperclip-advanced": true,
            "x-paperclip-group": "Runtime",
          },
        },
      },
    },
  ],
};

export default manifest;
