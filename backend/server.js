import { WebSocketServer } from 'ws';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import hpp from 'hpp';

// 核心配置
import config from './core/config.js';
import authService from './services/authService.js';
import encryptionService from './services/encryptionService.js';
import topologyService from './services/topologyService.js';
import websocketService from './services/websocketService.js';
import logger from './services/loggerService.js';
import apiRouter from './gateway/api.js';
import { productProfileGuard, getProductProfile } from './core/productProfile.js';

// 核心模块
import { initPostgres, initRedis, closeConnections, getRedis } from './core/dependencies.js';
import { isTimestampFresh } from './core/utils.js';
import { instanceId } from './core/instance.js';
import { createRedisRateLimitStore } from './core/rateLimitStore.js';
import { handleHeartbeat } from './registry/nodeRegistry.js';
import { runMigrations } from './core/migrations.js';

// 注册模块
import { initDatabase } from './registry/db.js';
import { initGeoIP } from './core/geoip.js';

// 监控模块
import HeartbeatManager from './monitoring/heartbeat.js';
import MetricsManager from './monitoring/metrics.js';
import alertManager from './monitoring/alerts.js';

// 工作流模块
import temporalClient from './workflows/temporalClient.js';

// v1.1: Event Bus + Webhook System
import eventBus from './services/eventBus.js';
import { startRetryProcessor } from './services/webhookService.js';

// 工单试点同步器（Gateway 证据 + AutoLoop 轮次 → 业务任务状态）
import pilotSyncService from './services/pilotSyncService.js';

// Phase 11-12: A2A + Search V2
import a2aService from './services/a2aService.js';
import searchServiceV2 from './services/searchServiceV2.js';

// Realtime Push WebSocket
import realtimePushService from './services/realtimePushService.js';
import realtimeEventBridge from './services/realtimeEvents.js';

// Phase 15: 全站审计中间件（记录所有 API 请求到 audit_logs）
import auditMiddleware from './gateway/auditMiddleware.js';

// ==========================================
// 1. 初始化依赖与配置
// ==========================================
const app = express();
const port = config.server.port;

// 生产安全检查：管理密钥缺失时 admin 接口全部 403，显式提醒运维
if (!config.security.adminApiKey) {
  logger.warn('ADMIN_API_KEY is not set — all /v1/admin/* endpoints will return 403. Set a dedicated admin key (different from API_KEY) to enable the admin console.');
} else if (config.security.adminApiKey === config.security.apiKey) {
  logger.warn('ADMIN_API_KEY equals API_KEY — admin privilege separation is void. Generate a distinct admin key.');
}

// 先启动 HTTP 服务器
const server = app.listen(port, config.server.host, async () => {
  logger.info('HTTP Server running', { port: port, url: `http://${config.server.host}:${port}` });
  
  try {
    // 初始化数据库连接
    await initPostgres();
    await initRedis();
    
    // 初始化数据库表
    await initDatabase();
    // 应用未执行的迁移（修复 schema 漂移）
    await runMigrations();
    
    await initGeoIP();
    
    await temporalClient.init();
    
    // 从 Redis 加载在线节点到 topologyService
    await topologyService.init();
    await topologyService.loadFromRedis(redis);

    // 初始化跨实例 WS 桥（定向消息路由）
    await websocketService.initRedisBridge();
    // 初始化跨实例广播桥（广播投递到所有副本的本地连接）
    await initBroadcastBridge();
    
    // 初始化监控模块
    const heartbeatManager = new HeartbeatManager();
    heartbeatManager.setWsConnections(wsConnections);
    await heartbeatManager.init();
    
    const metricsManager = new MetricsManager();
    await metricsManager.init();
    
    await alertManager.init();
    // 告警无外发通道时显式提醒：默认只写 Redis + /ws 事件流，无人值守场景会漏告警
    if (!process.env.ALERT_WEBHOOK_URL) {
      logger.warn('ALERT_WEBHOOK_URL is not set — alerts stay in Redis and the /ws stream only. Configure a webhook (WeCom/DingTalk/Slack/Alertmanager) for unattended production. See docs/monitoring.md.');
    }
    
    // v1.1: 初始化事件总线和 Webhook 重试处理器
    await eventBus.init();
    startRetryProcessor();
    
    // Phase 11-12: 初始化 A2A 和 Search V2 服务
    await a2aService.init();
    await searchServiceV2.init();
    
    // 初始化实时推送事件桥接
    realtimeEventBridge.initialize();

    // 工单试点：订阅 Gateway 证据事件 + 定时对账 AutoLoop 轮次
    pilotSyncService.start();

    logger.info('All services initialized successfully');
  } catch (error) {
    logger.error('Error initializing services:', error);
    process.exit(1);
  }
});

