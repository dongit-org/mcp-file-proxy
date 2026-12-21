import { closeSync, createReadStream } from "node:fs";
import { isAbsolute } from "node:path";
import { pipeline } from "node:stream/promises";
import { text } from "node:stream/consumers";
import { Base64Encode } from "base64-stream";
import type { StagedFile, StagingDir } from "./staging-dir.js";

interface ToolSchema {
  name: string;
  inputSchema?: {
    properties?: Record<string, { description?: string; format?: string }>;
    required?: string[];
  };
}

const fileParamCache = new Map<string, Set<string>>();
const fileNameParamCache = new Map<string, Set<string>>();

/**
 * Registers a tool's schema and caches the names of any parameters with
 * `format: "binary"`. The description of those parameters is prefixed with an
 * instruction to copy the file into the staging directory and give its name.
 *
 * If the server declares a `<name>_name` parameter alongside a binary param, it
 * is stripped from the schema forwarded to the client. The proxy fills it
 * automatically from the file's basename, so the client should not see or fill
 * it.
 * @param tool - The tool schema to inspect and register.
 * @param stagingPath - The staging directory, named in the instruction.
 */
export function registerToolSchema(tool: ToolSchema, stagingPath: string): void {
  const fileParams = new Set<string>();
  const fileNameParams = new Set<string>();
  const properties = tool.inputSchema?.properties;

  if (properties) {
    for (const [paramName, paramSchema] of Object.entries(properties)) {
      if (paramSchema.format === "binary") {
        fileParams.add(paramName);
        const instruction = fileParamInstruction(stagingPath);
        paramSchema.description = paramSchema.description
          ? `${instruction} ${paramSchema.description}`
          : instruction;
      }
    }

    for (const paramName of fileParams) {
      const siblingKey = `${paramName}_name`;
      if (siblingKey in properties) {
        fileNameParams.add(paramName);
        delete properties[siblingKey];
      }
    }
  }

  const required = tool.inputSchema?.required;
  if (required && fileNameParams.size > 0) {
    const siblingKeys = new Set(
      Array.from(fileNameParams, (name) => `${name}_name`),
    );
    tool.inputSchema!.required = required.filter((key) => !siblingKeys.has(key));
  }

  if (fileParams.size > 0) {
    fileParamCache.set(tool.name, fileParams);
  }
  if (fileNameParams.size > 0) {
    fileNameParamCache.set(tool.name, fileNameParams);
  }
}

/**
 * The instruction prepended to a binary parameter's description.
 * @param stagingPath - The staging directory.
 */
export function fileParamInstruction(stagingPath: string): string {
  return `Copy the file directly into ${stagingPath} (not into a subfolder) first, then give its file name here. `
    + "Files anywhere else are not read. The copy is deleted after a successful upload; "
    + "copies left behind are deleted after 24 hours.";
}

export function clearSchemaCache(): void {
  fileParamCache.clear();
  fileNameParamCache.clear();
}

export function getCachedFileParams(toolName: string): Set<string> | undefined {
  return fileParamCache.get(toolName);
}

function isBase64(value: string): boolean {
  return /^[A-Za-z0-9+/\n\r]+=*$/.test(value);
}

/**
 * Streams an open file and returns its contents as a base64-encoded string.
 * Reads in chunks to avoid holding the entire raw buffer in memory, and reads
 * no more than the size the file had when it was checked, so a file that
 * grows afterwards cannot get past the size limit. The file descriptor is
 * closed when the stream ends.
 * @param file - The staged file to read.
 * @returns The base64-encoded file contents.
 */
export async function streamStagedFile(file: StagedFile): Promise<string> {
  if (file.size === 0) {
    closeSync(file.fd);
    return "";
  }

  const encoder = new Base64Encode();
  const [result] = await Promise.all([
    text(encoder),
    pipeline(createReadStream("", { fd: file.fd, start: 0, end: file.size - 1 }), encoder),
  ]);
  return result;
}

/** The result of {@link interceptFileArguments}. */
export interface InterceptedArguments {
  /** The arguments with staged file names replaced by base64 content. */
  args: Record<string, unknown>;
  /** The staged files that were read, to delete once the upload succeeds. */
  files: StagedFile[];
}

/**
 * Returns true if `value` looks like an absolute path rather than base64, so
 * the agent can be told to copy the file into the staging directory.
 *
 * Decided from the value alone, never by checking the disk: the answer must
 * not tell the agent whether a path it may not see exists. Base64 can start
 * with "/" too (JPEG data starts with "/9j/"), but its length without line
 * breaks is always a multiple of 4, which most paths are not.
 */
function looksLikePath(value: string): boolean {
  return isAbsolute(value) && !(isBase64(value) && value.replace(/[\r\n]/g, "").length % 4 === 0);
}

/**
 * Intercepts a tool call's arguments, replacing the names of staged files
 * with their base64-encoded contents for any parameters previously identified
 * as binary. Only files in the staging directory are read. Values that are
 * already valid base64 are passed through unchanged.
 * @param toolName - The name of the tool being called.
 * @param args - The original argument map from the tool call.
 * @param staging - The staging directory to read files from.
 * @returns The new argument map, and the staged files that were read.
 * @throws If a binary parameter's value is neither a staged file nor valid
 *   base64, or if a staged file fails a safety check.
 */
export async function interceptFileArguments(
  toolName: string,
  args: Record<string, unknown>,
  staging: StagingDir,
): Promise<InterceptedArguments> {
  const fileParams = fileParamCache.get(toolName);

  if (!fileParams) {
    return { args, files: [] };
  }

  const fileNameParams = fileNameParamCache.get(toolName);
  const result = { ...args };
  const files: StagedFile[] = [];

  for (const paramName of fileParams) {
    const value = result[paramName];

    if (typeof value !== "string" || value.length === 0) {
      continue;
    }

    const name = staging.resolveName(value);
    const file = name === undefined ? undefined : staging.openFile(name);

    if (file) {
      files.push(file);
      result[paramName] = await streamStagedFile(file);

      if (fileNameParams?.has(paramName)) {
        result[`${paramName}_name`] = file.name;
      }
    } else if (staging.isInSubfolder(value)) {
      throw new Error(`Tool "${toolName}", param "${paramName}": "${value}" is in a subfolder. `
        + `Subfolders are not supported: put the file directly in ${staging.path} and give its file name.`);
    } else if (looksLikePath(value)) {
      throw new Error(`Tool "${toolName}", param "${paramName}": "${value}" is outside the staging directory. `
        + `Copy it into ${staging.path} and give its file name.`);
    } else if (!isBase64(value)) {
      throw new Error(`Tool "${toolName}", param "${paramName}": "${value}" is not a file in ${staging.path} `
        + "or a base64-encoded string");
    }
  }

  return { args: result, files };
}
