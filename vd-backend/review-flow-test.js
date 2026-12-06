// 本地测试脚本：验证审核 API（鉴权 / 拒绝 / 通过 / 日志 / 文件清理 / OSS）
// 仅用于开发验证，不参与部署。测试数据会在结束时清理。
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');
const AliOSS = require('ali-oss');

const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
// 与 server.js 共用 .env.local 配置（不提交 git）
const envPath = path.join(__dirname, '.env.local');
if (fs.existsSync(envPath)) require('dotenv').config({ path: envPath });
const KEY = process.env.ADMIN_SECRET_KEY;

const pool = mysql.createPool({
  host: process.env.DB_HOST, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME, charset: 'utf8mb4_unicode_ci', waitForConnections: true, connectionLimit: 2
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
let server;

async function waitForServer() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(BASE + '/api/admin/review/list', { headers: { 'X-Admin-Key': KEY } });
      if (r.status === 200) return;
    } catch (_) {}
    await sleep(250);
  }
  throw new Error('服务启动超时');
}

async function request(p, options = {}) {
  const res = await fetch(BASE + p, {
    ...options,
    headers: { 'X-Admin-Key': KEY, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) }
  });
  return { status: res.status, data: await res.json() };
}

async function makePendingVideo(suffix) {
  const username = `_review_test_${Date.now()}_${suffix}`;
  const [u] = await pool.execute(
    'INSERT INTO vd_users (username, password, nickname) VALUES (?, ?, ?)',
    [username, 'x', '测试用户']
  );
  const videoName = `${username}.mp4`;
  const coverName = `${username}.jpg`;
  const videoRel = `review-pending/videos/${videoName}`;
  const coverRel = `review-pending/covers/${coverName}`;
  fs.writeFileSync(path.join(__dirname, videoRel), Buffer.from('fake-video-content'));
  fs.writeFileSync(path.join(__dirname, coverRel), Buffer.from('fake-cover-content'));
  const [v] = await pool.execute(
    `INSERT INTO vd_videos (user_id, title, description, cover_path, video_path, status, local_video_path, local_cover_path)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    [u.insertId, `测试视频-${suffix}`, '自动化审核测试', coverRel, videoRel, videoRel, coverRel]
  );
  return { userId: u.insertId, videoId: v.insertId, videoRel, coverRel, username };
}

async function cleanup(t) {
  if (!t) return;
  await pool.execute('DELETE FROM vd_messages WHERE user_id = ?', [t.userId]);
  await pool.execute('DELETE FROM vd_review_logs WHERE video_id = ?', [t.videoId]);
  await pool.execute('DELETE FROM vd_videos WHERE id = ?', [t.videoId]);
  await pool.execute('DELETE FROM vd_users WHERE id = ?', [t.userId]);
  for (const rel of [t.videoRel, t.coverRel]) {
    const abs = path.join(__dirname, rel);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  }
}

(async () => {
  const oss = new AliOSS({
    accessKeyId: process.env.OSS_ACCESS_KEY_ID,
    accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
    bucket: process.env.OSS_BUCKET,
    endpoint: process.env.OSS_ENDPOINT || `https://${process.env.OSS_BUCKET}.oss.aliyuncs.com`,
    cname: true, timeout: '30s'
  });
  let rejectCase, approveCase, ossKeys = [];

  try {
    server = spawn('node', ['server.js'], {
      cwd: __dirname, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore'
    });
    await waitForServer();

    // 1) 密钥鉴权
    const bad = await fetch(BASE + '/api/admin/review/list', { headers: { 'X-Admin-Key': 'wrong-key' } });
    if (bad.status !== 401) throw new Error('错误密钥应返回 401，实际 ' + bad.status);
    console.log('✓ 错误密钥被拒绝 (401)');

    // 2) 准备两条待审核记录
    rejectCase = await makePendingVideo('reject');
    approveCase = await makePendingVideo('approve');
    const list = await request('/api/admin/review/list?status=0&limit=50');
    if (!list.data.data.some(v => v.id === rejectCase.videoId)) throw new Error('待审核列表缺少测试视频');
    console.log('✓ 待审核列表可见');

    // 3) 拒绝流程
    const rej = await request(`/api/admin/review/${rejectCase.videoId}/reject`, {
      method: 'POST', body: JSON.stringify({ reviewer: '测试管理员', note: '内容不合适' })
    });
    if (rej.data.code !== 200) throw new Error('拒绝失败: ' + JSON.stringify(rej.data));
    const [rejRow] = await pool.execute('SELECT status, review_note, video_path FROM vd_videos WHERE id = ?', [rejectCase.videoId]);
    if (rejRow[0].status !== 2 || rejRow[0].review_note !== '内容不合适') throw new Error('拒绝后数据库状态不对');
    if (fs.existsSync(path.join(__dirname, rejectCase.videoRel)) || fs.existsSync(path.join(__dirname, rejectCase.coverRel))) {
      throw new Error('拒绝后本地文件未删除');
    }
    const [rejLogs] = await pool.execute('SELECT action FROM vd_review_logs WHERE video_id = ?', [rejectCase.videoId]);
    if (!rejLogs.some(l => l.action === 'reject')) throw new Error('缺少拒绝记录');
    const [rejMsgs] = await pool.execute('SELECT * FROM vd_messages WHERE user_id = ? AND type = ?', [rejectCase.userId, 'review_rejected']);
    if (!rejMsgs.length || rejMsgs[0].is_read !== 0 || rejMsgs[0].related_video_id !== rejectCase.videoId ||
        !rejMsgs[0].content.includes('内容不合适')) throw new Error('拒绝后站内消息不正确');
    console.log('✓ 拒绝流程：状态=2、备注写入、本地文件删除、日志与站内消息记录');

    // 4) 通过流程（真实上传 OSS）
    const app = await request(`/api/admin/review/${approveCase.videoId}/approve`, {
      method: 'POST', body: JSON.stringify({ reviewer: '测试管理员', note: '质量合格' })
    });
    if (app.data.code !== 200) throw new Error('通过失败: ' + JSON.stringify(app.data));
    ossKeys = [new URL(app.data.videoUrl).pathname.replace(/^\/+/, ''), new URL(app.data.coverUrl).pathname.replace(/^\/+/, '')];
    const [appRow] = await pool.execute('SELECT status, video_path, cover_path FROM vd_videos WHERE id = ?', [approveCase.videoId]);
    if (appRow[0].status !== 1 || !appRow[0].video_path.startsWith('https://')) throw new Error('通过后数据库未写入 OSS 地址');
    if (fs.existsSync(path.join(__dirname, approveCase.videoRel)) || fs.existsSync(path.join(__dirname, approveCase.coverRel))) {
      throw new Error('通过后本地文件未删除');
    }
    const remote = await fetch(app.data.videoUrl);
    if (remote.status !== 200 || (await remote.text()) !== 'fake-video-content') throw new Error('OSS 内容不一致');
    const [appLogs] = await pool.execute('SELECT action FROM vd_review_logs WHERE video_id = ?', [approveCase.videoId]);
    if (!appLogs.some(l => l.action === 'approve')) throw new Error('缺少通过记录');
    const [appMsgs] = await pool.execute('SELECT * FROM vd_messages WHERE user_id = ? AND type = ?', [approveCase.userId, 'review_approved']);
    if (!appMsgs.length || appMsgs[0].is_read !== 0 || appMsgs[0].related_video_id !== approveCase.videoId ||
        !appMsgs[0].content.includes('质量合格')) throw new Error('通过后站内消息不正确');
    console.log('✓ 通过流程：上传 OSS、状态=1、地址更新、本地删除、内容一致、日志与站内消息记录');

    // 5) 未审核视频不对公众可见
    const publicDetail = await fetch(BASE + '/api/videos/' + rejectCase.videoId);
    if (publicDetail.status !== 404) throw new Error('未通过视频不应公开，实际 ' + publicDetail.status);
    console.log('✓ 未通过视频公开接口返回 404');

    // 6) 消息 API 鉴权
    const noAuth = await fetch(BASE + '/api/messages');
    if (noAuth.status !== 401) throw new Error('未登录访问消息列表应返回 401，实际 ' + noAuth.status);
    console.log('✓ 消息 API 未登录返回 401');

    console.log('\n全部审核流程测试通过');
  } catch (err) {
    console.error('测试失败:', err);
    process.exitCode = 1;
  } finally {
    if (server) server.kill('SIGTERM');
    for (const key of ossKeys) {
      try { await oss.delete(key); } catch (e) { console.error('清理 OSS 失败:', key, e.message); }
    }
    await cleanup(rejectCase);
    await cleanup(approveCase);
    await pool.end();
    console.log('测试数据已清理');
  }
})();
