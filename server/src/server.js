require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const authRoutes = require('./routes/auth.routes');
const ticketRoutes = require('./routes/ticket.routes');
const adminRoutes = require('./routes/admin.routes');
const publicRoutes = require('./routes/public.routes');
const rateLimit = require('express-rate-limit');
const ticketQueue = require('./jobs/ticket.queue');
const { errorHandler } = require('./middlewares/error.middleware');
const setupGracefulShutdown = require('./utils/gracefulShutdown');
const logger = require('./utils/logger');

// 啟動前檢查必要環境變數 (缺少 JWT_SECRET 時拒絕啟動，避免以不安全狀態上線)
if (!process.env.JWT_SECRET) {
  logger.error('缺少 JWT_SECRET 環境變數，拒絕啟動');
  process.exit(1);
}

const app = express();
const PORT = process.env.PORT || 5000;

// 部署於 Railway 等反向代理之後，需信任一層 Proxy 才能取得真實用戶端 IP (限流依賴此設定)
app.set('trust proxy', 1);

// CORS 白名單：以逗號分隔多個來源，例如 https://xxx.up.railway.app
const allowedOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

// 1. 全域鏈路追蹤 中介軟體 (自動分配與透傳 X-Request-ID)
app.use((req, res, next) => {
  const requestId = req.headers['x-request-id'] || crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
});

// 2. 全域安全性與傳輸中介軟體
app.use(cors({
  // 正式環境未設定 CORS_ORIGIN 時一律拒絕跨來源請求；開發環境維持全開
  origin: allowedOrigins.length ? allowedOrigins : (process.env.NODE_ENV === 'production' ? false : '*'),
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID'],
}));
app.use(express.json({ limit: '2mb' }));

// 3. 系統健康檢查與指標
app.get('/health', (req, res) => {
  res.json({
    status: 'OK',
    service: 'Campus Computer IT Ticketing System API (High Availability)',
    timestamp: new Date().toISOString(),
    pid: process.pid,
    queueBacklog: ticketQueue.getQueueLength(),
  });
});

// 5. 根目錄與 API 首頁導覽
const apiDirectoryHandler = (req, res) => {
  res.json({
    status: 'OK',
    service: '智慧校園電腦報修系統後端 API (Campus IT Ticketing System)',
    baseUrl: `http://localhost:${PORT}/api`,
    architecture: {
      runtime: 'Node.js + Express + PM2 Cluster',
      database: 'MySQL 8.0 + Prisma ORM (Connection Pool Managed)',
      cacheAndAuth: 'JWT (JTI Blacklist) + In-Memory / Redis Resilient Cache',
      asyncQueue: 'BullMQ / In-Memory Smoothing Queue',
      fileUpload: 'Presigned URL Direct Upload (Zero Express I/O Block)',
      roleControl: 'Strict RBAC (Admin, Agent, User)',
    },
    endpoints: {
      healthCheck: { method: 'GET', url: '/health' },
      auth: {
        login: { method: 'POST', url: '/api/auth/login' },
        register: { method: 'POST', url: '/api/auth/register' },
        profile: { method: 'GET', url: '/api/auth/me', auth: 'Bearer JWT' },
      },
      tickets: {
        list: { method: 'GET', url: '/api/tickets', auth: 'Bearer JWT' },
        create: { method: 'POST', url: '/api/tickets', auth: 'Bearer JWT (USER, ADMIN)' },
        detail: { method: 'GET', url: '/api/tickets/:id', auth: 'Bearer JWT' },
        assignedToMe: { method: 'GET', url: '/api/tickets/assigned/me', auth: 'Bearer JWT (AGENT, ADMIN)' },
        updateStatus: { method: 'PATCH', url: '/api/tickets/:id/status', auth: 'Bearer JWT (AGENT, ADMIN)' },
        assignTicket: { method: 'PATCH', url: '/api/tickets/:id/assign', auth: 'Bearer JWT (ADMIN)' },
        addNote: { method: 'POST', url: '/api/tickets/:id/notes', auth: 'Bearer JWT' },
        adminStats: { method: 'GET', url: '/api/tickets/admin/stats', auth: 'Bearer JWT (ADMIN)' },
      },
      adminOnlyDashboard: {
        accessNote: '此區域僅限角色為 ADMIN 之系統管理員存取',
        analytics: { method: 'GET', url: '/api/admin/analytics', desc: 'MTTR 與妥善率大盤指標' },
        assets: {
          list: { method: 'GET', url: '/api/admin/assets', desc: '全校設備列表' },
          create: { method: 'POST', url: '/api/admin/assets', desc: '新增電腦/資產機台' },
          update: { method: 'PATCH', url: '/api/admin/assets/:id', desc: '更新設備狀態/資訊' },
          delete: { method: 'DELETE', url: '/api/admin/assets/:id', desc: '報廢設備' },
          seed: { method: 'POST', url: '/api/admin/assets/seed', desc: '建立測試示範機台' },
        },
        ticketManagement: {
          listAll: { method: 'GET', url: '/api/admin/tickets', desc: '管理員全維度工單清單' },
          assign: { method: 'PATCH', url: '/api/admin/tickets/:id/assign', desc: '指派/分派維修人員' },
          changeStatus: { method: 'PATCH', url: '/api/admin/tickets/:id/status', desc: '強制變更工單狀態' },
          delete: { method: 'DELETE', url: '/api/admin/tickets/:id', desc: '刪除無效工單' },
        },
        workloadManagement: {
          technicians: { method: 'GET', url: '/api/admin/technicians', desc: '工程師即時在辦工單與負載分析' },
          updateRole: { method: 'PATCH', url: '/api/admin/users/:id/role', desc: '管理員調整使用者權限角色' },
        },
      },
    },
  });
};

app.get('/', apiDirectoryHandler);
app.get('/api', apiDirectoryHandler);

// 6. 核心業務 API 路由註冊
// 限流：取代原 Nginx limit_req，防止暴力登入與惡意洗單
app.use('/api/auth/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { success: false, message: '登入嘗試過於頻繁，請稍後再試' } }));
app.use('/api/public/tickets', rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { success: false, message: '報修提交過於頻繁，請稍後再試' } }));
app.use('/api/public', publicRoutes); // 一般使用者公開路由 (免登入報修與維修查詢)
app.use('/api/auth', authRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/admin', adminRoutes); // 管理員專屬儀表板路由

// 7. 404 攔截處理
app.use((req, res) => {
  res.status(404).json({
    success: false,
    requestId: req.requestId,
    message: `找不到此 API 端點: [${req.method}] ${req.originalUrl}`,
    hint: `請確認路徑是否帶有 /api 前綴，或造訪 http://localhost:${PORT}/ 檢視完整 API 導覽`,
  });
});

// 8. 集中式全域錯誤處理中介軟體
app.use(errorHandler);

// 9. 啟動監聽並註冊優雅停機
const server = app.listen(PORT, () => {
  logger.info(`=================================================`);
  logger.info(`🚀 智慧校園電腦報修系統後端 API 已啟動`);
  logger.info(`📍 監聽端口: http://localhost:${PORT}`);
  logger.info(`🔍 健康檢查: http://localhost:${PORT}/health`);
  logger.info(`👑 管理員專屬 API 路由: http://localhost:${PORT}/api/admin`);
  logger.info(`⚙️  運作模式: ${process.env.NODE_ENV || 'development'}`);
  logger.info(`=================================================`);

  // PM2 集群就緒信號 (若由 PM2 調度)
  if (process.send) {
    process.send('ready');
  }
});

// 掛載 Graceful Shutdown
setupGracefulShutdown(server);
