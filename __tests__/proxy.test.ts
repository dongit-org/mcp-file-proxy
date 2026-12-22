import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearSchemaCache } from "../src/file-interceptor.js";

const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockClient = {
  connect: mockConnect,
  getInstructions: vi.fn().mockReturnValue(undefined),
  listTools: vi.fn().mockResolvedValue({
    tools: [
      {
        name: "test-tool",
        description: "A test tool",
        inputSchema: {
          type: "object",
          properties: {
            file: { type: "string", format: "binary", description: "The raw document data" },
            name: { type: "string", description: "A name" },
          },
        },
      },
    ],
  }),
  callTool: vi.fn().mockResolvedValue({
    content: [{ type: "text", text: "result" }],
  }),
  listResources: vi.fn().mockResolvedValue({
    resources: [{ uri: "res://test", name: "Test Resource" }],
  }),
  listResourceTemplates: vi.fn().mockResolvedValue({
    resourceTemplates: [],
  }),
  readResource: vi.fn().mockResolvedValue({
    contents: [{ uri: "res://test", text: "content" }],
  }),
  listPrompts: vi.fn().mockResolvedValue({
    prompts: [{ name: "test-prompt", description: "A test prompt" }],
  }),
  getPrompt: vi.fn().mockResolvedValue({
    messages: [{ role: "user", content: { type: "text", text: "hello" } }],
  }),
};

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: vi.fn().mockImplementation(function () {
    return mockClient;
  }),
}));

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: vi.fn(),
}));

vi.mock("../src/tls.js", () => ({
  createTlsFetch: vi.fn().mockReturnValue(undefined),
}));

import { createProxyServer } from "../src/proxy.js";
import type { ProxyConfig } from "../src/config.js";

const testRoot = mkdtempSync(join(tmpdir(), "mcp-file-proxy-proxy-test-"));
afterAll(() => rmSync(testRoot, { recursive: true, force: true }));

const testConfig: ProxyConfig = {
  url: "https://example.com/mcp",
  headers: {},
  acceptInsecureCerts: false,
  fileDir: join(testRoot, "staging"),
};

const testPkg = { name: "test", version: "0.0.0" };

/**
 * Invokes a request handler on the server by simulating the JSON-RPC flow.
 */
async function invokeHandler(
  server: unknown,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const handlers = (server as { _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>> })._requestHandlers;
  const handler = handlers.get(method);

  if (!handler) {
    throw new Error(`No handler registered for method: ${method}`);
  }

  return handler({ method, params }, {});
}

