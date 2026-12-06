// Node.js 版 OSS 演示，对应你给的 Python 代码：
//   bucket.put_object_from_file("videos/ep01.mp4", "./ep01.mp4")
//   # 播放地址: https://wuyazi.oss.hk.xingk.xyz/videos/ep01.mp4
//
// 本文件只用于单独测试 OSS；网站部署只需要 server.js + package.json。
//
// 用法：
//   node oss-demo.js ./ep01.mp4                  # 上传到 videos/ep01.mp4
//   node oss-demo.js ./ep01.mp4 videos/demo.mp4  # 指定 OSS 路径
//   node oss-demo.js ./ep01.mp4 videos/demo.mp4 download # 上传后再下载验证

const OSS = require('ali-oss');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');

// 与 server.js 共用 .env.local 配置（不提交 git）
const envPath = path.join(__dirname, '.env.local');
if (fs.existsSync(envPath)) require('dotenv').config({ path: envPath });

const OSS_BUCKET = process.env.OSS_BUCKET || 'your-bucket-name';
const OSS_ENDPOINT = process.env.OSS_ENDPOINT || `https://${OSS_BUCKET}.oss.aliyuncs.com`;

const client = new OSS({
  accessKeyId: process.env.OSS_ACCESS_KEY_ID,
  accessKeySecret: process.env.OSS_ACCESS_KEY_SECRET,
  bucket: OSS_BUCKET,
  endpoint: OSS_ENDPOINT,
  cname: true,
  timeout: '120s'
});

const baseUrl = OSS_ENDPOINT.replace(/\/+$/, '');

async function main() {
  const localFile = process.argv[2] || './ep01.mp4';
  const key = process.argv[3] || `videos/${path.basename(localFile)}`;
  const mode = process.argv[4] || '';

  if (!fs.existsSync(localFile)) {
    throw new Error(`本地文件不存在: ${localFile}`);
  }

  // 存储：等价于 bucket.put_object_from_file(key, localFile)
  await client.put(key, localFile);
  console.log('上传成功');
  console.log('播放地址:', `${baseUrl}/${key}`);

  // 获取：该 Bucket 对签名 GET 返回 302，读取/下载走公网 URL
  if (mode === 'download') {
    const response = await fetch(`${baseUrl}/${key}`);
    if (!response.ok) throw new Error(`下载失败: ${response.status}`);
    const output = path.join(os.tmpdir(), `oss-download-${Date.now()}${path.extname(key)}`);
    await new Promise((resolve, reject) => {
      const writeStream = fs.createWriteStream(output);
      const stream = Readable.fromWeb(response.body);
      stream.on('error', reject);
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      stream.pipe(writeStream);
    });
    console.log('下载到本地:', output);
  }
}

main().catch((err) => {
  console.error('OSS 操作失败:', err.message);
  process.exit(1);
});