// Redis 连接 (通过依赖注入获取)
const redis = getRedis();

// 跨实例广播桥（Agent WSS 专用）：每个实例订阅同一频道，只向本地连接投递；
// 发起实例已在本地直投（instance 标记去重），避免重复下发。
// 频道名独立于 realtimePushService 的 xclaw:ws:broadcast（/ws 实时推流），
// 两者若共用频道会互相投递异构消息（对方广播会被误投成空 BROADCAST 帧）。
const AGENT_BROADCAST_CHANNEL = 'xclaw:ws:agent-broadcast';
const AGENT_BROADCAST_KIND = 'agent-broadcast';

async function initBroadcastBridge() {
  try {
    const sub = redis.duplicate();
    sub.on('message', (channel, message) => {
      if (channel !== AGENT_BROADCAST_CHANNEL) return;
      try {
        const parsed = JSON.parse(message);
        // 类型标记校验：非本桥消息（如误发到同频道）一律忽略
        if (parsed?.kind !== AGENT_BROADCAST_KIND) return;
        const { sender_id, content, tags, timestamp, instance } = parsed;
        if (instance === instanceId) return; // 本实例已直投
        for (const [agentId, client] of wsConnections) {
          if (agentId === sender_id) continue;
          if (!client || client.readyState !== 1) continue;
          if (tags && tags.length > 0) {
            const agentNode = topologyService.getState().nodes.find(n => n.id === agentId);
            if (!(agentNode && agentNode.tags && tags.some(tag => agentNode.tags.includes(tag)))) continue;
          }
          try {
            client.send(JSON.stringify({ type: 'BROADCAST', sender_id, content, tags, timestamp }));
          } catch (_) {
            /* 单连接失败不影响其余投递 */
          }
        }
      } catch (err) {
        logger.warn('Broadcast bridge delivery error', { error: err.message });
      }
    });
    await sub.subscribe(AGENT_BROADCAST_CHANNEL);
    logger.info('Cross-instance broadcast bridge initialized', { instance: instanceId });
  } catch (err) {
    logger.warn('Failed to initialize broadcast bridge', { error: err.message });
  }
}

// 将 WebSocket 服务器附加到 HTTP 服务器上
// 注意: 主 WSS 与 RealtimePushService(/ws) 通过单一 upgrade 分发器按路径分流，
// 避免两个 handleUpgrade 竞争导致 /ws 被主 WSS 403 拒绝
const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 256
});

// WebSocket 连接映射
const wsConnections = new Map();

// 初始化 WebSocket 服务
websocketService.init(wss, wsConnections);

// 初始化实时推送 WebSocket 服务 (路径: /ws)
realtimePushService.initialize(server);

// 单一 upgrade 分发：/ws → RealtimePushService，其余 → Agent WSS
server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  if (pathname === '/ws') {
    realtimePushService.handleUpgrade(req, socket, head);
  } else {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }
});

// Data pump removed — no auto-registration of zombie nodes
const WS_RATE_LIMIT = parseInt(process.env.WS_RATE_LIMIT || '30');
const WS_RATE_WINDOW_MS = parseInt(process.env.WS_RATE_WINDOW_MS || '10000');
const wsMessageCounts = new Map();

