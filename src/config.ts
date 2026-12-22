import { resolve } from "node:path";
import { defaultStagingDir } from "./staging-dir.js";

export interface TlsConfig {
  /** Path to the PEM-encoded client certificate presented for mutual TLS. */
  certPath?: string;
  /** Path to the PEM-encoded private key matching the client certificate. */
  keyPath?: string;
  /** Passphrase for the private key, when the key file is encrypted. */
  keyPassphrase?: string;
  /** Path to a PEM CA bundle used to verify the server certificate. */
  caPath?: string;
}

export interface ProxyConfig {
  url: string;
  headers: Record<string, string>;
  acceptInsecureCerts: boolean;
  tls?: TlsConfig;
  /** The staging directory: the only place files are uploaded from. */
  fileDir: string;
  /** The largest file to upload, in bytes. Defaults to 250000 kilobytes. */
  maxFileBytes?: number;
}

/**
 * Loads the proxy configuration from environment variables and CLI arguments.
 *
 * @param env - Environment variables to read from. Defaults to `process.env`.
 * @param argv - CLI argument list. Defaults to `process.argv`.
 * @returns The parsed {@link ProxyConfig}.
 * @throws If `MCP_URL` is missing or invalid, if `MCP_HEADERS` is malformed,
 *   if `MCP_FILE_MAX_KB` is not a positive whole number, or if the mutual-TLS
 *   variables are set inconsistently.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
): ProxyConfig {
  const url = env.MCP_URL;
  if (!url) {
    throw new Error("MCP_URL environment variable is required");
  }

  if (!URL.canParse(url)) {
    throw new Error(`MCP_URL is not a valid URL: ${url}`);
  }

  let headers: Record<string, string> = {};
  const headersRaw = env.MCP_HEADERS;
  if (headersRaw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(headersRaw);
    } catch (_: unknown) {
      throw new TypeError(`MCP_HEADERS is not valid JSON`);
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new TypeError("MCP_HEADERS must be a JSON object");
    }

    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") {
        throw new TypeError(`MCP_HEADERS value for ${key} must be a string`);
      }
      headers[key] = value;
    }
  }

  const acceptInsecureCerts = argv.includes("--accept-insecure-certs");

  // Made absolute now: the proxy moves into the staging directory later.
  const certPath = absolutePath(env.MCP_CLIENT_CERT);
  const keyPath = absolutePath(env.MCP_CLIENT_KEY);
  const keyPassphrase = env.MCP_CLIENT_KEY_PASSPHRASE;
  const caPath = absolutePath(env.MCP_CA_CERT);

  if (Boolean(certPath) !== Boolean(keyPath)) {
    throw new Error("MCP_CLIENT_CERT and MCP_CLIENT_KEY must be set together");
  }

  if (keyPassphrase && !keyPath) {
    throw new Error("MCP_CLIENT_KEY_PASSPHRASE requires MCP_CLIENT_KEY");
  }

  const tls: TlsConfig | undefined = certPath || caPath
    ? { certPath, keyPath, keyPassphrase, caPath }
    : undefined;

  let maxFileBytes: number | undefined;
  const maxKb = env.MCP_FILE_MAX_KB;
  if (maxKb) {
    if (!/^[1-9]\d*$/.test(maxKb.trim())) {
      throw new Error(`MCP_FILE_MAX_KB must be a positive whole number of kilobytes: ${maxKb}`);
    }
    maxFileBytes = Number(maxKb.trim()) * 1024;
  }

  return {
    url,
    headers,
    acceptInsecureCerts,
    tls,
    fileDir: resolve(env.MCP_FILE_DIR || defaultStagingDir()),
    maxFileBytes,
  };
}

/**
 * Resolves a configured path against the working directory at startup.
 * @param path - The configured path, or `undefined` (or empty) if not set.
 * @returns The absolute path, or the value unchanged if not set.
 */
function absolutePath(path: string | undefined): string | undefined {
  return path ? resolve(path) : path;
}
