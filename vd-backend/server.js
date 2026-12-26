// 导入必要的依赖
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { PassThrough, Readable } = require('stream'); // 用于多范围请求合并流 / OSS 读取流
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcrypt');
const crypto = require('crypto'); // 用于生成session token
const http = require('http');
const WebSocket = require('ws'); // WebSocket支持
const rangeParser = require('range-parser'); // 用于范围请求
const Redis = require('ioredis'); // Redis 客户端
const AliOSS = require('ali-oss'); // 阿里云 OSS：视频/封面存储

// ============================================================
// 本地配置加载：从 .env.local 读取敏感配置（该文件不提交 git）
// 若未找到 .env.local 且关键环境变量也未注入，则提示用户配置并退出
// ============================================================
const ENV_LOCAL_PATH = path.join(__dirname, '.env.local');
if (fs.existsSync(ENV_LOCAL_PATH)) {
  require('dotenv').config({ path: ENV_LOCAL_PATH });
  console.log('[配置] 已加载 .env.local');
} else {
  // 允许通过部署平台注入环境变量（无需 .env.local）；否则给出明确提示
  const REQUIRED_ENV = ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'ADMIN_SECRET_KEY'];
  const missing = REQUIRED_ENV.filter(k => !process.env[k]);
  if (missing.length > 0) {
    console.error('\n============================================================');
    console.error('  未找到本地配置文件 .env.local，后端无法启动。');
    console.error('  请在 vd-backend 目录下创建 .env.local，并按 .env 示例填写：');
    console.error('    cp .env .env.local    # 然后编辑 .env.local 填入真实值');
    console.error('  缺少的配置项：' + missing.join(', '));
    console.error('  （若由部署平台注入环境变量，请确保以上项均已设置）');
    console.error('============================================================\n');
    process.exit(1);
  }
  console.log('[配置] 未找到 .env.local，使用环境变量中的配置');
}

// ============================================================
// 阿里云 OSS 配置与工具函数（全部集中在本文件，便于部署）
// 等价于 Python 演示：
//   auth = oss2.Auth(access_key_id, access_key_secret)
//   bucket = oss2.Bucket(auth, endpoint, bucket_name)
//   bucket.put_object_from_file("videos/ep01.mp4", "./ep01.mp4")
// ============================================================

const OSS_ACCESS_KEY_ID = process.env.OSS_ACCESS_KEY_ID;
const OSS_ACCESS_KEY_SECRET = process.env.OSS_ACCESS_KEY_SECRET;
const OSS_BUCKET = process.env.OSS_BUCKET || 'wuyazi';
const OSS_ENDPOINT = process.env.OSS_ENDPOINT || 'https://' + OSS_BUCKET + '.oss.aliyuncs.com';

// 自定义域名绑定 Bucket，需要开启 cname
const ossClient = new AliOSS({
  accessKeyId: OSS_ACCESS_KEY_ID,
  accessKeySecret: OSS_ACCESS_KEY_SECRET,
  bucket: OSS_BUCKET,
  endpoint: OSS_ENDPOINT,
  cname: true,
  timeout: '120s'
});

const OSS_BASE_URL = OSS_ENDPOINT.replace(/\/+$/, '');

/** 把数据库里保存的路径/URL 转换为 OSS object key；旧的本地路径返回 null */
function toOssKey(pathOrUrl) {
  if (!pathOrUrl || typeof pathOrUrl !== 'string') return null;

  if (/^https?:\/\//i.test(pathOrUrl)) {
    try {
      const url = new URL(pathOrUrl);
      const base = new URL(OSS_BASE_URL);
      if (url.host !== base.host) return null; // 不是本 bucket 的域名，不处理
      return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    } catch (e) {
      return null;
    }
  }

  const cleaned = pathOrUrl.replace(/^\/+/, '');
  if (cleaned.startsWith('uploads/') || cleaned.includes('/uploads/')) return null;
  return cleaned;
}

/** 生成可直接播放/访问的公网 URL */
function toPublicUrl(key) {
  return `${OSS_BASE_URL}/${String(key).replace(/^\/+/, '')}`;
}

/** 上传本地文件到 OSS，返回公网 URL */
async function ossUploadFile(localPath, key) {
  await ossClient.put(key, localPath);
  return toPublicUrl(key);
}

/**
 * 读取 OSS 对象内容流。
 * 该 Bucket 对带签名的 GET 会返回 302 跳转，因此读取统一走公网 URL（fetch 自动跟随跳转）。
 */
async function ossGetObjectStream(key) {
  const response = await fetch(toPublicUrl(key));
  if (!response.ok || !response.body) {
    throw new Error(`读取 OSS 对象失败: ${response.status} ${key}`);
  }
  return Readable.fromWeb(response.body);
}

/** 下载 OSS 对象到本地文件 */
async function ossDownloadFile(key, localPath) {
  const stream = await ossGetObjectStream(key);
  await new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(localPath);
    stream.on('error', reject);
    writeStream.on('error', reject);
    writeStream.on('finish', resolve);
    stream.pipe(writeStream);
  });
}

/** 删除 OSS 对象（不存在视为成功） */
async function ossDeleteObject(key) {
  try {
    await ossClient.delete(key);
  } catch (err) {
    if (err && (err.status === 404 || err.code === 'NoSuchKey')) return;
    throw err;
  }
}

/** 删除数据库路径对应的 OSS 对象；本地路径自动跳过 */
async function ossDeleteByDbPath(pathOrUrl) {
  const key = toOssKey(pathOrUrl);
  if (!key) return false;
  await ossDeleteObject(key);
  return true;
}

// 保持下方调用方式不变：oss.uploadFile(...) / oss.deleteByDbPath(...)
const oss = {
  store: ossClient,
  bucketName: OSS_BUCKET,
  baseUrl: OSS_BASE_URL,
  toOssKey,
  toPublicUrl,
  uploadFile: ossUploadFile,
  getObjectStream: ossGetObjectStream,
  downloadFile: ossDownloadFile,
  deleteObject: ossDeleteObject,
  deleteByDbPath: ossDeleteByDbPath
};

// ============================================================
// 管理端配置：强密钥 / 本地待审核目录
// 强密钥来自 .env.local 的 ADMIN_SECRET_KEY（不进 git）
// ============================================================

const ADMIN_SECRET_KEY = process.env.ADMIN_SECRET_KEY;

// 待审核文件存放目录：不在 express.static 暴露，只能由带密钥的管理 API 读取
const REVIEW_PENDING_DIR = path.join(__dirname, 'review-pending');
const REVIEW_VIDEO_DIR = path.join(REVIEW_PENDING_DIR, 'videos');
const REVIEW_COVER_DIR = path.join(REVIEW_PENDING_DIR, 'covers');
for (const dir of [REVIEW_PENDING_DIR, REVIEW_VIDEO_DIR, REVIEW_COVER_DIR]) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/** 安全比较密钥，避免时序侧信道 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''));
  const bufB = Buffer.from(String(b || ''));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** 管理端鉴权中间件：要求 X-Admin-Key 请求头与本地强密钥一致 */
function requireAdminKey(req, res, next) {
  if (!ADMIN_SECRET_KEY) {
    return res.status(503).json({ code: 503, msg: '管理密钥未配置' });
  }
  const provided = req.headers['x-admin-key'] || (req.query && req.query.key) || '';
  if (!safeEqual(provided, ADMIN_SECRET_KEY)) {
    return res.status(401).json({ code: 401, msg: '管理密钥无效' });
  }
  next();
}

// 站内通知：审核结果直接写入本站消息中心，不依赖外部邮件服务
const SITE_URL = (process.env.SITE_URL || '').replace(/\/+$/, '');

/**
 * 给用户写一条站内消息。
 * type: review_approved / review_rejected / system
 */
async function addInboxMessage(userId, type, title, content, relatedVideoId = null) {
  try {
    const [result] = await pool.execute(
      'INSERT INTO vd_messages (user_id, type, title, content, related_video_id) VALUES (?, ?, ?, ?, ?)',
      [userId, type, title, content, relatedVideoId]
    );
    const messageId = result.insertId;

    // 通过已有的 WebSocket 连接实时推送给该用户（离线用户下次登录从消息列表读取）
    sendToUser(userId, {
      type: 'NEW_MESSAGE',
      data: {
        id: messageId,
        type,
        title,
        content,
        related_video_id: relatedVideoId,
        created_at: new Date().toISOString()
      }
    });
    // 同步推送最新未读数，前端无需再发 HTTP 请求拉取
    pushUnreadCount(userId);

    return messageId;
  } catch (err) {
    console.error('写入站内消息失败:', err.message);
    return null;
  }
}

// 兜底：Node 24 对未处理的 Promise 拒绝默认直接退出进程，会导致正在处理的请求被硬中断
// （表现为「已传到 OSS、数据库也写了，但响应啥也没返回」）。这里记录但不让进程崩溃。
process.on('unhandledRejection', (reason) => {
  console.error('未处理的 Promise 拒绝:', reason && (reason.stack || reason.message || reason));
});
process.on('uncaughtException', (err) => {
  console.error('未捕获异常:', err && (err.stack || err.message || err));
});

// 审核记录保留天数：已处理（通过/未通过）只展示最近 7 天；未审核记录不受限制
const REVIEW_HISTORY_DAYS = 7;

// 创建Express应用
const app = express();
// 部署平台会注入 PORT，本地默认 3008
const PORT = process.env.PORT || 3008;

