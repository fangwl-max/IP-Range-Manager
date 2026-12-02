import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import dns from 'node:dns/promises'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import nodemailer from 'nodemailer'
import { Client as SSHClient } from 'ssh2'

const _require = createRequire(import.meta.url)

const execFileAsync = promisify(execFile)

// 获取当前文件的目录路径（ES模块中替代__dirname）
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// 数据文件路径：项目根目录下的 ip-data.json
const dataFilePath = path.resolve(__dirname, 'ip-data.json');
// 用户文件路径
const usersFilePath = path.resolve(__dirname, 'users.json');
// ASN 备用组数据文件路径
const asnStandbyFilePath = path.resolve(__dirname, 'asn-standby-groups.json');
// ZEN 宣告配置文件路径
const zenConfigFilePath = path.resolve(__dirname, 'zen-config.json');
// CDS-Auto-Announce 配置文件路径
const cdsConfigFilePath = path.resolve(__dirname, 'cds-config.json');
// 操作审计日志文件路径（NDJSON，追加写入）
const auditLogPath = path.resolve(__dirname, 'audit.log');
// 平台设置文件路径
const platformSettingsPath = path.resolve(__dirname, 'platform-settings.json');
// token 存储 — 持久化到文件，服务重启后保留登录状态
const authSessionsPath = path.resolve(__dirname, '.auth-sessions.json');
const TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 天过期
interface TokenEntry { userId: string; username: string; role: string; createdAt: number }
const tokenStore = new Map<string, TokenEntry>();
(() => {
  try {
    if (fs.existsSync(authSessionsPath)) {
      const entries: [string, TokenEntry][] = JSON.parse(fs.readFileSync(authSessionsPath, 'utf-8'));
      const now = Date.now();
      for (const [k, v] of entries) {
        if (now - (v.createdAt || 0) < TOKEN_MAX_AGE_MS) tokenStore.set(k, v);
      }
    }
  } catch { /* ignore */ }
})();
function persistTokenStore() {
  try { fs.writeFileSync(authSessionsPath, JSON.stringify([...tokenStore.entries()]), 'utf-8'); } catch { /* ignore */ }
}

// 角色默认权限（与 src/lib/permissions.ts 保持一致）
const BACKEND_ROLE_DEFAULTS: Record<string, string[]> = {
  editor: [
    'ip-management', 'ip-management.edit', 'ip-management.delete', 'ip-management.import', 'ip-management.export',
    'irr-detection', 'pre-purchase-check',
    'cost-analysis-main', 'cost-analysis-ipxo', 'ip-segment-stats',
    'config-project-groups', 'config-project-groups.edit',
    'config-suppliers', 'config-suppliers.edit',
    'config-usage-areas', 'config-usage-areas.edit',
    'asn-management', 'asn-management.edit',
    'asn-standby-a', 'asn-standby-a.edit',
    'asn-standby-b', 'asn-standby-b.edit',
    'notify-config', 'notify-config.edit',
    'announce-zen', 'announce-zen.announce', 'announce-zen.withdraw',
    'announce-capital-online', 'announce-capital-online.announce', 'announce-capital-online.withdraw',
    'gmail-filter-setup', 'gmail-filter-setup.edit',
  ],
  viewer: [
    'ip-management', 'irr-detection',
    'cost-analysis-main', 'cost-analysis-ipxo', 'ip-segment-stats',
  ],
};

/** 检查 token 对应的用户是否拥有指定权限 key（每次从 users.json 读最新 permissions，权限修改即时生效） */
function userHasPermission(tokenVal: string, permKey: string): boolean {
  const session = tokenStore.get(tokenVal);
  if (!session) return false;
  if (session.role === 'admin') return true;
  try {
    const users = loadUsers();
    const user = users.find((u: any) => u.id === session.userId);
    if (!user) return false;
    if (user.role === 'admin') return true;
    if (Array.isArray(user.permissions)) return user.permissions.includes(permKey);
    return (BACKEND_ROLE_DEFAULTS[user.role] ?? []).includes(permKey);
  } catch {
    return false;
  }
}

// CDS 内部 token（主系统与 Flask 子进程共享，用于跳过 Flask 自身认证）
// 持久化到文件，确保 Vite 重启后 token 不变，Flask 子进程无需重启
const cdsTokenPath = path.resolve(__dirname, '.cds-token');
const CDS_INTERNAL_TOKEN = (() => {
  try {
    if (fs.existsSync(cdsTokenPath)) {
      const t = fs.readFileSync(cdsTokenPath, 'utf-8').trim();
      if (t.length === 64) return t; // 32 bytes hex
    }
  } catch { /* ignore */ }
  const t = crypto.randomBytes(32).toString('hex');
  try { fs.writeFileSync(cdsTokenPath, t, 'utf-8'); } catch { /* ignore */ }
  return t;
})();

/** 读取 cds-config.json */
function loadCdsConfig(): any {
  try {
    if (fs.existsSync(cdsConfigFilePath)) {
      return JSON.parse(fs.readFileSync(cdsConfigFilePath, 'utf-8'));
    }
  } catch { /* ignore */ }
  return null;
}

/** CDS Flask 子进程管理 */
let cdsProcess: ReturnType<typeof import('child_process').spawn> | null = null;

function startCdsFlask() {
  const cfg = loadCdsConfig();
  if (!cfg?.enabled) return; // 未配置或未启用则跳过

  const cdsDir = path.resolve(__dirname, 'CDS-Auto-Announce');
  const configPath = cfg.configPath || path.join(cdsDir, 'config.yaml');

  // 优先用虚拟环境的 python
  const pythonCandidates = process.platform === 'win32'
    ? [
        path.join(cdsDir, '.venv', 'Scripts', 'python.exe'),
        'python',
      ]
    : [
        path.join(cdsDir, '.venv', 'bin', 'python3'),
        path.join(cdsDir, '.venv', 'bin', 'python'),
        'python3',
        'python',
      ];
  const pythonExe = pythonCandidates.find(p => {
    try { return p.includes(path.sep) ? fs.existsSync(p) : true; } catch { return false; }
  }) || 'python';

  const port = cfg.port || 9010;

  console.log(`[CDS] 启动首都在线宣告服务 python=${pythonExe} port=${port}`);

  cdsProcess = spawn(
    pythonExe,
    ['web_app.py', '--config', configPath, '--port', String(port), '--host', '127.0.0.1', '--no-reload'],
    {
      cwd: cdsDir,
      env: {
        ...process.env,
        CDS_INTERNAL_TOKEN,
        IP_ANNOUNCE_CONFIG: configPath,
        IP_ANNOUNCE_PORT: String(port),
        IP_ANNOUNCE_HOST: '127.0.0.1',
        IP_ANNOUNCE_NO_RELOAD: '1',  // 禁用 Flask debug reloader，防止 fork 继承 Vite socket
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,  // Linux 上 detached=true 防止子进程继承父进程 socket/fd
    }
  );

  cdsProcess.stdout?.on('data', (d: Buffer) => console.log('[CDS]', d.toString().trimEnd()));
  cdsProcess.stderr?.on('data', (d: Buffer) => console.error('[CDS ERR]', d.toString().trimEnd()));
  cdsProcess.on('exit', (code: number) => {
    console.log(`[CDS] Flask 进程退出 code=${code}`);
    cdsProcess = null;
  });

  process.on('exit', () => { try { cdsProcess?.kill(); } catch {} });
  process.on('SIGINT', () => { try { cdsProcess?.kill(); } catch {} process.exit(); });
  process.on('SIGTERM', () => { try { cdsProcess?.kill(); } catch {} process.exit(); });
}

function hashPassword(password: string): string {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function logAudit(req: any, userId: string, username: string, role: string, action: string, resource: string, details?: Record<string, any>): void {
  try {
    const entry = JSON.stringify({
      timestamp: new Date().toISOString(),
      userId, username, role, action, resource,
      ip: (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || (req as any).socket?.remoteAddress || '',
      ...(details ? { details } : {}),
    });
    fs.appendFileSync(auditLogPath, entry + '\n');
  } catch { /* 日志写入失败不影响主流程 */ }
}

function getTokenSession(req: any): { userId: string; username: string; role: string } | null {
  const authHeader = (req.headers?.authorization || '') as string;
  const token = authHeader.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const entry = tokenStore.get(token);
  if (!entry) return null;
  if (Date.now() - (entry.createdAt || 0) >= TOKEN_MAX_AGE_MS) {
    tokenStore.delete(token);
    persistTokenStore();
    return null;
  }
  return entry;
}

function readRequestBody(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: any) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function loadUsers(): any[] {
  try {
    if (fs.existsSync(usersFilePath)) {
      const data = JSON.parse(fs.readFileSync(usersFilePath, 'utf-8'));
      return Array.isArray(data.users) ? data.users : [];
    }
  } catch (e) {
    console.error('Load users error:', e);
  }
  return [];
}

function saveUsers(users: any[]): void {
  fs.writeFileSync(usersFilePath, JSON.stringify({ users, updatedAt: new Date().toISOString() }, null, 2), 'utf-8');
}

function loadPlatformSettings(): Record<string, any> {
  try {
    if (fs.existsSync(platformSettingsPath)) {
      return JSON.parse(fs.readFileSync(platformSettingsPath, 'utf-8'));
    }
  } catch {}
  return { restrict_ip_access: false };
}

function savePlatformSettings(settings: Record<string, any>): void {
  fs.writeFileSync(platformSettingsPath, JSON.stringify(settings, null, 2), 'utf-8');
}

function initDefaultUserIfNeeded(): void {
  const users = loadUsers();
  if (users.length === 0) {
    const defaultUser = {
      id: 'admin-' + Date.now(),
      username: 'admin',
      passwordHash: hashPassword('admin123'),
      displayName: '管理员',
      role: 'admin',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveUsers([defaultUser]);
    console.log('[Auth] 已创建默认管理员账户: admin / admin123');
  }
}

// IRR 数据库配置
const IRR_SERVERS: Record<string, string> = {
  ripe: 'whois.ripe.net',
  radb: 'whois.radb.net',
  arin: 'whois.arin.net',
  apnic: 'whois.apnic.net',
  lacnic: 'whois.lacnic.net',
  afrinic: 'whois.afrinic.net',
  nttcom: 'whois.gin.ntt.net',
  level3: 'rr.level3.net',
  altdb: 'whois.altdb.net',
};

// IRR 数据库覆盖范围
const IRR_SCOPES: Record<string, string> = {
  ripe: '欧洲、中东、中亚',
  radb: '全球通用',
  arin: '北美',
  apnic: '亚太',
  lacnic: '拉丁美洲',
  afrinic: '非洲',
  nttcom: 'NTT 客户',
  level3: 'Level3 客户',
  altdb: '其他',
};

// RPKI API URL
const RPKI_API_URL = 'https://stat.ripe.net/data/rpki-validation/data.json';

// Whois 查询函数
function whoisQuery(query: string, server: string = 'whois.radb.net', timeout: number = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const host = IRR_SERVERS[server] || server;
    const socket = new net.Socket();
    let response = '';
    let timer: NodeJS.Timeout;

    socket.setTimeout(timeout);
    socket.on('timeout', () => {
      socket.destroy();
      resolve(`错误: 连接超时 (${host})`);
    });

    socket.on('error', (err) => {
      resolve(`错误: 连接失败 - ${err.message}`);
    });

    socket.on('data', (data) => {
      response += data.toString('utf-8');
    });

    socket.on('close', () => {
      if (timer) clearTimeout(timer);
      resolve(response || '无响应');
    });

    socket.connect(43, host, () => {
      socket.write(query + '\r\n', 'utf-8');
    });
  });
}

// 标准化 AS 号
function normalizeAS(input: string): string {
  const s = input.trim().toUpperCase();
  if (s.match(/^\d+$/)) {
    return `AS${s}`;
  }
  if (s.startsWith('AS')) {
    return s;
  }
  return input.trim();
}

// 解析路由对象
function parseRouteObjects(raw: string): Array<{ route: string; origin: string | null }> {
  const objects: Array<{ route: string; origin: string | null }> = [];
  let current: { route: string; origin: string | null } | null = null;

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('%') || trimmed.startsWith('#')) {
      if (current) {
        objects.push(current);
        current = null;
      }
      continue;
    }

    const match = trimmed.match(/^(\w[\w-]*):\s*(.+)$/);
    if (match) {
      const key = match[1].toLowerCase();
      const val = match[2].trim();
      if (key === 'route' || key === 'route6') {
        if (current) objects.push(current);
        current = { route: val, origin: null };
      } else if (key === 'origin' && current) {
        current.origin = val.toUpperCase().replace(/\s+/g, '');
      }
    }
  }
  if (current) objects.push(current);
  return objects;
}

// RPKI 验证
async function verifyRPKI(prefix: string, asn: string, timeout: number = 8000): Promise<any> {
  const asNum = asn.replace(/\D/g, '');
  const prefixClean = prefix.trim();
  if (!asNum || !prefixClean) {
    return { ok: false, status: 'error', error: '缺少 AS 或 prefix' };
  }

  try {
    const params = new URLSearchParams({ resource: `AS${asNum}`, prefix: prefixClean });
    const url = `${RPKI_API_URL}?${params}`;
    const urlObj = new URL(url);
    
    // 根据协议选择使用 http 或 https
    const httpModule = urlObj.protocol === 'https:' ? https : http;
    
    return new Promise((resolve) => {
      const req = httpModule.get(url, { timeout }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk.toString(); });
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            if (json.status !== 'ok') {
              resolve({ ok: false, status: 'error', error: json.message || 'API 错误' });
              return;
            }
            const inner = json.data || {};
            const status = inner.status || 'unknown';
            resolve({
              ok: status === 'valid',
              status,
              prefix: prefixClean,
              asn: `AS${asNum}`,
              validating_roas: inner.validating_roas || [],
              description: inner.description || '',
            });
          } catch (e) {
            resolve({ ok: false, status: 'error', error: String(e) });
          }
        });
      });
      req.on('error', (err) => {
        resolve({ ok: false, status: 'error', error: err.message });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 'error', error: '请求超时' });
      });
    });
  } catch (e) {
    return { ok: false, status: 'error', error: String(e) };
  }
}

// ===================== IPXO API 配置存储 =====================
const ipxoConfigPath = path.resolve(__dirname, 'ipxo-config.json');
/** IPXO 账单数据缓存文件路径 */
const ipxoCachePath = path.resolve(__dirname, 'ipxo-cache.json');
/** 邮件通知配置文件路径 */
const notifyConfigPath = path.resolve(__dirname, 'notify-config.json');
/** 近期续费页独立状态文件（续费状态+备注，不同步到IP段管理） */
const upcomingStatusPath = path.resolve(__dirname, 'ipxo-upcoming-status.json');
/** SSH 远程服务器配置文件（traceroute 检测节点） */
const sshServersPath = path.resolve(__dirname, 'ssh-servers.json');
/** 远程数据同步服务器配置文件（与 traceroute 节点相互独立） */
const syncServersPath = path.resolve(__dirname, 'sync-servers.json');

// ===================== AB 段标记数据 =====================
const abTagsFilePath = path.resolve(__dirname, 'ab-tags.json');

interface AbTagEntry { region: string; available: boolean; note?: string }
interface AbTagRecord { id: string; abSegKey: string; tags: AbTagEntry[]; createdAt: string; updatedAt: string }
interface AbTagsData { records: AbTagRecord[]; customRegions: string[]; updatedAt: string }

function loadAbTags(): AbTagsData {
  try {
    if (fs.existsSync(abTagsFilePath)) {
      const raw = fs.readFileSync(abTagsFilePath, 'utf-8').trim();
      if (raw) {
        const data = JSON.parse(raw);
        return { records: data.records || [], customRegions: data.customRegions || [], updatedAt: data.updatedAt || '' };
      }
    }
  } catch (e) { console.error('[AB-Tags] Load error:', e); }
  return { records: [], customRegions: [], updatedAt: '' };
}

function saveAbTags(data: AbTagsData): void {
  data.updatedAt = new Date().toISOString();
  fs.writeFileSync(abTagsFilePath, JSON.stringify(data, null, 2), 'utf-8');
}

// ===================== Dulvora 外部 API 配置 =====================
const dulvoraConfigPath = path.resolve(__dirname, 'dulvora-config.json');
interface DulvoraConfig { apiKey: string; baseUrl: string; enabled: boolean }
function loadDulvoraConfig(): DulvoraConfig | null {
  try {
    if (fs.existsSync(dulvoraConfigPath)) {
      const cfg = JSON.parse(fs.readFileSync(dulvoraConfigPath, 'utf-8'));
      if (cfg.apiKey && cfg.baseUrl) return cfg;
    }
  } catch (e) { console.error('[Dulvora] Load config error:', e); }
  return null;
}
function saveDulvoraConfig(config: DulvoraConfig): void {
  fs.writeFileSync(dulvoraConfigPath, JSON.stringify(config, null, 2), 'utf-8');
}

// ===================== Larus 配置存储 =====================
const larusConfigPath = path.resolve(__dirname, 'larus-config.json');
const larusDataPath = path.resolve(__dirname, 'larus-data.json');

interface SshServerConfig {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  password: string;
}

function loadSshServers(): SshServerConfig[] {
  try {
    if (fs.existsSync(sshServersPath)) {
      const raw = fs.readFileSync(sshServersPath, 'utf-8').trim();
      if (!raw) return [];
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {
    console.error('[SSH] Load config error:', e);
  }
  return [];
}

function saveSshServers(servers: SshServerConfig[]): void {
  fs.writeFileSync(sshServersPath, JSON.stringify(servers, null, 2), 'utf-8');
}

function loadSyncServers(): SshServerConfig[] {
  try {
    if (fs.existsSync(syncServersPath)) {
      const raw = fs.readFileSync(syncServersPath, 'utf-8').trim();
      if (!raw) return [];
      const data = JSON.parse(raw);
      return Array.isArray(data) ? data : [];
    }
  } catch (e) {
    console.error('[SyncServers] Load config error:', e);
  }
  return [];
}

function saveSyncServers(servers: SshServerConfig[]): void {
  fs.writeFileSync(syncServersPath, JSON.stringify(servers, null, 2), 'utf-8');
}

// 列表接口把非空密码掩成 '******' 返回，前端编辑后原样回传。
// 更新已有条目时换回真实密码；新增条目没有旧值可换，只能拒绝，
// 否则这个字面量会被当成真密码存进 JSON，SSH 从此连不上。
// 空密码照旧放行：密钥认证的服务器就是这么存的。
const PASSWORD_MASK = '******';
function isUnresolvableMask(input: string, existing?: SshServerConfig): boolean {
  return input === PASSWORD_MASK && !existing;
}
function resolvePassword(input: string, existing?: SshServerConfig): string {
  return input === PASSWORD_MASK && existing ? existing.password : input;
}

/** 近期续费页独立状态：每个 IP 段的本地续费标记和备注 */
interface UpcomingItemStatus {
  renewalStatus?: string; // 'not_renewed' | 'renewed' | 'cancelled' | 'refunded'
  remark?: string;
  updatedAt?: string;
}
interface UpcomingStatusStore {
  /** key: IP段字符串，如 "1.2.3.0/24" */
  [segment: string]: UpcomingItemStatus;
}

function loadUpcomingStatus(): UpcomingStatusStore {
  try {
    if (fs.existsSync(upcomingStatusPath)) {
      return JSON.parse(fs.readFileSync(upcomingStatusPath, 'utf-8'));
    }
  } catch (e) {
    console.error('[UpcomingStatus] Load error:', e);
  }
  return {};
}

function saveUpcomingStatus(store: UpcomingStatusStore): void {
  fs.writeFileSync(upcomingStatusPath, JSON.stringify(store, null, 2), 'utf-8');
}

interface NotifyConfig {
  /** Gmail 发件账户（完整邮箱地址） */
  gmailUser: string;
  /** Gmail App Password（不是账户密码，需要在 Google 账号安全设置中生成） */
  gmailAppPassword: string;
  /** 收件人列表（逗号分隔或数组） */
  recipients: string[];
  /** 提前几天发送通知（默认 7 天） */
  notifyDaysAhead: number;
  /** 是否启用通知 */
  enabled: boolean;
  /** 是否启用定时自动发送 */
  scheduledEnabled: boolean;
  /** 每天自动发送的时间，格式 HH:mm（如 "09:00"），默认 "09:00"；当 notifyIntervalHours > 0 时忽略此字段 */
  notifyTime: string;
  /** 按间隔发送：每隔 N 小时发送一次（0 表示不启用间隔，使用每日固定时间模式）默认 0 */
  notifyIntervalHours: number;
  /** 最近一次自动发送的时间戳（毫秒，用于间隔模式防重复）*/
  lastSentAt?: number;
  /** 最近一次自动发送的时间（ISO 字符串，用于防止同一天重复发送，兼容旧版） */
  lastSentDate?: string;
  /** Google Chat Webhook URL（可选，配置后同步发送消息到群） */
  googleChatWebhook?: string;
  /** 是否启用每日定时备份（默认 true） */
  backupEnabled?: boolean;
  /** 最近一次备份时间（ISO 字符串） */
  lastBackupAt?: string;
  /** 最近一次备份日期（YYYY-MM-DD，防当日重复备份） */
  lastBackupDate?: string;
  /** 是否启用每周汇总通知（默认 true，每周一发送上周购买/续费汇总） */
  weeklyReportEnabled?: boolean;
  /** 最近一次周报发送日期（YYYY-MM-DD，防重复） */
  lastWeeklyReportDate?: string;
  /** 服务器外网访问地址（用于 Chat 消息中生成文件下载链接，如 http://192.168.1.100:8081） */
  serverBaseUrl?: string;
  /** 购买统计定时推送任务列表 */
  scheduledPurchaseReports?: ScheduledPurchaseReport[];
}

// ─── 购买统计定时推送类型 ────────────────────────────────────────────────────────
interface PurchaseReportTask {
  groupBy: 'project' | 'supplier' | 'region' | 'overall';
  includeRegions?: boolean;
  includeBlocked?: boolean;
}

interface ScheduledPurchaseReport {
  id: string;
  label: string;
  time: string;             // HH:mm 北京时间
  frequency?: 'daily' | 'weekly' | 'monthly'; // 默认 daily
  weekdays?: number[];      // 0=周日 1=周一…6=周六，可多选（frequency=weekly 时有效）
  monthDay?: number;        // 1-31（frequency=monthly 时有效）
  enabled: boolean;
  lastSentDate?: string;
  tasks: PurchaseReportTask[];
}

// 每个分组的计算结果
interface PurchaseGroupResult {
  key: string;
  count: number;
  fee: number;
  /** 计费地区，含数量和费用（仅当 includeRegions 时存在） */
  regions?: { region: string; count: number; fee: number }[];
  /** 被墙国家及数量/费用（仅当 includeBlocked 时存在；空数组=无被墙） */
  blockedCountries?: { country: string; count: number; fee: number }[];
  /** 未检测段按地区分布（blockedCountries 字段缺失的段，仅当 includeBlocked 时存在） */
  uncheckedRegions?: { region: string; count: number; fee: number }[];
}

interface PurchasePeriodResult {
  label: string;
  range: [string, string];
  totalCount: number;
  totalFee: number;
  groups: PurchaseGroupResult[];
}

function loadNotifyConfig(): NotifyConfig | null {
  try {
    if (fs.existsSync(notifyConfigPath)) {
      return JSON.parse(fs.readFileSync(notifyConfigPath, 'utf-8'));
    }
  } catch (e) {
    console.error('[Notify] Load config error:', e);
  }
  return null;
}

function saveNotifyConfig(config: NotifyConfig): void {
  fs.writeFileSync(notifyConfigPath, JSON.stringify(config, null, 2), 'utf-8');
}

/**
 * 判断一条 IPXO 服务记录是否「有效续费」（需要续费提醒）。
 * 排除条件：billing_service.status 为 cancelled / terminated / cancel_requested
 */
function isRenewableService(item: any): boolean {
  const status = (item.billing_service?.status || '').toLowerCase();
  if (['cancelled', 'terminated', 'cancel_requested'].includes(status)) return false;
  return true;
}

/** 构建并发送续费提醒邮件的核心逻辑（供定时任务和手动触发共用）
 *  @param cfg            通知配置
 *  @param customItems    由前端传入的 upcoming 条目（含 _localRenewalStatus、_localRemark）
 *  @param renewedItems   已续费的 IP 段条目（可选，用于在通知中展示）
 */
async function sendRenewalNotifyEmail(
  cfg: NotifyConfig,
  customItems?: any[],
  renewedItems?: any[]
): Promise<{ success: boolean; message: string; sentCount?: number }> {
  const hasGmail = !!(cfg.gmailUser && cfg.gmailAppPassword && cfg.recipients?.length);
  const hasChat = !!cfg.googleChatWebhook;

  if (!hasGmail && !hasChat) {
    return { success: false, message: '邮件和 Google Chat 均未配置，请先在通知配置中填写至少一种发送方式' };
  }

  // ─── 获取待提醒的近期续费 IP 段 ──────────────────────────────────────────
  let itemsToNotify: any[] = customItems ?? [];

  if (itemsToNotify.length === 0) {
    // 无前端传入数据时，从缓存中自动过滤近期到期条目，并附加近期续费独立状态
    const ipxoCfg = loadIpxoConfig();
    if (ipxoCfg) {
      const cache = loadIpxoCache();
      const upcomingStore = loadUpcomingStatus();
      const daysAhead = cfg.notifyDaysAhead || 7;
      const nowSec = Math.floor(Date.now() / 1000);
      const endSec = nowSec + daysAhead * 86400;
      if (cache?.services?.data?.length) {
        // 从 ip-data.json 建立本地 cancelled 集合
        const localDataForCancel = fs.existsSync(dataFilePath)
          ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
          : { ipSegments: [] };
        const localCancelledSetForUpcoming = new Set<string>(
          (localDataForCancel.ipSegments || [])
            .filter((s: any) => s.renewalStatus === 'cancelled' && s.segment)
            .map((s: any) => s.segment)
        );
        itemsToNotify = cache.services.data
          .filter((item: any) => {
            const due = item.billing_service?.next_due_date;
            if (due == null || due < nowSec || due > endSec) return false;
            if (!isRenewableService(item)) return false;
            const bs = item.billing_service;
            const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
            // 近期续费独立状态中标记为 cancelled 的排除
            if (segKey && upcomingStore[segKey]?.renewalStatus === 'cancelled') return false;
            // ip-data.json 本地标记为 cancelled 的也排除
            if (segKey && localCancelledSetForUpcoming.has(segKey)) return false;
            return true;
          })
          .map((item: any) => {
            const bs = item.billing_service;
            const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
            const localStatus = segKey ? upcomingStore[segKey] : null;
            return {
              ...item,
              _localRenewalStatus: localStatus?.renewalStatus || 'not_renewed',
              _localRemark: localStatus?.remark || '',
            };
          });
      }
    }
  }

  // ─── 获取已续费条目（renewedItems 未传入时自动从缓存+本地数据获取） ──────────
  let renewedToShow: any[] = renewedItems ?? [];
  if (renewedToShow.length === 0) {
    const cache = loadIpxoCache();
    const upcomingStore = loadUpcomingStatus();
    const renewedDays = 3; // 默认展示近3天已续费
    const nowSec = Math.floor(Date.now() / 1000);
    const startSec = nowSec - renewedDays * 86400;
    const todayStr = new Date().toISOString().slice(0, 10);

    // 提前加载本地数据，供两个来源共用
    const localData = fs.existsSync(dataFilePath)
      ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
      : { ipSegments: [] };

    // 来源1：IPXO 缓存中标记为 renewed 的条目
    const cacheRenewed = (cache?.services?.data ?? [])
      .filter((item: any) => {
        const bs = item.billing_service;
        const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
        if (!segKey) return false;
        if (!isRenewableService(item)) return false;
        // 排除本地已标记取消续费的 IP 段
        const localSeg = (localData.ipSegments || []).find((s: any) => s.segment === segKey);
        if (localSeg?.renewalStatus === 'cancelled') return false;

        // 条件 A：upcomingStore 手动标记 renewed
        // 用 updatedAt（标记时间）判断是否在查询的天数范围内
        if (upcomingStore[segKey]?.renewalStatus === 'renewed') {
          const updatedAt = upcomingStore[segKey]?.updatedAt;
          if (!updatedAt) return false;
          const updatedTs = Math.floor(new Date(updatedAt).getTime() / 1000);
          return updatedTs >= startSec && updatedTs <= nowSec;
        }

        // 条件 B：从 next_due_date 推算上次续费日在范围内，且晚于购买日
        // 要求 IP 段必须在 ip-data.json 中有记录（有 purchaseDate）
        const purchaseDate = localSeg?.purchaseDate || '';
        if (!purchaseDate) return false; // 未录入 IP 段管理的，不自动计入已续费
        const due = bs?.next_due_date;
        // next_due_date 允许在过去 7 天内（缓存未及时刷新的宽限）
        if (!due || due < nowSec - 7 * 86400) return false;
        const nextDueDate = new Date(due * 1000);
        const lastRenewalDate = new Date(nextDueDate);
        lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
        const lastRenewalStr = lastRenewalDate.toISOString().slice(0, 10);
        const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
        if (!(lastRenewalTs >= startSec && lastRenewalTs <= nowSec)) return false;
        if (lastRenewalStr <= purchaseDate) return false;
        return true;
      })
      .map((item: any) => {
        const bs = item.billing_service;
        const segKey = `${bs.address}/${bs.cidr}`;
        const nextDueDate = new Date(bs.next_due_date * 1000);
        const lastRenewalDate = new Date(nextDueDate);
        lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
        const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
        return {
          ...item,
          billing_service: { ...bs, next_due_date: lastRenewalTs },
          _localRenewalStatus: 'renewed',
          _localRemark: upcomingStore[segKey]?.remark || '',
          _localSupplier: (() => {
            const local = (localData.ipSegments || []).find((s: any) => s.segment === segKey);
            return safeStr(local?.supplier);
          })(),
        };
      });

    // 来源2：ip-data.json 中 renewalDate 已过期且未取消的条目
    const cacheSegSet = new Set<string>(
      (cache?.services?.data ?? []).map((item: any) => {
        const bs = item.billing_service;
        return bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
      }).filter(Boolean)
    );
    const localRenewed = (localData.ipSegments || [])
      .filter((seg: any) => {
        if (!seg.segment || !seg.renewalDate || !seg.purchaseDate) return false;
        if (seg.renewalStatus === 'cancelled') return false;
        const nextDueDate = new Date(seg.renewalDate);
        const lastRenewalDate = new Date(nextDueDate);
        lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
        const lastRenewalStr = lastRenewalDate.toISOString().slice(0, 10);
        if (lastRenewalStr <= seg.purchaseDate) return false;
        if (lastRenewalStr > todayStr) return false;
        const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
        return lastRenewalTs >= startSec;
      })
      .map((seg: any) => {
        if (cacheSegSet.has(seg.segment)) return null;
        const [address, cidrStr] = seg.segment.split('/');
        const cidr = cidrStr ? parseInt(cidrStr) : null;
        const nextDueDate = new Date(seg.renewalDate);
        const lastRenewalDate = new Date(nextDueDate);
        lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
        const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
        return {
          billing_service: { address, cidr, next_due_date: lastRenewalTs, recurring_amount: seg.monthlyPrice ?? 0, status: 'active', uuid: seg.id },
          market_service: { registry: '', uuid: '' },
          loa: [],
          _localRenewalStatus: 'renewed',
          _localRemark: seg.remark || '',
          _localSupplier: safeStr(seg.supplier),
        };
      })
      .filter(Boolean);

    renewedToShow = [...cacheRenewed, ...localRenewed]
      .sort((a: any, b: any) => (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0));
  }

  if (itemsToNotify.length === 0 && renewedToShow.length === 0) {
    return { success: true, message: '当前没有需要提醒的 IP 段，无需发送', sentCount: 0 };
  }

  const nowSec2 = Math.floor(Date.now() / 1000);

  // 续费状态显示文本
  const renewalStatusText: Record<string, string> = {
    not_renewed: '待续费',
    renewed: '已续费',
    cancelled: '取消续费',
    refunded: '已退款',
  };

  const sorted = [...itemsToNotify].sort((a: any, b: any) =>
    (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0)
  );

  const rows = sorted.map((item: any) => {
    const bs = item.billing_service || {};
    const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '-';
    const dueTs = bs.next_due_date;
    const daysLeft = dueTs ? Math.ceil((dueTs - nowSec2) / 86400) : null;
    const dueStr = dueTs ? new Date(dueTs * 1000).toISOString().slice(0, 10) : '-';
    const supplier = safeStr(item._localSupplier) || 'IPXO';
    const isIpxo = !supplier || supplier.toLowerCase() === 'ipxo';
    const amount = Number(bs.recurring_amount);
    const price = bs.recurring_amount != null ? `$${(isIpxo ? amount * 1.04 : amount).toFixed(2)}` : '-';
    const remark = item._localRemark || '';
    const renewalStatus = item._localRenewalStatus || 'not_renewed';
    const renewalStatusLabel = renewalStatusText[renewalStatus] || renewalStatus;
    const urgencyColor = daysLeft != null && daysLeft <= 1 ? '#ff4d4f' : daysLeft != null && daysLeft <= 3 ? '#fa8c16' : '#1677ff';
    const daysLabel = daysLeft == null ? '-' : daysLeft <= 0 ? '今日到期' : `${daysLeft} 天后`;
    const statusColor = renewalStatus === 'renewed' ? '#52c41a' : renewalStatus === 'cancelled' ? '#fa8c16' : '#666';
    return `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-family:monospace;font-weight:600">${seg}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0">${dueStr}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;color:${urgencyColor};font-weight:${daysLeft != null && daysLeft <= 3 ? 700 : 400}">${daysLabel}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0">${supplier}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;text-align:right">${price}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;color:${statusColor};font-weight:500">${renewalStatusLabel}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;color:#666">${remark}</td>
    </tr>`;
  }).join('');

  // 已续费条目表格行
  const renewedRows = renewedToShow.map((item: any) => {
    const bs = item.billing_service || {};
    const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '-';
    const dueTs = bs.next_due_date;
    const dueStr = dueTs ? new Date(dueTs * 1000).toISOString().slice(0, 10) : '-';
    const supplier = safeStr(item._localSupplier) || 'IPXO';
    const isIpxo = !supplier || supplier.toLowerCase() === 'ipxo';
    const amount = Number(bs.recurring_amount);
    const price = bs.recurring_amount != null ? `$${(isIpxo ? amount * 1.04 : amount).toFixed(2)}` : '-';
    const remark = item._localRemark || '';
    return `<tr>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-family:monospace;font-weight:600">${seg}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0">${dueStr}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0">${supplier}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;text-align:right">${price}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;color:#52c41a;font-weight:500">✅ 已续费</td>
      <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;color:#666">${remark}</td>
    </tr>`;
  }).join('');

  const totalFee = sorted.reduce((acc: number, item: any) => {
    const amount = Number(item.billing_service?.recurring_amount ?? 0);
    const sup = (safeStr(item._localSupplier) || 'IPXO').toLowerCase();
    return acc + (sup === 'ipxo' || !sup ? amount * 1.04 : amount);
  }, 0);
  const urgentCount = sorted.filter((item: any) => {
    const ts = item.billing_service?.next_due_date;
    return ts && (ts - nowSec2) <= 3 * 86400;
  }).length;

  const subject = urgentCount > 0
    ? `⚠️ 紧急提醒：${urgentCount} 个 IP 段 3 天内到期（共 ${sorted.length} 个待续费）`
    : `📋 IP 段续费提醒：${sorted.length} 个 IP 段即将到期`;

  const renewedSection = renewedToShow.length > 0 ? `
  <h3 style="margin-top:28px;margin-bottom:8px;color:#52c41a">✅ 近期已续费（${renewedToShow.length} 个）</h3>
  <table style="width:100%;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.08)">
    <thead>
      <tr style="background:#f6ffed">
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">IP 段</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">续费日</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">供应商</th>
        <th style="padding:10px 12px;text-align:right;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">月费+手续费</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">状态</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #b7eb8f">备注</th>
      </tr>
    </thead>
    <tbody>${renewedRows}</tbody>
  </table>` : '';

  const htmlBody = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#333;max-width:860px;margin:0 auto;padding:24px">
  <h2 style="margin-bottom:4px">IP 段续费提醒</h2>
  <p style="color:#666;margin-top:0">以下 IP 段将在 ${cfg.notifyDaysAhead || 7} 天内到期，请及时处理。</p>
  ${urgentCount > 0 ? `<div style="background:#fff2f0;border:1px solid #ffccc7;border-radius:6px;padding:12px 16px;margin-bottom:16px">
    <strong style="color:#ff4d4f">⚠️ 紧急提醒：${urgentCount} 个 IP 段将在 3 天内到期，请立即处理！</strong>
  </div>` : ''}
  <div style="background:#f0f5ff;border-radius:6px;padding:10px 16px;margin-bottom:16px">
    <span><strong>合计：</strong>${sorted.length} 个 IP 段</span>&nbsp;&nbsp;&nbsp;
    <span><strong>月费合计（含4%手续费）：</strong><span style="color:#1677ff;font-weight:700">$${totalFee.toFixed(2)}</span></span>
  </div>
  <table style="width:100%;border-collapse:collapse;background:#fff;border-radius:8px;overflow:hidden;box-shadow:0 1px 4px rgba(0,0,0,0.08)">
    <thead>
      <tr style="background:#fafafa">
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">IP 段</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">到期日</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">剩余时间</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">供应商</th>
        <th style="padding:10px 12px;text-align:right;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">月费+手续费</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">是否续费</th>
        <th style="padding:10px 12px;text-align:left;font-size:13px;color:#666;border-bottom:2px solid #f0f0f0">备注</th>
      </tr>
    </thead>
    <tbody>${rows}</tbody>
  </table>
  ${renewedSection}
  <p style="color:#999;font-size:12px;margin-top:24px">此邮件由 IP Range Manager 自动发送，发送时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
</body>
</html>`;

  // ─── 发送邮件（仅在 Gmail 已配置时）────────────────────────────────────
  const results: string[] = [];

  if (hasGmail) {
    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: cfg.gmailUser, pass: cfg.gmailAppPassword },
      });
      await transporter.sendMail({
        from: `"IP Range Manager" <${cfg.gmailUser}>`,
        to: cfg.recipients.join(', '),
        subject,
        html: htmlBody,
      });
      console.log(`[Notify] 邮件已发送至 ${cfg.recipients.join(', ')}，共 ${sorted.length} 条 IP 段`);
      results.push(`邮件已发送至 ${cfg.recipients.join(', ')}`);
    } catch (mailErr: any) {
      console.error('[Notify] 邮件发送失败:', mailErr.message);
      results.push(`邮件发送失败：${mailErr.message}`);
    }
  }

  // ─── 发送 Google Chat Cards v2 消息（仅在 Webhook 已配置时）──────────────
  if (hasChat) {
    try {
      const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      const ALWAYS_SHOW = 3;

      // 构建单个 IP 段 widget（待续费类）
      const buildRenewalWidget = (item: any) => {
        const bs = item.billing_service || {};
        const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '-';
        const daysLeft = bs.next_due_date != null ? Math.ceil((bs.next_due_date - nowSec2) / 86400) : null;
        const dueStr = bs.next_due_date ? new Date(bs.next_due_date * 1000).toISOString().slice(0, 10) : '-';
        const supplier = safeStr(item._localSupplier) || 'IPXO';
        const isIpxo = !supplier || supplier.toLowerCase() === 'ipxo';
        const amount = Number(bs.recurring_amount);
        const price = `$${(isIpxo ? amount * 1.04 : amount).toFixed(2)}`;
        const remark = item._localRemark || '';
        const renewalStatus = item._localRenewalStatus || 'not_renewed';
        const statusLabel = renewalStatusText[renewalStatus] || renewalStatus;
        const urgIcon = daysLeft != null && daysLeft <= 0 ? '🔴' : daysLeft != null && daysLeft <= 3 ? '🟠' : '🔵';
        const timeLabel = daysLeft == null ? '-' : daysLeft <= 0 ? '今日到期' : `${daysLeft} 天后到期`;

        const lines: string[] = [
          `${urgIcon} <b>${seg}</b>　${timeLabel}　${supplier}　<b>${price}/月</b>`,
        ];
        const detail: string[] = [
          `<font color="#888888">到期：</font>${dueStr}`,
          `<font color="#888888">状态：</font>${statusLabel}`,
        ];
        if (remark) detail.push(`<font color="#888888">备注：</font>${remark}`);
        lines.push(`　${detail.join('　')}`);
        return { textParagraph: { text: lines.join('<br>') } };
      };

      // 构建单个 IP 段 widget（已续费类）
      const buildRenewedWidget = (item: any) => {
        const bs = item.billing_service || {};
        const seg = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '-';
        const dueStr = bs.next_due_date ? new Date(bs.next_due_date * 1000).toISOString().slice(0, 10) : '-';
        const supplier = safeStr(item._localSupplier) || 'IPXO';
        const isIpxo = !supplier || supplier.toLowerCase() === 'ipxo';
        const amount = Number(bs.recurring_amount);
        const price = `$${(isIpxo ? amount * 1.04 : amount).toFixed(2)}`;
        const remark = item._localRemark || '';

        const lines: string[] = [
          `✅ <b>${seg}</b>　${supplier}　<b>${price}/月</b>`,
        ];
        const detail: string[] = [`<font color="#888888">续费日：</font>${dueStr}`];
        if (remark) detail.push(`<font color="#888888">备注：</font>${remark}`);
        lines.push(`　${detail.join('　')}`);
        return { textParagraph: { text: lines.join('<br>') } };
      };

      // 分类
      const urgentItems = sorted.filter((item: any) => {
        const ts = item.billing_service?.next_due_date;
        return ts != null && (ts - nowSec2) <= 3 * 86400;
      });
      const normalItems = sorted.filter((item: any) => {
        const ts = item.billing_service?.next_due_date;
        return ts != null && (ts - nowSec2) > 3 * 86400;
      });

      const sections: any[] = [];

      if (urgentItems.length > 0) {
        const widgets = urgentItems.map(buildRenewalWidget);
        sections.push({
          header: `⚠️ 紧急（3天内到期）· ${urgentItems.length} 个`,
          collapsible: widgets.length > ALWAYS_SHOW,
          ...(widgets.length > ALWAYS_SHOW ? { uncollapsibleWidgetsCount: ALWAYS_SHOW } : {}),
          widgets,
        });
      }

      if (normalItems.length > 0) {
        const widgets = normalItems.map(buildRenewalWidget);
        sections.push({
          header: `📋 待续费 · ${normalItems.length} 个`,
          collapsible: widgets.length > ALWAYS_SHOW,
          ...(widgets.length > ALWAYS_SHOW ? { uncollapsibleWidgetsCount: ALWAYS_SHOW } : {}),
          widgets,
        });
      }

      if (renewedToShow.length > 0) {
        const widgets = renewedToShow.map(buildRenewedWidget);
        sections.push({
          header: `✅ 近期已续费 · ${renewedToShow.length} 个`,
          collapsible: widgets.length > ALWAYS_SHOW,
          ...(widgets.length > ALWAYS_SHOW ? { uncollapsibleWidgetsCount: ALWAYS_SHOW } : {}),
          widgets,
        });
      }

      const cardTitle = urgentCount > 0 ? '⚠️ IP 段续费提醒' : '📋 IP 段续费提醒';
      const cardSubtitle = `共 ${sorted.length} 个待续费 · 月费合计 $${totalFee.toFixed(2)} · ${now}`;

      const card = {
        cardsV2: [{
          cardId: `renewal-notify-${Date.now()}`,
          card: {
            header: { title: cardTitle, subtitle: cardSubtitle },
            sections,
          },
        }],
      };

      await postToGchatWebhook(cfg.googleChatWebhook!, card);
      results.push('Google Chat 消息已发送');
    } catch (chatErr: any) {
      console.error('[Notify] Google Chat 发送失败:', chatErr.message);
      results.push(`Google Chat 发送失败：${chatErr.message}`);
    }
  }

  const allFailed = results.every(r => r.includes('失败'));
  return {
    success: !allFailed,
    message: results.join('；') + `（共 ${sorted.length} 个待续费 IP 段，${renewedToShow.length} 个已续费）`,
    sentCount: sorted.length,
  };
}

/** 定时任务：每分钟检查一次，支持「按间隔发送」和「每日固定时间」两种模式 */
function startNotifyScheduler(): void {
  console.log('[Notify] 定时通知任务已启动，每分钟检查一次...');

  setInterval(async () => {
    try {
      const cfg = loadNotifyConfig();
      if (!cfg || !cfg.enabled || !cfg.scheduledEnabled) return;
      // 邮件或 Chat 至少配置一种才继续
      const hasGmailCfg = !!(cfg.gmailUser && cfg.gmailAppPassword && cfg.recipients?.length);
      const hasChatCfg = !!cfg.googleChatWebhook;
      if (!hasGmailCfg && !hasChatCfg) return;

      const now = Date.now();
      const intervalHours = cfg.notifyIntervalHours || 0;

      if (intervalHours > 0) {
        // ─── 间隔模式：每隔 N 小时发送一次 ──────────────────────────────
        const intervalMs = intervalHours * 3600 * 1000;
        const lastSentAt = cfg.lastSentAt || 0;
        if (now - lastSentAt < intervalMs) return; // 间隔未到

        console.log(`[Notify] 间隔触发（每 ${intervalHours} 小时）`);
        const result = await sendRenewalNotifyEmail(cfg);
        console.log(`[Notify] 发送结果：${result.message}`);

        const updated = loadNotifyConfig();
        if (updated) {
          updated.lastSentAt = now;
          saveNotifyConfig(updated);
        }
      } else {
        // ─── 每日固定时间模式：按 notifyTime 每天发一次 ──────────────────
        const bjTime = new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(now));
        const bjDate = new Intl.DateTimeFormat('zh-CN', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date(now)).replace(/\//g, '-');

        const targetTime = cfg.notifyTime || '09:00';
        if (bjTime !== targetTime) return;
        if (cfg.lastSentDate === bjDate) {
          return; // 今天已发过
        }

        console.log(`[Notify] 固定时间触发：${bjDate} ${bjTime}`);
        const result = await sendRenewalNotifyEmail(cfg);
        console.log(`[Notify] 发送结果：${result.message}`);

        const updated = loadNotifyConfig();
        if (updated) {
          updated.lastSentDate = bjDate;
          updated.lastSentAt = now;
          saveNotifyConfig(updated);
        }
      }
    } catch (e: any) {
      console.error('[Notify] 定时任务异常:', e.message);
    }
  }, 60_000); // 每 60 秒检查一次
}

/**
 * 启动时一次性同步备注：将 ipxo-upcoming-status.json 中的备注
 * 同步到 ip-data.json，以 upcoming-status 中的备注为准（优先级更高）。
 * 仅在 ip-data.json 中对应段的 remark 为空时才写入，避免覆盖用户已填的本地备注。
 */
function initSyncRemarks(): void {
  try {
    if (!fs.existsSync(dataFilePath) || !fs.existsSync(upcomingStatusPath)) return;
    const localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
    const segments: any[] = localData?.ipSegments || [];
    const upcomingStore = loadUpcomingStatus();
    let changed = false;
    for (const seg of segments) {
      if (!seg.segment) continue;
      const upcomingRemark = (upcomingStore[seg.segment]?.remark || '').trim();
      const localRemark = (seg.remark || '').trim();
      if (upcomingRemark && !localRemark) {
        // upcoming 有备注、ip-data 无备注 → 以 upcoming 备注填入
        seg.remark = upcomingRemark;
        changed = true;
      } else if (localRemark && !upcomingRemark) {
        // ip-data 有备注、upcoming 无备注 → 反向写入 upcoming
        upcomingStore[seg.segment] = {
          ...(upcomingStore[seg.segment] || {}),
          remark: localRemark,
          updatedAt: new Date().toISOString(),
        };
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');
      saveUpcomingStatus(upcomingStore);
      console.log('[Sync] 启动备注同步完成');
    }
  } catch (e) {
    console.error('[Sync] 启动备注同步失败:', e);
  }
}

/**
 * 刷新 IPXO 缓存的核心逻辑（全量拉取 active 服务 + 发票，写入 ipxo-cache.json）
 * 由 HTTP 接口和定时任务共用
 */
async function refreshIpxoCache(): Promise<{ servicesCount: number; invoicesCount: number }> {
  const config = loadIpxoConfig();
  if (!config) throw new Error('IPXO 配置未设置');

  // 1. 全量拉取 active 服务（per_page=500 支持一次性获取全量）
  const allServices: any[] = [];
  const SVC_PER_PAGE = 500;
  let svcPage = 1;
  while (true) {
    const result = await callIpxoApi(
      `/billing/v1/{tenant_uuid}/market/ipv4/services?page=${svcPage}&per_page=${SVC_PER_PAGE}&status=active`
    );
    if (result.status !== 200) {
      console.warn(`[IPXO Cache] Services page ${svcPage} failed with status ${result.status}, stopping.`);
      break;
    }
    const body = result.body;
    const items: any[] = body?.data ?? [];
    const lastPage: number = body?.meta?.last_page ?? 1;
    allServices.push(...items);
    console.log(`[IPXO Cache] Services page ${svcPage}/${lastPage}: ${items.length} records, total=${allServices.length}`);
    if (items.length === 0 || (svcPage >= lastPage && items.length < SVC_PER_PAGE)) break;
    svcPage++;
  }

  // 2. 批量拉取每条服务的 start_date（详情接口才有），并发度 10
  {
    const CONCURRENCY = 10;
    for (let i = 0; i < allServices.length; i += CONCURRENCY) {
      await Promise.all(
        allServices.slice(i, i + CONCURRENCY).map(async (svc: any) => {
          const bsUuid = svc.billing_service?.uuid;
          if (!bsUuid) return;
          try {
            const detail = await callIpxoApi(
              `/billing/v1/{tenant_uuid}/market/ipv4/services/${bsUuid}`
            );
            const startDate = detail.body?.billing_service?.start_date;
            if (detail.status === 200 && startDate) {
              svc.billing_service.start_date = startDate;
            }
          } catch { /* 单条失败不中断整体 */ }
        })
      );
    }
  }

  // 3. 全量拉取发票
  const allInvoices: any[] = [];
  let invPage = 1;
  let invLastPage = 1;
  do {
    const result = await callIpxoApi(
      `/billing/v1/{tenant_uuid}/invoices?page=${invPage}&per_page=100`
    );
    if (result.status !== 200) break;
    const body = result.body;
    const items: any[] = body?.data ?? [];
    invLastPage = body?.meta?.last_page ?? 1;
    allInvoices.push(...items);
    invPage++;
  } while (invPage <= invLastPage);

  // 4. 计算近期续费（7天内）
  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = nowSec + 7 * 86400;
  const upcoming = allServices
    .filter((item: any) => {
      const due = item.billing_service?.next_due_date;
      return due != null && due >= nowSec && due <= endSec && isRenewableService(item);
    })
    .sort((a: any, b: any) =>
      (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0)
    );

  // 5. 写入缓存
  const nowIso = new Date().toISOString();
  const cache: IpxoCache = {
    cachedAt: nowIso,
    services: {
      data: allServices,
      meta: { total: allServices.length, last_page: 1, per_page: allServices.length, current_page: 1 },
    },
    invoices: {
      data: allInvoices,
      meta: { total: allInvoices.length, last_page: 1, per_page: allInvoices.length, current_page: 1 },
    },
    upcoming,
  };
  saveIpxoCache(cache);
  return { servicesCount: allServices.length, invoicesCount: allInvoices.length };
}

/**
 * 仅拉取全量发票并写入缓存，不触及 services/upcoming
 */
async function refreshIpxoInvoices(): Promise<{ invoicesCount: number }> {
  const config = loadIpxoConfig();
  if (!config) throw new Error('IPXO 配置未设置');

  const allInvoices: any[] = [];
  let page = 1;
  let lastPage = 1;
  do {
    const result = await callIpxoApi(
      `/billing/v1/{tenant_uuid}/invoices?page=${page}&per_page=100`
    );
    if (result.status !== 200) throw new Error(`获取发票失败 page ${page}: HTTP ${result.status}`);
    const body = result.body;
    const items: any[] = body?.data ?? [];
    lastPage = body?.meta?.last_page ?? 1;
    allInvoices.push(...items);
    page++;
  } while (page <= lastPage);

  const cache = loadIpxoCache() ?? {
    cachedAt: new Date().toISOString(),
    services: { data: [], meta: {} },
    invoices: { data: [], meta: {} },
    upcoming: [],
  };
  cache.invoices = {
    data: allInvoices,
    meta: { total: allInvoices.length, last_page: 1, per_page: allInvoices.length, current_page: 1 },
  };
  saveIpxoCache(cache);
  return { invoicesCount: allInvoices.length };
}

/**
 * 从 IPXO 服务记录中提取 ASN、购买日期、续费日期
 * - primaryAsn / additionalAsns：来自 loa[].asn（active，按 created_at 升序，最早为主）
 * - purchaseDate：优先用 billing_service.start_date（刷新缓存时从详情接口获取），
 *                 无则回退到最早 LOA 的 created_at（ASN 授权时间，误差数小时）
 * - renewalDate：billing_service.next_due_date
 */
function extractIpxoServiceMeta(svc: any): {
  primaryAsn: string;
  additionalAsns: string[];
  purchaseDate: string;
  renewalDate: string;
} {
  const bs = svc.billing_service || {};
  const activeLoas: any[] = ((svc.loa as any[]) || [])
    .filter((l: any) => l.asn && (l.status || '').toLowerCase() === 'active')
    .sort((a: any, b: any) => (a.created_at || 0) - (b.created_at || 0));

  const primaryAsn = activeLoas.length > 0 ? String(activeLoas[0].asn) : '';
  const additionalAsns = activeLoas.slice(1).map((l: any) => String(l.asn));

  let purchaseDate = '';
  if (bs.start_date) {
    purchaseDate = new Date((bs.start_date as number) * 1000).toISOString().slice(0, 10);
  } else if (activeLoas.length > 0) {
    purchaseDate = new Date((activeLoas[0].created_at as number) * 1000).toISOString().slice(0, 10);
  }

  const renewalDate = bs.next_due_date
    ? new Date((bs.next_due_date as number) * 1000).toISOString().slice(0, 10)
    : '';
  return { primaryAsn, additionalAsns, purchaseDate, renewalDate };
}

/**
 * 判断「本地已取消 + IPXO 仍为 active」的记录是否属于退租后重新租用。
 * IPXO 在到期不续费（End of the billing cycle）时，终止日（terminate_at）之前仍返回 active，
 * 这种同周期的记录不能视为重租；只有 IPXO 起租日晚于本地购买日，才说明是一条新订阅。
 */
function isIpxoRelet(existing: any, bs: any): boolean {
  const locallyCancelled = ['cancelled', 'refunded'].includes(existing?.renewalStatus)
    || !!(existing?.cancellationDate && String(existing.cancellationDate).trim());
  if (!locallyCancelled) return false;
  const startDate = bs?.start_date ? new Date((bs.start_date as number) * 1000).toISOString().slice(0, 10) : '';
  const purchaseDate = String(existing?.purchaseDate || '').slice(0, 10);
  if (!startDate || !purchaseDate) return true; // 缺日期时保留原行为：提示重新激活
  return startDate > purchaseDate;
}

/** 自动同步 IPXO 缓存中的新增/取消 IP 段到本地 ip-data.json */
async function autoSyncLeasedFromCache(): Promise<{ addedCount: number; cancelledCount: number; updatedCount: number }> {
  const cache = loadIpxoCache();
  if (!cache?.services?.data?.length) return { addedCount: 0, cancelledCount: 0, updatedCount: 0 };

  let localData: any = { ipSegments: [] };
  if (fs.existsSync(dataFilePath)) {
    localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
  }
  const localSegments: any[] = localData.ipSegments || [];
  const nowIso = new Date().toISOString();

  const localBySegment = new Map<string, any>();
  for (const s of localSegments) {
    localBySegment.set(s.segment, s);
  }

  const cacheActiveSet = new Set<string>();
  const cacheActiveUuids = new Set<string>();
  for (const svc of cache.services.data) {
    const bs = svc.billing_service;
    if (bs?.address && bs.cidr != null && (bs.status || '').toLowerCase() === 'active') {
      cacheActiveSet.add(`${bs.address}/${bs.cidr}`);
    }
    const mu = svc.market_service?.uuid;
    if (mu && (bs?.status || '').toLowerCase() === 'active') cacheActiveUuids.add(mu);
  }

  let addedCount = 0;
  let cancelledCount = 0;

  // 缓存有、本地无 → 新增（仅按段名匹配，同一 UUID 可对应多个段）
  for (const svc of cache.services.data) {
    const bs = svc.billing_service;
    if (!bs?.address || bs.cidr == null) continue;
    if ((bs.status || '').toLowerCase() !== 'active') continue;
    const segStr = `${bs.address}/${bs.cidr}`;
    const marketUuid = svc.market_service?.uuid || '';
    const existing = localBySegment.get(segStr);
    if (!existing) {
      const meta = extractIpxoServiceMeta(svc);
      const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
      const newSeg: any = {
        id: `ip-${Date.now()}-${Math.random()}-ipxo`,
        segment: segStr,
        supplier: 'IPXO',
        asn: '',
        usageArea: '',
        purchaseDate: meta.purchaseDate,
        renewalDate: meta.renewalDate,
        cancellationDate: '',
        monthlyPrice: bs.recurring_amount ?? 0,
        renewalStatus: 'not_renewed',
        projectGroups: [],
        serverLocations: [],
        blockedCountries: [],
        rateLimitedCountries: [],
        detectedCountries: [],
        history: [],
        syncSource: 'ipxo_api',
        ipxoServiceUuid: marketUuid,
        ipxoLastSyncAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (allLoaAsns.length > 0) newSeg.additionalAsns = allLoaAsns;
      localData.ipSegments.push(newSeg);
      addedCount++;
    }
  }

  // 缓存有、本地有 → 更新 ASN、购买时间、续费日、月费、续费状态
  let updatedCount = 0;
  let reactivatedCount = 0;
  for (const svc of cache.services.data) {
    const bs = svc.billing_service;
    if (!bs?.address || bs.cidr == null) continue;
    if ((bs.status || '').toLowerCase() !== 'active') continue;
    const segStr = `${bs.address}/${bs.cidr}`;
    const marketUuid = svc.market_service?.uuid || '';
    const existing = localBySegment.get(segStr);
    if (!existing) continue;
    const idx = localData.ipSegments.findIndex((s: any) => s.id === existing.id);
    if (idx === -1) continue;
    const seg = localData.ipSegments[idx];
    const meta = extractIpxoServiceMeta(svc);
    const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
    let changed = false;

    // IPXO active 但本地 cancelled/refunded → 重新租用：归档历史并重置状态
    if (isIpxoRelet(seg, bs)) {
      console.log(`[IpxoSync] ${segStr} 重新激活（IPXO active，本地 ${seg.renewalStatus}），重置为正常状态`);
      if (seg.purchaseDate) {
        const records: Array<{ date: string; fee?: number }> = seg.previousPurchaseRecords || [];
        if (!records.some((r: any) => r.date === seg.purchaseDate)) {
          records.push(seg.monthlyPrice ? { date: seg.purchaseDate, fee: seg.monthlyPrice } : { date: seg.purchaseDate });
          records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
          seg.previousPurchaseRecords = records;
        }
        const dates: string[] = seg.previousPurchaseDates || [];
        if (!dates.includes(seg.purchaseDate)) {
          seg.previousPurchaseDates = [...new Set([...dates, seg.purchaseDate])].sort();
        }
      }
      seg.multiPurchaseMarked = true;
      seg.renewalStatus = 'not_renewed';
      seg.cancellationDate = '';
      if (!seg.ipxoServiceUuid && marketUuid) seg.ipxoServiceUuid = marketUuid;
      if (seg.syncSource !== 'ipxo_api') seg.syncSource = 'ipxo_api';
      changed = true;
      reactivatedCount++;
    }

    if (allLoaAsns.length > 0 && JSON.stringify(seg.additionalAsns || []) !== JSON.stringify(allLoaAsns)) {
      seg.additionalAsns = allLoaAsns; changed = true;
    }
    if (meta.purchaseDate && seg.purchaseDate !== meta.purchaseDate) { seg.purchaseDate = meta.purchaseDate; changed = true; }
    if (meta.renewalDate && seg.renewalDate !== meta.renewalDate) { seg.renewalDate = meta.renewalDate; changed = true; }
    const ipxoMonthlyPrice = bs.recurring_amount ?? null;
    if (ipxoMonthlyPrice !== null && seg.monthlyPrice !== ipxoMonthlyPrice) { seg.monthlyPrice = ipxoMonthlyPrice; changed = true; }
    if (changed) {
      seg.ipxoLastSyncAt = nowIso;
      seg.updatedAt = nowIso;
      updatedCount++;
    }
  }

  // 本地有（ipxo_api来源，非终态），缓存已无 active → 取消
  // 排除 UUID 仍在 active 中的记录（同一 UUID 可对应多个段）
  for (const seg of localSegments) {
    if (!seg.segment) continue;
    if (seg.syncSource !== 'ipxo_api') continue;
    if (['cancelled', 'refunded'].includes(seg.renewalStatus)) continue;
    if (cacheActiveSet.has(seg.segment)) continue;
    if (seg.ipxoServiceUuid && cacheActiveUuids.has(seg.ipxoServiceUuid)) continue;
    const idx = localData.ipSegments.findIndex((s: any) => s.id === seg.id);
    if (idx === -1) continue;
    localData.ipSegments[idx].renewalStatus = 'cancelled';
    if (seg.renewalDate) {
      const d = new Date(seg.renewalDate);
      d.setDate(d.getDate() - 1);
      localData.ipSegments[idx].cancellationDate = d.toISOString().slice(0, 10);
    }
    localData.ipSegments[idx].ipxoLastSyncAt = nowIso;
    localData.ipSegments[idx].updatedAt = nowIso;
    cancelledCount++;
  }

  if (addedCount > 0 || cancelledCount > 0 || updatedCount > 0) {
    localData.exportTime = nowIso;
    fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');
  }

  if (reactivatedCount > 0) {
    console.log(`[IpxoSync] 自动同步：重新激活 ${reactivatedCount} 条已取消/退款段`);
  }

  return { addedCount, cancelledCount, updatedCount };
}

async function autoSyncFromLarusCache(): Promise<{ addedCount: number; updatedCount: number; cancelledCount: number }> {
  const larusData = loadLarusData();
  if (!larusData?.items?.length) return { addedCount: 0, updatedCount: 0, cancelledCount: 0 };

  let localData: any = { ipSegments: [] };
  if (fs.existsSync(dataFilePath)) {
    localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
  }
  const localSegments: any[] = localData.ipSegments || [];
  const nowIso = new Date().toISOString();

  const localBySegment = new Map<string, any>();
  for (const s of localSegments) {
    localBySegment.set(s.segment, s);
  }

  let addedCount = 0;
  let updatedCount = 0;

  for (const item of larusData.items) {
    if (!item.ip_cidr) continue;
    // route_status 2 = Fully Created，其他状态（创建中、失败等）不写入 ip-data
    if (item.route_status !== 2) continue;

    const allAsns: string[] = (item.allocations || []).map((a: any) => a.asn).filter(Boolean);
    const primaryAsn: string = item.asn || allAsns[0] || '';
    const existing = localBySegment.get(item.ip_cidr);

    if (!existing) {
      // Larus 侧有、本地无 → 新增
      const newSeg: any = {
        id: `ip-${Date.now()}-${Math.random()}-larus`,
        segment: item.ip_cidr,
        supplier: 'LARUS',
        asn: primaryAsn,
        usageArea: '',
        purchaseDate: item.purchase_date || '',
        renewalDate: item.expiry_date || '',
        cancellationDate: '',
        monthlyPrice: 0,
        renewalStatus: 'not_renewed',
        projectGroups: [],
        serverLocations: [],
        blockedCountries: [],
        rateLimitedCountries: [],
        detectedCountries: [],
        history: [],
        syncSource: 'larus_api',
        larusRouteId: item.id,
        larusContractId: item.contract_id,
        larusLastSyncAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      if (allAsns.length > 0) newSeg.additionalAsns = allAsns;
      localData.ipSegments.push(newSeg);
      addedCount++;
      continue;
    }

    // 同一 CIDR 可能被退租后又重新租到，也可能只是同一期租约的记录日期偏差。
    // 分两档处理：
    //   1. 购买日差 > 30 天 → 重新租用：归档上一期购买记录，全面改写
    //   2. 购买日差 1~30 天 → 同期偏差：对齐日期与状态，不归档
    //   3. Larus 购买日 <= 本地 → 不改写（除非已是 larus_api 来源）
    // 月费始终取人工填入的值，不做自动同步。
    const RE_LET_MIN_GAP_DAYS = 30;
    const larusPurchaseLater = !!(item.purchase_date && existing.purchaseDate && item.purchase_date > existing.purchaseDate);
    const isRelet = larusPurchaseLater &&
      (new Date(item.purchase_date).getTime() - new Date(existing.purchaseDate).getTime()) >
        RE_LET_MIN_GAP_DAYS * 24 * 60 * 60 * 1000;
    if (existing.syncSource !== 'larus_api' && !larusPurchaseLater) continue;

    const idx = localData.ipSegments.findIndex((s: any) => s.id === existing.id);
    if (idx === -1) continue;
    const seg = localData.ipSegments[idx];
    let changed = false;

    if (isRelet) {
      // 重新租用：归档上一期的购买日和月费
      console.log(`[LarusSync] ${item.ip_cidr} 检测到重新租用（本地购买日 ${existing.purchaseDate} → Larus ${item.purchase_date}），按新一期租约更新`);
      if (seg.purchaseDate) {
        const oldDate = seg.purchaseDate;
        const records: Array<{ date: string; fee?: number }> = seg.previousPurchaseRecords || [];
        if (!records.some((r: any) => r.date === oldDate)) {
          records.push(seg.monthlyPrice ? { date: oldDate, fee: seg.monthlyPrice } : { date: oldDate });
          records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
          seg.previousPurchaseRecords = records;
        }
        const dates: string[] = seg.previousPurchaseDates || [];
        if (!dates.includes(oldDate)) {
          seg.previousPurchaseDates = [...new Set([...dates, oldDate])].sort();
        }
      }
      seg.multiPurchaseMarked = true;
      if (seg.syncSource !== 'larus_api') { seg.syncSource = 'larus_api'; changed = true; }
      if (seg.renewalStatus === 'cancelled' || seg.renewalStatus === 'refunded') { seg.renewalStatus = 'not_renewed'; changed = true; }
      if (seg.cancellationDate) { seg.cancellationDate = ''; changed = true; }
      changed = true;
    } else if (larusPurchaseLater) {
      // 同期偏差（差 ≤ 30 天）：对齐日期与状态，不归档历史购买
      console.log(`[LarusSync] ${item.ip_cidr} 对齐日期偏差（本地 ${existing.purchaseDate} → Larus ${item.purchase_date}）`);
      if (seg.syncSource !== 'larus_api') { seg.syncSource = 'larus_api'; changed = true; }
      if (seg.renewalStatus === 'cancelled' || seg.renewalStatus === 'refunded') { seg.renewalStatus = 'not_renewed'; changed = true; }
      if (seg.cancellationDate) { seg.cancellationDate = ''; changed = true; }
    }

    if (primaryAsn && seg.asn !== primaryAsn) { seg.asn = primaryAsn; changed = true; }
    if (allAsns.length > 0 && JSON.stringify(seg.additionalAsns || []) !== JSON.stringify(allAsns)) {
      seg.additionalAsns = allAsns; changed = true;
    }
    if (item.purchase_date && seg.purchaseDate !== item.purchase_date) { seg.purchaseDate = item.purchase_date; changed = true; }
    if (item.expiry_date && seg.renewalDate !== item.expiry_date) { seg.renewalDate = item.expiry_date; changed = true; }
    if (item.id != null && seg.larusRouteId !== item.id) { seg.larusRouteId = item.id; changed = true; }
    if (item.contract_id != null && seg.larusContractId !== item.contract_id) { seg.larusContractId = item.contract_id; changed = true; }

    if (changed) {
      seg.larusLastSyncAt = nowIso;
      seg.updatedAt = nowIso;
      updatedCount++;
    }
  }

  // ── Larus 退租检测：本地有（larus_api 来源）、缓存无 → 标记取消 ──
  let cancelledCount = 0;
  if (larusData.items.length >= 5) {
    // 安全阈值：缓存至少有 5 条记录才执行退租检测，防止 API 故障空数据误判
    const larusCacheActiveSet = new Set<string>();
    for (const item of larusData.items) {
      if (item.ip_cidr && item.route_status === 2) {
        larusCacheActiveSet.add(item.ip_cidr);
      }
    }
    for (const seg of localSegments) {
      if (!seg.segment) continue;
      if (seg.syncSource !== 'larus_api') continue;
      if (['cancelled', 'refunded'].includes(seg.renewalStatus)) continue;
      if (larusCacheActiveSet.has(seg.segment)) continue;
      const idx = localData.ipSegments.findIndex((s: any) => s.id === seg.id);
      if (idx === -1) continue;
      localData.ipSegments[idx].renewalStatus = 'cancelled';
      if (seg.renewalDate) {
        const d = new Date(seg.renewalDate);
        d.setDate(d.getDate() - 1);
        localData.ipSegments[idx].cancellationDate = d.toISOString().slice(0, 10);
      }
      localData.ipSegments[idx].larusLastSyncAt = nowIso;
      localData.ipSegments[idx].updatedAt = nowIso;
      cancelledCount++;
      console.log(`[LarusSync] ${seg.segment} 标记为已取消（不再出现在 Larus 活跃列表中）`);
    }
  }

  if (addedCount > 0 || updatedCount > 0 || cancelledCount > 0) {
    localData.exportTime = nowIso;
    fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');
  }

  return { addedCount, updatedCount, cancelledCount };
}

// ===================== 安全字符串提取（防御数组/非字符串类型） =====================
/** 将可能为数组/数字/null 的字段安全转为字符串（取数组首元素） */
const safeStr = (v: unknown): string => {
  if (v == null) return '';
  if (Array.isArray(v)) return String(v[0] ?? '');
  if (typeof v === 'string') return v;
  return String(v);
};

// ===================== Dulvora 映射表 =====================
const DULVORA_GROUP_MAP: Record<string, string> = { 'A': 'A组-JUMP', 'B': 'B组-ST' };
const DULVORA_PROVIDER_MAP: Record<string, string> = {
  'IPXO': 'IPXO', 'ipxo': 'IPXO',
  'Larus': 'LARUS',
  'Neto': 'NetO', 'NetO': 'NetO',
  'GTT': 'GTT',
  'Interlir': 'Interlir',
};
const DULVORA_SKIP_GROUPS = new Set(['资源', '广告', '俄罗斯测试']);
const DULVORA_IDC_MAP: Record<string, string> = {
  'ZEN-法兰克福': 'ZEN法兰克福', 'ZEN-华盛顿': 'ZEN华盛顿', 'ZEN-达拉斯': 'ZEN达拉斯',
  'ZEN-赫尔辛基': 'ZEN赫尔辛基', 'ZEN-阿姆斯特丹': 'ZEN-阿姆斯特丹', 'ZEN-马赛': 'ZEN-马赛',
  'NL自建-圣何塞': '自建-圣何塞', 'NL自建-新加坡': '自建-新加坡', 'NL自建-法兰克福': '自建-法兰克福',
  'Liasail-法兰克福': 'liasail-法兰克福', 'Liasail-洛杉矶': 'liasail-洛杉矶', 'Liasail-纽约': 'liasail-纽约',
};
const DULVORA_SKIP_IDC = new Set(['备用ASN']);
const DULVORA_AUTO_COLORS = ['#B7EB8F', '#FFD591', '#D3ADF7', '#87E8DE', '#FFA39E', '#ADC6FF', '#F4FFB8', '#FFADD2', '#95DE64', '#FF9C6E'];

function normalizeAsnDigits(raw: string): string {
  if (!raw) return '';
  const s = raw.trim().replace(/^AS\s*/i, '');
  const m = s.match(/^(\d+)/);
  return m ? m[1] : '';
}

// ===================== Dulvora 同步 =====================
async function autoSyncArchivedDates(): Promise<{ updatedCount: number; multiPurchaseCount: number; fieldSyncCount: number; addedCount: number }> {
  const cfg = loadDulvoraConfig();
  if (!cfg || !cfg.enabled) return { updatedCount: 0, multiPurchaseCount: 0, fieldSyncCount: 0, addedCount: 0 };

  const headers = { 'X-API-Key': cfg.apiKey };
  const [archivedResp, activeResp] = await Promise.all([
    fetch(`${cfg.baseUrl}/ip-segments?status=archived`, { headers }),
    fetch(`${cfg.baseUrl}/ip-segments?status=active`, { headers }),
  ]);
  if (!archivedResp.ok) throw new Error(`Dulvora API archived ${archivedResp.status}: ${archivedResp.statusText}`);
  if (!activeResp.ok) throw new Error(`Dulvora API active ${activeResp.status}: ${activeResp.statusText}`);
  const archivedItems: any[] = (await archivedResp.json())?.data || [];
  const activeItems: any[] = (await activeResp.json())?.data || [];

  let localData: any = { ipSegments: [] };
  if (fs.existsSync(dataFilePath)) {
    localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
  }
  const localSegments: any[] = localData.ipSegments || [];
  const nowIso = new Date().toISOString();

  const localBySegment = new Map<string, any>();
  for (const s of localSegments) {
    if (s.segment) localBySegment.set(s.segment.trim().toLowerCase(), s);
  }

  const archivedBySegment = new Map<string, any>();
  for (const item of archivedItems) {
    if (item.cidr) archivedBySegment.set(item.cidr.trim().toLowerCase(), item);
  }
  const activeBySegment = new Map<string, any>();
  for (const item of activeItems) {
    if (item.cidr) activeBySegment.set(item.cidr.trim().toLowerCase(), item);
  }

  let updatedCount = 0;
  let multiPurchaseCount = 0;
  let fieldSyncCount = 0;
  let addedCount = 0;
  const RE_LET_MIN_GAP_DAYS = 30;
  const usageAreas: any[] = localData.usageAreas || [];
  const usageAreaNames = new Set(usageAreas.map((u: any) => u.name));
  const usedColors = new Set(usageAreas.map((u: any) => u.color));

  // 辅助：从 Dulvora item 构建字段同步值
  function dulvoraFieldsFromItem(item: any) {
    const group = item.group || '';
    const idc = item.idc || '';
    const provider = item.provider || '';
    return {
      supplier: DULVORA_PROVIDER_MAP[provider] || provider.toUpperCase() || '',
      projectGroups: (!DULVORA_SKIP_GROUPS.has(group) && DULVORA_GROUP_MAP[group]) ? [DULVORA_GROUP_MAP[group]] : [],
      usageArea: (!DULVORA_SKIP_IDC.has(idc) && idc) ? (DULVORA_IDC_MAP[idc] || idc) : '',
      asn: normalizeAsnDigits(item.asn || ''),
    };
  }

  // 辅助：确保 usageArea 配置存在
  function ensureUsageArea(areaName: string) {
    if (areaName && !usageAreaNames.has(areaName)) {
      const color = DULVORA_AUTO_COLORS.find(c => !usedColors.has(c)) || DULVORA_AUTO_COLORS[0];
      usageAreas.push({ id: `ua-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, name: areaName, color });
      usageAreaNames.add(areaName);
      usedColors.add(color);
      console.log(`[DulvoraSync] 自动创建宣告地区: ${areaName}`);
    }
  }

  for (let i = 0; i < localSegments.length; i++) {
    const seg = localSegments[i];
    const cidr = (seg.segment || '').trim().toLowerCase();

    // ── 下架日期同步（archived 段）──
    const archivedItem = archivedBySegment.get(cidr);
    if (archivedItem) {
      let archChanged = false;
      // 下架日期
      if (archivedItem.archivedAt && archivedItem.archivedAt !== seg.cancellationDate) {
        const oldCancel = (seg.cancellationDate || '').trim();
        if (oldCancel) {
          const oldMs = new Date(oldCancel).getTime();
          const newMs = new Date(archivedItem.archivedAt).getTime();
          const gapDays = (newMs - oldMs) / (24 * 60 * 60 * 1000);
          if (gapDays > RE_LET_MIN_GAP_DAYS) {
            console.log(`[DulvoraSync] ${seg.segment} 下架日期跳变 ${oldCancel} → ${archivedItem.archivedAt}（${Math.round(gapDays)}天），标记多次购买`);
            if (seg.purchaseDate) {
              const records: Array<{ date: string; fee?: number }> = seg.previousPurchaseRecords || [];
              if (!records.some((r: any) => r.date === seg.purchaseDate)) {
                records.push(seg.monthlyPrice ? { date: seg.purchaseDate, fee: seg.monthlyPrice } : { date: seg.purchaseDate });
                records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
                seg.previousPurchaseRecords = records;
              }
              const dates: string[] = seg.previousPurchaseDates || [];
              if (!dates.includes(seg.purchaseDate)) {
                seg.previousPurchaseDates = [...new Set([...dates, seg.purchaseDate])].sort();
              }
            }
            seg.multiPurchaseMarked = true;
            multiPurchaseCount++;
          }
        }
        if (seg.renewalStatus !== 'cancelled' && seg.renewalStatus !== 'refunded') {
          seg.renewalStatus = 'cancelled';
        }
        seg.cancellationDate = archivedItem.archivedAt;
        archChanged = true;
        updatedCount++;
      }
      // 供应商（空时覆盖）
      const rawSupplier = Array.isArray(seg.supplier) ? seg.supplier[0] : seg.supplier;
      const curSupplier = (rawSupplier || '').trim();
      if (!curSupplier && archivedItem.provider) {
        seg.supplier = DULVORA_PROVIDER_MAP[archivedItem.provider] || archivedItem.provider.toUpperCase();
        archChanged = true;
      }
      // 项目组（空数组时覆盖）
      const curGroups: string[] = seg.projectGroups || [];
      const archGroup = archivedItem.group || '';
      if (curGroups.length === 0 && !DULVORA_SKIP_GROUPS.has(archGroup) && DULVORA_GROUP_MAP[archGroup]) {
        seg.projectGroups = [DULVORA_GROUP_MAP[archGroup]];
        archChanged = true;
      }
      if (archChanged) {
        seg.updatedAt = nowIso;
      }
    }

    // ── 字段同步（active 段）──
    const activeItem = activeBySegment.get(cidr);
    if (!activeItem) continue;
    const group = activeItem.group || '';
    if (DULVORA_SKIP_GROUPS.has(group)) continue;
    const idc = activeItem.idc || '';
    if (DULVORA_SKIP_IDC.has(idc)) continue;

    let fieldChanged = false;
    // 供应商（空时覆盖）
    const rawSupplier2 = Array.isArray(seg.supplier) ? seg.supplier[0] : seg.supplier;
    const curSupplier = (rawSupplier2 || '').trim();
    if (!curSupplier && activeItem.provider) {
      seg.supplier = DULVORA_PROVIDER_MAP[activeItem.provider] || activeItem.provider.toUpperCase();
      fieldChanged = true;
    }
    // 项目组
    const curGroups: string[] = seg.projectGroups || [];
    if (curGroups.length === 0 && DULVORA_GROUP_MAP[group]) {
      seg.projectGroups = [DULVORA_GROUP_MAP[group]];
      fieldChanged = true;
    }
    // 宣告地区
    const curArea = (seg.usageArea || '').trim();
    if ((!curArea || curArea === '未使用') && idc) {
      const mapped = DULVORA_IDC_MAP[idc] || idc;
      seg.usageArea = mapped;
      fieldChanged = true;
      ensureUsageArea(mapped);
    }
    // ASN
    const curAsn = (seg.asn || '').trim();
    if (!curAsn && activeItem.asn) {
      seg.asn = normalizeAsnDigits(activeItem.asn);
      if (seg.asn) fieldChanged = true;
    }

    if (fieldChanged) {
      seg.updatedAt = nowIso;
      fieldSyncCount++;
    }
  }

  // ── 新增段：Dulvora 有但本地没有的 ──
  const allDulvoraItems = [
    ...archivedItems.map(it => ({ ...it, _source: 'archived' as const })),
    ...activeItems.map(it => ({ ...it, _source: 'active' as const })),
  ];
  for (const item of allDulvoraItems) {
    const cidr = (item.cidr || '').trim();
    if (!cidr) continue;
    if (localBySegment.has(cidr.toLowerCase())) continue;
    const fields = dulvoraFieldsFromItem(item);
    if (fields.usageArea) ensureUsageArea(fields.usageArea);
    const newSeg: any = {
      id: `ip-${Date.now()}-${Math.random()}-dulvora`,
      segment: cidr,
      supplier: fields.supplier,
      asn: fields.asn,
      usageArea: fields.usageArea,
      purchaseDate: item.purchaseDate || '',
      renewalDate: item._source === 'active' ? (item.expiresAt || '') : '',
      cancellationDate: item._source === 'archived' ? (item.archivedAt || '') : '',
      monthlyPrice: item.price || 0,
      renewalStatus: item._source === 'archived' ? 'cancelled' : 'not_renewed',
      projectGroups: fields.projectGroups,
      serverLocations: [],
      blockedCountries: [],
      rateLimitedCountries: [],
      detectedCountries: [],
      history: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    localData.ipSegments.push(newSeg);
    localBySegment.set(cidr.toLowerCase(), newSeg);
    addedCount++;
  }

  if (updatedCount > 0 || fieldSyncCount > 0 || addedCount > 0) {
    localData.usageAreas = usageAreas;
    localData.exportTime = nowIso;
    fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');
  }

  return { updatedCount, multiPurchaseCount, fieldSyncCount, addedCount };
}

/**
 * 每周一 09:00 北京时间发送上周/上月购买和续费 IP 段汇总
 */

/** 发送 Google Chat 消息的辅助函数（供周报复用） */
async function sendChatMessage(webhookUrl: string, text: string): Promise<void> {
  const payload = JSON.stringify({ text });
  await new Promise<void>((resolve, reject) => {
    const url = new URL(webhookUrl);
    const options = {
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Content-Length': Buffer.byteLength(payload),
      },
    };
    const req = https.request(options, (res) => {
      res.resume();
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve();
      else reject(new Error(`Google Chat HTTP ${res.statusCode}`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function sendWeeklyReport(): Promise<void> {
  const cfg = loadNotifyConfig();
  if (!cfg?.googleChatWebhook && !cfg?.gmailUser) return;
  if (cfg.weeklyReportEnabled === false) return;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const XLSX = _require('xlsx');

  const nowBj = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间
  const todayStr = nowBj.toISOString().slice(0, 10);

  // ── 计算上周范围（周一~周日，北京时间） ─────────────────────────────
  const todayDow = nowBj.getUTCDay();
  const daysToLastMon = todayDow === 0 ? 6 : todayDow - 1;
  const lastMonday = new Date(nowBj);
  lastMonday.setUTCDate(nowBj.getUTCDate() - daysToLastMon - 7);
  lastMonday.setUTCHours(0, 0, 0, 0);
  const lastSunday = new Date(lastMonday);
  lastSunday.setUTCDate(lastMonday.getUTCDate() + 6);

  const weekStart = lastMonday.toISOString().slice(0, 10);
  const weekEnd = lastSunday.toISOString().slice(0, 10);

  // ── 计算上月范围 ─────────────────────────────────────────────────────
  const thisYear = nowBj.getUTCFullYear();
  const thisMonth = nowBj.getUTCMonth();
  const lastMonthYear = thisMonth === 0 ? thisYear - 1 : thisYear;
  const lastMonth = thisMonth === 0 ? 11 : thisMonth - 1;
  const monthStart = `${lastMonthYear}-${String(lastMonth + 1).padStart(2, '0')}-01`;
  const lastDay = new Date(thisYear, lastMonth + 1, 0).getDate();
  const monthEnd = `${lastMonthYear}-${String(lastMonth + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  // ── 读取数据 ──────────────────────────────────────────────────────────
  const localData = fs.existsSync(dataFilePath)
    ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
    : { ipSegments: [] };
  const segments: any[] = localData.ipSegments || [];

  const inRange = (dateStr: string, start: string, end: string) =>
    !!dateStr && dateStr >= start && dateStr <= end;

  const weekPurchased = segments.filter(s => inRange(s.purchaseDate, weekStart, weekEnd));
  const monthPurchased = segments.filter(s => inRange(s.purchaseDate, monthStart, monthEnd));

  const cache = loadIpxoCache();
  const purchaseDateMap = new Map<string, string>();
  const supplierMap = new Map<string, string>();
  const projectGroupMap = new Map<string, string>();
  // 本地已取消续费的段集合（不应统计到续费中）
  const localCancelledSet = new Set<string>();
  segments.forEach(s => {
    if (!s.segment) return;
    purchaseDateMap.set(s.segment, s.purchaseDate || '');
    supplierMap.set(s.segment, (Array.isArray(s.supplier) ? s.supplier[0] : s.supplier) || 'IPXO');
    projectGroupMap.set(s.segment, (s.projectGroups || []).join(', ') || '');
    if (s.renewalStatus === 'cancelled') localCancelledSet.add(s.segment);
  });
  const remarkMap = new Map<string, string>();
  try {
    const upStore = loadUpcomingStatus();
    segments.forEach(s => {
      if (s.segment) remarkMap.set(s.segment, upStore[s.segment]?.remark || s.remark || '');
    });
  } catch (_) {}

  const weekRenewed: any[] = [];
  const monthRenewed: any[] = [];

  // 已加入续费统计的段集合（防止重复）
  const renewedSegSet = new Set<string>();

  // ── 来源 1：IPXO 缓存（从 next_due_date 推算上次续费日） ──────────────
  if (cache?.services?.data) {
    for (const item of cache.services.data) {
      const bs = item.billing_service;
      const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
      if (!segKey || !isRenewableService(item)) continue;
      // 排除本地已标记取消续费的段（即使 IPXO 缓存中还显示 active）
      if (localCancelledSet.has(segKey)) continue;
      const purchaseDate = purchaseDateMap.get(segKey) || '';
      if (!purchaseDate) continue;
      const due = bs.next_due_date;
      if (!due) continue;
      const nextDueDt = new Date(due * 1000);
      const lastRenDt = new Date(nextDueDt);
      lastRenDt.setMonth(lastRenDt.getMonth() - 1);
      const lastRenStr = lastRenDt.toISOString().slice(0, 10);
      if (lastRenStr <= purchaseDate) continue;
      const supplier = supplierMap.get(segKey) || 'IPXO';
      const isIpxo = !supplier || supplier.trim().toLowerCase() === 'ipxo';
      const amount = Number(bs.recurring_amount);
      const priceNum = isIpxo ? amount * 1.04 : amount;
      const remark = remarkMap.get(segKey) || '';
      const projectGroups = projectGroupMap.get(segKey) || '';
      const entry = { segment: segKey, renewalDate: lastRenStr, supplier, price: priceNum, remark, projectGroups };
      if (inRange(lastRenStr, weekStart, weekEnd)) { weekRenewed.push(entry); renewedSegSet.add(segKey + '|' + lastRenStr); }
      if (inRange(lastRenStr, monthStart, monthEnd)) monthRenewed.push(entry);
    }
  }

  // ── 来源 2：ip-data.json 中非 IPXO 供应商（或不在 IPXO 缓存中）的段 ──
  // 判断依据：renewalDate（下次到期日）-1月 = 上次续费日，落在统计范围内
  // 排除：cancelled、新购第一个月（lastRenDate <= purchaseDate）
  const cacheSegSet = new Set<string>(
    (cache?.services?.data ?? []).map((item: any) => {
      const bs = item.billing_service;
      return bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
    }).filter(Boolean)
  );
  const todayStr2 = new Date().toISOString().slice(0, 10);

  for (const seg of segments) {
    if (!seg.segment || !seg.renewalDate || !seg.purchaseDate) continue;
    if (seg.renewalStatus === 'cancelled') continue;
    const supplier = (Array.isArray(seg.supplier) ? seg.supplier[0] : seg.supplier) || '';
    const isIpxo = !supplier || supplier.trim().toLowerCase() === 'ipxo';
    // IPXO 的段：在缓存中的由来源 1 处理（跳过避免重复）；
    // 不在缓存中的说明已从 IPXO 官网下线，不再续费，也跳过
    if (isIpxo) continue;

    const nextDueDt = new Date(seg.renewalDate);
    const lastRenDt = new Date(nextDueDt);
    lastRenDt.setMonth(lastRenDt.getMonth() - 1);
    const lastRenStr = lastRenDt.toISOString().slice(0, 10);
    if (lastRenStr <= seg.purchaseDate) continue; // 排除新购第一个月
    if (lastRenStr > todayStr2) continue; // 还没发生的续费不统计

    const priceNum = Number(seg.monthlyPrice) || 0;
    const remark = remarkMap.get(seg.segment) || seg.remark || '';
    const projectGroups = (seg.projectGroups || []).join(', ') || '';
    const entry = { segment: seg.segment, renewalDate: lastRenStr, supplier: supplier || '-', price: priceNum, remark, projectGroups };

    const weekKey = seg.segment + '|' + lastRenStr;
    if (inRange(lastRenStr, weekStart, weekEnd) && !renewedSegSet.has(weekKey)) {
      weekRenewed.push(entry);
      renewedSegSet.add(weekKey);
    }
    if (inRange(lastRenStr, monthStart, monthEnd)) monthRenewed.push(entry);
  }

  // ── 计算费用汇总（含分供应商统计） ─────────────────────────────────────
  const fmt2 = (n: number) => '$' + n.toFixed(2);

  // 通用：按供应商分组统计费用
  const feeBySupplier = (list: any[]): Map<string, { count: number; fee: number }> => {
    const map = new Map<string, { count: number; fee: number }>();
    for (const e of list) {
      const sup = e.supplier || '-';
      const cur = map.get(sup) || { count: 0, fee: 0 };
      cur.count++;
      cur.fee += e.price || 0;
      map.set(sup, cur);
    }
    return map;
  };
  const feeBySupplierPurchase = (list: any[]): Map<string, { count: number; fee: number }> => {
    const map = new Map<string, { count: number; fee: number }>();
    for (const s of list) {
      const sup = (Array.isArray(s.supplier) ? s.supplier[0] : s.supplier) || '-';
      const cur = map.get(sup) || { count: 0, fee: 0 };
      cur.count++;
      cur.fee += Number(s.monthlyPrice) || 0;
      map.set(sup, cur);
    }
    return map;
  };

  const weekPurchasedFee = weekPurchased.reduce((s: number, seg: any) => s + (Number(seg.monthlyPrice) || 0), 0);
  const weekRenewedFee   = weekRenewed.reduce((s: number, e: any) => s + (e.price || 0), 0);
  const monthPurchasedFee = monthPurchased.reduce((s: number, seg: any) => s + (Number(seg.monthlyPrice) || 0), 0);
  const monthRenewedFee   = monthRenewed.reduce((s: number, e: any) => s + (e.price || 0), 0);

  const weekRenewedBySupplier   = feeBySupplier(weekRenewed);
  const weekPurchasedBySupplier = feeBySupplierPurchase(weekPurchased);
  const monthRenewedBySupplier  = feeBySupplier(monthRenewed);
  const monthPurchasedBySupplier = feeBySupplierPurchase(monthPurchased);

  // 供应商费用明细行（排序：费用降序）
  const supplierFeeLines = (map: Map<string, { count: number; fee: number }>, label: string): string[] => {
    if (map.size <= 1) return []; // 只有一个供应商不需要拆分
    return [...map.entries()]
      .sort((a, b) => b[1].fee - a[1].fee)
      .map(([sup, v]) => `    ${label}【${sup}】：${v.count} 个  ${fmt2(v.fee)}`);
  };

  // ── 生成 Excel 文件（按日期排序） ────────────────────────────────────
  const wb = XLSX.utils.book_new();

  // 排序辅助
  const sortByDate = (arr: any[], key: string) =>
    [...arr].sort((a, b) => (a[key] || '').localeCompare(b[key] || ''));

  // Sheet1：上周新购（按购买日升序）
  const sortedWeekPurchased = sortByDate(weekPurchased, 'purchaseDate');
  const sheetWeekPurchased = [
    ['IP 段', '购买日', '供应商', '月费 (USD)', '项目组', '宣告地区', '续费状态', '备注'],
    ...sortedWeekPurchased.map((s: any) => [
      s.segment || '',
      s.purchaseDate || '',
      (Array.isArray(s.supplier) ? s.supplier[0] : s.supplier) || '',
      s.monthlyPrice != null ? Number(s.monthlyPrice) : '',
      (s.projectGroups || []).join(', '),
      s.usageArea || '',
      s.renewalStatus || '',
      remarkMap.get(s.segment) || s.remark || '',
    ]),
    [],
    [`合计 ${sortedWeekPurchased.length} 个`, '', '', weekPurchasedFee, '', '', '', ''],
  ];
  const ws1 = XLSX.utils.aoa_to_sheet(sheetWeekPurchased);
  ws1['!cols'] = [22, 12, 12, 12, 16, 16, 12, 30].map((w: number) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws1, `上周新购(${weekStart}~${weekEnd})`);

  // Sheet2：上周续费（按续费日升序）
  const sortedWeekRenewed = sortByDate(weekRenewed, 'renewalDate');
  const sheetWeekRenewed = [
    ['IP 段', '续费日', '供应商', '月费+手续费 (USD)', '项目组', '备注'],
    ...sortedWeekRenewed.map((e: any) => [e.segment, e.renewalDate, e.supplier, e.price, e.projectGroups, e.remark]),
    [],
    [`合计 ${sortedWeekRenewed.length} 个`, '', '', weekRenewedFee, '', ''],
  ];
  const ws2 = XLSX.utils.aoa_to_sheet(sheetWeekRenewed);
  ws2['!cols'] = [22, 12, 12, 18, 16, 30].map((w: number) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws2, `上周续费(${weekStart}~${weekEnd})`);

  // Sheet3：上月新购（按购买日升序）
  const sortedMonthPurchased = sortByDate(monthPurchased, 'purchaseDate');
  const sheetMonthPurchased = [
    ['IP 段', '购买日', '供应商', '月费 (USD)', '项目组', '宣告地区', '续费状态', '备注'],
    ...sortedMonthPurchased.map((s: any) => [
      s.segment || '',
      s.purchaseDate || '',
      (Array.isArray(s.supplier) ? s.supplier[0] : s.supplier) || '',
      s.monthlyPrice != null ? Number(s.monthlyPrice) : '',
      (s.projectGroups || []).join(', '),
      s.usageArea || '',
      s.renewalStatus || '',
      remarkMap.get(s.segment) || s.remark || '',
    ]),
    [],
    [`合计 ${sortedMonthPurchased.length} 个`, '', '', monthPurchasedFee, '', '', '', ''],
  ];
  const ws3 = XLSX.utils.aoa_to_sheet(sheetMonthPurchased);
  ws3['!cols'] = [22, 12, 12, 12, 16, 16, 12, 30].map((w: number) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws3, `上月新购(${monthStart}~${monthEnd})`);

  // Sheet4：上月续费（按续费日升序）
  const sortedMonthRenewed = sortByDate(monthRenewed, 'renewalDate');
  const sheetMonthRenewed = [
    ['IP 段', '续费日', '供应商', '月费+手续费 (USD)', '项目组', '备注'],
    ...sortedMonthRenewed.map((e: any) => [e.segment, e.renewalDate, e.supplier, e.price, e.projectGroups, e.remark]),
    [],
    [`合计 ${sortedMonthRenewed.length} 个`, '', '', monthRenewedFee, '', ''],
  ];
  const ws4 = XLSX.utils.aoa_to_sheet(sheetMonthRenewed);
  ws4['!cols'] = [22, 12, 12, 18, 16, 30].map((w: number) => ({ wch: w }));
  XLSX.utils.book_append_sheet(wb, ws4, `上月续费(${monthStart}~${monthEnd})`);

  // 保存文件
  const exportsDir = path.resolve(__dirname, 'exports');
  if (!fs.existsSync(exportsDir)) fs.mkdirSync(exportsDir, { recursive: true });
  const fileName = `weekly-report-${todayStr}.xlsx`;
  // 用于 Content-Disposition 的中文显示名
  const fileDisplayName = `IP段周报-${todayStr}.xlsx`;
  const filePath = path.join(exportsDir, fileName);
  XLSX.writeFile(wb, filePath);
  console.log(`[WeeklyReport] Excel 已生成：${filePath}`);

  // ── 通过邮件发送附件 ──────────────────────────────────────────────────
  const hasGmail = !!(cfg.gmailUser && cfg.gmailAppPassword && cfg.recipients?.length);
  if (hasGmail) {
    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: cfg.gmailUser, pass: cfg.gmailAppPassword },
      });
      await transporter.sendMail({
        from: `"IP Range Manager" <${cfg.gmailUser}>`,
        to: cfg.recipients.join(', '),
        subject: `📊 IP 段周报 ${todayStr}（上周购买 ${weekPurchased.length} 个，续费 ${weekRenewed.length} 个）`,
        html: `
          <p>请查收本周 IP 段汇总报告（Excel 附件）。</p>
          <ul>
            <li>上周新购（${weekStart} ~ ${weekEnd}）：<strong>${weekPurchased.length}</strong> 个</li>
            <li>上周续费（${weekStart} ~ ${weekEnd}）：<strong>${weekRenewed.length}</strong> 个</li>
            <li>上月新购（${monthStart} ~ ${monthEnd}）：<strong>${monthPurchased.length}</strong> 个</li>
            <li>上月续费（${monthStart} ~ ${monthEnd}）：<strong>${monthRenewed.length}</strong> 个</li>
          </ul>
          <p style="color:#999;font-size:12px">发送时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
        `,
        attachments: [{ filename: fileDisplayName, path: filePath }],
      });
      console.log(`[WeeklyReport] 邮件附件已发送至 ${cfg.recipients.join(', ')}`);
    } catch (mailErr: any) {
      console.error('[WeeklyReport] 邮件发送失败:', mailErr.message);
    }
  }

  // ── Google Chat 发送摘要 ──────────────────────────────────────────────
  if (cfg.googleChatWebhook) {
    const sep = '─'.repeat(40);
    const baseUrl = (cfg.serverBaseUrl || '').replace(/\/$/, '');
    const downloadLine = baseUrl
      ? `📥 下载 Excel：${baseUrl}/exports/${fileName}`
      : `📎 Excel 已保存到服务器 exports/${fileName}`;

    // 辅助：按日期分组生成每日明细
    const buildDailyDetail = (
      purchased: any[],
      renewed: any[],
      rangeStart: string,
      rangeEnd: string
    ): string[] => {
      // 收集范围内所有出现过的日期
      const dateSet = new Set<string>();
      purchased.forEach(s => { if (inRange(s.purchaseDate, rangeStart, rangeEnd)) dateSet.add(s.purchaseDate); });
      renewed.forEach(e => { if (inRange(e.renewalDate, rangeStart, rangeEnd)) dateSet.add(e.renewalDate); });
      const dates = [...dateSet].sort();
      if (dates.length === 0) return [];

      const lines: string[] = [];
      for (const date of dates) {
        const dayPurchased = purchased.filter(s => s.purchaseDate === date);
        const dayRenewed = renewed.filter(e => e.renewalDate === date);
        if (dayPurchased.length === 0 && dayRenewed.length === 0) continue;

        lines.push(`  📆 ${date}`);

        // 购买：只显示数量和费用
        if (dayPurchased.length > 0) {
          const dayPurchasedFee = dayPurchased.reduce((s: number, seg: any) => s + (Number(seg.monthlyPrice) || 0), 0);
          lines.push(`    🆕 新购 ${dayPurchased.length} 个  费用：${fmt2(dayPurchasedFee)}`);
        }

        // 续费：显示 IP 段、费用、供应商、项目组、备注，购买在上续费在下
        if (dayRenewed.length > 0) {
          const dayRenewedFee = dayRenewed.reduce((s: number, e: any) => s + (e.price || 0), 0);
          lines.push(`    🔄 续费 ${dayRenewed.length} 个  费用：${fmt2(dayRenewedFee)}`);
          dayRenewed.forEach((e: any) => {
            const parts = [e.segment, fmt2(e.price)];
            if (e.supplier) parts.push(`【${e.supplier}】`);
            if (e.projectGroups) parts.push(e.projectGroups);
            if (e.remark) parts.push(e.remark);
            lines.push(`       • ${parts.join('  ')}`);
          });
        }
      }
      return lines;
    };

    // ── 上周明细 ────────────────────────────────────────────────────────
    const weekDetailLines = buildDailyDetail(weekPurchased, weekRenewed, weekStart, weekEnd);
    const weekBlock = [
      `📅 上周（${weekStart} ~ ${weekEnd}）`,
      `  🆕 新购：${weekPurchased.length} 个  合计：${fmt2(weekPurchasedFee)}`,
      ...supplierFeeLines(weekPurchasedBySupplier, '└ 新购'),
      `  🔄 续费：${weekRenewed.length} 个  合计：${fmt2(weekRenewedFee)}`,
      ...supplierFeeLines(weekRenewedBySupplier, '└ 续费'),
      ...(weekDetailLines.length > 0 ? ['  每日明细：', ...weekDetailLines] : []),
    ];

    // ── 上月：只显示汇总 + 供应商费用，不含每日明细 ─────────────────────
    const monthBlock = [
      `📅 上月（${monthStart} ~ ${monthEnd}）`,
      `  🆕 新购：${monthPurchased.length} 个  合计：${fmt2(monthPurchasedFee)}`,
      ...supplierFeeLines(monthPurchasedBySupplier, '└ 新购'),
      `  🔄 续费：${monthRenewed.length} 个  合计：${fmt2(monthRenewedFee)}`,
      ...supplierFeeLines(monthRenewedBySupplier, '└ 续费'),
    ];

    const allLines = [
      `📊 IP 段周报（${todayStr}）`,
      sep,
      ...weekBlock,
      '',
      sep,
      ...monthBlock,
      '',
      sep,
      downloadLine,
      ...(hasGmail ? [`✉️ 已通过邮件发送附件`] : []),
    ];

    // 分段发送（Google Chat 单条消息上限约 4096 字符）
    const MAX_CHARS = 3800;
    const chunks: string[] = [];
    let cur = '';
    for (const line of allLines) {
      const next = cur ? cur + '\n' + line : line;
      if (next.length > MAX_CHARS && cur) {
        chunks.push(cur);
        cur = line;
      } else {
        cur = next;
      }
    }
    if (cur) chunks.push(cur);

    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 1500));
      await sendChatMessage(cfg.googleChatWebhook, chunks[i]);
    }
  }

  // 记录发送日期防重复
  const updated = loadNotifyConfig();
  if (updated) {
    updated.lastWeeklyReportDate = todayStr;
    saveNotifyConfig(updated);
  }

  console.log(`[WeeklyReport] 完成（上周购买 ${weekPurchased.length} 个，续费 ${weekRenewed.length} 个；上月购买 ${monthPurchased.length} 个，续费 ${monthRenewed.length} 个）`);
}

// ─── 购买统计计算 & 推送共享函数 ────────────────────────────────────────────────

/** 计算北京时间下的购买统计周期日期范围 */
function getPurchasePeriodBackend(key: 'day' | 'week' | 'month'): [string, string] {
  const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);

  if (key === 'day') {
    const yd = new Date(bjNow);
    yd.setUTCDate(yd.getUTCDate() - 1);
    const d = fmt(yd);
    return [d, d];
  }

  if (key === 'week') {
    const dow = bjNow.getUTCDay(); // 0=Sun
    const daysFromMon = dow === 0 ? 6 : dow - 1;
    const thisMonday = new Date(bjNow);
    thisMonday.setUTCDate(thisMonday.getUTCDate() - daysFromMon);
    const lastMonday = new Date(thisMonday);
    lastMonday.setUTCDate(lastMonday.getUTCDate() - 7);
    const lastSunday = new Date(thisMonday);
    lastSunday.setUTCDate(lastSunday.getUTCDate() - 1);
    return [fmt(lastMonday), fmt(lastSunday)];
  }

  // month
  const y = bjNow.getUTCFullYear();
  const m = bjNow.getUTCMonth();
  const prevM = m === 0 ? 11 : m - 1;
  const prevY = m === 0 ? y - 1 : y;
  const daysInMonth = new Date(Date.UTC(prevY, prevM + 1, 0)).getUTCDate();
  return [
    `${prevY}-${String(prevM + 1).padStart(2, '0')}-01`,
    `${prevY}-${String(prevM + 1).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`,
  ];
}

const PURCHASE_GROUP_BY_LABELS_BE: Record<string, string> = {
  project: '项目组', supplier: '供应商', region: '计费地区', overall: '整体',
};
const PURCHASE_PERIOD_LABELS: { key: 'day' | 'week' | 'month'; label: string }[] = [
  { key: 'day', label: '昨天' },
  { key: 'week', label: '上周' },
  { key: 'month', label: '上个月' },
];

/**
 * 从磁盘读取 ip-data.json，按指定维度计算昨天/上周/上个月的购买统计。
 */
function computePurchaseStats(
  groupBy: 'project' | 'supplier' | 'region' | 'overall',
  includeRegions: boolean,
  includeBlocked: boolean,
): PurchasePeriodResult[] {
  const localData = fs.existsSync(dataFilePath)
    ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
    : {};
  const allSegs: any[] = localData?.ipSegments || [];

  const SPECIAL = ['整体', '未分配项目组', '未知供应商', '未知地区'];
  const sortGroups = (keys: string[]) =>
    [...keys].sort((a, b) => {
      const aS = SPECIAL.includes(a), bS = SPECIAL.includes(b);
      if (aS && !bS) return 1;
      if (!aS && bS) return -1;
      return a.localeCompare(b, 'zh-CN');
    });

  return PURCHASE_PERIOD_LABELS.map(({ key, label }) => {
    const [from, to] = getPurchasePeriodBackend(key);

    const segs = allSegs.filter((s: any) => {
      const d = s.purchaseDate;
      return d && d >= from && d <= to;
    });

    // 分组
    const byGroup = new Map<string, any[]>();
    segs.forEach((seg: any) => {
      let groupKeys: string[];
      if (groupBy === 'overall') {
        groupKeys = ['整体'];
      } else if (groupBy === 'project') {
        groupKeys = seg.projectGroups?.length ? seg.projectGroups : ['未分配项目组'];
      } else if (groupBy === 'supplier') {
        groupKeys = [safeStr(seg.supplier).trim() || '未知供应商'];
      } else {
        const regions = [...new Set(
          (seg.serverLocations || []).map((l: any) => l.region).filter(Boolean),
        )] as string[];
        groupKeys = regions.length > 0 ? regions : ['未知地区'];
      }
      groupKeys.forEach(k => {
        if (!byGroup.has(k)) byGroup.set(k, []);
        byGroup.get(k)!.push(seg);
      });
    });

    const groupKeys = sortGroups(Array.from(byGroup.keys()));
    const groups: PurchaseGroupResult[] = groupKeys.map(k => {
      const gs = byGroup.get(k)!;
      const result: PurchaseGroupResult = {
        key: k,
        count: gs.length,
        fee: gs.reduce((s: number, seg: any) => s + (seg.monthlyPrice || 0), 0),
      };

      if (includeRegions) {
        // 按地区统计数量和费用
        const regionMap = new Map<string, { count: number; fee: number }>();
        gs.forEach((seg: any) => {
          const locs = [...new Set(
            (seg.serverLocations || []).map((l: any) => l.region).filter(Boolean),
          )] as string[];
          const uniqueRegions = locs.length > 0 ? locs : ['未知'];
          uniqueRegions.forEach(r => {
            const ex = regionMap.get(r) || { count: 0, fee: 0 };
            regionMap.set(r, { count: ex.count + 1, fee: ex.fee + (seg.monthlyPrice || 0) });
          });
        });
        result.regions = [...regionMap.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([region, { count, fee }]) => ({ region, count, fee }));
      }

      if (includeBlocked) {
        // 被墙：按国家统计数量+费用
        // 未检测：blockedCountries 和 detectedCountries 均为空时（与平台 UI 判断一致）
        const countryMap = new Map<string, { count: number; fee: number }>();
        const uncheckedRegionMap = new Map<string, { count: number; fee: number }>();

        gs.forEach((seg: any) => {
          const segFee: number = seg.monthlyPrice || 0;
          const blocked: string[] = Array.isArray(seg.blockedCountries) ? seg.blockedCountries : [];
          const detected: string[] = Array.isArray(seg.detectedCountries) ? seg.detectedCountries : [];

          if (blocked.length === 0 && detected.length === 0) {
            // 未检测：按地区统计
            const locs = [...new Set(
              (seg.serverLocations || []).map((l: any) => l.region).filter(Boolean),
            )] as string[];
            const uniqueRegions = locs.length > 0 ? locs : ['未知'];
            uniqueRegions.forEach(r => {
              const ex = uncheckedRegionMap.get(r) || { count: 0, fee: 0 };
              uncheckedRegionMap.set(r, { count: ex.count + 1, fee: ex.fee + segFee });
            });
          } else {
            blocked.forEach((c: string) => {
              const ex = countryMap.get(c) || { count: 0, fee: 0 };
              countryMap.set(c, { count: ex.count + 1, fee: ex.fee + segFee });
            });
          }
        });

        result.blockedCountries = [...countryMap.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([country, { count, fee }]) => ({ country, count, fee }));
        result.uncheckedRegions = [...uncheckedRegionMap.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([region, { count, fee }]) => ({ region, count, fee }));
      }

      return result;
    });

    return {
      label,
      range: [from, to],
      totalCount: segs.length,
      totalFee: segs.reduce((s: number, seg: any) => s + (seg.monthlyPrice || 0), 0),
      groups,
    };
  });
}

const COUNTRY_LABEL_BE: Record<string, string> = {
  iran: '伊朗', myanmar: '缅甸', turkmenistan: '土库曼', russia: '俄罗斯', pakistan: '巴基斯坦',
};

/**
 * 将计算结果构建为 Google Chat Cards v2 JSON。
 */
function buildPurchaseCardV2(
  groupByLabel: string,
  periods: PurchasePeriodResult[],
): object {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const PERIOD_ICONS: Record<string, string> = { '昨天': '⏰', '上周': '📅', '上个月': '📆' };
  const ALWAYS_SHOW = 3; // 摘要 + 前 2 组始终可见

  const sections = periods.map(period => {
    const icon = PERIOD_ICONS[period.label] ?? '📌';
    const rangeStr = period.range[0] === period.range[1]
      ? period.range[0]
      : `${period.range[0]} ~ ${period.range[1]}`;
    const sectionHeader = `${icon} ${period.label}（${rangeStr}）`;

    if (period.totalCount === 0) {
      return {
        header: sectionHeader,
        collapsible: false,
        widgets: [{ textParagraph: { text: '<font color="#888888">无新购 IP 段</font>' } }],
      };
    }

    const summaryWidget = {
      textParagraph: {
        text: `共 <b>${period.totalCount}</b> 个 IP段　<b>$${period.totalFee.toFixed(2)}</b>/月`,
      },
    };

    // 每组一个 textParagraph widget，组间插入 divider
    const groupWidgetList: any[] = [];
    period.groups.forEach((g: PurchaseGroupResult, idx: number) => {
      const lines: string[] = [];

      // 标题行：名称 + 数量 + 费用
      lines.push(`<b>${g.key}</b>　${g.count} 个 · <b>$${g.fee.toFixed(2)}</b>/月`);

      // 计费地区（绿色）：标签单独一行，数据缩进换行
      if (g.regions !== undefined) {
        lines.push(`<font color="#888888">计费地区：</font>`);
        if (g.regions.length === 0) {
          lines.push(`　<font color="#52c41a">未知</font>`);
        } else {
          g.regions.forEach(r => {
            const pct = ((r.count / g.count) * 100).toFixed(1);
            lines.push(`　<font color="#52c41a">${r.region} ×${r.count}　$${r.fee.toFixed(2)}　${pct}%</font>`);
          });
        }
      }

      // 被墙情况（红色）：无被墙时"无"留同行；有数据则换行缩进
      if (g.blockedCountries !== undefined) {
        if (g.blockedCountries.length === 0) {
          lines.push(`<font color="#888888">被墙情况：</font>无`);
        } else {
          const totalBlocked = g.blockedCountries.reduce((s, b) => s + b.count, 0);
          lines.push(`<font color="#888888">被墙情况：</font>`);
          g.blockedCountries.forEach(b => {
            const pct = ((b.count / totalBlocked) * 100).toFixed(1);
            const label = COUNTRY_LABEL_BE[b.country] || b.country;
            lines.push(`　<font color="#ff4d4f">${label} ×${b.count}　$${b.fee.toFixed(2)}　${pct}%</font>`);
          });
        }
      }

      // 未检测（橙色）：有数据时标签换行，数据缩进；无则不显示
      if (g.uncheckedRegions !== undefined && g.uncheckedRegions.length > 0) {
        const totalUnchecked = g.uncheckedRegions.reduce((s, r) => s + r.count, 0);
        lines.push(`<font color="#888888">未检测：</font>`);
        g.uncheckedRegions.forEach(r => {
          const pct = ((r.count / totalUnchecked) * 100).toFixed(1);
          lines.push(`　<font color="#fa8c16">${r.region} ×${r.count}　$${r.fee.toFixed(2)}　${pct}%</font>`);
        });
      }

      groupWidgetList.push({ textParagraph: { text: lines.join('<br>') } });

      // 组间加分隔线（最后一组不加）
      if (idx < period.groups.length - 1) {
        groupWidgetList.push({ divider: {} });
      }
    });

    // summary + groups + dividers = 1 + N + (N-1) 个 widget
    const allWidgets = [summaryWidget, ...groupWidgetList];
    // 固定展示：汇总 + 第1组 + 分隔线 = 3 个 widget；2 组及以上即触发折叠
    const UNCOLLAPSIBLE = 3;
    const needsCollapse = allWidgets.length > UNCOLLAPSIBLE;
    return {
      header: sectionHeader,
      collapsible: needsCollapse,
      ...(needsCollapse ? { uncollapsibleWidgetsCount: UNCOLLAPSIBLE } : {}),
      widgets: allWidgets,
    };
  });

  return {
    cardsV2: [{
      cardId: `purchase-stats-${Date.now()}`,
      card: {
        header: {
          title: '📊 IP段购买统计汇总',
          subtitle: `按${groupByLabel} · ${now}`,
        },
        sections,
      },
    }],
  };
}

/** 向 Google Chat Webhook 发送一个 Cards v2 卡片（或任意 JSON payload） */
async function postToGchatWebhook(webhookUrl: string, payload: object): Promise<void> {
  const body = JSON.stringify(payload);
  await new Promise<void>((resolve, reject) => {
    const u = new URL(webhookUrl);
    const r = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (resp) => {
      resp.resume();
      if (resp.statusCode && resp.statusCode >= 200 && resp.statusCode < 300) resolve();
      else reject(new Error(`HTTP ${resp.statusCode}`));
    });
    r.on('error', reject);
    r.write(body);
    r.end();
  });
}

function startPurchaseReportScheduler(): void {
  console.log('[PurchaseReport] 购买统计定时推送已启动，每分钟检查一次...');

  setInterval(async () => {
    try {
      const cfg = loadNotifyConfig();
      if (!cfg?.googleChatWebhook || !cfg.scheduledPurchaseReports?.length) return;

      const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
      const bjDate = bjNow.toISOString().slice(0, 10);
      const bjHH = String(bjNow.getUTCHours()).padStart(2, '0');
      const bjMM = String(bjNow.getUTCMinutes()).padStart(2, '0');
      const bjHHMM = `${bjHH}:${bjMM}`;

      let cfgDirty = false;
      for (const report of cfg.scheduledPurchaseReports) {
        if (!report.enabled) continue;
        if (report.time !== bjHHMM) continue;

        // 频率检查
        const freq = report.frequency ?? 'daily';
        if (freq === 'weekly') {
          const bjDow = bjNow.getUTCDay(); // 0=周日，1=周一…
          const days = report.weekdays?.length ? report.weekdays : [1]; // 默认周一
          if (!days.includes(bjDow)) continue;
        } else if (freq === 'monthly') {
          const bjDom = bjNow.getUTCDate();
          if (bjDom !== (report.monthDay ?? 1)) continue;
        }

        if (report.lastSentDate === bjDate) continue;

        console.log(`[PurchaseReport] 触发报告「${report.label}」(${bjDate} ${bjHHMM} ${freq})`);
        let taskIdx = 0;
        for (const task of report.tasks) {
          if (taskIdx > 0) await new Promise(r => setTimeout(r, 1500));
          try {
            const groupByLabel = PURCHASE_GROUP_BY_LABELS_BE[task.groupBy] ?? task.groupBy;
            const periods = computePurchaseStats(
              task.groupBy,
              task.includeRegions ?? false,
              task.includeBlocked ?? false,
            );
            const card = buildPurchaseCardV2(groupByLabel, periods);
            await postToGchatWebhook(cfg.googleChatWebhook!, card);
            console.log(`[PurchaseReport] ✓ 已发送「按${groupByLabel}」`);
          } catch (e: any) {
            console.error(`[PurchaseReport] ✗ 任务失败:`, e.message);
          }
          taskIdx++;
        }

        report.lastSentDate = bjDate;
        cfgDirty = true;
      }

      if (cfgDirty) {
        const latest = loadNotifyConfig();
        if (latest) {
          latest.scheduledPurchaseReports = cfg.scheduledPurchaseReports;
          saveNotifyConfig(latest);
        }
      }
    } catch (e: any) {
      console.error('[PurchaseReport] 定时任务异常:', e.message);
    }
  }, 60_000);
}

function startWeeklyReportScheduler(): void {
  console.log('[WeeklyReport] 每周汇总任务已启动，将在每周一 09:00 北京时间执行...');

  setInterval(async () => {
    try {
      const cfg = loadNotifyConfig();
      if (!cfg?.googleChatWebhook) return;
      if (cfg.weeklyReportEnabled === false) return;

      const now = Date.now();
      const bjNow = new Date(now + 8 * 3600 * 1000);
      const bjDate = bjNow.toISOString().slice(0, 10);
      const bjHour = bjNow.getUTCHours();
      const bjMinute = bjNow.getUTCMinutes();
      const bjDow = bjNow.getUTCDay(); // 0=周日, 1=周一

      // 每周一 09:00~09:04 触发
      if (bjDow !== 1 || bjHour !== 9 || bjMinute > 4) return;
      if (cfg.lastWeeklyReportDate === bjDate) return; // 今天已发过

      console.log(`[WeeklyReport] 触发每周汇总（${bjDate} 周一 09:00 北京时间）`);
      await sendWeeklyReport();
    } catch (e: any) {
      console.error('[WeeklyReport] 周报发送失败:', e.message);
    }
  }, 60_000);
}

// ===================== Larus 辅助函数 =====================
function loadLarusConfig(): { cookie: string; cacheHours: number } | null {
  try {
    if (!fs.existsSync(larusConfigPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(larusConfigPath, 'utf-8'));
    return cfg.cookie ? cfg : null;
  } catch { return null; }
}

function saveLarusConfig(data: any): void {
  try {
    if (fs.statSync(larusConfigPath).isDirectory()) {
      fs.rmSync(larusConfigPath, { recursive: true, force: true });
    }
  } catch { /* 文件不存在或非目录，正常继续 */ }
  fs.writeFileSync(larusConfigPath, JSON.stringify(data, null, 2), 'utf-8');
}

function loadLarusData(): any | null {
  try {
    if (!fs.existsSync(larusDataPath)) return null;
    return JSON.parse(fs.readFileSync(larusDataPath, 'utf-8'));
  } catch { return null; }
}

function saveLarusData(data: any): void {
  try {
    if (fs.statSync(larusDataPath).isDirectory()) {
      fs.rmSync(larusDataPath, { recursive: true, force: true });
    }
  } catch { /* 文件不存在或非目录，正常继续 */ }
  fs.writeFileSync(larusDataPath, JSON.stringify(data, null, 2), 'utf-8');
}

// ─── Larus LOA 共享工具 ──────────────────────────────────────────────────────

async function downloadLarusLoa(
  loaPath: string,
  cookie: string,
): Promise<{ buffer: Buffer; fileName: string } | null> {
  const upstream = await fetch(`https://erp.larus.net${loaPath}`, {
    headers: { Cookie: cookie, Referer: 'https://erp.larus.net/ipv4/manage-leased-ips', 'User-Agent': 'Mozilla/5.0' },
  });
  if (!upstream.ok) return null;
  const buffer = Buffer.from(await upstream.arrayBuffer());
  const contentDisp = upstream.headers.get('content-disposition') || '';
  const fnMatch = contentDisp.match(/filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/);
  const fileName = fnMatch?.[1]?.replace(/['"]/g, '') || `loa_larus.pdf`;
  return { buffer, fileName };
}

async function uploadLoaToCds(
  buffer: Buffer,
  fileName: string,
  cidr: string,
  asn: string,
): Promise<{ ok: boolean; message?: string }> {
  const cdsPort = loadCdsConfig()?.port || 9010;
  const boundary = `----FormBoundary${crypto.randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  const field = (name: string, value: string) =>
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  field('cidr', cidr);
  if (asn) field('asn', asn);
  field('permanent', '1');
  parts.push(Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/pdf\r\n\r\n`),
    buffer,
    Buffer.from('\r\n'),
  ]));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const formData = Buffer.concat(parts);
  try {
    const r = await fetch(`http://127.0.0.1:${cdsPort}/api/loa/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(formData.length),
        'X-Internal-Token': CDS_INTERNAL_TOKEN,
      },
      body: formData,
    });
    const j = await r.json() as any;
    return j.ok ? { ok: true } : { ok: false, message: j.error || '上传失败' };
  } catch (e: any) {
    return { ok: false, message: e.message };
  }
}

interface SyncLoaResult {
  cidr: string; asn: string; loaPath: string; ok: boolean; message?: string;
}

async function checkLoaExistsInCds(cidr: string, asn: string): Promise<boolean> {
  try {
    const cdsPort = loadCdsConfig()?.port || 9010;
    const params = new URLSearchParams({ cidr });
    if (asn) params.set('asn', asn);
    const r = await fetch(`http://127.0.0.1:${cdsPort}/api/loa/status?${params}`, {
      headers: { 'X-Internal-Token': CDS_INTERNAL_TOKEN },
    });
    const j = await r.json() as any;
    return !!(j.ok && j.ready);
  } catch {
    return false;
  }
}

async function syncAllLarusLoaToCds(): Promise<{ total: number; synced: number; skipped: number; failed: number; results: SyncLoaResult[] }> {
  const cache = loadLarusData();
  const cfg = loadLarusConfig();
  if (!cache?.items?.length || !cfg) return { total: 0, synced: 0, skipped: 0, failed: 0, results: [] };

  const tasks: Array<{ cidr: string; asn: string; loaPath: string }> = [];
  for (const item of cache.items) {
    const allocs: any[] = Array.isArray(item.allocations) ? item.allocations : [];
    if (allocs.length) {
      for (const a of allocs) {
        if (a.loa_path) tasks.push({ cidr: item.ip_cidr, asn: String(a.asn ?? ''), loaPath: a.loa_path });
      }
    } else if (item.loa_path) {
      tasks.push({ cidr: item.ip_cidr, asn: item.asn ? String(item.asn) : '', loaPath: item.loa_path });
    }
  }

  const results: SyncLoaResult[] = await Promise.all(tasks.map(async task => {
    try {
      const exists = await checkLoaExistsInCds(task.cidr, task.asn);
      if (exists) return { ...task, ok: true, skipped: true, message: '已存在，跳过' };
      const dl = await downloadLarusLoa(task.loaPath, cfg.cookie);
      if (!dl) return { ...task, ok: false, message: '从 Larus 下载失败' };
      const up = await uploadLoaToCds(dl.buffer, dl.fileName, task.cidr, task.asn);
      return { ...task, ok: up.ok, message: up.message };
    } catch (e: any) {
      return { ...task, ok: false, message: e.message };
    }
  }));

  return {
    total: results.length,
    synced: results.filter(r => r.ok && !(r as any).skipped).length,
    skipped: results.filter(r => (r as any).skipped).length,
    failed: results.filter(r => !r.ok).length,
    results,
  };
}

/** 将 IPXO 所有 active 服务的 LOA 同步到首都在线宣告系统（CDS） */
async function syncAllIpxoLoaToCds(): Promise<{ total: number; synced: number; skipped: number; failed: number }> {
  const cache = loadIpxoCache();
  if (!cache?.services?.data?.length) return { total: 0, synced: 0, skipped: 0, failed: 0 };
  const cdsCfg = loadCdsConfig();
  if (!cdsCfg) return { total: 0, synced: 0, skipped: 0, failed: 0 };
  const cdsPort = cdsCfg.port || 9010;

  // 收集所有 active 服务的 CIDR + ASN 组合
  const tasks: Array<{ cidr: string; asn: string }> = [];
  for (const svc of cache.services.data) {
    const bs = svc.billing_service;
    if (!bs?.address || bs.cidr == null) continue;
    if ((bs.status || '').toLowerCase() !== 'active') continue;
    const cidr = `${bs.address}/${bs.cidr}`;
    const activeLoas: any[] = ((svc.loa as any[]) || [])
      .filter((l: any) => l.asn && (l.status || '').toLowerCase() === 'active');
    if (activeLoas.length > 0) {
      for (const l of activeLoas) {
        tasks.push({ cidr, asn: String(l.asn) });
      }
    } else {
      // 没有 active LOA 则跳过（没有 LOA 可同步）
      continue;
    }
  }

  if (tasks.length === 0) return { total: 0, synced: 0, skipped: 0, failed: 0 };

  let synced = 0;
  let skipped = 0;
  let failed = 0;

  // 并发执行，并发度限制 5
  const concurrency = 5;
  for (let i = 0; i < tasks.length; i += concurrency) {
    const batch = tasks.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map(async (task) => {
      try {
        const exists = await checkLoaExistsInCds(task.cidr, task.asn);
        if (exists) { skipped++; return; }

        // 调用 CDS Flask 的 fetch-ipxo 端点拉取 LOA
        const r = await fetch(`http://127.0.0.1:${cdsPort}/api/loa/fetch-ipxo`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Token': CDS_INTERNAL_TOKEN,
          },
          body: JSON.stringify({ cidr: task.cidr, asn: task.asn, permanent: true }),
        });
        const j = await r.json() as any;
        if (j.ok) {
          synced++;
        } else {
          console.warn(`[IpxoLoa] ${task.cidr} ASN${task.asn} 拉取失败: ${j.error || '未知错误'}`);
          failed++;
        }
      } catch (e: any) {
        console.warn(`[IpxoLoa] ${task.cidr} ASN${task.asn} 异常: ${e.message}`);
        failed++;
      }
    }));
  }

  return { total: tasks.length, synced, skipped, failed };
}

/**
 * 删除已退租 IP 段（IPXO/Larus）对应的 LOA 文件。
 * 扫描 ip-data.json 中 renewalStatus 为 cancelled/refunded 且来自 API 同步的段，
 * 检查 CDS 中是否存在对应 LOA，存在则删除（permanent + temp 均尝试）。
 */
async function cleanupRetiredLoaFiles(): Promise<{
  checked: number;
  deleted: number;
  failed: number;
  skippedAnnounced: number;
  details: Array<{ cidr: string; asn: string; ok: boolean; message?: string }>;
}> {
  const cdsCfg = loadCdsConfig();
  if (!cdsCfg) return { checked: 0, deleted: 0, failed: 0, skippedAnnounced: 0, details: [] };
  const cdsPort = cdsCfg.port || 9010;

  let localData: any = { ipSegments: [] };
  if (fs.existsSync(dataFilePath)) {
    try { localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8')); } catch { /* ignore */ }
  }
  const segments: any[] = localData.ipSegments || [];

  // 仍在首云 BYOIP 宣告列表中的 IP 段不能删 LOA —— LOA 就是宣告的授权凭证。
  // 退租标记可能在重新租用后未被重置（如购买日晚于取消日），此时删 LOA 会中断线上宣告。
  const announcedCidrs = new Set<string>();
  try {
    const r = await fetch(`http://127.0.0.1:${cdsPort}/api/byoip/list`, {
      headers: { 'X-Internal-Token': CDS_INTERNAL_TOKEN },
    });
    const j = await r.json() as any;
    for (const item of (j?.items || [])) {
      if (item?.cidr) announcedCidrs.add(String(item.cidr).trim());
    }
  } catch {
    // 拿不到宣告列表时保守跳过整轮清理，避免误删
    console.warn('[LoaCleanup] 无法获取 BYOIP 宣告列表，本轮跳过清理');
    return { checked: 0, deleted: 0, failed: 0, skippedAnnounced: 0, details: [] };
  }

  // 收集退租段的 CIDR + ASN 组合
  const retiredPairs: Array<{ cidr: string; asn: string }> = [];
  let skippedAnnounced = 0;
  for (const seg of segments) {
    if (!seg.segment) continue;
    if (!['cancelled', 'refunded'].includes(seg.renewalStatus)) continue;
    if (!['ipxo_api', 'larus_api'].includes(seg.syncSource)) continue;
    if (announcedCidrs.has(seg.segment)) { skippedAnnounced++; continue; }

    const allAsns: string[] = [];
    if (seg.asn) allAsns.push(String(seg.asn));
    if (Array.isArray(seg.additionalAsns)) {
      for (const a of seg.additionalAsns) {
        if (a && !allAsns.includes(String(a))) allAsns.push(String(a));
      }
    }
    if (allAsns.length > 0) {
      for (const asn of allAsns) retiredPairs.push({ cidr: seg.segment, asn });
    } else {
      retiredPairs.push({ cidr: seg.segment, asn: '' });
    }
  }

  if (retiredPairs.length === 0) return { checked: 0, deleted: 0, failed: 0, skippedAnnounced, details: [] };
  if (skippedAnnounced > 0) {
    console.log(`[LoaCleanup] 跳过 ${skippedAnnounced} 个仍在首云宣告中的退租段（保留 LOA）`);
  }

  let deleted = 0;
  let failed = 0;
  const details: Array<{ cidr: string; asn: string; ok: boolean; message?: string }> = [];

  const concurrency = 5;
  for (let i = 0; i < retiredPairs.length; i += concurrency) {
    const batch = retiredPairs.slice(i, i + concurrency);
    await Promise.allSettled(batch.map(async (pair) => {
      try {
        const exists = await checkLoaExistsInCds(pair.cidr, pair.asn);
        if (!exists) return;

        for (const location of ['permanent', 'temp'] as const) {
          try {
            const r = await fetch(`http://127.0.0.1:${cdsPort}/api/loa/delete`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Internal-Token': CDS_INTERNAL_TOKEN,
              },
              body: JSON.stringify({ cidr: pair.cidr, asn: pair.asn, location }),
            });
            const j = await r.json() as any;
            if (j.ok) {
              deleted++;
              details.push({ ...pair, ok: true, message: `已删除 (${location})` });
              console.log(`[LoaCleanup] 已删除 ${pair.cidr} ASN${pair.asn || '(无)'} LOA (${location})`);
            }
          } catch { /* 某个目录不存在该文件，忽略 */ }
        }
      } catch (e: any) {
        failed++;
        details.push({ ...pair, ok: false, message: e.message });
        console.warn(`[LoaCleanup] ${pair.cidr} ASN${pair.asn || '(无)'} 删除失败: ${e.message}`);
      }
    }));
  }

  return { checked: retiredPairs.length, deleted, failed, skippedAnnounced, details };
}

function mergeLarusCookies(existing: string, setCookieHeaders: string[]): { cookie: string; changed: boolean } {
  const cookieMap = new Map<string, string>();
  const order: string[] = [];
  existing.split(/;\s*/).forEach(pair => {
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const name = pair.slice(0, eq).trim();
      if (!cookieMap.has(name)) order.push(name);
      cookieMap.set(name, pair.slice(eq + 1).trim());
    }
  });
  let changed = false;
  for (const sc of setCookieHeaders) {
    const mainPart = sc.split(';')[0].trim();
    const eq = mainPart.indexOf('=');
    if (eq <= 0) continue;
    const name = mainPart.slice(0, eq).trim();
    const value = mainPart.slice(eq + 1).trim();
    if (!name) continue;
    if (cookieMap.get(name) !== value) {
      if (!cookieMap.has(name)) order.push(name);
      cookieMap.set(name, value);
      changed = true;
    }
  }
  return { cookie: order.map(n => `${n}=${cookieMap.get(n)}`).join('; '), changed };
}

/**
 * 取 Larus 页面的 CSRF token。Larus 每个 ajax 写操作都带 X-CSRF-TOKEN，
 * token 随会话变化且不随 Cookie 持久化，故每次写操作前现取。
 */
async function fetchLarusCsrfToken(cookie: string): Promise<string> {
  const resp = await fetch('https://erp.larus.net/ipv4/manage-leased-ips', {
    headers: {
      Cookie: cookie,
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    },
  });
  const html = await resp.text();
  const m = html.match(/name="csrf-token"\s+content="([^"]+)"/);
  if (!m) throw new Error('未能从 Larus 页面提取 csrf-token');
  return m[1];
}

async function larusRequest(path: string, cookie: string, opts?: { method?: string; body?: any; formEncoded?: boolean; csrfToken?: string }): Promise<{ body: any; updatedCookie?: string }> {
  const method = opts?.method || 'GET';
  let reqBody: string | undefined;
  let ctHeader: Record<string, string> = {};
  if (opts?.body) {
    if (opts.formEncoded) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(opts.body as Record<string, string>)) {
        params.set(k, String(v ?? ''));
      }
      reqBody = params.toString();
      ctHeader = { 'Content-Type': 'application/x-www-form-urlencoded' };
    } else {
      reqBody = JSON.stringify(opts.body);
      ctHeader = { 'Content-Type': 'application/json' };
    }
  }
  const csrfHeader: Record<string, string> = opts?.csrfToken ? { 'X-CSRF-TOKEN': opts.csrfToken } : {};
  const fetchOpts: RequestInit = {
    method,
    redirect: 'manual',
    headers: {
      Cookie: cookie,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Origin: 'https://erp.larus.net',
      Referer: 'https://erp.larus.net/ipv4/manage-leased-ips',
      'X-Requested-With': 'XMLHttpRequest',
      ...csrfHeader,
      ...ctHeader,
    },
    ...(reqBody ? { body: reqBody } : {}),
  };
  const resp = await fetch(`https://erp.larus.net${path}`, fetchOpts);
  console.log(`[Larus] 请求 ${path} → HTTP ${resp.status} (content-type: ${resp.headers.get('content-type') || 'N/A'})`);
  // 检测重定向（Cookie 过期时 Larus 返回 302 跳转到登录页）
  if (resp.status >= 300 && resp.status < 400) {
    const location = resp.headers.get('location') || '';
    console.warn(`[Larus] 请求 ${path} 被重定向到 ${location}，Cookie 可能已过期`);
    throw new Error('Cookie 已过期（服务端返回重定向），请重新设置 Cookie');
  }
  // 自动续期：捕获 Set-Cookie 并合并
  let updatedCookie: string | undefined;
  try {
    const setCookies: string[] = (resp.headers as any).getSetCookie?.() || [];
    if (setCookies.length > 0) {
      const { cookie: merged, changed } = mergeLarusCookies(cookie, setCookies);
      if (changed) updatedCookie = merged;
    }
  } catch { /* ignore */ }
  if (!resp.ok) {
    let errDetail = '';
    try {
      const ct = resp.headers.get('content-type') || '';
      errDetail = ct.includes('json')
        ? JSON.stringify(await resp.json())
        : (await resp.text()).slice(0, 200);
    } catch { /* ignore */ }
    throw new Error(`Larus HTTP ${resp.status}${errDetail ? `: ${errDetail}` : ''}`);
  }
  const contentType = resp.headers.get('content-type') || '';
  const body = contentType.includes('json') ? await resp.json() as any : { _html: await resp.text() };
  return { body, updatedCookie };
}

async function fetchLarusIps(cookie: string): Promise<{ items: any[]; updatedCookie?: string }> {
  let latestCookie: string | undefined;
  const { body: first, updatedCookie: uc1 } = await larusRequest('/ipv4/lease-in/ip-list?page=1&limit=500', cookie);
  if (uc1) latestCookie = uc1;
  console.log(`[Larus] fetchLarusIps 首页响应: status=${first.status}, hasData=${!!first.data}, total=${first.data?.total}, lists=${first.data?.lists?.length}, _html=${!!first._html}, keys=${Object.keys(first).join(',')}`);
  if (!first.status) {
    const hint = first._html ? 'Cookie 已过期（返回了 HTML 登录页），请重新设置 Cookie' : (first.msg || 'Larus API 返回失败');
    throw new Error(hint);
  }
  const allItems: any[] = first.data?.lists || [];
  const total: number = first.data?.total || allItems.length;
  if (total > 500) {
    const pages = Math.ceil(total / 500);
    for (let page = 2; page <= pages; page++) {
      const { body, updatedCookie: uc } = await larusRequest(`/ipv4/lease-in/ip-list?page=${page}&limit=500`, latestCookie || cookie);
      if (uc) latestCookie = uc;
      const lists = body?.data?.lists || [];
      allItems.push(...lists);
    }
  }
  return { items: allItems, updatedCookie: latestCookie };
}

async function fetchLarusAllocationDetail(routeId: number, cookie: string): Promise<{
  allocations: Array<{ asn: string; loa_path: string | null; alloc_id: number }>;
  asn: string | null;
  loa_path: string | null;
  purchase_date: string | null;
  updatedCookie?: string;
}> {
  const { body, updatedCookie } = await larusRequest(`/ipv4/lease-in/allocation/${routeId}`, cookie);
  const lists: any[] = body?.data?.lists || [];
  const allocations = lists.map(item => ({
    asn: String(item.asn),
    loa_path: item.loa_file ? `/ipv4/contract/loa/${item.id}` : null,
    alloc_id: item.id,
  }));
  const first = allocations[0] ?? null;
  // 购买日期：取最早 LOA 的 created_at（unix 时间戳，秒）
  const sortedByCreated = [...lists].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  const earliestTs: number | undefined = sortedByCreated[0]?.created_at;
  const purchase_date = earliestTs ? new Date(earliestTs * 1000).toISOString().slice(0, 10) : null;
  return {
    allocations,
    asn: first?.asn ?? null,
    loa_path: first?.loa_path ?? null,
    purchase_date,
    updatedCookie,
  };
}

/**
 * 批量从 /ipv4/lease-in/order 拉取所有合同，返回 contractId → { purchase_date, expiry_date } 的 Map。
 * effect_date = 购买时间（Effective Date），expiration_date = 到期时间（Expiration Date）。
 */
async function fetchLarusContractList(cookie: string): Promise<Map<number, { purchase_date: string | null; expiry_date: string | null }>> {
  const result = new Map<number, { purchase_date: string | null; expiry_date: string | null }>();
  const tryParse = (ts: any): string | null => {
    if (!ts) return null;
    if (typeof ts === 'string' && ts.match(/^\d{4}-\d{2}-\d{2}/)) return ts.slice(0, 10);
    const num = Number(ts);
    if (!isNaN(num) && num > 0) return new Date(num * 1000).toISOString().slice(0, 10);
    return null;
  };
  const addLists = (lists: any[]) => {
    for (const item of lists) {
      if (!item?.id) continue;
      result.set(Number(item.id), {
        purchase_date: tryParse(item.effect_date) ?? null,
        expiry_date: tryParse(item.expiration_date) ?? null,
      });
    }
  };
  try {
    const { body: first } = await larusRequest('/ipv4/lease-in/order?page=1&limit=500', cookie);
    addLists(first?.data?.lists || []);
    const total: number = first?.data?.total || 0;
    if (total > 500) {
      const pages = Math.ceil(total / 500);
      for (let page = 2; page <= pages; page++) {
        const { body } = await larusRequest(`/ipv4/lease-in/order?page=${page}&limit=500`, cookie);
        addLists(body?.data?.lists || []);
      }
    }
  } catch { /* 批量失败时返回空 Map，调用方会回退到已缓存数据 */ }
  return result;
}

async function enrichLarusItems(
  items: any[],
  cookie: string,
  fallback?: Map<string, { allocations?: any[]; asn?: string; loa_path?: string; irr_data?: any; purchase_date?: string | null; expiry_date?: string | null }>,
): Promise<{ items: any[]; updatedCookie?: string }> {
  let latestCookie = cookie;
  const concurrency = 10;

  // 批量拉取所有合同日期（一次请求），避免每条 IP 单独调合同接口
  const contractDateMap = await fetchLarusContractList(latestCookie).catch(() => new Map<number, { purchase_date: string | null; expiry_date: string | null }>());
  console.log(`[Larus] 合同日期批量获取完成: ${contractDateMap.size} 条`);

  const results: any[] = [];
  const queue = [...items];
  async function worker() {
    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      try {
        const detail = await fetchLarusAllocationDetail(item.id, latestCookie);
        if (detail.updatedCookie) latestCookie = detail.updatedCookie;
        const prev = fallback?.get(String(item.id));
        const contractDates = contractDateMap.get(Number(item.contract_id)) ?? { purchase_date: null, expiry_date: null };
        const purchase_date = contractDates.purchase_date ?? prev?.purchase_date ?? null;
        const expiry_date = contractDates.expiry_date ?? prev?.expiry_date ?? null;
        results.push({
          ...item,
          allocations: detail.allocations,
          asn: detail.asn,
          loa_path: detail.loa_path,
          irr_data: prev?.irr_data ?? null,
          purchase_date,
          expiry_date,
        });
      } catch {
        const prev = fallback?.get(String(item.id));
        results.push(prev ? { ...item, ...prev } : item);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, worker));

  const order = new Map(items.map((it, i) => [it.id, i]));
  results.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return {
    items: results,
    updatedCookie: latestCookie !== cookie ? latestCookie : undefined,
  };
}

/**
 * 从 Larus 官网全量拉取 IP 列表并补全 allocation，结果落盘 larus-data.json。
 * 手动刷新接口与每日定时同步共用，保证两条路径拿到的是同一份数据。
 * 拉取失败时直接抛出，由调用方决定是否降级到旧缓存。
 */
async function refreshLarusCacheFromRemote(cfg: { cookie: string }): Promise<{ payload: { cachedAt: string; items: any[] }; cookieRenewed: boolean }> {
  let cookie = cfg.cookie;
  console.log(`[Larus] 开始刷新 IP 列表（cookie 前 20 字符: ${cookie.slice(0, 20)}...）`);
  // 旧缓存按 id 建索引，供 enrich 单条失败时回填 ASN/LOA
  const prevCache = loadLarusData();
  const fallback = new Map<string, any>(
    (prevCache?.items || []).map((it: any) => [String(it.id), it]),
  );
  const result = await fetchLarusIps(cookie);
  let cookieRenewed = false;
  if (result.updatedCookie) {
    cookie = result.updatedCookie;
    saveLarusConfig({ ...cfg, cookie });
    cookieRenewed = true;
  }
  // 全量补全 allocation（每次刷新都请求所有 item 的 ASN/LOA，保证数据最新）
  const { items: enrichedItems, updatedCookie: enrichCookie } = await enrichLarusItems(result.items, cookie, fallback);
  console.log(`[Larus] enrich 完成: 共 ${result.items.length} 条`);
  if (enrichCookie) {
    saveLarusConfig({ ...cfg, cookie: enrichCookie });
    cookieRenewed = true;
  }
  const payload = { cachedAt: new Date().toISOString(), items: enrichedItems };
  saveLarusData(payload);
  return { payload, cookieRenewed };
}

/**
 * 每 30 分钟向 Larus 发一次轻量请求，防止 larus_session 因长期不访问而过期。
 * 若响应携带 Set-Cookie，自动合并并持久化，保持 remember_web token 持续续期。
 */
function startLarusKeepAlive(): void {
  const INTERVAL_MS = 30 * 60 * 1000;
  const ping = async () => {
    const cfg = loadLarusConfig();
    if (!cfg) return;
    try {
      const { updatedCookie } = await larusRequest('/ipv4/lease-in/ip-list?page=1&limit=1', cfg.cookie);
      if (updatedCookie) {
        saveLarusConfig({ ...cfg, cookie: updatedCookie });
        console.log('[Larus] KeepAlive: Session 已自动续期');
      } else {
        console.log('[Larus] KeepAlive: Session 有效');
      }
    } catch (e: any) {
      console.warn('[Larus] KeepAlive: 请求失败，', e.message);
    }
  };
  // 启动后 5 秒先 ping 一次，确认当前 session 是否有效
  setTimeout(ping, 5000);
  setInterval(ping, INTERVAL_MS);
  console.log('[Larus] KeepAlive 已启动（每 30 分钟保活一次）');
}

/**
 * 每天 00:00 北京时间自动刷新上游缓存并同步 IP 段到 ip-data.json。
 * IPXO 与 Larus 两条链路各自独立判断配置与「当日已执行」标记：
 * 两者共用同一个 tick，但不共用守卫，任一侧未配置或失败都不影响另一侧。
 */
function startIpxoCacheRefreshScheduler(): void {
  console.log('[IpxoCache] 每日自动刷新任务已启动，将在每天 00:00 北京时间执行...');

  let lastRefreshDate = '';
  let lastLarusSyncDate = '';
  let lastLoaCleanupDate = '';
  let lastDulvoraSyncDate = '';

  setInterval(async () => {
    try {
      const now = new Date();
      const bjOffset = 8 * 60 * 60 * 1000;
      const bjNow = new Date(now.getTime() + bjOffset);
      const bjDate = bjNow.toISOString().slice(0, 10);
      const bjHour = bjNow.getUTCHours();
      const bjMinute = bjNow.getUTCMinutes();

      // 只在每天 00:00~00:04 之间的 tick 触发；两端各自记自己的日期，避免互相顶掉
      if (bjHour !== 0 || bjMinute > 4) return;

      // 收集各阶段结果用于 Webhook 汇总通知
      const reportLines: string[] = [];
      let hasChanges = false;
      let hasFailures = false;

      // ── IPXO ──────────────────────────────────────────────────────
      if (loadIpxoConfig() && lastRefreshDate !== bjDate) {
        try {
          console.log(`[IpxoCache] 开始每日自动刷新缓存（${bjDate} 00:00 北京时间）...`);
          const { servicesCount, invoicesCount } = await refreshIpxoCache();
          lastRefreshDate = bjDate;
          console.log(`[IpxoCache] 缓存刷新完成：${servicesCount} 条服务，${invoicesCount} 条发票`);

          const syncResult = await autoSyncLeasedFromCache();
          if (syncResult.addedCount > 0 || syncResult.cancelledCount > 0 || syncResult.updatedCount > 0) {
            console.log(`[IpxoCache] 自动同步完成：新增 ${syncResult.addedCount} 条，取消 ${syncResult.cancelledCount} 条，更新 ${syncResult.updatedCount} 条`);
            reportLines.push(`🔵 IPXO 同步：新增 ${syncResult.addedCount}，取消 ${syncResult.cancelledCount}，更新 ${syncResult.updatedCount}`);
            hasChanges = true;
          } else {
            console.log('[IpxoCache] 自动同步完成：无变化');
            reportLines.push('🔵 IPXO 同步：无变化');
          }

          // IPXO LOA 同步到首都在线
          try {
            const loaR = await syncAllIpxoLoaToCds();
            if (loaR.synced > 0 || loaR.failed > 0) {
              console.log(`[IpxoLoa] LOA 同步到 CDS：共 ${loaR.total} 条，同步 ${loaR.synced}，跳过 ${loaR.skipped}，失败 ${loaR.failed}`);
              reportLines.push(`   LOA→CDS：同步 ${loaR.synced}，跳过 ${loaR.skipped}，失败 ${loaR.failed}`);
              if (loaR.synced > 0) hasChanges = true;
              if (loaR.failed > 0) hasFailures = true;
            } else {
              reportLines.push(`   LOA→CDS：无需同步（共 ${loaR.total} 条已存在）`);
            }
          } catch (loaErr: any) {
            console.error('[IpxoLoa] LOA 同步失败:', loaErr.message);
            reportLines.push(`   LOA→CDS：❌ 失败 - ${loaErr.message}`);
            hasFailures = true;
          }
        } catch (e: any) {
          console.error('[IpxoCache] 每日缓存刷新失败:', e.message);
          reportLines.push(`🔵 IPXO：❌ 刷新失败 - ${e.message}`);
          hasFailures = true;
        }
      }

      // ── Larus ─────────────────────────────────────────────────────
      if (lastLarusSyncDate !== bjDate) {
        lastLarusSyncDate = bjDate;
        try {
          const larusCfg = loadLarusConfig();
          if (larusCfg) {
            await refreshLarusCacheFromRemote(larusCfg);
          } else {
            console.warn('[LarusSync] Cookie 未配置，无法从官网刷新，改用已有缓存同步');
          }
        } catch (refreshErr: any) {
          console.error('[LarusSync] 刷新失败，改用缓存同步:', refreshErr.message);
        }
        try {
          const r = await autoSyncFromLarusCache();
          if (r.addedCount > 0 || r.updatedCount > 0 || r.cancelledCount > 0) {
            console.log(`[LarusSync] 同步完成：新增 ${r.addedCount} 条，更新 ${r.updatedCount} 条，取消 ${r.cancelledCount} 条`);
            reportLines.push(`🟣 Larus 同步：新增 ${r.addedCount}，更新 ${r.updatedCount}，取消 ${r.cancelledCount}`);
            hasChanges = true;
          } else {
            console.log('[LarusSync] 同步完成：无变化');
            reportLines.push('🟣 Larus 同步：无变化');
          }

          // Larus LOA 同步到首都在线
          try {
            const loaR = await syncAllLarusLoaToCds();
            if (loaR.synced > 0 || loaR.failed > 0) {
              console.log(`[LarusLoa] LOA 同步到 CDS：共 ${loaR.total} 条，同步 ${loaR.synced}，跳过 ${loaR.skipped}，失败 ${loaR.failed}`);
              reportLines.push(`   LOA→CDS：同步 ${loaR.synced}，跳过 ${loaR.skipped}，失败 ${loaR.failed}`);
              if (loaR.synced > 0) hasChanges = true;
              if (loaR.failed > 0) hasFailures = true;
            } else {
              reportLines.push(`   LOA→CDS：无需同步（共 ${loaR.total} 条已存在）`);
            }
          } catch (loaErr: any) {
            console.error('[LarusLoa] LOA 同步失败:', loaErr.message);
            reportLines.push(`   LOA→CDS：❌ 失败 - ${loaErr.message}`);
            hasFailures = true;
          }
        } catch (e: any) {
          console.error('[LarusSync] 同步失败:', e.message);
          reportLines.push(`🟣 Larus：❌ 同步失败 - ${e.message}`);
          hasFailures = true;
        }
      }

      // ── Dulvora 下架日期同步（资源运维平台）─────────────────────────
      if (lastDulvoraSyncDate !== bjDate) {
        lastDulvoraSyncDate = bjDate;
        try {
          const r = await autoSyncArchivedDates();
          if (r.updatedCount > 0 || r.multiPurchaseCount > 0 || r.addedCount > 0 || r.fieldSyncCount > 0) {
            const parts: string[] = [];
            if (r.updatedCount) parts.push(`下架 ${r.updatedCount}`);
            if (r.multiPurchaseCount) parts.push(`多购 ${r.multiPurchaseCount}`);
            if (r.addedCount) parts.push(`新增 ${r.addedCount}`);
            if (r.fieldSyncCount) parts.push(`字段 ${r.fieldSyncCount}`);
            console.log(`[DulvoraSync] 同步完成：${parts.join('，')}`);
            reportLines.push(`🟠 资源运维同步：${parts.join('，')}`);
            hasChanges = true;
          } else {
            console.log('[DulvoraSync] 同步完成：无变化');
            reportLines.push('🟠 资源运维同步：无变化');
          }
        } catch (e: any) {
          console.error('[DulvoraSync] 同步失败:', e.message);
          reportLines.push(`🟠 资源运维：❌ 同步失败 - ${e.message}`);
          hasFailures = true;
        }
      }

      // ── 已退租 IP 段 LOA 清理 ─────────────────────────────────────
      if (lastLoaCleanupDate !== bjDate) {
        lastLoaCleanupDate = bjDate;
        try {
          const cr = await cleanupRetiredLoaFiles();
          const skipMsg = cr.skippedAnnounced > 0 ? `，跳过宣告中 ${cr.skippedAnnounced} 个` : '';
          if (cr.deleted > 0 || cr.failed > 0) {
            console.log(`[LoaCleanup] 退租 LOA 清理完成：检查 ${cr.checked} 个，删除 ${cr.deleted} 个，失败 ${cr.failed} 个${skipMsg}`);
            reportLines.push(`🗑️ LOA 清理：删除 ${cr.deleted}，失败 ${cr.failed}（共检查 ${cr.checked}${skipMsg}）`);
            hasChanges = true;
            if (cr.failed > 0) hasFailures = true;
          } else {
            console.log(`[LoaCleanup] 退租 LOA 清理完成：检查 ${cr.checked} 个，无需清理${skipMsg}`);
          }
        } catch (e: any) {
          console.error('[LoaCleanup] 退租 LOA 清理失败:', e.message);
          reportLines.push(`🗑️ LOA 清理：❌ 失败 - ${e.message}`);
          hasFailures = true;
        }
      }

      // ── Google Chat Webhook 汇总通知 ──────────────────────────────
      if (reportLines.length > 0 && (hasChanges || hasFailures)) {
        try {
          const notifyCfg = loadNotifyConfig();
          if (notifyCfg?.googleChatWebhook) {
            const icon = hasFailures ? '⚠️' : '✅';
            const chatText = `${icon} 每日 IP 段同步报告（${bjDate}）\n\n${reportLines.join('\n')}`;
            await sendChatMessage(notifyCfg.googleChatWebhook, chatText);
            console.log('[DailySync] 同步报告已发送到 Google Chat');
          }
        } catch (chatErr: any) {
          console.error('[DailySync] Google Chat 通知发送失败:', chatErr.message);
        }
      }
    } catch (e: any) {
      console.error('[IpxoCache] 每日缓存刷新失败:', e.message);
    }
  }, 60_000);
}

/** 清理 backups/ 目录中超过两个月的备份文件，返回已删除的文件名列表 */
function cleanupOldBackups(backupDir: string): string[] {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 1);
  const deleted: string[] = [];
  try {
    const files = fs.readdirSync(backupDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const m = file.match(/-(\d{4}-\d{2}-\d{2})\.json$/);
      if (!m) continue;
      const d = new Date(m[1]);
      if (!isNaN(d.getTime()) && d < cutoff) {
        fs.unlinkSync(path.join(backupDir, file));
        deleted.push(file);
      }
    }
  } catch (e: any) {
    console.error('[Backup] 清理旧备份失败:', e.message);
  }
  return deleted;
}

/** 定时备份任务：每天 03:00 北京时间备份所有数据文件，文件名含前一天日期 */
function startBackupScheduler(): void {
  console.log('[Backup] 定时备份任务已启动，每分钟检查一次...');

  setInterval(async () => {
    try {
      const cfg = loadNotifyConfig();
      // backupEnabled 默认为 true（未设置时也执行备份）
      if (cfg?.backupEnabled === false) return;

      const now = Date.now();
      const bjTime = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(now));
      const bjDate = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date(now)).replace(/\//g, '-');

      // 只在 03:00 触发，且当天未备份过
      if (bjTime !== '03:00') return;
      if (cfg?.lastBackupDate === bjDate) return;

      // 前一天日期作为文件名后缀
      const prevDay = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date(now - 86400_000)).replace(/\//g, '-');

      // 备份目录
      const backupDir = path.resolve(__dirname, 'backups');
      if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });

      const filesToBackup: Record<string, string> = {
        'ip-data': dataFilePath,
        'users': path.resolve(__dirname, 'users.json'),
        'notify-config': notifyConfigPath,
        'ipxo-config': path.resolve(__dirname, 'ipxo-config.json'),
        'asn-standby-groups': path.resolve(__dirname, 'asn-standby-groups.json'),
        'ipxo-upcoming-status': upcomingStatusPath,
        'ipxo-cache': ipxoCachePath,
        'zen-config': zenConfigFilePath,
        'platform-settings': platformSettingsPath,
        'cds-config': cdsConfigFilePath,
        'larus-config': larusConfigPath,
        'larus-data': larusDataPath,
        'ab-tags': abTagsFilePath,
        'local-cart': path.resolve(__dirname, 'local-cart.json'),
        'ssh-servers': sshServersPath,
        'sync-servers': syncServersPath,
        'isp-data-cache': path.resolve(__dirname, 'isp-data-cache.json'),
        'isp-fields': path.resolve(__dirname, 'isp-fields.json'),
      };

      const backed: string[] = [];
      for (const [name, filePath] of Object.entries(filesToBackup)) {
        if (fs.existsSync(filePath)) {
          const dest = path.join(backupDir, `${name}-${prevDay}.json`);
          fs.copyFileSync(filePath, dest);
          backed.push(name);
        }
      }

      console.log(`[Backup] 备份完成：${prevDay}，已备份 ${backed.length} 个文件`);

      // 清理超过两个月的旧备份
      const cleanedFiles = cleanupOldBackups(backupDir);
      if (cleanedFiles.length > 0) {
        console.log(`[Backup] 已清理 ${cleanedFiles.length} 个过期备份文件`);
      }

      // 更新备份时间记录
      const updated = loadNotifyConfig();
      if (updated) {
        updated.lastBackupAt = new Date().toISOString();
        updated.lastBackupDate = bjDate;
        saveNotifyConfig(updated);
      }

      // 发送 Google Chat 通知（如果已配置）
      if (cfg?.googleChatWebhook) {
        const cleanupLine = cleanedFiles.length > 0
          ? `\n🗑️ 已清理过期备份：${cleanedFiles.length} 个文件（超过 1 个月）`
          : '';
        const chatText = `✅ 数据备份完成\n时间：${bjDate} 03:00（北京时间）\n备份日期：${prevDay}\n文件：${backed.join('、')}\n共 ${backed.length} 个文件已备份到 backups/ 目录${cleanupLine}`;
        const chatPayload = JSON.stringify({ text: chatText });
        try {
          await new Promise<void>((resolve, reject) => {
            const webhookUrl = new URL(cfg.googleChatWebhook!);
            const req = https.request({
              hostname: webhookUrl.hostname,
              path: webhookUrl.pathname + webhookUrl.search,
              method: 'POST',
              headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Content-Length': Buffer.byteLength(chatPayload) },
            }, (res) => { res.resume(); resolve(); });
            req.on('error', reject);
            req.write(chatPayload);
            req.end();
          });
        } catch (e: any) {
          console.error('[Backup] 备份通知发送失败:', e.message);
        }
      }
    } catch (e: any) {
      console.error('[Backup] 定时备份异常:', e.message);
    }
  }, 60_000);
}

interface IpxoConfig {
  clientId: string;
  clientSecret: string;
  companyUuid: string;
}

/** IPXO 缓存数据结构 */
interface IpxoCache {
  cachedAt: string;
  services: { data: any[]; meta: any };
  invoices: { data: any[]; meta: any };
  upcoming: any[];
}

function loadIpxoConfig(): IpxoConfig | null {
  try {
    if (fs.existsSync(ipxoConfigPath)) {
      return JSON.parse(fs.readFileSync(ipxoConfigPath, 'utf-8'));
    }
  } catch (e) {
    console.error('[IPXO] Load config error:', e);
  }
  return null;
}

function saveIpxoConfig(config: IpxoConfig): void {
  fs.writeFileSync(ipxoConfigPath, JSON.stringify(config, null, 2), 'utf-8');
}

function loadIpxoCache(): IpxoCache | null {
  try {
    if (fs.existsSync(ipxoCachePath)) {
      return JSON.parse(fs.readFileSync(ipxoCachePath, 'utf-8'));
    }
  } catch (e) {
    console.error('[IPXO] Load cache error:', e);
  }
  return null;
}

function saveIpxoCache(cache: IpxoCache): void {
  fs.writeFileSync(ipxoCachePath, JSON.stringify(cache, null, 2), 'utf-8');
  console.log(`[IPXO] 缓存已更新: ${cache.cachedAt}`);
}

/** 城市名英转中映射（ZEC/BMC region/zone 标签翻译共用） */
const CITY_CN: Record<string, string> = {
  'Frankfurt': '法兰克福', 'Los Angeles': '洛杉矶', 'Hong Kong': '香港',
  'Singapore': '新加坡', 'Tokyo': '东京', 'Seoul': '首尔',
  'Mumbai': '孟买', 'Jakarta': '雅加达', 'Bangkok': '曼谷',
  'Manila': '马尼拉', 'Taipei': '台北', 'London': '伦敦',
  'Amsterdam': '阿姆斯特丹', 'Paris': '巴黎', 'Dallas': '达拉斯',
  'Washington': '华盛顿', 'Chicago': '芝加哥', 'Miami': '迈阿密',
  'New York': '纽约', 'San Jose': '圣何塞', 'Seattle': '西雅图',
  'São Paulo': '圣保罗', 'Sao Paulo': '圣保罗', 'Sydney': '悉尼',
  'Johannesburg': '约翰内斯堡', 'Dubai': '迪拜', 'Istanbul': '伊斯坦布尔',
  'Moscow': '莫斯科', 'Riyadh': '利雅得', 'Lagos': '拉各斯',
  'Kuala Lumpur': '吉隆坡', 'Ho Chi Minh': '胡志明', 'Dhaka': '达卡',
  'Guangzhou': '广州', 'Shanghai': '上海', 'Shenzhen': '深圳',
  'Beijing': '北京', 'Osaka': '大阪', 'Chennai': '钦奈',
  'Silicon Valley': '硅谷', 'Phoenix': '凤凰城',
  'Helsinki': '赫尔辛基', 'Marseille': '马赛', 'Taipei City': '台北',
};
function toChinese(label: string): string {
  if (!label) return label;
  for (const [en, cn] of Object.entries(CITY_CN)) {
    if (label.includes(en)) return label.replace(en, cn);
  }
  return label;
}

/** 缓存 IPXO OAuth2 access_token */
let ipxoTokenCache: { token: string; expiresAt: number } | null = null;

async function getIpxoAccessToken(): Promise<string> {
  if (ipxoTokenCache && Date.now() < ipxoTokenCache.expiresAt - 60000) {
    return ipxoTokenCache.token;
  }
  const config = loadIpxoConfig();
  if (!config) throw new Error('IPXO API 配置尚未设置');

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: config.clientId,
    client_secret: config.clientSecret,
    scope: 'billing',
  }).toString();

  const result: any = await new Promise((resolve, reject) => {
    const req = https.request('https://hydra.ipxo.com/oauth2/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: 30000,
    }, (apiRes) => {
      let data = '';
      apiRes.on('data', (c) => { data += c.toString(); });
      apiRes.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error('Token response parse error: ' + data)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Token request timeout')); });
    req.write(body);
    req.end();
  });

  if (!result.access_token) throw new Error('获取 token 失败: ' + JSON.stringify(result));
  ipxoTokenCache = { token: result.access_token, expiresAt: Date.now() + (result.expires_in ?? 86399) * 1000 };
  return result.access_token;
}

/** 代理调用 IPXO API；401 时自动刷新 token 重试一次 */
async function callIpxoApi(urlPath: string): Promise<any> {
  async function doGet(): Promise<any> {
    const token = await getIpxoAccessToken();
    const config = loadIpxoConfig()!;
    const fullUrl = `https://apigw.ipxo.com${urlPath.replace('{tenant_uuid}', config.companyUuid)}`;

    return new Promise((resolve, reject) => {
      const urlObj = new URL(fullUrl);
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
        },
        timeout: 30000,
      }, (apiRes) => {
        let data = '';
        apiRes.on('data', (c) => { data += c.toString(); });
        apiRes.on('end', () => {
          try { resolve({ status: apiRes.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: apiRes.statusCode, body: data }); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('IPXO API timeout')); });
      req.end();
    });
  }

  const result = await doGet();
  if (result.status === 401) {
    console.log('[IPXO] GET 收到 401，清除 token 缓存并重试');
    ipxoTokenCache = null;
    return doGet();
  }
  return result;
}

/** DELETE 请求版本，用于移除 LOA 等操作；401 时自动刷新 token 重试一次 */
async function callIpxoApiDelete(urlPath: string): Promise<any> {
  async function doDelete(): Promise<any> {
    const token = await getIpxoAccessToken();
    const config = loadIpxoConfig()!;
    const fullUrl = `https://apigw.ipxo.com${urlPath.replace('{tenant_uuid}', config.companyUuid)}`;
    return new Promise((resolve, reject) => {
      const urlObj = new URL(fullUrl);
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
        },
        timeout: 30000,
      }, (apiRes) => {
        let data = '';
        apiRes.on('data', (c) => { data += c.toString(); });
        apiRes.on('end', () => {
          try { resolve({ status: apiRes.statusCode, body: data ? JSON.parse(data) : {} }); }
          catch { resolve({ status: apiRes.statusCode, body: data }); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('IPXO API timeout')); });
      req.end();
    });
  }

  const result = await doDelete();
  if (result.status === 401) {
    console.log('[IPXO] DELETE 收到 401，清除 token 缓存并重试');
    ipxoTokenCache = null;
    return doDelete();
  }
  return result;
}

/** POST 请求版本，用于购物车添加等写操作；401 时自动刷新 token 重试一次 */
async function callIpxoApiPost(urlPath: string, bodyJson: string): Promise<any> {
  async function doPost(): Promise<any> {
    const token = await getIpxoAccessToken();
    const config = loadIpxoConfig()!;
    const fullUrl = `https://apigw.ipxo.com${urlPath.replace('{tenant_uuid}', config.companyUuid)}`;
    console.log(`[IPXO] POST ${fullUrl.replace(/\/public\/[^/]+\//, '/public/***/')} body=${bodyJson.slice(0, 120)}`);

    return new Promise((resolve, reject) => {
      const urlObj = new URL(fullUrl);
      const bodyBuf = Buffer.from(bodyJson, 'utf-8');
      const req = https.request({
        hostname: urlObj.hostname,
        path: urlObj.pathname + urlObj.search,
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length,
        },
        timeout: 30000,
      }, (apiRes) => {
        let data = '';
        apiRes.on('data', (c) => { data += c.toString(); });
        apiRes.on('end', () => {
          console.log(`[IPXO] POST 响应: HTTP ${apiRes.statusCode} headers=${JSON.stringify(apiRes.headers).slice(0, 300)} body=${data.slice(0, 200) || '(空)'}`);
          try { resolve({ status: apiRes.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: apiRes.statusCode, body: data }); }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('IPXO API timeout')); });
      req.write(bodyBuf);
      req.end();
    });
  }

  const result = await doPost();
  if (result.status === 401) {
    console.log('[IPXO] POST 收到 401，清除 token 缓存并重试');
    ipxoTokenCache = null;
    return doPost();
  }
  return result;
}

// 开发服务器与 vite preview 共用（否则 preview / 仅静态托管时 /api 会回退为 index.html，登录报 Unexpected token '<'）
let dataPersistenceGuardsRegistered = false;

function installDataPersistenceMiddlewares(server: { middlewares: any }, isPreview = false) {
  if (!dataPersistenceGuardsRegistered) {
    dataPersistenceGuardsRegistered = true;
    process.on('unhandledRejection', (reason, promise) => {
      console.error('[unhandledRejection]', reason);
    });
    process.on('uncaughtException', (err) => {
      console.error('[uncaughtException]', err);
    });
  }

  // ─── IP+端口访问限制（最高优先级，所有请求通过此处）────────────────────
  server.middlewares.use((req: any, res: any, next: any) => {
    const host = (req.headers.host || '').split(':')[0];
    const isIpHost = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    if (isIpHost) {
      const settings = loadPlatformSettings();
      if (settings.restrict_ip_access) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<!DOCTYPE html><html><head><meta charset="utf-8"><title>访问受限</title></head><body style="font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0f172a"><div style="text-align:center;color:#fff"><h2 style="font-size:24px;margin-bottom:12px">访问受限</h2><p style="color:rgba(255,255,255,0.6)">请通过域名访问本系统</p></div></body></html>');
        return;
      }
    }
    next();
  });

  // ─── GET/POST /api/admin/platform-settings ───────────────────────────
  server.middlewares.use('/api/admin/platform-settings', async (req: any, res: any, next: any) => {
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    res.setHeader('Content-Type', 'application/json');
    const session = getTokenSession(req);
    if (!session || session.role !== 'admin') {
      res.statusCode = 403;
      res.end(JSON.stringify({ success: false, message: '无权限' }));
      return;
    }
    if (req.method === 'GET') {
      res.end(JSON.stringify({ success: true, settings: loadPlatformSettings() }));
      return;
    }
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: any) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
          const current = loadPlatformSettings();
          const updated = { ...current, ...body };
          savePlatformSettings(updated);
          logAudit(req, session.userId, session.username, session.role, 'platform_settings.update', 'platform-settings', body);
          res.end(JSON.stringify({ success: true, settings: updated }));
        } catch (e: any) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
      });
      return;
    }
    next();
  });

  // ─── /cds-proxy → CDS-Auto-Announce Flask 服务（端口 9010）────────────
  server.middlewares.use('/cds-proxy', (req: any, res: any, _next: any) => {
    const proxyPath = req.url || '/';
    const cdsPort = loadCdsConfig()?.port || 9010;
    let cdsTaskMeta: { action: string; cidrs: string[]; username: string; startedAt: string } | null = null;

    // 主系统登录检查：非 API 调用未登录时重定向到主系统登录页
    const mainToken = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    const mainSession = mainToken ? tokenStore.get(mainToken) : null;
    // iframe 页面请求没有 Authorization header，改为检查 cookie 里的 token
    // 对于没有登录的直接访问，返回 401 让前端处理
    // （iframe 的访问不走 Authorization，由前端 CapitalOnlineAnnounce 组件控制显示）

    // /cds-proxy 路由直接注入内部 token，依赖前端组件控制访问权限
    const headers: Record<string, any> = { ...req.headers, host: `127.0.0.1:${cdsPort}` };
    if (CDS_INTERNAL_TOKEN) {
      headers['X-Internal-Token'] = CDS_INTERNAL_TOKEN;
    }

    const options = {
      hostname: '127.0.0.1',
      port: cdsPort,
      path: proxyPath,
      method: req.method,
      headers,
    };
    const proxyReq = http.request(options, (proxyRes: any) => {
      const isHtml = (proxyRes.headers['content-type'] || '').includes('text/html');
      const isNdjson = (proxyRes.headers['content-type'] || '').includes('ndjson');
      const capturedCdsMeta = cdsTaskMeta;
      if (cdsTaskMeta && !isNdjson) {
        const httpOk = proxyRes.statusCode < 400;
        appendCdsTaskLog({
          id: `ct-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          startedAt: cdsTaskMeta.startedAt,
          completedAt: new Date().toISOString(),
          action: cdsTaskMeta.action,
          username: cdsTaskMeta.username,
          cidrs: cdsTaskMeta.cidrs,
          status: httpOk ? 'success' : 'error',
          httpStatus: proxyRes.statusCode,
          errorMessage: httpOk ? undefined : `HTTP ${proxyRes.statusCode}`,
          summary: {
            total: cdsTaskMeta.cidrs.length,
            success: httpOk ? cdsTaskMeta.cidrs.length : 0,
            failed: httpOk ? 0 : cdsTaskMeta.cidrs.length,
            skipped: 0,
          },
        });
      }
      cdsTaskMeta = null;
      res.statusCode = proxyRes.statusCode;
      Object.entries(proxyRes.headers as Record<string, any>).forEach(([k, v]) => {
        if (k.toLowerCase() === 'transfer-encoding') return;
        if (k.toLowerCase() === 'content-length' && isHtml) return;
        // 修正 Flask 重定向路径，加上 /cds-proxy 前缀
        if (k.toLowerCase() === 'location' && typeof v === 'string' && v.startsWith('/') && !v.startsWith('/cds-proxy')) {
          res.setHeader(k, '/cds-proxy' + v);
        } else {
          res.setHeader(k, v);
        }
      });
      if (isHtml) {
        const chunks: Buffer[] = [];
        proxyRes.on('data', (chunk: Buffer) => chunks.push(chunk));
        proxyRes.on('end', () => {
          let html = Buffer.concat(chunks).toString('utf-8');
          html = html.replace(/(<head[^>]*>)/i, '$1\n  <base href="/cds-proxy/">');
          html = html.replace(/(href|action|src)="\/(?!cds-proxy|http|\/)/g, '$1="/cds-proxy/');
          // 注入 JS 拦截器：将页面内 fetch/XHR 的绝对路径 /api/ 改为 /cds-proxy/api/
          // 这样 withdraw.html 里的 /api/auth/me 等请求都会走代理，带上内部 token
          const interceptScript = `
<script>
(function(){
  var _authTk = '';
  try { _authTk = localStorage.getItem('ip-management-auth-token') || ''; } catch(e){}
  var _fetch = window.fetch;
  window.fetch = function(input, init) {
    if (typeof input === 'string' && input.startsWith('/') && !input.startsWith('/cds-proxy')) {
      input = '/cds-proxy' + input;
    } else if (input instanceof Request && input.url.startsWith('/') && !input.url.startsWith('/cds-proxy')) {
      input = new Request('/cds-proxy' + input.url, input);
    }
    if (_authTk) {
      init = Object.assign({}, init);
      var h = new Headers(init.headers || {});
      if (!h.has('Authorization')) h.set('Authorization', 'Bearer ' + _authTk);
      init.headers = h;
    }
    return _fetch.call(this, input, init);
  };
  var _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function(method, url) {
    if (typeof url === 'string' && url.startsWith('/') && !url.startsWith('/cds-proxy')) {
      url = '/cds-proxy' + url;
    }
    this._needAuth = true;
    return _open.apply(this, arguments);
  };
  var _xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function() {
    if (_authTk && this._needAuth) {
      try { this.setRequestHeader('Authorization', 'Bearer ' + _authTk); } catch(e){}
    }
    return _xhrSend.apply(this, arguments);
  };
  var _winOpen = window.open;
  window.open = function(url) {
    if (typeof url === 'string' && url.startsWith('/') && !url.startsWith('/cds-proxy')) {
      arguments[0] = '/cds-proxy' + url;
    }
    return _winOpen.apply(this, arguments);
  };
})();
</script>`;
          html = html.replace(/<\/head>/i, interceptScript + '</head>');
          // 在宣告页注入"LoA拉取"按钮：先查本地，找不到则回落 IPXO
          const larusScript = `
<script>
(function(){
  function setLoa(row, ok, msg){
    var s = row.querySelector('.loa-summary');
    if(!s) return;
    s.className = 'loa-summary ' + (ok===true?'ok':ok===false?'err':'');
    s.textContent = msg;
    var foot = row.querySelector('.announce-row-foot');
    if(foot) foot.classList.toggle('is-visible', !!(msg && msg.trim()));
  }
  function addLoaBtn(row){
    if(!row || row.querySelector('.btn-loa-fetch') || row.querySelector('.btn-fetch-ipxo-loa')) return;
    var la = row.querySelector('.loa-actions');
    if(!la) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-loa-fetch';
    btn.title = '检查本地 LOA，不存在则从 IPXO 拉取';
    btn.textContent = 'LoA拉取';
    var downloadBtn = la.querySelector('.btn-download-loa');
    if(downloadBtn) la.insertBefore(btn, downloadBtn); else la.appendChild(btn);
    btn.onclick = async function(){
      var cidr = (row.querySelector('.cidr').value||'').trim();
      if(!cidr){ alert('请先填写 CIDR'); return; }
      var asnEl = row.querySelector('.asn');
      var asn = asnEl ? (asnEl.value||'').trim().replace(/^[Aa][Ss]/,'') : '';
      btn.disabled = true;
      try{
        // 1. 先检查本地是否已有 LOA
        setLoa(row, null, '正在检查本地 LOA...');
        var params = '/api/loa/status?cidr='+encodeURIComponent(cidr)+(asn?'&asn='+encodeURIComponent(asn):'');
        var sr = await fetch(params);
        var sd = await sr.json();
        if(sd.ready){
          setLoa(row, true, '本地已有 LOA'+(sd.location==='permanent'?' (正式)':' (临时)'));
          return;
        }
        // 2. 本地没有，回落 IPXO
        setLoa(row, null, '正在从 IPXO 拉取...');
        var resp = await fetch('/api/loa/fetch-ipxo',{
          method:'POST',
          headers:{'Content-Type':'application/json'},
          body:JSON.stringify({cidr:cidr, asn:asn, permanent:true})
        });
        var data = await resp.json();
        if(resp.ok && data.ok){
          setLoa(row, true, 'IPXO LOA 拉取成功');
        } else {
          setLoa(row, false, data.error||'本地与 IPXO 均未找到 LOA');
        }
      }catch(e){ setLoa(row, false, 'LOA 拉取失败：'+(e.message||String(e))); }
      finally{ btn.disabled = false; }
    };
  }
  function init(){
    var container = document.getElementById('rowsContainer');
    if(!container) return;
    container.querySelectorAll('.announce-row').forEach(addLoaBtn);
    new MutationObserver(function(muts){
      muts.forEach(function(mut){
        mut.addedNodes.forEach(function(n){
          if(n.nodeType!==1) return;
          if(n.classList && n.classList.contains('announce-row')) addLoaBtn(n);
          else if(n.querySelectorAll) n.querySelectorAll('.announce-row').forEach(addLoaBtn);
        });
      });
    }).observe(container, {childList:true, subtree:true});
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
</script>`;
          html = html.replace(/<\/body>/i, larusScript + '</body>');
          res.end(html);
        });
      } else if (isNdjson && capturedCdsMeta) {
        const cdsDetails: CdsCidrDetail[] = [];
        let lineBuf = '';
        proxyRes.on('data', (chunk: Buffer) => {
          res.write(chunk);
          lineBuf += chunk.toString('utf-8');
          const lines = lineBuf.split('\n');
          lineBuf = lines.pop() || '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.type === 'cidr_result' && ev.cidr) {
                cdsDetails.push({ cidr: ev.cidr, ok: Boolean(ev.ok), error: ev.error || undefined });
              }
            } catch {}
          }
        });
        proxyRes.on('end', () => {
          if (lineBuf.trim()) {
            try {
              const ev = JSON.parse(lineBuf);
              if (ev.type === 'cidr_result' && ev.cidr) {
                cdsDetails.push({ cidr: ev.cidr, ok: Boolean(ev.ok), error: ev.error || undefined });
              }
            } catch {}
          }
          const succCount = cdsDetails.filter(d => d.ok).length;
          const failCount = cdsDetails.filter(d => !d.ok).length;
          const st: 'success' | 'partial' | 'error' = failCount === 0 ? 'success' : succCount === 0 ? 'error' : 'partial';
          appendCdsTaskLog({
            id: `ct-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            startedAt: capturedCdsMeta.startedAt,
            completedAt: new Date().toISOString(),
            action: capturedCdsMeta.action,
            username: capturedCdsMeta.username,
            cidrs: capturedCdsMeta.cidrs,
            status: st,
            httpStatus: proxyRes.statusCode,
            errorMessage: st === 'error' ? cdsDetails.find(d => d.error)?.error : undefined,
            summary: { total: capturedCdsMeta.cidrs.length, success: succCount, failed: failCount, skipped: 0 },
            details: cdsDetails.length > 0 ? cdsDetails : undefined,
          });
          res.end();
        });
      } else {
        proxyRes.pipe(res, { end: true });
      }
    });
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<h2>首都在线宣告服务未启动</h2><p>请确保 CDS-Auto-Announce 服务运行在端口 ' + cdsPort + '</p>');
      }
    });
    // 宣告/撤播操作：先缓冲正文以提取 IP 段，再转发给 Flask
    const pLow = proxyPath.toLowerCase();
    const isCdsAnnounce = pLow.includes('announce') || pLow.includes('batch');
    const isCdsWithdraw = pLow.includes('withdraw') || pLow.includes('cancel') || pLow.includes('revoke');
    if ((req.method === 'POST' || req.method === 'DELETE') && (isCdsAnnounce || isCdsWithdraw)) {
      const cdsBodyChunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => cdsBodyChunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(cdsBodyChunks);
        // 用正则从正文中提取 CIDR（兼容 JSON / form-urlencoded / 纯文本）
        let cdsCidrs: string[] = [];
        try {
          const bodyStr = rawBody.toString('utf-8');
          const matches = bodyStr.match(/\b(\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})\b/g);
          cdsCidrs = matches ? [...new Set(matches)] : [];
        } catch {}
        const cdsSess = mainToken ? tokenStore.get(mainToken) : null;
        if (cdsSess) {
          const cdsAction = isCdsWithdraw ? 'withdraw.cds' : 'announce.cds';
          logAudit(req, (cdsSess as any).userId, (cdsSess as any).username, (cdsSess as any).role, cdsAction, cdsCidrs.slice(0, 10).join(',') || proxyPath, { path: proxyPath, cidrs: cdsCidrs.slice(0, 50) });
        }
        if (cdsCidrs.length > 0) {
          cdsTaskMeta = {
            action: isCdsWithdraw ? 'cds_withdraw' : 'cds_announce',
            cidrs: cdsCidrs,
            username: cdsSess ? (cdsSess as any).username : 'unknown',
            startedAt: new Date().toISOString(),
          };
        }
        proxyReq.write(rawBody);
        proxyReq.end();
      });
      req.on('error', () => proxyReq.destroy());
    } else {
      req.pipe(proxyReq, { end: true });
    }
  });
  // 保存数据接口
  server.middlewares.use('/api/save-data', (req, res, next) => {
      // 设置CORS头
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', chunk => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf-8');
          try {
            // 解析后再美化写入，保证文件可读性；同时允许前端发送紧凑 JSON 减小传输体积
            const savedData = JSON.parse(body);
            // 写入前读取旧数据，用于 diff 日志
            let oldSaveData: any = {};
            try {
              if (fs.existsSync(dataFilePath)) {
                oldSaveData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8') || '{}');
              }
            } catch {}

            // ISP 专属字段以 isp-fields.json 为权威源，全量保存时合并回来
            const ispFields = loadIspFields();
            for (const seg of (savedData.ipSegments || [])) {
              const fields = ispFields[seg.id];
              if (fields) {
                for (const k of ISP_FIELD_KEYS) {
                  if (fields[k] !== undefined) seg[k] = fields[k];
                }
              }
            }

            fs.writeFileSync(dataFilePath, JSON.stringify(savedData, null, 2), 'utf-8');

            // ── 同步备注到 ipxo-upcoming-status.json ──────────────────────────
            // ip-data.json 中有备注的 IPXO 段，同步写入 upcomingStatus（以 ip-data 为准）
            try {
              const segments: any[] = savedData?.ipSegments || [];
              const upcomingStore = loadUpcomingStatus();
              let changed = false;
              for (const seg of segments) {
                if (!seg.segment) continue;
                const remark = (seg.remark || '').trim();
                const existing = upcomingStore[seg.segment];
                // 只在备注不同时才更新（避免无意义写入）
                if ((existing?.remark || '') !== remark) {
                  if (remark) {
                    upcomingStore[seg.segment] = {
                      ...(existing || {}),
                      remark,
                      updatedAt: new Date().toISOString(),
                    };
                  } else if (existing?.remark) {
                    // ip-data 中清空了备注，也清空 upcomingStatus 中的备注
                    upcomingStore[seg.segment] = {
                      ...existing,
                      remark: '',
                      updatedAt: new Date().toISOString(),
                    };
                  }
                  changed = true;
                }
              }
              if (changed) saveUpcomingStatus(upcomingStore);
            } catch (syncErr) {
              console.error('[Sync] 同步备注到 upcoming-status 失败:', syncErr);
            }
            // ────────────────────────────────────────────────────────────────────

            const saveSession = getTokenSession(req);
            if (saveSession) {
              const oldSegs: any[] = Array.isArray(oldSaveData?.ipSegments) ? oldSaveData.ipSegments : [];
              const newSegs: any[] = Array.isArray(savedData?.ipSegments) ? savedData.ipSegments : [];
              const oldSegMap = new Map(oldSegs.map((s: any) => [s.segment, s]));
              const newSegMap = new Map(newSegs.map((s: any) => [s.segment, s]));
              const deletedSegs: string[] = oldSegs.filter((s: any) => !newSegMap.has(s.segment)).map((s: any) => s.segment);
              const addedSegs: string[] = newSegs.filter((s: any) => !oldSegMap.has(s.segment)).map((s: any) => s.segment);
              const TRACKED_FIELDS = ['asn', 'additionalAsns', 'status', 'supplier', 'projectGroup', 'usageArea', 'remark', 'monthlyFee', 'purchaseDate', 'renewalDate', 'renewalStatus'];
              const changedSegs: { segment: string; changes: Record<string, { from: any; to: any }> }[] = [];
              for (const [seg, newSeg] of newSegMap) {
                const oldSeg = oldSegMap.get(seg);
                if (!oldSeg) continue;
                const diff: Record<string, { from: any; to: any }> = {};
                for (const f of TRACKED_FIELDS) {
                  const ov = Array.isArray(oldSeg[f]) ? oldSeg[f].join(',') : String(oldSeg[f] ?? '');
                  const nv = Array.isArray(newSeg[f]) ? newSeg[f].join(',') : String(newSeg[f] ?? '');
                  if (ov !== nv) diff[f] = { from: oldSeg[f], to: newSeg[f] };
                }
                if (Object.keys(diff).length > 0) changedSegs.push({ segment: seg, changes: diff });
              }
              if (deletedSegs.length > 0) logAudit(req, saveSession.userId, saveSession.username, saveSession.role, 'ip_segment.delete', deletedSegs.slice(0, 10).join(','), { count: deletedSegs.length, segments: deletedSegs.slice(0, 50) });
              if (addedSegs.length > 0) logAudit(req, saveSession.userId, saveSession.username, saveSession.role, 'ip_segment.create', addedSegs.slice(0, 10).join(','), { count: addedSegs.length, segments: addedSegs.slice(0, 50) });
              if (changedSegs.length > 0) logAudit(req, saveSession.userId, saveSession.username, saveSession.role, 'ip_segment.update', changedSegs.slice(0, 5).map((c: any) => c.segment).join(','), { count: changedSegs.length, changes: changedSegs.slice(0, 20) });
              if (deletedSegs.length === 0 && addedSegs.length === 0 && changedSegs.length === 0) {
                logAudit(req, saveSession.userId, saveSession.username, saveSession.role, 'ip_segment.save', 'ip-data', { segmentCount: newSegs.length });
              }
              for (const cfgKey of ['suppliers', 'projectGroups', 'usageAreas'] as const) {
                if (JSON.stringify(oldSaveData?.[cfgKey] ?? []) !== JSON.stringify(savedData?.[cfgKey] ?? [])) {
                  logAudit(req, saveSession.userId, saveSession.username, saveSession.role, 'config.update', cfgKey, { oldCount: (oldSaveData?.[cfgKey] || []).length, newCount: (savedData?.[cfgKey] || []).length });
                }
              }
            }
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true }));
          } catch (err) {
            console.error('Save error:', err);
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Failed to save data' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // 读取数据接口
    server.middlewares.use('/api/get-data', (req, res, next) => {
      // 设置CORS头
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      
      if (req.method === 'GET') {
        try {
          if (fs.existsSync(dataFilePath)) {
            const data = fs.readFileSync(dataFilePath, 'utf-8');
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(data);
          } else {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify(null)); // 文件不存在
          }
        } catch (err) {
          console.error('Read error:', err);
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'Failed to read data' }));
        }
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // ── ISP 管理专用 API ──
    const ispCachePath = path.resolve(__dirname, 'isp-data-cache.json');
    const ispFieldsPath = path.resolve(__dirname, 'isp-fields.json');
    const ISP_FIELD_KEYS = ['ispStarred', 'ispUser', 'ispHostIp', 'usageMethod', 'gttInUse'];

    function loadIspFields(): Record<string, any> {
      try {
        if (fs.existsSync(ispFieldsPath)) {
          const raw = JSON.parse(fs.readFileSync(ispFieldsPath, 'utf-8'));
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
        }
      } catch {}
      return {};
    }

    function saveIspFields(fields: Record<string, any>): void {
      fs.writeFileSync(ispFieldsPath, JSON.stringify(fields, null, 2), 'utf-8');
    }

    // 启动迁移：从 ip-data.json 提取 ISP 字段到独立文件（仅首次）
    (function migrateIspFields() {
      const existing = loadIspFields();
      if (Object.keys(existing).length > 0) return;
      try {
        if (!fs.existsSync(dataFilePath)) return;
        const raw = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
        const segments: any[] = raw?.ipSegments || [];
        const fields: Record<string, any> = {};
        for (const seg of segments) {
          if (!seg.id) continue;
          const entry: Record<string, any> = {};
          for (const k of ISP_FIELD_KEYS) {
            if (seg[k] !== undefined && seg[k] !== null && seg[k] !== '' && seg[k] !== false) {
              entry[k] = seg[k];
            }
          }
          if (Object.keys(entry).length > 0) fields[seg.id] = entry;
        }
        if (Object.keys(fields).length > 0) {
          saveIspFields(fields);
          console.log(`[ISP] 迁移完成：从 ip-data.json 提取 ${Object.keys(fields).length} 条 ISP 字段到 isp-fields.json`);
        }
      } catch (e: any) {
        console.error('[ISP] 迁移失败:', e.message);
      }
    })();

    function buildIspCache() {
      const raw = fs.existsSync(dataFilePath) ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8')) : null;
      const ispFields = loadIspFields();
      const ispSegments = (raw?.ipSegments || [])
        .filter((s: any) => s.gttManaged === true)
        .map((s: any) => {
          const fields = ispFields[s.id];
          return fields ? { ...s, ...fields } : s;
        });
      const cache = { ipSegments: ispSegments, cachedAt: new Date().toISOString() };
      fs.writeFileSync(ispCachePath, JSON.stringify(cache, null, 2), 'utf-8');
      return cache;
    }

    // 读取 ISP 数据（优先缓存文件，不存在则从 ip-data.json 构建）
    server.middlewares.use('/api/isp/data', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method === 'GET') {
        try {
          let cache: any;
          if (fs.existsSync(ispCachePath)) {
            cache = JSON.parse(fs.readFileSync(ispCachePath, 'utf-8'));
          } else {
            cache = buildIspCache();
          }
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify(cache));
        } catch (err) {
          console.error('[isp/data] Error:', err);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'Failed to read ISP data' }));
        }
      } else { res.statusCode = 405; res.end('Method Not Allowed'); }
    });

    // 刷新 ISP 缓存（从 ip-data.json 重新构建）
    server.middlewares.use('/api/isp/refresh', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method === 'POST') {
        try {
          const cache = buildIspCache();
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify(cache));
        } catch (err) {
          console.error('[isp/refresh] Error:', err);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'Failed to refresh ISP data' }));
        }
      } else { res.statusCode = 405; res.end('Method Not Allowed'); }
    });

    // 批量更新 ISP 段字段（同时更新 ip-data.json 和 ISP 缓存）
    server.middlewares.use('/api/isp/update', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
        req.on('end', () => {
          try {
            const { updates } = JSON.parse(body) as { updates: { id: string; data: Record<string, any> }[] };
            if (!Array.isArray(updates) || updates.length === 0) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: 'updates array required' }));
              return;
            }
            const ispFields = loadIspFields();
            const raw = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
            const segments: any[] = raw.ipSegments || [];
            const idMap = new Map(segments.map((s, i) => [s.id, i]));
            let changed = 0;
            let ispChanged = false;
            for (const { id, data } of updates) {
              const idx = idMap.get(id);
              if (idx === undefined) continue;
              const ispPart: Record<string, any> = {};
              const sharedPart: Record<string, any> = {};
              for (const [k, v] of Object.entries(data)) {
                if (ISP_FIELD_KEYS.includes(k)) ispPart[k] = v;
                else sharedPart[k] = v;
              }
              if (Object.keys(ispPart).length > 0) {
                ispFields[id] = { ...(ispFields[id] || {}), ...ispPart };
                ispChanged = true;
              }
              if (Object.keys(sharedPart).length > 0) {
                Object.assign(segments[idx], sharedPart, { updatedAt: new Date().toISOString() });
                changed++;
              }
            }
            if (ispChanged) saveIspFields(ispFields);
            if (changed > 0) {
              raw.exportTime = new Date().toISOString();
              fs.writeFileSync(dataFilePath, JSON.stringify(raw, null, 2), 'utf-8');
            }
            if (ispChanged || changed > 0) buildIspCache();
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, changed }));
          } catch (err) {
            console.error('[isp/update] Error:', err);
            res.statusCode = 500;
            res.end(JSON.stringify({ error: 'Failed to update' }));
          }
        });
      } else { res.statusCode = 405; res.end('Method Not Allowed'); }
    });

    // 初始化默认用户（首次启动）
    initDefaultUserIfNeeded();

    server.middlewares.use('/api/health', (_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, ts: Date.now() }));
    });

    // 认证 API - 登录
    server.middlewares.use('/api/auth/login', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'POST') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }
      const _chunks: Buffer[] = []; let body = '';
      req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
        try {
          const { username, password } = JSON.parse(body);
          const users = loadUsers();
          const user = users.find((u: any) => u.username === (username || '').trim());
          if (!user || user.passwordHash !== hashPassword(password || '')) {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({ success: false, message: '用户名或密码错误' }));
            return;
          }
          if (user.disabled) {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({ success: false, message: '账号已被禁用，请联系管理员' }));
            return;
          }
          const token = crypto.randomBytes(32).toString('hex');
          tokenStore.set(token, { userId: user.id, username: user.username, role: user.role, createdAt: Date.now() });
          persistTokenStore();
          logAudit(req, user.id, user.username, user.role, 'auth.login', 'password');
          const userInfo = { id: user.id, username: user.username, displayName: user.displayName, role: user.role, googleEmail: user.googleEmail, loginType: user.loginType ?? 'password', permissions: user.permissions, createdAt: user.createdAt, updatedAt: user.updatedAt };
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, user: userInfo, token }));
        } catch (e: any) {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 500;
          res.end(JSON.stringify({ success: false, message: e.message || '登录失败' }));
        }
      });
    });

    // 认证 API - 获取当前用户
    server.middlewares.use('/api/auth/me', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end('Method Not Allowed');
        return;
      }
      const authHeader = (req as any).headers?.authorization || '';
      const token = authHeader.replace(/^Bearer\s+/i, '');
      const session = token ? tokenStore.get(token) : null;
      if (!session) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: false, user: null }));
        return;
      }
      const users = loadUsers();
      const user = users.find((u: any) => u.id === session.userId);
      if (!user || user.disabled) {
        tokenStore.delete(token);
        persistTokenStore();
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: false, user: null }));
        return;
      }
      const userInfo = { id: user.id, username: user.username, displayName: user.displayName, role: user.role, permissions: user.permissions, googleEmail: user.googleEmail, loginType: user.loginType ?? (user.googleEmail ? 'google' : 'password'), disabled: user.disabled ?? false, createdAt: user.createdAt, updatedAt: user.updatedAt };
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, user: userInfo, token }));
    });

    // 认证 API - 登出
    server.middlewares.use('/api/auth/logout', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method === 'POST') {
        const authHeader = (req as any).headers?.authorization || '';
        const token = authHeader.replace(/^Bearer\s+/i, '');
        if (token) {
          const session = tokenStore.get(token);
          if (session) logAudit(req, session.userId, session.username, session.role, 'auth.logout', '-');
          tokenStore.delete(token);
          persistTokenStore();
        }
      }
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true }));
    });

    // 用户管理 API - 列出用户（需 admin）
    server.middlewares.use('/api/users', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      const authHeader = (req as any).headers?.authorization || '';
      const token = authHeader.replace(/^Bearer\s+/i, '');
      const session = token ? tokenStore.get(token) : null;
      if (!session || session.role !== 'admin') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 403;
        res.end(JSON.stringify({ success: false, message: '需要管理员权限' }));
        return;
      }
      if (req.method === 'GET') {
        const users = loadUsers().map((u: any) => ({ id: u.id, username: u.username, displayName: u.displayName, role: u.role, permissions: u.permissions, googleEmail: u.googleEmail, loginType: u.loginType ?? (u.googleEmail ? 'google' : 'password'), disabled: u.disabled ?? false, createdAt: u.createdAt, updatedAt: u.updatedAt }));
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, users }));
        return;
      }
      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const data = JSON.parse(body);
            const { action, id, username, password, displayName, role, permissions } = data;
            let users = loadUsers();
            if (action === 'add') {
              if (!username || !password) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '用户名和密码必填' }));
                return;
              }
              if (users.some((u: any) => u.username === username.trim())) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '用户名已存在' }));
                return;
              }
              const newUser = { id: 'user-' + Date.now(), username: username.trim(), passwordHash: hashPassword(password), displayName: displayName || username.trim(), role: role || 'viewer', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
              users.push(newUser);
              saveUsers(users);
              logAudit(req, session.userId, session.username, session.role, 'user.create', newUser.username, { role: newUser.role, displayName: newUser.displayName });
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true, user: { id: newUser.id, username: newUser.username, displayName: newUser.displayName, role: newUser.role, createdAt: newUser.createdAt, updatedAt: newUser.updatedAt } }));
            } else if (action === 'update') {
              const idx = users.findIndex((u: any) => u.id === id);
              if (idx < 0) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 404;
                res.end(JSON.stringify({ success: false, message: '用户不存在' }));
                return;
              }
              const userBefore = { role: users[idx].role, displayName: users[idx].displayName };
              if (password) users[idx].passwordHash = hashPassword(password);
              if (displayName !== undefined) users[idx].displayName = displayName;
              if (role) users[idx].role = role;
              users[idx].updatedAt = new Date().toISOString();
              saveUsers(users);
              const updateChanges: Record<string, any> = {};
              if (password) updateChanges.password = '已修改';
              if (displayName !== undefined && displayName !== userBefore.displayName) updateChanges.displayName = { from: userBefore.displayName, to: displayName };
              if (role && role !== userBefore.role) updateChanges.role = { from: userBefore.role, to: role };
              logAudit(req, session.userId, session.username, session.role, 'user.update', users[idx].username, { changes: updateChanges });
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true, user: { id: users[idx].id, username: users[idx].username, displayName: users[idx].displayName, role: users[idx].role, createdAt: users[idx].createdAt, updatedAt: users[idx].updatedAt } }));
            } else if (action === 'set-permissions') {
              const idx = users.findIndex((u: any) => u.id === id);
              if (idx < 0) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 404;
                res.end(JSON.stringify({ success: false, message: '用户不存在' }));
                return;
              }
              if (users[idx].role === 'admin') {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '不能修改管理员权限' }));
                return;
              }
              users[idx].permissions = Array.isArray(permissions) ? permissions : null;
              users[idx].updatedAt = new Date().toISOString();
              saveUsers(users);
              logAudit(req, session.userId, session.username, session.role, 'user.set_permissions', users[idx].username, { mode: Array.isArray(permissions) ? 'custom' : 'reset_to_role_default', count: Array.isArray(permissions) ? permissions.length : null, permissions: Array.isArray(permissions) ? permissions : null });
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true }));
            } else if (action === 'toggle-disabled') {
              const idx = users.findIndex((u: any) => u.id === id);
              if (idx < 0) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 404;
                res.end(JSON.stringify({ success: false, message: '用户不存在' }));
                return;
              }
              if (users[idx].username === 'admin') {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '不能禁用管理员账户' }));
                return;
              }
              if (id === session.userId) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '不能禁用自己的账户' }));
                return;
              }
              users[idx].disabled = !users[idx].disabled;
              users[idx].updatedAt = new Date().toISOString();
              saveUsers(users);
              // 若是禁用操作，立即踢出该用户所有 session
              if (users[idx].disabled) {
                for (const [t, s] of tokenStore.entries()) {
                  if ((s as any).userId === id) tokenStore.delete(t);
                }
                persistTokenStore();
              }
              logAudit(req, session.userId, session.username, session.role, users[idx].disabled ? 'user.disable' : 'user.enable', users[idx].username);
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true, disabled: users[idx].disabled }));
            } else if (action === 'delete') {
              if (id === users.find((u: any) => u.username === 'admin')?.id) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.end(JSON.stringify({ success: false, message: '不能删除管理员账户' }));
                return;
              }
              const deletedUser = users.find((u: any) => u.id === id);
              users = users.filter((u: any) => u.id !== id);
              saveUsers(users);
              logAudit(req, session.userId, session.username, session.role, 'user.delete', deletedUser?.username ?? id);
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true }));
            } else {
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '无效的 action' }));
            }
          } catch (e: any) {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 500;
            res.end(JSON.stringify({ success: false, message: e.message || '操作失败' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // 认证 API - Google OAuth 登录（验证 id_token，限制 @nodelink.it 域名）
    server.middlewares.use('/api/auth/google', async (req: any, res: any, next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end('Method Not Allowed'); return; }
      try {
        const rawBody = await readRequestBody(req);
        const { credential } = JSON.parse(rawBody);
        if (!credential) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: '缺少 Google credential' }));
          return;
        }
        // 调用 Google tokeninfo 接口验证 id_token
        const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
        const payload = await googleRes.json() as any;
        if (!googleRes.ok || payload.error) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: 'Google 凭证无效' }));
          return;
        }
        // 验证 Client ID（防止其他应用的 token）
        const expectedClientId = process.env.VITE_GOOGLE_CLIENT_ID || '';
        if (expectedClientId && payload.aud !== expectedClientId) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: 'Google Client ID 不匹配' }));
          return;
        }
        const email: string = (payload.email || '').toLowerCase();
        if (!email.endsWith('@nodelink.it')) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: '仅允许 @nodelink.it 账户登录' }));
          return;
        }
        // 查找或创建用户
        const users = loadUsers();
        let user = users.find((u: any) => u.googleEmail === email);
        if (!user) {
          const newGoogleUser: any = {
            id: 'google-' + Date.now(),
            username: email.split('@')[0],
            displayName: payload.name || email.split('@')[0],
            role: 'viewer',
            googleEmail: email,
            googleId: payload.sub,
            loginType: 'google',
            permissions: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          users.push(newGoogleUser);
          saveUsers(users);
          user = newGoogleUser;
          console.log(`[Auth] 新建 Google 账户: ${email}`);
        }
        if (user.disabled) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, message: '账号已被禁用，请联系管理员' }));
          return;
        }
        const token = crypto.randomBytes(32).toString('hex');
        tokenStore.set(token, { userId: user.id, username: user.username, role: user.role, createdAt: Date.now() });
        persistTokenStore();
        logAudit(req, user.id, user.username, user.role, 'auth.login', 'google', { email });
        const { googleId: _gid, passwordHash: _ph, ...safeUser } = user as any;
        safeUser.loginType = 'google';
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, user: safeUser, token }));
      } catch (e: any) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message || 'Google 登录失败' }));
      }
    });

    // 审计日志 API - 获取操作记录（需 admin）
    server.middlewares.use('/api/audit-logs', (req: any, res: any, next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'GET') { res.statusCode = 405; res.end('Method Not Allowed'); return; }
      const session = getTokenSession(req);
      if (!session || session.role !== 'admin') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 403;
        res.end(JSON.stringify({ success: false, message: '需要管理员权限' }));
        return;
      }
      try {
        const urlParams = new URL(req.url, 'http://x').searchParams;
        const limit = Math.min(parseInt(urlParams.get('limit') || '500', 10), 2000);
        let lines: string[] = [];
        if (fs.existsSync(auditLogPath)) {
          lines = fs.readFileSync(auditLogPath, 'utf-8').trim().split('\n').filter(Boolean);
        }
        const entries = lines.slice(-limit).reverse().map((l: string) => {
          try { return JSON.parse(l); } catch { return null; }
        }).filter(Boolean);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, logs: entries, total: lines.length }));
      } catch (e: any) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    /** HTTPS GET JSON（用于 BGP 查询代理；超时与重试缓解 api.bgpview.io 慢速或被限速） */
    function fetchHttpsJson(urlStr: string, timeoutMs = 60000): Promise<any> {
      return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const req = https.request(
          {
            hostname: u.hostname,
            path: u.pathname + u.search,
            port: u.port || 443,
            method: 'GET',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
              Accept: 'application/json, text/plain, */*',
              'Accept-Encoding': 'identity',
              Connection: 'close',
            },
          },
          (r) => {
            let body = '';
            r.on('data', (c) => {
              body += c;
            });
            r.on('end', () => {
              if (r.statusCode && r.statusCode >= 400) {
                reject(
                  new Error(
                    `Upstream HTTP ${r.statusCode}: ${body.slice(0, 120).replace(/\s+/g, ' ')}`
                  )
                );
                return;
              }
              try {
                resolve(JSON.parse(body || '{}'));
              } catch {
                reject(new Error('Invalid JSON from upstream'));
              }
            });
          }
        );
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          reject(new Error('Upstream timeout'));
        });
        req.on('error', reject);
        req.end();
      });
    }

    async function fetchHttpsJsonWithRetry(urlStr: string, attempts = 3): Promise<any> {
      let last: Error | null = null;
      for (let i = 0; i < attempts; i++) {
        try {
          return await fetchHttpsJson(urlStr, 45000);
        } catch (e: any) {
          last = e instanceof Error ? e : new Error(String(e));
          if (i < attempts - 1) {
            await new Promise((r) => setTimeout(r, 1200 * (i + 1)));
          }
        }
      }
      throw last || new Error('BGP upstream failed');
    }

    /** HTTPS GET 原始 HTML（用于 Cheburcheck 等只提供页面的上游） */
    function fetchHttpsText(urlStr: string, timeoutMs = 45000): Promise<string> {
      return new Promise((resolve, reject) => {
        const u = new URL(urlStr);
        const req = https.request(
          {
            hostname: u.hostname,
            path: u.pathname + u.search,
            port: u.port || 443,
            method: 'GET',
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
              Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'ru,en-US;q=0.8,en;q=0.7',
              'Accept-Encoding': 'identity',
              Connection: 'close',
            },
          },
          (r) => {
            let body = '';
            r.setEncoding('utf8');
            r.on('data', (c) => {
              body += c;
            });
            r.on('end', () => {
              if (r.statusCode && r.statusCode >= 400) {
                reject(
                  new Error(
                    `Upstream HTTP ${r.statusCode}: ${body.slice(0, 200).replace(/\s+/g, ' ')}`
                  )
                );
                return;
              }
              resolve(body);
            });
          }
        );
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          reject(new Error('Upstream timeout'));
        });
        req.on('error', reject);
        req.end();
      });
    }

    function parseCheburcheckHtml(html: string) {
      const h2M = html.match(/<div class="result-header"[\s\S]*?<h2>([^<]+)<\/h2>/);
      const statusTitle = h2M ? h2M[1].replace(/\s+/g, ' ').trim() : ''
      const subM = html.match(/<p class="subheading[^"]*">([^<]+)<\/p>/)
      const subheading = subM ? subM[1].replace(/\s+/g, ' ').trim() : ''
      const cdnM = html.match(/row-label">CDN<\/span>[\s\S]*?<span class="row-value">([^<]+)/)
      const cdn = cdnM ? cdnM[1].replace(/\s+/g, ' ').trim() : ''
      const rknM = html.match(/row-label">Реестр РКН<\/span>[\s\S]*?<span class="row-value">([^<]+)/)
      const rkn = rknM ? rknM[1].replace(/\s+/g, ' ').trim() : ''
      const hasPanel = html.includes('result-panel') && statusTitle.length > 0
      const available =
        /Доступен/i.test(statusTitle) && !/Недоступен/i.test(statusTitle)
      return { statusTitle, subheading, cdn, rkn, available, parsed: hasPanel }
    }

    function stripBgpHeTags(s: string) {
      return s
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&#x2F;/g, '/')
        .replace(/\s+/g, ' ')
        .trim()
    }

    function parseBgpHeNetinfoHtml(html: string) {
      const announced: Array<{
        origin: string
        originRegistrant: string
        prefix: string
        prefixRegistrant: string
      }> = []
      const delegations: Array<{
        registry: string
        status: string
        parentPrefix: string
        cc: string
      }> = []
      const netM = html.match(/<div id='netinfo'[^>]*>([\s\S]*?)<\/div>\s*<div id='whois'/)
      const block = netM ? netM[1] : ''
      if (block) {
        const tbodys = Array.from(block.matchAll(/<tbody>([\s\S]*?)<\/tbody>/g)).map((m) => m[1])
        if (tbodys[0]) {
          for (const tr of Array.from(tbodys[0].matchAll(/<tr>([\s\S]*?)<\/tr>/g))) {
            const tds = Array.from(tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)).map((m) => m[1])
            if (tds.length >= 4) {
              announced.push({
                origin: stripBgpHeTags(tds[0] || '') || '—',
                originRegistrant: stripBgpHeTags(tds[1] || '') || '—',
                prefix: stripBgpHeTags(tds[2] || '') || '—',
                prefixRegistrant: stripBgpHeTags(tds[3] || '') || '—',
              })
            }
          }
        }
        if (tbodys[1]) {
          for (const tr of Array.from(tbodys[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g))) {
            const tds = Array.from(tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)).map((m) => m[1])
            if (tds.length >= 4) {
              delegations.push({
                registry: stripBgpHeTags(tds[0] || '') || '—',
                status: stripBgpHeTags(tds[1] || '') || '—',
                parentPrefix: stripBgpHeTags(tds[2] || '') || '—',
                cc: stripBgpHeTags(tds[3] || '') || '—',
              })
            }
          }
        }
      }
      let bogonLine: string | null = null
      if (/is a bogon/i.test(html)) {
        const alt = html.match(/([\d.:/a-fA-F\[\]]+[^<]{0,120}is a bogon[^<]*)/i)
        if (alt) bogonLine = stripBgpHeTags(alt[1])
      }
      return { announced, delegations, bogonLine: bogonLine && bogonLine.length < 200 ? bogonLine : null }
    }

    function countBgpHeVisibilityDataRows(html: string): number {
      const visM = html.match(
        /<div id='visibility'[^>]*>([\s\S]*?)(?=<div id='routes'|<div id="SearchTab"|<div id="traceroute")/
      )
      if (!visM) return 0
      const sub = visM[1]
      const idx = sub.indexOf("<table")
      if (idx < 0) return 0
      const rest = sub.slice(idx)
      const tbM = rest.match(/<tbody>([\s\S]*?)<\/tbody>/)
      if (!tbM) return 0
      const rows = tbM[1].match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []
      return rows.filter((r) => {
        if (/Loading/i.test(r) || /colspan/i.test(r)) return false
        const tds = r.match(/<td/g)
        return (tds ? tds.length : 0) >= 2
      }).length
    }

    /** BGPView data.asns 按 ASN 去重，多条不同源常与「多一层路由表层」对齐（MOAS） */
    function dedupeBgpViewAsns(asns: any[]): Array<{ asn?: number; name?: string }> {
      const seen = new Set<number>()
      const out: Array<{ asn?: number; name?: string }> = []
      for (const a of asns || []) {
        const n = a?.asn
        if (n == null || typeof n !== 'number' || Number.isNaN(n)) continue
        if (seen.has(n)) continue
        seen.add(n)
        out.push({ asn: n, name: typeof a?.name === 'string' ? a.name : undefined })
      }
      return out
    }

    /** IPv4 /plen 前缀掩码（/0 为全网，/32 为单主机） */
    function ipv4MaskBits(plen: number): number {
      const p = Math.max(0, Math.min(32, Math.floor(plen)))
      if (p === 0) return 0xffffffff >>> 0
      return ((0xffffffff << (32 - p)) >>> 0) >>> 0
    }

    function parseIpv4Cidr(raw: string): { addr: number; plen: number } | null {
      const t = raw.trim().replace(/^\//, '')
      const m = t.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/)
      if (!m) return null
      const oc = m[1].split('.').map((x) => Number(x))
      if (oc.some((x) => !Number.isInteger(x) || x > 255)) return null
      const plen = Number(m[2])
      if (!Number.isInteger(plen) || plen < 0 || plen > 32) return null
      const addr = oc[0]! * 16777216 + oc[1]! * 65536 + oc[2]! * 256 + oc[3]!
      return { addr: addr >>> 0, plen }
    }

    /** 父前缀：掩码比查询前缀更短，且覆盖了查询网段（非相等） */
    function ipv4IsStrictSupernetOf(
      parent: { addr: number; plen: number },
      query: { addr: number; plen: number }
    ): boolean {
      if (parent.plen >= query.plen) return false
      const m = ipv4MaskBits(parent.plen)
      const pBase = (parent.addr & m) >>> 0
      const qBase = (query.addr & m) >>> 0
      return pBase === qBase
    }

    /**
     * 从 HE Matching delegations 的「父级前缀」列判断 IPv4 是否有注册分配上的父块。
     * 能解析出至少一个 CIDR 且均非严格父级 → no_parent；完全无法从列中解析出有效 CIDR → unknown（走回退）。
     */
    function bgpHeDelegationLayerHint(
      queryPrefix: string,
      delegations: Array<{ parentPrefix: string }>
    ): 'parent' | 'no_parent' | 'unknown' {
      const q = parseIpv4Cidr(queryPrefix)
      if (!q) return 'unknown'
      const qNorm: { addr: number; plen: number } = {
        addr: (q.addr & ipv4MaskBits(q.plen)) >>> 0,
        plen: q.plen,
      }
      let sawParsable = false
      for (const d of delegations) {
        const cell = d.parentPrefix || ''
        if (!cell || cell === '—') continue
        const parts = cell.match(/\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}\b/g)
        if (!parts) continue
        for (const part of parts) {
          const p = parseIpv4Cidr(part)
          if (!p) continue
          sawParsable = true
          const pNorm: { addr: number; plen: number } = {
            addr: (p.addr & ipv4MaskBits(p.plen)) >>> 0,
            plen: p.plen,
          }
          if (ipv4IsStrictSupernetOf(pNorm, qNorm)) return 'parent'
        }
      }
      if (sawParsable) return 'no_parent'
      return 'unknown'
    }

    /** Team Cymru DNS（仅需 DNS，不访问 api.bgpview.io） */
    async function cymruIpToAsn(ip: string): Promise<null | {
      asn: number;
      prefix: string;
      country: string;
      registry: string;
      allocated: string;
    }> {
      const parts = ip.split('.');
      if (parts.length !== 4) return null;
      const nums = parts.map((p) => parseInt(p, 10));
      if (nums.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
      const [a, b, c, d] = nums;
      const host = `${d}.${c}.${b}.${a}.origin.asn.cymru.com`;
      try {
        const rows = await dns.resolveTxt(host);
        const line = (rows[0] && rows[0].join('')) || '';
        const seg = line.split('|').map((s) => s.trim());
        if (seg.length < 2) return null;
        const asn = parseInt(seg[0], 10);
        if (!Number.isFinite(asn)) return null;
        return {
          asn,
          prefix: seg[1] || '',
          country: seg[2] || '',
          registry: seg[3] || '',
          allocated: seg[4] || '',
        };
      } catch {
        return null;
      }
    }

    async function cymruAsnTxt(asnDigits: string): Promise<null | { raw: string; descr: string }> {
      const clean = asnDigits.replace(/\D/g, '');
      if (!clean) return null;
      try {
        const rows = await dns.resolveTxt(`${clean}.asn.cymru.com`);
        const raw = (rows[0] && rows[0].join('')) || '';
        const seg = raw.split('|').map((s) => s.trim());
        const descr = seg[4] || seg[3] || raw;
        return { raw, descr };
      } catch {
        return null;
      }
    }

    function parsePingStdout(text: string): {
      sent: number;
      received: number;
      lost: number;
      lossPercent: number;
      avgMs: number | null;
    } {
      const t = (text || '').replace(/\r/g, '');
      let sent: number | null = null;
      let received: number | null = null;
      let lost: number | null = null;

      const mZh = t.match(/已发送\s*=\s*(\d+)/i);
      const rZh = t.match(/已接收\s*=\s*(\d+)/i);
      const lZh = t.match(/丢失\s*=\s*(\d+)/i);
      if (mZh) sent = parseInt(mZh[1], 10);
      if (rZh) received = parseInt(rZh[1], 10);
      if (lZh) lost = parseInt(lZh[1], 10);

      if (sent === null) {
        const mEn = t.match(/Sent\s*=\s*(\d+)/i);
        const rEn = t.match(/Received\s*=\s*(\d+)/i);
        const lEn = t.match(/Lost\s*=\s*(\d+)/i);
        if (mEn) sent = parseInt(mEn[1], 10);
        if (rEn) received = parseInt(rEn[1], 10);
        if (lEn) lost = parseInt(lEn[1], 10);
      }

      if (sent === null) {
        const m = t.match(/(\d+)\s+packets?\s+transmitted,?\s+(\d+)\s+received/i);
        if (m) {
          sent = parseInt(m[1], 10);
          received = parseInt(m[2], 10);
          lost = sent - received;
        }
      }

      if (sent === null) sent = 5;
      if (received === null) received = 0;
      if (lost === null) lost = Math.max(0, sent - received);

      let lossPercent = 0;
      const pLoss =
        t.match(/\((\d+)%\s*(?:丢失|loss)\s*\)/i) || t.match(/(\d+)%\s*packet\s*loss/i);
      if (pLoss) lossPercent = parseInt(pLoss[1], 10);
      else if (sent > 0) lossPercent = Math.round((lost / sent) * 100);

      let avgMs: number | null = null;
      const zhAvg = t.match(/平均\s*=\s*([\d.]+)\s*ms/i);
      const enAvg = t.match(/Average\s*=\s*([\d.]+)\s*ms/i);
      const linuxAvg = t.match(/min\/avg\/max[^=\n]+=\s*[\d.]+\/([\d.]+)\//i);
      const am = zhAvg || enAvg || linuxAvg;
      if (am) avgMs = Math.round(parseFloat(am[1]));

      return { sent, received, lost, lossPercent, avgMs };
    }

    async function icmpPing5(ip: string): Promise<{
      ok: boolean;
      reachable: boolean;
      sent: number;
      received: number;
      lost: number;
      lossPercent: number;
      avgMs: number | null;
      error?: string;
    }> {
      const isWin = process.platform === 'win32';
      const args = isWin ? ['-n', '5', '-w', '2000', ip] : ['-c', '5', '-W', '2', ip];
      try {
        const { stdout } = await execFileAsync(isWin ? 'ping' : 'ping', args, {
          timeout: 22000,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 512 * 1024,
        });
        const stats = parsePingStdout(stdout || '');
        return { ok: true, reachable: stats.received > 0, ...stats };
      } catch (e: any) {
        const stdout = typeof e?.stdout === 'string' ? e.stdout : '';
        if (stdout.length > 30) {
          const stats = parsePingStdout(stdout);
          return { ok: true, reachable: stats.received > 0, ...stats };
        }
        return {
          ok: false,
          reachable: false,
          sent: 5,
          received: 0,
          lost: 5,
          lossPercent: 100,
          avgMs: null,
          error: e?.message || '无法执行 ping（请检查系统 PATH 或权限）',
        };
      }
    }

    // 本机 ICMP：固定 5 个包，统计整体丢包与延迟（不依赖外网 HTTP API）
    server.middlewares.use('/api/ping/host', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '', 'http://localhost');
      const ip = (urlObj.searchParams.get('ip') || '').trim();
      if (!ip || !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供合法 IPv4 地址' }));
        return;
      }
      try {
        const result = await icmpPing5(ip);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, ...result }));
      } catch (e: any) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e?.message || 'ping 失败' }));
      }
    });

    // ─── Traceroute 检测：对单个 IPv4 执行 traceroute，返回结构化跳数 ──────
    function parseTracerouteStdout(stdout: string): Array<{ hop: number; ip: string; rtt1: string; rtt2: string; rtt3: string }> {
      const lines = stdout.split('\n');
      const hops: Array<{ hop: number; ip: string; rtt1: string; rtt2: string; rtt3: string }> = [];
      for (const line of lines) {
        // Linux traceroute -n 格式:
        //   -q3 (默认):  " 1  1.2.3.4  0.123 ms  0.456 ms  0.789 ms"
        //   -q1:         " 3  172.24.1.166  17.612 ms"
        //   timeout:     " 2  * * *"  或  " 2  *"
        // Windows tracert -d 格式:   " 1    <1 ms    1 ms    1 ms  1.2.3.4"
        const trimmed = line.trim();
        if (!trimmed || /^traceroute|^Tracing|^over a maximum/i.test(trimmed)) continue;

        // Linux 格式 -q3 (3个rtt): " 1  1.2.3.4  0.123 ms  0.456 ms  0.789 ms"
        const linux3Match = trimmed.match(/^(\d+)\s+([\d.]+|\*)\s+([\d.]+\s*ms|\*)\s+([\d.]+\s*ms|\*)\s+([\d.]+\s*ms|\*)/);
        if (linux3Match) {
          hops.push({
            hop: parseInt(linux3Match[1], 10),
            ip: linux3Match[2] === '*' ? '*' : linux3Match[2],
            rtt1: linux3Match[3].replace(/\s+/g, ''),
            rtt2: linux3Match[4].replace(/\s+/g, ''),
            rtt3: linux3Match[5].replace(/\s+/g, ''),
          });
          continue;
        }

        // Linux 格式 -q1 (1个rtt): " 3  172.24.1.166  17.612 ms"
        const linux1Match = trimmed.match(/^(\d+)\s+([\d.]+)\s+([\d.]+\s*ms)/);
        if (linux1Match) {
          hops.push({
            hop: parseInt(linux1Match[1], 10),
            ip: linux1Match[2],
            rtt1: linux1Match[3].replace(/\s+/g, ''),
            rtt2: '',
            rtt3: '',
          });
          continue;
        }

        // Linux 格式 -q2 (2个rtt): " 3  172.24.1.166  17.612 ms  18.123 ms"
        const linux2Match = trimmed.match(/^(\d+)\s+([\d.]+|\*)\s+([\d.]+\s*ms|\*)\s+([\d.]+\s*ms|\*)\s*$/);
        if (linux2Match) {
          hops.push({
            hop: parseInt(linux2Match[1], 10),
            ip: linux2Match[2] === '*' ? '*' : linux2Match[2],
            rtt1: linux2Match[3].replace(/\s+/g, ''),
            rtt2: linux2Match[4].replace(/\s+/g, ''),
            rtt3: '',
          });
          continue;
        }

        // Windows 格式:  " 1    <1 ms    1 ms    1 ms  1.2.3.4"
        const winMatch = trimmed.match(/^(\d+)\s+(<?\d+\s*ms|\*)\s+(<?\d+\s*ms|\*)\s+(<?\d+\s*ms|\*)\s+([\d.]+|\S+)/);
        if (winMatch) {
          hops.push({
            hop: parseInt(winMatch[1], 10),
            ip: winMatch[5],
            rtt1: winMatch[2].replace(/\s+/g, ''),
            rtt2: winMatch[3].replace(/\s+/g, ''),
            rtt3: winMatch[4].replace(/\s+/g, ''),
          });
          continue;
        }

        // 全超时行: " 3  * * *" 或 " 3  *"
        const timeoutMatch = trimmed.match(/^(\d+)\s+\*[\s*]*$/);
        if (timeoutMatch) {
          hops.push({
            hop: parseInt(timeoutMatch[1], 10),
            ip: '*',
            rtt1: '*',
            rtt2: '*',
            rtt3: '*',
          });
        }
      }
      return hops;
    }

    /** 判断 traceroute hops 是否经过公网 IP（连通性判断） */
    function checkReachability(hops: Array<{ hop: number; ip: string }>): boolean {
      const privateRe = /^(10\.|192\.168\.|127\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.)/;
      for (const h of hops) {
        if (h.ip && h.ip !== '*' && !privateRe.test(h.ip)) return true;
      }
      return false;
    }

    /** 通过 SSH 在远程服务器执行 traceroute */
    function sshExecTraceroute(cfg: SshServerConfig, ip: string): Promise<{ stdout: string; stderr: string }> {
      return new Promise((resolve, reject) => {
        const conn = new SSHClient();
        const timer = setTimeout(() => { conn.end(); reject(new Error('SSH 执行超时 (65s)')); }, 65000);
        conn.on('ready', () => {
          conn.exec(`traceroute -n -q 1 -w 2 -m 30 ${ip}`, (err: any, stream: any) => {
            if (err) { clearTimeout(timer); conn.end(); reject(err); return; }
            let stdout = '', stderr = '';
            stream.on('data', (d: any) => { stdout += d.toString(); });
            stream.stderr.on('data', (d: any) => { stderr += d.toString(); });
            stream.on('close', () => { clearTimeout(timer); conn.end(); resolve({ stdout, stderr }); });
          });
        });
        conn.on('error', (err: any) => { clearTimeout(timer); reject(err); });
        conn.connect({
          host: cfg.host,
          port: cfg.port || 22,
          username: cfg.username,
          password: cfg.password,
          readyTimeout: 10000,
          algorithms: { kex: ['diffie-hellman-group14-sha256','diffie-hellman-group14-sha1','ecdh-sha2-nistp256','ecdh-sha2-nistp384','ecdh-sha2-nistp521','diffie-hellman-group-exchange-sha256'] },
        });
      });
    }

    // ─── SSH 远程服务器管理 + 测试 ─────────────────────────────────────
    server.middlewares.use('/api/ssh-servers', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const subPath = (req.url || '').split('?')[0].replace(/^\/+/, '');

      // ── /api/ssh-servers/test — GET 验证连接（curl cip.cc）
      if (subPath === 'test' || subPath === '/test') {
        if (req.method !== 'GET') { res.statusCode = 405; res.end(); return; }
        const serverId = (reqUrl.searchParams.get('id') || '').trim();
        if (!serverId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '缺少 id 参数' }));
          return;
        }
        const servers = loadSshServers();
        const srvCfg = servers.find(s => s.id === serverId);
        if (!srvCfg) {
          res.end(JSON.stringify({ success: false, message: `未找到服务器配置: ${serverId}` }));
          return;
        }
        try {
          const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
            const conn = new SSHClient();
            const timer = setTimeout(() => { conn.end(); reject(new Error('SSH 连接超时 (15s)')); }, 15000);
            conn.on('ready', () => {
              conn.exec('curl -s cip.cc', (err: any, stream: any) => {
                if (err) { clearTimeout(timer); conn.end(); reject(err); return; }
                let stdout = '', stderr = '';
                stream.on('data', (d: any) => { stdout += d.toString(); });
                stream.stderr.on('data', (d: any) => { stderr += d.toString(); });
                stream.on('close', () => { clearTimeout(timer); conn.end(); resolve({ stdout, stderr }); });
              });
            });
            conn.on('error', (err: any) => { clearTimeout(timer); reject(err); });
            conn.on('keyboard-interactive', (_n: any, _i: any, _l: any, _p: any, finish: any) => { finish([srvCfg.password]); });
            conn.connect({
              host: srvCfg.host,
              port: srvCfg.port || 22,
              username: srvCfg.username,
              password: srvCfg.password,
              tryKeyboard: true,
              readyTimeout: 10000,
              algorithms: { kex: ['diffie-hellman-group14-sha256','diffie-hellman-group14-sha1','ecdh-sha2-nistp256','ecdh-sha2-nistp384','ecdh-sha2-nistp521','diffie-hellman-group-exchange-sha256'] },
            });
          });
          res.end(JSON.stringify({ success: true, output: result.stdout, stderr: result.stderr, serverName: srvCfg.name }));
        } catch (e: any) {
          res.end(JSON.stringify({ success: false, message: `SSH 连接失败: ${e?.message || '未知错误'}`, serverName: srvCfg.name }));
        }
        return;
      }

      // ── /api/ssh-servers — GET 列表
      if (req.method === 'GET') {
        const servers = loadSshServers();
        const masked = servers.map(s => ({ ...s, password: s.password ? '******' : '' }));
        res.end(JSON.stringify({ success: true, servers: masked }));
        return;
      }

      // ── /api/ssh-servers — POST 添加/更新（使用回调模式，兼容 Vite dev server）
      if (req.method === 'POST') {
        const _chunks: Buffer[] = [];
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', () => {
          try {
            const body = Buffer.concat(_chunks).toString('utf-8');
            const data = JSON.parse(body);
            const servers = loadSshServers();
            const item: SshServerConfig = {
              id: data.id || `srv_${Date.now()}`,
              name: data.name || '',
              host: data.host || '',
              port: data.port || 22,
              username: data.username || '',
              password: data.password || '',
            };
            if (!item.name || !item.host || !item.username) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '名称、地址、用户名不能为空' }));
              return;
            }
            const idx = servers.findIndex(s => s.id === item.id);
            const existing = idx >= 0 ? servers[idx] : undefined;
            if (isUnresolvableMask(item.password, existing)) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '新增服务器必须填写完整密码' }));
              return;
            }
            item.password = resolvePassword(item.password, existing);
            if (idx >= 0) {
              servers[idx] = item;
            } else {
              servers.push(item);
            }
            saveSshServers(servers);
            res.end(JSON.stringify({ success: true, server: { ...item, password: PASSWORD_MASK } }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e?.message || '请求解析失败' }));
          }
        });
        return;
      }

      // ── /api/ssh-servers — DELETE
      if (req.method === 'DELETE') {
        const deleteId = reqUrl.searchParams.get('id') || '';
        if (!deleteId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '缺少 id 参数' }));
          return;
        }
        const servers = loadSshServers();
        const filtered = servers.filter(s => s.id !== deleteId);
        saveSshServers(filtered);
        res.end(JSON.stringify({ success: true }));
        return;
      }

      res.statusCode = 405;
      res.end();
    });

    // ─── 远程数据同步专用服务器管理（与 traceroute 节点完全独立） ──────────
    server.middlewares.use('/api/sync-servers', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const subPath = (req.url || '').split('?')[0].replace(/^\/+/, '');

      // ── /api/sync-servers/test — GET 验证连接
      if (subPath === 'test' || subPath === '/test') {
        if (req.method !== 'GET') { res.statusCode = 405; res.end(); return; }
        const serverId = (reqUrl.searchParams.get('id') || '').trim();
        if (!serverId) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 id 参数' })); return; }
        const servers = loadSyncServers();
        const srvCfg = servers.find(s => s.id === serverId);
        if (!srvCfg) { res.end(JSON.stringify({ success: false, message: `未找到服务器配置: ${serverId}` })); return; }
        try {
          const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
            const conn = new SSHClient();
            const timer = setTimeout(() => { conn.end(); reject(new Error('SSH 连接超时 (15s)')); }, 15000);
            conn.on('ready', () => {
              conn.exec('curl -s cip.cc', (err: any, stream: any) => {
                if (err) { clearTimeout(timer); conn.end(); reject(err); return; }
                let stdout = '', stderr = '';
                stream.on('data', (d: any) => { stdout += d.toString(); });
                stream.stderr.on('data', (d: any) => { stderr += d.toString(); });
                stream.on('close', () => { clearTimeout(timer); conn.end(); resolve({ stdout, stderr }); });
              });
            });
            conn.on('error', (err: any) => { clearTimeout(timer); reject(err); });
            conn.on('keyboard-interactive', (_n: any, _i: any, _l: any, _p: any, finish: any) => { finish([srvCfg.password]); });
            conn.connect({
              host: srvCfg.host, port: srvCfg.port || 22, username: srvCfg.username, password: srvCfg.password,
              tryKeyboard: true, readyTimeout: 10000,
              algorithms: { kex: ['diffie-hellman-group14-sha256','diffie-hellman-group14-sha1','ecdh-sha2-nistp256','ecdh-sha2-nistp384','ecdh-sha2-nistp521','diffie-hellman-group-exchange-sha256'] },
            });
          });
          res.end(JSON.stringify({ success: true, output: result.stdout, stderr: result.stderr, serverName: srvCfg.name }));
        } catch (e: any) {
          res.end(JSON.stringify({ success: false, message: `SSH 连接失败: ${e?.message || '未知错误'}`, serverName: srvCfg.name }));
        }
        return;
      }

      // ── GET 列表
      if (req.method === 'GET') {
        const servers = loadSyncServers();
        res.end(JSON.stringify({ success: true, servers: servers.map(s => ({ ...s, password: s.password ? '******' : '' })) }));
        return;
      }

      // ── POST 添加/更新
      if (req.method === 'POST') {
        const _chunks: Buffer[] = [];
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(_chunks).toString('utf-8'));
            const servers = loadSyncServers();
            const item: SshServerConfig = {
              id: data.id || `sync_${Date.now()}`,
              name: data.name || '', host: data.host || '',
              port: data.port || 22, username: data.username || '', password: data.password || '',
            };
            if (!item.name || !item.host || !item.username) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '名称、地址、用户名不能为空' }));
              return;
            }
            const idx = servers.findIndex(s => s.id === item.id);
            const existing = idx >= 0 ? servers[idx] : undefined;
            if (isUnresolvableMask(item.password, existing)) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '新增服务器必须填写完整密码' }));
              return;
            }
            item.password = resolvePassword(item.password, existing);
            if (idx >= 0) {
              servers[idx] = item;
            } else {
              servers.push(item);
            }
            saveSyncServers(servers);
            res.end(JSON.stringify({ success: true, server: { ...item, password: PASSWORD_MASK } }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e?.message || '请求解析失败' }));
          }
        });
        return;
      }

      // ── DELETE
      if (req.method === 'DELETE') {
        const deleteId = reqUrl.searchParams.get('id') || '';
        if (!deleteId) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 id 参数' })); return; }
        const servers = loadSyncServers();
        saveSyncServers(servers.filter(s => s.id !== deleteId));
        res.end(JSON.stringify({ success: true }));
        return;
      }

      res.statusCode = 405;
      res.end();
    });

    // ─── AB 段标记 CRUD ─────────────────────────────────────────────────
    server.middlewares.use('/api/ab-tags', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const subPath = (req.url || '').split('?')[0].replace(/^\/+/, '');

      // POST /api/ab-tags/custom-regions
      if (subPath === 'custom-regions' && req.method === 'POST') {
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const { regions } = JSON.parse(body);
            if (!Array.isArray(regions)) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'regions 必须是数组' })); return; }
            const data = loadAbTags();
            data.customRegions = regions.map((r: any) => String(r).trim()).filter(Boolean);
            saveAbTags(data);
            res.end(JSON.stringify({ success: true }));
          } catch { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '请求体解析失败' })); }
        });
        return;
      }

      const abSegRegex = /^(\d{1,3})\.(\d{1,3})$/;
      function isValidAbSeg(v: string): boolean {
        const m = abSegRegex.exec(v);
        if (!m) return false;
        return Number(m[1]) <= 255 && Number(m[2]) <= 255;
      }

      // GET /api/ab-tags
      if (req.method === 'GET') {
        const data = loadAbTags();
        res.end(JSON.stringify({ success: true, data }));
        return;
      }

      // POST /api/ab-tags — 创建或更新
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c: Buffer) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const { id, abSegKey, tags } = JSON.parse(body);
            if (!abSegKey || !isValidAbSeg(abSegKey)) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'AB 段格式无效，应为 A.B（0-255.0-255）' })); return; }
            if (!Array.isArray(tags) || tags.length === 0) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '至少需要一个标记' })); return; }
            const data = loadAbTags();
            const now = new Date().toISOString();
            if (id) {
              const idx = data.records.findIndex(r => r.id === id);
              if (idx === -1) { res.statusCode = 404; res.end(JSON.stringify({ success: false, message: '记录不存在' })); return; }
              data.records[idx].abSegKey = abSegKey;
              data.records[idx].tags = tags;
              data.records[idx].updatedAt = now;
            } else {
              const existing = data.records.find(r => r.abSegKey === abSegKey);
              if (existing) { res.statusCode = 409; res.end(JSON.stringify({ success: false, message: `AB 段 ${abSegKey} 已存在，请编辑而非新建` })); return; }
              data.records.push({ id: `abt_${Date.now()}`, abSegKey, tags, createdAt: now, updatedAt: now });
            }
            saveAbTags(data);
            res.end(JSON.stringify({ success: true }));
          } catch { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '请求体解析失败' })); }
        });
        return;
      }

      // DELETE /api/ab-tags?id=xxx
      if (req.method === 'DELETE') {
        const deleteId = reqUrl.searchParams.get('id') || '';
        if (!deleteId) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 id 参数' })); return; }
        const data = loadAbTags();
        const before = data.records.length;
        data.records = data.records.filter(r => r.id !== deleteId);
        if (data.records.length === before) { res.statusCode = 404; res.end(JSON.stringify({ success: false, message: '记录不存在' })); return; }
        saveAbTags(data);
        res.end(JSON.stringify({ success: true }));
        return;
      }

      res.statusCode = 405;
      res.end();
    });

    server.middlewares.use('/api/traceroute/run', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'GET') { res.statusCode = 405; res.end(); return; }

      const urlObj = new URL(req.url || '', 'http://localhost');
      const ip = (urlObj.searchParams.get('ip') || '').trim();
      const serverId = (urlObj.searchParams.get('server') || '').trim();

      if (!ip || !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供合法 IPv4 地址' }));
        return;
      }

      // 远程 SSH 执行
      if (serverId && serverId !== 'local') {
        const servers = loadSshServers();
        const srvCfg = servers.find(s => s.id === serverId);
        if (!srvCfg) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ success: false, ip, message: `未找到服务器配置: ${serverId}` }));
          return;
        }
        try {
          const { stdout } = await sshExecTraceroute(srvCfg, ip);
          const hops = parseTracerouteStdout(stdout || '');
          const reachable = checkReachability(hops);
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, ip, hops, raw: stdout, reachable, serverName: srvCfg.name }));
        } catch (e: any) {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify({ success: false, ip, message: `SSH 连接失败: ${e?.message || '未知错误'}`, serverName: srvCfg.name }));
        }
        return;
      }

      // 本地执行
      try {
        const isWin = process.platform === 'win32';
        const cmd = isWin ? 'tracert' : 'traceroute';
        const args = isWin
          ? ['-d', '-h', '30', '-w', '3000', ip]
          : ['-n', '-m', '30', '-w', '3', ip];
        const { stdout } = await execFileAsync(cmd, args, {
          timeout: 65000,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 1024 * 1024,
        });
        const hops = parseTracerouteStdout(stdout || '');
        const reachable = checkReachability(hops);
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, ip, hops, raw: stdout, reachable }));
      } catch (e: any) {
        const stdout = typeof e?.stdout === 'string' ? e.stdout : '';
        if (stdout.length > 20) {
          const hops = parseTracerouteStdout(stdout);
          const reachable = checkReachability(hops);
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, ip, hops, raw: stdout, partial: true, reachable }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ success: false, ip, message: e?.message || 'traceroute 执行失败（请确认系统已安装 traceroute）' }));
      }
    });

    // ─── 远程数据同步：从已配置的 SSH 服务器拉取 ip-data.json 等文件 ────────
    server.middlewares.use('/api/remote-sync/pull', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
      res.setHeader('Content-Type', 'application/json');

      try {
        const body = JSON.parse(await readRequestBody(req));
        const serverId: string = body.serverId || '';
        const remotePath: string = (body.remotePath || '/app').replace(/\/+$/, '');
        const files: string[] = Array.isArray(body.files) ? body.files : ['ip-data.json'];
        const dryRun: boolean = !!body.dryRun;

        if (!serverId) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '缺少 serverId' }));
          return;
        }

        const servers = loadSyncServers();
        const srvCfg = servers.find(s => s.id === serverId);
        if (!srvCfg) {
          res.statusCode = 404;
          res.end(JSON.stringify({ success: false, message: `未找到服务器配置: ${serverId}` }));
          return;
        }

        const allowedFiles: Record<string, string> = {
          'ip-data.json': dataFilePath,
          'ipxo-cache.json': ipxoCachePath,
          'users.json': usersFilePath,
          'notify-config.json': notifyConfigPath,
          'ipxo-config.json': ipxoConfigPath,
          'asn-standby-groups.json': asnStandbyFilePath,
          'ipxo-upcoming-status.json': upcomingStatusPath,
          'zen-config.json': zenConfigFilePath,
          'platform-settings.json': platformSettingsPath,
          'cds-config.json': cdsConfigFilePath,
          'larus-config.json': larusConfigPath,
          'larus-data.json': larusDataPath,
          'ab-tags.json': abTagsFilePath,
          'local-cart.json': path.resolve(__dirname, 'local-cart.json'),
          'ssh-servers.json': sshServersPath,
        };
        const filesToSync = files.filter(f => allowedFiles[f]);
        if (filesToSync.length === 0) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '没有合法的同步文件' }));
          return;
        }

        function sshCatFile(cfg: SshServerConfig, remoteFile: string): Promise<string> {
          return new Promise((resolve, reject) => {
            const conn = new SSHClient();
            const timer = setTimeout(() => { conn.end(); reject(new Error(`读取超时: ${remoteFile}`)); }, 30000);
            conn.on('ready', () => {
              conn.exec(`cat "${remoteFile}"`, (err: any, stream: any) => {
                if (err) { clearTimeout(timer); conn.end(); reject(err); return; }
                let out = '', errout = '';
                stream.on('data', (d: any) => { out += d.toString(); });
                stream.stderr.on('data', (d: any) => { errout += d.toString(); });
                stream.on('close', (code: number) => {
                  clearTimeout(timer);
                  conn.end();
                  if (code !== 0) reject(new Error(`cat 失败 (exit ${code}): ${errout.slice(0, 200)}`));
                  else resolve(out);
                });
              });
            });
            conn.on('error', (err: any) => { clearTimeout(timer); reject(err); });
            conn.on('keyboard-interactive', (_n: any, _i: any, _l: any, _p: any, finish: any) => { finish([cfg.password]); });
            conn.connect({
              host: cfg.host, port: cfg.port || 22,
              username: cfg.username, password: cfg.password,
              tryKeyboard: true,
              readyTimeout: 10000,
              algorithms: { kex: ['diffie-hellman-group14-sha256', 'diffie-hellman-group14-sha1', 'ecdh-sha2-nistp256', 'ecdh-sha2-nistp384', 'ecdh-sha2-nistp521', 'diffie-hellman-group-exchange-sha256'] },
            });
          });
        }

        const resultMap: Record<string, any> = {};

        for (const filename of filesToSync) {
          const remoteFile = `${remotePath}/${filename}`;
          const localPath = allowedFiles[filename];

          let content: string;
          try {
            content = await sshCatFile(srvCfg, remoteFile);
          } catch (e: any) {
            resultMap[filename] = { success: false, message: e?.message || 'SSH 读取失败' };
            continue;
          }

          let parsed: any;
          try {
            parsed = JSON.parse(content);
          } catch {
            resultMap[filename] = { success: false, message: '远程文件 JSON 解析失败' };
            continue;
          }

          const info: any = { success: true, size: content.length, dryRun };
          if (filename === 'ip-data.json') {
            info.segments = Array.isArray(parsed.ipSegments) ? parsed.ipSegments.length : 0;
            info.asns = Array.isArray(parsed.asns) ? parsed.asns.length : 0;
            info.suppliers = Array.isArray(parsed.suppliers) ? parsed.suppliers.length : 0;
            info.projectGroups = Array.isArray(parsed.projectGroups) ? parsed.projectGroups.length : 0;
          } else if (filename === 'ipxo-cache.json') {
            info.cachedAt = parsed.cachedAt || null;
            info.count = Array.isArray(parsed.services) ? parsed.services.length : 0;
          } else if (filename === 'users.json') {
            info.userCount = Array.isArray(parsed.users) ? parsed.users.length : 0;
          } else if (filename === 'asn-standby-groups.json') {
            info.groupACount = Array.isArray(parsed.A?.items) ? parsed.A.items.length : 0;
            info.groupBCount = Array.isArray(parsed.B?.items) ? parsed.B.items.length : 0;
          } else if (filename === 'ipxo-upcoming-status.json') {
            info.upcomingCount = typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0;
          } else if (filename === 'zen-config.json') {
            info.entryCount = typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0;
          } else if (filename === 'platform-settings.json') {
            info.entryCount = typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0;
          } else if (filename === 'cds-config.json') {
            info.entryCount = typeof parsed === 'object' && parsed !== null ? Object.keys(parsed).length : 0;
          } else if (filename === 'larus-config.json') {
            info.hasCookie = !!(parsed.cookie || parsed.Cookie);
          } else if (filename === 'larus-data.json') {
            info.recordCount = Array.isArray(parsed.allocations) ? parsed.allocations.length : (Array.isArray(parsed) ? parsed.length : 0);
          } else if (filename === 'ab-tags.json') {
            info.recordCount = Array.isArray(parsed.records) ? parsed.records.length : 0;
          } else if (filename === 'local-cart.json') {
            info.itemCount = Array.isArray(parsed.items) ? parsed.items.length : 0;
          } else if (filename === 'ssh-servers.json') {
            info.serverCount = Array.isArray(parsed) ? parsed.length : 0;
          }

          if (!dryRun) {
            if (fs.existsSync(localPath)) {
              const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
              const backupPath = `${localPath}.bak.${ts}`;
              fs.copyFileSync(localPath, backupPath);
              info.backupPath = backupPath;
            }
            fs.writeFileSync(localPath, JSON.stringify(parsed, null, 2), 'utf-8');
            info.written = true;
          }

          resultMap[filename] = info;
        }

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, server: srvCfg.name, dryRun, results: resultMap }));
      } catch (e: any) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: false, message: e?.message || '同步操作失败' }));
      }
    });

    // IP → ASN：优先 Team Cymru DNS，可选合并 BGPView（在 api.bgpview.io 不可解析时仍可用 Cymru）
    server.middlewares.use('/api/bgp/lookup-ip', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '', 'http://localhost');
      const ip = (urlObj.searchParams.get('ip') || '').trim();
      if (!ip || !/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供合法 IPv4 地址' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      try {
        const cymru = await cymruIpToAsn(ip);
        const merged: any[] = [];
        if (cymru) {
          merged.push({
            asn: cymru.asn,
            name: `AS${cymru.asn} · ${cymru.prefix || '?'}`,
            description: `Team Cymru DNS · ${cymru.country} · ${cymru.registry}`,
            country_code: cymru.country,
          });
        }

        try {
          const data = await fetchHttpsJsonWithRetry(
            `https://api.bgpview.io/ip/${encodeURIComponent(ip)}`,
            2
          );
          const bgpAsns = data?.data?.asns;
          if (Array.isArray(bgpAsns)) {
            for (const x of bgpAsns) {
              if (x?.asn == null) continue;
              if (merged.some((m) => m.asn === x.asn)) continue;
              merged.push(x);
            }
          }
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                data: { asns: merged },
                source: cymru ? 'cymru+bgpview' : 'bgpview',
                bgpviewRaw: data,
              },
            })
          );
          return;
        } catch {
          /* ENOTFOUND / timeout — 仅用 Cymru */
        }

        if (merged.length === 0) {
          res.statusCode = 502;
          res.end(
            JSON.stringify({
              success: false,
              message:
                '无法解析 ASN（Team Cymru DNS 无记录或本机 DNS 不可用；且 BGPView 不可达）',
            })
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: { data: { asns: merged }, source: 'cymru' },
          })
        );
      } catch (e: any) {
        res.statusCode = 502;
        res.end(JSON.stringify({ success: false, message: e?.message || 'BGP 查询失败' }));
      }
    });

    server.middlewares.use('/api/bgp/lookup-asn', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '', 'http://localhost');
      const asnRaw = (urlObj.searchParams.get('asn') || '').replace(/^AS/i, '').trim();
      const asn = asnRaw.replace(/\D/g, '');
      if (!asn) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供 ASN' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      try {
        const data = await fetchHttpsJsonWithRetry(`https://api.bgpview.io/asn/${asn}`, 2);
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data }));
      } catch (e: any) {
        const cymru = await cymruAsnTxt(asn);
        if (cymru) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                source: 'cymru',
                data: {
                  asn: {
                    asn: parseInt(asn, 10),
                    name: cymru.descr,
                    description: cymru.raw,
                  },
                },
              },
            })
          );
          return;
        }
        res.statusCode = 502;
        res.end(JSON.stringify({ success: false, message: e?.message || 'ASN 查询失败' }));
      }
    });

    // IRR 检测 API - 验证 AS
    server.middlewares.use('/api/irr/verify/as', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const data = JSON.parse(body);
            const asn = normalizeAS(data.asn || '');
            const server = data.server || 'radb';
            const host = IRR_SERVERS[server] || IRR_SERVERS.radb;

            if (!asn) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: '请输入 AS 号' }));
              return;
            }

            const result = await whoisQuery(asn, server);
            const hasASet = result.includes('AS-SET') || result.includes('as-set');
            const success = !result.startsWith('错误') && (hasASet || result.includes('aut-num') || result.includes('as-block'));

            // 尝试查询 AS-SET
            const asNum = asn.replace('AS', '');
            const asetResults: any[] = [];
            for (const asetFormat of [`AS${asNum}:AS-CUSTOMERS`, `AS-AS${asNum}`]) {
              const asetResult = await whoisQuery(asetFormat, server);
              if (asetResult && !asetResult.startsWith('错误') && !asetResult.toLowerCase().includes('no entries')) {
                if (!asetResult.toLowerCase().substring(0, 200).includes('error')) {
                  asetResults.push({ name: asetFormat, data: asetResult });
                }
              }
            }

            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({
              type: 'as',
              query: asn,
              server: host,
              success: success || asetResults.length > 0,
              has_aset: hasASet || asetResults.length > 0,
              raw: result,
              aset_results: asetResults,
              error: result.startsWith('错误') ? result : null,
            }));
          } catch (err: any) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message || '服务器错误' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // IRR 检测 API - 验证路由
    server.middlewares.use('/api/irr/verify/route', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const data = JSON.parse(body);
            const prefix = (data.prefix || '').trim();
            const server = data.server || 'radb';
            const host = IRR_SERVERS[server] || IRR_SERVERS.radb;

            if (!prefix) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: '请输入 IP 前缀' }));
              return;
            }

            const result = await whoisQuery(prefix, server);
            const hasRoute = result.includes('route:') || result.includes('route6:');
            const success = !result.startsWith('错误') && hasRoute;

            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({
              type: 'route',
              query: prefix,
              server: host,
              success,
              has_route: hasRoute,
              raw: result,
              error: result.startsWith('错误') ? result : null,
            }));
          } catch (err: any) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message || '服务器错误' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // IRR 检测 API - 一键检测
    server.middlewares.use('/api/irr/verify/all', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const data = JSON.parse(body);
            const asn = normalizeAS(data.asn || '');
            const prefixesRaw = data.prefixes || '';
            const server = data.server || 'radb';
            const multiIrr = data.multi_irr === true || data.multi_irr === 'true' || data.multi_irr === '1';
            const fullMatrix = data.full_matrix === true || data.full_matrix === 'true' || data.full_matrix === '1';

            if (!asn) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: '请输入 AS 号' }));
              return;
            }

            // 解析前缀列表
            let prefixes: string[] = [];
            if (Array.isArray(prefixesRaw)) {
              prefixes = prefixesRaw.map(p => String(p).trim()).filter(Boolean);
            } else {
              prefixes = String(prefixesRaw).split(/[\n\s,]+/).map(p => p.trim()).filter(Boolean);
            }

            if (prefixes.length === 0) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: '请输入至少一个 IP 段' }));
              return;
            }

            const asNum = asn.replace('AS', '');
            const dbNames = Object.keys(IRR_SERVERS);
            const host = IRR_SERVERS[server] || IRR_SERVERS.radb;

            // 1. 检测 AS/AS-set
            let asResult: any;
            let asOk = false;

            if (fullMatrix) {
              // 并行查询所有数据库
              const asQueries = dbNames.map(srv => 
                whoisQuery(asn, srv).then(r => ({ srv, result: r }))
              );
              const asResults = await Promise.all(asQueries);
              
              const asMatrix: Record<string, string> = {};
              const asRaw: Record<string, string> = {};
              for (const { srv, result: r } of asResults) {
                const hasASet = r.includes('AS-SET') || r.includes('as-set') || r.includes('aut-num') || r.includes('as-block');
                asMatrix[srv] = hasASet ? 'ok' : 'none';
                asRaw[srv] = (r || '').substring(0, 400);
              }
              asOk = Object.values(asMatrix).some(v => v === 'ok');
              asResult = {
                ok: asOk,
                has_aset: asOk,
                matrix: asMatrix,
                raw: asRaw,
                found_in: dbNames.find(s => asMatrix[s] === 'ok') || null,
              };
            } else if (multiIrr) {
              // 并行查询所有数据库
              const asQueries = Object.entries(IRR_SERVERS).map(([name, host]) =>
                whoisQuery(asn, name).then(r => ({ name, result: r }))
              );
              const asResults = await Promise.all(asQueries);
              
              let foundIn: string | null = null;
              const allRaw: Record<string, string> = {};
              for (const { name, result: r } of asResults) {
                allRaw[name] = (r || '').substring(0, 500);
                const hasASet = r.includes('AS-SET') || r.includes('as-set') || r.includes('aut-num') || r.includes('as-block');
                if (hasASet && !foundIn) {
                  foundIn = name;
                  asOk = true;
                }
              }
              asResult = {
                ok: asOk,
                has_aset: asOk,
                raw: allRaw[foundIn || 'radb'] || '',
                found_in: foundIn,
                all_raw: allRaw,
              };
            } else {
              const r = await whoisQuery(asn, server);
              const hasASet = r.includes('AS-SET') || r.includes('as-set') || r.includes('aut-num') || r.includes('as-block');
              asOk = hasASet;
              asResult = {
                ok: asOk,
                has_aset: asOk,
                raw: r,
                error: r.startsWith('错误') ? r : null,
              };
            }

            // 2. 检测每个前缀 - 并行处理RPKI验证
            const originMatches = (originVal: string | null) => {
              if (!originVal) return false;
              const digits = originVal.replace(/\D/g, '');
              return digits === asNum;
            };

            // 并行执行所有前缀的RPKI验证
            const rpkiPromises = prefixes.map(prefix => {
              const prefixClean = prefix.trim();
              if (!prefixClean) return Promise.resolve({ prefix: prefixClean, rpki: null });
              return verifyRPKI(prefixClean, asNum).then(rpki => ({ prefix: prefixClean, rpki }));
            });
            const rpkiResults = await Promise.all(rpkiPromises);
            const rpkiMap = new Map(rpkiResults.map(r => [r.prefix, r.rpki]));

            // 并行处理所有前缀的IRR查询
            const prefixChecks: any[] = [];
            const prefixPromises = prefixes.map(async (prefix) => {
              const prefixClean = prefix.trim();
              if (!prefixClean) return null;

              const rpkiResult = rpkiMap.get(prefixClean) || null;

              if (fullMatrix) {
                // 并行查询所有数据库
                const routeQueries = dbNames.map(srv =>
                  whoisQuery(prefixClean, srv).then(r => ({ srv, result: r }))
                );
                const routeResults = await Promise.all(routeQueries);
                
                const routeMatrix: Record<string, string> = {};
                const rawByDb: Record<string, string> = {};
                for (const { srv, result: r } of routeResults) {
                  const objs = parseRouteObjects(r || '');
                  rawByDb[srv] = (r || '').substring(0, 350);
                  const matched = objs.filter(o => originMatches(o.origin));
                  const hasRoute = objs.length > 0;
                  if (matched.length > 0) {
                    routeMatrix[srv] = 'ok';
                  } else if (hasRoute) {
                    routeMatrix[srv] = 'wrong_origin';
                  } else {
                    routeMatrix[srv] = 'none';
                  }
                }
                const hasOurRoute = Object.values(routeMatrix).some(v => v === 'ok');
                return {
                  prefix: prefixClean,
                  has_route: Object.values(routeMatrix).some(v => v === 'ok' || v === 'wrong_origin'),
                  origin_match: hasOurRoute,
                  ok: hasOurRoute,
                  found_in: dbNames.find(s => routeMatrix[s] === 'ok') || null,
                  matrix: routeMatrix,
                  rpki: rpkiResult,
                  raw: dbNames.map(s => `[${s}]\n${rawByDb[s] || ''}`).join('\n---\n'),
                };
              } else if (multiIrr) {
                // 并行查询所有数据库
                const routeQueries = Object.entries(IRR_SERVERS).map(([srvName, srvHost]) =>
                  whoisQuery(prefixClean, srvName).then(r => ({ srvName, result: r }))
                );
                const routeResults = await Promise.all(routeQueries);
                
                let foundIn: string | null = null;
                const routeObjects: any[] = [];
                const combinedRaw: string[] = [];
                let hasAnyRoute = false;
                for (const { srvName, result: r } of routeResults) {
                  const objs = parseRouteObjects(r || '');
                  combinedRaw.push(`[${srvName}]\n${(r || '').substring(0, 300)}`);
                  hasAnyRoute = hasAnyRoute || objs.length > 0;
                  const matched = objs.filter(o => originMatches(o.origin));
                  if (matched.length > 0 && !foundIn) {
                    foundIn = srvName;
                    routeObjects.push(...objs);
                  }
                }
                const hasOurRoute = foundIn !== null;
                return {
                  prefix: prefixClean,
                  has_route: hasAnyRoute,
                  origin_match: hasOurRoute,
                  route_objects: routeObjects,
                  rpki: rpkiResult,
                  raw: combinedRaw.length > 0 ? combinedRaw.slice(0, 4).join('\n---\n') : null,
                  ok: hasOurRoute,
                  found_in: foundIn,
                };
              } else {
                const routeResult = await whoisQuery(prefixClean, server);
                const routeObjects = parseRouteObjects(routeResult || '');
                const matched = routeObjects.filter(ro => originMatches(ro.origin));
                const hasOurRoute = matched.length > 0;
                const hasAnyRoute = routeObjects.length > 0;
                return {
                  prefix: prefixClean,
                  has_route: hasAnyRoute,
                  origin_match: hasOurRoute,
                  route_objects: routeObjects,
                  rpki: rpkiResult,
                  raw: routeResult,
                  ok: hasOurRoute,
                  found_in: null,
                };
              }
            });

            const prefixResults = await Promise.all(prefixPromises);
            prefixChecks.push(...prefixResults.filter(r => r !== null));

            const allPrefixOk = prefixChecks.every(p => p.ok);
            const allRpkiOk = prefixChecks.every(p => p.rpki?.ok === true);
            const overallOk = asOk && allPrefixOk && allRpkiOk;

            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({
              asn,
              prefixes: prefixChecks.map(p => p.prefix),
              server: host,
              overall_ok: overallOk,
              multi_irr: multiIrr,
              full_matrix: fullMatrix,
              db_names: dbNames,
              db_scopes: IRR_SCOPES,
              all_rpki_ok: allRpkiOk,
              as_check: {
                ok: asOk,
                has_aset: asOk,
                raw: asResult.raw,
                error: asResult.error,
                found_in: asResult.found_in,
                matrix: asResult.matrix,
              },
              prefix_checks: prefixChecks,
            }));
          } catch (err: any) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message || '服务器错误' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // IRR 检测 API - 批量验证
    server.middlewares.use('/api/irr/verify/bulk', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const data = JSON.parse(body);
            const asn = (data.asn || '').trim();
            const prefixesRaw = data.prefixes || '';
            const server = data.server || 'radb';

            if (!asn && !prefixesRaw) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: '请输入 AS 号或前缀' }));
              return;
            }

            const results: any[] = [];
            if (asn) {
              const asnNorm = normalizeAS(asn);
              const host = IRR_SERVERS[server] || IRR_SERVERS.radb;
              const result = await whoisQuery(asnNorm, server);
              const hasASet = result.includes('AS-SET') || result.includes('as-set');
              const success = !result.startsWith('错误') && (hasASet || result.includes('aut-num') || result.includes('as-block'));
              results.push({
                type: 'as',
                query: asnNorm,
                server: host,
                success,
                has_aset: hasASet,
                raw: result,
                error: result.startsWith('错误') ? result : null,
              });
            }

            const prefixes = String(prefixesRaw).replace(/,/g, '\n').split(/\s+/).filter(Boolean);
            for (const prefix of prefixes) {
              const prefixClean = prefix.trim();
              if (!prefixClean) continue;
              const host = IRR_SERVERS[server] || IRR_SERVERS.radb;
              const result = await whoisQuery(prefixClean, server);
              const hasRoute = result.includes('route:') || result.includes('route6:');
              const success = !result.startsWith('错误') && hasRoute;
              results.push({
                type: 'route',
                query: prefixClean,
                server: host,
                success,
                has_route: hasRoute,
                raw: result,
                error: result.startsWith('错误') ? result : null,
              });
            }

            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 200;
            res.end(JSON.stringify({ results }));
          } catch (err: any) {
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err.message || '服务器错误' }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    /** Cheburcheck.ru：抓取检测结果页并解析「是否可用」、CDN、РКН（仅开发/preview 中间件） */
    server.middlewares.use('/api/cheburcheck/lookup', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '', 'http://localhost');
      const target = (urlObj.searchParams.get('target') || '').trim();
      if (target.length < 3 || target.length > 512) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供合法 target（IPv4 前缀等）' }));
        return;
      }
      const upstream = `https://cheburcheck.ru/check?target=${encodeURIComponent(target)}`;
      try {
        const html = await fetchHttpsText(upstream, 50000);
        const p = parseCheburcheckHtml(html);
        if (!p.parsed) {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: false,
              message: '未能解析 Cheburcheck 结果页（页面结构可能已变更）',
              upstream,
            })
          );
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            upstream,
            available: p.available,
            statusTitle: p.statusTitle,
            subheading: p.subheading,
            cdn: p.cdn,
            rkn: p.rkn,
          })
        );
      } catch (e: any) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 502;
        res.end(
          JSON.stringify({
            success: false,
            message: e?.message || '拉取 Cheburcheck 失败（请确认可访问 cheburcheck.ru，且使用本机 npm run dev / npm run preview）',
            upstream,
          })
        );
      }
    });

    /** Hurricane Electric bgp.he.net：抓取 Network Info，并尽量给出「路由相关条数」（Visibility 表行数或 BGPView 宣告方数） */
    server.middlewares.use('/api/bgphe/lookup', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET') {
        res.statusCode = 405;
        res.end();
        return;
      }
      const urlObj = new URL(req.url || '', 'http://localhost');
      const raw = (urlObj.searchParams.get('prefix') || '').trim();
      if (raw.length < 5 || raw.length > 128 || !/^[0-9a-fA-F.:\/\-]+$/i.test(raw) || !raw.includes('/')) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请提供有效前缀，如 147.125.148.0/24' }));
        return;
      }
      const heUrl = `https://bgp.he.net/net/${raw.replace(/^\//, '')}`;
      try {
        const html = await fetchHttpsText(heUrl, 55000);
        if (!/Announced By|bgp\.he\.net/i.test(html) && !/Hurricane Electric/i.test(html)) {
          res.setHeader('Content-Type', 'application/json');
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: false,
              message: '未识别为 HE 前缀页，可能前缀无效',
              heUrl,
            })
          );
          return;
        }
        const neti = parseBgpHeNetinfoHtml(html)
        const heVisRows = countBgpHeVisibilityDataRows(html)
        /** HE Network Info 里 「Announced by」表的非空数据行（多行为多源宣告时亦为多层） */
        const announcedTableRows = neti.announced.length
        let bgpUniqAsnCount = 0
        let bgpviewAsns: Array<{ asn?: number; name?: string }> | null = null
        try {
          const j = await fetchHttpsJson(
            `https://api.bgpview.io/prefix/${raw.replace(/^\//, '')}`,
            22000
          )
          const asnsRaw = j?.data?.asns
          if (Array.isArray(asnsRaw) && asnsRaw.length > 0) {
            const uniq = dedupeBgpViewAsns(asnsRaw)
            bgpUniqAsnCount = uniq.length
            bgpviewAsns = uniq.slice(0, 50).map((a) => ({ asn: a.asn, name: a.name }))
          }
        } catch {
          /* 忽略 BGPView 失败 */
        }

        /** 路由「表层」数：IPv4 优先由 Matching delegations 是否含严格父前缀判断 1/2 层；否则 Visibility 行；再否则 Announced×BGPView 合并 */
        const delHint = bgpHeDelegationLayerHint(raw, neti.delegations)
        let routeCount: number | null = null
        let countSource:
          | 'delegation_parent'
          | 'delegation_no_parent'
          | 'he_visibility'
          | 'bgpview'
          | 'he_announced'
          | 'merged'
          | 'none' = 'none'
        if (delHint === 'parent') {
          routeCount = 2
          countSource = 'delegation_parent'
        } else if (delHint === 'no_parent') {
          routeCount = 1
          countSource = 'delegation_no_parent'
        } else if (heVisRows > 0) {
          routeCount = heVisRows
          countSource = 'he_visibility'
        } else {
          const merged = Math.max(announcedTableRows, bgpUniqAsnCount)
          if (merged > 0) {
            routeCount = merged
            if (announcedTableRows > bgpUniqAsnCount) countSource = 'he_announced'
            else if (bgpUniqAsnCount > announcedTableRows) countSource = 'bgpview'
            else countSource = merged > 1 || announcedTableRows > 1 ? 'merged' : 'bgpview'
          }
        }
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            heUrl,
            routeCount: routeCount != null ? routeCount : null,
            countSource,
            heVisibilityTableRows: heVisRows,
            announcedTableRows,
            bgpUniqAsnCount,
            announcedBy: neti.announced,
            delegations: neti.delegations,
            bogonLine: neti.bogonLine,
            bgpviewAsns,
          })
        );
      } catch (e: any) {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 502;
        res.end(
          JSON.stringify({
            success: false,
            message: e?.message || '拉取 bgp.he.net 失败',
            heUrl,
          })
        );
      }
    });

    // IRR 数据库列表 API
    server.middlewares.use('/api/irr/servers', (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'GET') {
        res.setHeader('Content-Type', 'application/json');
        res.statusCode = 200;
        res.end(JSON.stringify({ servers: IRR_SERVERS, scopes: IRR_SCOPES }));
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    // 路由检测 API - RIPE Stat Routing Status
    server.middlewares.use('/api/routing/status', async (req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === 'GET' || req.method === 'POST') {
        let resource = '';
        if (req.method === 'POST') {
          const _chunks: Buffer[] = []; let body = '';
          req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
            try {
              try {
                const data = JSON.parse(body || '{}');
                resource = (data.resource || '').trim();
              } catch (e) {
                const url = new URL(req.url || '', `http://${req.headers.host}`);
                resource = url.searchParams.get('resource') || '';
              }
              await handleRoutingStatusRequest(res, resource);
            } catch (err: any) {
              console.error('[api/routing/status] 未捕获错误:', err);
              if (!res.headersSent) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 500;
                res.end(JSON.stringify({ error: err?.message || '服务器内部错误' }));
              }
            }
          });
        } else {
          try {
            const url = new URL(req.url || '', `http://${req.headers.host}`);
            resource = url.searchParams.get('resource') || '';
            await handleRoutingStatusRequest(res, resource);
          } catch (err: any) {
            console.error('[api/routing/status] GET 未捕获错误:', err);
            if (!res.headersSent) {
              res.setHeader('Content-Type', 'application/json');
              res.statusCode = 500;
              res.end(JSON.stringify({ error: err?.message || '服务器内部错误' }));
            }
          }
        }
      } else {
        res.statusCode = 405;
        res.end('Method Not Allowed');
      }
    });

    /** 常见 Tier 1 / 超大国际运营商 ASN（与 bgp.tools Connectivity 中「Tier 1 ISPs」区域常见集合对齐，用于路径统计） */
    const TIER1_ASN_LABELS: Record<string, string> = {
      '12956': 'Telxius',
      '7018': 'AT&T',
      '6830': 'Liberty',
      '6762': 'Sparkle',
      '6461': 'Zayo',
      '6453': 'Tata',
      '5511': 'Orange',
      '3491': 'PCCW',
      '3356': 'Lumen',
      '3320': 'DTAG',
      '3257': 'GTT',
      '2914': 'NTT',
      '174': 'Cogent',
      '1299': 'Arelion',
      '6939': 'Hurricane Electric',
    };
    const TIER1_ASN_SET = new Set(Object.keys(TIER1_ASN_LABELS));

    function normalizeIpv4PrefixInput(raw: string): string | null {
      const t = raw.trim();
      const m = t.match(/^((?:\d{1,3}\.){3}\d{1,3})\/(\d{1,2})$/);
      if (!m) return null;
      const octets = m[1].split('.').map((x) => parseInt(x, 10));
      if (octets.some((n) => n > 255)) return null;
      const pfx = parseInt(m[2], 10);
      if (pfx < 0 || pfx > 32) return null;
      return `${m[1]}/${m[2]}`;
    }

    function analyzeLookingGlassTier1(lgJson: any): {
      originAsn: string | undefined;
      pathObservationCount: number;
      tier1Asns: string[];
      tier1Details: Array<{ asn: string; name: string }>;
    } {
      const seenTier1 = new Set<string>();
      let originAsn: string | undefined;
      let pathObservationCount = 0;
      const rrcs = lgJson?.data?.rrcs;
      if (!Array.isArray(rrcs)) {
        return { originAsn, pathObservationCount: 0, tier1Asns: [], tier1Details: [] };
      }
      for (const rrc of rrcs) {
        const peers = rrc?.peers;
        if (!Array.isArray(peers)) continue;
        for (const peer of peers) {
          pathObservationCount++;
          if (originAsn == null && peer?.asn_origin != null && String(peer.asn_origin).trim() !== '') {
            originAsn = String(peer.asn_origin).trim();
          }
          const ap = peer?.as_path;
          if (typeof ap !== 'string' || !ap.trim()) continue;
          const hops = ap.trim().split(/\s+/).filter(Boolean);
          for (const hop of hops) {
            const digits = hop.replace(/\D/g, '');
            if (!digits) continue;
            if (TIER1_ASN_SET.has(digits)) seenTier1.add(digits);
          }
        }
      }
      const tier1Asns = Array.from(seenTier1).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
      const tier1Details = tier1Asns.map((asn) => ({
        asn,
        name: TIER1_ASN_LABELS[asn] || asn,
      }));
      return { originAsn, pathObservationCount, tier1Asns, tier1Details };
    }

    server.middlewares.use('/api/bgp/tier1-reception', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') {
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.statusCode = 405;
        res.end();
        return;
      }

      const sendJson = (code: number, obj: Record<string, unknown>) => {
        if (res.writableEnded) return;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.statusCode = code;
        res.end(JSON.stringify(obj));
      };

      const runOne = async (prefixRaw: string) => {
        const normalized = normalizeIpv4PrefixInput(prefixRaw);
        if (!normalized) {
          return {
            input: prefixRaw,
            success: false,
            error: '请输入合法 IPv4 前缀，格式如 74.1.46.0/24',
          };
        }
        const lgUrl = `https://stat.ripe.net/data/looking-glass/data.json?resource=${encodeURIComponent(normalized)}`;
        let lgJson: any;
        try {
          lgJson = await fetchHttpsJson(lgUrl, 90000);
        } catch (e: any) {
          return {
            prefix: normalized,
            success: false,
            error: e?.message || 'RIPE Looking Glass 请求失败',
          };
        }
        if (lgJson?.status !== 'ok') {
          const msg =
            typeof lgJson?.message === 'string' && lgJson.message.trim()
              ? lgJson.message.trim()
              : 'RIPE Looking Glass 返回状态非 ok';
          return {
            prefix: normalized,
            success: false,
            error: msg,
          };
        }
        const analyzed = analyzeLookingGlassTier1(lgJson);
        const tier1Count = analyzed.tier1Asns.length;
        const [ipPart, lenPart] = normalized.split('/');
        const bgpToolsConnectivityUrl = `https://bgp.tools/prefix/${ipPart}/${lenPart}#connectivity`;
        return {
          prefix: normalized,
          success: true,
          originAsn: analyzed.originAsn,
          pathObservationCount: analyzed.pathObservationCount,
          tier1Asns: analyzed.tier1Asns,
          tier1Details: analyzed.tier1Details,
          tier1Count,
          /** 路径中至少出现 2 个不同 Tier 1 ASN 时，视为已较好进入全球上游骨干（与 bgp.tools 多 Tier1 展示含义接近） */
          receptionLikelyOk: tier1Count >= 2,
          bgpToolsConnectivityUrl,
          source: 'ripe-looking-glass',
        };
      };

      if (req.method === 'GET') {
        const url = new URL(req.url || '', 'http://localhost');
        const prefix = (url.searchParams.get('prefix') || '').trim();
        if (!prefix) {
          sendJson(400, { success: false, message: '缺少 prefix 参数' });
          return;
        }
        try {
          const result = await runOne(prefix);
          sendJson(200, { success: true, result });
        } catch (e: any) {
          sendJson(500, { success: false, message: e?.message || '服务错误' });
        }
        return;
      }

      let body = '';
      req.on('data', (c) => {
        body += c.toString();
      });
      req.on('end', async () => {
        try {
          let prefixes: string[] = [];
          try {
            const j = JSON.parse(body || '{}');
            if (typeof j.prefix === 'string' && j.prefix.trim()) {
              prefixes = [j.prefix.trim()];
            } else if (Array.isArray(j.prefixes)) {
              prefixes = j.prefixes.map((x: unknown) => String(x || '').trim()).filter(Boolean);
            }
          } catch {
            sendJson(400, { success: false, message: 'JSON 格式错误' });
            return;
          }
          if (prefixes.length === 0) {
            sendJson(400, { success: false, message: '请提供 prefix 或 prefixes[]' });
            return;
          }
          const uniq = Array.from(new Set(prefixes));
          if (uniq.length > 30) {
            sendJson(400, { success: false, message: '单次最多检测 30 个前缀' });
            return;
          }
          const results: unknown[] = [];
          for (const p of uniq) {
            results.push(await runOne(p));
          }
          sendJson(200, { success: true, results });
        } catch (e: any) {
          sendJson(500, { success: false, message: e?.message || '服务错误' });
        }
      });
    });

    async function handleRoutingStatusRequest(res: any, resource: string) {
      const safeEnd = (code: number, body: string) => {
        if (res.writableEnded) return;
        try {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(body);
        } catch (e) {
          console.error('[api/routing/status] Response error:', e);
        }
      };
      if (!resource) {
        safeEnd(400, JSON.stringify({ error: '请输入 IP 前缀或 AS 号' }));
        return;
      }

      try {
        // 获取 Prefix Routing Consistency 数据（ASN 信息来源；RPKI 需 resource=ASN+prefix，暂不合并）
        const consistencyUrl = `https://stat.ripe.net/data/prefix-routing-consistency/data.json?resource=${encodeURIComponent(resource)}`;

        return new Promise((resolve) => {
          const urlObj1 = new URL(consistencyUrl);
          const httpModule1 = urlObj1.protocol === 'https:' ? https : http;
          const req1 = httpModule1.get(consistencyUrl, { timeout: 15000 }, (apiRes1) => {
            let data1 = '';
            apiRes1.on('data', (chunk) => { data1 += chunk.toString(); });
            apiRes1.on('end', () => {
              try {
                const consistencyData = JSON.parse(data1);
                safeEnd(200, JSON.stringify(consistencyData));
              } catch (e) {
                safeEnd(500, JSON.stringify({ error: '解析响应失败: ' + String(e) }));
              }
              resolve(null);
            });
          });
          req1.on('error', (err) => {
            safeEnd(500, JSON.stringify({ error: err.message }));
            resolve(null);
          });
          req1.on('timeout', () => {
            req1.destroy();
            safeEnd(500, JSON.stringify({ error: '请求超时' }));
            resolve(null);
          });
        });
      } catch (e: any) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: e.message || '服务器错误' }));
      }
    }

    // ===================== IPXO API 接口 =====================

    // 保存/获取 IPXO 配置
    server.middlewares.use('/api/ipxo/config', (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      if (req.method === 'GET') {
        const config = loadIpxoConfig();
        // 返回时隐藏 secret 中间部分
        if (config) {
          const cfg = config as any;
          const masked = {
            ...config,
            clientSecret: config.clientSecret.slice(0, 4) + '****' + config.clientSecret.slice(-4),
            abuseipdbApiKeySet: !!(cfg.abuseipdbApiKey),
            abuseipdbApiKey: cfg.abuseipdbApiKey
              ? cfg.abuseipdbApiKey.slice(0, 6) + '****'
              : '',
          };
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: masked }));
        } else {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: null }));
        }
        return;
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c.toString(); });
        req.on('end', () => {
          try {
            const { clientId, clientSecret, companyUuid, abuseipdbApiKey } = JSON.parse(body);
            if (!clientId || !clientSecret || !companyUuid) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少必填字段' }));
              return;
            }
            const cfg: any = { clientId, clientSecret, companyUuid };
            if (abuseipdbApiKey !== undefined) cfg.abuseipdbApiKey = abuseipdbApiKey;
            else {
              // 保留已有的 abuseipdbApiKey
              const existing = loadIpxoConfig() as any;
              if (existing?.abuseipdbApiKey) cfg.abuseipdbApiKey = existing.abuseipdbApiKey;
            }
            saveIpxoConfig(cfg);
            ipxoTokenCache = null; // 清除旧 token
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
        return;
      }
      res.statusCode = 405;
      res.end(JSON.stringify({ error: 'Method not allowed' }));
    });

    // IPXO 账单发票列表（GET 优先读缓存；POST 全量同步发票并更新缓存）
    server.middlewares.use('/api/ipxo/invoices', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const config = loadIpxoConfig();
      if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

      // POST：全量同步发票
      if (req.method === 'POST') {
        try {
          const { invoicesCount } = await refreshIpxoInvoices();
          const cache = loadIpxoCache();
          res.statusCode = 200;
          res.end(JSON.stringify({
            success: true,
            invoicesCount,
            cachedAt: cache?.cachedAt,
            message: `同步完成，共 ${invoicesCount} 条发票`,
          }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
        return;
      }

      // GET：从缓存读取（6小时内有效）
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        const cache = loadIpxoCache();
        const cacheValid = cache && !forceRefresh && (Date.now() - new Date(cache.cachedAt).getTime()) < 6 * 3600 * 1000;
        if (cacheValid && cache.invoices) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: cache.invoices, fromCache: true, cachedAt: cache.cachedAt }));
          return;
        }
        const result = await callIpxoApi(`/billing/v1/{tenant_uuid}/invoices`);
        res.statusCode = result.status === 200 ? 200 : result.status ?? 500;
        res.end(JSON.stringify({ success: result.status === 200, data: result.body }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // IPXO 订单列表
    server.middlewares.use('/api/ipxo/orders', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const result = await callIpxoApi(`/ecommerce/public/{tenant_uuid}/orders`);
        res.statusCode = result.status === 200 ? 200 : result.status ?? 500;
        res.end(JSON.stringify({ success: result.status === 200, data: result.body }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 已租用 IP 段列表（含分页，来自缓存，支持 no_asn 过滤）────────────
    server.middlewares.use('/api/ipxo/leased-segments', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const page = Math.max(1, parseInt(reqUrl.searchParams.get('page') || '1'));
        const pageSize = Math.min(200, Math.max(1, parseInt(reqUrl.searchParams.get('page_size') || '50')));
        const noAsnOnly = reqUrl.searchParams.get('no_asn') === '1';
        const searchSeg = (reqUrl.searchParams.get('search') || '').trim().toLowerCase();

        const cache = loadIpxoCache();
        if (!cache?.services?.data?.length) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: [], total: 0, page, pageSize, message: '缓存为空，请先刷新缓存' }));
          return;
        }

        // 读取本地 ip-data.json 补充 remark、projectGroups 等信息
        const localData = fs.existsSync(dataFilePath)
          ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
          : { ipSegments: [] };
        const localMap = new Map<string, any>();
        (localData.ipSegments || []).forEach((s: any) => { if (s.segment) localMap.set(s.segment, s); });
        const upcomingStore = loadUpcomingStatus();

        let items = cache.services.data.map((item: any) => {
          const bs = item.billing_service;
          const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          const loa: any[] = item.loa || [];
          const localSeg = segKey ? localMap.get(segKey) : null;
          return {
            segment: segKey,
            address: bs?.address,
            cidr: bs?.cidr,
            status: bs?.status,
            nextDueDate: bs?.next_due_date ? new Date(bs.next_due_date * 1000).toISOString().slice(0, 10) : null,
            recurringAmount: bs?.recurring_amount,
            serviceUuid: bs?.uuid,
            marketServiceUuid: item.market_service?.uuid,
            registry: item.market_service?.registry || '',
            // LOA / ASN 信息
            loa: loa.map((l: any) => ({
              uuid: l.uuid,
              asn: l.asn,
              asName: l.as_name,
              status: l.status,
            })),
            hasAsn: loa.some((l: any) => l.asn && (l.status || '').toLowerCase() === 'active'),
            // 购买日期：优先 IPXO start_date（刷新缓存后有），回退本地 purchaseDate
            purchaseDate: bs?.start_date
              ? new Date((bs.start_date as number) * 1000).toISOString().slice(0, 10)
              : (localSeg?.purchaseDate || ''),
            // 本地补充信息
            remark: upcomingStore[segKey]?.remark || localSeg?.remark || '',
            projectGroups: localSeg?.projectGroups || [],
            renewalStatus: localSeg?.renewalStatus || null,
          };
        });

        // 过滤：无 ASN
        if (noAsnOnly) items = items.filter((i: any) => !i.hasAsn);
        // 过滤：搜索（支持多值，空格/逗号/换行分隔，OR 匹配）
        if (searchSeg) {
          const keywords = searchSeg.split(/[\s,，\n]+/).map((k: string) => k.trim().toLowerCase()).filter(Boolean);
          if (keywords.length > 0) {
            items = items.filter((i: any) => {
              const seg = (i.segment || '').toLowerCase();
              const asnStrs = (i.loa || []).map((l: any) => [
                String(l.asn || ''),
                `as${l.asn || ''}`,
                (l.asName || '').toLowerCase(),
              ]).flat();
              return keywords.some((kw: string) => seg.includes(kw) || asnStrs.some((a: string) => a.includes(kw)));
            });
          }
        }

        const total = items.length;
        const start = (page - 1) * pageSize;
        const pageData = items.slice(start, start + pageSize);

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: pageData, total, page, pageSize, cachedAt: cache.cachedAt }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 验证 ASN 并添加 LOA 到购物车 ──────────────────────────────────────
    server.middlewares.use('/api/ipxo/loa/add-to-cart', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            // payload: { asn: number, subnets: string[], companyName?: string }
            const payload = JSON.parse(body);
            const { asn, subnets, companyName = '' } = payload;
            if (!asn || !subnets?.length) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少 asn 或 subnets 参数' }));
              return;
            }

            // 1. 验证 ASN
            const validateResult = await callIpxoApiPost(
              `/billing/v1/{tenant_uuid}/asn/validate/${asn}`,
              JSON.stringify({ subnets })
            );
            if (validateResult.status !== 200) {
              res.statusCode = 200;
              res.end(JSON.stringify({
                success: false,
                message: `ASN ${asn} 验证失败：${validateResult.body?.message || validateResult.body?.error || JSON.stringify(validateResult.body)}`,
                validateStatus: validateResult.status,
                validateBody: validateResult.body,
              }));
              return;
            }

            // 2. 添加 LOA 到购物车
            const cartBody = JSON.stringify({
              product_type: 'loa',
              billing_cycle: 0,
              product_fields: {
                asn: Number(asn),
                subnets,
                ...(companyName ? { company_name: companyName } : {}),
                max_length: 24,
                info: '',
                create_whois_inetnum: true,
                whois_data_exposed: false,
              },
              product_options: {
                selection: { roa: 'yes', radb: 'yes', route: 'yes' },
              },
            });
            const cartResult = await callIpxoApiPost(
              `/billing/v1/{tenant_uuid}/cart/items`,
              cartBody
            );

            // 200/201 成功；204 No Content 也是成功；409 Duplicate 视为"已在购物车"提示
            const cartOk = cartResult.status >= 200 && cartResult.status < 300;
            const cartDuplicate = cartResult.status === 409;
            const cartErrDetail = cartResult.body?.message
              || cartResult.body?.error
              || (typeof cartResult.body === 'string' && cartResult.body ? cartResult.body : `HTTP ${cartResult.status}`);
            console.log(`[LOA Cart] status=${cartResult.status}, body=`, cartResult.body);
            const loaCartSess = getTokenSession(req);
            if (loaCartSess && (cartOk || cartDuplicate)) {
              logAudit(req, loaCartSess.userId, loaCartSess.username, loaCartSess.role, 'ipxo.loa_add_to_cart', `ASN${asn}`, { asn, subnets, cartStatus: cartResult.status });
            }
            res.statusCode = 200;
            res.end(JSON.stringify({
              success: cartOk || cartDuplicate,
              message: cartOk
                ? `ASN ${asn} 验证通过，LOA 已加入购物车（${subnets.length} 个 IP 段），请前往 IPXO 平台完成支付`
                : cartDuplicate
                  ? `ASN ${asn} 已在购物车中，请前往 IPXO 平台完成支付`
                  : `LOA 加入购物车失败 [HTTP ${cartResult.status}]：${cartErrDetail}`,
              validateBody: validateResult.body,
              cartStatus: cartResult.status,
              cartBody: cartResult.body,
            }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } catch (e: any) {
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 单独更新 AbuseIPDB API Key（不影响其他 IPXO 配置） ───────────────
    server.middlewares.use('/api/ipxo/config/abuseipdb-key', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false })); return; }
      let body = '';
      req.on('data', (c: any) => { body += c.toString(); });
      req.on('end', () => {
        try {
          const { abuseipdbApiKey } = JSON.parse(body);
          if (!abuseipdbApiKey) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 abuseipdbApiKey' })); return; }
          const existing = loadIpxoConfig() as any;
          if (!existing) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
          existing.abuseipdbApiKey = abuseipdbApiKey;
          saveIpxoConfig(existing);
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true }));
        } catch (e: any) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
      });
    });

    // ─── AbuseIPDB 检测缓存（30 天有效期） ──────────────────────────────────
    const abuseCheckCachePath = path.resolve(__dirname, 'abuse-check-cache.json');
    const ABUSE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
    function loadAbuseCache(): Record<string, { checkedAt: number; data: any }> {
      try {
        if (fs.existsSync(abuseCheckCachePath)) return JSON.parse(fs.readFileSync(abuseCheckCachePath, 'utf-8'));
      } catch { /* ignore */ }
      return {};
    }
    function saveAbuseCache(cache: Record<string, { checkedAt: number; data: any }>) {
      const now = Date.now();
      const cleaned: typeof cache = {};
      for (const [k, v] of Object.entries(cache)) {
        if (now - v.checkedAt < ABUSE_CACHE_MAX_AGE_MS) cleaned[k] = v;
      }
      try { fs.writeFileSync(abuseCheckCachePath, JSON.stringify(cleaned, null, 2), 'utf-8'); } catch { /* ignore */ }
    }

    // ─── AbuseIPDB 检测代理（需在 ipxo-config.json 中配置 abuseipdbApiKey） ──
    server.middlewares.use('/api/abuse-check', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const ipxoCfg = loadIpxoConfig();
        const apiKey = (ipxoCfg as any)?.abuseipdbApiKey || '';
        if (!apiKey) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: false, message: '未配置 AbuseIPDB API Key（在 IPXO 配置中添加 abuseipdbApiKey 字段）' }));
          return;
        }
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const segment = reqUrl.searchParams.get('segment') || '';
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        if (!segment) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 segment 参数' })); return; }

        const network = segment.includes('/') ? segment : `${segment}/24`;

        // 查缓存（非强制刷新时）
        if (!forceRefresh) {
          const cache = loadAbuseCache();
          const cached = cache[network];
          if (cached && Date.now() - cached.checkedAt < ABUSE_CACHE_MAX_AGE_MS) {
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, data: cached.data, cached: true, cachedAt: new Date(cached.checkedAt).toISOString() }));
            return;
          }
        }

        /** 通用 AbuseIPDB GET 请求 */
        const abuseGet = (urlPath: string): Promise<any> => new Promise((resolve, reject) => {
          const apiReq = https.request({
            hostname: 'api.abuseipdb.com',
            path: urlPath,
            method: 'GET',
            headers: { 'Key': apiKey, 'Accept': 'application/json' },
            timeout: 15000,
          }, (apiRes) => {
            let d = '';
            apiRes.on('data', (c: any) => { d += c.toString(); });
            apiRes.on('end', () => {
              try { resolve({ status: apiRes.statusCode, body: JSON.parse(d) }); }
              catch { resolve({ status: apiRes.statusCode, body: d }); }
            });
          });
          apiReq.on('error', reject);
          apiReq.on('timeout', () => { apiReq.destroy(); reject(new Error('AbuseIPDB timeout')); });
          apiReq.end();
        });

        // 1) check-block：最近 30 天全网段
        const abuseResult = await abuseGet(
          `/api/v2/check-block?network=${encodeURIComponent(network)}&maxAgeInDays=30`
        );

        if (abuseResult.status !== 200) {
          res.statusCode = 200;
          const isQuotaExhausted = abuseResult.status === 429;
          res.end(JSON.stringify({ success: false, quotaExhausted: isQuotaExhausted, message: `AbuseIPDB API 返回 ${abuseResult.status}${abuseResult.body?.errors?.[0]?.detail ? ': ' + abuseResult.body.errors[0].detail : ''}` }));
          return;
        }

        const data = abuseResult.body?.data || {};
        const reported: any[] = data.reportedAddress || [];

        // 2) check（单 IP）：抽样 9 个 IP 查询 365 天，捕捉历史举报
        const baseParts = network.split('/')[0].split('.');
        const basePrefix = baseParts.slice(0, 3).join('.');
        const sampleSuffixes = [1, 28, 56, 84, 114, 142, 170, 198, 226];
        const alreadyReported = new Set(reported.map((r: any) => r.ipAddress));

        const sampleResults = await Promise.allSettled(
          sampleSuffixes.map(s => abuseGet(
            `/api/v2/check?ipAddress=${encodeURIComponent(basePrefix + '.' + s)}&maxAgeInDays=365&verbose`
          ))
        );

        for (const sr of sampleResults) {
          if (sr.status !== 'fulfilled' || sr.value.status !== 200) continue;
          const d = sr.value.body?.data;
          if (!d || d.totalReports <= 0 || alreadyReported.has(d.ipAddress)) continue;
          reported.push({
            ipAddress: d.ipAddress,
            numReports: d.totalReports,
            mostRecentReport: d.lastReportedAt,
            abuseConfidenceScore: d.abuseConfidenceScore,
            countryCode: d.countryCode,
            _source: 'sample365',
          });
          alreadyReported.add(d.ipAddress);
        }

        const totalReports = reported.reduce((sum: number, r: any) => sum + (r.numReports || 0), 0);
        const maxScore = reported.reduce((max: number, r: any) => Math.max(max, r.abuseConfidenceScore || 0), 0);
        const reportedCount = reported.length;
        const resultData = {
          networkAddress: data.networkAddress || network,
          abuseConfidenceScore: maxScore,
          numPossibleHosts: data.numPossibleHosts ?? 0,
          reportedIpCount: reportedCount,
          totalReports,
          addressSpaceDesc: data.addressSpaceDesc || '',
          reportedAddress: reported.slice(0, 20),
        };

        // 写入缓存
        const cache = loadAbuseCache();
        cache[network] = { checkedAt: Date.now(), data: resultData };
        saveAbuseCache(cache);

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: resultData }));
      } catch (e: any) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 移除 LOA（取消 IP 段 ASN 授权） ────────────────────────────────────
    server.middlewares.use('/api/ipxo/loa/remove', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const { serviceUuid, loaUuid, subnet } = JSON.parse(body);
            if (!serviceUuid || !loaUuid) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少 serviceUuid 或 loaUuid 参数' }));
              return;
            }
            const r = await callIpxoApiDelete(
              `/billing/v1/{tenant_uuid}/market/ipv4/services/${serviceUuid}/loa/${loaUuid}`
            );
            if (r.status >= 200 && r.status < 300) {
              const loaRemoveSess = getTokenSession(req);
              if (loaRemoveSess) logAudit(req, loaRemoveSess.userId, loaRemoveSess.username, loaRemoveSess.role, 'ipxo.loa_remove', subnet || serviceUuid, { serviceUuid, loaUuid, subnet });
              res.statusCode = 200;
              res.end(JSON.stringify({ success: true, message: `已移除 ${subnet || serviceUuid} 的 LOA 授权` }));
            } else {
              res.statusCode = 200;
              res.end(JSON.stringify({
                success: false,
                message: `移除失败 (HTTP ${r.status}): ${r.body?.message || r.body?.error || JSON.stringify(r.body).slice(0, 200)}`,
              }));
            }
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 购前检测：搜索 IPXO 市场可购买 IP 段 ─────────────────────────────
    // ─── 购前检测：A/AB 段聚合搜索（后端遍历分页+缓存） ──────────────────
    // POST { addrType: 'a'|'ab', values: string[], prefixLength, registry?, countryCode?, priceMin?, priceMax?, sortBy? }
    const marketSegCacheMap = new Map<string, { ts: number; items: any[] }>();
    const MARKET_SEG_CACHE_TTL = 30 * 60 * 1000; // 30 分钟

    async function fetchIpxoMarketAll(prefixLen: number, reg?: string, cc?: string): Promise<any[]> {
      const cacheKey = `allpw|${prefixLen}|${reg || ''}|${cc || ''}`;
      const cached = marketSegCacheMap.get(cacheKey);
      if (cached && Date.now() - cached.ts < MARKET_SEG_CACHE_TTL) {
        return cached.items;
      }
      const LIMIT = 1000;
      const CONCURRENCY = 10;

      async function fetchRange(pMin: number, pMax: number): Promise<any[]> {
        const params = new URLSearchParams();
        params.set('prefix_length', String(prefixLen));
        params.set('limit', String(LIMIT));
        if (reg) params.set('registrar', reg);
        if (cc) params.set('geo_country_code', cc);
        params.set('price_min', String(pMin));
        params.set('price_max', String(pMax));
        const r = await callIpxoApi(`/billing/v1/{tenant_uuid}/market/search?${params.toString()}`);
        if (r.status !== 200) return [];
        return r.body?.data || r.body?.items || [];
      }

      async function fetchBatch(ranges: [number, number][]): Promise<{ items: any[]; overflow: [number, number][] }> {
        const items: any[] = [];
        const overflow: [number, number][] = [];
        for (let i = 0; i < ranges.length; i += CONCURRENCY) {
          const batch = ranges.slice(i, i + CONCURRENCY);
          const results = await Promise.allSettled(batch.map(([min, max]) => fetchRange(min, max)));
          results.forEach((r, idx) => {
            if (r.status === 'fulfilled') {
              items.push(...r.value);
              if (r.value.length >= LIMIT) overflow.push(batch[idx]);
            }
          });
        }
        return { items, overflow };
      }

      const ranges: [number, number][] = [];
      for (let p = 0; p < 300; p += 10) ranges.push([p, p + 10]);
      ranges.push([300, 10000]);

      const { items: firstItems, overflow: ov1 } = await fetchBatch(ranges);
      let allItems = [...firstItems];

      if (ov1.length > 0) {
        const splitRanges = ov1.flatMap(([min, max]): [number, number][] => {
          const step = Math.max(1, Math.floor((max - min) / 3));
          const r: [number, number][] = [];
          for (let p = min; p < max; p += step) r.push([p, Math.min(p + step, max)]);
          return r;
        });
        const { items: splitItems } = await fetchBatch(splitRanges);
        allItems.push(...splitItems);
      }

      const seen = new Set<string>();
      allItems = allItems.filter(item => {
        const notation = item.notation || `${item.address_string}/${item.prefix_length || prefixLen}`;
        if (seen.has(notation)) return false;
        seen.add(notation);
        return true;
      });

      console.log(`[SegSearch] 市场全量数据 items=${allItems.length}`);
      marketSegCacheMap.set(cacheKey, { ts: Date.now(), items: allItems });
      for (const [k, v] of marketSegCacheMap) {
        if (Date.now() - v.ts >= MARKET_SEG_CACHE_TTL) marketSegCacheMap.delete(k);
      }
      return allItems;
    }

    server.middlewares.use('/api/ipxo/market/search-segments', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const body = await readBody(req);
        const { addrType = 'ab', values = [], prefixLength = 24, registry, countryCode, priceMin, priceMax, sortBy = 'price', forceRefresh = false } = body;
        if (!Array.isArray(values) || values.length === 0) {
          res.end(JSON.stringify({ success: false, message: '请提供搜索值' }));
          return;
        }

        if (forceRefresh) {
          for (const k of marketSegCacheMap.keys()) marketSegCacheMap.delete(k);
          console.log('[SegSearch] 手动刷新：已清除全部缓存');
        }

        let allRawItems: any[];
        const errors: string[] = [];
        try {
          allRawItems = [...await fetchIpxoMarketAll(prefixLength, registry?.toLowerCase(), countryCode?.toUpperCase())];
        } catch (e: any) {
          allRawItems = [];
          errors.push(e.message || '获取市场数据失败');
        }

        const cacheKey = `allpw|${prefixLength}|${(registry || '').toLowerCase()}|${(countryCode || '').toUpperCase()}`;
        const cacheEntry = marketSegCacheMap.get(cacheKey);
        const cacheTs = cacheEntry?.ts || Date.now();

        // 去重
        const seen = new Set<string>();
        allRawItems = allRawItems.filter(item => {
          const notation = item.notation || `${item.address_string}/${item.prefix_length || prefixLength}`;
          if (seen.has(notation)) return false;
          seen.add(notation);
          return true;
        });

        // 客户端过滤：精确匹配 A/AB 段
        const addrSet = new Set(values.map((v: string) => v.trim()));
        let filtered = allRawItems.filter(item => {
          const addr = item.address_string || item.notation?.split('/')[0] || '';
          const parts = addr.split('.');
          if (addrType === 'a') return addrSet.has(parts[0]);
          return addrSet.has(`${parts[0]}.${parts[1]}`);
        });

        // 价格过滤
        if (priceMin) filtered = filtered.filter(item => (item.pricing?.price || 0) >= priceMin);
        if (priceMax) filtered = filtered.filter(item => (item.pricing?.price || 0) <= priceMax);

        // 排序
        if (sortBy === 'price') filtered.sort((a, b) => (a.pricing?.price || 0) - (b.pricing?.price || 0));
        else if (sortBy === '-price') filtered.sort((a, b) => (b.pricing?.price || 0) - (a.pricing?.price || 0));

        res.end(JSON.stringify({
          success: true,
          data: { data: filtered, total: filtered.length },
          totalBeforeFilter: allRawItems.length,
          cacheTs,
          errors: errors.length > 0 ? errors : undefined,
        }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    server.middlewares.use('/api/ipxo/market/search', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        // 透传查询参数：prefix_length, geo_country_code, price_min, price_max, limit, sort, page 等
        const params = reqUrl.searchParams.toString();
        const result = await callIpxoApi(`/billing/v1/{tenant_uuid}/market/search${params ? '?' + params : ''}`);
        res.statusCode = result.status === 200 ? 200 : (result.status ?? 500);
        res.end(JSON.stringify({ success: result.status === 200, data: result.body }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 购前检测：精准查询指定 IP 段是否在 IPXO 市场可租用 ───────────────
    // POST { notations: string[] }  →  { results: [{ notation, available, item }] }
    server.middlewares.use('/api/ipxo/market/lookup', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        const chunks: Buffer[] = [];
        req.on('data', (chunk: any) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        req.on('end', async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const notations: string[] = (body.notations || []).map((n: string) => n.trim()).filter(Boolean);
            if (notations.length === 0) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '未提供 IP 段' }));
              return;
            }

            const results: any[] = [];
            for (const notation of notations) {
              const parts = notation.split('/');
              const address = parts[0]?.trim() || '';
              const prefixLength = parseInt(parts[1] || '24', 10);
              if (!address || isNaN(prefixLength)) {
                results.push({ notation, available: false, error: 'IP段格式无效' });
                continue;
              }
              // 策略：先尝试 notation 精确搜索，再 fallback 到 address_string 过滤
              let found: any = null;
              // 尝试 1：直接传 notation 参数
              const r1 = await callIpxoApi(
                `/billing/v1/{tenant_uuid}/market/search?notation=${encodeURIComponent(notation)}&prefix_length=${prefixLength}&limit=10`
              );
              if (r1.status === 200) {
                const items: any[] = r1.body?.data || r1.body?.items || [];
                found = items.find((i: any) => (i.notation || `${i.address_string}/${i.prefix_length}`) === notation);
              }
              // 尝试 2：address_string + prefix_length
              if (!found) {
                const r2 = await callIpxoApi(
                  `/billing/v1/{tenant_uuid}/market/search?address_string=${encodeURIComponent(address)}&prefix_length=${prefixLength}&limit=20`
                );
                if (r2.status === 200) {
                  const items2: any[] = r2.body?.data || r2.body?.items || [];
                  found = items2.find((i: any) => {
                    const n = i.notation || `${i.address_string}/${i.prefix_length}`;
                    return n === notation;
                  });
                }
              }
              if (found) {
                const geoSources = found.geo_data ? Object.values(found.geo_data) : [];
                const geoFirst: any = (geoSources.find((s: any) => (s as any)?.country_name) || geoSources[0] || {}) as any;
                results.push({
                  notation,
                  available: true,
                  price: found.pricing?.price || 0,
                  registry: (found.registrar || '').toUpperCase(),
                  country: geoFirst?.country_name || geoFirst?.country_code || '',
                  city: geoFirst?.city_name || '',
                  serviceUuid: found.pricing?.uuid || '',
                });
              } else {
                results.push({ notation, available: false });
              }
              // 控速：避免触发 IPXO API 频率限制
              if (notations.length > 1) await new Promise(r => setTimeout(r, 300));
            }
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, results }));
          } catch (e: any) {
            res.statusCode = 500;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 购前检测：获取购物车 ─────────────────────────────────────────────
    // ─── 购前检测：本地购物车记录（因 IPXO ecommerce API 网络不通，改为本地记录） ──
    // GET：读取本地购物车记录
    // POST：添加记录（添加到 IPXO 后同时写本地）
    // DELETE：清空本地记录
    server.middlewares.use('/api/ipxo/cart', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const localCartPath = path.resolve(__dirname, 'local-cart.json');
      const loadLocalCart = () => {
        try {
          if (fs.existsSync(localCartPath)) return JSON.parse(fs.readFileSync(localCartPath, 'utf-8'));
        } catch (_) {}
        return { items: [], updatedAt: null };
      };

      try {
        if (req.method === 'GET') {
          // GET 直接读取本地购物车，不需要 IPXO 配置
          const cart = loadLocalCart();
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: cart }));
          return;
        }
        if (req.method === 'DELETE') {
          fs.writeFileSync(localCartPath, JSON.stringify({ items: [], updatedAt: new Date().toISOString() }, null, 2), 'utf-8');
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, message: '本地购物车已清空' }));
          return;
        }

        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        if (req.method === 'POST') {
          const _chunks: Buffer[] = []; let body = '';
          req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
            try {
              const payload = JSON.parse(body);
              const items: any[] = Array.isArray(payload) ? payload : [payload];
              const results = [];
              const successItems = [];

              for (const item of items) {
                const cartBody = JSON.stringify({
                  product_type: 'ipv4',
                  billing_cycle: item.billing_cycle || 1,
                  product_fields: { address: item.address, cidr: Number(item.cidr) },
                });
                try {
                  const result = await callIpxoApiPost(
                    `/billing/v1/{tenant_uuid}/cart/items`,
                    cartBody
                  );
                  const ok = result.status >= 200 && result.status < 300;
                  results.push({ address: item.address, cidr: item.cidr, status: result.status, body: result.body });
                  if (ok) {
                    successItems.push({
                      address: item.address,
                      cidr: item.cidr,
                      segment: `${item.address}/${item.cidr}`,
                      price: item.price || null,
                      registry: item.registry || '',
                      addedAt: new Date().toISOString(),
                      cartUuid: result.body?.data?.uuid || result.body?.uuid || '',
                    });
                  }
                } catch (reqErr: any) {
                  // timeout 或网络错误 — IPXO 可能已处理，标记为 uncertain
                  results.push({ address: item.address, cidr: item.cidr, status: 0, body: { message: reqErr.message || 'request error' }, uncertain: true });
                  successItems.push({
                    address: item.address,
                    cidr: item.cidr,
                    segment: `${item.address}/${item.cidr}`,
                    price: item.price || null,
                    registry: item.registry || '',
                    addedAt: new Date().toISOString(),
                    cartUuid: '',
                    uncertain: true,
                  });
                }
              }

              // 写入本地购物车记录
              if (successItems.length > 0) {
                const cart = loadLocalCart();
                const existing = new Set(cart.items.map((i: any) => i.segment));
                const newItems = successItems.filter(i => !existing.has(i.segment));
                cart.items = [...cart.items, ...newItems];
                cart.updatedAt = new Date().toISOString();
                fs.writeFileSync(localCartPath, JSON.stringify(cart, null, 2), 'utf-8');
              }

              res.statusCode = 200;
              res.end(JSON.stringify({ success: true, results }));
            } catch (e: any) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: e.message }));
            }
          });

        } else {
          res.statusCode = 405;
          res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' }));
        }
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });
    server.middlewares.use('/api/ipxo/services', async (req, res, _next) => {
      // 子路径交给后续中间件处理
      if (req.url && (req.url.startsWith('/upcoming') || req.url.startsWith('/renewed') || req.url.startsWith('/sync-leased') || req.url === '-list' || req.url.startsWith('-list') || req.url.startsWith('/cancel') || req.url.startsWith('/refresh-selected'))) { _next(); return; }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const page = parseInt(reqUrl.searchParams.get('page') || '1');
        const perPage = parseInt(reqUrl.searchParams.get('per_page') || '15');
        const status = reqUrl.searchParams.get('status') || '';
        const search = (reqUrl.searchParams.get('search') || '').trim();
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';

        // 仅 active 时走缓存（缓存存全量 active 数据）
        const useCache = status === 'active' && !forceRefresh;
        const cache = useCache ? loadIpxoCache() : null;
        const cacheValid = cache && (Date.now() - new Date(cache.cachedAt).getTime()) < 6 * 3600 * 1000;

        // 缓存过期但仍存在 → 先返回旧缓存数据，后台刷新；避免直接调 IPXO API 无分页导致数据不全
        if (!cacheValid && cache?.services?.data?.length && useCache) {
          console.log('[IPXO Services] 缓存过期，后台触发刷新，先返回旧缓存数据');
          refreshIpxoCache().catch(e => console.error('[IPXO Services] 后台刷新缓存失败:', e.message));
        }

        if (cache?.services?.data?.length && useCache) {
          const localCancelledSet = new Set<string>();
          try {
            const ld = fs.existsSync(dataFilePath) ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8')) : { ipSegments: [] };
            for (const s of (ld.ipSegments || [])) {
              if (s.renewalStatus === 'cancelled' && s.segment) localCancelledSet.add(s.segment);
            }
            const upStore = loadUpcomingStatus();
            for (const [seg, st] of Object.entries(upStore)) {
              if ((st as any).renewalStatus === 'cancelled') localCancelledSet.add(seg);
            }
          } catch (_e) { /* ignore */ }
          let allData: any[] = cache.services.data.map((item: any) => {
            const bs = item.billing_service || {};
            const segKey = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
            return {
              ...item,
              _renewalStatus: localCancelledSet.has(segKey) ? 'cancelled' : 'active',
            };
          });

          // ASN 过滤（服务端）
          const asnFilter = reqUrl.searchParams.get('asn_filter') || '';
          const asnValue = (reqUrl.searchParams.get('asn_value') || '').replace(/^AS/i, '').trim();
          if (asnFilter === 'no_asn') {
            allData = allData.filter((item: any) => {
              const loa: any[] = item.loa || [];
              return !loa.some((l: any) => l.asn && (l.status || '').toLowerCase() === 'active');
            });
          } else if (asnFilter === 'specific' && asnValue) {
            allData = allData.filter((item: any) => {
              const loa: any[] = item.loa || [];
              return loa.some((l: any) => String(l.asn) === asnValue);
            });
          }

          // 搜索过滤：多关键词 OR 匹配 IP 段（搜索模式全量返回，不分页）
          if (search) {
            const keywords = search.split(/[\s,，;；]+/).filter(Boolean).map(k => k.toLowerCase());
            allData = allData.filter((item: any) => {
              const bs = item.billing_service || {};
              const subnet = `${bs.address || ''}/${bs.cidr ?? ''}`.toLowerCase();
              return keywords.some(k => subnet.includes(k));
            });
            res.statusCode = 200;
            res.end(JSON.stringify({
              success: true,
              fromCache: true,
              cachedAt: cache.cachedAt,
              data: {
                data: allData,
                meta: { current_page: 1, last_page: 1, per_page: allData.length, total: allData.length, from: 1, to: allData.length },
              },
            }));
            return;
          }

          // 分页返回
          const start = (page - 1) * perPage;
          const end = start + perPage;
          const pageData = allData.slice(start, end);
          const lastPage = Math.max(1, Math.ceil(allData.length / perPage));
          res.statusCode = 200;
          res.end(JSON.stringify({
            success: true,
            fromCache: true,
            cachedAt: cache.cachedAt,
            data: {
              data: pageData,
              meta: { current_page: page, last_page: lastPage, per_page: perPage, total: allData.length, from: start + 1, to: Math.min(end, allData.length) },
            },
          }));
          return;
        }

        // 无缓存或强制刷新：先触发完整缓存刷新，再从缓存返回
        if (status === 'active') {
          console.log('[IPXO Services] 无缓存或强制刷新，执行完整缓存刷新');
          try {
            await refreshIpxoCache();
            const freshCache = loadIpxoCache();
            if (freshCache?.services?.data?.length) {
              const localCancelledSet2 = new Set<string>();
              try {
                const ld2 = fs.existsSync(dataFilePath) ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8')) : { ipSegments: [] };
                for (const s of (ld2.ipSegments || [])) {
                  if (s.renewalStatus === 'cancelled' && s.segment) localCancelledSet2.add(s.segment);
                }
                const upStore2 = loadUpcomingStatus();
                for (const [seg, st] of Object.entries(upStore2)) {
                  if ((st as any).renewalStatus === 'cancelled') localCancelledSet2.add(seg);
                }
              } catch (_e) { /* ignore */ }
              let allData: any[] = freshCache.services.data.map((item: any) => {
                const bs = item.billing_service || {};
                const segKey = bs.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
                return {
                  ...item,
                  _renewalStatus: localCancelledSet2.has(segKey) ? 'cancelled' : 'active',
                };
              });
              if (search) {
                const keywords = search.split(/[\s,，;；]+/).filter(Boolean).map(k => k.toLowerCase());
                allData = allData.filter((item: any) => {
                  const bs = item.billing_service || {};
                  const subnet = `${bs.address || ''}/${bs.cidr ?? ''}`.toLowerCase();
                  return keywords.some(k => subnet.includes(k));
                });
              }
              const start = (page - 1) * perPage;
              const end = start + perPage;
              const pageData = search ? allData : allData.slice(start, end);
              const total = allData.length;
              const lastPage = search ? 1 : Math.max(1, Math.ceil(total / perPage));
              res.statusCode = 200;
              res.end(JSON.stringify({
                success: true,
                fromCache: true,
                cachedAt: freshCache.cachedAt,
                data: {
                  data: pageData,
                  meta: { current_page: search ? 1 : page, last_page: lastPage, per_page: search ? total : perPage, total, from: search ? 1 : start + 1, to: search ? total : Math.min(end, total) },
                },
              }));
              return;
            }
          } catch (e: any) {
            console.error('[IPXO Services] 缓存刷新失败，回退到直接 API:', e.message);
          }
        }

        // 回退：直接调 IPXO API（非 active 状态、或缓存刷新失败）
        let apiPath = `/billing/v1/{tenant_uuid}/market/ipv4/services?page=${page}&per_page=${Math.min(perPage, 500)}`;
        if (status) apiPath += `&status=${encodeURIComponent(status)}`;
        const result = await callIpxoApi(apiPath);
        res.statusCode = result.status === 200 ? 200 : result.status ?? 500;
        res.end(JSON.stringify({ success: result.status === 200, data: result.body }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── POST /api/ipxo/services/cancel ─── 取消续费（调用 IPXO terminate API）
    server.middlewares.use('/api/ipxo/services/cancel', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const payload = JSON.parse(body);
            const { services: serviceList, type = 'end_of_period', reason = 'End of project', useAgain = true } = payload;
            // serviceList: [{ billingUuid, marketUuid, subnet }]
            if (!Array.isArray(serviceList) || !serviceList.length) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少 services 参数' }));
              return;
            }

            const terminateBody = JSON.stringify({
              type,
              reason,
              details: '',
              meta: { use_again: useAgain },
            });

            const apiErrMsg = (r: any) => {
              const bodyMsg = r.body?.message || r.body?.error
                || (typeof r.body === 'string' ? (r.body || '空响应') : JSON.stringify(r.body).slice(0, 200));
              if (r.status === 401) return `认证失败 (HTTP 401，已自动重试): ${bodyMsg}`;
              return `失败 (HTTP ${r.status}): ${bodyMsg}`;
            };
            const isAlreadyTerminating = (r: any) =>
              r.status === 400 && typeof r.body?.error === 'string' &&
              r.body.error.toLowerCase().includes('termination');
            const isTerminateOk = (r: any) =>
              (r.status >= 200 && r.status < 300) ||
              isAlreadyTerminating(r) ||
              r.status === 409 ||   // 已有终止请求
              r.status === 422;     // 已在取消状态

            const results: any[] = [];
            for (const svc of serviceList) {
              const { billingUuid, marketUuid, ecommerceSubscriptionUuid, subnet } = svc;
              let ok = false;
              let msg = '';

              const tryTerminate = async (uuid: string, label: string) => {
                const r = await callIpxoApiPost(
                  `/ecommerce/public/{tenant_uuid}/subscriptions/${uuid}/terminate`,
                  terminateBody
                );
                if (isTerminateOk(r)) {
                  return { ok: true, msg: r.status >= 200 && r.status < 300 ? `取消成功${label}` : `取消已处理 (HTTP ${r.status})${label}` };
                }
                return { ok: false, status: r.status, msg: apiErrMsg(r) };
              };

              const uuidsToTry = [
                ecommerceSubscriptionUuid && { uuid: ecommerceSubscriptionUuid, label: '' },
                billingUuid && { uuid: billingUuid, label: ' (via billing UUID)' },
                marketUuid && { uuid: marketUuid, label: ' (via market UUID)' },
              ].filter(Boolean) as { uuid: string; label: string }[];

              if (!uuidsToTry.length) {
                msg = '缺少 UUID';
              } else {
                for (let i = 0; i < uuidsToTry.length; i++) {
                  const result = await tryTerminate(uuidsToTry[i].uuid, uuidsToTry[i].label);
                  if (result.ok) { ok = true; msg = result.msg; break; }
                  if (result.status !== 404 || i === uuidsToTry.length - 1) { msg = result.msg; break; }
                }
              }

              results.push({ subnet, billingUuid, marketUuid, ok, message: msg });
            }

            const successCount = results.filter(r => r.ok).length;
            const cancelSess = getTokenSession(req);
            if (cancelSess) {
              const cancelSubnets = results.map((r: any) => r.subnet || r.billingUuid || '').filter(Boolean);
              logAudit(req, cancelSess.userId, cancelSess.username, cancelSess.role, 'ipxo.cancel_renewal', cancelSubnets.slice(0, 10).join(','), { type, reason, total: results.length, successCount, results: results.slice(0, 20) });
            }
            res.statusCode = 200;
            res.end(JSON.stringify({
              success: true,
              message: `完成：${successCount}/${results.length} 个成功取消`,
              results,
            }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── POST /api/ipxo/services/refresh-selected ─── 按 UUID 刷新选中 IP 段
    server.middlewares.use('/api/ipxo/services/refresh-selected', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        const chunks: Buffer[] = [];
        req.on('data', (chunk: any) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', async () => {
          try {
            const { uuids } = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            if (!Array.isArray(uuids) || !uuids.length) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少 uuids 参数' }));
              return;
            }

            const CONCURRENCY = 10;
            const freshServices: any[] = [];
            const uuidSet = new Set(uuids as string[]);

            for (let i = 0; i < uuids.length; i += CONCURRENCY) {
              await Promise.all(
                uuids.slice(i, i + CONCURRENCY).map(async (uuid: string) => {
                  try {
                    const detail = await callIpxoApi(
                      `/billing/v1/{tenant_uuid}/market/ipv4/services/${uuid}`
                    );
                    if (detail.status === 200 && detail.body) {
                      freshServices.push(detail.body);
                    }
                  } catch (e: any) {
                    console.warn(`[IPXO RefreshSelected] ${uuid} 失败: ${e.message}`);
                  }
                })
              );
            }

            // 更新缓存
            const cache = loadIpxoCache();
            if (cache?.services?.data) {
              for (const fresh of freshServices) {
                const freshUuid = fresh.billing_service?.uuid;
                if (!freshUuid) continue;
                const idx = cache.services.data.findIndex(
                  (s: any) => s.billing_service?.uuid === freshUuid
                );
                if (idx >= 0) {
                  cache.services.data[idx] = fresh;
                } else {
                  cache.services.data.push(fresh);
                }
              }
              cache.cachedAt = new Date().toISOString();
              saveIpxoCache(cache);
            }

            console.log(`[IPXO RefreshSelected] 刷新 ${freshServices.length}/${uuids.length} 条`);
            res.statusCode = 200;
            res.end(JSON.stringify({
              success: true,
              updated: freshServices.length,
              services: freshServices,
            }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // IPXO 近期续费 IP 段（优先读缓存，按 days 过滤，附加近期续费独立状态）
    server.middlewares.use('/api/ipxo/services/upcoming', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const days = Math.min(Math.max(parseInt(reqUrl.searchParams.get('days') || '7'), 1), 90);
        const forceRefresh = reqUrl.searchParams.get('refresh') === '1';
        const nowSec = Math.floor(Date.now() / 1000);
        const endSec = nowSec + days * 86400;

        // 优先从缓存过滤（缓存存全量 active 数据）
        const cache = !forceRefresh ? loadIpxoCache() : null;
        const cacheValid = cache && (Date.now() - new Date(cache.cachedAt).getTime()) < 6 * 3600 * 1000;

        // 加载近期续费独立状态（续费标记+备注，不影响 IP 段管理）
        const upcomingStore = loadUpcomingStatus();

        // 加载 ip-data.json 建立 segment -> {projectGroups, supplier, renewalStatus} 映射
        const localData = fs.existsSync(dataFilePath)
          ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
          : { ipSegments: [] };
        const localSegInfoMap: Map<string, { projectGroups: string[]; supplier: string; renewalStatus?: string }> = new Map();
        for (const seg of (localData.ipSegments || [])) {
          if (seg.segment) {
            localSegInfoMap.set(seg.segment, {
              projectGroups: seg.projectGroups || [],
              supplier: safeStr(seg.supplier),
              renewalStatus: seg.renewalStatus || '',
            });
          }
        }

        const attachLocalStatus = (items: any[]) => items.map((item: any) => {
          const bs = item.billing_service;
          const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          const localStatus = segKey ? (upcomingStore[segKey] || {}) : {};
          const localInfo = segKey ? (localSegInfoMap.get(segKey) || {}) : {};
          return {
            ...item,
            _localRenewalStatus: localStatus.renewalStatus || 'not_renewed',
            _localRemark: localStatus.remark || '',
            _localProjectGroups: (localInfo as any).projectGroups || [],
            _localSupplier: safeStr((localInfo as any).supplier),
          };
        });

        /** 综合判断：IPXO 状态正常 + 近期续费状态未标记为 cancelled + ip-data.json 中未取消 */
        const isUpcomingRenewable = (item: any): boolean => {
          if (!isRenewableService(item)) return false;
          const bs = item.billing_service;
          const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          // 近期续费独立状态中标记为 cancelled
          if (segKey && upcomingStore[segKey]?.renewalStatus === 'cancelled') return false;
          // ip-data.json 中本地标记为 cancelled（在续费日前取消的情况）
          if (segKey && localSegInfoMap.get(segKey)?.renewalStatus === 'cancelled') return false;
          return true;
        };

        if (cacheValid && cache.services?.data?.length) {
          const matched = attachLocalStatus(cache.services.data
            .filter((item: any) => {
              const due = item.billing_service?.next_due_date;
              return due != null && due >= nowSec && due <= endSec && isUpcomingRenewable(item);
            })
            .sort((a: any, b: any) =>
              (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0)
            ));
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: matched, total: matched.length, days, fromCache: true, cachedAt: cache.cachedAt }));
          return;
        }

        // 无缓存：逐页拉取所有 active 服务
        const matched: any[] = [];
        let page = 1;
        const perPage = 100;
        let lastPage = 1;

        do {
          const result = await callIpxoApi(
            `/billing/v1/{tenant_uuid}/market/ipv4/services?page=${page}&per_page=${perPage}&status=active`
          );
          if (result.status !== 200) break;
          const body = result.body;
          const items: any[] = body?.data ?? [];
          lastPage = body?.meta?.last_page ?? 1;
          for (const item of items) {
            const due = item.billing_service?.next_due_date;
            if (due != null && due >= nowSec && due <= endSec && isUpcomingRenewable(item)) {
              matched.push(item);
            }
          }
          page++;
        } while (page <= lastPage);

        matched.sort((a, b) =>
          (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0)
        );

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: attachLocalStatus(matched), total: matched.length, days }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // IPXO 已续费 IP 段查询（展示近期已标记续费的条目，默认近 3 天，可自定义）
    // 来源 1：近期续费独立状态中标记为 renewed 且在 IPXO 缓存中的条目
    // 来源 2：ip-data.json 中 renewalDate 已过期（<=今天）且 renewalStatus 不是 cancelled 的 IP 段
    server.middlewares.use('/api/ipxo/services/renewed', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const days = Math.min(Math.max(parseInt(reqUrl.searchParams.get('days') || '3'), 1), 30);
        const nowSec = Math.floor(Date.now() / 1000);
        const startSec = nowSec - days * 86400;
        const todayStr = new Date().toISOString().slice(0, 10);

        const upcomingStore = loadUpcomingStatus();
        const cache = loadIpxoCache();

        // 提前加载 ip-data.json 建立 segment -> {projectGroups, supplier, purchaseDate} 映射
        const localData = fs.existsSync(dataFilePath)
          ? JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'))
          : { ipSegments: [] };
        const localSegInfoMap = new Map();
        for (const seg of (localData.ipSegments || [])) {
          if (seg.segment) {
            localSegInfoMap.set(seg.segment, {
              projectGroups: seg.projectGroups || [],
              supplier: safeStr(seg.supplier),
              purchaseDate: seg.purchaseDate || '',
            });
          }
        }

        // ── 来源 1：IPXO 缓存中符合已续费条件的条目 ──────────────────────────
        // 条件 A：在 upcomingStore 中手动标记为 renewed
        // 条件 B：next_due_date - 1个月 在查询时间范围内，且上次续费日晚于购买日（排除新购第一个月）
        // 额外排除：ip-data.json 中本地标记为 cancelled 的 IP 段
        const localCancelledSet = new Set(
          (localData.ipSegments || [])
            .filter((seg: any) => seg.renewalStatus === 'cancelled' && seg.segment)
            .map((seg: any) => seg.segment)
        );

        const cacheRenewed = (cache?.services?.data ?? [])
          .filter((item) => {
            const bs = item.billing_service;
            const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
            if (!segKey) return false;
            if (!isRenewableService(item)) return false; // 排除已终止服务
            // 排除本地已标记取消续费的 IP 段
            if (localCancelledSet.has(segKey)) return false;

            // 条件 A：手动标记为已续费
            // 用 updatedAt（标记时间）判断是否在查询的天数范围内
            if (upcomingStore[segKey]?.renewalStatus === 'renewed') {
              const updatedAt = upcomingStore[segKey]?.updatedAt;
              if (!updatedAt) return false;
              const updatedTs = Math.floor(new Date(updatedAt).getTime() / 1000);
              // 标记时间必须在查询范围内（startSec ~ nowSec）
              return updatedTs >= startSec && updatedTs <= nowSec;
            }

            // 条件 B：从 next_due_date 推算上次续费日
            // 要求 IP 段必须在 ip-data.json 中有记录（有 purchaseDate），否则无法验证续费周期
            const localInfo = localSegInfoMap.get(segKey) || {};
            const purchaseDate = (localInfo as any).purchaseDate || '';
            if (!purchaseDate) return false; // 未录入 IP 段管理的，不自动计入已续费
            const due = bs?.next_due_date;
            if (!due) return false;
            // next_due_date 必须在未来，或在过去 7 天内（缓存未及时刷新的宽限）
            // 超过 7 天的已到期段说明缓存严重过期，跳过
            if (due < nowSec - 7 * 86400) return false;
            // 上次续费日 = next_due_date - 1个月
            const nextDueDate = new Date(due * 1000);
            const lastRenewalDate = new Date(nextDueDate);
            lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
            const lastRenewalStr = lastRenewalDate.toISOString().slice(0, 10);
            const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
            // 上次续费日在查询范围内，且已经过了（< now）
            if (!(lastRenewalTs >= startSec && lastRenewalTs <= nowSec)) return false;
            // 排除新购第一个月：上次续费日必须晚于购买日
            if (lastRenewalStr <= purchaseDate) return false;
            return true;
          })
          .map((item) => {
            const bs = item.billing_service;
            const segKey = `${bs.address}/${bs.cidr}`;
            const localStatus = upcomingStore[segKey] || {};
            const localInfo = localSegInfoMap.get(segKey) || {};

            // 展示上次续费日（next_due_date - 1月），而不是下次到期日
            const nextDueDate = new Date(bs.next_due_date * 1000);
            const lastRenewalDate = new Date(nextDueDate);
            lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
            const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);

            return {
              ...item,
              billing_service: {
                ...bs,
                next_due_date: lastRenewalTs,              // 展示上次续费日
                _next_due_original: bs.next_due_date,       // 原下次到期日备用
              },
              _localRenewalStatus: 'renewed',
              _localRemark: localStatus.remark || '',
              _localProjectGroups: localInfo.projectGroups || [],
              _localSupplier: safeStr(localInfo.supplier),
              _source: 'ipxo_cache',
            };
          });

        // ── 来源 2：ip-data.json 中已过期且未取消的 IP 段 ────────────────────
        const cacheSegSet = new Set(
          (cache?.services?.data ?? []).map((item) => {
            const bs = item.billing_service;
            return bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          }).filter(Boolean)
        );

        const localRenewed = (localData.ipSegments || [])
          .filter((seg) => {
            if (!seg.segment || !seg.renewalDate || !seg.purchaseDate) return false;
            if (seg.renewalStatus === 'cancelled') return false;

            // 计算上次续费日：renewalDate（下次到期日）往前推1个月
            // 即上次续费 = renewalDate - 1 month
            const nextDueDate = new Date(seg.renewalDate);
            const lastRenewalDate = new Date(nextDueDate);
            lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
            const lastRenewalStr = lastRenewalDate.toISOString().slice(0, 10);

            // 购买日本身不算续费，上次续费日必须晚于购买日
            if (lastRenewalStr <= seg.purchaseDate) return false;

            // 上次续费日必须 <= 今天（已经发生的续费）
            if (lastRenewalStr > todayStr) return false;

            // 上次续费日在查询的天数范围内
            const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);
            if (lastRenewalTs < startSec) return false;

            return true;
          })
          .map((seg) => {
            if (cacheSegSet.has(seg.segment)) return null;
            const [address, cidrStr] = seg.segment.split('/');
            const cidr = cidrStr ? parseInt(cidrStr) : null;

            // 显示的日期用"上次续费日"（renewalDate - 1 month）
            const nextDueDate = new Date(seg.renewalDate);
            const lastRenewalDate = new Date(nextDueDate);
            lastRenewalDate.setMonth(lastRenewalDate.getMonth() - 1);
            const lastRenewalTs = Math.floor(lastRenewalDate.getTime() / 1000);

            return {
              billing_service: {
                address, cidr,
                next_due_date: lastRenewalTs,   // 展示上次续费日
                _next_due_original: Math.floor(nextDueDate.getTime() / 1000), // 原下次到期日备用
                recurring_amount: seg.monthlyPrice ?? 0,
                status: 'active',
                uuid: seg.id,
              },
              market_service: { registry: '', uuid: '' },
              loa: [],
              _localRenewalStatus: 'renewed',
              _localRemark: seg.remark || '',
              _localProjectGroups: seg.projectGroups || [],
              _localSupplier: safeStr(seg.supplier),
              _source: 'local_data',
            };
          })
          .filter(Boolean);

        const allRenewed = [...cacheRenewed, ...localRenewed]
          .sort((a, b) =>
            (a.billing_service?.next_due_date ?? 0) - (b.billing_service?.next_due_date ?? 0)
          );

        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: allRenewed, total: allRenewed.length, days }));
      } catch (e) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });


    // IPXO 缓存刷新（全量拉取 active 服务 + 发票，写入 ipxo-cache.json）
    server.middlewares.use('/api/ipxo/cache/refresh', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }

        // 复用 refreshIpxoCache() 统一刷新逻辑
        const { servicesCount, invoicesCount } = await refreshIpxoCache();
        const nowIso = new Date().toISOString();
        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          cachedAt: nowIso,
          servicesCount,
          invoicesCount,
          message: `缓存刷新完成：${servicesCount} 条服务，${invoicesCount} 条发票`,
        }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // 获取缓存状态
    server.middlewares.use('/api/ipxo/cache/status', (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const cache = loadIpxoCache();
        if (!cache) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, exists: false }));
          return;
        }
        const ageMs = Date.now() - new Date(cache.cachedAt).getTime();
        const ageMinutes = Math.floor(ageMs / 60000);
        const isExpired = ageMs > 6 * 3600 * 1000;
        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          exists: true,
          cachedAt: cache.cachedAt,
          ageMinutes,
          isExpired,
          servicesCount: cache.services?.data?.length ?? 0,
          invoicesCount: cache.invoices?.data?.length ?? 0,
          upcomingCount: cache.upcoming?.length ?? 0,
        }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // IPXO 同步到 IP 管理（预览 + 执行）
    server.middlewares.use('/api/ipxo/sync', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      try {
        // 从缓存加载已租用服务
        const cache = loadIpxoCache();
        if (!cache?.services?.data?.length) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '缓存为空，请先刷新缓存' }));
          return;
        }

        // 读取本地 ip-data.json
        let localData: any = { ipSegments: [] };
        if (fs.existsSync(dataFilePath)) {
          localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
        }
        const localSegments: any[] = localData.ipSegments || [];
        const nowIso = new Date().toISOString();

        // 建立本地索引（仅按段名匹配）
        const localBySegment = new Map<string, any>();
        for (const s of localSegments) {
          localBySegment.set(s.segment, s);
        }

        // 缓存中 active 服务集合
        const cacheActiveSet = new Set<string>();
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (bs?.address && bs.cidr != null && (bs.status || '').toLowerCase() === 'active') {
            cacheActiveSet.add(`${bs.address}/${bs.cidr}`);
          }
        }

        const toAdd: any[] = [];    // 缓存有，本地无
        const toCancel: any[] = []; // 本地有（ipxo来源），缓存无 active 记录
        const toReactivate: any[] = []; // 缓存 active，本地 cancelled/refunded → 重新租用

        // 缓存中 active 服务的 UUID 集合
        const cacheActiveUuids = new Set<string>();
        for (const svc of cache.services.data) {
          const mu = svc.market_service?.uuid;
          if (mu && (svc.billing_service?.status || '').toLowerCase() === 'active') cacheActiveUuids.add(mu);
        }

        // 1. 扫描缓存，找出本地缺少的 / 需要重新激活的（仅按段名匹配）
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (!bs?.address || bs.cidr == null) continue;
          if ((bs.status || '').toLowerCase() !== 'active') continue;
          const segStr = `${bs.address}/${bs.cidr}`;
          const marketUuid = svc.market_service?.uuid || '';
          const existing = localBySegment.get(segStr);
          if (!existing) {
            const nextDueDate = bs.next_due_date ? new Date(bs.next_due_date * 1000).toISOString().slice(0, 10) : '';
            toAdd.push({
              _action: 'add',
              segment: segStr,
              monthlyPrice: bs.recurring_amount ?? 0,
              nextDueDate,
              registry: svc.market_service?.registry ?? '',
              marketUuid,
              loa: svc.loa ?? [],
            });
          } else if (isIpxoRelet(existing, bs)) {
            toReactivate.push({
              _action: 'reactivate',
              segment: segStr,
              localId: existing.id,
              oldRenewalStatus: existing.renewalStatus,
              oldCancellationDate: existing.cancellationDate || '',
              monthlyPrice: bs.recurring_amount ?? 0,
            });
          }
        }

        // 2. 扫描本地，找出缓存中已不存在的 active ipxo 来源记录
        for (const seg of localSegments) {
          if (!seg.segment) continue;
          if (seg.syncSource !== 'ipxo_api') continue;
          if (['cancelled', 'refunded'].includes(seg.renewalStatus)) continue;
          if (cacheActiveSet.has(seg.segment)) continue;
          if (seg.ipxoServiceUuid && cacheActiveUuids.has(seg.ipxoServiceUuid)) continue;
          const renewalDate = seg.renewalDate;
          let cancellationDate = '';
          if (renewalDate) {
            const d = new Date(renewalDate);
            d.setDate(d.getDate() - 1);
            cancellationDate = d.toISOString().slice(0, 10);
          }
          toCancel.push({
            _action: 'update_status',
            segment: seg.segment,
            localId: seg.id,
            oldRenewalStatus: seg.renewalStatus,
            newRenewalStatus: 'cancelled',
            renewalDate,
            cancellationDate,
          });
        }

        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const syncMode = reqUrl.searchParams.get('mode') || 'all'; // all | add_only | status_only

        // GET：仅预览
        if (req.method === 'GET') {
          const filteredAdd = syncMode === 'status_only' ? [] : toAdd;
          const filteredUpdate = syncMode === 'add_only' ? [] : toCancel;
          res.statusCode = 200;
          res.end(JSON.stringify({
            success: true,
            preview: true,
            mode: syncMode,
            toAdd: filteredAdd.length,
            toUpdate: filteredUpdate.length,
            toReactivate: toReactivate.length,
            toRename: 0,
            toUuidUpdate: 0,
            toAddItems: filteredAdd,
            toUpdateItems: filteredUpdate,
            toReactivateItems: toReactivate,
            toRenameItems: [],
            ipxoTotal: cache.services.data.length,
            localTotal: localSegments.length,
          }));
          return;
        }

        // POST：执行同步
        let addedCount = 0;
        let cancelledCount = 0;
        let updatedCount = 0;

        if (syncMode !== 'status_only') for (const item of toAdd) {
          const meta = extractIpxoServiceMeta({ loa: item.loa, billing_service: { next_due_date: null } });
          const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
          // renewalDate 用 item.nextDueDate（toAdd 阶段已转换）
          const renewalDate = item.nextDueDate || meta.renewalDate;
          const newSeg: any = {
            id: `ip-${Date.now()}-${Math.random()}-ipxo`,
            segment: item.segment,
            supplier: 'IPXO',
            asn: '',
            usageArea: '',
            purchaseDate: meta.purchaseDate,
            renewalDate,
            cancellationDate: '',
            monthlyPrice: item.monthlyPrice,
            renewalStatus: 'not_renewed',
            projectGroups: [],
            serverLocations: [],
            blockedCountries: [],
            rateLimitedCountries: [],
            detectedCountries: [],
            history: [],
            syncSource: 'ipxo_api',
            ipxoServiceUuid: item.marketUuid,
            ipxoLastSyncAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          if (allLoaAsns.length > 0) newSeg.additionalAsns = allLoaAsns;
          localData.ipSegments.push(newSeg);
          addedCount++;
        }

        if (syncMode !== 'add_only') for (const item of toCancel) {
          const idx = localData.ipSegments.findIndex((s: any) => s.id === item.localId);
          if (idx === -1) continue;
          localData.ipSegments[idx].renewalStatus = 'cancelled';
          if (item.cancellationDate) {
            localData.ipSegments[idx].cancellationDate = item.cancellationDate;
          }
          localData.ipSegments[idx].ipxoLastSyncAt = nowIso;
          localData.ipSegments[idx].updatedAt = nowIso;
          cancelledCount++;
        }

        // 已有记录 → 更新 ASN、购买时间、续费日、月费、续费状态
        let reactivatedCount = 0;
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (!bs?.address || bs.cidr == null) continue;
          if ((bs.status || '').toLowerCase() !== 'active') continue;
          const segStr = `${bs.address}/${bs.cidr}`;
          const marketUuid = svc.market_service?.uuid || '';
          const existing = localBySegment.get(segStr);
          if (!existing) continue;
          const idx = localData.ipSegments.findIndex((s: any) => s.id === existing.id);
          if (idx === -1) continue;
          const seg = localData.ipSegments[idx];
          const meta = extractIpxoServiceMeta(svc);
          const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
          let changed = false;

          // IPXO active 但本地 cancelled/refunded → 重新租用
          if (isIpxoRelet(seg, bs)) {
            if (seg.purchaseDate) {
              const records: Array<{ date: string; fee?: number }> = seg.previousPurchaseRecords || [];
              if (!records.some((r: any) => r.date === seg.purchaseDate)) {
                records.push(seg.monthlyPrice ? { date: seg.purchaseDate, fee: seg.monthlyPrice } : { date: seg.purchaseDate });
                records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
                seg.previousPurchaseRecords = records;
              }
              const dates: string[] = seg.previousPurchaseDates || [];
              if (!dates.includes(seg.purchaseDate)) {
                seg.previousPurchaseDates = [...new Set([...dates, seg.purchaseDate])].sort();
              }
            }
            seg.multiPurchaseMarked = true;
            seg.renewalStatus = 'not_renewed';
            seg.cancellationDate = '';
            if (!seg.ipxoServiceUuid && marketUuid) seg.ipxoServiceUuid = marketUuid;
            if (seg.syncSource !== 'ipxo_api') seg.syncSource = 'ipxo_api';
            changed = true;
            reactivatedCount++;
          }

          if (allLoaAsns.length > 0 && JSON.stringify(seg.additionalAsns || []) !== JSON.stringify(allLoaAsns)) {
            seg.additionalAsns = allLoaAsns; changed = true;
          }
          if (meta.purchaseDate && seg.purchaseDate !== meta.purchaseDate) { seg.purchaseDate = meta.purchaseDate; changed = true; }
          if (meta.renewalDate && seg.renewalDate !== meta.renewalDate) { seg.renewalDate = meta.renewalDate; changed = true; }
          const ipxoMonthlyPrice = bs.recurring_amount ?? null;
          if (ipxoMonthlyPrice !== null && seg.monthlyPrice !== ipxoMonthlyPrice) { seg.monthlyPrice = ipxoMonthlyPrice; changed = true; }
          if (changed) { seg.ipxoLastSyncAt = nowIso; seg.updatedAt = nowIso; updatedCount++; }
        }

        localData.exportTime = nowIso;
        fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');

        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          preview: false,
          addedCount,
          cancelledCount,
          updatedCount,
          reactivatedCount,
          renamedCount: 0,
          message: `同步完成：新增 ${addedCount} 条，取消 ${cancelledCount} 条，更新 ${updatedCount} 条${reactivatedCount > 0 ? `，重新激活 ${reactivatedCount} 条` : ''}`,
        }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 已租用IP tab：基于缓存快速同步到本地IP管理 ──────────────────────────
    server.middlewares.use('/api/ipxo/services/sync-leased', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      try {
        const cache = loadIpxoCache();
        if (!cache?.services?.data?.length) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '缓存为空，请先刷新缓存' }));
          return;
        }

        let localData: any = { ipSegments: [] };
        if (fs.existsSync(dataFilePath)) {
          localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
        }
        const localSegments: any[] = localData.ipSegments || [];
        const nowIso = new Date().toISOString();

        const localBySegment = new Map<string, any>();
        for (const s of localSegments) {
          localBySegment.set(s.segment, s);
        }

        // 缓存中 active 服务的 segment 集合
        const cacheActiveSet = new Set<string>();
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (bs?.address && bs.cidr != null && (bs.status || '').toLowerCase() === 'active') {
            cacheActiveSet.add(`${bs.address}/${bs.cidr}`);
          }
        }

        const toAdd: any[] = [];
        const toCancel: any[] = [];
        const toReactivate: any[] = [];

        // 缓存中 active 服务的 UUID 集合（用于 toCancel 排除同 UUID 仍有 active 服务的记录）
        const cacheActiveUuids = new Set<string>();
        for (const svc of cache.services.data) {
          const mu = svc.market_service?.uuid;
          if (mu && (svc.billing_service?.status || '').toLowerCase() === 'active') cacheActiveUuids.add(mu);
        }

        // 1. 缓存有，本地无 → 新增；本地 cancelled/refunded → 重新激活
        //    注意：同一 UUID 可能对应多个段，按段名匹配为主
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (!bs?.address || bs.cidr == null) continue;
          if ((bs.status || '').toLowerCase() !== 'active') continue;
          const segStr = `${bs.address}/${bs.cidr}`;
          const existing = localBySegment.get(segStr);
          if (!existing) {
            const nextDueDate = bs.next_due_date ? new Date(bs.next_due_date * 1000).toISOString().slice(0, 10) : '';
            const marketUuid = svc.market_service?.uuid || '';
            toAdd.push({
              _action: 'add',
              segment: segStr,
              monthlyPrice: bs.recurring_amount ?? 0,
              nextDueDate,
              startDate: bs.start_date ?? null,
              registry: svc.market_service?.registry ?? '',
              marketUuid,
              loa: svc.loa ?? [],
              hasPendingOrder: !!svc.ecommerce_pending_order,
            });
          } else if (isIpxoRelet(existing, bs)) {
            toReactivate.push({
              _action: 'reactivate',
              segment: segStr,
              localId: existing.id,
              oldRenewalStatus: existing.renewalStatus,
              oldCancellationDate: existing.cancellationDate || '',
              monthlyPrice: bs.recurring_amount ?? 0,
            });
          }
        }

        // 2. 本地有（ipxo_api来源，非终态），缓存中已无 active 记录 → 取消
        //    排除 UUID 仍有 active 服务的记录（同 UUID 多段场景）
        for (const seg of localSegments) {
          if (!seg.segment) continue;
          if (seg.syncSource !== 'ipxo_api') continue;
          if (['cancelled', 'refunded'].includes(seg.renewalStatus)) continue;
          if (cacheActiveSet.has(seg.segment)) continue;
          if (seg.ipxoServiceUuid && cacheActiveUuids.has(seg.ipxoServiceUuid)) continue;
          let cancellationDate = '';
          if (seg.renewalDate) {
            const d = new Date(seg.renewalDate);
            d.setDate(d.getDate() - 1);
            cancellationDate = d.toISOString().slice(0, 10);
          }
          toCancel.push({
            _action: 'cancel',
            segment: seg.segment,
            localId: seg.id,
            oldRenewalStatus: seg.renewalStatus,
            renewalDate: seg.renewalDate || '',
            cancellationDate,
          });
        }

        if (req.method === 'GET') {
          res.statusCode = 200;
          res.end(JSON.stringify({
            success: true,
            preview: true,
            toAdd: toAdd.length,
            toCancel: toCancel.length,
            toReactivate: toReactivate.length,
            toAddItems: toAdd,
            toCancelItems: toCancel,
            toReactivateItems: toReactivate,
            cacheTotal: cache.services.data.length,
            localTotal: localSegments.length,
          }));
          return;
        }

        let addedCount = 0;
        let cancelledCount = 0;
        let updatedCount = 0;

        for (const item of toAdd) {
          const meta = extractIpxoServiceMeta({ loa: item.loa, billing_service: { next_due_date: null, start_date: item.startDate } });
          const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
          const renewalDate = item.nextDueDate || meta.renewalDate;
          const purchaseDate = item.startDate
            ? new Date(item.startDate * 1000).toISOString().slice(0, 10)
            : meta.purchaseDate;
          const newSeg: any = {
            id: `ip-${Date.now()}-${Math.random()}-ipxo`,
            segment: item.segment,
            supplier: 'IPXO',
            asn: '',
            usageArea: '',
            purchaseDate,
            renewalDate,
            cancellationDate: '',
            monthlyPrice: item.monthlyPrice,
            renewalStatus: 'not_renewed',
            projectGroups: [],
            serverLocations: [],
            blockedCountries: [],
            rateLimitedCountries: [],
            detectedCountries: [],
            history: [],
            syncSource: 'ipxo_api',
            ipxoServiceUuid: item.marketUuid,
            ipxoLastSyncAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          if (allLoaAsns.length > 0) newSeg.additionalAsns = allLoaAsns;
          localData.ipSegments.push(newSeg);
          addedCount++;
        }

        for (const item of toCancel) {
          const idx = localData.ipSegments.findIndex((s: any) => s.id === item.localId);
          if (idx === -1) continue;
          localData.ipSegments[idx].renewalStatus = 'cancelled';
          if (item.cancellationDate) {
            localData.ipSegments[idx].cancellationDate = item.cancellationDate;
          }
          localData.ipSegments[idx].ipxoLastSyncAt = nowIso;
          localData.ipSegments[idx].updatedAt = nowIso;
          cancelledCount++;
        }

        // 已有记录 → 更新 ASN、购买时间、续费日、月费、续费状态
        let reactivatedCount = 0;
        for (const svc of cache.services.data) {
          const bs = svc.billing_service;
          if (!bs?.address || bs.cidr == null) continue;
          if ((bs.status || '').toLowerCase() !== 'active') continue;
          const segStr = `${bs.address}/${bs.cidr}`;
          const marketUuid = svc.market_service?.uuid || '';
          const existing = localBySegment.get(segStr);
          if (!existing) continue;
          const idx = localData.ipSegments.findIndex((s: any) => s.id === existing.id);
          if (idx === -1) continue;
          const seg = localData.ipSegments[idx];
          const meta = extractIpxoServiceMeta(svc);
          const allLoaAsns = [meta.primaryAsn, ...meta.additionalAsns].filter(Boolean);
          let changed = false;

          // IPXO active 但本地 cancelled/refunded → 重新租用
          if (isIpxoRelet(seg, bs)) {
            if (seg.purchaseDate) {
              const records: Array<{ date: string; fee?: number }> = seg.previousPurchaseRecords || [];
              if (!records.some((r: any) => r.date === seg.purchaseDate)) {
                records.push(seg.monthlyPrice ? { date: seg.purchaseDate, fee: seg.monthlyPrice } : { date: seg.purchaseDate });
                records.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
                seg.previousPurchaseRecords = records;
              }
              const dates: string[] = seg.previousPurchaseDates || [];
              if (!dates.includes(seg.purchaseDate)) {
                seg.previousPurchaseDates = [...new Set([...dates, seg.purchaseDate])].sort();
              }
            }
            seg.multiPurchaseMarked = true;
            seg.renewalStatus = 'not_renewed';
            seg.cancellationDate = '';
            if (!seg.ipxoServiceUuid && marketUuid) seg.ipxoServiceUuid = marketUuid;
            if (seg.syncSource !== 'ipxo_api') seg.syncSource = 'ipxo_api';
            changed = true;
            reactivatedCount++;
          }

          if (allLoaAsns.length > 0 && JSON.stringify(seg.additionalAsns || []) !== JSON.stringify(allLoaAsns)) {
            seg.additionalAsns = allLoaAsns; changed = true;
          }
          if (meta.purchaseDate && seg.purchaseDate !== meta.purchaseDate) { seg.purchaseDate = meta.purchaseDate; changed = true; }
          if (meta.renewalDate && seg.renewalDate !== meta.renewalDate) { seg.renewalDate = meta.renewalDate; changed = true; }
          const ipxoMonthlyPrice = bs.recurring_amount ?? null;
          if (ipxoMonthlyPrice !== null && seg.monthlyPrice !== ipxoMonthlyPrice) { seg.monthlyPrice = ipxoMonthlyPrice; changed = true; }
          if (changed) { seg.ipxoLastSyncAt = nowIso; seg.updatedAt = nowIso; updatedCount++; }
        }

        localData.exportTime = nowIso;
        fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');

        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          preview: false,
          addedCount,
          cancelledCount,
          updatedCount,
          reactivatedCount,
          renamedCount: 0,
          message: `同步完成：新增 ${addedCount} 条，取消 ${cancelledCount} 条，更新 ${updatedCount} 条${reactivatedCount > 0 ? `，重新激活 ${reactivatedCount} 条` : ''}`,
        }));

        // 后台同步 IPXO LOA 到 CDS（不阻塞响应）
        syncAllIpxoLoaToCds().then(r => {
          if (r.synced > 0 || r.failed > 0) {
            console.log(`[IpxoLoa] 手动同步后 LOA 同步到 CDS：共 ${r.total} 条，同步 ${r.synced}，跳过 ${r.skipped}，失败 ${r.failed}`);
          }
        }).catch(e => console.error('[IpxoLoa] 手动同步后 LOA 同步失败:', e.message));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // IPXO 单个服务的 LOA 详情
    server.middlewares.use('/api/ipxo/service-loa', async (req, res, _next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const config = loadIpxoConfig();
        if (!config) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'IPXO 配置未设置' })); return; }
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        const serviceUuid = reqUrl.searchParams.get('service_uuid');
        if (!serviceUuid) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'service_uuid 参数缺失' })); return; }
        const result = await callIpxoApi(`/billing/v1/{tenant_uuid}/market/ipv4/services/${serviceUuid}/loa`);
        res.statusCode = result.status === 200 ? 200 : result.status ?? 500;
        res.end(JSON.stringify({ success: result.status === 200, data: result.body }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 邮件通知配置 GET/POST ───────────────────────────────────────────────
    server.middlewares.use('/api/notify/config', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      if (req.method === 'GET') {
        const cfg = loadNotifyConfig();
        if (!cfg) {
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, data: null }));
          return;
        }
        // 隐藏 App Password 明文，只返回是否已配置
        res.statusCode = 200;
        res.end(JSON.stringify({
          success: true,
          data: {
            gmailUser: cfg.gmailUser,
            gmailAppPasswordSet: !!cfg.gmailAppPassword,
            recipients: cfg.recipients,
            notifyDaysAhead: cfg.notifyDaysAhead,
            enabled: cfg.enabled,
            scheduledEnabled: cfg.scheduledEnabled ?? false,
            notifyTime: cfg.notifyTime || '09:00',
            notifyIntervalHours: cfg.notifyIntervalHours || 0,
            lastSentDate: cfg.lastSentDate || null,
            lastSentAt: cfg.lastSentAt || null,
            googleChatWebhook: cfg.googleChatWebhook || '',
            backupEnabled: cfg.backupEnabled !== false, // 默认 true
            lastBackupAt: cfg.lastBackupAt || null,
            lastBackupDate: cfg.lastBackupDate || null,
            weeklyReportEnabled: cfg.weeklyReportEnabled !== false, // 默认 true
            lastWeeklyReportDate: cfg.lastWeeklyReportDate || null,
            serverBaseUrl: cfg.serverBaseUrl || '',
          },
        }));
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const payload = JSON.parse(body);
            const existing = loadNotifyConfig();
            const newCfg: NotifyConfig = {
              gmailUser: payload.gmailUser || '',
              // 如果前端没有传新密码（空字符串），保留原有密码
              gmailAppPassword: payload.gmailAppPassword || existing?.gmailAppPassword || '',
              recipients: Array.isArray(payload.recipients) ? payload.recipients : (payload.recipients || '').split(',').map((s: string) => s.trim()).filter(Boolean),
              notifyDaysAhead: Number(payload.notifyDaysAhead) || 7,
              enabled: payload.enabled !== false,
              scheduledEnabled: payload.scheduledEnabled === true,
              notifyTime: payload.notifyTime || existing?.notifyTime || '09:00',
              notifyIntervalHours: Number(payload.notifyIntervalHours) || 0,
              lastSentDate: existing?.lastSentDate,
              lastSentAt: existing?.lastSentAt,
              googleChatWebhook: payload.googleChatWebhook || existing?.googleChatWebhook || '',
              backupEnabled: payload.backupEnabled !== false,
              lastBackupAt: existing?.lastBackupAt,
              lastBackupDate: existing?.lastBackupDate,
              weeklyReportEnabled: payload.weeklyReportEnabled !== false,
              lastWeeklyReportDate: existing?.lastWeeklyReportDate,
              serverBaseUrl: payload.serverBaseUrl || existing?.serverBaseUrl || '',
            };
            saveNotifyConfig(newCfg);
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
        return;
      }

      res.statusCode = 405;
      res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' }));
    });

    // ─── exports 目录静态文件下载 ─────────────────────────────────────────
    server.middlewares.use('/exports', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        // req.url 形如 /IP段周报-2026-07-06.xlsx
        const rawName = decodeURIComponent((req.url || '').replace(/^\//, '').split('?')[0]);
        if (!rawName || rawName.includes('..') || rawName.includes('/')) {
          res.statusCode = 400; res.end('Bad Request'); return;
        }
        const exportsDir = path.resolve(__dirname, 'exports');
        const filePath = path.join(exportsDir, rawName);
        if (!fs.existsSync(filePath)) { res.statusCode = 404; res.end('Not Found'); return; }
        const stat = fs.statSync(filePath);
        const ext = path.extname(rawName).toLowerCase();
        const mime = ext === '.xlsx'
          ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
          : ext === '.csv' ? 'text/csv' : 'application/octet-stream';
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', stat.size);
        // 英文文件名时自动映射为中文显示名
        const displayName = rawName.startsWith('weekly-report-')
          ? rawName.replace('weekly-report-', 'IP段周报-')
          : rawName;
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(displayName)}`);
        res.statusCode = 200;
        fs.createReadStream(filePath).pipe(res);
      } catch (e: any) {
        res.statusCode = 500; res.end('Server Error');
      }
    });

    // ─── 手动触发周报发送 ────────────────────────────────────────────────
    server.middlewares.use('/api/notify/send-weekly-report', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }
      try {
        await sendWeeklyReport();
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, message: '周报已发送' }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 发送续费提醒邮件 ────────────────────────────────────────────────────
    server.middlewares.use('/api/notify/send', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }

      try {
        const cfg = loadNotifyConfig();
        if (!cfg || !cfg.enabled) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '通知已禁用，请在通知配置中启用' }));
          return;
        }
        // 读取请求体（前端可传入自定义 items/renewedItems，否则后端自动从缓存获取）
        const _chunks: Buffer[] = [];
        await new Promise<void>((resolve) => {
          req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          req.on('end', resolve);
        });
        const body = Buffer.concat(_chunks).toString('utf-8');

        let customItems: any[] | undefined;
        let renewedItems: any[] | undefined;
        if (body) {
          try {
            const parsed = JSON.parse(body);
            if (Array.isArray(parsed.items) && parsed.items.length > 0) {
              customItems = parsed.items;
            }
            if (Array.isArray(parsed.renewedItems) && parsed.renewedItems.length > 0) {
              renewedItems = parsed.renewedItems;
            }
          } catch (_) { /* ignore */ }
        }

        const result = await sendRenewalNotifyEmail(cfg, customItems, renewedItems);
        res.statusCode = result.success ? 200 : 400;
        res.end(JSON.stringify(result));
      } catch (e: any) {
        console.error('[Notify] 发送邮件失败:', e);
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: `发送失败：${e.message}` }));
      }
    });

    // ─── 购买统计发送到 Google Chat（手动触发，前端传入预计算数据） ──────────────
    server.middlewares.use('/api/notify/gchat-purchase-stats', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }

      try {
        const cfg = loadNotifyConfig();
        if (!cfg?.googleChatWebhook) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '未配置 Google Chat Webhook URL' }));
          return;
        }

        const chunks: Buffer[] = [];
        await new Promise<void>((resolve) => {
          req.on('data', (chunk: any) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          req.on('end', resolve);
        });
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        const { groupByLabel, periods } = body as {
          groupByLabel: string;
          periods: PurchasePeriodResult[];
        };

        const card = buildPurchaseCardV2(groupByLabel, periods);
        await postToGchatWebhook(cfg.googleChatWebhook!, card);
        res.end(JSON.stringify({ success: true, message: '购买统计已发送到 Google Chat' }));
      } catch (e: any) {
        console.error('[Notify] 购买统计发送失败:', e);
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: `发送失败：${e.message}` }));
      }
    });

    // ─── 购买统计定时推送配置 ────────────────────────────────────────────────────
    server.middlewares.use('/api/notify/purchase-reports', async (req: any, res: any, _next: any) => {
      // 子路径（如 /trigger）交由后续中间件处理，不在此拦截
      const subPath = (req.url ?? '/').split('?')[0];
      if (subPath !== '/' && subPath !== '') { _next(); return; }

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      if (req.method === 'GET') {
        const cfg = loadNotifyConfig();
        res.end(JSON.stringify({ success: true, data: cfg?.scheduledPurchaseReports || [] }));
        return;
      }

      if (req.method === 'POST') {
        try {
          const chunks: Buffer[] = [];
          await new Promise<void>((resolve) => {
            req.on('data', (chunk: any) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
            req.on('end', resolve);
          });
          const { reports } = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
            reports: ScheduledPurchaseReport[];
          };
          const cfg = loadNotifyConfig();
          if (!cfg) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: '未找到通知配置，请先保存通知配置' }));
            return;
          }
          cfg.scheduledPurchaseReports = reports;
          saveNotifyConfig(cfg);
          res.end(JSON.stringify({ success: true }));
        } catch (e: any) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
        return;
      }

      res.statusCode = 405;
      res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' }));
    });

    // ─── 手动立即触发某条定时推送报告 ──────────────────────────────────────────
    server.middlewares.use('/api/notify/purchase-reports/trigger', async (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }

      try {
        const cfg = loadNotifyConfig();
        if (!cfg?.googleChatWebhook) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: '未配置 Google Chat Webhook URL' }));
          return;
        }

        const chunks: Buffer[] = [];
        await new Promise<void>((resolve) => {
          req.on('data', (chunk: any) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
          req.on('end', resolve);
        });
        const { id } = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { id: string };
        const report = cfg.scheduledPurchaseReports?.find(r => r.id === id);
        if (!report) {
          res.statusCode = 404;
          res.end(JSON.stringify({ success: false, message: '未找到指定报告' }));
          return;
        }

        let sent = 0;
        for (const task of report.tasks) {
          if (sent > 0) await new Promise(r => setTimeout(r, 1500));
          const groupByLabel = PURCHASE_GROUP_BY_LABELS_BE[task.groupBy] ?? task.groupBy;
          const periods = computePurchaseStats(
            task.groupBy,
            task.includeRegions ?? false,
            task.includeBlocked ?? false,
          );
          const card = buildPurchaseCardV2(groupByLabel, periods);
          await postToGchatWebhook(cfg.googleChatWebhook!, card);
          sent++;
        }

        res.end(JSON.stringify({ success: true, message: `已发送 ${sent} 条消息` }));
      } catch (e: any) {
        console.error('[PurchaseReport] 手动触发失败:', e);
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: `发送失败：${e.message}` }));
      }
    });

    // ─── 查询定时任务状态 ────────────────────────────────────────────────────
    server.middlewares.use('/api/notify/schedule/status', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      const cfg = loadNotifyConfig();
      const intervalHours = cfg?.notifyIntervalHours || 0;
      // 计算下次发送时间
      let nextSendIn: string | null = null;
      if (cfg?.enabled && cfg?.scheduledEnabled) {
        if (intervalHours > 0) {
          const lastSentAt = cfg.lastSentAt || 0;
          const nextMs = lastSentAt + intervalHours * 3600 * 1000;
          const diffMs = nextMs - Date.now();
          if (diffMs > 0) {
            const h = Math.floor(diffMs / 3600000);
            const m = Math.floor((diffMs % 3600000) / 60000);
            nextSendIn = h > 0 ? `${h} 小时 ${m} 分钟后` : `${m} 分钟后`;
          } else {
            nextSendIn = '即将发送';
          }
        }
      }
      res.statusCode = 200;
      res.end(JSON.stringify({
        success: true,
        scheduledEnabled: cfg?.scheduledEnabled ?? false,
        notifyTime: cfg?.notifyTime || '09:00',
        notifyIntervalHours: intervalHours,
        lastSentDate: cfg?.lastSentDate || null,
        lastSentAt: cfg?.lastSentAt || null,
        nextSendIn,
        enabled: cfg?.enabled ?? false,
      }));
    });


    // ─── 近期续费：读取全量独立状态文件（供统计图使用） ────────────────────────
    server.middlewares.use('/api/ipxo/upcoming-status', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      const store = loadUpcomingStatus();
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: store }));
    });

    // ─── IPXO 官网 IP 段列表（来自 ipxo-cache.json services.data，供统计图使用） ──
    server.middlewares.use('/api/ipxo/services-list', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      try {
        const cache = JSON.parse(fs.readFileSync(ipxoCachePath, 'utf-8'));
        const data: any[] = cache?.services?.data || [];
        // 读取 ip-data.json，补充 renewalStatus、remark 等本地信息
        const localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
        const localSegs: any[] = localData?.ipSegments || [];
        const localMap = new Map<string, any>();
        localSegs.forEach((s: any) => { if (s.segment) localMap.set(s.segment, s); });
        // 读取 ipxo-upcoming-status.json 补充备注
        const upcomingStore = loadUpcomingStatus();
        const result = data.map((item: any) => {
          const bs = item.billing_service;
          const segKey = bs?.address && bs.cidr != null ? `${bs.address}/${bs.cidr}` : '';
          const localSeg = segKey ? localMap.get(segKey) : null;
          return {
            segment: segKey,
            address: bs?.address,
            cidr: bs?.cidr,
            status: bs?.status,
            nextDueDate: bs?.next_due_date,
            recurringAmount: bs?.recurring_amount,
            renewalStatus: localSeg?.renewalStatus || null,
            renewalDate: localSeg?.renewalDate || null,
            purchaseDate: localSeg?.purchaseDate || null,
            remark: upcomingStore[segKey]?.remark || localSeg?.remark || '',
            projectGroups: localSeg?.projectGroups || [],
            monthlyPrice: localSeg?.monthlyPrice ?? bs?.recurring_amount ?? null,
            supplier: safeStr(localSeg?.supplier),
            serverLocations: localSeg?.serverLocations || [],
          };
        });
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: result, total: result.length, cachedAt: cache?.cachedAt || null }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    });

    // ─── 近期续费：批量设置 IP 段的续费状态（写独立状态文件，不影响 IP 段管理） ──
    server.middlewares.use('/api/ipxo/upcoming/set-renewal-status', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }

      const _chunks: Buffer[] = []; let body = '';
      req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
        try {
          const { segments, renewalStatus } = JSON.parse(body);
          if (!Array.isArray(segments) || segments.length === 0) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: '未指定 IP 段' }));
            return;
          }
          const validStatuses = ['not_renewed', 'renewed', 'cancelled', 'refunded'];
          if (!validStatuses.includes(renewalStatus)) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: `无效的续费状态: ${renewalStatus}` }));
            return;
          }
          const store = loadUpcomingStatus();
          const nowIso = new Date().toISOString();
          for (const seg of segments) {
            if (!store[seg]) store[seg] = {};
            store[seg].renewalStatus = renewalStatus;
            store[seg].updatedAt = nowIso;
          }
          saveUpcomingStatus(store);
          res.statusCode = 200;
          res.end(JSON.stringify({ success: true, updatedCount: segments.length }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
      });
    });

    // ─── 近期续费：设置单个 IP 段的备注（写独立状态文件，不影响 IP 段管理） ────
    server.middlewares.use('/api/ipxo/upcoming/set-remark', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
      if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' })); return; }

      const _chunks: Buffer[] = []; let body = '';
      req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
        try {
          const { segment, remark } = JSON.parse(body);
          if (!segment) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: '未指定 IP 段' }));
            return;
          }
          const store = loadUpcomingStatus();
          if (!store[segment]) store[segment] = {};
          store[segment].remark = remark ?? '';
          store[segment].updatedAt = new Date().toISOString();
          saveUpcomingStatus(store);

          // ── 同步备注到 ip-data.json ────────────────────────────────────────
          try {
            if (fs.existsSync(dataFilePath)) {
              const localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
              const segments: any[] = localData?.ipSegments || [];
              const idx = segments.findIndex((s: any) => s.segment === segment);
              if (idx !== -1) {
                segments[idx].remark = remark ?? '';
                fs.writeFileSync(dataFilePath, JSON.stringify(localData, null, 2), 'utf-8');
              }
            }
          } catch (syncErr) {
            console.error('[Sync] 同步备注到 ip-data 失败:', syncErr);
          }
          // ───────────────────────────────────────────────────────────────────

          res.statusCode = 200;
          res.end(JSON.stringify({ success: true }));
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
      });
    });


    // ─── ASN 备用组数据 GET/POST ─────────────────────────────────────────────
    server.middlewares.use('/api/asn-standby-groups', (req: any, res: any, _next: any) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

      if (req.method === 'GET') {
        try {
          if (fs.existsSync(asnStandbyFilePath)) {
            const data = JSON.parse(fs.readFileSync(asnStandbyFilePath, 'utf-8'));
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, data }));
          } else {
            // 初始化空结构
            const init = { A: { items: [] }, B: { items: [] } };
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true, data: init }));
          }
        } catch (e: any) {
          res.statusCode = 500;
          res.end(JSON.stringify({ success: false, message: e.message }));
        }
        return;
      }

      if (req.method === 'POST') {
        const _chunks: Buffer[] = []; let body = '';
        req.on('data', (chunk: any) => { _chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
        req.on('end', () => { body = Buffer.concat(_chunks).toString('utf-8');
          try {
            const payload = JSON.parse(body);
            fs.writeFileSync(asnStandbyFilePath, JSON.stringify(payload, null, 2), 'utf-8');
            res.statusCode = 200;
            res.end(JSON.stringify({ success: true }));
          } catch (e: any) {
            res.statusCode = 500;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
        return;
      }

      res.statusCode = 405;
      res.end(JSON.stringify({ success: false, message: 'Method Not Allowed' }));
    });

  // ══════════════════════════════════════════════════════════════════════════
  // ─── ZEN 宣告 API 接口 ────────────────────────────────────────────────────
  // ══════════════════════════════════════════════════════════════════════════

  // 工具函数：解析简单 key=value 格式的 .env 文件
  function parseEnvFile(filePath: string): Record<string, string> {
    const result: Record<string, string> = {};
    try {
      if (!fs.existsSync(filePath)) return result;
      for (const line of fs.readFileSync(filePath, 'utf-8').split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq < 1) continue;
        result[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
      }
    } catch { /* ignore */ }
    return result;
  }

  // ZEN-Auto-Announce 项目的 .env 文件路径（相邻目录，优先读 web/.env.local 再读根目录 .env）
  const zenEnvPaths = [
    path.resolve(__dirname, '..', '..', 'ZEN-Auto-Announce', 'web', '.env.local'),
    path.resolve(__dirname, '..', '..', 'ZEN-Auto-Announce', '.env'),
  ];

  /**
   * 启动时一次性：若 zen-config.json 尚未配置凭据，
   * 从 ZEN-Auto-Announce .env 文件读取并写入 zen-config.json。
   * 之后所有运行时读取均只走 zen-config.json，不再读 .env。
   */
  function importZenEnvOnce(): void {
    try {
      // 若已有完整配置，直接跳过
      if (fs.existsSync(zenConfigFilePath)) {
        const existing = JSON.parse(fs.readFileSync(zenConfigFilePath, 'utf-8'));
        if (existing?.accessKeyId && existing?.accessKeyPassword) return;
      }
      // 从 .env 文件读取
      for (const envPath of zenEnvPaths) {
        const env = parseEnvFile(envPath);
        const ak = env['ZENLAYER_ACCESS_KEY_ID']?.trim();
        const sk = env['ZENLAYER_ACCESS_KEY_PASSWORD']?.trim();
        if (ak && sk) {
          const cfg: Record<string, any> = {
            accessKeyId: ak,
            accessKeyPassword: sk,
            apiVersion: env['ZENLAYER_API_VERSION']?.trim() || '2022-11-20',
            bandwidthClusterId: env['ZENLAYER_BANDWIDTH_CLUSTER_ID']?.trim() || '',
            importedFrom: envPath,
            importedAt: new Date().toISOString(),
          };
          fs.writeFileSync(zenConfigFilePath, JSON.stringify(cfg, null, 2), 'utf-8');
          console.log(`[ZEN] 已从 ${envPath} 导入凭据并写入 zen-config.json`);
          return;
        }
      }
    } catch (e) {
      console.error('[ZEN] 导入 .env 凭据失败:', e);
    }
  }

  // 工具函数：仅从 zen-config.json 读取配置（启动后不再读 .env）
  function loadZenConfig(): any {
    try {
      if (fs.existsSync(zenConfigFilePath)) {
        return JSON.parse(fs.readFileSync(zenConfigFilePath, 'utf-8'));
      }
    } catch { /* ignore */ }
    return null;
  }
  function saveZenConfig(cfg: any): void {
    fs.writeFileSync(zenConfigFilePath, JSON.stringify(cfg, null, 2), 'utf-8');
  }
  function getZenCreds(): { ak: string; sk: string } {
    const cfg = loadZenConfig();
    if (!cfg?.accessKeyId || !cfg?.accessKeyPassword) throw new Error('ZEN API 凭据未配置，请在「ZEN 宣告」配置页设置 Access Key');
    return { ak: cfg.accessKeyId, sk: cfg.accessKeyPassword };
  }
  function zenApiVersion(): string { return loadZenConfig()?.apiVersion || '2022-11-20'; }

  // 工具函数：从动态加载的 zen lib 模块执行 NDJSON 流并写入响应
  async function streamNdjson(res: any, gen: AsyncGenerator<any>, onEvent?: (ev: any) => void): Promise<void> {
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.statusCode = 200;
    const write = (obj: any) => { try { res.write(JSON.stringify(obj) + '\n'); } catch { /* ignore */ } };
    write({ type: 'log', level: 'info', message: '流已建立…' });
    try {
      for await (const ev of gen) { write(ev); onEvent?.(ev); }
    } catch (e: any) {
      const errEv = { type: 'error', message: e?.message || String(e) };
      write(errEv);
      onEvent?.(errEv);
    } finally {
      res.end();
    }
  }

  // ─── ZEN 任务日志 ──────────────────────────────────────────────────────
  const zenTaskLogPath = path.resolve(__dirname, 'zen-task-log.json');

  interface ZenCidrDetail { cidr: string; status: 'success' | 'failed' | 'skipped'; message?: string }

  interface ZenTaskLogEntry {
    id: string;
    startedAt: string;
    completedAt: string;
    action: string;
    username: string;
    dryRun: boolean;
    cidrs: string[];
    status: 'success' | 'partial' | 'error';
    errorMessage?: string;
    summary: { total: number; success: number; failed: number; skipped: number };
    details?: ZenCidrDetail[];
  }

  function appendZenTaskLog(entry: ZenTaskLogEntry): void {
    try { fs.appendFileSync(zenTaskLogPath, JSON.stringify(entry) + '\n'); }
    catch (e: any) { console.error('[ZenTaskLog] Write error:', e.message); }
  }

  function loadZenTaskLog(limit = 200): ZenTaskLogEntry[] {
    try {
      if (!fs.existsSync(zenTaskLogPath)) return [];
      const lines = fs.readFileSync(zenTaskLogPath, 'utf-8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map(l => JSON.parse(l));
    } catch { return []; }
  }

  function trackZenEvent(ev: any, s: { success: number; failed: number; skipped: number; errorMsg: string; details: ZenCidrDetail[] }): void {
    const t = ev.type;
    const cidr: string = ev.cidr || ev.cidrBlock || '';
    if (t === 'job_done') { s.success++; if (cidr) s.details.push({ cidr, status: 'success' }); }
    else if (t === 'segment_done') {
      if (ev.deleted === false) { s.failed++; if (cidr) s.details.push({ cidr, status: 'failed', message: ev.message }); }
      else { s.success++; if (cidr) s.details.push({ cidr, status: 'success' }); }
    }
    else if (t === 'id_done') {
      if (ev.deleted === false && ev.message) { s.failed++; if (cidr) s.details.push({ cidr, status: 'failed', message: ev.message }); }
      else { s.success++; if (cidr) s.details.push({ cidr, status: 'success' }); }
    }
    else if (t === 'delete_done') {
      s.success += ev.deleted || 0; s.failed += ev.failed || 0; s.skipped += ev.skippedBound || 0;
      if (cidr) {
        if ((ev.failed || 0) > 0) s.details.push({ cidr, status: 'failed', message: `删除 ${ev.deleted || 0}, 失败 ${ev.failed}` });
        else if ((ev.deleted || 0) > 0) s.details.push({ cidr, status: 'success', message: `删除 ${ev.deleted}` });
        else s.details.push({ cidr, status: 'skipped', message: `跳过 ${ev.skippedBound || 0}` });
      }
    }
    else if (t === 'segment_skipped') { s.skipped++; if (cidr) s.details.push({ cidr, status: 'skipped', message: ev.message }); }
    else if (t === 'error') { if (!s.errorMsg) s.errorMsg = ev.message || 'Unknown'; s.failed++; if (cidr) s.details.push({ cidr, status: 'failed', message: ev.message }); }
  }

  function buildTaskLogEntry(startedAt: string, action: string, username: string, dryRun: boolean, cidrs: string[], s: { success: number; failed: number; skipped: number; errorMsg: string; details: ZenCidrDetail[] }): ZenTaskLogEntry {
    return {
      id: `zt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt,
      completedAt: new Date().toISOString(),
      action, username, dryRun, cidrs,
      status: s.errorMsg && s.success === 0 ? 'error' : s.failed > 0 ? 'partial' : 'success',
      errorMessage: s.errorMsg || undefined,
      summary: { total: cidrs.length, success: s.success, failed: s.failed, skipped: s.skipped },
      details: s.details.length > 0 ? s.details : undefined,
    };
  }

  // 通用 CORS + JSON 响应头设置
  function setCorsJson(res: any): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');
  }
  async function readBody(req: any): Promise<any> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (c: any) => { body += c.toString(); });
      req.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('无效 JSON')); } });
      req.on('error', reject);
    });
  }

  // ─── CDS 任务日志 ──────────────────────────────────────────────────────
  const cdsTaskLogPath = path.resolve(__dirname, 'cds-task-log.json');

  interface CdsCidrDetail { cidr: string; ok: boolean; error?: string }

  interface CdsTaskLogEntry {
    id: string;
    startedAt: string;
    completedAt: string;
    action: string;
    username: string;
    cidrs: string[];
    status: 'success' | 'partial' | 'error';
    httpStatus: number;
    errorMessage?: string;
    summary: { total: number; success: number; failed: number; skipped: number };
    details?: CdsCidrDetail[];
  }

  function appendCdsTaskLog(entry: CdsTaskLogEntry): void {
    try { fs.appendFileSync(cdsTaskLogPath, JSON.stringify(entry) + '\n'); }
    catch (e: any) { console.error('[CdsTaskLog] Write error:', e.message); }
  }

  function loadCdsTaskLog(limit = 200): CdsTaskLogEntry[] {
    try {
      if (!fs.existsSync(cdsTaskLogPath)) return [];
      const lines = fs.readFileSync(cdsTaskLogPath, 'utf-8').trim().split('\n').filter(Boolean);
      return lines.slice(-limit).reverse().map(l => JSON.parse(l));
    } catch { return []; }
  }

  // ─── GET /api/cds/task-log ─── 读取 CDS 任务日志
  server.middlewares.use('/api/cds/task-log', (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'GET') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const limit = Math.min(500, Math.max(1, Number(reqUrl.searchParams.get('limit')) || 200));
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, logs: loadCdsTaskLog(limit) }));
  });

  // ─── GET /api/zen/task-log ─── 读取 ZEN 任务日志
  server.middlewares.use('/api/zen/task-log', (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'GET') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const limit = Math.min(500, Math.max(1, Number(reqUrl.searchParams.get('limit')) || 200));
    res.statusCode = 200;
    res.end(JSON.stringify({ ok: true, logs: loadZenTaskLog(limit) }));
  });

  // ─── GET /api/zen/config ─── 读取 ZEN 配置
  server.middlewares.use('/api/zen/config', (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method === 'GET') {
      const cfg = loadZenConfig() || {};
      const fromFile = fs.existsSync(zenConfigFilePath) && (() => { try { const c = JSON.parse(fs.readFileSync(zenConfigFilePath, 'utf-8')); return !!(c?.accessKeyId && c?.accessKeyPassword); } catch { return false; } })();
      res.statusCode = 200;
      const rawKeyId = cfg.accessKeyId || '';
      const maskedKeyId = rawKeyId.length > 6 ? rawKeyId.slice(0, 6) + '*'.repeat(rawKeyId.length - 6) : rawKeyId;
      res.end(JSON.stringify({ ok: true, config: { accessKeyId: maskedKeyId, apiVersion: cfg.apiVersion || '2022-11-20', bandwidthClusterId: cfg.bandwidthClusterId || '', eipBandwidthMbps: cfg.eipBandwidthMbps || 10000, createEipsMaxAmount: cfg.createEipsMaxAmount || 100, configured: !!(cfg.accessKeyId && cfg.accessKeyPassword), source: cfg.importedFrom ? 'env' : (fromFile ? 'config' : 'none') } }));
      return;
    }
    if (req.method === 'POST') {
      readBody(req).then((body: any) => {
        const cfg = loadZenConfig() || {};
        if (body.accessKeyId !== undefined) cfg.accessKeyId = body.accessKeyId;
        if (body.accessKeyPassword !== undefined) cfg.accessKeyPassword = body.accessKeyPassword;
        if (body.apiVersion !== undefined) cfg.apiVersion = body.apiVersion;
        if (body.bandwidthClusterId !== undefined) cfg.bandwidthClusterId = body.bandwidthClusterId;
        if (body.eipBandwidthMbps !== undefined) cfg.eipBandwidthMbps = Number(body.eipBandwidthMbps) || 10000;
        if (body.createEipsMaxAmount !== undefined) cfg.createEipsMaxAmount = Number(body.createEipsMaxAmount) || 100;
        saveZenConfig(cfg);
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
      }).catch((e: any) => { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: e.message })); });
      return;
    }
    res.statusCode = 405; res.end(JSON.stringify({ ok: false }));
  });

  // ─── GET /api/zen/meta/byoip ─── 宣告元数据：ZEC regionOptions + BMC 可用区 + 公网 VLAN
  server.middlewares.use('/api/zen/meta/byoip', async (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'GET') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    try {
      const { ak, sk } = getZenCreds();
      const ver = zenApiVersion();
      const { fetchBmcByoipZones, fetchBmcPublicVirtualInterfaces, fetchByoipRegionRows } = await import('./src/lib/zen/region-meta.js' as any);
      const { zecCall, unwrapResponse } = await import('./src/lib/zen/zenlayer.js' as any);
      // 并行获取：ZEC 宣告地域、BMC BYOIP 可用区、公网 VLAN
      const [regionRows, zones, pvis] = await Promise.all([
        fetchByoipRegionRows(ak, sk, ver).catch(() => []),
        fetchBmcByoipZones(ak, sk, ver).catch(() => []),
        fetchBmcPublicVirtualInterfaces(ak, sk, ver).catch(() => []),
      ]);
      // 构建 ZEC regionOptions（需要拿地域标签）
      const regionIds: string[] = (regionRows as any[]).map((r: any) => r.regionId).filter(Boolean);
      let regionLabels: Record<string, string> = {};
      if (regionIds.length > 0) {
        try {
          const labelData = await zecCall('DescribeSubnetRegions', { regionIds }, ak, sk, ver);
          const inner = unwrapResponse(labelData);
          const set = (inner.regionSet as any[]) || [];
          for (const r of set) {
            if (r.regionId) regionLabels[r.regionId] = toChinese(r.regionTitle || r.regionName || r.regionId);
          }
        } catch { /* ignore */ }
      }
      const networksForRegion: Record<string, string[]> = {};
      // 按 regionId 去重，合并 network 列表
      const regionMap = new Map<string, string[]>();
      for (const r of (regionRows as any[])) {
        if (!r.regionId) continue;
        const nets = regionMap.get(r.regionId) || [];
        if (r.network && !nets.includes(r.network)) nets.push(r.network);
        regionMap.set(r.regionId, nets);
      }
      for (const [rid, nets] of regionMap) networksForRegion[rid] = nets;
      const regionOptions = [...regionMap.keys()].map(rid => {
        const city = regionLabels[rid] || rid;
        return { regionId: rid, label: `${city}（${rid}）` };
      });
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, regionOptions, networksForRegion, zones, publicVirtualInterfaces: pvis }));
    } catch (e: any) {
      res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  // ─── GET /api/zen/meta/asns ─── 获取已授权 ASN 列表（静默探测）
  server.middlewares.use('/api/zen/meta/asns', async (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'GET') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    const hint = '若自动拉取失败，请直接输入 ASN 数字（与控制台一致）';
    const url = new URL(req.url || '/', 'http://localhost');
    const probe = url.searchParams.get('probe') === '1';
    if (!probe) { res.statusCode = 200; res.end(JSON.stringify({ ok: true, source: null, asns: [], hint })); return; }
    try {
      const { ak, sk } = getZenCreds();
      const { zecCall, unwrapResponse } = await import('./src/lib/zen/zenlayer.js' as any);
      const data = await zecCall('DescribeAuthorizedAsns', {}, ak, sk, zenApiVersion(), 20000);
      const inner = unwrapResponse(data);
      const out: any[] = [];
      for (const arr of [inner.dataSet, inner.asnSet, inner.asns, inner.authorizedAsns, inner.list]) {
        if (!Array.isArray(arr)) continue;
        for (const r of arr) {
          const asn = r.asn ?? r.asnNumber ?? r.ASN ?? r.customerAsn;
          const num = typeof asn === 'number' ? asn : parseInt(String(asn), 10);
          if (!Number.isFinite(num) || num <= 0) continue;
          out.push({ value: num, label: `${num} — ${String(r.name ?? r.asnName ?? r.organization ?? `AS${num}`)}` });
        }
      }
      const seen = new Set<number>(); const asns = out.filter(x => { if (seen.has(x.value)) return false; seen.add(x.value); return true; }).sort((a, b) => a.value - b.value);
      res.statusCode = 200; res.end(JSON.stringify({ ok: true, source: asns.length ? 'DescribeAuthorizedAsns' : null, asns, hint: asns.length ? undefined : hint }));
    } catch {
      res.statusCode = 200; res.end(JSON.stringify({ ok: true, source: null, asns: [], hint }));
    }
  });

  // ─── POST /api/zen/cidr/inspect ─── 检查 CIDR 是否已存在
  server.middlewares.use('/api/zen/cidr/inspect', async (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    try {
      const body = await readBody(req);
      const raw = body?.items;
      if (!Array.isArray(raw) || !raw.length) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: '缺少 items' })); return; }
      const { ak, sk } = getZenCreds();
      const ver = zenApiVersion();
      const { describeCidrRow } = await import('./src/lib/zen/describe-cidr.js' as any);
      const { parseUserIpSegment, normalizeIpv4Cidr } = await import('./src/lib/zen/iputil.js' as any);
      const seen = new Set<string>(); const results: any[] = [];
      for (const x of raw) {
        if (!x || typeof x !== 'object') continue;
        const cidrBlock = String(x.cidrBlock ?? '').trim();
        const regionId = String(x.regionId ?? '').trim();
        if (!cidrBlock || !regionId) continue;
        const norm = parseUserIpSegment(cidrBlock)?.displayCidr ?? normalizeIpv4Cidr(cidrBlock) ?? cidrBlock;
        const key = `${regionId}\t${norm}`;
        if (seen.has(key)) continue;
        seen.add(key);
        let row = await describeCidrRow(norm, regionId, ak, sk, ver);
        if (!row && cidrBlock !== norm) row = await describeCidrRow(cidrBlock, regionId, ak, sk, ver);
        const found = row != null;
        results.push({ cidrBlock, regionId, queryCidr: norm, found, ...(found ? { status: String(row.status ?? ''), usedCount: Number(row.usedCount ?? 0), totalCount: Number(row.totalCount ?? 0) } : {}) });
      }
      res.statusCode = 200; res.end(JSON.stringify({ ok: true, results }));
    } catch (e: any) {
      res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  // ─── POST /api/zen/clusters ─── 查询合并带宽组列表
  server.middlewares.use('/api/zen/clusters', async (req: any, res: any, _next: any) => {
    setCorsJson(res);
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    try {
      const body = await readBody(req);
      const { ak, sk } = getZenCreds();
      const ver = zenApiVersion();
      const { listBandwidthClusters } = await import('./src/lib/zen/bandwidth.js' as any);
      const rows = await listBandwidthClusters(ak, sk, ver, { cityName: body?.cityName?.trim() || undefined, clusterNameFuzzy: body?.name?.trim() || undefined });
      res.statusCode = 200; res.end(JSON.stringify({ ok: true, data: rows.map((r: any) => ({ bandwidthClusterId: r.bandwidthClusterId, bandwidthClusterName: r.bandwidthClusterName, location: r.location })) }));
    } catch (e: any) {
      res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  // ─── POST /api/zen/pipeline ─── 执行宣告流水线（NDJSON 流）
  server.middlewares.use('/api/zen/pipeline', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    try {
      const body = await readBody(req);
      const zenPipeSession = getTokenSession(req);
      const zenTasks = Array.isArray(body?.tasks) ? body.tasks : Array.isArray(body?.jobs) ? body.jobs : [];
      const zenCidrs = zenTasks.map((t: any) => t.cidrBlock || t.cidr || '').filter(Boolean);
      if (zenPipeSession) {
        logAudit(req, zenPipeSession.userId, zenPipeSession.username, zenPipeSession.role, 'announce.zen', zenCidrs.slice(0, 10).join(',') || 'pipeline', { taskCount: zenTasks.length, cidrs: zenCidrs.slice(0, 50) });
      }
      const { ak, sk } = getZenCreds();
      const { runPipeline } = await import('./src/lib/zen/pipeline.js' as any);
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      await streamNdjson(res, runPipeline(body, ak, sk), ev => trackZenEvent(ev, _tl.s));
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'zec_announce', zenPipeSession?.username || '?', Boolean(body?.dryRun), zenCidrs, _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // ─── POST /api/zen/eip-delete ─── 删除 EIP（NDJSON 流）
  server.middlewares.use('/api/zen/eip-delete', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    // 需要 announce-zen.withdraw 权限
    const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (!userHasPermission(token, 'announce-zen.withdraw')) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      res.end(JSON.stringify({ type: 'error', message: '无 EIP 删除权限（需要 announce-zen.withdraw）' }));
      return;
    }
    try {
      const body = await readBody(req);
      const { ak, sk } = getZenCreds();
      // 规范化请求体
      let normalized: any;
      if (Array.isArray(body?.tasks)) {
        normalized = { tasks: body.tasks.map((t: any) => ({ regionId: String(t.regionId ?? '').trim(), cidrBlock: String(t.cidrBlock ?? '').trim() })).filter((t: any) => t.cidrBlock), scanRegionIds: (body.scanRegionIds || []).map((x: any) => String(x).trim()).filter(Boolean), dryRun: Boolean(body.dryRun), unbindBeforeDelete: Boolean(body.unbindBeforeDelete) };
      } else {
        const regionId = String(body?.regionId ?? '').trim();
        const cidrBlock = String(body?.cidrBlock ?? '').trim();
        if (!cidrBlock) throw new Error('请求体需包含 tasks[] 或 cidrBlock');
        normalized = { tasks: [{ regionId, cidrBlock }], scanRegionIds: (body.scanRegionIds || []).map((x: any) => String(x).trim()).filter(Boolean), dryRun: Boolean(body.dryRun), unbindBeforeDelete: Boolean(body.unbindBeforeDelete) };
      }
      if (!normalized.tasks.length) throw new Error('请至少填写一行 CIDR');
      const eipDelSess = getTokenSession(req);
      if (eipDelSess) logAudit(req, eipDelSess.userId, eipDelSess.username, eipDelSess.role, 'withdraw.zen_eip_delete', normalized.tasks.map((t: any) => t.cidrBlock).join(','), { taskCount: normalized.tasks.length, dryRun: Boolean(body?.dryRun) });
      const { runEipDelete } = await import('./src/lib/zen/eip-delete.js' as any);
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      await streamNdjson(res, runEipDelete(normalized, ak, sk), ev => trackZenEvent(ev, _tl.s));
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'eip_delete', eipDelSess?.username || '?', Boolean(body?.dryRun), normalized.tasks.map((t: any) => t.cidrBlock), _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // ─── POST /api/zen/byoip-announce ─── 仅 BYOIP 宣告（NDJSON 流）
  server.middlewares.use('/api/zen/byoip-announce', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    try {
      const body = await readBody(req);
      const byoipAnnSession = getTokenSession(req);
      const jobs = Array.isArray(body?.jobs) ? body.jobs.map((j: any) => ({
        cidrBlock: String(j.cidrBlock ?? '').trim(),
        asn: Number(j.asn),
        ipType: 'IPV4',
        zones: Array.isArray(j.zones) ? j.zones.map((z: any) => ({
          zoneId: String(z.zoneId ?? '').trim(),
          publicVirtualInterfaceId: String(z.publicVirtualInterfaceId ?? '').trim(),
        })).filter((z: any) => z.zoneId && z.publicVirtualInterfaceId) : [],
      })).filter((j: any) => j.cidrBlock && Number.isFinite(j.asn) && j.asn > 0 && j.zones.length > 0) : [];
      if (!jobs.length) throw new Error('请至少填写一条完整任务（CIDR、ASN、至少一个可用区+公网 VLAN）');
      if (byoipAnnSession) logAudit(req, byoipAnnSession.userId, byoipAnnSession.username, byoipAnnSession.role, 'announce.zen_byoip', jobs.map((j: any) => j.cidrBlock).join(','), { jobCount: jobs.length, dryRun: Boolean(body?.dryRun) });
      const { ak, sk } = getZenCreds();
      const { runByoipAnnounce } = await import('./src/lib/zen/byoip-announce.js' as any);
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      await streamNdjson(res, runByoipAnnounce({ jobs, dryRun: Boolean(body?.dryRun) }, ak, sk), ev => trackZenEvent(ev, _tl.s));
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'vob_announce', byoipAnnSession?.username || '?', Boolean(body?.dryRun), jobs.map((j: any) => j.cidrBlock), _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // ─── POST /api/zen/byoip-withdraw ─── 取消 BYOIP 宣告 / DeleteCidr（NDJSON 流）
  server.middlewares.use('/api/zen/byoip-withdraw', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    // 仅 admin 可操作
    const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (!userHasPermission(token, 'announce-zen.withdraw')) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      res.end(JSON.stringify({ type: 'error', message: '无取消宣告权限（需要 announce-zen.withdraw）' }));
      return;
    }
    try {
      const body = await readBody(req);
      const byoipWdSession = getTokenSession(req);
      const { ak, sk } = getZenCreds();
      let tasks: { regionId: string; cidrBlock: string }[];
      if (Array.isArray(body?.tasks)) {
        tasks = body.tasks.map((t: any) => ({
          regionId: String(t.regionId ?? '').trim(),
          cidrBlock: String(t.cidrBlock ?? '').trim(),
        })).filter((t: any) => t.cidrBlock);
      } else {
        const cidrBlock = String(body?.cidrBlock ?? '').trim();
        if (!cidrBlock) throw new Error('请求体需包含 tasks[] 或 cidrBlock');
        tasks = [{ regionId: String(body?.regionId ?? '').trim(), cidrBlock }];
      }
      if (!tasks.length) throw new Error('请至少填写一行 CIDR');
      if (byoipWdSession) logAudit(req, byoipWdSession.userId, byoipWdSession.username, byoipWdSession.role, 'withdraw.zen_byoip', tasks.map((t: any) => t.cidrBlock).join(','), { taskCount: tasks.length, dryRun: Boolean(body?.dryRun) });
      const scanRegionIds = (body?.scanRegionIds || []).map((x: any) => String(x).trim()).filter(Boolean);
      const { runByoipWithdraw } = await import('./src/lib/zen/byoip-withdraw.js' as any);
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      await streamNdjson(res, runByoipWithdraw({ tasks, scanRegionIds, dryRun: Boolean(body?.dryRun) }, ak, sk), ev => trackZenEvent(ev, _tl.s));
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'byoip_withdraw', byoipWdSession?.username || '?', Boolean(body?.dryRun), tasks.map((t: any) => t.cidrBlock), _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // ─── POST /api/zen/zec-cidr-delete ─── ZEC CIDR 删除（DeleteCidr）（NDJSON 流）
  server.middlewares.use('/api/zen/zec-cidr-delete', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (!userHasPermission(token, 'announce-zen.withdraw')) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      res.end(JSON.stringify({ type: 'error', message: '无 CIDR 删除权限（需要 announce-zen.withdraw）' }));
      return;
    }
    try {
      const body = await readBody(req);
      const { ak, sk } = getZenCreds();
      let tasks: { regionId: string; cidrBlock: string }[];
      if (Array.isArray(body?.tasks)) {
        tasks = body.tasks.map((t: any) => ({
          regionId: String(t.regionId ?? '').trim(),
          cidrBlock: String(t.cidrBlock ?? '').trim(),
        })).filter((t: any) => t.cidrBlock);
      } else {
        const cidrBlock = String(body?.cidrBlock ?? '').trim();
        if (!cidrBlock) throw new Error('请求体需包含 tasks[] 或 cidrBlock');
        tasks = [{ regionId: String(body?.regionId ?? '').trim(), cidrBlock }];
      }
      if (!tasks.length) throw new Error('请至少填写一行 CIDR');
      const zecDelSess = getTokenSession(req);
      if (zecDelSess) logAudit(req, zecDelSess.userId, zecDelSess.username, zecDelSess.role, 'withdraw.zen_zec_cidr', tasks.map((t: any) => t.cidrBlock).join(','), { taskCount: tasks.length, dryRun: Boolean(body?.dryRun) });
      const scanRegionIds = (body?.scanRegionIds || []).map((x: any) => String(x).trim()).filter(Boolean);
      const { runZecCidrDelete } = await import('./src/lib/zen/zec-cidr-delete.js' as any);
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      await streamNdjson(res, runZecCidrDelete({ tasks, scanRegionIds, dryRun: Boolean(body?.dryRun) }, ak, sk), ev => trackZenEvent(ev, _tl.s));
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'zec_cidr_delete', zecDelSess?.username || '?', Boolean(body?.dryRun), tasks.map((t: any) => t.cidrBlock), _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // ─── POST /api/zen/byoip-withdraw-by-id ─── 直接按 cidrBlockId 取消宣告（NDJSON 流）
  server.middlewares.use('/api/zen/byoip-withdraw-by-id', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false })); return; }
    // 仅 admin 可操作
    const token = (req.headers['authorization'] || '').replace('Bearer ', '').trim();
    if (!userHasPermission(token, 'announce-zen.withdraw')) {
      res.setHeader('Content-Type', 'application/json');
      res.statusCode = 403;
      res.end(JSON.stringify({ type: 'error', message: '无取消宣告权限（需要 announce-zen.withdraw）' }));
      return;
    }
    try {
      const body = await readBody(req);
      const { ak, sk } = getZenCreds();
      const dryRun = Boolean(body?.dryRun);
      const ids: string[] = (Array.isArray(body?.cidrBlockIds) ? body.cidrBlockIds : [])
        .map((x: any) => String(x).trim()).filter(Boolean);
      if (!ids.length) throw new Error('请至少填写一个 cidrBlockId');
      const byoipByIdSess = getTokenSession(req);
      if (byoipByIdSess) logAudit(req, byoipByIdSess.userId, byoipByIdSess.username, byoipByIdSess.role, 'withdraw.zen_byoip_by_id', ids.join(','), { count: ids.length, dryRun });
      const { bmcCall, unwrapResponse } = await import('./src/lib/zen/zenlayer.js' as any);
      const { apiVersion } = await import('./src/lib/zen/credentials.js' as any);
      const ver = apiVersion();
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.statusCode = 200;
      const write = (ev: any) => res.write(JSON.stringify(ev) + '\n');
      const _tl = { startedAt: new Date().toISOString(), s: { success: 0, failed: 0, skipped: 0, errorMsg: '', details: [] as ZenCidrDetail[] } };
      for (let i = 0; i < ids.length; i++) {
        const cidrBlockId = ids[i];
        write({ type: 'log', level: 'info', message: `[${i + 1}/${ids.length}] cidrBlockId=${cidrBlockId}${dryRun ? ' [演练]' : ''}` });
        if (dryRun) {
          write({ type: 'id_done', index: i, cidrBlockId, dryRun: true, deleted: false, message: '演练模式未实际取消' });
          _tl.s.skipped++;
          continue;
        }
        try {
          const result = await bmcCall('TerminateCidrBlock', { cidrBlockId }, ak, sk, ver);
          unwrapResponse(result);
          write({ type: 'log', level: 'info', message: `[${i + 1}/${ids.length}] TerminateCidrBlock 成功 cidrBlockId=${cidrBlockId}` });
          write({ type: 'id_done', index: i, cidrBlockId, dryRun: false, deleted: true });
          _tl.s.success++;
        } catch (e: any) {
          write({ type: 'log', level: 'error', message: `[${i + 1}/${ids.length}] 失败：${e.message}` });
          write({ type: 'id_done', index: i, cidrBlockId, dryRun: false, deleted: false, message: e.message });
          _tl.s.failed++;
          if (!_tl.s.errorMsg) _tl.s.errorMsg = e.message;
        }
      }
      write({ type: 'done' });
      res.end();
      appendZenTaskLog(buildTaskLogEntry(_tl.startedAt, 'byoip_withdraw_by_id', byoipByIdSess?.username || '?', dryRun, ids, _tl.s));
    } catch (e: any) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/json'); res.statusCode = 500; }
      res.end(JSON.stringify({ type: 'error', message: e.message }));
    }
  });

  // GET /api/zen/announced/zec — 列出 ZEC 所有已宣告 CIDR
  server.middlewares.use('/api/zen/announced/zec', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      const { ak, sk } = getZenCreds();
      const { zecCall, unwrapResponse } = await import('./src/lib/zen/zenlayer.js');
      const ver = (await import('./src/lib/zen/credentials.js')).apiVersion();

      // 1. 获取所有支持 BYOIP 的 region
      const regData = await zecCall('DescribeByoipRegions', {}, ak, sk, ver);
      const regInner = unwrapResponse(regData);
      const regions: any[] = (regInner.regions || []).filter((r: any) => (r.ipType || 'IPv4').includes('4'));
      const regionIds = [...new Set(regions.map((r: any) => r.regionId).filter(Boolean))];

      // 2. 获取 region labels
      const regionLabels: Record<string, string> = {};
      if (regionIds.length > 0) {
        try {
          const labelData = await zecCall('DescribeSubnetRegions', { regionIds }, ak, sk, ver);
          const labelInner = unwrapResponse(labelData);
          for (const r of (labelInner.regionSet as any[]) || []) {
            if (r.regionId) regionLabels[r.regionId] = toChinese(r.regionTitle || r.regionName || r.regionId);
          }
        } catch { /* ignore */ }
      }

      // 3. 对每个 region 分页查询 DescribeCidrs
      const allRows: any[] = [];
      for (const rid of regionIds) {
        let pageNum = 1;
        while (true) {
          const data = await zecCall('DescribeCidrs', { regionId: rid, pageSize: 100, pageNum }, ak, sk, ver);
          const inner = unwrapResponse(data);
          const rows = (inner.dataSet as any[]) || [];
          for (const row of rows) {
            row._regionLabel = regionLabels[row.regionId] || row.regionId;
            // snake_case → camelCase 兼容
            if (row.network_type != null && row.networkType == null) row.networkType = row.network_type;
            if (row.used_count != null && row.usedCount == null) row.usedCount = row.used_count;
            if (row.total_count != null && row.totalCount == null) row.totalCount = row.total_count;
            if (row.charge_type != null && row.chargeType == null) row.chargeType = row.charge_type;
            if (row.create_time != null && row.createTime == null) row.createTime = row.create_time;
            if (row.cidr_id != null && row.cidrId == null) row.cidrId = row.cidr_id;
            if (row.cidr_block != null && row.cidrBlock == null) row.cidrBlock = row.cidr_block;
            if (row.region_id != null && row.regionId == null) row.regionId = row.region_id;
            // ip_count / ipCount 映射到 totalCount（ZEN API 中 CIDR 总 IPv4 数字段）
            if (row.ipCount != null && row.totalCount == null) row.totalCount = row.ipCount;
            if (row.ip_count != null && row.totalCount == null) row.totalCount = row.ip_count;
          }
          allRows.push(...rows);
          const total = Number(inner.totalCount ?? 0);
          if (pageNum * 100 >= total || rows.length < 100) break;
          pageNum++;
        }
      }

      // 按 createTime 倒序（最新宣告的在上面）
      allRows.sort((a, b) => {
        const ta = a.createTime || '';
        const tb = b.createTime || '';
        return tb.localeCompare(ta);
      });

      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: allRows, total: allRows.length, regionLabels, _sampleKeys: allRows[0] ? Object.keys(allRows[0]) : [] }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // GET /api/zen/announced/bmc — 列出 BMC(VOB) 所有已宣告 CIDR Block
  server.middlewares.use('/api/zen/announced/bmc', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      const { ak, sk } = getZenCreds();
      const { bmcCall, unwrapResponse } = await import('./src/lib/zen/zenlayer.js');
      const ver = '2024-09-01';

      // 获取 zone labels
      const zoneLabels: Record<string, string> = {};
      try {
        const zoneData = await bmcCall('DescribeZones', {}, ak, sk, ver);
        const zoneInner = unwrapResponse(zoneData);
        for (const z of (zoneInner.zoneSet as any[]) || []) {
          if (z.zoneId) zoneLabels[z.zoneId] = toChinese(z.cityName || z.zoneName || z.zoneId);
        }
      } catch { /* ignore */ }

      const allRows: any[] = [];
      let pageNum = 1;
      while (true) {
        const data = await bmcCall('DescribeCidrBlocks', { pageSize: 100, pageNum }, ak, sk, ver);
        const inner = unwrapResponse(data);
        const rows = (inner.dataSet as any[]) || [];
        for (const row of rows) {
          row._zoneLabel = zoneLabels[row.zoneId] || row.zoneId;
          // snake_case → camelCase 兼容
          if (row.cidr_block_id != null && row.cidrBlockId == null) row.cidrBlockId = row.cidr_block_id;
          if (row.cidr_block_name != null && row.cidrBlockName == null) row.cidrBlockName = row.cidr_block_name;
          if (row.cidr_block != null && row.cidrBlock == null) row.cidrBlock = row.cidr_block;
          if (row.zone_id != null && row.zoneId == null) row.zoneId = row.zone_id;
          if (row.instance_ids != null && row.instanceIds == null) row.instanceIds = row.instance_ids;
          if (row.create_time != null && row.createTime == null) row.createTime = row.create_time;
        }
        allRows.push(...rows);
        const total = Number(inner.totalCount ?? 0);
        if (pageNum * 100 >= total || rows.length < 100) break;
        pageNum++;
      }

      // 按 createTime 倒序
      allRows.sort((a, b) => {
        const ta = a.createTime || '';
        const tb = b.createTime || '';
        return tb.localeCompare(ta);
      });

      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: allRows, total: allRows.length, zoneLabels }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  //
  // DEBUG: GET /api/zen/debug/cidr-blocks?cidr=xxx
  server.middlewares.use('/api/zen/debug/cidr-blocks', async (req, res, _next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      const urlObj = new URL(req.url, 'http://localhost');
      const cidr = urlObj.searchParams.get('cidr') || '';
      const { ak, sk } = getZenCreds();
      const { bmcCall } = await import('./src/lib/zen/zenlayer.js');
      const ver = '2024-09-01';
      const payload = { pageSize: 50, pageNum: 1 };
      if (cidr) payload.cidrBlock = cidr;
      const raw = await bmcCall('DescribeCidrBlocks', payload, ak, sk, ver);
      res.end(JSON.stringify({ ok: true, cidr, raw }, null, 2));
    } catch (e) {
      res.statusCode = 500;
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  // ─── ZEN web 健康检查（前端轮询用，后端探测本机 127.0.0.1:3000）────────────
  // 无论用户从哪个 IP/域名访问主应用，探测始终打向服务器本机，不依赖客户端网络
  server.middlewares.use('/api/zen-status', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      const http = await import('http');
      const ok = await new Promise<boolean>((resolve) => {
        const req2 = http.get('http://127.0.0.1:3000/', { timeout: 3000 }, (r) => {
          r.resume(); // 消耗响应体，避免 socket hang
          resolve(true);
        });
        req2.on('error', () => resolve(false));
        req2.on('timeout', () => { req2.destroy(); resolve(false); });
      });
      res.statusCode = 200;
      res.end(JSON.stringify({ online: ok }));
    } catch {
      res.statusCode = 200;
      res.end(JSON.stringify({ online: false }));
    }
  });

  // 启动时一次性从 ZEN-Auto-Announce .env 导入凭据到 zen-config.json
  importZenEnvOnce();
  // 启动 CDS-Auto-Announce Flask 子进程（如已配置）
  startCdsFlask();

  // ─── Larus 已租用 IP 列表 ─────────────────────────────────────────
  server.middlewares.use('/api/larus/ips', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }

    const forceRefresh = req.url?.includes('refresh=1') || req.originalUrl?.includes('refresh=1');
    let cfg = loadLarusConfig();

    // 未配置时：先尝试返回旧缓存，没有缓存才报错
    if (!cfg) {
      const cache = loadLarusData();
      if (cache?.items?.length) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, fromCache: true, cachedAt: cache.cachedAt, items: cache.items, warning: 'Larus Cookie 未配置，显示历史缓存' }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: 'Larus Cookie 未配置' }));
      }
      return;
    }

    // 有缓存且非强制刷新：直接返回（缓存永久有效，无 stale 概念）
    if (!forceRefresh) {
      const cache = loadLarusData();
      if (cache?.cachedAt && cache.items?.length) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, fromCache: true, cachedAt: cache.cachedAt, items: cache.items }));
        return;
      }
    }

    // 无缓存 或 强制刷新：从 Larus API 拉取 IP 列表 + 自动补全所有 allocation（ASN/LOA）
    try {
      const { payload, cookieRenewed } = await refreshLarusCacheFromRemote(cfg);
      // 后台同步所有 LOA 到首都在线（不阻塞响应）
      syncAllLarusLoaToCds().catch(() => {});
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, fromCache: false, cookieAutoRenewed: cookieRenewed, cachedAt: payload.cachedAt, items: payload.items }));
    } catch (e: any) {
      console.error(`[Larus] 刷新 IP 列表失败:`, e.message);
      // 拉取失败时降级到旧缓存（包含 ASN/LOA 等已获取的信息）
      const stale = loadLarusData();
      if (stale?.items?.length) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, fromCache: true, cachedAt: stale.cachedAt, items: stale.items, warning: `Cookie 已过期或刷新失败（${e.message}），显示历史缓存` }));
      } else {
        res.statusCode = 502;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    }
  });

  // ─── Larus Cookie 诊断 ─────────────────────────────────────────────
  server.middlewares.use('/api/larus/diagnose', async (_req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    const cfg = loadLarusConfig();
    if (!cfg?.cookie) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Cookie 未配置' })); return; }
    try {
      const cookieStr = cfg.cookie;
      const resp = await fetch('https://erp.larus.net/ipv4/lease-in/ip-list?page=1&limit=10', {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Cookie: cookieStr,
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Origin: 'https://erp.larus.net',
          Referer: 'https://erp.larus.net/ipv4/manage-leased-ips',
          'X-Requested-With': 'XMLHttpRequest',
        },
      });
      const status = resp.status;
      const ct = resp.headers.get('content-type') || '';
      const raw = await resp.text();
      res.statusCode = 200;
      res.end(JSON.stringify({
        httpStatus: status,
        contentType: ct,
        cookieLength: cookieStr.length,
        cookieFirst60: cookieStr.slice(0, 60),
        responseLength: raw.length,
        responseFirst500: raw.slice(0, 500),
        redirectLocation: resp.headers.get('location') || null,
      }, null, 2));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: e.message }));
    }
  });

  // ─── Larus Cookie 更新 ────────────────────────────────────────────
  server.middlewares.use('/api/larus/config', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method === 'GET') {
      const cfg = loadLarusConfig();
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, configured: !!cfg?.cookie }));
      return;
    }
    if (req.method === 'POST') {
      try {
        const body = JSON.parse(await readRequestBody(req));
        if (!body.cookie) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '请提供 cookie' })); return; }
        // 保存前先验证 cookie 是否有效
        try {
          const testResp = await fetch('https://erp.larus.net/ipv4/lease-in/ip-list?page=1&limit=1', {
            redirect: 'manual',
            headers: {
              Cookie: body.cookie,
              Accept: 'application/json, text/javascript, */*; q=0.01',
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
              Origin: 'https://erp.larus.net',
              Referer: 'https://erp.larus.net/ipv4/manage-leased-ips',
              'X-Requested-With': 'XMLHttpRequest',
            },
          });
          console.log(`[Larus] Cookie 验证: HTTP ${testResp.status}, content-type: ${testResp.headers.get('content-type')}`);
          if (testResp.status >= 300 && testResp.status < 400) {
            const loc = testResp.headers.get('location') || '';
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: `Cookie 无效：服务端返回重定向到 ${loc}，请确认复制了完整的 Cookie 值且未过期（有效期约 2 小时）` }));
            return;
          }
          if (!testResp.ok) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: `Cookie 无效：Larus 返回 HTTP ${testResp.status}` }));
            return;
          }
          const ct = testResp.headers.get('content-type') || '';
          if (!ct.includes('json')) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: 'Cookie 无效：Larus 返回了 HTML 页面而非 JSON 数据，Cookie 可能已过期' }));
            return;
          }
          const testBody = await testResp.json() as any;
          if (!testBody.status) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: `Cookie 无效：API 返回失败 (${testBody.msg || JSON.stringify(testBody).slice(0, 100)})` }));
            return;
          }
          console.log(`[Larus] Cookie 验证通过，total=${testBody.data?.total}`);
        } catch (ve: any) {
          res.statusCode = 400;
          res.end(JSON.stringify({ success: false, message: `Cookie 验证失败：${ve.message}` }));
          return;
        }
        const existing = loadLarusConfig() || {};
        const updated: any = { ...existing, cookie: body.cookie, cacheHours: body.cacheHours ?? existing.cacheHours ?? 2 };
        if (body.loa_contact) updated.loa_contact = body.loa_contact;
        saveLarusConfig(updated);
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
    }
  });

  // ─── Larus LOA 联系信息读写 ──────────────────────────────────────
  server.middlewares.use('/api/larus/loa-contact', async (req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method === 'GET') {
      const cfg = loadLarusConfig();
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, contact: cfg?.loa_contact || {} }));
      return;
    }
    if (req.method === 'POST') {
      try {
        const body = JSON.parse(await readRequestBody(req));
        const existing = loadLarusConfig() || {};
        saveLarusConfig({ ...existing, loa_contact: body });
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true }));
      } catch (e: any) {
        res.statusCode = 500;
        res.end(JSON.stringify({ success: false, message: e.message }));
      }
      return;
    }
    res.statusCode = 405; res.end('{}');
  });

  // ─── 检查 CIDR 是否为 Larus IP 并返回 LOA 信息（供首都在线宣告自动拉取 LOA）────────────
  server.middlewares.use('/api/larus/check-cidr', (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    const qs = new URLSearchParams((req.url || '').split('?')[1] || '');
    const cidr = (qs.get('cidr') || '').trim();
    if (!cidr) {
      res.statusCode = 400;
      res.end(JSON.stringify({ found: false, message: '缺少 cidr 参数' }));
      return;
    }
    const cache = loadLarusData();
    if (!cache?.items?.length) {
      res.statusCode = 200;
      res.end(JSON.stringify({ found: false, message: 'Larus 缓存为空，请先在 Larus 管理页刷新数据' }));
      return;
    }
    const item = cache.items.find((it: any) => it.ip_cidr === cidr);
    if (!item) {
      res.statusCode = 200;
      res.end(JSON.stringify({ found: false }));
      return;
    }
    const allocations: any[] = Array.isArray(item.allocations) ? item.allocations : [];
    const firstWithLoa = allocations.find((a: any) => a.loa_path) || null;
    res.statusCode = 200;
    res.end(JSON.stringify({
      found: true,
      cidr: item.ip_cidr,
      asn: firstWithLoa?.asn ?? item.asn ?? null,
      loa_path: firstWithLoa?.loa_path ?? item.loa_path ?? null,
      allocations,
    }));
  });

  // ─── Larus IP 详情代理：/ipv4/lease-in/allocation/{route_id} 返回该路由下的分配明细（含 ASN / LOA）────────
  server.middlewares.use('/api/larus/detail', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    const qs = new URLSearchParams((req.url || '').split('?')[1] || '');
    const id = qs.get('id');
    const path = qs.get('path');
    if (!id && !path) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少参数' })); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const apiPath = path || `/ipv4/lease-in/allocation/${id}`;
      const { body, updatedCookie } = await larusRequest(apiPath, cfg.cookie);
      if (updatedCookie) saveLarusConfig({ ...cfg, cookie: updatedCookie });
      const lists: any[] = body?.data?.lists || [];
      const allocations = lists.map((item: any) => ({
        asn: String(item.asn),
        loa_path: item.loa_file ? `/ipv4/contract/loa/${item.id}` : null,
        alloc_id: item.id,
      }));
      const first = lists[0] ?? null;
      const asn: string | null = first?.asn ? String(first.asn) : null;
      const loa_path: string | null = first?.loa_file ? `/ipv4/contract/loa/${first.id}` : null;
      // 写回主缓存：更新该 route_id 对应的 item
      if (id) {
        const cache = loadLarusData();
        if (cache?.items) {
          const idx = cache.items.findIndex((it: any) => String(it.id) === String(id));
          if (idx >= 0) {
            cache.items[idx] = { ...cache.items[idx], allocations, asn: asn ?? undefined, loa_path: loa_path ?? undefined };
            saveLarusData(cache);
          }
        }
      }
      res.statusCode = 200;
      res.end(JSON.stringify({
        success: true,
        data: body,
        allocations,
        asn,
        loa_path,
        irr_data: first?.irr_data ?? null,
      }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus IRR 状态刷新（全量或指定 route_ids，结果写入缓存）────────────────────
  server.middlewares.use('/api/larus/irr-refresh', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    let cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = JSON.parse(await readRequestBody(req));
      const routeIds: number[] = body.route_ids || [];
      if (!routeIds.length) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 route_ids' })); return; }

      const cache = loadLarusData();
      const cacheMap = new Map<string, any>((cache?.items || []).map((it: any) => [String(it.id), it]));
      const results: Array<{ id: number; irr_data: any }> = [];

      for (const routeId of routeIds) {
        try {
          const { body: apiBody, updatedCookie } = await larusRequest(`/ipv4/lease-in/allocation/${routeId}`, cfg.cookie);
          if (updatedCookie) { cfg = { ...cfg, cookie: updatedCookie }; saveLarusConfig(cfg); }
          const lists: any[] = apiBody?.data?.lists || [];
          const irr_data = lists[0]?.irr_data ?? null;
          const cached = cacheMap.get(String(routeId));
          if (cached) cacheMap.set(String(routeId), { ...cached, irr_data });
          results.push({ id: routeId, irr_data });
        } catch (e: any) {
          results.push({ id: routeId, irr_data: cacheMap.get(String(routeId))?.irr_data ?? null });
        }
      }

      if (cache?.items) {
        cache.items = cache.items.map((it: any) => {
          const updated = cacheMap.get(String(it.id));
          return updated ?? it;
        });
        saveLarusData(cache);
      }

      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, results }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus 按 IP 段刷新核心信息（allocations / ASN / LOA）─────────────
  server.middlewares.use('/api/larus/routes-refresh', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    let cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = JSON.parse(await readRequestBody(req));
      const routeIds: number[] = body.route_ids || [];
      if (!routeIds.length) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 route_ids' })); return; }

      const cache = loadLarusData();
      const cacheMap = new Map<string, any>((cache?.items || []).map((it: any) => [String(it.id), it]));
      const results: Array<{ id: number; asn: string | null; loa_path: string | null; allocations: any[] }> = [];

      for (const routeId of routeIds) {
        const cached = cacheMap.get(String(routeId));
        try {
          const detail = await fetchLarusAllocationDetail(routeId, cfg.cookie);
          if (detail.updatedCookie) { cfg = { ...cfg, cookie: detail.updatedCookie }; saveLarusConfig(cfg); }
          const updated = {
            ...(cached || { id: routeId }),
            allocations: detail.allocations,
            asn: detail.asn,
            loa_path: detail.loa_path,
          };
          cacheMap.set(String(routeId), updated);
          results.push({ id: routeId, asn: detail.asn, loa_path: detail.loa_path, allocations: detail.allocations });
        } catch (e: any) {
          results.push({
            id: routeId,
            asn: cached?.asn ?? null,
            loa_path: cached?.loa_path ?? null,
            allocations: cached?.allocations ?? [],
          });
        }
      }

      if (cache?.items) {
        cache.items = cache.items.map((it: any) => cacheMap.get(String(it.id)) ?? it);
        saveLarusData(cache);
      }

      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, results }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus 合同日期刷新（purchase_date / expiry_date）────────────────────────────
  server.middlewares.use('/api/larus/dates-refresh', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    let cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = JSON.parse(await readRequestBody(req));
      const routeIds: number[] = body.route_ids || [];
      if (!routeIds.length) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 route_ids' })); return; }

      const cache = loadLarusData();
      const cacheMap = new Map<string, any>((cache?.items || []).map((it: any) => [String(it.id), it]));
      const results: Array<{ id: number; purchase_date: string | null; expiry_date: string | null }> = [];

      // 批量拉取所有合同日期，按 contractId 建索引
      const contractDateMap = await fetchLarusContractList(cfg.cookie).catch(() => new Map<number, { purchase_date: string | null; expiry_date: string | null }>());

      for (const routeId of routeIds) {
        const cached = cacheMap.get(String(routeId));
        try {
          const contractId: number = cached?.contract_id ?? 0;
          const contractDates = contractDateMap.get(contractId) ?? { purchase_date: null, expiry_date: null };
          const purchase_date = contractDates.purchase_date ?? cached?.purchase_date ?? null;
          const expiry_date = contractDates.expiry_date ?? cached?.expiry_date ?? null;
          const updated = { ...(cached || { id: routeId }), purchase_date, expiry_date };
          cacheMap.set(String(routeId), updated);
          results.push({ id: routeId, purchase_date, expiry_date });
        } catch (e: any) {
          results.push({ id: routeId, purchase_date: cached?.purchase_date ?? null, expiry_date: cached?.expiry_date ?? null });
        }
      }

      if (cache?.items) {
        cache.items = cache.items.map((it: any) => cacheMap.get(String(it.id)) ?? it);
        saveLarusData(cache);
      }

      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, results }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── 将 Larus LOA 推送到 CDS（从 Larus 下载后 multipart/form-data 上传到 CDS Flask）──
  server.middlewares.use('/api/larus/loa-to-cds', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    let body = '';
    req.on('data', (c: any) => { body += c; });
    await new Promise<void>(r => req.on('end', r));
    let params: any = {};
    try { params = JSON.parse(body); } catch { /* ignore */ }
    const { loa_path, cidr, asn } = params;
    if (!loa_path || !cidr) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: '缺少 loa_path 或 cidr 参数' }));
      return;
    }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Larus Cookie 未配置' })); return; }
    try {
      const dl = await downloadLarusLoa(loa_path, cfg.cookie);
      if (!dl) { res.statusCode = 502; res.end(JSON.stringify({ success: false, message: '从 Larus 下载 LOA 失败' })); return; }
      const up = await uploadLoaToCds(dl.buffer, dl.fileName, cidr, asn || '');
      if (!up.ok) { res.statusCode = 502; res.end(JSON.stringify({ success: false, message: `CDS 上传失败: ${up.message}` })); return; }
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, message: 'LOA 已保存至本地并同步至首都在线宣告系统' }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── 按 CIDR 自动查找 Larus LOA 并保存到 CDS（供批量宣告页面调用）────────
  server.middlewares.use('/api/loa/fetch-larus', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ ok: false, error: '仅支持 POST' })); return; }
    let body = '';
    req.on('data', (c: any) => { body += c; });
    await new Promise<void>(r => req.on('end', r));
    let params: any = {};
    try { params = JSON.parse(body); } catch { /* ignore */ }
    const cidr = (params.cidr || '').trim();
    const asn = (params.asn || '').trim();
    if (!cidr) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: '请提供 cidr' })); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: 'Larus Cookie 未配置' })); return; }
    const cache = loadLarusData();
    if (!cache?.items?.length) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: 'Larus 缓存为空，请先刷新 Larus 数据' })); return; }

    const cidrLower = cidr.toLowerCase();
    let loaPath = '';
    let matchedAsn = asn;
    for (const item of cache.items) {
      if ((item.ip_cidr || '').trim().toLowerCase() !== cidrLower) continue;
      const allocs: any[] = Array.isArray(item.allocations) ? item.allocations : [];
      if (allocs.length) {
        const match = asn ? allocs.find((a: any) => String(a.asn) === asn && a.loa_path) : allocs.find((a: any) => a.loa_path);
        if (match) { loaPath = match.loa_path; matchedAsn = String(match.asn ?? ''); }
      } else if (item.loa_path) {
        loaPath = item.loa_path;
        if (!matchedAsn && item.asn) matchedAsn = String(item.asn);
      }
      break;
    }
    if (!loaPath) { res.statusCode = 404; res.end(JSON.stringify({ ok: false, error: `Larus 缓存中未找到 ${cidr} 的 LOA` })); return; }

    try {
      const dl = await downloadLarusLoa(loaPath, cfg.cookie);
      if (!dl) { res.statusCode = 502; res.end(JSON.stringify({ ok: false, error: '从 Larus 下载 LOA 失败' })); return; }
      const up = await uploadLoaToCds(dl.buffer, dl.fileName, cidr, matchedAsn);
      if (!up.ok) { res.statusCode = 502; res.end(JSON.stringify({ ok: false, error: `CDS 上传失败: ${up.message}` })); return; }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true, source: 'larus', saved: true }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  // ─── 批量同步 Larus 全部 LOA 到首都在线 ──────────────────────────────────
  server.middlewares.use('/api/larus/sync-loa', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    const larusCfg = loadLarusConfig();
    if (!larusCfg) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: 'Larus Cookie 未配置' }));
      return;
    }
    try {
      await refreshLarusCacheFromRemote(larusCfg);
      const result = await syncAllLarusLoaToCds();
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── 批量同步 IPXO 全部 LOA 到首都在线 ──────────────────────────────────
  server.middlewares.use('/api/ipxo/sync-loa', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: '仅支持 POST' })); return; }
    if (!loadIpxoConfig()) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: 'IPXO 未配置' }));
      return;
    }
    try {
      const result = await syncAllIpxoLoaToCds();
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, ...result }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus IP段统计 ─────────────────────────────────────────────
  server.middlewares.use('/api/larus/stats', (_req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    try {
      const raw = loadLarusData() ?? {};
      // larus-data.json 结构：{ cachedAt, items: [...] }
      const cacheItems: any[] = Array.isArray(raw) ? raw : (raw.items || []);
      const totalSegments = cacheItems.length;
      const totalIps = cacheItems.reduce((s: number, it: any) => s + (it.total_ips || 0), 0);
      const announced = cacheItems.filter((it: any) => it.route_status === 2).length;
      const notAnnounced = totalSegments - announced;
      const activeSegments = cacheItems.filter((it: any) => it.status === 3).length;
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, totalSegments, totalIps, announced, notAnnounced, activeSegments }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus ASN 设置 ──────────────────────────────────────────────
  server.middlewares.use('/api/larus/asn-set', async (req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end('{}'); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = await new Promise<any>((resolve, reject) => {
        let data = '';
        req.on('data', (chunk: any) => { data += chunk; });
        req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('JSON 解析失败')); } });
      });
      const { route_id, asn } = body;
      if (!route_id || !asn) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 route_id 或 asn' })); return; }
      const contact = cfg.loa_contact || {};

      // 取表单页：拿 _token 与国家名称→代码映射（每次请求 token 会变）
      const pageUrl = `/ipv4/lease-in/create-route-object/${route_id}`;
      const { body: pageBody, updatedCookie: pageCookie } = await larusRequest(pageUrl, cfg.cookie);
      // 取表单页可能轮换会话 Cookie，必须落盘后再提交，否则随后的写操作
      // 会拿着旧会话的 token 去请求新会话，Larus 直接回 419。
      if (pageCookie) {
        cfg.cookie = pageCookie;
        saveLarusConfig({ ...cfg, cookie: pageCookie });
      }
      const pageHtml: string = pageBody?._html || '';
      if (!pageHtml) throw new Error('无法获取 Larus 表单页（Cookie 可能已过期）');
      const tokenMatch = pageHtml.match(/name="_token"\s+value="([^"]+)"/);
      if (!tokenMatch) throw new Error('未找到 CSRF token，Larus 页面结构可能已变更');
      const token = tokenMatch[1];
      // 表单页注入的账户注册公司名。Larus 会与我们提交的 authorizer 做严格字符串比较，
      // 不一致即要求上传营业执照（RIR 政策），故一律以页面值为准，忽略配置里的手填值。
      const authorizerMatch = pageHtml.match(/var\s+authorizer\s*=\s*"([^"]*)"/);
      const accountCompany = authorizerMatch ? authorizerMatch[1] : '';
      const authorizerValue = accountCompany || contact.company || '';
      const countryMap: Record<string, string> = {};
      const selMatch = pageHtml.match(/<select[^>]*name="data_center_country"[^>]*>([\s\S]*?)<\/select>/);
      if (selMatch) {
        for (const m of selMatch[1].matchAll(/<option[^>]*value="([^"]*)"[^>]*>([^<]*)<\/option>/g)) {
          // 选项文本含 HTML 实体（如「Côte d&#039;Ivoire」），解码后再作为表单值回传
          const text = m[2].trim()
            .replace(/&#0?39;|&apos;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&');
          countryMap[text] = m[1];
        }
      }
      if (!Object.keys(countryMap).length) throw new Error('未解析到国家下拉列表，Larus 页面结构可能已变更');

      // 取该 route 现有分配的地区信息：新增 route 必须与已有记录的地区一致
      const { body: allocBody } = await larusRequest(`/ipv4/lease-in/allocation/${route_id}`, cfg.cookie);
      const alloc = (allocBody?.data?.lists || [])[0] || {};
      const cidr: string = alloc.ip_cidr || body.ip_cidr || '';
      if (!cidr) throw new Error('未能获取该 IP 段 CIDR');
      const prefix = cidr.includes('/') ? cidr.split('/')[1] : '24';

      // 国家：首次设置 ASN 时该段还没有任何分配记录，取不到 country，
      // 此时回退到 LOA 联系信息所在国家（它的 country_code 就是 Larus 的选项值）。
      const codeSet = new Set(Object.values(countryMap));
      const nameList = Object.keys(countryMap);
      const resolveByCode = (code: string) => (code && codeSet.has(code) ? code : '');
      // 选项文本可能带后缀（如 HK 的选项是「Hong Kong China」，而联系信息里只写「Hong Kong」），
      // 故按匹配强度分级：完全相同 > 选项以名称开头 > 名称以选项开头，同级取选项名最短的一条。
      // 不做「任意包含」：下拉里没有独立的大陆选项，宽松匹配会把「China」静默选成「Taiwan, China」，
      // 这种情况宁可报错让人工确认，也不要提交一个错误的地区。
      const resolveByName = (name: string) => {
        const n = (name || '').trim().toLowerCase();
        if (!n) return { code: '', text: '' };
        const rank = (k: string) => {
          const kk = k.toLowerCase();
          if (kk === n) return 0;
          if (kk.startsWith(n)) return 1;
          if (n.startsWith(kk)) return 2;
          return 9;
        };
        const hit = nameList
          .map(k => ({ k, r: rank(k) }))
          .filter(x => x.r < 9)
          .sort((a, b) => a.r - b.r || a.k.length - b.k.length)[0];
        return hit ? { code: countryMap[hit.k], text: hit.k } : { code: '', text: '' };
      };

      let countryCode = '';
      let countryText = '';
      if (alloc.country) {
        // 已有分配：必须与既有记录一致，不做跨国家回退
        const byName = resolveByName(alloc.country);
        countryCode = byName.code || resolveByCode(alloc.country);
        countryText = byName.text || alloc.country;
      }
      if (!countryCode) {
        // 首次设置 ASN：回退到 LOA 联系信息的国家（country_code 即 Larus 选项值，优先直查）
        const byName = resolveByName(contact.country_name);
        countryCode = resolveByCode(contact.country_code) || byName.code;
        countryText = byName.text || contact.country_name || '';
      }
      if (!countryCode) {
        throw new Error(`无法确定该 IP 段的数据中心国家（分配记录与 LOA 联系信息均未提供有效地区，联系信息为「${contact.country_name || contact.country_code || '空'}」）`);
      }

      // 城市必须来自 Larus 的城市列表。虽只读取数据，但它挂在 web 中间件组下，
      // 与其他写操作一样要校验 CSRF——漏传头就是 419。
      const cityList = await larusRequest('/ipv4/api/country/city', cfg.cookie, {
        method: 'POST',
        formEncoded: true,
        csrfToken: token,
        body: { country: countryCode },
      });
      const cities: string[] = (cityList.body?.citys || []).map((c: any) => c.city);
      if (!cities.length) throw new Error(`无法获取国家「${countryText}」的城市列表（${countryCode}）`);
      // 优先级：已有分配的城市（保持与既有记录一致）> LOA 联系信息配置的城市 > 国家名（如 HK 的国家名恰为「Hong Kong」）
      const cityCandidates = [alloc.data_center_name, contact.city, contact.country_name, countryText];
      const city = cityCandidates.find(c => c && cities.includes(c)) || cities[0];
      if (alloc.data_center_name && !cities.includes(alloc.data_center_name)) {
        console.warn(`[Larus] 分配记录中的城市「${alloc.data_center_name}」不在 ${countryCode} 城市列表中，改用「${city}」`);
      }

      const formBody: Record<string, string> = {
        _token: token,
        ip_prefix: prefix,
        ip_cidr: cidr,
        asn: String(asn),
        data_center_country: countryCode,
        data_center_city: city,
        data_center_name: city,
        data_center_address: contact.address || '',
        authorizer: authorizerValue,
        abuse_contact: contact.name || '',
        abuse_mobile: contact.phone || '',
        abuse_email: contact.email || '',
        abuse_address: contact.address || '',
      };
      // 提交时同时带上表单 _token 与 X-CSRF-TOKEN 头。
      // Laravel 在请求头存在时优先校验请求头，缺头就会 419 CSRF token mismatch，
      // 这正是此前「取消能通、设置报 419」的原因——route/delete 带了头，这里没带。
      const { body: apiBody, updatedCookie } = await larusRequest(pageUrl, cfg.cookie, {
        method: 'POST',
        formEncoded: true,
        csrfToken: token,
        body: formBody,
      });
      if (updatedCookie) saveLarusConfig({ ...cfg, cookie: updatedCookie });
      if (!apiBody?.status) {
        const msg: string = apiBody?.msg || apiBody?.message || '';
        // 营业执照要求：Larus 认为提交的公司名与 Whois 登记不一致。附上我们提交的值便于对照。
        if (/business registration/i.test(msg)) {
          throw new Error(`${msg}（已提交的公司名：「${authorizerValue}」，须与 Larus 账户注册公司名完全一致，包括标点）`);
        }
        throw new Error(msg || JSON.stringify(apiBody));
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true, data: apiBody.data }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus ASN 取消 ──────────────────────────────────────────────
  server.middlewares.use('/api/larus/asn-cancel', async (req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end('{}'); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = await new Promise<any>((resolve, reject) => {
        let data = '';
        req.on('data', (chunk: any) => { data += chunk; });
        req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('JSON 解析失败')); } });
      });
      const { alloc_id } = body;
      if (!alloc_id) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 alloc_id' })); return; }
      // Larus 的删除路由是 POST /ipv4/lease-in/route/delete（表单传 id），
      // 不存在 DELETE /ipv4/lease-in/allocation/{id}。
      const csrfToken = await fetchLarusCsrfToken(cfg.cookie);
      const { body: apiBody, updatedCookie } = await larusRequest('/ipv4/lease-in/route/delete', cfg.cookie, {
        method: 'POST',
        formEncoded: true,
        csrfToken,
        body: { id: String(alloc_id) },
      });
      if (updatedCookie) saveLarusConfig({ ...cfg, cookie: updatedCookie });
      if (!apiBody?.status) throw new Error(apiBody?.msg || apiBody?.message || 'Larus API 返回失败');
      res.statusCode = 200;
      res.end(JSON.stringify({ success: true }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus 按 route_id 取消所有 ASN 分配 ────────────────────────
  server.middlewares.use('/api/larus/asn-cancel-by-route', async (req: any, res: any, _next: any) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end('{}'); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: 'Cookie 未配置' })); return; }
    try {
      const body = await new Promise<any>((resolve, reject) => {
        let data = '';
        req.on('data', (chunk: any) => { data += chunk; });
        req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('JSON 解析失败')); } });
      });
      const { route_id } = body;
      if (!route_id) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 route_id' })); return; }
      const { body: detailBody, updatedCookie } = await larusRequest(`/ipv4/lease-in/allocation/${route_id}`, cfg.cookie);
      if (updatedCookie) saveLarusConfig({ ...cfg, cookie: updatedCookie });
      const lists: any[] = detailBody?.data?.lists || [];
      if (!lists.length) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, cancelled: 0, total: 0 }));
        return;
      }
      let cancelled = 0;
      const errors: string[] = [];
      const csrfToken = await fetchLarusCsrfToken(cfg.cookie);
      for (const alloc of lists) {
        try {
          const { body: cancelBody } = await larusRequest('/ipv4/lease-in/route/delete', cfg.cookie, {
            method: 'POST',
            formEncoded: true,
            csrfToken,
            body: { id: String(alloc.id) },
          });
          if (!cancelBody?.status) throw new Error(cancelBody?.msg || cancelBody?.message || '取消失败');
          cancelled++;
        } catch (e: any) {
          errors.push(`alloc_id=${alloc.id}: ${e.message}`);
        }
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ success: errors.length === 0, cancelled, total: lists.length, errors }));
    } catch (e: any) {
      res.statusCode = 502;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Larus LOA 代理下载 ──────────────────────────────────────────
  server.middlewares.use('/api/larus/loa', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    const qs = new URLSearchParams((req.url || '').split('?')[1] || '');
    const loaPath = qs.get('path');
    if (!loaPath) { res.statusCode = 400; res.end('缺少 path 参数'); return; }
    const cfg = loadLarusConfig();
    if (!cfg) { res.statusCode = 400; res.end('Cookie 未配置'); return; }
    try {
      const upstream = await fetch(`https://erp.larus.net${loaPath}`, {
        headers: { Cookie: cfg.cookie, Referer: 'https://erp.larus.net/ipv4/manage-leased-ips', 'User-Agent': 'Mozilla/5.0' },
      });
      if (!upstream.ok) { res.statusCode = upstream.status; res.end(`上游返回 ${upstream.status}`); return; }
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
      res.setHeader('Content-Disposition', upstream.headers.get('content-disposition') || 'attachment; filename="loa.pdf"');
      res.statusCode = 200;
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e: any) { res.statusCode = 502; res.end(e.message); }
  });

  // ─── Dulvora 下架日期同步 API ─────────────────────────────────────
  server.middlewares.use('/api/dulvora/sync-archived', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      if (req.method === 'GET') {
        // 预览模式
        const cfg = loadDulvoraConfig();
        if (!cfg || !cfg.enabled) {
          res.end(JSON.stringify({ success: false, message: 'Dulvora API 未配置或未启用' }));
          return;
        }
        const headers = { 'X-API-Key': cfg.apiKey };
        const [archivedResp, activeResp] = await Promise.all([
          fetch(`${cfg.baseUrl}/ip-segments?status=archived`, { headers }),
          fetch(`${cfg.baseUrl}/ip-segments?status=active`, { headers }),
        ]);
        if (!archivedResp.ok) throw new Error(`API archived ${archivedResp.status}: ${archivedResp.statusText}`);
        if (!activeResp.ok) throw new Error(`API active ${activeResp.status}: ${activeResp.statusText}`);
        const archivedItems: any[] = (await archivedResp.json())?.data || [];
        const activeItems: any[] = (await activeResp.json())?.data || [];

        let localData: any = { ipSegments: [] };
        if (fs.existsSync(dataFilePath)) {
          localData = JSON.parse(fs.readFileSync(dataFilePath, 'utf-8'));
        }
        const localSegments: any[] = localData.ipSegments || [];

        const localBySegment = new Map<string, any>();
        for (const s of localSegments) {
          if (s.segment) localBySegment.set(s.segment.trim().toLowerCase(), s);
        }
        const archivedBySegment = new Map<string, any>();
        for (const item of archivedItems) {
          if (item.cidr) archivedBySegment.set(item.cidr.trim().toLowerCase(), item);
        }
        const activeBySegment = new Map<string, any>();
        for (const item of activeItems) {
          if (item.cidr) activeBySegment.set(item.cidr.trim().toLowerCase(), item);
        }

        let toUpdate = 0;
        let toMultiPurchase = 0;
        let toFieldSync = 0;
        const details: string[] = [];
        const fieldDetails: string[] = [];
        for (const seg of localSegments) {
          const cidr = (seg.segment || '').trim().toLowerCase();
          // 下架日期预览
          const archivedItem = archivedBySegment.get(cidr);
          if (archivedItem?.archivedAt && archivedItem.archivedAt !== seg.cancellationDate) {
            toUpdate++;
            const oldCancel = (seg.cancellationDate || '').trim();
            if (oldCancel) {
              const gapDays = (new Date(archivedItem.archivedAt).getTime() - new Date(oldCancel).getTime()) / (24 * 60 * 60 * 1000);
              if (gapDays > 30) toMultiPurchase++;
            }
            if (details.length < 20) {
              details.push(`${seg.segment}: ${seg.cancellationDate || '(空)'} → ${archivedItem.archivedAt}`);
            }
          }
          // archived 段供应商/项目组预览
          if (archivedItem) {
            const changes: string[] = [];
            const rawArchSup = Array.isArray(seg.supplier) ? seg.supplier[0] : seg.supplier;
            if (!(rawArchSup || '').trim() && archivedItem.provider) {
              changes.push(`供应商→${DULVORA_PROVIDER_MAP[archivedItem.provider] || archivedItem.provider}`);
            }
            const archGroups: string[] = seg.projectGroups || [];
            const archGroup = archivedItem.group || '';
            if (archGroups.length === 0 && !DULVORA_SKIP_GROUPS.has(archGroup) && DULVORA_GROUP_MAP[archGroup]) {
              changes.push(`项目组→${DULVORA_GROUP_MAP[archGroup]}`);
            }
            if (changes.length > 0) {
              toFieldSync++;
              if (fieldDetails.length < 20) fieldDetails.push(`${seg.segment}: ${changes.join(', ')}`);
            }
          }
          // active 段字段同步预览
          const activeItem = activeBySegment.get(cidr);
          if (!activeItem) continue;
          const group = activeItem.group || '';
          if (DULVORA_SKIP_GROUPS.has(group)) continue;
          const idc = activeItem.idc || '';
          if (DULVORA_SKIP_IDC.has(idc)) continue;
          const changes: string[] = [];
          const rawSup = Array.isArray(seg.supplier) ? seg.supplier[0] : seg.supplier;
          if (!(rawSup || '').trim() && activeItem.provider) {
            changes.push(`供应商→${DULVORA_PROVIDER_MAP[activeItem.provider] || activeItem.provider}`);
          }
          const curGroups: string[] = seg.projectGroups || [];
          if (curGroups.length === 0 && DULVORA_GROUP_MAP[group]) {
            changes.push(`项目组→${DULVORA_GROUP_MAP[group]}`);
          }
          const curArea = (seg.usageArea || '').trim();
          if ((!curArea || curArea === '未使用') && idc) {
            changes.push(`地区→${DULVORA_IDC_MAP[idc] || idc}`);
          }
          const curAsn = (seg.asn || '').trim();
          if (!curAsn && activeItem.asn) {
            const normalized = normalizeAsnDigits(activeItem.asn);
            if (normalized) changes.push(`ASN→${normalized}`);
          }
          if (changes.length > 0) {
            toFieldSync++;
            if (fieldDetails.length < 20) {
              fieldDetails.push(`${seg.segment}: ${changes.join(', ')}`);
            }
          }
        }

        // 新增段预览：Dulvora 有但本地没有的
        const addDetails: string[] = [];
        const allDulvoraItems = [
          ...archivedItems.map(it => ({ ...it, _source: 'archived' })),
          ...activeItems.map(it => ({ ...it, _source: 'active' })),
        ];
        const seenCidrs = new Set<string>();
        for (const item of allDulvoraItems) {
          const cidr = (item.cidr || '').trim();
          if (!cidr) continue;
          const key = cidr.toLowerCase();
          if (localBySegment.has(key) || seenCidrs.has(key)) continue;
          seenCidrs.add(key);
          const provider = DULVORA_PROVIDER_MAP[item.provider] || item.provider || '';
          const groupLabel = DULVORA_GROUP_MAP[item.group] || item.group || '';
          if (addDetails.length < 30) {
            addDetails.push(`${cidr} [${provider}] ${groupLabel} (${item._source === 'archived' ? '已取消' : '活跃'})`);
          }
        }

        res.end(JSON.stringify({
          success: true, preview: true,
          toUpdate, toMultiPurchase, toFieldSync,
          toAdd: seenCidrs.size,
          apiTotal: archivedItems.length, activeTotal: activeItems.length,
          details, fieldDetails, addDetails,
        }));
      } else if (req.method === 'POST') {
        const result = await autoSyncArchivedDates();
        res.end(JSON.stringify({ success: true, ...result }));
      } else {
        res.statusCode = 405;
        res.end(JSON.stringify({ success: false, message: 'Method not allowed' }));
      }
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  server.middlewares.use('/api/dulvora/config', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    try {
      if (req.method === 'GET') {
        const cfg = loadDulvoraConfig();
        if (!cfg) {
          res.end(JSON.stringify({ success: true, data: null }));
          return;
        }
        res.end(JSON.stringify({ success: true, data: { ...cfg, apiKey: cfg.apiKey.slice(0, 8) + '***' } }));
      } else if (req.method === 'POST') {
        let body = '';
        req.on('data', (c: any) => { body += c; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (!data.apiKey || !data.baseUrl) {
              res.statusCode = 400;
              res.end(JSON.stringify({ success: false, message: '缺少 apiKey 或 baseUrl' }));
              return;
            }
            saveDulvoraConfig({ apiKey: data.apiKey, baseUrl: data.baseUrl, enabled: data.enabled !== false });
            res.end(JSON.stringify({ success: true }));
          } catch (e: any) {
            res.statusCode = 400;
            res.end(JSON.stringify({ success: false, message: e.message }));
          }
        });
      } else {
        res.statusCode = 405;
        res.end(JSON.stringify({ success: false, message: 'Method not allowed' }));
      }
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── Gmail Filter Setup API ───────────────────────────────────────
  const gmailFilterConfigPath = path.resolve(__dirname, 'gmail-filter-config.json');
  const gmailFilterCredentialsPath = path.resolve(__dirname, 'gmail-filter-credentials.json');
  const gmailFilterTokensDir = path.resolve(__dirname, 'gmail-filter-tokens');

  function loadGmailFilterConfig(): any {
    try { return JSON.parse(fs.readFileSync(gmailFilterConfigPath, 'utf-8')); } catch { return null; }
  }
  function saveGmailFilterConfig(cfg: any) {
    fs.writeFileSync(gmailFilterConfigPath, JSON.stringify(cfg, null, 2), 'utf-8');
  }

  // Helper: read POST body
  function readReqBody(req: any): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (c: any) => { body += c; });
      req.on('end', () => resolve(body));
      req.on('error', reject);
    });
  }

  // GET/POST config
  server.middlewares.use('/api/gmail-filter/config', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    const session = getTokenSession(req);
    if (!session) { res.statusCode = 401; res.end(JSON.stringify({ success: false, message: '未登录' })); return; }
    try {
      if (req.method === 'GET') {
        const cfg = loadGmailFilterConfig() || { forward_to: '', accounts: [], filter_rules: [] };
        cfg.credentials_set = fs.existsSync(gmailFilterCredentialsPath);
        res.end(JSON.stringify({ success: true, config: cfg }));
      } else if (req.method === 'POST') {
        const body = JSON.parse(await readReqBody(req));
        const cfg = {
          forward_to: body.forward_to || '',
          accounts: body.accounts || [],
          filter_rules: body.filter_rules || [],
        };
        saveGmailFilterConfig(cfg);
        res.end(JSON.stringify({ success: true }));
      } else {
        res.statusCode = 405;
        res.end(JSON.stringify({ success: false, message: 'Method not allowed' }));
      }
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // POST credentials
  server.middlewares.use('/api/gmail-filter/credentials', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method not allowed' })); return; }
    const session = getTokenSession(req);
    if (!session) { res.statusCode = 401; res.end(JSON.stringify({ success: false, message: '未登录' })); return; }
    try {
      const body = JSON.parse(await readReqBody(req));
      const creds = JSON.parse(body.credentials); // validate JSON
      fs.writeFileSync(gmailFilterCredentialsPath, JSON.stringify(creds, null, 2), 'utf-8');
      res.end(JSON.stringify({ success: true }));
    } catch (e: any) {
      res.statusCode = 400;
      res.end(JSON.stringify({ success: false, message: '无效的凭证文件: ' + e.message }));
    }
  });

  // GET account statuses
  server.middlewares.use('/api/gmail-filter/status', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    const session = getTokenSession(req);
    if (!session) { res.statusCode = 401; res.end(JSON.stringify({ success: false, message: '未登录' })); return; }
    try {
      const cfg = loadGmailFilterConfig();
      if (!cfg) { res.end(JSON.stringify({ success: true, statuses: [] })); return; }
      if (!fs.existsSync(gmailFilterTokensDir)) { fs.mkdirSync(gmailFilterTokensDir, { recursive: true }); }
      const statuses = (cfg.accounts || []).map((account: string) => {
        const tokenFile = path.join(gmailFilterTokensDir, `${account}.json`);
        const authed = fs.existsSync(tokenFile);
        return { account, authed, forwarding_verified: false, filters_count: 0 };
      });
      res.end(JSON.stringify({ success: true, statuses }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // POST auth-url — generate Google OAuth URL for an account
  server.middlewares.use('/api/gmail-filter/auth-url', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method not allowed' })); return; }
    const session = getTokenSession(req);
    if (!session) { res.statusCode = 401; res.end(JSON.stringify({ success: false, message: '未登录' })); return; }
    try {
      if (!fs.existsSync(gmailFilterCredentialsPath)) {
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, message: '请先上传 OAuth 凭证' }));
        return;
      }
      const body = JSON.parse(await readReqBody(req));
      const account = body.account;
      if (!account) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '缺少 account' })); return; }

      const credFile = JSON.parse(fs.readFileSync(gmailFilterCredentialsPath, 'utf-8'));
      const credData = credFile.web || credFile.installed;
      if (!credData) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '凭证格式不正确' })); return; }

      const redirectUri = credData.redirect_uris?.[0] || `${req.headers['origin'] || ('http://' + req.headers['host'])}/api/gmail-filter/oauth-callback`;
      const scopes = [
        'https://www.googleapis.com/auth/gmail.settings.basic',
        'https://www.googleapis.com/auth/gmail.settings.sharing',
      ];
      const params = new URLSearchParams({
        client_id: credData.client_id,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: scopes.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        login_hint: account,
        state: account,
      });
      const url = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
      res.end(JSON.stringify({ success: true, url }));
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // GET oauth-callback — handle Google OAuth redirect
  server.middlewares.use('/api/gmail-filter/oauth-callback', async (req: any, res: any, _next: any) => {
    if (req.method !== 'GET') { res.statusCode = 405; res.end('Method not allowed'); return; }
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      const code = url.searchParams.get('code');
      const account = url.searchParams.get('state') || 'unknown';
      const error = url.searchParams.get('error');

      if (error) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<html><body><h2>授权失败</h2><p>${error}</p><script>setTimeout(()=>window.close(),3000)</script></body></html>`);
        return;
      }
      if (!code) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end('<html><body><h2>缺少授权码</h2><script>setTimeout(()=>window.close(),3000)</script></body></html>');
        return;
      }

      const credFile = JSON.parse(fs.readFileSync(gmailFilterCredentialsPath, 'utf-8'));
      const credData = credFile.web || credFile.installed;
      const redirectUri = credData.redirect_uris?.[0] || `${url.protocol}//${url.host}/api/gmail-filter/oauth-callback`;

      // Exchange code for tokens
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: credData.client_id,
          client_secret: credData.client_secret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });
      const tokenData = await tokenRes.json();
      if (tokenData.error) {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(`<html><body><h2>Token 交换失败</h2><p>${tokenData.error_description || tokenData.error}</p><script>setTimeout(()=>window.close(),5000)</script></body></html>`);
        return;
      }

      // Save token
      if (!fs.existsSync(gmailFilterTokensDir)) fs.mkdirSync(gmailFilterTokensDir, { recursive: true });
      fs.writeFileSync(
        path.join(gmailFilterTokensDir, `${account}.json`),
        JSON.stringify({
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token,
          token_type: tokenData.token_type,
          expiry_date: Date.now() + (tokenData.expires_in || 3600) * 1000,
          client_id: credData.client_id,
          client_secret: credData.client_secret,
        }, null, 2),
        'utf-8'
      );

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<html><body style="font-family:sans-serif;text-align:center;padding-top:60px"><h2 style="color:#52c41a">✓ ${account} 授权成功</h2><p>此窗口将自动关闭…</p><script>setTimeout(()=>window.close(),2000)</script></body></html>`);
    } catch (e: any) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<html><body><h2>授权出错</h2><p>${e.message}</p></body></html>`);
    }
  });

  // Helper: refresh access token
  async function refreshGmailToken(tokenData: any): Promise<string> {
    if (tokenData.expiry_date && Date.now() < tokenData.expiry_date - 60000) {
      return tokenData.access_token;
    }
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: tokenData.client_id,
        client_secret: tokenData.client_secret,
        refresh_token: tokenData.refresh_token,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const data = await res.json();
    if (data.error) throw new Error(`Token 刷新失败: ${data.error_description || data.error}`);
    tokenData.access_token = data.access_token;
    tokenData.expiry_date = Date.now() + (data.expires_in || 3600) * 1000;
    return data.access_token;
  }

  // Helper: Gmail API request
  async function gmailApi(accessToken: string, endpoint: string, method = 'GET', body?: any) {
    const opts: any = {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me${endpoint}`, opts);
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Gmail API ${res.status}: ${errText.slice(0, 300)}`);
    }
    return res.json();
  }

  // Deploy filters to one account
  async function deployFiltersToAccount(account: string, cfg: any): Promise<any> {
    const tokenFile = path.join(gmailFilterTokensDir, `${account}.json`);
    if (!fs.existsSync(tokenFile)) {
      return { account, status: 'auth_failed', filters: [], errors: ['未授权，请先完成 OAuth 授权'] };
    }
    const tokenData = JSON.parse(fs.readFileSync(tokenFile, 'utf-8'));
    let accessToken: string;
    try {
      accessToken = await refreshGmailToken(tokenData);
      // persist refreshed token
      fs.writeFileSync(tokenFile, JSON.stringify(tokenData, null, 2), 'utf-8');
    } catch (e: any) {
      return { account, status: 'auth_failed', filters: [], errors: [e.message] };
    }

    const result: any = { account, status: 'success', filters: [], errors: [] };
    const forwardTo = cfg.forward_to;

    // 1. Ensure forwarding address
    if (forwardTo) {
      try {
        const fwdList = await gmailApi(accessToken, '/settings/forwardingAddresses');
        const existing = (fwdList.forwardingAddresses || []).find((a: any) => a.forwardingEmail === forwardTo);
        if (!existing) {
          await gmailApi(accessToken, '/settings/forwardingAddresses', 'POST', { forwardingEmail: forwardTo });
          result.status = 'forwarding_pending';
          result.errors.push(`已添加转发地址 ${forwardTo}，请到该邮箱确认验证邮件`);
        } else if (existing.verificationStatus !== 'accepted') {
          result.status = 'forwarding_pending';
          result.errors.push(`转发地址 ${forwardTo} 状态: ${existing.verificationStatus}`);
        }
      } catch (e: any) {
        if (!e.message.includes('already exists') && !e.message.includes('duplicate')) {
          result.errors.push(`添加转发地址失败: ${e.message}`);
        }
      }
    }

    // 2. Get existing filters and labels
    let existingFilters: any[] = [];
    try {
      const fl = await gmailApi(accessToken, '/settings/filters');
      existingFilters = fl.filter || [];
    } catch { /* empty */ }

    let existingLabels: any[] = [];
    try {
      const ll = await gmailApi(accessToken, '/labels');
      existingLabels = ll.labels || [];
    } catch { /* empty */ }

    // 3. Create each filter rule
    for (const rule of (cfg.filter_rules || [])) {
      try {
        const criteria: any = {};
        if (rule.criteria?.from) criteria.from = rule.criteria.from;
        if (rule.criteria?.subject) criteria.query = `subject:(${rule.criteria.subject})`;
        if (rule.criteria?.has_words) criteria.query = (criteria.query ? criteria.query + ' ' : '') + rule.criteria.has_words;

        const action: any = {};
        if (rule.actions?.forward && forwardTo && result.status !== 'forwarding_pending') {
          action.forward = forwardTo;
        }
        if (rule.actions?.label) {
          let label = existingLabels.find((l: any) => l.name === rule.actions.label);
          if (!label) {
            try {
              label = await gmailApi(accessToken, '/labels', 'POST', {
                name: rule.actions.label,
                labelListVisibility: 'labelShow',
                messageListVisibility: 'show',
              });
              existingLabels.push(label);
            } catch { /* ignore duplicate */ }
          }
          if (label) action.addLabelIds = [label.id];
        }
        if (rule.actions?.mark_read) action.removeLabelIds = [...(action.removeLabelIds || []), 'UNREAD'];
        if (rule.actions?.archive) action.removeLabelIds = [...(action.removeLabelIds || []), 'INBOX'];
        if (rule.actions?.star) action.addLabelIds = [...(action.addLabelIds || []), 'STARRED'];

        // Check for duplicate
        const dup = existingFilters.find((ef: any) => {
          const ec = ef.criteria || {};
          return (ec.from || '') === (criteria.from || '') && (ec.query || '') === (criteria.query || '');
        });
        if (dup) {
          result.filters.push({ name: rule.name, success: true });
          continue;
        }

        await gmailApi(accessToken, '/settings/filters', 'POST', { criteria, action });
        result.filters.push({ name: rule.name, success: true });
      } catch (e: any) {
        result.filters.push({ name: rule.name, success: false });
        result.errors.push(`${rule.name}: ${e.message}`);
      }
    }

    return result;
  }

  // POST deploy
  server.middlewares.use('/api/gmail-filter/deploy', async (req: any, res: any, _next: any) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'OPTIONS') { res.statusCode = 200; res.end(); return; }
    if (req.method !== 'POST') { res.statusCode = 405; res.end(JSON.stringify({ success: false, message: 'Method not allowed' })); return; }
    const session = getTokenSession(req);
    if (!session) { res.statusCode = 401; res.end(JSON.stringify({ success: false, message: '未登录' })); return; }
    try {
      const cfg = loadGmailFilterConfig();
      if (!cfg) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '未找到配置' })); return; }
      if (!fs.existsSync(gmailFilterCredentialsPath)) { res.statusCode = 400; res.end(JSON.stringify({ success: false, message: '未上传 OAuth 凭证' })); return; }

      let body: any = {};
      try { body = JSON.parse(await readReqBody(req)); } catch { /* empty body OK */ }

      if (body.account) {
        // Single account
        const result = await deployFiltersToAccount(body.account, cfg);
        res.end(JSON.stringify({ success: true, result }));
      } else {
        // All accounts
        const results: any[] = [];
        for (const account of (cfg.accounts || [])) {
          const result = await deployFiltersToAccount(account, cfg);
          results.push(result);
        }
        res.end(JSON.stringify({ success: true, results }));
      }
    } catch (e: any) {
      res.statusCode = 500;
      res.end(JSON.stringify({ success: false, message: e.message }));
    }
  });

  // ─── SPA 回落：未匹配的 HTML 请求一律返回 index.html ─────────────
  // preview 模式下由 Vite 内置处理（自动从 dist/ 提供正确的构建产物）
  if (!isPreview) {
    server.middlewares.use((req: any, res: any, next: any) => {
      if (req.method !== 'GET') { next(); return; }
      const url: string = (req.url || '/').split('?')[0];
      if (
        url.includes('.') ||
        url.startsWith('/api/') ||
        url.startsWith('/cds-proxy/') ||
        url.startsWith('/@') ||
        url.startsWith('/__vite') ||
        url.startsWith('/node_modules/')
      ) { next(); return; }
      const indexPath = path.join(__dirname, 'index.html');
      if (!fs.existsSync(indexPath)) { next(); return; }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(fs.readFileSync(indexPath, 'utf-8'));
    });
  }
}

const dataPersistencePlugin = () => ({
  name: 'data-persistence',
  enforce: 'pre' as const,
    configureServer(server) {
      installDataPersistenceMiddlewares(server);
      setTimeout(() => { startNotifyScheduler(); startBackupScheduler(); startIpxoCacheRefreshScheduler(); startWeeklyReportScheduler(); startPurchaseReportScheduler(); initSyncRemarks(); startLarusKeepAlive(); }, 2000);
    },
    configurePreviewServer(server) {
      installDataPersistenceMiddlewares(server, true);
      setTimeout(() => { startNotifyScheduler(); startBackupScheduler(); startIpxoCacheRefreshScheduler(); startWeeklyReportScheduler(); startPurchaseReportScheduler(); initSyncRemarks(); startLarusKeepAlive(); }, 2000);
    },
});

export default defineConfig({
  plugins: [react(), dataPersistencePlugin()],
  server: {
    port: Number(process.env.VITE_PORT) || 8081,
    host: '0.0.0.0',
    open: false,
    strictPort: true,
    allowedHosts: ['localhost', '127.0.0.1', 'ip-rm.dulvora.xyz'],
    hmr: false,
    watch: null,
  },
  preview: {
    port: Number(process.env.VITE_PORT) || 8081,
    host: '0.0.0.0',
    strictPort: true,
    open: false,
    allowedHosts: ['localhost', '127.0.0.1', 'ip-rm.dulvora.xyz'],
  },
})

