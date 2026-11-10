#!/usr/bin/env node
// XClaw MCP Bridge — 把本地 stdio MCP 客户端接到 XClaw Agent Gateway。
//
// 个人 Agent / 桌面客户端通常只会启动本地 stdio MCP Server，不会直接发远程
// HTTP。这个桥把 stdin 的 JSON-RPC 行转发到 XClaw 网关的 /v1/gateway/mcp，
// 再把响应写回 stdout。所有日志都走 stderr，保证 stdout 只有协议消息。
//
// 用法：
//   XCLAW_GATEWAY_URL=https://xclaw.network/api \
//   XCLAW_GATEWAY_KEY=xg_xxx \
//   node sdk/xclaw-mcp-bridge.js
//
// 客户端配置示例（Claude Desktop / 任何 stdio MCP 客户端）：
//   {
//     "mcpServers": {
//       "xclaw": {
//         "command": "node",
//         "args": ["/absolute/path/to/sdk/xclaw-mcp-bridge.js"],
//         "env": {
//           "XCLAW_GATEWAY_URL": "https://xclaw.network/api",
//           "XCLAW_GATEWAY_KEY": "xg_xxx"
//         }
//       }
//     }
//   }
import readline from 'node:readline';

const rawBase = process.env.XCLAW_GATEWAY_URL || 'https://xclaw.network/api';
const gatewayKey = process.env.XCLAW_GATEWAY_KEY;
const timeoutMs = parseInt(process.env.XCLAW_GATEWAY_TIMEOUT_MS || '60000', 10);

if (!gatewayKey) {
  console.error('[xclaw-mcp-bridge] XCLAW_GATEWAY_KEY is required (xg_...)');
  process.exit(1);
}

const base = rawBase.replace(/\/+$/, '');
const endpoint = base.endsWith('/v1/gateway/mcp') ? base : `${base}/v1/gateway/mcp`;

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function writeError(id, code, message) {
  write({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

async function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch (_error) {
    writeError(null, -32700, 'Parse error');
    return;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gatewayKey}`,
      },
      body: JSON.stringify(message),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    // 通知类消息（notifications/*）服务端返回 202，无响应体
    if (response.status === 202 || response.status === 204) return;
    const text = await response.text();
    if (!text) return;

    if (message.id === undefined) return; // 通知不需要回包

    let payload;
    try {
      payload = JSON.parse(text);
    } catch (_error) {
      writeError(message.id, -32603, `Invalid JSON from gateway (HTTP ${response.status})`);
      return;
    }
    write(payload);
  } catch (error) {
    if (message.id !== undefined) {
      const messageText = error?.name === 'AbortError'
        ? `Gateway timeout after ${timeoutMs}ms`
        : error.message;
      writeError(message.id, -32603, messageText);
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let chain = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(() => handleLine(trimmed));
});

rl.on('close', () => {
  chain.finally(() => process.exit(0));
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

console.error(`[xclaw-mcp-bridge] forwarding stdio MCP to ${endpoint}`);