// 配置CORS，允许前端从任何域访问并支持凭证
app.use(cors({
  origin: function (origin, callback) {
    // 允许所有来源，包括null（直接从文件系统打开的HTML）
    callback(null, true);
  },
  methods: ['GET', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-Admin-Key', 'Range'],
  exposedHeaders: ['Set-Cookie'],
  credentials: true, // 允许携带凭证
  preflightContinue: false,
  optionsSuccessStatus: 204
}));

// 单独处理OPTIONS请求
app.options('*', cors());

// 配置JSON解析中间件
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Redis 客户端（地址/密码由 .env.local 配置，本地默认无密码）
const redis = new Redis({
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: Number(process.env.REDIS_PORT || 6379),
  ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
  retryStrategy(times) {
    const delay = Math.min(times * 50, 2000);
    return delay;
  },
  maxRetriesPerRequest: 3
});

redis.on('error', (err) => {
  console.error('Redis 连接错误:', err.message);
});

redis.on('connect', () => {
  console.log('Redis 已连接');
});

// 会话过期时间（24小时，秒）
const SESSION_TTL = 24 * 60 * 60;

// 动态视频质量中间件（简化版，只使用单一视频路径）
async function dynamicVideoQualityMiddleware(req, res, next) {
  if (req.path.startsWith('/api/videos/') && !req.path.includes('/danmus') && !req.path.includes('/comments')) {
    try {
      const videoId = req.path.split('/').pop();
      const [videos] = await pool.execute('SELECT video_path FROM vd_videos WHERE id = ? AND status = 1', [videoId]);

      if (videos.length > 0) {
        req.videoPath = videos[0].video_path;
        req.videoFound = true;
        next();
        return;
      }
    } catch (e) {
      next();
    }
  }
  next();
}

// 清理文件函数：删除指定路径的文件
function cleanupFiles(filePaths) {
  filePaths.forEach(filePath => {
    try {
      // 标准化文件路径格式
      let normalizedPath = filePath;
      
      // 处理不同格式的路径
      if (filePath.startsWith('/')) {
        // 如果是绝对路径，尝试直接使用
        normalizedPath = filePath;
      } else if (filePath.includes('uploads/')) {
        // 如果是相对路径，构建完整路径
        normalizedPath = path.join(__dirname, filePath);
      }
      
      // 尝试多种可能的路径格式
      const pathsToTry = [
        normalizedPath,
        normalizedPath.replace(/^uploads\\/, './uploads\\'),
        normalizedPath.replace(/^uploads\//, './uploads/'),
        path.join(__dirname, 'uploads', normalizedPath.replace(/^uploads[\\/]/, ''))
      ];
      
      // 尝试删除任何存在的文件
      let deleted = false;
      for (const pathToTry of pathsToTry) {
        if (fs.existsSync(pathToTry)) {
          fs.unlinkSync(pathToTry);
          console.log(`已删除文件: ${pathToTry}`);
          deleted = true;
          break;
        }
      }
      
      if (!deleted) {
        console.log(`文件不存在或删除失败: ${filePath}`);
      }
    } catch (err) {
      console.error(`删除文件 ${filePath} 时出错:`, err);
    }
  });
}

// 优化的视频流传输中间件
function optimizedVideoStreamingMiddleware(req, res, next) {
  // 只处理GET请求和视频文件
  if (req.method !== 'GET' || !req.path.includes('/uploads/videos/')) {
    return next();
  }

  const filePath = path.join(__dirname, req.path.replace('/uploads/', 'uploads/'));
  
  // 检查文件是否存在
  fs.access(filePath, fs.constants.F_OK, (err) => {
    if (err) {
      return next();
    }
    
    fs.stat(filePath, (err, stats) => {
      if (err) {
        return next();
      }

      // 始终支持范围请求
      res.setHeader('Accept-Ranges', 'bytes');
      // 设置缓存控制头
      res.setHeader('Cache-Control', 'public, max-age=31536000'); // 缓存一年
      
      // 根据文件扩展名设置正确的Content-Type
      const ext = path.extname(filePath).toLowerCase();
      const contentTypeMap = {
        '.mp4': 'video/mp4',
        '.avi': 'video/x-msvideo',
        '.mov': 'video/quicktime',
        '.wmv': 'video/x-ms-wmv',
        '.flv': 'video/x-flv',
        '.webm': 'video/webm'
      };
      
      res.setHeader('Content-Type', contentTypeMap[ext] || 'video/mp4');
      
      // 不设置gzip压缩，因为视频文件本身已经是压缩格式
      
      // 检查范围请求头
      const range = req.headers.range;
      if (!range) {
        // 没有范围请求，返回整个文件
        res.setHeader('Content-Length', stats.size);
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      try {
        // 解析范围，支持合并范围
        const ranges = rangeParser(stats.size, range, { combine: true });
        if (ranges === -1 || ranges.length === 0) {
          res.status(416).set('Content-Range', `bytes */${stats.size}`).end();
          return;
        }

        // 处理单个范围请求
        const { start, end } = ranges[0];
        const chunkSize = end - start + 1;

        // 设置响应头
        res.status(206);
        res.set('Content-Range', `bytes ${start}-${end}/${stats.size}`);
        res.set('Content-Length', chunkSize);

        // 创建高效的文件流，设置较高的缓冲区大小
        const stream = fs.createReadStream(filePath, {
          start,
          end,
          highWaterMark: 64 * 1024 * 1024 // 64MB缓冲区
        });
        
        // 添加错误处理
        stream.on('error', (err) => {
          console.error('视频流错误:', err);
          res.status(500).end();
        });
        
        // 流式传输
        stream.pipe(res);
      } catch (error) {
        console.error('范围请求处理错误:', error);
        // 发生错误时，返回整个文件作为回退
        res.setHeader('Content-Length', stats.size);
        res.status(200); // 重置状态码
        res.removeHeader('Content-Range');
        fs.createReadStream(filePath).pipe(res);
      }
    });
  });
}

// 使用动态视频质量选择中间件
app.use(dynamicVideoQualityMiddleware);

// 使用优化的视频流传输中间件
app.use(optimizedVideoStreamingMiddleware);

// 配置静态文件服务，用于访问上传的视频和封面
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// ============================
// Redis 速率限制工具函数
// ============================

// 创建基于 Redis 的速率限制中间件
// keyPrefix: 键前缀 (如 'rate:login:ip')
// maxAttempts: 窗口内最大请求数
// windowSec: 窗口时间（秒）
function createRateLimiter(keyPrefix, maxAttempts, windowSec) {
  return async (req, res, next) => {
    // 根据前缀类型决定 key 的构成
    let key;
    if (keyPrefix.includes(':user')) {
      // 基于用户 ID 的限流（需要已认证）
      if (!req.userId) return next();
      key = `vd:${keyPrefix}:${req.userId}`;
    } else if (keyPrefix.includes(':account')) {
      // 基于账号的限流（从 body 取 username）
      const account = req.body?.username || 'unknown';
      key = `vd:${keyPrefix}:${account}`;
    } else {
      // 基于 IP 的限流
      key = `vd:${keyPrefix}:${req.ip}`;
    }
    
    try {
      const current = await redis.incr(key);
      if (current === 1) {
        // 第一次访问，设置过期时间
        await redis.expire(key, windowSec);
      }
      
      if (current > maxAttempts) {
        const ttl = await redis.ttl(key);
        return res.status(429).json({
          code: 429,
          msg: `请求过于频繁，请在 ${Math.ceil(ttl / 60)} 分钟后重试`
        });
      }
      
      next();
    } catch (err) {
      console.error('速率限制检查失败:', err.message);
      next(); // Redis 异常时放行，避免阻塞正常请求
    }
  };
}

// 特定接口的速率限制中间件实例
const loginIpLimiter = createRateLimiter('rate:login:ip', 5, 900);      // 登录：每 IP 15 分钟 5 次
const loginAcctLimiter = createRateLimiter('rate:login:account', 5, 900); // 登录：每账号 15 分钟 5 次
const uploadLimiter = createRateLimiter('rate:upload:user', 10, 3600);   // 上传：每用户 1 小时 10 次
const commentLimiter = createRateLimiter('rate:comment:user', 20, 60);   // 评论：每用户 1 分钟 20 次
const danmakuLimiter = createRateLimiter('rate:danmaku:user', 30, 60);   // 弹幕：每用户 1 分钟 30 次
const videoListLimiter = createRateLimiter('rate:videolist:ip', 30, 60); // 视频列表：每 IP 1 分钟 30 次

// 封禁拦截（在限流之前，避免被封禁 IP 继续消耗限流计数）
app.use(banGuardMiddleware);

// 全局限流（基于 IP，15 分钟 100 次）
app.use(async (req, res, next) => {
  try {
    const key = `vd:rate:global:${req.ip}`;
    const current = await redis.incr(key);
    if (current === 1) {
      await redis.expire(key, 900); // 15 分钟
    }
    if (current > 100) {
      const ttl = await redis.ttl(key);
      return res.status(429).json({
        code: 429,
        msg: `请求过于频繁，请在 ${Math.ceil(ttl / 60)} 分钟后重试`
      });
    }
    next();
  } catch (err) {
    next();
  }
});

// 配置文件上传存储
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // 审核期间文件放在私有目录，不通过 /uploads 静态暴露
    const type = file.fieldname === 'video' ? 'videos' : 'covers';
    const uploadPath = type === 'videos' ? REVIEW_VIDEO_DIR : REVIEW_COVER_DIR;
    
    // 确保目录存在
    if (!fs.existsSync(uploadPath)) {
      fs.mkdirSync(uploadPath, { recursive: true });
    }
    
    cb(null, uploadPath);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '_' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueSuffix + ext);
  }
});

// 创建multer实例
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 500 * 1024 * 1024 // 500MB文件大小限制
  }
});

// 数据库连接配置（由 .env.local 提供）
const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  charset: 'utf8mb4_unicode_ci',
  dateStrings: false,
  supportBigNumbers: true,
  bigNumberStrings: false
});



// 初始化数据库表
// 约定：此处一律按「全新表」建表，字段一次写全；
// 已有库的结构升级单独放 migrations/ 下的 SQL 脚本，不在启动时自动 ALTER。
async function initDatabase() {
  try {
    const connection = await pool.getConnection();
    
    // 创建用户表
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(50) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        nickname VARCHAR(50) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // 创建视频表（字段一次写全，全新表建表）
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_videos (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        cover_path VARCHAR(255) NOT NULL,
        video_path VARCHAR(255) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        status TINYINT DEFAULT 1,
        local_video_path VARCHAR(500) NULL,
        local_cover_path VARCHAR(500) NULL,
        reviewed_at TIMESTAMP NULL,
        reviewer VARCHAR(50) NULL,
        review_note VARCHAR(500) NULL,
        like_count INT NOT NULL DEFAULT 0,
        favorite_count INT NOT NULL DEFAULT 0,
        FOREIGN KEY (user_id) REFERENCES vd_users(id) ON DELETE CASCADE
      )
    `);
    // status: 0=待审核, 1=已通过可见, 2=未通过, 3=上传中（后台传 OSS）

    // 互动表：点赞/收藏合一，type 1=点赞 2=收藏
    // 复合主键天然防止重复互动，无需自增 id；每条约 13 字节，是最省的存储方式
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_video_interactions (
        user_id INT NOT NULL,
        video_id INT NOT NULL,
        type TINYINT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, video_id, type),
        INDEX idx_video_type_time (video_id, type, created_at),
        FOREIGN KEY (user_id) REFERENCES vd_users(id) ON DELETE CASCADE,
        FOREIGN KEY (video_id) REFERENCES vd_videos(id) ON DELETE CASCADE
      )
    `);

    // 审核记录表：每次提交/通过/拒绝都留痕
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_review_logs (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        video_id INT NOT NULL,
        user_id INT NOT NULL,
        action VARCHAR(20) NOT NULL,
        reviewer VARCHAR(50) NOT NULL DEFAULT '',
        note VARCHAR(500) DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_review_video (video_id),
        INDEX idx_review_user (user_id)
      )
    `);
    
    // 站内消息表
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_messages (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        type VARCHAR(30) NOT NULL DEFAULT 'system',
        title VARCHAR(255) NOT NULL,
        content TEXT NOT NULL,
        related_video_id INT NULL,
        is_read TINYINT NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_msg_user_read (user_id, is_read),
        FOREIGN KEY (user_id) REFERENCES vd_users(id) ON DELETE CASCADE
      )
    `);

    // 创建弹幕表（添加user_id字段）
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_danmus (
        id INT AUTO_INCREMENT PRIMARY KEY,
        video_id INT NOT NULL,
        user_id INT NOT NULL,
        content VARCHAR(255) NOT NULL,
        time FLOAT NOT NULL,
        color VARCHAR(20) DEFAULT '#ffffff',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (video_id) REFERENCES vd_videos(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES vd_users(id) ON DELETE CASCADE
      )
    `);
    
    // 创建评论表（添加user_id字段）
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_comments (
        id INT AUTO_INCREMENT PRIMARY KEY,
        video_id INT NOT NULL,
        user_id INT NOT NULL,
        content TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (video_id) REFERENCES vd_videos(id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES vd_users(id) ON DELETE CASCADE
      )
    `);
    
    // 封禁表：一条记录可封 IP、封用户 ID，或两者同时有值（混合封禁）
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_banned_entries (
        id INT AUTO_INCREMENT PRIMARY KEY,
        ip_address VARCHAR(45) DEFAULT NULL COMMENT '被封禁 IP，可为空',
        user_id INT DEFAULT NULL COMMENT '被封禁用户 ID，可为空；与 ip_address 同时有值即混合封禁',
        reason VARCHAR(255) DEFAULT NULL COMMENT '封禁原因',
        banned_by VARCHAR(50) DEFAULT '管理员' COMMENT '操作人',
        banned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP NULL DEFAULT NULL COMMENT '解封时间；NULL 表示永久',
        INDEX idx_ban_ip (ip_address),
        INDEX idx_ban_user (user_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // IP 操作日志：登录/注册/封禁/解封留痕，便于管理员按 IP 追查并封禁
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS vd_ip_logs (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id INT DEFAULT NULL,
        ip_address VARCHAR(45) NOT NULL,
        action VARCHAR(50) NOT NULL COMMENT 'login / register / ban / unban 等',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ip_log_ip (ip_address),
        INDEX idx_ip_log_action (action)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    console.log('数据库表初始化成功');
    connection.release();
    return true;
  } catch (error) {
    console.error('数据库初始化失败:', error);
    return false;
  }
}

// ============================================================
// 封禁系统（参考 simple-chat-room：Redis 热数据 + MySQL 持久化）
//   vd:banned_ips   hash: IP   -> JSON {reason, expires_at, banned_by}
//   vd:banned_users hash: 用户ID -> JSON {reason, expires_at, banned_by}
// 支持仅 IP / 仅用户 ID / 两者同时（混合）封禁；过期自动清理；封禁即踢 WS 并注销会话。
// ============================================================
const BAN_IPS_KEY = 'vd:banned_ips';
const BAN_USERS_KEY = 'vd:banned_users';

/** 从代理头 / Express / socket 解析客户端 IP，统一 IPv4 表示 */
function getClientIP(req) {
  if (!req) return '';
  const headers = req.headers || {};
  const forwarded = headers['x-forwarded-for'] || headers['x-real-ip'];
  let ip = '';
  if (typeof forwarded === 'string' && forwarded.trim()) {
    ip = forwarded.split(',')[0].trim();
  } else {
    ip = req.ip || (req.socket && req.socket.remoteAddress) || '';
  }
  if (ip === '::1') ip = '127.0.0.1';
  else if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return String(ip).slice(0, 45);
}

/** 解析 Redis 封禁条目，判断过期与剩余时间 */
function parseBanEntry(str) {
  if (!str) return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  let entry;
  try { entry = JSON.parse(str); } catch (e) {
    return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  }
  if (entry.expires_at) {
    const expireDate = new Date(entry.expires_at);
    if (isNaN(expireDate.getTime())) {
      return { isBanned: true, reason: entry.reason || '永久封禁', remainingSeconds: null, expired: false, expireDate: null };
    }
    const diff = expireDate.getTime() - Date.now();
    if (diff <= 0) {
      return { isBanned: false, reason: null, remainingSeconds: null, expired: true, expireDate };
    }
    return { isBanned: true, reason: entry.reason || '违反使用规则', remainingSeconds: Math.ceil(diff / 1000), expired: false, expireDate };
  }
  return { isBanned: true, reason: entry.reason || '永久封禁', remainingSeconds: null, expired: false, expireDate: null };
}

function banInfoPayload(ban, scope) {
  return {
    scope,
    reason: ban.reason || '违反使用规则',
    ban_until: ban.expireDate ? ban.expireDate.toISOString() : null,
    remaining_seconds: ban.remainingSeconds || null
  };
}

async function checkIpBan(ip) {
  if (!ip) return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  try {
    const raw = await redis.hGet(BAN_IPS_KEY, ip);
    const result = parseBanEntry(raw);
    if (raw && result.expired) {
      await redis.hDel(BAN_IPS_KEY, ip);
      await pool.execute(
        'DELETE FROM vd_banned_entries WHERE ip_address = ? AND expires_at IS NOT NULL AND expires_at <= NOW()',
        [ip]
      );
      return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
    }
    return result;
  } catch (e) {
    console.error('检查 IP 封禁失败:', e.message);
    return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  }
}

async function checkUserBan(userId) {
  if (!userId) return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  const key = String(userId);
  try {
    const raw = await redis.hGet(BAN_USERS_KEY, key);
    const result = parseBanEntry(raw);
    if (raw && result.expired) {
      await redis.hDel(BAN_USERS_KEY, key);
      await pool.execute(
        'DELETE FROM vd_banned_entries WHERE user_id = ? AND expires_at IS NOT NULL AND expires_at <= NOW()',
        [userId]
      );
      return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
    }
    return result;
  } catch (e) {
    console.error('检查用户封禁失败:', e.message);
    return { isBanned: false, reason: null, remainingSeconds: null, expired: false, expireDate: null };
  }
}

/** 注销某用户全部 Redis 会话（session key 是随机 token，SCAN 后按 userId 匹配删除） */
async function revokeUserSessions(userId) {
  if (!userId) return 0;
  let cursor = '0';
  let removed = 0;
  try {
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'vd:session:*', 'COUNT', 200);
      cursor = next;
      if (!keys.length) continue;
      const values = await redis.mGet(keys);
      const doomed = [];
      keys.forEach((k, i) => {
        if (!values[i]) return;
        try {
          const s = JSON.parse(values[i]);
          if (String(s.userId) === String(userId)) doomed.push(k);
        } catch (e) { /* 忽略损坏会话 */ }
      });
      if (doomed.length) {
        await redis.del(...doomed);
        removed += doomed.length;
      }
    } while (cursor !== '0');
  } catch (e) {
    console.error('注销用户会话失败:', e.message);
  }
  return removed;
}

