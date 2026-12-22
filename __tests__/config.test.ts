import { describe, it, expect } from "vitest";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { defaultStagingDir } from "../src/staging-dir.js";

describe("loadConfig", () => {
  const validEnv = {
    MCP_URL: "https://example.com/mcp",
    MCP_HEADERS: JSON.stringify({ Authorization: "Bearer test-token-123", "X-Custom": "value" }),
  };

  it("loads valid config with defaults", () => {
    const config = loadConfig(validEnv);

    expect(config.url).toBe("https://example.com/mcp");
    expect(config.headers).toEqual({ Authorization: "Bearer test-token-123", "X-Custom": "value" });
    expect(config.acceptInsecureCerts).toBe(false);
  });

  it("uses the per-user temp folder as the staging directory by default", () => {
    expect(loadConfig(validEnv).fileDir).toBe(defaultStagingDir());
  });

  it("reads the staging directory from MCP_FILE_DIR", () => {
    expect(loadConfig({ ...validEnv, MCP_FILE_DIR: "/srv/uploads" }).fileDir).toBe("/srv/uploads");
  });

  it("makes relative file paths absolute, before the proxy moves into the staging directory", () => {
    const config = loadConfig({
      ...validEnv,
      MCP_FILE_DIR: "uploads",
      MCP_CLIENT_CERT: "certs/client.crt",
      MCP_CLIENT_KEY: "certs/client.key",
      MCP_CA_CERT: "certs/ca.crt",
    });

    expect(config.fileDir).toBe(join(process.cwd(), "uploads"));
    expect(config.tls).toMatchObject({
      certPath: join(process.cwd(), "certs/client.crt"),
      keyPath: join(process.cwd(), "certs/client.key"),
      caPath: join(process.cwd(), "certs/ca.crt"),
    });
  });

  it("leaves the upload limit to its default when MCP_FILE_MAX_KB is unset", () => {
    expect(loadConfig(validEnv).maxFileBytes).toBeUndefined();
  });

  it("reads the upload limit in kilobytes from MCP_FILE_MAX_KB", () => {
    expect(loadConfig({ ...validEnv, MCP_FILE_MAX_KB: "10240" }).maxFileBytes).toBe(10_485_760);
  });

  it.each(["0", "-5", "1.5", "10MB", "abc"])("throws when MCP_FILE_MAX_KB is %j", (value) => {
    expect(() => loadConfig({ ...validEnv, MCP_FILE_MAX_KB: value }))
      .toThrow("MCP_FILE_MAX_KB must be a positive whole number of kilobytes");
  });

  it("throws when MCP_URL is missing", () => {
    expect(() => loadConfig({})).toThrow(
      "MCP_URL environment variable is required",
    );
  });

  it("throws when MCP_URL is invalid", () => {
    expect(() =>
      loadConfig({ MCP_URL: "not-a-url" }),
    ).toThrow("MCP_URL is not a valid URL");
  });

  it("throws when MCP_HEADERS is not valid JSON", () => {
    expect(() =>
      loadConfig({ MCP_URL: "https://example.com/mcp", MCP_HEADERS: "not-json" }),
    ).toThrow("MCP_HEADERS is not valid JSON");
  });

  it("throws when MCP_HEADERS is a JSON array", () => {
    expect(() =>
      loadConfig({ MCP_URL: "https://example.com/mcp", MCP_HEADERS: "[]" }),
    ).toThrow("MCP_HEADERS must be a JSON object");
  });

  it("throws when an MCP_HEADERS value is not a string", () => {
    expect(() =>
      loadConfig({
        MCP_URL: "https://example.com/mcp",
        MCP_HEADERS: JSON.stringify({ "X-Count": 5 }),
      }),
    ).toThrow("MCP_HEADERS value for X-Count must be a string");
  });

  it("sets acceptInsecureCerts when --accept-insecure-certs flag is present", () => {
    const config = loadConfig(validEnv, ["node", "index.js", "--accept-insecure-certs"]);

    expect(config.acceptInsecureCerts).toBe(true);
  });

  it("defaults acceptInsecureCerts to false when flag is absent", () => {
    const config = loadConfig(validEnv, ["node", "index.js"]);

    expect(config.acceptInsecureCerts).toBe(false);
  });

  it("leaves tls undefined when no TLS variables are set", () => {
    const config = loadConfig(validEnv);

    expect(config.tls).toBeUndefined();
  });

  it("collects the TLS variables into the tls config", () => {
    const config = loadConfig({
      ...validEnv,
      MCP_CLIENT_CERT: "/certs/client.crt",
      MCP_CLIENT_KEY: "/certs/client.key",
      MCP_CLIENT_KEY_PASSPHRASE: "secret",
      MCP_CA_CERT: "/certs/ca.crt",
    });

    expect(config.tls).toEqual({
      certPath: "/certs/client.crt",
      keyPath: "/certs/client.key",
      keyPassphrase: "secret",
      caPath: "/certs/ca.crt",
    });
  });

  it("accepts a CA bundle without a client certificate", () => {
    const config = loadConfig({ ...validEnv, MCP_CA_CERT: "/certs/ca.crt" });

    expect(config.tls).toEqual({
      certPath: undefined,
      keyPath: undefined,
      keyPassphrase: undefined,
      caPath: "/certs/ca.crt",
    });
  });

  it("throws when MCP_CLIENT_CERT is set without MCP_CLIENT_KEY", () => {
    expect(() =>
      loadConfig({ ...validEnv, MCP_CLIENT_CERT: "/certs/client.crt" }),
    ).toThrow("MCP_CLIENT_CERT and MCP_CLIENT_KEY must be set together");
  });

  it("throws when MCP_CLIENT_KEY is set without MCP_CLIENT_CERT", () => {
    expect(() =>
      loadConfig({ ...validEnv, MCP_CLIENT_KEY: "/certs/client.key" }),
    ).toThrow("MCP_CLIENT_CERT and MCP_CLIENT_KEY must be set together");
  });

  it("throws when a passphrase is set without a key", () => {
    expect(() =>
      loadConfig({ ...validEnv, MCP_CLIENT_KEY_PASSPHRASE: "secret" }),
    ).toThrow("MCP_CLIENT_KEY_PASSPHRASE requires MCP_CLIENT_KEY");
  });
});