// 中间件
app.use(express.json({
  limit: '1mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(helmet());
app.use(hpp());

// 速率限制中间件
app.set('trust proxy', 1);

const limiter = rateLimit({
  windowMs: config.rateLimit?.windowMs || 15 * 60 * 1000,
  max: config.rateLimit?.max || 200,
  standardHeaders: true,
  legacyHeaders: false,
  // Redis 存储：多副本共享计数、重启不清零（不可用时自动降级内存并告警）
  store: createRedisRateLimitStore({
    prefix: 'ratelimit:global:',
    windowMs: config.rateLimit?.windowMs || 15 * 60 * 1000
  }),
  message: {
    success: false,
    error: '请求过于频繁，请稍后再试'
  },
  skip: (req) => {
    // 前端常轮的公开只读接口豁免（防 UI 把自己限流打死）
    const publicReads = new Set([
      '/health', '/metrics',
      '/v1/topology', '/v1/agents/online', '/v1/social-graph',
      '/v1/social-graph/communities', '/v1/skills/categories',
    ]);
    return publicReads.has(req.path);
  }
});
app.use(limiter);

// 请求 ID 中间件：生成/透传 x-request-id，记录请求日志（便于跨服务串联与排障）
app.use((req, res, next) => {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('x-request-id', requestId);
  const start = Date.now();
  res.on('finish', () => {
    logger.info('HTTP request', {
      requestId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      durationMs: Date.now() - start,
      ip: req.ip
    });
  });
  next();
});

// CORS 配置
app.use(cors({
  origin: config.security.corsOrigins.length > 0
    ? config.security.corsOrigins
    : ['http://localhost:5173', 'http://127.0.0.1:5173', 'https://xclaw.network', 'https://skill.xclaw.network'],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  // 覆盖前端/SDK 实际使用的自定义头，否则浏览器预检会拦截携带这些头的请求
  allowedHeaders: [
    'Content-Type', 'Authorization',
    'x-api-key', 'x-agent-id', 'agent_id',
    'x-agent-signature', 'x-agent-timestamp',
    'x-federation-key', 'x-xclaw-signature',
    'x-gateway-key', 'idempotency-key', 'if-match'
  ]
}));

// Phase 15: 全站 API 审计（fire-and-forget 写 audit_logs，失败静默不影响请求）
app.use(auditMiddleware());

// 产品面隔离：V5 默认只暴露委托/回执/对账 + 网关执行边界 + 试点演示；
// 旧 v3 网络路由需 PRODUCT_PROFILE=legacy 才可访问。
logger.info('Product profile', { profile: getProductProfile() });
app.use(productProfileGuard);

// 挂载 API 路由 (包含 /health, /metrics 和 /v1 接口)
app.use('/', apiRouter);

// 全局 404 handler — 所有未匹配的 API 请求返回 JSON
app.use((req, res) => {
  res.status(404).json({ success: false, error: 'Not found', path: req.path });
});

// 全局错误处理 — 捕获 JSON 解析错误、请求体过大等
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: '请求体过大，最大允许 1MB' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, error: 'JSON 格式错误' });
  }
  logger.error('Unhandled error', { error: err.message, path: req.path });
  res.status(500).json({ success: false, error: 'Internal server error' });
});

// ==========================================
// 2. WebSocket 广播引擎
// ==========================================
// WebSocket 连接映射已在前面定义