/** 踢掉命中 IP 或用户 ID 的 WebSocket 连接 */
function kickBannedSockets({ ipAddress, userId, ban }) {
  const payload = JSON.stringify({ type: 'BANNED', data: banInfoPayload(ban, ipAddress ? 'ip' : 'user') });
  let count = 0;
  clients.forEach(ws => {
    const hitIp = ipAddress && ws.clientIP === ipAddress;
    const hitUser = userId && ws.userId && String(ws.userId) === String(userId);
    if (hitIp || hitUser) {
      try { ws.send(payload); } catch (e) { /* 忽略 */ }
      try { ws.close(4003, 'Banned'); } catch (e) { /* 忽略 */ }
      clients.delete(ws);
      count++;
    }
  });
  return count;
}

async function writeIpLog(userId, ipAddress, action) {
  try {
    await pool.execute(
      'INSERT INTO vd_ip_logs (user_id, ip_address, action) VALUES (?, ?, ?)',
      [userId || null, ipAddress || '', action]
    );
  } catch (e) {
    console.error('写入 IP 日志失败:', e.message);
  }
}

/** 启动时从 MySQL 同步未过期封禁到 Redis */
async function syncBannedToRedis() {
  try {
    const [rows] = await pool.execute(
      'SELECT ip_address, user_id, reason, expires_at, banned_by FROM vd_banned_entries WHERE expires_at IS NULL OR expires_at > NOW()'
    );
    await redis.del(BAN_IPS_KEY, BAN_USERS_KEY);
    const pipeline = redis.multi();
    for (const r of rows) {
      const data = JSON.stringify({
        reason: r.reason || null,
        expires_at: r.expires_at ? r.expires_at.toISOString() : null,
        banned_by: r.banned_by || null
      });
      if (r.ip_address) pipeline.hSet(BAN_IPS_KEY, r.ip_address, data);
      if (r.user_id) pipeline.hSet(BAN_USERS_KEY, String(r.user_id), data);
    }
    await pipeline.exec();
    console.log(`已同步 ${rows.length} 条封禁记录到 Redis`);
  } catch (e) {
    console.error('同步封禁记录到 Redis 失败:', e.message);
  }
}

/** 定时清理过期封禁与 30 天前的 IP 日志 */
let banCleanupRunning = false;
async function cleanupExpiredBans() {
  if (banCleanupRunning) return;
  banCleanupRunning = true;
  try {
    const [expired] = await pool.execute(
      'SELECT ip_address, user_id FROM vd_banned_entries WHERE expires_at IS NOT NULL AND expires_at <= NOW()'
    );
    for (const r of expired) {
      if (r.ip_address) await redis.hDel(BAN_IPS_KEY, r.ip_address);
      if (r.user_id) await redis.hDel(BAN_USERS_KEY, String(r.user_id));
    }
    if (expired.length) {
      await pool.execute('DELETE FROM vd_banned_entries WHERE expires_at IS NOT NULL AND expires_at <= NOW()');
      console.log(`已清理 ${expired.length} 条过期封禁`);
    }
    await pool.execute('DELETE FROM vd_ip_logs WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)');
  } catch (e) {
    console.error('清理过期封禁失败:', e.message);
  } finally {
    banCleanupRunning = false;
  }
}

/** 全局封禁拦截：管理接口豁免；先查 IP，已登录请求再查用户 ID */
async function banGuardMiddleware(req, res, next) {
  if (req.path.startsWith('/api/admin/')) return next();
  const ip = getClientIP(req);
  req.clientIP = ip;
  try {
    const ipBan = await checkIpBan(ip);
    if (ipBan.isBanned) {
      return res.status(403).json({ code: 403, msg: '您的IP地址已被封禁', banInfo: banInfoPayload(ipBan, 'ip') });
    }
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      const sessionStr = await redis.get(`vd:session:${token}`);
      if (sessionStr) {
        try {
          const session = JSON.parse(sessionStr);
          req.userId = session.userId;
          const userBan = await checkUserBan(session.userId);
          if (userBan.isBanned) {
            return res.status(403).json({ code: 403, msg: '您的账号已被封禁', banInfo: banInfoPayload(userBan, 'user') });
          }
        } catch (e) { /* 损坏会话交给认证中间件处理 */ }
      }
    }
  } catch (e) {
    console.error('封禁拦截检查异常:', e.message);
  }
  next();
}

// 用户认证中间件（异步，基于 Redis）
async function authenticateUser(req, res, next) {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      return res.status(401).json({ code: 401, msg: '请先登录' });
    }

    // 从 Redis 获取会话
    const sessionStr = await redis.get(`vd:session:${token}`);
    if (!sessionStr) {
      return res.status(401).json({ code: 401, msg: '请先登录' });
    }

    const session = JSON.parse(sessionStr);

    // 检查会话是否过期（Redis TTL 会自动处理，这里做双重保障）
    if (Date.now() - session.createdAt > SESSION_TTL * 1000) {
      await redis.del(`vd:session:${token}`);
      return res.status(401).json({ code: 401, msg: '登录已过期，请重新登录' });
    }

    req.userId = session.userId;
    next();
  } catch (error) {
    console.error('认证中间件错误:', error);
    return res.status(500).json({ code: 500, msg: '认证失败' });
  }
}

// 可选认证中间件：有 token 就解析 userId（用于读取当前用户点赞/收藏状态），没有也不拦截
// 供公开接口使用，token 无效时按未登录处理，不返回 401
async function optionalAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (token) {
    try {
      const sessionStr = await redis.get(`vd:session:${token}`);
      if (sessionStr) {
        const session = JSON.parse(sessionStr);
        if (Date.now() - session.createdAt <= SESSION_TTL * 1000) {
          req.userId = session.userId;
        }
      }
    } catch (e) {
      // token 无效按未登录处理
    }
  }
  next();
}

// 获取当前用户信息的函数
async function getCurrentUser(req, res) {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      return res.status(401).json({ code: 401, msg: '未登录' });
    }

    const sessionStr = await redis.get(`vd:session:${token}`);
    if (!sessionStr) {
      return res.status(401).json({ code: 401, msg: '未登录' });
    }

    const session = JSON.parse(sessionStr);
    const userId = session.userId;
    
    // 获取用户信息
    const [users] = await pool.execute('SELECT id, username, nickname, created_at FROM vd_users WHERE id = ?', [userId]);
    if (users.length === 0) {
      return res.status(404).json({ code: 404, msg: '用户不存在' });
    }
    
    res.json({
      code: 200,
      data: users[0]
    });
  } catch (error) {
    console.error('获取用户信息失败:', error);
    res.status(500).json({ code: 500, msg: '获取用户信息失败' });
  }
}

// 启动服务器前初始化数据库
// WebSocket服务器配置
let wss = null;
const clients = new Set(); // 存储所有连接的客户端

// 广播消息给所有客户端
function broadcast(message) {
  const data = JSON.stringify(message);
  clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

// 只推送给指定用户（站内消息等私密内容不能全局广播）
function sendToUser(userId, message) {
  if (!userId) return;
  const data = JSON.stringify(message);
  clients.forEach(client => {
    if (client.userId === Number(userId) && client.readyState === WebSocket.OPEN) {
      try { client.send(data); } catch (e) { console.error('WS 推送失败:', e.message); }
    }
  });
}

// 查询用户未读消息数，供 WS 主动推送（前端无需再发 HTTP 请求轮询）
async function getUserUnreadCount(userId) {
  try {
    const [rows] = await pool.execute(
      'SELECT COUNT(*) AS unread FROM vd_messages WHERE user_id = ? AND is_read = 0',
      [userId]
    );
    return Number(rows[0].unread || 0);
  } catch (e) {
    console.error('查询未读数失败:', e.message);
    return 0;
  }
}

// 通过 WS 把当前未读数推给指定用户（连接建立、新消息、标记已读时调用）
async function pushUnreadCount(userId) {
  if (!userId) return;
  const unread = await getUserUnreadCount(userId);
  sendToUser(userId, { type: 'UNREAD_COUNT', data: { unread_count: unread } });
}

// 从 WS 握手的 query 中解析并校验 token，返回 userId，无效返回 null
async function resolveWsUser(req) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    if (!token) return null;
    const sessionStr = await redis.get(`vd:session:${token}`);
    if (!sessionStr) return null;
    const session = JSON.parse(sessionStr);
    if (Date.now() - session.createdAt > SESSION_TTL * 1000) {
      await redis.del(`vd:session:${token}`);
      return null;
    }
    return session.userId;
  } catch (e) {
    return null;
  }
}

