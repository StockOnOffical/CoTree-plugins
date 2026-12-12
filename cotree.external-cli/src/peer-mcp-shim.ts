#!/usr/bin/env node
/**
 * CoTree External CLI standalone stdio MCP shim (`cotree_peer`).
 *
 * Launched by external CLIs (Codex, ACP agents, Claude oneshot, etc.) and forwards
 * `peer_list` / `peer_send` / `peer_ask` / `peer_inbox` / `peer_done` tool calls
 * to CoTree host's authenticated 127.0.0.1 loopback peer bridge (`COTREE_PEER_URL`).
 *
 * Supports both newline-delimited JSON-RPC 2.0 (standard MCP stdio) and
 * `Content-Length: N\r\n\r\n` LSP framing, responding in the client's framing mode.
 */
import http from "node:http";
import { PEER_MCP_TOOL_DEFINITIONS } from "./peer-hub.js";
import { PLUGIN_VERSION } from "./shared.js";

const BRIDGE_URL = process.env.COTREE_PEER_URL ?? "";
const BRIDGE_TOKEN = process.env.COTREE_PEER_TOKEN ?? "";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;

let framingMode: "ndjson" | "content-length" = "ndjson";
let rawBuffer = Buffer.alloc(0);

function writeMessage(msg: Record<string, unknown>): void {
  const payload = JSON.stringify(msg);
  if (framingMode === "content-length") {
    const byteLen = Buffer.byteLength(payload, "utf8");
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
  } else {
    process.stdout.write(`${payload}\n`);
  }
}

function callPeerBridge(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  if (!BRIDGE_URL || !BRIDGE_TOKEN) {
    return Promise.reject(
      new Error("COTREE_PEER_URL and COTREE_PEER_TOKEN environment variables are required.")
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(BRIDGE_URL);
  } catch {
    return Promise.reject(new Error(`Invalid COTREE_PEER_URL: ${BRIDGE_URL}`));
  }
  if (parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
    return Promise.reject(new Error("COTREE_PEER_URL must target localhost/127.0.0.1."));
  }
  const body = Buffer.from(JSON.stringify({ method, params, timeoutMs }), "utf8");

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: Number(parsedUrl.port),
        path: parsedUrl.pathname + parsedUrl.search,
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
          authorization: `Bearer ${BRIDGE_TOKEN}`
        },
        timeout: timeoutMs + 5_000
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            const parsed = JSON.parse(text) as {
              ok?: boolean;
              result?: Record<string, unknown>;
              error?: { code?: string; message?: string };
            };
            if (parsed.ok) {
              resolve(parsed.result ?? {});
            } else {
              reject(new Error(parsed.error?.message ?? `Peer bridge error (HTTP ${res.statusCode ?? 0})`));
            }
          } catch {
            reject(new Error(`Invalid JSON from peer bridge (HTTP ${res.statusCode ?? 0}): ${text.slice(0, 200)}`));
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Peer bridge RPC '${method}' timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (err) => reject(err));
    req.end(body);
  });
}

async function handleRpcMessage(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const msg = raw as Record<string, unknown>;
  const method = typeof msg.method === "string" ? msg.method : "";
  const id = msg.id;
  const hasId = typeof id === "string" || typeof id === "number";
  const params =
    msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
      ? (msg.params as Record<string, unknown>)
      : {};

  if (!method) return;

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string" && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : DEFAULT_PROTOCOL_VERSION;
    if (hasId) {
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: "cotree_peer",
            version: PLUGIN_VERSION
          },
          instructions:
            "Use peer_list, peer_send, peer_ask, peer_inbox, and peer_done to collaborate directly with other external CLI sessions in your CoTree Peer Room without waking CoTree."
        }
      });
    }
    return;
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }

  if (method === "ping") {
    if (hasId) writeMessage({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    if (hasId) {
      writeMessage({
        jsonrpc: "2.0",
        id,
        result: {
          tools: PEER_MCP_TOOL_DEFINITIONS
        }
      });
    }
    return;
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const toolArgs =
      params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!PEER_MCP_TOOL_DEFINITIONS.some((def) => def.name === toolName)) {
      if (hasId) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Unsupported tool: ${toolName}` }) }],
            isError: true
          }
        });
      }
      return;
    }
    const requestedTimeoutSec =
      typeof toolArgs.timeoutSec === "number" && Number.isFinite(toolArgs.timeoutSec)
        ? Math.max(5, Math.min(540, Math.floor(toolArgs.timeoutSec)))
        : 180;
    const rpcTimeoutMs = toolName === "peer_ask" ? Math.min(580_000, requestedTimeoutSec * 1_000 + 15_000) : 60_000;
    try {
      const result = await callPeerBridge(toolName, toolArgs, rpcTimeoutMs);
      if (hasId) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: result.ok === false
          }
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (hasId) {
        writeMessage({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
            isError: true
          }
        });
      }
    }
    return;
  }

  if (hasId) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`
      }
    });
  }
}

function drainBuffer(): void {
  while (rawBuffer.length > 0) {
    const prefix = rawBuffer.subarray(0, Math.min(rawBuffer.length, 32)).toString("ascii");
    if (/^content-length:/i.test(prefix)) {
      framingMode = "content-length";
      const headerEnd = rawBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headerText = rawBuffer.subarray(0, headerEnd).toString("ascii");
      const lenMatch = /content-length:\s*(\d+)/i.exec(headerText);
      const bodyLen = lenMatch ? Number.parseInt(lenMatch[1]!, 10) : -1;
      if (!Number.isFinite(bodyLen) || bodyLen < 0 || bodyLen > MAX_BUFFER_BYTES) {
        rawBuffer = Buffer.alloc(0);
        return;
      }
      const totalLen = headerEnd + 4 + bodyLen;
      if (rawBuffer.length < totalLen) return;
      const bodyText = rawBuffer.subarray(headerEnd + 4, totalLen).toString("utf8");
      rawBuffer = rawBuffer.subarray(totalLen);
      try {
        void handleRpcMessage(JSON.parse(bodyText));
      } catch {
        // Ignore malformed frame
      }
      continue;
    }

    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx < 0) return;
    const line = rawBuffer.subarray(0, nlIdx).toString("utf8").trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    framingMode = "ndjson";
    try {
      void handleRpcMessage(JSON.parse(line));
    } catch {
      // Ignore malformed line
    }
  }
}

process.stdin.on("data", (chunk: Buffer | string) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
  rawBuffer = Buffer.concat([rawBuffer, buf]);
  if (rawBuffer.length > MAX_BUFFER_BYTES) {
    rawBuffer = Buffer.alloc(0);
    return;
  }
  drainBuffer();
});

process.stdin.on("end", () => {
  process.exit(0);
});