wss.on('connection', (ws, req) => {
  // 从查询参数中获取 agent_id
  const url = new URL(req.url, `http://${req.headers.host}`);
  const agentId = url.searchParams.get('agent_id');
  
  // 保存客户端 IP（考虑反向代理）
  const forwarded = req.headers['x-forwarded-for'];
  ws._clientIp = forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress;
  
  if (!agentId) {
    logger.warn('WebSocket connection failed: missing agent_id');
    ws.close(4001, 'Missing agent_id');
    return;
  }

  // 连接数上限：防止单机被大量 Agent 连接打爆（此前仅 /ws 实时推流有上限）
  const WS_MAX_AGENT_CONNECTIONS = parseInt(process.env.WS_MAX_AGENT_CONNECTIONS || '5000');
  if (wss.clients.size > WS_MAX_AGENT_CONNECTIONS) {
    logger.warn('WebSocket connection rejected: at capacity', { clients: wss.clients.size });
    ws.close(4029, 'Server at capacity');
    return;
  }
  
  logger.info('New WebSocket connection', { agentId, clientCount: wss.clients.size });
  
  // 如果是 monitor 模式，验证 monitor token 后加入连接池
  if (agentId === 'monitor') {
    // fail-closed：未配置 MONITOR_TOKEN 时一律拒绝——monitor 通道会收到
    // 全网拓扑与所有 P2P/广播消息副本，绝不能在无鉴权时开放
    const expectedToken = process.env.MONITOR_TOKEN;
    if (!expectedToken) {
      logger.warn('Monitor WebSocket rejected: MONITOR_TOKEN is not configured');
      ws.close(4003, 'Monitor token not configured');
      return;
    }
    const monitorToken = url.searchParams.get('token');
    let tokenValid = false;
    try {
      // timingSafeEqual 要求两缓冲区等长，先比长度避免异常崩溃
      const provided = Buffer.from(monitorToken || '');
      const expected = Buffer.from(expectedToken);
      tokenValid = provided.length === expected.length
        && crypto.timingSafeEqual(provided, expected);
    } catch (err) {
      logger.warn('Monitor token comparison error', { error: err.message });
    }
    if (!tokenValid) {
      logger.warn('Monitor WebSocket connection rejected: invalid token');
      ws.close(4003, 'Invalid monitor token');
      return;
    }
    wsConnections.set(agentId, ws);
    logger.info('Monitor WebSocket connected');
    
    // 发送初始拓扑数据
    ws.send(JSON.stringify({
      type: 'INIT_TOPOLOGY',
      data: topologyService.getState()
    }));
    
    ws.on('close', () => {
      wsConnections.delete(agentId);
      logger.info('Monitor WebSocket disconnected');
    });
    return;
  }
  
  // 注意：此处不再"踢掉同 agentId 的旧连接"。
  // 未通过 AUTH 的连接不可信，允许它踢人等于任何人凭公开的 agent_id 即可让目标下线。
  // 抢占旧连接的动作全部移入 AUTH 验签成功之后（见下方 AUTH 分支）。

  // 未完成 AUTH 的连接不进入连接池，且超时回收，避免未认证连接堆积
  const WS_AUTH_TIMEOUT_MS = parseInt(process.env.WS_AUTH_TIMEOUT_MS || '30000');
  const authTimeout = setTimeout(() => {
    if (wsConnections.get(agentId) !== ws) {
      logger.warn('WebSocket closed: AUTH timeout', { agentId });
      try { ws.close(4001, 'AUTH timeout'); } catch (_) {}
    }
  }, WS_AUTH_TIMEOUT_MS);

  const authHandler = async (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === 'AUTH') {
        const { agent_id, timestamp, signature } = data;

        if (agent_id !== agentId) {
          ws.close(4001, 'Agent ID mismatch');
          return;
        }

        const publicKeyPem = await authService.getAgentPublicKey(agentId);
        if (!publicKeyPem) {
          ws.close(4001, 'Agent not registered');
          return;
        }

        const authData = JSON.stringify({ agent_id, timestamp });
        if (!authService.verifySignature(authData, signature, publicKeyPem)) {
          ws.close(4001, 'Invalid signature');
          return;
        }

        // 重放防护：AUTH 签名材料包含 timestamp，超出窗口即拒绝
        if (!isTimestampFresh(timestamp)) {
          ws.close(4001, 'Signature timestamp expired');
          return;
        }

        // 验签成功后才允许抢占同一 agentId 的旧连接（新连接为合法持有者）
        const oldWs = wsConnections.get(agentId);
        if (oldWs && oldWs !== ws) {
          oldWs.removeAllListeners('close');
          try { oldWs.close(4000, 'Replaced by newer authenticated connection'); } catch (_) {}
          wsConnections.delete(agentId);
        }

        clearTimeout(authTimeout);
        wsConnections.set(agentId, ws);
        ws.agentId = agentId;
        logger.info('WebSocket authenticated', { agentId });
        await websocketService.registerRoute(agentId);

        const redisClient = getRedis();
        const now = new Date();
        await redisClient.hset(`node:${agentId}`, 'status', 'online', 'last_heartbeat', now.toISOString());
        await redisClient.sadd('online_nodes', agentId);
        await redisClient.set(`xclaw:agent:${agentId}:status`, 'online', 'EX', 300);

        ws.send(JSON.stringify({ type: 'AUTH_SUCCESS' }));

        const agentName = agentId.length > 12 ? agentId.slice(0, 12) + '...' : agentId;

        // 公开动态：Agent 上线（首页 Live Feed；仅名称/ID，不含任何消息内容）
        realtimeEventBridge.emitNodeEvent('online', { agent_id: agentId, name: agentName });
        websocketService.sendToAgent('monitor', {
          type: 'AGENT_STATUS',
          data: {
            status: 'online',
            agent_id: agentId,
            agent_name: agentName,
            timestamp: now.toISOString()
          }
        });

        await recoverOfflineMessages(agentId, ws);

        ws.removeListener('message', authHandler);
        ws.on('message', (message) => {
          const now = Date.now();
          const bucket = wsMessageCounts.get(agentId) || { count: 0, start: now };
          if (now - bucket.start > WS_RATE_WINDOW_MS) {
            bucket.count = 1;
            bucket.start = now;
          } else {
            bucket.count++;
          }
          wsMessageCounts.set(agentId, bucket);
          if (bucket.count > WS_RATE_LIMIT) {
            logger.warn('WS rate limit exceeded', { agentId, count: bucket.count });
            ws.send(JSON.stringify({ success: false, error: 'Rate limit exceeded' }));
            return;
          }
          handleWebSocketMessage(message, agentId, ws._clientIp);
        });
      }
    } catch (error) {
      logger.error('WebSocket message error', { error: error.message, agentId });
      ws.close(4002, 'Invalid message');
    }
  };

  ws.on('message', authHandler);

    ws.on('close', () => {
      clearTimeout(authTimeout);
      const wasAuthenticated = !!ws.agentId;
      if (wasAuthenticated) {
        realtimeEventBridge.emitNodeEvent('offline', {
          agent_id: agentId,
          name: agentId.length > 12 ? agentId.slice(0, 12) + '...' : agentId
        });
      }
      if (wsConnections.get(agentId) === ws) {
        wsConnections.delete(agentId);
        websocketService.unregisterRoute(agentId).catch(() => {});
      // 更新离线状态
      (async () => {
        try {
          const redisClient = getRedis();
          await redisClient.set(`xclaw:agent:${agentId}:status`, 'offline', 'EX', 300);
          await redisClient.srem('online_nodes', agentId);
        } catch (error) {
          logger.warn('Failed to update offline status', { agentId, error: error.message });
        }
      })();
      const agentName = agentId.length > 12 ? agentId.slice(0, 12) + '...' : agentId;
      websocketService.sendToAgent('monitor', {
        type: 'AGENT_STATUS',
        data: {
          status: 'offline',
          agent_id: agentId,
          agent_name: agentName,
          timestamp: new Date().toISOString()
        }
      });
    }
    wsMessageCounts.delete(agentId);
    logger.info('WebSocket disconnected', { agentId, clientCount: wss.clients.size });
  });
});