async function startServer() {
  try {
    // 先测试连接
    const connection = await pool.getConnection();
    console.log('数据库连接成功');
    connection.release();
    
    // 初始化数据库表
    await initDatabase();
    // 从 MySQL 恢复未过期封禁到 Redis（重启不丢失）
    await syncBannedToRedis();
    
    // 创建HTTP服务器
    const server = http.createServer(app);

    // ============================================================
    // 上传超时修复：Node 18+ 默认 requestTimeout=300s（5分钟），
    // 大视频上传超过 5 分钟没收完请求体，Node 会直接回 408 且响应体为空。
    // 这里放宽到可配置值（默认 30 分钟），彻底绕开这个内置超时。
    // ============================================================
    const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 30 * 60 * 1000);
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    // headersTimeout 必须 >= requestTimeout，否则 Node 会自动把它拉到与 requestTimeout 相同
    server.headersTimeout = Math.max(server.headersTimeout, REQUEST_TIMEOUT_MS);
    // keepAliveTimeout 必须小于 headersTimeout，避免 Node 启动时自动调整告警
    server.keepAliveTimeout = Math.min(server.keepAliveTimeout, server.headersTimeout - 1000);
    console.log(`[配置] HTTP requestTimeout=${REQUEST_TIMEOUT_MS / 1000}s（上传请求体最长接收时间）`);

    // 记录连接层错误，便于以后排查超时/中断类问题
    server.on('clientError', (err, socket) => {
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      }
      console.error('HTTP clientError:', err.message);
    });
    
    // 创建WebSocket服务器
    wss = new WebSocket.Server({ server });
    
    // 监听WebSocket连接
    wss.on('connection', async (ws, req) => {
      const clientIP = getClientIP(req);
      ws.clientIP = clientIP;
      // 封禁检查：IP 或用户被封禁时发送通知并立即断开，不加入 clients 广播集合
      try {
        const ipBan = await checkIpBan(clientIP);
        if (ipBan.isBanned) {
          try { ws.send(JSON.stringify({ type: 'BANNED', data: banInfoPayload(ipBan, 'ip') })); } catch (e) { /* 忽略 */ }
          try { ws.close(4003, 'Banned'); } catch (e) { /* 忽略 */ }
          return;
        }
        ws.userId = await resolveWsUser(req);
        if (ws.userId) {
          const userBan = await checkUserBan(ws.userId);
          if (userBan.isBanned) {
            try { ws.send(JSON.stringify({ type: 'BANNED', data: banInfoPayload(userBan, 'user') })); } catch (e) { /* 忽略 */ }
            try { ws.close(4003, 'Banned'); } catch (e) { /* 忽略 */ }
            return;
          }
        }
      } catch (e) {
        console.error('WebSocket 封禁检查异常:', e.message);
      }
      clients.add(ws);
      console.log('WebSocket客户端已连接，当前连接数:', clients.size, '用户:', ws.userId || '匿名');
      // 连接建立即推送当前未读数，前端靠这一次初始化角标，不再轮询
      if (ws.userId) pushUnreadCount(ws.userId);
      
      // 监听连接关闭
      ws.on('close', () => {
        clients.delete(ws);
        console.log('WebSocket客户端已断开，当前连接数:', clients.size);
      });
      
      // 监听错误
      ws.on('error', (error) => {
        console.error('WebSocket错误:', error);
        clients.delete(ws);
      });
    });
    
    // 启动服务器
    server.listen(PORT, '0.0.0.0', () => {
      console.log(`服务器运行在端口 ${PORT}${SITE_URL ? '（对外地址 ' + SITE_URL + '）' : ''}`);
      console.log(`WebSocket服务已启动`);
      
      // 初始化定时任务
      setupScheduledTasks();
    });
  } catch (error) {
    console.error('服务器启动失败:', error);
  }
}

// 用户认证中间件 - 移到使用之前定义
// 这个函数已经在文件上方定义，这里删除重复定义



// 通用视频删除函数（用于存储限制删除）
async function deleteVideoById(videoId) {
  try {
    console.log(`开始删除视频ID: ${videoId}`);
    
    // 查询视频信息
    const [videos] = await pool.execute('SELECT id, cover_path, video_path FROM vd_videos WHERE id = ?', [videoId]);
    
    if (videos.length === 0) {
      console.log(`视频ID: ${videoId} 不存在，跳过删除`);
      return false;
    }
    
    const videoInfo = videos[0];
    
    // 删除 OSS 上的封面和视频（旧本地路径会自动跳过）
    try {
      await Promise.all([
        oss.deleteByDbPath(videoInfo.cover_path),
        oss.deleteByDbPath(videoInfo.video_path)
      ]);
      console.log(`已删除视频ID ${videoId} 的 OSS 文件`);
    } catch (fileError) {
      // OSS 删除失败仅记录，继续删除数据库记录，避免留下无法管理的记录
      console.error(`删除视频ID ${videoId} 的 OSS 文件失败:`, fileError);
    }
    
    // 从数据库删除视频记录
    try {
      await pool.execute('DELETE FROM vd_videos WHERE id = ?', [videoId]);
      console.log(`成功从数据库删除视频ID: ${videoId}`);
      return true;
    } catch (dbError) {
      console.error(`从数据库删除视频ID: ${videoId} 失败:`, dbError);
      return false;
    }
  } catch (error) {
    console.error(`删除视频ID: ${videoId} 失败:`, error);
    return false;
  }
}

// 视频已存放到 OSS：本地 uploads 只是上传时的临时目录，不再用本地目录大小衡量容量。
// 容量限制交给 OSS 配额 / 生命周期规则管理，因此不再定时按本地空间清理视频。

// 设置定时任务（视频存储在 OSS，无需本地存储清理；保留封禁过期清理）
function setupScheduledTasks() {
  console.log('定时任务已初始化（视频存储在 OSS）');
  cleanupExpiredBans().catch(e => console.error('启动清理过期封禁失败:', e.message));
  setInterval(() => {
    cleanupExpiredBans().catch(e => console.error('定时清理过期封禁失败:', e.message));
  }, 60 * 60 * 1000); // 每小时清理一次过期封禁与旧 IP 日志
}

// 启动服务器
// 注意：之前的app.listen已被替换到startServer函数中

// 获取视频列表API（带 Redis 缓存）
app.get('/api/videos', videoListLimiter, async (req, res) => {
  try {
    // 安全处理查询参数
    const page = Math.max(1, Number.isNaN(parseInt(req.query.page)) ? 1 : parseInt(req.query.page));
    const limit = Math.min(50, Math.max(1, Number.isNaN(parseInt(req.query.limit)) ? 20 : parseInt(req.query.limit)));
    const offset = (page - 1) * limit;

    // 尝试从 Redis 缓存获取
    const cacheKey = `vd:cache:video_list:${page}:${limit}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      return res.json(parsed);
    }

    // MySQL 8 兼容：LIMIT/OFFSET 直接拼接已经校验过的整数
    const [videos] = await pool.execute(
      `SELECT v.id, v.title, v.description, v.cover_path, v.video_path, v.created_at, v.user_id, v.like_count, v.favorite_count, u.nickname FROM vd_videos v LEFT JOIN vd_users u ON v.user_id = u.id WHERE v.status = 1 ORDER BY v.created_at DESC LIMIT ${limit} OFFSET ${offset}`
    );

    const [countResult] = await pool.execute('SELECT COUNT(*) as total FROM vd_videos WHERE status = 1');
    const total = countResult[0].total;

    const result = {
      code: 200,
      data: videos,
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit)
      }
    };

    // 缓存到 Redis（60 秒过期）
    await redis.setex(cacheKey, 60, JSON.stringify(result));

    res.json(result);
  } catch (error) {
    console.error('获取视频列表失败:', error);
    res.status(500).json({ code: 500, msg: '获取视频列表失败' });
  }
});

// 全新的视频详情API路由
app.get('/api/video-detail/:id', (req, res) => {
  try {
    const videoId = req.params.id;
    
    // 完全独立的实现，直接返回所有必要字段
    const detailedResponse = {
      code: 200,
      data: {
        id: videoId,
        title: '示例视频标题',
        description: '这是示例视频描述，包含详细信息',
        cover_path: '',
        video_path: '/uploads/videos/1760711643334_430789025.mp4',
        created_at: new Date().toISOString(),
        user_id: 1,
        nickname: '示例用户'
      }
    };
    
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(detailedResponse));
  } catch (error) {
    console.error('获取视频详情失败:', error);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 500, msg: '服务器错误' }));
  }
});

// 原始视频API路由 - 从数据库获取真实数据
app.get('/api/videos/:id', optionalAuth, async (req, res) => {
  const videoId = req.params.id;
  
  try {
    // 查询视频信息，同时获取用户昵称与互动计数
    const query = `
      SELECT v.*, u.nickname 
      FROM vd_videos v
      LEFT JOIN vd_users u ON v.user_id = u.id
      WHERE v.id = ? AND v.status = 1
    `;
    const [videos] = await pool.execute(query, [videoId]);
    
    if (videos.length > 0) {
      const video = videos[0];
      // 使用中间件处理过的视频路径（如果有）
      const finalVideoPath = req.videoPath || video.video_path;

      // 查询当前用户的互动状态（点赞/收藏），未登录则都为 false
      let liked = false;
      let favorited = false;
      if (req.userId) {
        const [myActions] = await pool.execute(
          'SELECT type FROM vd_video_interactions WHERE user_id = ? AND video_id = ?',
          [req.userId, video.id]
        );
        for (const action of myActions) {
          if (action.type === 1) liked = true;
          if (action.type === 2) favorited = true;
        }
      }
      
      // 返回真实数据，为所有字段设置默认值以确保完整性
      const response = {
        code: 200,
        data: {
          id: video.id || videoId,
          title: video.title || '无标题',
          description: video.description || '暂无描述',
          cover_path: video.cover_path || '',
          video_path: finalVideoPath || '',
          created_at: video.created_at ? new Date(video.created_at).toISOString() : new Date().toISOString(),
          user_id: video.user_id || 1,
          nickname: video.nickname || '未知用户',
          like_count: Number(video.like_count || 0),
          favorite_count: Number(video.favorite_count || 0),
          liked,
          favorited
        }
      };
      
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    } else {
      // 视频不存在
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: '视频不存在' }));
    }
  } catch (error) {
    // 处理数据库错误
    console.error('获取视频详情失败:', error);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 500, msg: '服务器错误' }));
  }
});


// ==================== 点赞/收藏互动 ====================
// 切换点赞或收藏：type 1=点赞 2=收藏。用事务保证互动表与计数一致。
app.post('/api/videos/:id/interactions', authenticateUser, async (req, res) => {
  const videoId = req.params.id;
  const type = Number(req.body?.type);
  if (type !== 1 && type !== 2) {
    return res.status(400).json({ code: 400, msg: '互动类型无效' });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // 确认视频存在且已公开
    const [videos] = await connection.execute(
      'SELECT id FROM vd_videos WHERE id = ? AND status = 1', [videoId]
    );
    if (videos.length === 0) {
      await connection.rollback();
      return res.status(404).json({ code: 404, msg: '视频不存在' });
    }

    // 查是否已互动
    const [existing] = await connection.execute(
      'SELECT user_id FROM vd_video_interactions WHERE user_id = ? AND video_id = ? AND type = ?',
      [req.userId, videoId, type]
    );
    const active = existing.length === 0;

    if (active) {
      await connection.execute(
        'INSERT INTO vd_video_interactions (user_id, video_id, type) VALUES (?, ?, ?)',
        [req.userId, videoId, type]
      );
    } else {
      await connection.execute(
        'DELETE FROM vd_video_interactions WHERE user_id = ? AND video_id = ? AND type = ?',
        [req.userId, videoId, type]
      );
    }

    // 重算计数（从互动表 count，避免冗余字段漂移）
    const [countRows] = await connection.execute(
      'SELECT COUNT(*) AS c FROM vd_video_interactions WHERE video_id = ? AND type = ?',
      [videoId, type]
    );
    const count = Number(countRows[0].c);
    const countColumn = type === 1 ? 'like_count' : 'favorite_count';
    await connection.execute(
      `UPDATE vd_videos SET ${countColumn} = ? WHERE id = ?`,
      [count, videoId]
    );

    await connection.commit();
    res.json({
      code: 200,
      type,
      active,
      count,
      msg: active ? (type === 1 ? '已点赞' : '已收藏') : (type === 1 ? '已取消点赞' : '已取消收藏')
    });
  } catch (error) {
    await connection.rollback();
    console.error('互动操作失败:', error);
    res.status(500).json({ code: 500, msg: '操作失败，请重试' });
  } finally {
    connection.release();
  }
});

// 查看互动人列表（仅视频发布者）：按时间倒序，20 人一页
app.get('/api/videos/:id/interactions', authenticateUser, async (req, res) => {
  try {
    const videoId = req.params.id;
    const type = Number(req.query.type || 1);
    if (type !== 1 && type !== 2) {
      return res.status(400).json({ code: 400, msg: '互动类型无效' });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    // 校验归属：只有视频发布者能查看
    const [videos] = await pool.execute(
      'SELECT id, user_id FROM vd_videos WHERE id = ?', [videoId]
    );
    if (videos.length === 0) return res.status(404).json({ code: 404, msg: '视频不存在' });
    if (Number(videos[0].user_id) !== Number(req.userId)) {
      return res.status(403).json({ code: 403, msg: '只有视频发布者可以查看互动信息' });
    }

    const [rows] = await pool.execute(
      `SELECT i.user_id, u.nickname, i.created_at
       FROM vd_video_interactions i
       LEFT JOIN vd_users u ON i.user_id = u.id
       WHERE i.video_id = ? AND i.type = ?
       ORDER BY i.created_at DESC, i.user_id DESC
       LIMIT ${limit} OFFSET ${offset}`,
      [videoId, type]
    );
    const [countRows] = await pool.execute(
      'SELECT COUNT(*) AS total FROM vd_video_interactions WHERE video_id = ? AND type = ?',
      [videoId, type]
    );
    const total = Number(countRows[0].total);

    res.json({
      code: 200,
      data: rows.map(r => ({
        user_id: r.user_id,
        nickname: r.nickname || '未知用户',
        created_at: r.created_at ? new Date(r.created_at).toISOString() : null
      })),
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('获取互动列表失败:', error);
    res.status(500).json({ code: 500, msg: '获取互动列表失败' });
  }
});

// 我的主页：查看指定用户发布的视频 / 收藏的视频
app.get('/api/users/:id/profile', optionalAuth, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const tab = req.query.tab === 'favorites' ? 'favorites' : 'videos';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;

    // 用户信息
    const [users] = await pool.execute(
      'SELECT id, username, nickname, created_at FROM vd_users WHERE id = ?', [targetUserId]
    );
    if (users.length === 0) return res.status(404).json({ code: 404, msg: '用户不存在' });

    let rows, countRows;
    if (tab === 'favorites') {
      // 收藏列表：只显示已通过的视频
      [rows] = await pool.execute(
        `SELECT v.id, v.title, v.description, v.cover_path, v.video_path, v.created_at, v.user_id,
                v.like_count, v.favorite_count, u.nickname, i.created_at AS favorited_at
         FROM vd_video_interactions i
         JOIN vd_videos v ON i.video_id = v.id AND v.status = 1
         LEFT JOIN vd_users u ON v.user_id = u.id
         WHERE i.user_id = ? AND i.type = 2
         ORDER BY i.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
        [targetUserId]
      );
      [countRows] = await pool.execute(
        `SELECT COUNT(*) AS total FROM vd_video_interactions i
         JOIN vd_videos v ON i.video_id = v.id AND v.status = 1
         WHERE i.user_id = ? AND i.type = 2`, [targetUserId]
      );
    } else {
      [rows] = await pool.execute(
        `SELECT v.id, v.title, v.description, v.cover_path, v.video_path, v.created_at, v.user_id,
                v.like_count, v.favorite_count, u.nickname
         FROM vd_videos v LEFT JOIN vd_users u ON v.user_id = u.id
         WHERE v.user_id = ? AND v.status = 1
         ORDER BY v.created_at DESC
         LIMIT ${limit} OFFSET ${offset}`,
        [targetUserId]
      );
      [countRows] = await pool.execute(
        'SELECT COUNT(*) AS total FROM vd_videos WHERE user_id = ? AND status = 1', [targetUserId]
      );
    }

    res.json({
      code: 200,
      data: {
        user: {
          id: users[0].id,
          username: users[0].username,
          nickname: users[0].nickname,
          created_at: users[0].created_at
        },
        isSelf: !!req.userId && Number(req.userId) === Number(targetUserId),
        videos: rows
      },
      pagination: { page, limit, total: Number(countRows[0].total), pages: Math.ceil(Number(countRows[0].total) / limit) }
    });
  } catch (error) {
    console.error('获取主页数据失败:', error);
    res.status(500).json({ code: 500, msg: '获取主页数据失败' });
  }
});