describe("createProxyServer", () => {
  beforeEach(() => {
    clearSchemaCache();
    vi.clearAllMocks();
    mockConnect.mockResolvedValue(undefined);
  });

  it("creates a server instance and connects to the remote", async () => {
    const { server, remoteClient } = await createProxyServer(testConfig, testPkg);
    expect(server).toBeDefined();
    expect(remoteClient).toBeDefined();
    expect(mockConnect).toHaveBeenCalled();
  });

  async function connectionError(rejection: unknown, config = testConfig): Promise<Error> {
    mockConnect.mockRejectedValueOnce(rejection);

    return await createProxyServer(config, testPkg).then(
      () => { throw new Error("expected connection to fail"); },
      (e: Error) => e,
    );
  }

  it("names the URL it failed to reach", async () => {
    const error = await connectionError(new TypeError("fetch failed", {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    }));

    expect(error.message).toBe("Failed to connect to https://example.com/mcp");
  });

  it("keeps the original error as the cause, so the chain and its codes survive", async () => {
    const root = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const original = new TypeError("fetch failed", { cause: root });

    const error = await connectionError(original);

    expect(error.cause).toBe(original);
    expect(original.cause).toBe(root);
  });

  it("wraps a rejection that is not an Error without losing it", async () => {
    const error = await connectionError("something went wrong");

    expect(error.message).toBe("Failed to connect to https://example.com/mcp");
    expect(error.cause).toBe("something went wrong");
  });

  describe("instructions forwarding", () => {
    const initializeParams = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "client", version: "0.0.0" },
    };

    it("advertises the remote server's instructions", async () => {
      mockClient.getInstructions.mockReturnValueOnce("Read the docs:// resources first.");
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "initialize", initializeParams);

      expect(result).toMatchObject({ instructions: "Read the docs:// resources first." });
    });

    it("omits instructions when the remote server has none", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "initialize", initializeParams);

      expect(result).not.toHaveProperty("instructions");
    });
  });

  describe("tools/list forwarding", () => {
    it("forwards listTools to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "tools/list");

      expect(mockClient.listTools).toHaveBeenCalled();
      expect(result).toEqual({
        tools: [
          expect.objectContaining({ name: "test-tool" }),
        ],
      });
    });
  });

  describe("tools/call forwarding", () => {
    it("forwards callTool to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);

      // First list tools to register schemas
      await invokeHandler(server, "tools/list");

      const result = await invokeHandler(server, "tools/call", {
        name: "test-tool",
        arguments: { name: "doc.pdf" },
      });

      expect(mockClient.callTool).toHaveBeenCalledWith({
        name: "test-tool",
        arguments: { name: "doc.pdf" },
      });
      expect(result).toEqual({
        content: [{ type: "text", text: "result" }],
      });
    });

    it("uploads a staged file and deletes it once the call succeeds", async () => {
      const { server, staging } = await createProxyServer(testConfig, testPkg);
      const staged = join(staging.path, "doc.pdf");
      writeFileSync(staged, "pdf bytes");
      await invokeHandler(server, "tools/list");

      await invokeHandler(server, "tools/call", {
        name: "test-tool",
        arguments: { file: "doc.pdf" },
      });

      expect(mockClient.callTool).toHaveBeenCalledWith({
        name: "test-tool",
        arguments: { file: Buffer.from("pdf bytes").toString("base64") },
      });
      expect(existsSync(staged)).toBe(false);
    });

    it("keeps the staged file when the tool reports an error, so the agent can retry", async () => {
      mockClient.callTool.mockResolvedValueOnce({
        content: [{ type: "text", text: "failed" }],
        isError: true,
      });
      const { server, staging } = await createProxyServer(testConfig, testPkg);
      const staged = join(staging.path, "retry.pdf");
      writeFileSync(staged, "pdf bytes");
      await invokeHandler(server, "tools/list");

      await invokeHandler(server, "tools/call", {
        name: "test-tool",
        arguments: { file: "retry.pdf" },
      });

      expect(existsSync(staged)).toBe(true);
    });

    it("keeps the staged file when the call to the remote fails", async () => {
      mockClient.callTool.mockRejectedValueOnce(new Error("network down"));
      const { server, staging } = await createProxyServer(testConfig, testPkg);
      const staged = join(staging.path, "offline.pdf");
      writeFileSync(staged, "pdf bytes");
      await invokeHandler(server, "tools/list");

      await expect(invokeHandler(server, "tools/call", {
        name: "test-tool",
        arguments: { file: "offline.pdf" },
      })).rejects.toThrow("network down");

      expect(existsSync(staged)).toBe(true);
    });

    it("returns a rejected file as an isError result the agent can act on, without calling the remote", async () => {
      const { server, staging } = await createProxyServer(testConfig, testPkg);
      await invokeHandler(server, "tools/list");

      const result = await invokeHandler(server, "tools/call", {
        name: "test-tool",
        arguments: { file: "/etc/hostname" },
      });

      expect(result).toEqual({
        content: [{
          type: "text",
          text: expect.stringContaining(`is outside the staging directory. Copy it into ${staging.path}`),
        }],
        isError: true,
      });
      expect(mockClient.callTool).not.toHaveBeenCalled();
    });

    it("passes through undefined arguments", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);

      await invokeHandler(server, "tools/call", {
        name: "test-tool",
      });

      expect(mockClient.callTool).toHaveBeenCalledWith({
        name: "test-tool",
        arguments: undefined,
      });
    });
  });

  describe("resources/list forwarding", () => {
    it("forwards listResources to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "resources/list");

      expect(mockClient.listResources).toHaveBeenCalled();
      expect(result).toEqual({
        resources: [{ uri: "res://test", name: "Test Resource" }],
      });
    });
  });

  describe("resources/templates/list forwarding", () => {
    it("forwards listResourceTemplates to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "resources/templates/list");

      expect(mockClient.listResourceTemplates).toHaveBeenCalled();
      expect(result).toEqual({ resourceTemplates: [] });
    });
  });

  describe("resources/read forwarding", () => {
    it("forwards readResource to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "resources/read", {
        uri: "res://test",
      });

      expect(mockClient.readResource).toHaveBeenCalledWith({ uri: "res://test" });
      expect(result).toEqual({
        contents: [{ uri: "res://test", text: "content" }],
      });
    });
  });

  describe("prompts/list forwarding", () => {
    it("forwards listPrompts to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "prompts/list");

      expect(mockClient.listPrompts).toHaveBeenCalled();
      expect(result).toEqual({
        prompts: [{ name: "test-prompt", description: "A test prompt" }],
      });
    });
  });

  describe("prompts/get forwarding", () => {
    it("forwards getPrompt to remote client", async () => {
      const { server } = await createProxyServer(testConfig, testPkg);
      const result = await invokeHandler(server, "prompts/get", {
        name: "test-prompt",
      });

      expect(mockClient.getPrompt).toHaveBeenCalledWith({ name: "test-prompt" });
      expect(result).toEqual({
        messages: [{ role: "user", content: { type: "text", text: "hello" } }],
      });
    });
  });
});
