# mcp-file-proxy

A stdio-to-HTTP MCP proxy that lets MCP clients send local files to remote MCP servers.

MCP clients like Claude Desktop run locally but connect to remote servers over HTTP. When a tool expects binary file data,
the client has no way to read a local file and send it. This proxy sits in between: it detects file parameters, reads the
files from disk, streams them as base64, and forwards the encoded data to the remote server. All other requests
(resources, prompts, non-file tool calls) are forwarded as-is.

## How file detection works

The proxy inspects each tool's `inputSchema` when it receives a `tools/list` response from the remote server. Any parameter
with `"format": "binary"` is treated as a file parameter. To send a file, the agent first copies it into the proxy's
**staging directory**, then gives its file name as the parameter value. The proxy reads the file from there,
base64-encodes it and forwards it. Once the remote server accepts the call, the proxy deletes the copy. If the tool
reports an error, the copy is kept so the agent can retry. Anything left behind is deleted after 24 hours.

To send data instead of a file, the agent gives it base64-encoded with the prefix `base64:`, such as
`base64:aGVsbG8gd29ybGQ=`. The proxy removes the prefix and forwards the base64 unchanged. It must be standard, padded
base64. A value without the prefix is always treated as a file name, so a file the agent forgot to copy in is reported
as missing instead of being sent as data.

To mark a parameter as binary on your server, set `format` to `"binary"` in the tool's input schema:

```json
{
  "name": "upload-document",
  "inputSchema": {
    "type": "object",
    "properties": {
      "file": {
        "type": "string",
        "format": "binary",
        "description": "The document to upload"
      },
      "file_name": {
        "type": "string",
        "description": "document filename"
      }
    }
  }
}
```

The proxy prepends an instruction to the description of binary parameters, telling the agent to copy the file into the
staging directory and give its name, or to send data with the `base64:` prefix.

If an optional `<param>_name` string parameter is declared alongside a binary param (e.g. `file_name` next to `file`), the
proxy hides it from the client and auto-fills it with the file's name on each call, so the server can store the
original filename.

## The staging directory

The proxy only reads files from the staging directory. It never reads a path the agent names anywhere else, so it
cannot reach a file the agent could not reach itself. The agent copies the file in with its own tools, and whatever its
host enforces applies to that copy: sandboxing, permission rules or approval prompts. The proxy can only upload a file
the agent could already get at with its own tools. (If a host blocks reading a file by its path but lets the agent
move it, the agent can read the moved file anyway: that gap is the host's, not the proxy's.)

By default the staging directory is `mcp-file-proxy-files-<uid>` in the system temp directory. Set `MCP_FILE_DIR` to use
another folder; it must belong to you and must not be writable by other users. Files must be copied in directly: links
and subfolders are not supported.

Because the proxy deletes what is left in the staging directory, it must be a folder used only by the proxy. The proxy
only accepts a new, empty folder, which it marks as its own with a `.mcp-file-proxy-staging` file; on later starts it
accepts that folder whatever is in it. A folder with files in it and no marker is refused. Your home folder, the folder the proxy is
started in (usually your project) and any folder containing either are always refused.

The proxy makes the staging directory its working directory and opens files by name inside it. That way, renaming the
directory and briefly putting a link to another folder in its place cannot make the proxy read from that folder.
Relative paths in the configuration (`MCP_FILE_DIR` and the TLS files) are resolved against the folder the proxy was
started in.

Things to keep in mind:

- **Sandboxed agents** may only be allowed to write inside their project folder. If the agent cannot copy into the
  staging directory, either allow it to write there or set `MCP_FILE_DIR` to a new folder it may write to, such as
  one inside the project (and add that folder to `.gitignore`).
- **Clients without file tools**, such as Claude Desktop, cannot copy files themselves. Put the file in the staging
  directory yourself, then ask the agent to upload it by name.
- **Files on Windows drives under WSL** (`/mnt/c/...`) usually report permissions that the proxy refuses. Keep the
  staging directory on the Linux file system.

### Cleanup

Copies can be left behind when an upload fails or is interrupted, or when the agent never makes the upload. When the
proxy starts, and every hour after that, it deletes files and subfolders that have been in the staging directory for
more than 24 hours. Subfolders are only deleted on Linux, where the proxy can do so without following a link swapped
in; on macOS and Windows they are left for you to remove.

### Size limit

Files larger than the upload limit are refused. The limit defaults to 250000 kilobytes (256,000,000 bytes); set
`MCP_FILE_MAX_KB` to change it.

## Configuration

Add to your MCP client config:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["@dongit/mcp-file-proxy"],
      "env": {
        "MCP_URL": "https://example.com/mcp",
        "MCP_HEADERS": "{\"Authorization\": \"Bearer your-token\"}"
      }
    }
  }
}
```

### Environment variables

| Variable                    | Required | Description                                                                 |
|-----------------------------|----------|-----------------------------------------------------------------------------|
| `MCP_URL`                   | Yes      | URL of the remote MCP server                                                |
| `MCP_HEADERS`               | No       | JSON object of headers to send with requests                                |
| `MCP_CLIENT_CERT`           | No       | Path to a PEM client certificate for mutual TLS (requires `MCP_CLIENT_KEY`) |
| `MCP_CLIENT_KEY`            | No       | Path to the PEM private key for the client certificate                      |
| `MCP_CLIENT_KEY_PASSPHRASE` | No       | Passphrase for the client key, if the key file is encrypted                 |
| `MCP_CA_CERT`               | No       | Path to a PEM CA bundle used to verify the server certificate               |
| `MCP_FILE_DIR`              | No       | Staging directory to upload files from (default: per-user temp folder)      |
| `MCP_FILE_MAX_KB`           | No       | Largest file to upload, in kilobytes of 1024 bytes (default: 250000)        |

### Flags

| Flag                      | Description                                                         |
|---------------------------|---------------------------------------------------------------------|
| `--accept-insecure-certs` | Disable TLS certificate verification (for self-signed certs in dev) |

### Mutual TLS (client certificates)

If the remote server requires mutual TLS, point `MCP_CLIENT_CERT` and `MCP_CLIENT_KEY` at your PEM-encoded
certificate and private key. When the server's certificate is signed by a private CA, also set `MCP_CA_CERT`
so the proxy can verify it without disabling certificate checks:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "npx",
      "args": ["@dongit/mcp-file-proxy"],
      "env": {
        "MCP_URL": "https://example.com/mcp",
        "MCP_HEADERS": "{\"Authorization\": \"Bearer your-token\"}",
        "MCP_CLIENT_CERT": "/path/to/client.crt",
        "MCP_CLIENT_KEY": "/path/to/client.key",
        "MCP_CA_CERT": "/path/to/ca.crt"
      }
    }
  }
}
```

> **Note:** setting `MCP_CA_CERT` *replaces* Node's default trust store rather than extending it — the proxy
> will then only trust servers whose chain leads to a CA in that bundle. If you need both a private CA and the
> public CAs, concatenate them into one bundle file.

Only PEM files are supported. If your credentials came as a PKCS#12 bundle (`.p12`/`.pfx`), convert it first:

```sh
openssl pkcs12 -in client.p12 -clcerts -nokeys -out client.crt
openssl pkcs12 -in client.p12 -nocerts -nodes -out client.key
```