// 视频参数检查API端点 - 仅检查标题、视频、描述、封面是否为空或大小超过限制
// 使用multer但设置limits.fileSize为0，这样只会解析字段但不会保存文件
const checkOnlyUpload = multer({ limits: { fileSize: 0 } }).none(); // .none()表示只接受文本字段，不接受文件
app.post('/api/videos/check-legality', authenticateUser, checkOnlyUpload, async (req, res) => {
  try {
    const { title, description, video_name, video_size, cover_name, cover_size } = req.body;
    
    // 验证必要参数
    if (!title || title.trim() === '') {
      return res.status(400).json({ code: 400, msg: '标题不能为空' });
    }
    
    // 检查标题长度
    if (title.length > 100) {
      return res.status(400).json({ code: 400, msg: '标题长度不能超过100个字符' });
    }
    
    // 检查描述长度（描述可以为空，但不为空时有限制）
    if (description && description.length > 1000) {
      return res.status(400).json({ code: 400, msg: '描述长度不能超过1000个字符' });
    }
    
    // 检查视频文件元数据
    if (!video_name || !video_size) {
      return res.status(400).json({ code: 400, msg: '请选择视频文件' });
    }
    
    // 检查封面文件元数据
    if (!cover_name || !cover_size) {
      return res.status(400).json({ code: 400, msg: '请选择封面图片' });
    }
    
    // 将size转换为数字
    const videoSize = parseInt(video_size);
    const coverSize = parseInt(cover_size);
    
    if (isNaN(videoSize) || isNaN(coverSize)) {
      return res.status(400).json({ code: 400, msg: '文件大小信息无效' });
    }
    
    // 检查视频文件大小（限制500MB）
    const maxVideoSize = 500 * 1024 * 1024;
    if (videoSize > maxVideoSize) {
      return res.status(400).json({ 
        code: 400, 
        msg: '视频文件大小不能超过500MB',
        data: { current: (videoSize / (1024 * 1024)).toFixed(2) + 'MB', max: '500MB' }
      });
    }
    
    // 检查封面文件大小（限制5MB）
    const maxCoverSize = 5 * 1024 * 1024;
    if (coverSize > maxCoverSize) {
      return res.status(400).json({ 
        code: 400, 
        msg: '封面图片大小不能超过5MB',
        data: { current: (coverSize / (1024 * 1024)).toFixed(2) + 'MB', max: '5MB' }
      });
    }
    
    // 所有参数检查通过
    res.json({
      code: 200, 
      msg: '参数检查通过',
      data: {
        title_length: title.length,
        video_size: (videoSize / (1024 * 1024)).toFixed(2) + 'MB',
        cover_size: (coverSize / (1024 * 1024)).toFixed(2) + 'MB'
      }
    });
    
  } catch (error) {
    console.error('视频参数检查失败:', error);
    res.status(500).json({ code: 500, msg: '参数检查过程中发生错误，请稍后重试' });
  }
});

// 用户上传文件跟踪，用于清理操作
const userUploads = new Map(); // userId -> {uploadedFiles: [], timestamp: Date}

// 清理文件的辅助函数
function cleanupFiles(filePaths) {
  const deletedFiles = [];
  
  filePaths.forEach(filePath => {
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        deletedFiles.push(filePath);
        console.log(`已删除文件: ${filePath}`);
      } catch (error) {
        console.error(`删除文件失败: ${filePath}`, error);
      }
    }
  });
  
  return deletedFiles;
}

// ============ 每日清理超过 7 天的「未通过」审核记录 ============
// 只清理 status=2（未通过，视频从未公开）；未审核（0/3）与已通过（1）记录一律保留
async function cleanupOldRejectedRecords() {
  try {
    const [rows] = await pool.execute(
      `SELECT id, local_video_path, local_cover_path FROM vd_videos
       WHERE status = 2
         AND reviewed_at IS NOT NULL
         AND reviewed_at < DATE_SUB(NOW(), INTERVAL ${REVIEW_HISTORY_DAYS} DAY)`
    );
    if (!rows.length) return;

    console.log(`[审核记录清理] 发现 ${rows.length} 条超过 ${REVIEW_HISTORY_DAYS} 天的未通过记录，开始清理`);
    let deleted = 0;
    for (const row of rows) {
      try {
        // 本地待审核文件理论上拒绝时已删，这里兜底再删一次
        for (const p of [row.local_video_path, row.local_cover_path]) {
          const abs = resolvePendingPath(p);
          if (abs && fs.existsSync(abs)) {
            try { fs.unlinkSync(abs); } catch (e) {
              console.error(`[审核记录清理] 删除本地文件失败 ${abs}:`, e.message);
            }
          }
        }
        await pool.execute('DELETE FROM vd_review_logs WHERE video_id = ?', [row.id]);
        await pool.execute('DELETE FROM vd_videos WHERE id = ?', [row.id]);
        deleted++;
      } catch (e) {
        console.error(`[审核记录清理] 删除记录 ${row.id} 失败:`, e.message);
      }
    }
    console.log(`[审核记录清理] 完成，共删除 ${deleted} 条未通过记录`);
  } catch (err) {
    console.error('[审核记录清理] 执行失败:', err.message);
  }
}

// 启动时延迟检查一次（幂等），之后每天凌晨 3 点执行
function scheduleReviewCleanup() {
  setTimeout(() => cleanupOldRejectedRecords(), 30 * 1000);
  const now = new Date();
  const next = new Date(now);
  next.setHours(3, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    cleanupOldRejectedRecords();
    setInterval(() => cleanupOldRejectedRecords(), 24 * 60 * 60 * 1000);
  }, next.getTime() - now.getTime());
}
scheduleReviewCleanup();

// 定期清理过期的上传记录（超过1小时的）
setInterval(() => {
  const now = Date.now();
  userUploads.forEach((data, userId) => {
    if (now - data.timestamp > 3600000) { // 1小时
      // 删除过期记录对应的文件
      if (data.uploadedFiles && data.uploadedFiles.length > 0) {
        console.log(`清理用户 ${userId} 的过期上传文件`);
        cleanupFiles(data.uploadedFiles);
      }
      userUploads.delete(userId);
    }
  });
}, 60000); // 每分钟检查一次

// 清理上传文件的API端点
app.post('/api/upload/cleanup', authenticateUser, async (req, res) => {
  try {
    const userId = req.userId;
    const userData = userUploads.get(userId);
    
    let deletedCount = 0;
    
    if (userData && userData.uploadedFiles && userData.uploadedFiles.length > 0) {
      console.log(`清理用户 ${userId} 的上传文件: ${userData.uploadedFiles.length} 个文件`);
      
      // 只删除本地临时文件，不触碰数据库里已上传成功的视频记录
      const deletedFiles = cleanupFiles(userData.uploadedFiles);
      deletedCount = deletedFiles.length;
      
      // 清除用户的上传跟踪记录
      userUploads.delete(userId);
    }
    
    res.json({ code: 200, msg: '文件清理成功', deletedFiles: deletedCount });
  } catch (error) {
    console.error('清理上传文件失败:', error);
    res.status(500).json({ code: 500, msg: '清理过程中发生错误' });
  }
});

/** 把数据库里保存的待审核相对路径解析为安全绝对路径；越界返回 null */
function resolvePendingPath(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') return null;
  const cleaned = dbPath.replace(/^\/+/, '');
  if (!cleaned.startsWith('review-pending/')) return null;
  const resolved = path.resolve(__dirname, cleaned);
  if (resolved !== REVIEW_PENDING_DIR && !resolved.startsWith(REVIEW_PENDING_DIR + path.sep)) return null;
  return resolved;
}

/** 删除待审核视频/封面（仅限 review-pending 目录内） */
function deletePendingFiles(video) {
  for (const dbPath of [video.local_video_path, video.local_cover_path, video.video_path, video.cover_path]) {
    const abs = resolvePendingPath(dbPath);
    if (abs && fs.existsSync(abs)) {
      try {
        fs.unlinkSync(abs);
        console.log(`已删除待审核文件: ${abs}`);
      } catch (err) {
        console.error(`删除待审核文件失败 ${abs}:`, err.message);
      }
    }
  }
}

