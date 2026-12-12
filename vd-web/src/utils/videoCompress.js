/**
 * 基于浏览器原生 WebCodecs 的视频压缩（经 Mediabunny 编排）。
 * Mediabunny 采用动态导入，仅在用户真正压缩视频时才加载，不拖慢首屏。
 *
 * 策略：先读取源视频平均码率，按用户 CRF 模拟计算压缩后的码率与大小，
 * 再以该码率为目标压缩；实际输出与模拟值偏差过大时自动微调码率重压一次。
 * 不再使用固定大小的硬上限。
 */

// 音频统一转 AAC 96kbps（体积可控、兼容性好）
const AUDIO_BITRATE = 96000
// 容器（moov 索引等）固定开销预留 1MB
const CONTAINER_RESERVE = 1024 * 1024

// CRF 模型锚点：CRF 23 时压缩后码率约为源平均码率的 50%；
// x264 经验规律「CRF 每 +6，码率约减半」，故 ratio = BASE_RATIO * 2^(-(crf-23)/6)
const BASE_CRF = 23
const BASE_RATIO = 0.5

// 码率安全边界（1080P 下 12Mbps 已属高画质，200kbps 为下限）
const MIN_BITRATE = 200_000
const MAX_BITRATE = 12_000_000

// 实际输出与模拟值偏差超过该比例时，按模拟值反推调整码率重压一次
const ESTIMATE_TOLERANCE = 0.2
const MAX_ATTEMPTS = 2

/** CRF -> 相对源码率的压缩比（CRF 越小体积越大） */
export function crfToBitrateRatio(crf) {
  const q = Number(crf)
  const c = Number.isFinite(q) ? q : BASE_CRF
  return BASE_RATIO * Math.pow(2, -(c - BASE_CRF) / 6)
}

function clampBitrate(v) {
  return Math.max(MIN_BITRATE, Math.min(MAX_BITRATE, Math.round(v)))
}

/**
 * 用指定视频码率执行一次转码。
 */
async function encodeWithBitrate(MB, srcBlob, width, height, videoBitrate, onProgress) {
  const input = new MB.Input({ source: new MB.BlobSource(srcBlob), formats: MB.ALL_FORMATS })
  const output = new MB.Output({
    format: new MB.Mp4OutputFormat({ fastStart: 'in-memory' }),
    target: new MB.BufferTarget()
  })

  // 只传 bitrate，不传 quantizer —— quantizer 会覆盖 bitrate 导致体积失控
  const quality = new MB.Quality({ bitrate: videoBitrate, bitrateMode: 'variable' })

  const conversion = await MB.Conversion.init({
    input,
    output,
    video: {
      width,
      height,
      fit: 'fill',
      codec: 'avc',
      quality,
      forceTranscode: true,
      latencyMode: 'quality',
      keyFrameInterval: 5
    },
    audio: { codec: 'aac', quality: new MB.Quality({ bitrate: AUDIO_BITRATE }) },
    copy: false,
    showWarnings: false
  })

  if (!conversion.isValid) {
    const reasons = (conversion.discardedTracks || [])
      .map((t) => t.reason)
      .filter(Boolean)
      .join('; ')
    throw new Error('视频转码配置无效' + (reasons ? '：' + reasons : ''))
  }

  if (typeof onProgress === 'function') conversion.onProgress = onProgress
  await conversion.execute()

  const buffer = output.target.buffer
  if (!buffer || buffer.byteLength === 0) throw new Error('压缩结果为空')
  return buffer
}

/**
 * 压缩视频。
 *
 * @param {File} file 原始视频文件
 * @param {object} options
 * @param {number|string} options.crf CRF 值（质量偏好）
 * @param {(est:object)=>void} [options.onEstimate] 模拟计算完成时的回调
 * @param {(progress:number)=>void} [options.onProgress] 进度回调 0-1
 * @returns {Promise<{blob:Blob, width:number, height:number, bytes:number, estimate:object}>}
 */
