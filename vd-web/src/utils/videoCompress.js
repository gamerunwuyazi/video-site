/**
 * 浏览器原生视频压缩，两条引擎路径共用一套 CRF→码率规划：
 *   1. WebCodecs（经 Mediabunny 编排）：硬件编码，快，主路径。
 *   2. MediaRecorder（canvas.captureStream 实时录制）：WebCodecs 不可用或失败时自动降级。
 *
 * 兼容性设计（针对大量用户压缩失败）：
 *   - Mediabunny 解封装失败时，改用原生 <video> 读元数据并估算码率，直接走降级路径。
 *   - 降级路径统一用 canvas.captureStream（Safari/Firefox 均支持），
 *     不再依赖多数浏览器未实现的 HTMLVideoElement.captureStream 产出视频轨。
 *   - 音轨优先从 video.captureStream 取，取不到再用 Web Audio API 提取。
 *
 * 规划逻辑：先读源视频平均码率，按用户 CRF 模拟计算压缩后的码率与大小，
 * 再以该码率为目标压缩。不使用固定大小硬上限。
 * Mediabunny 采用动态导入，仅在压缩时才加载，不拖慢首屏。
 */

const AUDIO_BITRATE = 96000
const CONTAINER_RESERVE = 1024 * 1024

// CRF 模型锚点：CRF 23 时压缩后码率约为源平均码率的 50%；
// x264 经验规律「CRF 每 +6，码率约减半」，故 ratio = BASE_RATIO * 2^(-(crf-23)/6)
const BASE_CRF = 23
const BASE_RATIO = 0.5

// 码率安全边界（1080P 下 12Mbps 已属高画质，200kbps 为下限）
const MIN_BITRATE = 200_000
const MAX_BITRATE = 12_000_000

// WebCodecs：实际输出与模拟值偏差超过该比例时，按模拟值反推调整码率重压一次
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

// ============================================================
// 探测 & 规划（两条引擎路径共用）
// ============================================================

/** 用浏览器原生 video 元素读元数据（Mediabunny 解封装失败时的兜底） */
function probeWithVideoElement(srcBlob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(srcBlob)
    const video = document.createElement('video')
    video.preload = 'metadata'
    video.muted = true
    video.playsInline = true

    const cleanup = () => {
      video.removeAttribute('src')
      video.load()
      URL.revokeObjectURL(url)
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('读取视频信息超时，浏览器可能不支持该格式'))
    }, 30000)

    video.onloadedmetadata = () => {
      clearTimeout(timer)
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
      const srcWidth = video.videoWidth
      const srcHeight = video.videoHeight
      cleanup()
      if (!srcWidth || !srcHeight) {
        reject(new Error('无法读取视频分辨率，浏览器可能不支持该格式'))
        return
      }
      const srcBitrate = duration > 0
        ? Math.max(MIN_BITRATE, Math.round((srcBlob.size * 8) / duration))
        : MIN_BITRATE
      resolve({ duration, srcWidth, srcHeight, srcBitrate })
    }
    video.onerror = () => {
      clearTimeout(timer)
      cleanup()
      reject(new Error('浏览器无法解析该视频文件，请换用 MP4(H.264) 格式'))
    }
    video.src = url
  })
}

async function probeSource(MB, file) {
  const srcBlob = new Blob([file], { type: file.type || 'video/mp4' })
  try {
    const probe = new MB.Input({ source: new MB.BlobSource(srcBlob), formats: MB.ALL_FORMATS })
    const duration = await probe.computeDuration()
    const videoTrack = await probe.getPrimaryVideoTrack()
    if (!videoTrack) throw new Error('文件中未找到视频轨道')

    const srcWidth = await videoTrack.getDisplayWidth()
    const srcHeight = await videoTrack.getDisplayHeight()
    if (!srcWidth || !srcHeight) throw new Error('无法读取视频分辨率')

    let srcBitrate = await videoTrack.getAverageBitrate()
    if (!srcBitrate || srcBitrate <= 0 || !Number.isFinite(srcBitrate)) {
      srcBitrate = Math.max(MIN_BITRATE, Math.round((file.size * 8) / Math.max(duration, 0.1) * 0.9))
    }
    return { srcBlob, duration, srcWidth, srcHeight, srcBitrate, demuxOk: true }
  } catch (e) {
    console.warn('[videoCompress] Mediabunny 探测失败，改用原生 video 元数据：', e)
    const meta = await probeWithVideoElement(srcBlob)
    return { srcBlob, ...meta, demuxOk: false }
  }
}