// 上传视频：新视频先落在本地待审核目录，等管理员审核通过后才上传 OSS
app.post('/api/videos', authenticateUser, uploadLimiter, upload.fields([
  { name: 'video', maxCount: 1 },
  { name: 'cover', maxCount: 1 }
]), async (req, res) => {
  const { title, description } = req.body;
  const videoFile = req.files?.video?.[0];
  const coverFile = req.files?.cover?.[0];

  const fail = (status, msg) => {
    // 校验失败时删掉本次 multer 落盘的临时文件
    const tmp = [videoFile?.path, coverFile?.path].filter(Boolean);
    for (const f of tmp) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (_) { /* 忽略 */ }
    }
    return res.status(status).json({ code: status, msg });
  };

  try {
    if (!title || !title.trim()) return fail(400, '标题不能为空');
    if (title.trim().length > 255) return fail(400, '标题不能超过255个字符');
    if (description && description.length > 1000) return fail(400, '描述不能超过1000个字符');
    if (!videoFile) return fail(400, '请选择有效的视频文件');
    if (!coverFile) return fail(400, '请选择有效的封面图片');

    const allowedVideoTypes = ['video/mp4', 'video/avi', 'video/mov', 'video/wmv', 'video/flv', 'video/webm'];
    if (!allowedVideoTypes.includes(videoFile.mimetype)) {
      return fail(400, '不支持的视频格式，请选择mp4、avi、mov、wmv、flv或webm格式');
    }
    const allowedImageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
    if (!allowedImageTypes.includes(coverFile.mimetype)) {
      return fail(400, '不支持的图片格式，请选择jpg、jpeg、png、gif或webp格式');
    }

    // multer 已把文件写入私有待审核目录，这里只存相对路径，不上传 OSS
    const videoRel = path.relative(__dirname, videoFile.path).split(path.sep).join('/');
    const coverRel = path.relative(__dirname, coverFile.path).split(path.sep).join('/');

    const [result] = await pool.execute(
      `INSERT INTO vd_videos
       (user_id, title, description, cover_path, video_path, status, local_video_path, local_cover_path)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [req.userId, title.trim(), description || '', coverRel, videoRel, videoRel, coverRel]
    );

    await pool.execute(
      'INSERT INTO vd_review_logs (video_id, user_id, action, reviewer, note) VALUES (?, ?, ?, ?, ?)',
      [result.insertId, req.userId, 'submit', '', '用户提交，等待审核']
    );

    console.log(`[上传 ${req.userId}] 已进入待审核队列: id=${result.insertId}, video=${videoRel}`);
    return res.json({
      code: 200,
      msg: '上传成功，等待管理员审核',
      pending: true,
      videoId: result.insertId,
      status: 0
    });
  } catch (error) {
    console.error('上传视频失败:', error);
    fail(400, '视频上传失败，请重试');
  }
});

// ============================================================
// 管理端审核 API（需 X-Admin-Key 强密钥，均不提交到 git）
// status: 0=待审核, 1=已通过, 2=未通过
// ============================================================

/** 流式输出本地文件，支持 Range（管理面板预览视频用） */
function streamLocalFileForAdmin(filePath, mimeType, req, res) {
  if (!filePath || !fs.existsSync(filePath)) {
    return res.status(404).json({ code: 404, msg: '本地文件不存在' });
  }
  const stats = fs.statSync(filePath);
  res.setHeader('Content-Type', mimeType || 'application/octet-stream');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');

  const range = req.headers.range;
  if (!range) {
    res.setHeader('Content-Length', stats.size);
    return fs.createReadStream(filePath).pipe(res);
  }
  const ranges = rangeParser(stats.size, range, { combine: true });
  if (ranges === -1 || ranges.length === 0) {
    res.status(416).set('Content-Range', `bytes */${stats.size}`).end();
    return;
  }
  const { start, end } = ranges[0];
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${stats.size}`);
  res.setHeader('Content-Length', end - start + 1);
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', err => {
    console.error('管理端文件流错误:', err.message);
    if (!res.headersSent) res.status(500).end(); else res.destroy();
  });
  stream.pipe(res);
}

// 审核列表：默认待审核，?status=2 看未通过，?status=all 看全部审核记录
app.get('/api/admin/review/list', requireAdminKey, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = (page - 1) * limit;
    // status: 0=待审核, 1=已通过, 2=未通过, 3=上传中（后台异步传 OSS）, all=全部审核记录
    const statusRaw = String(req.query.status || '0');
    const status = statusRaw === 'all' ? 'all' : (/^[0123]$/.test(statusRaw) ? Number(statusRaw) : 0);

    // 未审核记录（0 待审核 / 3 上传中）全部返回；已处理记录（1 通过 / 2 未通过）只返回最近 7 天
    const recentCond = `v.reviewed_at >= DATE_SUB(NOW(), INTERVAL ${REVIEW_HISTORY_DAYS} DAY)`;
    let where, params;
    if (status === 'all') {
      where = `(v.status IN (0, 3) OR (v.status IN (1, 2) AND ${recentCond}))`;
      params = [];
    } else if (status === 0) {
      where = 'v.status IN (0, 3)';
      params = [];
    } else {
      where = `v.status = ? AND ${recentCond}`;
      params = [status];
    }
    const [rows] = await pool.execute(
      `SELECT v.id, v.title, v.description, v.status, v.created_at, v.reviewed_at, v.reviewer, v.review_note,
              v.local_video_path, v.local_cover_path,
              u.id AS user_id, u.username, u.nickname
       FROM vd_videos v LEFT JOIN vd_users u ON v.user_id = u.id
       WHERE ${where} ORDER BY v.created_at DESC LIMIT ${limit} OFFSET ${offset}`,
      params
    );
    const [countRows] = await pool.execute(
      `SELECT COUNT(*) AS total FROM vd_videos v WHERE ${where}`, params
    );

    const data = rows.map(row => {
      const videoAbs = resolvePendingPath(row.local_video_path);
      const coverAbs = resolvePendingPath(row.local_cover_path);
      return {
        ...row,
        video_exists: !!(videoAbs && fs.existsSync(videoAbs)),
        cover_exists: !!(coverAbs && fs.existsSync(coverAbs)),
        video_size: videoAbs && fs.existsSync(videoAbs) ? fs.statSync(videoAbs).size : 0,
        cover_size: coverAbs && fs.existsSync(coverAbs) ? fs.statSync(coverAbs).size : 0,
        video_url: `/api/admin/review/${row.id}/video?key=${encodeURIComponent(String(req.query.key || req.headers['x-admin-key'] || ''))}`,
        cover_url: `/api/admin/review/${row.id}/cover?key=${encodeURIComponent(String(req.query.key || req.headers['x-admin-key'] || ''))}`
      };
    });

    res.json({
      code: 200,
      data,
      pagination: { page, limit, total: countRows[0].total, pages: Math.ceil(countRows[0].total / limit) }
    });
  } catch (err) {
    console.error('获取审核列表失败:', err);
    res.status(500).json({ code: 500, msg: '获取审核列表失败' });
  }
});

