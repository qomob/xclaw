#!/usr/bin/env node
// 启动连接器一致性测试用的模拟客户系统
// 用法：node scripts/delegation/mock-connector.mjs [port]
import { createMockConnectorServer } from '../../backend/domains/connectors/mockTicketSystem.js';

const port = Number(process.argv[2] || process.env.MOCK_CONNECTOR_PORT || 8093);
const mock = await createMockConnectorServer().listen(port);
console.log(JSON.stringify({ listening: true, url: mock.url, port }));