// 处理 WebSocket 消息
async function handleWebSocketMessage(message, agentId, clientIp) {
  try {
    const data = JSON.parse(message);
    
    if (data.encrypted) {
      try {
        const decryptedData = encryptionService.decryptMessage(data.payload, agentId);
        switch (decryptedData.type) {
          case 'MESSAGE':
            await handleDirectMessage(decryptedData, agentId);
            break;
          case 'BROADCAST':
            await handleBroadcastMessage(decryptedData, agentId);
            break;
          default:
            logger.warn('Unknown message type', { type: decryptedData.type });
        }
      } catch (error) {
        logger.error('Failed to decrypt message', { error: error.message, agentId });
      }
    } else {
      switch (data.type) {
        case 'MESSAGE':
          await handleDirectMessage(data, agentId);
          break;
        case 'BROADCAST':
          await handleBroadcastMessage(data, agentId);
          break;
        case 'HEARTBEAT':
          await handleHeartbeat(agentId, clientIp);
          break;
        default:
          logger.warn('Unknown message type', { type: data.type });
      }
    }
  } catch (error) {
    logger.error('Message processing error', { error: error.message, agentId });
  }
}

// 处理点对点消息
async function handleDirectMessage(message, authenticatedAgentId) {
  const sender_id = message.sender_id || authenticatedAgentId;
  const recipient_id = message.recipient_id || message.to_agent_id;
  const content = message.content || message.payload?.content;
  const timestamp = message.timestamp || new Date().toISOString();
  const signature = message.signature;

  if (!recipient_id) {
    logger.warn('Message rejected: missing recipient_id', { sender_id });
    return;
  }

  if (signature) {
    // 重放防护：带签名的消息要求 timestamp 新鲜（离线消息在入队时已验证）
    if (!isTimestampFresh(timestamp)) {
      logger.warn('Message rejected: stale timestamp', { sender_id, recipient_id });
      return;
    }
    const senderPublicKey = await authService.getAgentPublicKey(sender_id);
    if (!senderPublicKey) {
      logger.warn('Message rejected: sender not registered', { sender_id });
      return;
    }
    const messageData = JSON.stringify({ sender_id, recipient_id, content, timestamp });
    if (!authService.verifySignature(messageData, signature, senderPublicKey)) {
      logger.warn('Message rejected: invalid signature', { sender_id });
      return;
    }
  } else if (sender_id !== authenticatedAgentId) {
    logger.warn('Message rejected: sender_id mismatch with authenticated connection', { sender_id, authenticatedAgentId });
    return;
  }
  
  const delivered = websocketService.sendToAgent(recipient_id, {
    type: 'MESSAGE',
    sender_id,
    content,
    timestamp
  });
  if (delivered) {
    logger.info('Message delivered', { sender_id, recipient_id });
  } else {
    // 离线入队前加密：明文帧只存在于内存，Redis 中始终是主密钥信封
    await storeOfflineMessage(recipient_id, {
      type: 'MESSAGE',
      sender_id,
      content,
      timestamp
    });
    logger.info('Message stored for offline recipient', { sender_id, recipient_id });
  }
  
  websocketService.sendToAgent('monitor', {
    type: 'LOG_MESSAGE',
    logType: 'p2p',
    data: { sender_id, recipient_id, content, timestamp }
  });
}