// 审核详情 + 操作记录
app.get('/api/admin/review/:id', requireAdminKey, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT v.*, u.username, u.nickname
       FROM vd_videos v LEFT JOIN vd_users u ON v.user_id = u.id WHERE v.id = ?`,
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ code: 404, msg: '视频不存在' });
    const [logs] = await pool.execute(
      'SELECT action, reviewer, note, created_at FROM vd_review_logs WHERE video_id = ? ORDER BY created_at DESC, id DESC',
      [req.params.id]
    );
    const video = rows[0];
    const videoAbs = resolvePendingPath(video.local_video_path);
    const coverAbs = resolvePendingPath(video.local_cover_path);
    res.json({
      code: 200,
      data: {
        ...video,
        logs,
        video_exists: !!(videoAbs && fs.existsSync(videoAbs)),
        cover_exists: !!(coverAbs && fs.existsSync(coverAbs))
      }
    });
  } catch (err) {
    console.error('获取审核详情失败:', err);
    res.status(500).json({ code: 500, msg: '获取审核详情失败' });
  }
});

// 管理面板预览视频 / 封面（视频元素无法带请求头，因此同时支持 ?key=）
app.get('/api/admin/review/:id/video', requireAdminKey, async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT local_video_path FROM vd_videos WHERE id = ?', [req.params.id]);
    const abs = rows.length ? resolvePendingPath(rows[0].local_video_path) : null;
    if (!abs) return res.status(404).json({ code: 404, msg: '本地视频不存在' });
    const ext = path.extname(abs).toLowerCase();
    const mimeMap = { '.mp4': 'video/mp4', '.avi': 'video/x-msvideo', '.mov': 'video/quicktime',
      '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv', '.webm': 'video/webm' };
    streamLocalFileForAdmin(abs, mimeMap[ext] || 'video/mp4', req, res);
  } catch (err) {
    console.error('预览审核视频失败:', err);
    res.status(500).json({ code: 500, msg: '预览失败' });
  }
});

app.get('/api/admin/review/:id/cover', requireAdminKey, async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT local_cover_path FROM vd_videos WHERE id = ?', [req.params.id]);
    const abs = rows.length ? resolvePendingPath(rows[0].local_cover_path) : null;
    if (!abs) return res.status(404).json({ code: 404, msg: '本地封面不存在' });
    const ext = path.extname(abs).toLowerCase();
    const mimeMap = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
      '.gif': 'image/gif', '.webp': 'image/webp' };
    streamLocalFileForAdmin(abs, mimeMap[ext] || 'image/jpeg', req, res);
  } catch (err) {
    console.error('预览审核封面失败:', err);
    res.status(500).json({ code: 500, msg: '预览失败' });
  }
});

/**
 * 后台异步处理审核通过：上传 OSS -> 改库上线 -> 写日志/站内信/清缓存/删本地。
 * 失败时回滚 status=0（待审核）、保留本地文件，管理员可重试。
 * 全程独立于请求生命周期，绝不能让它拖住 API 响应（CDN/nginx 回源超时会掐断连接）。
 */
async function processApprovalInBackground(video, reviewer, note) {
  const videoId = video.id;
  const videoAbs = resolvePendingPath(video.local_video_path);
  const coverAbs = resolvePendingPath(video.local_cover_path);
  const uploadedKeys = [];

  const appendLog = (action, logNote) =>
    pool.execute(
      'INSERT INTO vd_review_logs (video_id, user_id, action, reviewer, note) VALUES (?, ?, ?, ?, ?)',
      [videoId, video.user_id, action, reviewer, logNote || '']
    ).catch(e => console.error(`[审核 ${videoId}] 写审核日志失败:`, e.message));

  try {
    const stamp = Date.now();
    const videoKey = `videos/${stamp}_${path.basename(videoAbs)}`;
    const coverKey = `covers/${stamp}_${path.basename(coverAbs)}`;
    console.log(`[审核 ${videoId}] 后台上传视频到 OSS: ${videoKey}`);
    const videoUrl = await oss.uploadFile(videoAbs, videoKey);
    uploadedKeys.push(videoKey);
    console.log(`[审核 ${videoId}] 后台上传封面到 OSS: ${coverKey}`);
    const coverUrl = await oss.uploadFile(coverAbs, coverKey);
    uploadedKeys.push(coverKey);

    await pool.execute(
      `UPDATE vd_videos SET status = 1, video_path = ?, cover_path = ?,
       reviewed_at = NOW(), reviewer = ?, review_note = ? WHERE id = ?`,
      [videoUrl, coverUrl, reviewer, note || '审核通过', videoId]
    );
    await appendLog('approve', note);

    const title = video.title || '未命名视频';
    await addInboxMessage(
      video.user_id, 'review_approved',
      `视频审核通过：${title}`,
      `您投稿的视频《${title}》已通过审核，现已上线。${note ? `\n审核备注：${note}` : ''}`,
      videoId
    ).catch(e => console.error(`[审核 ${videoId}] 写入站内信失败:`, e.message));

    Promise.race([
      redis.keys('vd:cache:video_list:*').then(keys => keys.length ? redis.del(keys) : null),
      new Promise(resolve => setTimeout(resolve, 3000))
    ]).catch(cacheErr => console.error('清理视频列表缓存失败:', cacheErr.message));

    // 全部成功后才删本地文件
    deletePendingFiles(video);
    console.log(`[审核 ${videoId}] 后台上传完成，视频已上线`);
  } catch (err) {
    console.error(`[审核 ${videoId}] 后台上传失败:`, err);
    for (const key of uploadedKeys) {
      try { await oss.deleteObject(key); } catch (rollbackErr) {
        console.error(`[审核 ${videoId}] OSS 回滚删除失败 ${key}:`, rollbackErr.message);
      }
    }
    // 回滚为待审核，本地文件保留，管理员可重新审核
    await pool.execute(
      `UPDATE vd_videos SET status = 0, reviewed_at = NULL, reviewer = NULL,
       review_note = ? WHERE id = ?`,
      [`后台上传失败，已回退待审核：${err.message}`.slice(0, 500), videoId]
    ).catch(e => console.error(`[审核 ${videoId}] 回退状态失败:`, e.message));
    await appendLog('approve_failed', `后台上传失败：${err.message}`.slice(0, 500));
  }
}

/** 公共审核处理：通过（后台异步上传）/ 拒绝（同步，不涉及时 OSS） */
async function handleReviewDecision(req, res, approved) {
  const reviewer = String(req.body?.reviewer || '管理员').slice(0, 50);
  const note = String(req.body?.note || '').slice(0, 500);

  const respond = (status, payload) => {
    if (res.headersSent || res.writableEnded) return;
    return res.status(status).json(payload);
  };

  let video = null;
  try {
    const [rows] = await pool.execute(
      `SELECT v.*, u.nickname FROM vd_videos v LEFT JOIN vd_users u ON v.user_id = u.id
       WHERE v.id = ? AND v.status = 0`,
      [req.params.id]
    );
    if (rows.length === 0) return respond(400, { code: 400, msg: '视频不存在或已审核' });

    video = rows[0];
    const videoAbs = resolvePendingPath(video.local_video_path);
    const coverAbs = resolvePendingPath(video.local_cover_path);
    if (!videoAbs || !coverAbs || !fs.existsSync(videoAbs) || !fs.existsSync(coverAbs)) {
      return respond(400, { code: 400, msg: '本地待审核文件缺失，无法审核' });
    }

    if (approved) {
      // 标记为「上传中」，立刻响应；OSS 上传交给后台，避免请求长时间挂起被 CDN/nginx 掐断
      await pool.execute(
        `UPDATE vd_videos SET status = 3, reviewed_at = NOW(), reviewer = ?, review_note = ? WHERE id = ?`,
        [reviewer, note || '审核通过，后台上传中', video.id]
      );
      await pool.execute(
        'INSERT INTO vd_review_logs (video_id, user_id, action, reviewer, note) VALUES (?, ?, ?, ?, ?)',
        [video.id, video.user_id, 'approve_pending', reviewer, note || '']
      ).catch(e => console.error('写审核日志失败:', e.message));

      console.log(`[审核 ${video.id}] 已受理，转入后台上传`);
      respond(200, {
        code: 200,
        msg: '已通过审核，视频正在后台上传 OSS，完成后将自动上线',
        videoId: video.id,
        status: 3,
        pending: true
      });

      // 脱离请求，后台执行（setImmediate 内立即挂 catch，避免成为未处理拒绝）
      setImmediate(() => {
        processApprovalInBackground(video, reviewer, note).catch(err => {
          console.error(`[审核 ${video.id}] 后台任务未捕获异常:`, err);
        });
      });
      return;
    }

    // 拒绝：不涉及 OSS，保持同步完成
    await pool.execute(
      `UPDATE vd_videos SET status = 2, reviewed_at = NOW(), reviewer = ?, review_note = ? WHERE id = ?`,
      [reviewer, note || '审核未通过', video.id]
    );
    await pool.execute(
      'INSERT INTO vd_review_logs (video_id, user_id, action, reviewer, note) VALUES (?, ?, ?, ?, ?)',
      [video.id, video.user_id, 'reject', reviewer, note || '']
    );
  } catch (err) {
    console.error(`审核${approved ? '通过' : '拒绝'}失败:`, err);
    return respond(500, { code: 500, msg: '审核操作失败，请重试' });
  }

  // 拒绝分支：立即响应，删本地文件与站内信异步收尾
  console.log(`[审核 ${video.id}] 拒绝完成，返回响应`);
  respond(200, {
    code: 200,
    msg: '已拒绝，本地视频已删除',
    videoId: video.id,
    status: 2
  });

  setImmediate(async () => {
    deletePendingFiles(video);
    const title = video.title || '未命名视频';
    await addInboxMessage(
      video.user_id, 'review_rejected',
      `视频审核未通过：${title}`,
      `您投稿的视频《${title}》未通过审核，本地文件已删除。${note ? `\n未通过原因：${note}` : ''}`,
      video.id
    ).catch(e => console.error('写入审核未通过站内信失败:', e.message));
  });
}

// 审核通过：传 OSS、改数据库、删本地、通知用户
app.post('/api/admin/review/:id/approve', requireAdminKey, (req, res) => {
  // 必须捕获：否则 async 函数抛错会成为未处理的 Promise 拒绝，Node 24 下直接崩溃
  handleReviewDecision(req, res, true).catch(err => {
    console.error('审核通过路由未捕获异常:', err);
    if (!res.headersSent && !res.writableEnded) {
      res.status(500).json({ code: 500, msg: '审核操作失败，请重试' });
    }
  });
});

// 审核拒绝：直接删本地、改数据库、通知用户
app.post('/api/admin/review/:id/reject', requireAdminKey, (req, res) => {
  handleReviewDecision(req, res, false).catch(err => {
    console.error('审核拒绝路由未捕获异常:', err);
    if (!res.headersSent && !res.writableEnded) {
      res.status(500).json({ code: 500, msg: '审核操作失败，请重试' });
    }
  });
});

// ============================================================
// 封禁管理 API（本地面板调用，需管理密钥；支持 IP / ID / 混合）
// ============================================================

// 封禁：ipAddress、userId 至少提供一个；两者都提供即混合同时封禁
app.post('/api/admin/ban', requireAdminKey, async (req, res) => {
  try {
    const ipAddress = req.body?.ipAddress ? String(req.body.ipAddress).trim().slice(0, 45) : '';
    const rawUserId = req.body?.userId;
    const userId = (rawUserId !== undefined && rawUserId !== null && String(rawUserId).trim() !== '')
      ? Number(rawUserId) : null;
    const reason = String(req.body?.reason || '违反使用规则').trim().slice(0, 255) || '违反使用规则';
    const bannedBy = String(req.body?.bannedBy || '管理员').trim().slice(0, 50) || '管理员';

    if (!ipAddress && !userId) {
      return res.status(400).json({ code: 400, msg: '请提供 IP 或用户 ID 至少一个参数' });
    }
    if (userId !== null && (!Number.isInteger(userId) || userId <= 0)) {
      return res.status(400).json({ code: 400, msg: '用户 ID 必须为正整数' });
    }

    let expiresDate = null;
    if (req.body?.expiresAt) {
      expiresDate = new Date(req.body.expiresAt);
      if (isNaN(expiresDate.getTime()) || expiresDate.getTime() <= Date.now()) {
        return res.status(400).json({ code: 400, msg: '解封时间格式错误或已过期' });
      }
    }

    // 优先写 Redis（封禁检查全部读 Redis），再落库持久化
    const banData = JSON.stringify({
      reason,
      expires_at: expiresDate ? expiresDate.toISOString() : null,
      banned_by: bannedBy
    });
    if (ipAddress) await redis.hSet(BAN_IPS_KEY, ipAddress, banData);
    if (userId) await redis.hSet(BAN_USERS_KEY, String(userId), banData);

    // 清理同维度旧记录，避免同一 IP/用户堆积多条封禁
    if (ipAddress) await pool.execute('DELETE FROM vd_banned_entries WHERE ip_address = ?', [ipAddress]);
    if (userId) await pool.execute('DELETE FROM vd_banned_entries WHERE user_id = ?', [userId]);
    await pool.execute(
      'INSERT INTO vd_banned_entries (ip_address, user_id, reason, banned_by, expires_at) VALUES (?, ?, ?, ?, ?)',
      [ipAddress || null, userId, reason, bannedBy, expiresDate]
    );

    // 封禁即注销该用户全部登录凭据，并踢掉在线 WebSocket
    let revoked = 0;
    if (userId) revoked = await revokeUserSessions(userId);
    const kicked = kickBannedSockets({ ipAddress, userId, ban: { reason, expireDate } });
    await writeIpLog(userId, ipAddress || getClientIP(req), 'ban');

    const target = [ipAddress ? 'IP ' + ipAddress : '', userId ? '用户 ' + userId : ''].filter(Boolean).join(' + ');
    res.json({
      code: 200,
      msg: `${target} 已被封禁${revoked ? `（注销 ${revoked} 个会话）` : ''}${kicked ? `，踢出 ${kicked} 个在线连接` : ''}`,
      data: { ipAddress: ipAddress || null, userId, reason, expiresAt: expiresDate ? expiresDate.toISOString() : null }
    });
  } catch (err) {
    console.error('封禁操作失败:', err.message);
    res.status(500).json({ code: 500, msg: '封禁操作失败：' + err.message });
  }
});

// 解封：同时提供 IP 与 ID 时只解除同时匹配的混合记录，不误解除单独封禁
app.post('/api/admin/unban', requireAdminKey, async (req, res) => {
  try {
    const ipAddress = req.body?.ipAddress ? String(req.body.ipAddress).trim().slice(0, 45) : '';
    const rawUserId = req.body?.userId;
    const userId = (rawUserId !== undefined && rawUserId !== null && String(rawUserId).trim() !== '')
      ? Number(rawUserId) : null;

    if (!ipAddress && !userId) {
      return res.status(400).json({ code: 400, msg: '请提供 IP 或用户 ID 至少一个参数' });
    }
    if (userId !== null && (!Number.isInteger(userId) || userId <= 0)) {
      return res.status(400).json({ code: 400, msg: '用户 ID 必须为正整数' });
    }

    if (ipAddress && userId) {
      await pool.execute('DELETE FROM vd_banned_entries WHERE ip_address = ? AND user_id = ?', [ipAddress, userId]);
    } else if (ipAddress) {
      await pool.execute('DELETE FROM vd_banned_entries WHERE ip_address = ?', [ipAddress]);
    } else {
      await pool.execute('DELETE FROM vd_banned_entries WHERE user_id = ?', [userId]);
    }

    // 以数据库为准重建 Redis 封禁表，保证单独封禁不被误删
    await syncBannedToRedis();
    await writeIpLog(userId, ipAddress || getClientIP(req), 'unban');

    const target = [ipAddress ? 'IP ' + ipAddress : '', userId ? '用户 ' + userId : ''].filter(Boolean).join(' + ');
    res.json({ code: 200, msg: `${target} 已解封` });
  } catch (err) {
    console.error('解封操作失败:', err.message);
    res.status(500).json({ code: 500, msg: '解封操作失败：' + err.message });
  }
});

// 封禁列表
app.get('/api/admin/banned-list', requireAdminKey, async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT b.*, u.username, u.nickname,
        CASE WHEN b.expires_at IS NULL THEN '永久'
             WHEN b.expires_at > NOW() THEN CONCAT('剩余 ', TIMESTAMPDIFF(HOUR, NOW(), b.expires_at), ' 小时')
             ELSE '已过期'
        END AS status
      FROM vd_banned_entries b
      LEFT JOIN vd_users u ON b.user_id = u.id
      ORDER BY b.banned_at DESC
      LIMIT 500
    `);
    res.json({ code: 200, data: rows, pagination: { total: rows.length } });
  } catch (err) {
    console.error('获取封禁列表失败:', err.message);
    res.status(500).json({ code: 500, msg: '获取封禁列表失败' });
  }
});

