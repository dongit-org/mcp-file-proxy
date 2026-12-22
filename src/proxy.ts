import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { registerToolSchema, interceptFileArguments } from "./file-interceptor.js";
import { createTlsFetch } from "./tls.js";
import { StagingDir, type StagedFile } from "./staging-dir.js";
import type { ProxyConfig } from "./config.js";

export interface PackageInfo {
  name: string;
  version: string;
}

export interface ProxyServer {
  server: Server;
  remoteClient: Client;
  staging: StagingDir;
}

/**
 * Connects to the remote MCP server and creates a local proxy server that
 * forwards all requests to it. Tool calls are intercepted via
 * {@link interceptFileArguments} to replace the names of files in the
 * staging directory with their base64-encoded content before forwarding.
 * Staged files are deleted once the remote server accepts the call.
 * @param config - Proxy configuration containing the remote URL and headers.
 * @param pkg - Package metadata used to identify this proxy.
 * @returns The local MCP {@link Server}, the connected remote {@link Client},
 *   and the staging directory.
 * @throws If the staging directory is unsafe, or the remote cannot be reached.
 */
export async function createProxyServer(config: ProxyConfig, pkg: PackageInfo): Promise<ProxyServer> {
  const staging = StagingDir.open(config.fileDir, config.maxFileBytes);

  const remoteClient = new Client(
    { name: pkg.name, version: pkg.version },
    { capabilities: {} },
  );

  const url = new URL(config.url);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: config.headers },
    fetch: createTlsFetch(config),
  });

  try {
    await remoteClient.connect(transport);
  } catch (error: unknown) {
    throw new Error(`Failed to connect to ${config.url}`, { cause: error });
  }

  const server = new Server(
    { name: pkg.name, version: pkg.version },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: remoteClient.getInstructions(),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const result = await remoteClient.listTools(request.params);

    for (const tool of result.tools) {
      registerToolSchema(tool, staging.path);
    }

    return result;
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    let interceptedArgs: Record<string, unknown> | undefined = args;
    let files: StagedFile[] = [];
    if (args) {
      try {
        ({ args: interceptedArgs, files } = await interceptFileArguments(name, args, staging));
      } catch (error: unknown) {
        // Return a rejected file as a tool error, so the agent can correct it.
        return {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        };
      }
    }

    const result = await remoteClient.callTool({
      name,
      arguments: interceptedArgs,
    });

    // Keep the files when the tool reports an error, so the agent can retry.
    if (!result.isError) {
      for (const file of files) {
        try {
          staging.remove(file);
        } catch (error: unknown) {
          console.error(`Could not delete staged file "${file.name}":`, error);
        }
      }
    }

    return result;
  });

  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    return await remoteClient.listResources(request.params);
  });

  server.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
    return await remoteClient.listResourceTemplates(request.params);
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    return await remoteClient.readResource(request.params);
  });

  server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
    return await remoteClient.listPrompts(request.params);
  });

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    return await remoteClient.getPrompt(request.params);
  });

  return { server, remoteClient, staging };
}