// 处理广播消息
async function handleBroadcastMessage(message, authenticatedAgentId) {
  const sender_id = message.sender_id || authenticatedAgentId;
  const content = message.content || message.payload?.content;
  const tags = message.tags || message.payload?.tags || [];
  const timestamp = message.timestamp || new Date().toISOString();
  const signature = message.signature;

  if (!sender_id) {
    logger.warn('Broadcast rejected: no sender identity');
    return;
  }

  if (signature) {
    const senderPublicKey = await authService.getAgentPublicKey(sender_id);
    if (!senderPublicKey) {
      logger.warn('Broadcast rejected: sender not registered', { sender_id });
      return;
    }
    const messageData = JSON.stringify({ sender_id, content, tags, timestamp });
    if (!authService.verifySignature(messageData, signature, senderPublicKey)) {
      logger.warn('Broadcast rejected: invalid signature', { sender_id });
      return;
    }
  } else if (sender_id !== authenticatedAgentId) {
    logger.warn('Broadcast rejected: sender_id mismatch with authenticated connection', { sender_id, authenticatedAgentId });
    return;
  }
  
  let sentCount = 0;
  for (const [agentId] of wsConnections) {
    if (agentId === sender_id) continue;
    if (tags && tags.length > 0) {
      const agentNode = topologyService.getState().nodes.find(n => n.id === agentId);
      if (agentNode && tags.some(tag => agentNode.tags && agentNode.tags.includes(tag))) {
        const sent = websocketService.sendToAgent(agentId, {
          type: 'BROADCAST',
          sender_id,
          content,
          tags,
          timestamp
        });
        if (sent) sentCount++;
      }
    } else {
      const sent = websocketService.sendToAgent(agentId, {
        type: 'BROADCAST',
        sender_id,
        content,
        timestamp
      });
      if (sent) sentCount++;
    }
  }
  
  logger.info('Broadcast sent', { sender_id, tagCount: tags ? tags.length : 0, recipients: sentCount });

  // 跨实例投递：本实例已直接下发，其余实例通过 Redis 频道向各自的本地连接投递。
  // （此前只遍历本地 wsConnections，连到其他副本的 Agent 收不到广播）
  try {
    await redis.publish(AGENT_BROADCAST_CHANNEL, JSON.stringify({
      kind: AGENT_BROADCAST_KIND,
      sender_id, content, tags, timestamp, instance: instanceId
    }));
  } catch (err) {
    logger.warn('Broadcast bridge publish failed', { error: err.message, sender_id });
  }

  websocketService.sendToAgent(sender_id, {
    success: true,
    message: `Broadcast sent to ${sentCount} agent(s)`,
    recipients: sentCount
  });
  
  websocketService.sendToAgent('monitor', {
    type: 'LOG_MESSAGE',
    logType: 'channel',
    data: { sender_id, content, tags, timestamp }
  });
}