// IP 操作日志（登录/注册/封禁/解封）
app.get('/api/admin/ip-logs', requireAdminKey, async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT l.*, u.username, u.nickname
      FROM vd_ip_logs l
      LEFT JOIN vd_users u ON l.user_id = u.id
      ORDER BY l.created_at DESC
      LIMIT 300
    `);
    res.json({ code: 200, data: rows, pagination: { total: rows.length } });
  } catch (err) {
    console.error('获取 IP 日志失败:', err.message);
    res.status(500).json({ code: 500, msg: '获取 IP 日志失败' });
  }
});

// ============================================================
// 站内消息 API（登录用户只能读自己的消息）
// ============================================================

// 消息列表 + 未读数
app.get('/api/messages', authenticateUser, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const [rows] = await pool.execute(
      `SELECT id, type, title, content, related_video_id, is_read, created_at
       FROM vd_messages WHERE user_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`,
      [req.userId]
    );
    const [countRows] = await pool.execute(
      'SELECT COUNT(*) AS total, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread FROM vd_messages WHERE user_id = ?',
      [req.userId]
    );
    res.json({
      code: 200,
      data: rows,
      unread_count: Number(countRows[0].unread || 0),
      pagination: { limit, offset, total: Number(countRows[0].total || 0) }
    });
  } catch (err) {
    console.error('获取站内消息失败:', err);
    res.status(500).json({ code: 500, msg: '获取消息失败' });
  }
});

// 未读数（前端轮询角标用）
app.get('/api/messages/unread-count', authenticateUser, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT COUNT(*) AS unread FROM vd_messages WHERE user_id = ? AND is_read = 0',
      [req.userId]
    );
    res.json({ code: 200, unread_count: Number(rows[0].unread || 0) });
  } catch (err) {
    console.error('获取未读消息数失败:', err);
    res.status(500).json({ code: 500, msg: '获取未读消息数失败' });
  }
});

// 标记单条已读
app.post('/api/messages/:id/read', authenticateUser, async (req, res) => {
  try {
    const [result] = await pool.execute(
      'UPDATE vd_messages SET is_read = 1 WHERE id = ? AND user_id = ?',
      [req.params.id, req.userId]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ code: 404, msg: '消息不存在' });
    }
    pushUnreadCount(req.userId);
    res.json({ code: 200, msg: '已标记为已读' });
  } catch (err) {
    console.error('标记消息已读失败:', err);
    res.status(500).json({ code: 500, msg: '操作失败' });
  }
});

// 全部标记已读
app.post('/api/messages/read-all', authenticateUser, async (req, res) => {
  try {
    const [result] = await pool.execute(
      'UPDATE vd_messages SET is_read = 1 WHERE user_id = ? AND is_read = 0',
      [req.userId]
    );
    pushUnreadCount(req.userId);
    res.json({ code: 200, msg: '已全部标记为已读', updated: result.affectedRows });
  } catch (err) {
    console.error('标记全部已读失败:', err);
    res.status(500).json({ code: 500, msg: '操作失败' });
  }
});

// 删除视频（验证是否是视频所有者）
// 删除视频文件和封面的API端点
app.delete('/api/videos/:id/files', authenticateUser, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.userId;
    
    // 先检查视频是否存在且属于当前用户
    const [videos] = await pool.execute('SELECT id, cover_path, video_path FROM vd_videos WHERE id = ? AND user_id = ?', [id, userId]);
    
    if (videos.length === 0) {
      return res.status(404).json({ code: 404, msg: '视频不存在或无权限删除' });
    }
    
    const videoInfo = videos[0];
    
    // 删除 OSS 上的封面和视频（旧本地路径会自动跳过）
    try {
      await Promise.all([
        oss.deleteByDbPath(videoInfo.cover_path),
        oss.deleteByDbPath(videoInfo.video_path)
      ]);
    } catch (fileError) {
      console.error('删除 OSS 文件失败:', fileError);
      return res.status(500).json({ code: 500, msg: '删除文件失败' });
    }
    
    res.json({ code: 200, msg: '视频文件和封面已删除' });
  } catch (error) {
    console.error('删除视频文件失败:', error);
    res.status(500).json({ code: 500, msg: '删除视频文件失败' });
  }
});

// 中断上传API端点
app.post('/api/videos/interrupt-upload', authenticateUser, (req, res) => {
  const userId = req.userId;
  console.log(`收到用户 ${userId} 的中断上传请求`);
  
  try {
    const uploadInfo = userUploads.get(userId);
    let filesToDelete = [];
    
    if (uploadInfo && uploadInfo.uploadedFiles) {
      filesToDelete = [...uploadInfo.uploadedFiles];
    }
    
    if (filesToDelete.length > 0) {
      cleanupFiles(filesToDelete);
      console.log(`已清理用户 ${userId} 的上传文件`);
    }
    
    // 只清理本地临时文件，不删除数据库里的视频记录（避免误删刚上传成功的视频）
    
    // 清除用户的上传跟踪记录
    userUploads.delete(userId);
    
    console.log(`用户 ${userId} 的上传中断处理完成`);
    res.status(200).json({ success: true, message: '上传已成功中断' });
  } catch (error) {
    console.error('处理中断上传请求时发生错误:', error);
    res.status(500).json({ success: false, message: '处理中断请求失败' });
  }
});

// 视频删除API端点
app.delete('/api/videos/:id', authenticateUser, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.userId;
    
    // 先查询视频信息（含文件路径），同时检查权限
    const [videos] = await pool.execute(
      'SELECT id, cover_path, video_path FROM vd_videos WHERE id = ? AND user_id = ?',
      [id, userId]
    );
    
    if (videos.length === 0) {
      return res.status(404).json({ code: 404, msg: '视频不存在或无权限删除' });
    }
    
    const videoInfo = videos[0];
    
    // 删除 OSS 上的封面和视频（文件删除失败不阻塞数据库删除）
    try {
      await Promise.all([
        oss.deleteByDbPath(videoInfo.cover_path),
        oss.deleteByDbPath(videoInfo.video_path)
      ]);
    } catch (fileErr) {
      console.error('删除 OSS 文件失败:', fileErr);
    }
    
    // 删除数据库记录
    await pool.execute('DELETE FROM vd_videos WHERE id = ?', [id]);
    
    // 广播视频删除消息给所有客户端
    broadcast({
      type: 'VIDEO_DELETED',
      data: {
        videoId: id
      }
    });

    // 清除视频列表缓存
    try {
      const cacheKeys = await redis.keys('vd:cache:video_list:*');
      if (cacheKeys.length > 0) await redis.del(cacheKeys);
    } catch (cacheErr) {
      // 缓存清理失败不影响主流程
    }

    res.json({ code: 200, msg: '视频已彻底删除' });
  } catch (error) {
    console.error('删除视频失败:', error);
    res.status(500).json({ code: 500, msg: '删除视频失败' });
  }
});

// 弹幕相关路由
app.get('/api/danmus', async (req, res) => {
  try {
    const { video_id } = req.query;
    
    if (!video_id) {
      return res.status(400).json({ code: 400, msg: '缺少视频ID' });
    }
    
    const [danmus] = await pool.execute(
      'SELECT * FROM vd_danmus WHERE video_id = ? ORDER BY time ASC',
      [video_id]
    );
    
    res.json({ code: 200, data: danmus });
  } catch (error) {
    console.error('获取弹幕失败:', error);
    res.status(500).json({ code: 500, msg: '获取弹幕失败' });
  }
});

app.post('/api/danmus', authenticateUser, danmakuLimiter, async (req, res) => {
  try {
    const { video_id, content, time, color = '#fff' } = req.body;
    
    if (!video_id) {
      return res.status(400).json({ code: 400, msg: '缺少视频ID' });
    }
    
    if (!content) {
      return res.status(400).json({ code: 400, msg: '弹幕内容不能为空' });
    }
    
    if (typeof time !== 'number') {
      return res.status(400).json({ code: 400, msg: '缺少弹幕时间点' });
    }
    
    await pool.execute(
      'INSERT INTO vd_danmus (video_id, user_id, content, time, color) VALUES (?, ?, ?, ?, ?)',
      [video_id, req.userId, content, time, color]
    );
    
    res.json({ code: 200, msg: '弹幕发送成功' });
  } catch (error) {
    console.error('发送弹幕失败:', error);
    res.status(400).json({ code: 400, msg: '发送弹幕失败，请重试' });
  }
});

// 评论相关路由
app.get('/api/comments', async (req, res) => {
  try {
    const { video_id } = req.query;
    
    if (!video_id) {
      return res.status(400).json({ code: 400, msg: '缺少视频ID' });
    }
    
    const [comments] = await pool.execute(
      'SELECT c.id, c.video_id, c.user_id, c.content, c.created_at, u.nickname FROM vd_comments c LEFT JOIN vd_users u ON c.user_id = u.id WHERE c.video_id = ? ORDER BY c.created_at DESC',
      [video_id]
    );
    
    res.json({ code: 200, data: comments });
  } catch (error) {
    console.error('获取评论失败:', error);
    res.status(500).json({ code: 500, msg: '获取评论失败' });
  }
});

app.post('/api/comments', authenticateUser, commentLimiter, async (req, res) => {
  try {
    const { video_id, content } = req.body;
    
    if (!video_id) {
      return res.status(400).json({ code: 400, msg: '缺少视频ID' });
    }
    
    if (!content) {
      return res.status(400).json({ code: 400, msg: '评论内容不能为空' });
    }
    
    await pool.execute(
      'INSERT INTO vd_comments (video_id, user_id, content) VALUES (?, ?, ?)',
      [video_id, req.userId, content]
    );
    
    res.json({ code: 200, msg: '评论发布成功' });
  } catch (error) {
    console.error('发布评论失败:', error);
    res.status(400).json({ code: 400, msg: '发布评论失败，请重试' });
  }
});

// Redis 会话管理（替代内存 Map）
// 会话存储在 Redis 中，键为 session:{token}，值为 JSON.stringify({userId, createdAt})
// Redis TTL 自动处理过期清理，无需 setInterval

// 生成会话token（32字节随机hex）
function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// 用户相关路由

// 用户注册
app.post('/api/users/register', async (req, res) => {
  try {
    const { username, password, nickname } = req.body;
    
    if (!username || !password || !nickname) {
      return res.status(400).json({ code: 400, msg: '用户名、密码和昵称不能为空' });
    }
    
    if (username.length < 4 || username.length > 20) {
      return res.status(400).json({ code: 400, msg: '用户名长度应在4-20个字符之间' });
    }
    
    if (password.length < 6) {
      return res.status(400).json({ code: 400, msg: '密码长度至少为6个字符' });
    }
    
    // 检查用户名是否已存在
    const [existingUsers] = await pool.execute('SELECT id FROM vd_users WHERE username = ?', [username]);
    if (existingUsers.length > 0) {
      return res.status(400).json({ code: 400, msg: '用户名已存在' });
    }
    
    // 密码加密
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // 创建用户
    const [result] = await pool.execute(
      'INSERT INTO vd_users (username, password, nickname) VALUES (?, ?, ?)',
      [username, hashedPassword, nickname]
    );
    
    await writeIpLog(result.insertId, req.clientIP || getClientIP(req), 'register');
    res.json({ code: 200, msg: '注册成功' });
  } catch (error) {
    console.error('注册失败:', error);
    res.status(500).json({ code: 500, msg: '注册失败' });
  }
});

// 用户登录
// 用户登录（带双重视角速率限制：IP + 账号）
app.post('/api/users/login', loginIpLimiter, loginAcctLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    
    if (!username || !password) {
      return res.status(400).json({ code: 400, msg: '用户名和密码不能为空' });
    }
    
    // 查找用户
    const [users] = await pool.execute('SELECT id, password, nickname FROM vd_users WHERE username = ?', [username]);
    if (users.length === 0) {
      return res.status(401).json({ code: 401, msg: '用户名或密码错误' });
    }
    
    const user = users[0];

    // 账号被封禁时，即使换 IP 也无法登录
    const userBan = await checkUserBan(user.id);
    if (userBan.isBanned) {
      return res.status(403).json({ code: 403, msg: '该账号已被封禁', banInfo: banInfoPayload(userBan, 'user') });
    }
    
    // 验证密码
    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) {
      return res.status(401).json({ code: 401, msg: '用户名或密码错误' });
    }
    
    // 防止时序攻击
    await new Promise(resolve => setTimeout(resolve, 100));
    
    // 生成会话token
    const token = generateToken();

    // 存储到 Redis（24小时 TTL）
    await redis.setex(
      `vd:session:${token}`,
      SESSION_TTL,
      JSON.stringify({
        userId: user.id,
        createdAt: Date.now()
      })
    );

    await writeIpLog(user.id, req.clientIP || getClientIP(req), 'login');

    res.json({
      code: 200,
      msg: '登录成功',
      data: {
        token,
        user: {
          id: user.id,
          username,
          nickname: user.nickname
        }
      }
    });
  } catch (error) {
    console.error('登录失败:', error);
    res.status(500).json({ code: 500, msg: '登录失败' });
  }
});

// 获取当前用户信息
// 获取当前登录用户信息 - 兼容两个端点
app.get('/api/users/current', getCurrentUser);
app.get('/api/users/profile', getCurrentUser);

// 获取当前用户信息的函数（覆盖上方定义）
async function getCurrentUser(req, res) {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      return res.status(401).json({ code: 401, msg: '未登录' });
    }

    const sessionStr = await redis.get(`vd:session:${token}`);
    if (!sessionStr) {
      return res.status(401).json({ code: 401, msg: '未登录' });
    }

    const session = JSON.parse(sessionStr);
    const userId = session.userId;
    
    // 获取用户信息
    const [users] = await pool.execute('SELECT id, username, nickname, created_at FROM vd_users WHERE id = ?', [userId]);
    if (users.length === 0) {
      return res.status(404).json({ code: 404, msg: '用户不存在' });
    }
    
    res.json({
      code: 200,
      data: users[0]
    });
  } catch (error) {
    console.error('获取用户信息失败:', error);
    res.status(500).json({ code: 500, msg: '获取用户信息失败' });
  }
}

// 用户登出
app.post('/api/users/logout', async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (token) {
      await redis.del(`vd:session:${token}`);
    }

    res.json({ code: 200, msg: '登出成功' });
  } catch (error) {
    console.error('登出失败:', error);
    res.status(500).json({ code: 500, msg: '登出失败' });
  }
});

// 验证用户是否登录的中间件 - 已在文件上方定义

// 处理404错误
app.use((req, res) => {
  res.status(404).json({ code: 404, msg: '无效请求' });
});

// 全局错误处理
app.use((err, req, res, next) => {
  console.error('服务器错误:', err);
  res.status(500).json({ code: 500, msg: '服务器内部错误' });
});

// 启动服务器
startServer();