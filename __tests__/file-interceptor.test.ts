import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { appendFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  registerToolSchema as register,
  interceptFileArguments as intercept,
  clearSchemaCache,
  getCachedFileParams,
  fileParamInstruction,
  streamStagedFile,
  BASE64_PREFIX,
} from "../src/file-interceptor.js";
import { StagingDir } from "../src/staging-dir.js";

let ROOT: string;
let TEST_DIR: string;
let staging: StagingDir;

const registerToolSchema = (tool: Parameters<typeof register>[0]) => register(tool, staging.path);
const interceptFileArguments = async (name: string, args: Record<string, unknown>) =>
  (await intercept(name, args, staging)).args;

beforeEach(() => {
  clearSchemaCache();
  ROOT = mkdtempSync(join(tmpdir(), "mcp-file-proxy-test-"));
  staging = StagingDir.open(join(ROOT, "staging"));
  TEST_DIR = staging.path;
});

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("registerToolSchema", () => {
  it("caches parameters with format binary", () => {
    registerToolSchema({
      name: "upload-doc",
      inputSchema: {
        properties: {
          file: { format: "binary", description: "The raw document data" },
          name: { description: "The file name" },
        },
      },
    });

    const params = getCachedFileParams("upload-doc");
    expect(params).toBeDefined();
    expect(params!.has("file")).toBe(true);
    expect(params!.has("name")).toBe(false);
  });

  it("does not detect params without format binary", () => {
    registerToolSchema({
      name: "no-binary",
      inputSchema: {
        properties: {
          file: { description: "A regular string field" },
          data: { format: "date-time", description: "A timestamp" },
        },
      },
    });

    expect(getCachedFileParams("no-binary")).toBeUndefined();
  });

  it("ignores tools without file parameters", () => {
    registerToolSchema({
      name: "get-status",
      inputSchema: {
        properties: {
          id: { description: "The resource ID" },
        },
      },
    });

    expect(getCachedFileParams("get-status")).toBeUndefined();
  });

  it("handles tools with no inputSchema", () => {
    registerToolSchema({ name: "no-schema" });
    expect(getCachedFileParams("no-schema")).toBeUndefined();
  });

  it("handles tools with empty properties", () => {
    registerToolSchema({
      name: "empty-props",
      inputSchema: { properties: {} },
    });

    expect(getCachedFileParams("empty-props")).toBeUndefined();
  });

  it("tells the agent to copy files into the staging directory", () => {
    const schema = {
      name: "upload-doc",
      inputSchema: { properties: { file: { format: "binary", description: "The document" } } },
    };

    registerToolSchema(schema);

    expect(schema.inputSchema.properties.file.description)
      .toBe(`${fileParamInstruction(TEST_DIR)} The document`);
    expect(fileParamInstruction(TEST_DIR)).toContain(`Copy the file directly into ${TEST_DIR} (not into a subfolder)`);
  });

  it("strips file_name siblings from the schema and required array", () => {
    const schema = {
      name: "upload-doc",
      inputSchema: {
        properties: {
          file: { format: "binary", description: "The raw document data" },
          file_name: { description: "The original filename for `file`." },
        },
        required: ["file", "file_name", "documentable_type"],
      },
    };

    registerToolSchema(schema);

    expect(schema.inputSchema.properties).not.toHaveProperty("file_name");
    expect(schema.inputSchema.required).toEqual(["file", "documentable_type"]);
  });
});

