#!/usr/bin/env node

/**
 * 数据库备份脚本
 * 用于定期备份 PostgreSQL 数据库
 *
 * 016 阶段三加固：
 *   1) 备份前校验 pg_dump 主版本与服务端主版本兼容，不兼容直接失败并给出明确提示。
 *      pg_dump 只在「客户端主版本 >= 服务端主版本」时可工作；反向会直接报
 *      "aborting because of server version mismatch"，且会留下 0 字节文件——
 *      若只看"文件是否存在"会误判备份成功。
 *   2) 失败时删除半成品文件，绝不在磁盘上留下看似成功的空备份。
 *   3) 写一份 result 摘要到 BACKUP_DIR/last-backup.json，供健康检查与告警读取
 *      （备份"有没有真的成功"必须可被外部观测，而不是只写日志）。
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../');

// 加载环境变量
dotenv.config({ path: path.join(projectRoot, '.env') });

// 数据库连接信息
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('❌ 未找到 DATABASE_URL 环境变量');
  process.exit(1);
}

// 解析数据库连接信息
const url = new URL(databaseUrl);
const dbName = url.pathname.slice(1);
const user = url.username;
const password = url.password;
const host = url.hostname;
const port = url.port || 5432;

// 备份目录（相对脚本位置，避免依赖运行目录；容器内通过 BACKUP_DIR 注入）
const backupDir = process.env.BACKUP_DIR || path.join(projectRoot, 'database/backups');
if (!fs.existsSync(backupDir)) {
  fs.mkdirSync(backupDir, { recursive: true });
}

const RESULT_FILE = path.join(backupDir, 'last-backup.json');

function writeResult(payload) {
  const body = { ...payload, at: new Date().toISOString() };
  try {
    fs.writeFileSync(RESULT_FILE, `${JSON.stringify(body, null, 2)}\n`);
  } catch (error) {
    console.error(`⚠️  无法写入备份结果摘要: ${error.message}`);
  }
  return body;
}

// 取主版本号（"15.19 (Debian ...)" -> 15）
function majorOf(versionText) {
  const match = /(\d+)/.exec(String(versionText || ''));
  return match ? Number(match[1]) : null;
}

// 备份文件名
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupFileName = `${dbName}_${timestamp}.sql`;
const backupPath = path.join(backupDir, backupFileName);

process.env.PGPASSWORD = password;

console.log(`📦 开始备份数据库 ${dbName}...`);

try {
  // 1) 版本兼容性前置校验（避免产出 0 字节"成功"备份）
  const clientVersionText = execFileSync('pg_dump', ['--version'], { encoding: 'utf8' });
  const clientMajor = majorOf(clientVersionText);

  let serverVersionText = '';
  try {
    serverVersionText = execFileSync(
      'psql',
      ['-h', host, '-p', port, '-U', user, '-d', dbName, '-Atc', 'SHOW server_version;'],
      { encoding: 'utf8' }
    ).trim();
  } catch (probeError) {
    // psql 可能缺失或不可达；此处不致命，后续 pg_dump 会给出真实错误
    console.warn(`⚠️  无法探测服务端版本（${probeError.message}），继续备份`);
  }
  const serverMajor = majorOf(serverVersionText);

  if (clientMajor && serverMajor && clientMajor < serverMajor) {
    const message =
      `pg_dump 主版本 ${clientMajor} 低于服务端主版本 ${serverMajor}，pg_dump 会拒绝工作。` +
      `请把镜像内的 postgresql-client 升到 >= ${serverMajor}，` +
      `或把 db 固定到与客户端匹配的主版本（见 docker-compose.override.yml）。`;
    console.error(`❌ 备份前置校验失败: ${message}`);
    writeResult({ ok: false, stage: 'version_check', clientMajor, serverMajor, error: message });
    process.exit(1);
  }

  // 2) 执行 pg_dump。用 execFileSync + 参数数组，避免连接串里的特殊字符被 shell 解释。
  execFileSync(
    'pg_dump',
    ['-h', host, '-p', port, '-U', user, '-d', dbName, '-F', 'c', '-f', backupPath],
    { stdio: 'inherit' }
  );

  // 3) 校验产物：0 字节或缺失都视为失败（历史故障正是留下 0 字节文件）
  const stats = fs.existsSync(backupPath) ? fs.statSync(backupPath) : null;
  if (!stats || stats.size === 0) {
    const message = `pg_dump 退出码为 0 但产物不可用（${backupPath}，size=${stats?.size ?? 'missing'}）`;
    console.error(`❌ 备份失败: ${message}`);
    try { fs.unlinkSync(backupPath); } catch (_) {}
    writeResult({ ok: false, stage: 'dump_verify', error: message, clientMajor, serverMajor });
    process.exit(1);
  }

  console.log(`✅ 数据库备份成功: ${backupPath} (${(stats.size / 1024 / 1024).toFixed(2)} MB)`);
  writeResult({
    ok: true,
    stage: 'completed',
    file: path.basename(backupPath),
    bytes: stats.size,
    clientMajor,
    serverMajor,
  });

  // 清理旧备份（保留最近 7 天的备份）
  cleanupOldBackups(backupDir, 7);
} catch (error) {
  // 任何失败都清理半成品，避免 0 字节文件被当作有效备份
  try { if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath); } catch (_) {}
  console.error('❌ 数据库备份失败:', error.message);
  writeResult({ ok: false, stage: 'dump', error: error.message });
  process.exit(1);
} finally {
  // 清除 PGPASSWORD 环境变量
  delete process.env.PGPASSWORD;
}

/**
 * 清理旧备份
 * @param {string} backupDir - 备份目录
 * @param {number} daysToKeep - 保留天数
 */
function cleanupOldBackups(backupDir, daysToKeep) {
  const files = fs.readdirSync(backupDir);
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);

  let deletedCount = 0;

  files.forEach((file) => {
    // 不要动结果摘要文件
    if (file === path.basename(RESULT_FILE)) return;
    const filePath = path.join(backupDir, file);
    const stats = fs.statSync(filePath);

    if (stats.isFile() && stats.mtime < cutoffDate) {
      fs.unlinkSync(filePath);
      deletedCount++;
    }
  });

  if (deletedCount > 0) {
    console.log(`🗑️  清理了 ${deletedCount} 个旧备份文件`);
  }
}