function buildPlan(probe, crf) {
  const { duration, srcWidth, srcHeight, srcBitrate } = probe
  const needScale = srcHeight > 1080
  const targetHeight = needScale ? 1080 : srcHeight
  const targetWidth = needScale
    ? Math.max(2, Math.round((srcWidth * 1080 / srcHeight) / 2) * 2)
    : srcWidth
  const pixelRatio = (targetWidth * targetHeight) / (srcWidth * srcHeight)

  const ratio = crfToBitrateRatio(crf)
  const targetBitrate = clampBitrate(srcBitrate * ratio * pixelRatio)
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
  return { targetWidth, targetHeight, targetBitrate, estimate }
}

// ============================================================
// 引擎一：WebCodecs（Mediabunny）
// ============================================================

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

async function runWebCodecs(MB, plan, srcBlob, onProgress) {
  let targetBitrate = plan.targetBitrate
  const estimate = { ...plan.estimate } // 副本，避免失败降级时污染原始规划
  let buffer = null

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const scaledProgress = typeof onProgress === 'function'
      ? (p) => onProgress(Math.max(0, Math.min(1, p)) / MAX_ATTEMPTS + attempt / MAX_ATTEMPTS)
      : undefined

    buffer = await encodeWithBitrate(MB, srcBlob, plan.targetWidth, plan.targetHeight, targetBitrate, scaledProgress)

    if (attempt === 0 && estimate.duration > 0) {
      const deviation = (buffer.byteLength - estimate.estimateBytes) / Math.max(estimate.estimateBytes, 1)
      if (Math.abs(deviation) > ESTIMATE_TOLERANCE) {
        const adjust = Math.max(0.5, Math.min(1.6, estimate.estimateBytes / Math.max(buffer.byteLength, 1)))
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
    type: 'video/mp4',
    extension: 'mp4',
    engine: 'webcodecs',
    width: plan.targetWidth,
    height: plan.targetHeight,
    bytes: buffer.byteLength,
    estimate
  }
}

// ============================================================
// 引擎二：MediaRecorder（实时录制降级，全浏览器兼容）
// ============================================================

/** 选一个浏览器实际支持的录制格式，优先 mp4（后端/播放器兼容性最好） */
function pickRecorderMimeType() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return ''
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ]
  for (const t of candidates) {
    try { if (MediaRecorder.isTypeSupported(t)) return t } catch (e) { /* 忽略 */ }
  }
  return ''
}

function extensionFromMime(mime) {
  return mime.indexOf('mp4') !== -1 ? 'mp4' : 'webm'
}

/**
 * 为 video 提取音频轨：
 * 1) video.captureStream() 的音频轨（Chrome/Edge 支持）
 * 2) Web Audio API createMediaElementSource（Safari/Firefox 兜底）
 */
function extractAudioTrack(video) {
  try {
    const cap = video.captureStream || video.mozCaptureStream
    if (cap) {
      const tracks = cap.call(video).getAudioTracks()
      if (tracks.length) return tracks[0]
    }
  } catch (e) { /* 继续尝试 Web Audio */ }

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) return null
    const ac = new AudioCtx()
    const source = ac.createMediaElementSource(video)
    const dest = ac.createMediaStreamDestination()
    source.connect(dest)
    if (ac.state === 'suspended') ac.resume().catch(() => {})
    // 挂在 video 上防止 AudioContext 被 GC，结束时随 video 一起释放
    video.__compressAudioCtx = ac
    const tracks = dest.stream.getAudioTracks()
    return tracks.length ? tracks[0] : null
  } catch (e) {
    return null
  }
}