describe("interceptFileArguments", () => {
  it("replaces file paths with base64-encoded content", async () => {
    const filePath = join(TEST_DIR, "test.txt");
    writeFileSync(filePath, "hello world");

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    const result = await interceptFileArguments("upload", { file: filePath });
    const decoded = Buffer.from(result.file as string, "base64").toString();

    expect(decoded).toBe("hello world");
  });

  it("passes base64 data with the prefix through, without the prefix", async () => {
    const base64 = Buffer.from("hello world").toString("base64");

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
          name: { description: "Display name" },
        },
      },
    });

    const result = await interceptFileArguments("upload", {
      file: `${BASE64_PREFIX}${base64}`,
      name: "my-doc",
    });

    expect(result.file).toBe(base64);
    expect(result.name).toBe("my-doc");
  });

  it("accepts a bare file name in the staging directory", async () => {
    writeFileSync(join(TEST_DIR, "report.pdf"), "hello world");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    const result = await interceptFileArguments("upload", { file: "report.pdf" });

    expect(Buffer.from(result.file as string, "base64").toString()).toBe("hello world");
  });

  it("refuses a file outside the staging directory, and says where to copy it", async () => {
    const outside = join(ROOT, "secret.txt");
    writeFileSync(outside, "secret");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    await expect(interceptFileArguments("upload", { file: outside }))
      .rejects.toThrow(`is outside the staging directory. Copy it into ${TEST_DIR}`);
  });

  it("gives the same answer for a path outside whether it exists or not", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });
    const existing = join(ROOT, "secret.txt");
    writeFileSync(existing, "secret");
    const missing = join(ROOT, "missing.txt");

    const message = async (path: string) => (await interceptFileArguments("upload", { file: path })
      .catch((error: Error) => error.message)) as string;

    expect((await message(missing)).replace(missing, "PATH")).toBe((await message(existing)).replace(existing, "PATH"));
  });

  it("passes through prefixed base64 that starts with a slash, such as JPEG data", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");
    expect(jpeg.startsWith("/9j/")).toBe(true);

    const result = await interceptFileArguments("upload", { file: `${BASE64_PREFIX}${jpeg}` });

    expect(result.file).toBe(jpeg);
  });

  it("never sends a value without the prefix as data, even if it looks like base64", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    // A file the agent forgot to copy in, whose name happens to be valid base64.
    await expect(interceptFileArguments("upload", { file: "invoice" }))
      .rejects.toThrow(`is not a file in ${TEST_DIR}. Copy the file there first, or to send data`);
    await expect(interceptFileArguments("upload", { file: "/tmp/abcdefg" }))
      .rejects.toThrow("is outside the staging directory");
    await expect(interceptFileArguments("upload", { file: Buffer.from("hello world").toString("base64") }))
      .rejects.toThrow("is not a file in");
  });

  it.each([
    ["characters outside the alphabet", "aGVsbG8.d29ybGQ="],
    ["missing padding", "aGVsbG8"],
    ["padding in the middle", "aGVs=bG8="],
  ])("refuses prefixed data with %s", async (_, data) => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    await expect(interceptFileArguments("upload", { file: `${BASE64_PREFIX}${data}` }))
      .rejects.toThrow("is not valid base64");
  });

  it("accepts prefixed data with line breaks, and empty data", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    expect((await interceptFileArguments("upload", { file: `${BASE64_PREFIX}aGVs\nbG8=` })).file).toBe("aGVs\nbG8=");
    expect((await interceptFileArguments("upload", { file: BASE64_PREFIX })).file).toBe("");
  });

  it("quotes only the start of a long value in an error", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });
    const long = `/${"A".repeat(5000)}`;

    const message = await interceptFileArguments("upload", { file: long }).catch((error: Error) => error.message);

    expect(message).toContain(`"${long.slice(0, 100)}..."`);
    expect((message as string).length).toBeLessThan(400);
  });

  it("refuses a relative path that climbs out of the staging directory", async () => {
    writeFileSync(join(ROOT, "secret.txt"), "secret");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    await expect(interceptFileArguments("upload", { file: "../secret.txt" }))
      .rejects.toThrow("is not a file in");
  });

  it("does not reveal through a link in the staging directory whether a path exists", async () => {
    mkdirSync(join(ROOT, "private"));
    writeFileSync(join(ROOT, "private", "existing"), "x");
    symlinkSync(join(ROOT, "private"), join(TEST_DIR, "link"), "junction");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });
    const message = (file: string): Promise<string> => interceptFileArguments("upload", { file })
      .then(() => "uploaded", (error: Error) => error.message);

    const existing = await message("link/existing");

    expect(existing).toContain("is in a subfolder");
    expect((await message("link/missing")).replace("missing", "existing")).toBe(existing);
  });

  it("mentions the prefix when a value with a slash may be data", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    await expect(interceptFileArguments("upload", { file: "iVBORw0KGgo/AAAA+bbbbb==" }))
      .rejects.toThrow(`to send data, give it base64-encoded with the prefix "${BASE64_PREFIX}"`);
  });

  it("tells the agent that subfolders are not supported", async () => {
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    await expect(interceptFileArguments("upload", { file: "photos/cat.jpg" }))
      .rejects.toThrow(`is in a subfolder. Subfolders are not supported: put the file directly in ${TEST_DIR}`);
  });

  it("passes through prefixed base64 values that contain a slash", async () => {
    const base64 = "iVBORw0KGgo/AAAA+bbbbb==";
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    expect((await interceptFileArguments("upload", { file: `${BASE64_PREFIX}${base64}` })).file).toBe(base64);
  });

  it("passes through long prefixed base64 values", async () => {
    const base64 = Buffer.alloc(3000, 7).toString("base64");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    expect((await interceptFileArguments("upload", { file: `${BASE64_PREFIX}${base64}` })).file).toBe(base64);
  });

  it("uploads an empty file as an empty string", async () => {
    writeFileSync(join(TEST_DIR, "empty.txt"), "");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    expect((await interceptFileArguments("upload", { file: "empty.txt" })).file).toBe("");
  });

  it("reads no more than the size the file had when it was checked", async () => {
    const path = join(TEST_DIR, "growing.txt");
    writeFileSync(path, "checked");
    const file = staging.openFile("growing.txt")!;
    appendFileSync(path, " and grown afterwards");

    expect(Buffer.from(await streamStagedFile(file), "base64").toString()).toBe("checked");
  });

  it("returns the staged files it read, so they can be deleted after upload", async () => {
    writeFileSync(join(TEST_DIR, "a.txt"), "a");
    registerToolSchema({ name: "upload", inputSchema: { properties: { file: { format: "binary" } } } });

    const { files } = await intercept("upload", { file: "a.txt" }, staging);

    expect(files.map((f) => f.name)).toEqual(["a.txt"]);
  });

  it("throws for invalid file paths", async () => {
    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    await expect(
      interceptFileArguments("upload", { file: "/nonexistent/path.txt" }),
    ).rejects.toThrow("is outside the staging directory");
  });

  it("passes through when tool has no cached file params", async () => {
    const args = { foo: "bar" };
    const result = await interceptFileArguments("unknown-tool", args);

    expect(result).toEqual(args);
  });

  it("passes through non-string values", async () => {
    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    const result = await interceptFileArguments("upload", { file: 12345 });
    expect(result.file).toBe(12345);
  });

  it("passes through empty strings", async () => {
    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    const result = await interceptFileArguments("upload", { file: "" });
    expect(result.file).toBe("");
  });

  it("handles binary files", async () => {
    const filePath = join(TEST_DIR, "binary.bin");
    const buffer = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89, 0x50]);
    writeFileSync(filePath, buffer);

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    const result = await interceptFileArguments("upload", { file: filePath });
    const decoded = Buffer.from(result.file as string, "base64");

    expect(decoded).toEqual(buffer);
  });

  it("does not mutate the original args object", async () => {
    const filePath = join(TEST_DIR, "test.txt");
    writeFileSync(filePath, "content");

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
        },
      },
    });

    const original = { file: filePath };
    await interceptFileArguments("upload", original);

    expect(original.file).toBe(filePath);
  });

  it("injects file_name from basename, overwriting any caller-supplied value", async () => {
    const filePath = join(TEST_DIR, "my report - final.pdf");
    writeFileSync(filePath, "content");

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
          file_name: { description: "filename" },
        },
      },
    });

    const result = await interceptFileArguments("upload", {
      file: filePath,
      file_name: "wrong-name.txt",
    });

    expect(result.file_name).toBe("my report - final.pdf");
  });

  it("does not inject file_name when the schema does not declare the sibling", async () => {
    const filePath = join(TEST_DIR, "test.txt");
    writeFileSync(filePath, "content");

    registerToolSchema({
      name: "upload-no-sibling",
      inputSchema: { properties: { file: { format: "binary" } } },
    });

    const result = await interceptFileArguments("upload-no-sibling", {
      file: filePath,
    });

    expect(result).not.toHaveProperty("file_name");
  });

  it("does not inject file_name when the value is base64 data", async () => {
    const base64 = Buffer.from("hello world").toString("base64");

    registerToolSchema({
      name: "upload",
      inputSchema: {
        properties: {
          file: { format: "binary" },
          file_name: { description: "filename" },
        },
      },
    });

    const result = await interceptFileArguments("upload", { file: `${BASE64_PREFIX}${base64}` });

    expect(result).not.toHaveProperty("file_name");
  });
});