export async function compressVideoWithWebCodecs(file, { crf = 23, onEstimate, onProgress } = {}) {
  if (typeof window === 'undefined' || typeof window.VideoEncoder === 'undefined') {
    throw new Error('当前浏览器不支持 WebCodecs，请使用最新版 Chrome / Edge')
  }

  const MB = await import('mediabunny')
  const canAvc = await MB.canEncodeVideo('avc')
  if (!canAvc) {
    throw new Error('当前浏览器不支持 H.264 硬件编码，请使用最新版 Chrome / Edge')
  }

  const srcBlob = new Blob([file], { type: file.type || 'video/mp4' })

  // ---- 1. 探测源信息及平均码率 ----
  const probe = new MB.Input({ source: new MB.BlobSource(srcBlob), formats: MB.ALL_FORMATS })
  const duration = await probe.computeDuration()
  const videoTrack = await probe.getPrimaryVideoTrack()
  if (!videoTrack) throw new Error('文件中未找到视频轨道')

  const srcWidth = await videoTrack.getDisplayWidth()
  const srcHeight = await videoTrack.getDisplayHeight()
  if (!srcWidth || !srcHeight) throw new Error('无法读取视频分辨率')

  // 源视频平均码率（bps）。读不到时用文件大小按时长兜底推算。
  let srcBitrate = await videoTrack.getAverageBitrate()
  if (!srcBitrate || srcBitrate <= 0 || !Number.isFinite(srcBitrate)) {
    srcBitrate = Math.max(MIN_BITRATE, Math.round((file.size * 8) / Math.max(duration, 0.1) * 0.9))
  }

  // 仅高于 1080P 才等比缩小；宽度取偶数（H.264 yuv420p 要求）
  const needScale = srcHeight > 1080
  const targetHeight = needScale ? 1080 : srcHeight
  const targetWidth = needScale
    ? Math.max(2, Math.round((srcWidth * 1080 / srcHeight) / 2) * 2)
    : srcWidth
  // 缩放后像素变少，按像素比例降低目标码率，避免 4K→1080P 仍用高码率
  const pixelRatio = (targetWidth * targetHeight) / (srcWidth * srcHeight)

  // ---- 2. 模拟计算压缩后的码率与大小 ----
  const ratio = crfToBitrateRatio(crf)
  let targetBitrate = clampBitrate(srcBitrate * ratio * pixelRatio)
  const audioBytes = (AUDIO_BITRATE * duration) / 8
  const estimateBytes = (targetBitrate * duration) / 8 + audioBytes + CONTAINER_RESERVE

  const estimate = {
    srcBitrate,
    targetBitrate,
    estimateBytes,
    ratio,
    duration,
    width: targetWidth,
    height: targetHeight
  }
  if (typeof onEstimate === 'function') onEstimate(estimate)

  // ---- 3. 按模拟码率压缩；偏差过大时按模拟值微调一次 ----
  let buffer = null
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const scaledProgress = typeof onProgress === 'function'
      ? (p) => onProgress(Math.max(0, Math.min(1, p)) / MAX_ATTEMPTS + attempt / MAX_ATTEMPTS)
      : undefined

    buffer = await encodeWithBitrate(MB, srcBlob, targetWidth, targetHeight, targetBitrate, scaledProgress)

    if (attempt === 0 && duration > 0) {
      const deviation = (buffer.byteLength - estimateBytes) / Math.max(estimateBytes, 1)
      if (Math.abs(deviation) > ESTIMATE_TOLERANCE) {
        // 实际偏大 -> 降码率；实际偏小 -> 升码率，使其贴近模拟值
        const adjust = Math.max(0.5, Math.min(1.6, estimateBytes / Math.max(buffer.byteLength, 1)))
        targetBitrate = clampBitrate(targetBitrate * adjust)
        continue
      }
    }
    break
  }

  estimate.targetBitrate = targetBitrate
  estimate.actualBytes = buffer.byteLength

  return {
    blob: new Blob([buffer], { type: 'video/mp4' }),
    width: targetWidth,
    height: targetHeight,
    bytes: buffer.byteLength,
    estimate
  }
}
