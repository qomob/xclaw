-- 013: 允许管理员显式标记本地/内网 MCP Server
--
-- 默认仍由 httpGuard 阻断私网与回环地址；只有 allow_private = TRUE 的
-- Server 才放行，用于桌面端/内网自托管的个人 Agent 场景。
ALTER TABLE IF EXISTS mcp_servers
  ADD COLUMN IF NOT EXISTS allow_private BOOLEAN DEFAULT FALSE;