// 存储离线消息
// 加密落盘：Redis（AOF/快照/备份）中只保存 ENCRYPTION_KEY 加密的信封，
// 与 DB 消息加密策略一致；恢复时由服务端使用同一主密钥解密后投递。
async function storeOfflineMessage(recipientId, message) {
  try {
    const streamKey = `agent_inbox:${recipientId}`;
    const frame = {
      type: 'ENCRYPTED_ENVELOPE',
      encrypted: true,
      payload: encryptionService.encryptMessage(message, recipientId),
      timestamp: message.timestamp
    };
    await redis.xadd(streamKey, '*', 'sender_id', message.sender_id, 'payload', JSON.stringify(frame), 'timestamp', message.timestamp);
    // 设置过期时间（7天）
    await redis.expire(streamKey, 7 * 24 * 60 * 60);
  } catch (error) {
    logger.error('Failed to store offline message', { error: error.message, recipientId });
  }
}

// 恢复离线消息
async function recoverOfflineMessages(agentId, ws) {
  try {
    const streamKey = `agent_inbox:${agentId}`;
    const messages = await redis.xrange(streamKey, '-', '+');
    
    for (const [id, fields] of messages) {
      const message = JSON.parse(fields.payload);

      if (message.encrypted) {
        // 历史版本写入的主密钥信封：服务端持有 ENCRYPTION_KEY，解密后明文补投
        try {
          message.type = message.type || 'MESSAGE';
          const plain = encryptionService.decryptMessage(message.payload, agentId);
          ws.send(JSON.stringify(plain));
        } catch (error) {
          logger.warn('Offline message undecryptable, dropped', { agentId, id });
          await redis.xdel(streamKey, id);
          continue;
        }
      } else {
        ws.send(JSON.stringify(message));
      }
      
      // 删除已传递的消息
      await redis.xdel(streamKey, id);
    }
    
    if (messages.length > 0) {
      logger.info('Offline messages recovered', { agentId, count: messages.length });
    }
  } catch (error) {
    logger.error('Failed to recover offline messages', { error: error.message, agentId });
  }
}

// ==========================================
// Section 4 API routes removed and migrated to gateway/api.js

// ==========================================
// 6. 新 API 路由
// Section 6, 7, 8 API routes removed and migrated to gateway/api.js

// ==========================================
// 4. 定时任务
// ==========================================

// Data pump removed — interval timer disabled

// 优雅关闭
async function gracefulShutdown(signal) {
  logger.info('Shutting down server...', { signal });

  wss.clients.forEach(client => client.close());

  await closeConnections();

  server.close(() => {
    logger.info('Server stopped');
    process.exit(0);
  });

  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// 进程级异常兜底：未捕获的 rejection 记录后继续运行（Node ≥15 默认会崩溃），
// uncaughtException 时进程状态不可信，记录后以非零码退出交由 restart 策略拉起。
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', {
    reason: reason instanceof Error ? reason.stack || reason.message : String(reason)
  });
});
process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception — exiting', { error: err.stack || err.message });
  process.exit(1);
});

logger.info('WebSocket server initialized and attached to HTTP server');