async function runMediaRecorder(plan, srcBlob, onProgress) {
  const mimeType = pickRecorderMimeType()
  if (!mimeType) throw new Error('当前浏览器 MediaRecorder 无可用编码格式')

  if (typeof HTMLCanvasElement === 'undefined' || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error('当前浏览器不支持 canvas.captureStream，无法降级压缩')
  }

  const url = URL.createObjectURL(srcBlob)
  const video = document.createElement('video')
  video.src = url
  // 不预设 muted：尽量保留声音；若被自动播放策略拦截，后面再静音重试
  video.playsInline = true
  video.preload = 'auto'

  let recorder = null
  let rafId = 0
  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadeddata', resolve, { once: true })
      video.addEventListener('error', () => reject(new Error('视频加载失败，浏览器可能不支持该格式')), { once: true })
      video.load()
    })

    // 统一经 canvas 重绘再捕获：Safari/Firefox 不支持 video.captureStream 产出视频轨
    const canvas = document.createElement('canvas')
    canvas.width = plan.targetWidth
    canvas.height = plan.targetHeight
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) throw new Error('无法创建 canvas 绘图上下文')
    const stream = canvas.captureStream(30)

    const audioTrack = extractAudioTrack(video)
    if (audioTrack) stream.addTrack(audioTrack)

    const options = { mimeType, videoBitsPerSecond: plan.targetBitrate }
    if (stream.getAudioTracks().length) options.audioBitsPerSecond = AUDIO_BITRATE
    recorder = new MediaRecorder(stream, options)

    const chunks = []
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data) }
    const stopped = new Promise((resolve, reject) => {
      recorder.onstop = resolve
      recorder.onerror = (e) => reject(e.error || new Error('录制失败'))
    })

    // 逐帧绘制（缩放与原始分辨率统一走 canvas）+ 进度回报
    const tick = () => {
      if (!video.paused && !video.ended) {
        try { ctx.drawImage(video, 0, 0, plan.targetWidth, plan.targetHeight) } catch (e) { /* 忽略 */ }
      }
      if (typeof onProgress === 'function' && video.duration > 0) {
        onProgress(Math.max(0, Math.min(1, video.currentTime / video.duration)))
      }
      rafId = requestAnimationFrame(tick)
    }

    recorder.start(1000)
    tick()
    try {
      await video.play()
    } catch (e) {
      video.muted = true
      await video.play()
    }

    // MediaRecorder 为实时录制，需等视频自然播放完毕
    await new Promise((resolve, reject) => {
      const timeout = Math.max(60000, (plan.estimate.duration || 0) * 3000 + 30000)
      const timer = setTimeout(() => reject(new Error('录制超时')), timeout)
      video.addEventListener('ended', () => { clearTimeout(timer); resolve() }, { once: true })
      video.addEventListener('error', () => { clearTimeout(timer); reject(new Error('播放失败')) }, { once: true })
    })

    recorder.stop()
    await stopped

    const blob = new Blob(chunks, { type: mimeType })
    if (!blob.size) throw new Error('录制结果为空')

    const estimate = { ...plan.estimate, actualBytes: blob.size }
    return {
      blob,
      type: mimeType,
      extension: extensionFromMime(mimeType),
      engine: 'mediarecorder',
      width: plan.targetWidth,
      height: plan.targetHeight,
      bytes: blob.size,
      estimate
    }
  } finally {
    if (rafId) cancelAnimationFrame(rafId)
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop() } catch (e) { /* 忽略 */ }
    }
    video.pause()
    URL.revokeObjectURL(url)
    if (video.__compressAudioCtx) {
      try { video.__compressAudioCtx.close() } catch (e) { /* 忽略 */ }
      video.__compressAudioCtx = null
    }
  }
}

// ============================================================
// 统一入口
// ============================================================

/**
 * 压缩视频：优先 WebCodecs，不可用或失败时自动降级 MediaRecorder。
 *
 * @param {File} file 原始视频文件
 * @param {object} options
 * @param {number|string} options.crf CRF 值（质量偏好）
 * @param {(est:object)=>void} [options.onEstimate] 模拟计算完成回调
 * @param {(progress:number)=>void} [options.onProgress] 进度回调 0-1
 * @param {(engine:'webcodecs'|'mediarecorder')=>void} [options.onEngine] 实际使用引擎的回调
 * @returns {Promise<{blob:Blob, type:string, extension:string, engine:string, width:number, height:number, bytes:number, estimate:object}>}
 */
export async function compressVideo(file, { crf = 23, onEstimate, onProgress, onEngine } = {}) {
  const MB = await import('mediabunny')
  const probe = await probeSource(MB, file)
  const plan = buildPlan(probe, crf)
  if (typeof onEstimate === 'function') onEstimate({ ...plan.estimate })

  // WebCodecs 可用性检测：Mediabunny 解封装失败时直接走降级路径
  let webCodecsOk = false
  if (probe.demuxOk) {
    try {
      webCodecsOk = typeof window !== 'undefined' &&
        !!window.VideoEncoder && !!window.VideoDecoder &&
        (await MB.canEncodeVideo('avc'))
    } catch (e) {
      webCodecsOk = false
    }
  }

  if (webCodecsOk) {
    if (typeof onEngine === 'function') onEngine('webcodecs')
    try {
      return await runWebCodecs(MB, plan, probe.srcBlob, onProgress)
    } catch (e) {
      console.warn('[videoCompress] WebCodecs 压缩失败，降级到 MediaRecorder：', e)
      if (typeof onEngine === 'function') onEngine('mediarecorder')
    }
  } else {
    if (typeof onEngine === 'function') onEngine('mediarecorder')
  }

  return runMediaRecorder(plan, probe.srcBlob, onProgress)
}

// 兼容旧调用名
export async function compressVideoWithWebCodecs(file, options = {}) {
  return compressVideo(file, options)
}
