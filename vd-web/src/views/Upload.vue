<template>
  <div class="upload-container">
    <Header />
    <div class="upload-content">
      <div class="upload-form-container">
        <h2>上传新视频</h2>
        <form id="uploadForm" enctype="multipart/form-data">
          <div style="margin-bottom: 1rem;">
            <input type="text" name="title" v-model="formData.title" placeholder="视频标题" style="width: 100%; padding: 0.8rem; border: 1px solid #ddd; border-radius: 4px;" autocomplete="off">
          </div>
          <div style="margin-bottom: 1rem;">
            <textarea name="description" v-model="formData.description" placeholder="视频描述" style="width: 100%; height: 100px; padding: 0.8rem; border: 1px solid #ddd; border-radius: 4px;"></textarea>
          </div>
          <div style="display: flex; gap: 1rem; margin-bottom: 1.5rem;">
            <div class="drop-area" id="coverDropArea" style="flex: 1; margin-bottom: 0;" @click="triggerFileInput('cover')" @dragover.prevent @drop.prevent="handleDrop($event, 'cover')">
              <div class="icon">📷</div>
              <p>拖放封面图片到这里</p>
              <p>或者</p>
              <button type="button" class="submit-btn" style="margin-top: 1rem; background: #00a1d6; color: white;">选择图片</button>
              <input type="file" name="cover" accept="image/*" id="coverFileInput" @change="handleFileChange($event, 'cover')" autocomplete="off" style="display: none;">
              <div id="coverFileInfo" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; width: 100%; max-width: 100%; display: inline-block; box-sizing: border-box; padding: 5px 0; border: 1px solid transparent;">{{ coverFileName || '未选择文件' }}</div>
            </div>
            
            <div class="drop-area" id="videoDropArea" style="flex: 2; margin-bottom: 0;" @click="triggerFileInput('video')" @dragover.prevent @drop.prevent="handleDrop($event, 'video')">
              <div class="icon">🎬</div>
              <p>拖放视频文件到这里</p>
              <p>或者</p>
              <button type="button" class="submit-btn" style="margin-top: 1rem; background: #00a1d6; color: white;">选择视频</button>
              <input type="file" name="video" accept="video/*" id="videoFileInput" @change="handleFileChange($event, 'video')" autocomplete="off" style="display: none;">
              <div id="videoFileInfo" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; width: 100%; max-width: 100%; display: inline-block; box-sizing: border-box; padding: 5px 0; border: 1px solid transparent;">{{ videoFileName || '未选择文件' }}</div>
            </div>
          </div>
          <div style="margin-bottom: 1rem; display: none;" id="compressProgressContainer" v-show="showCompressProgress">
            <div style="width: 100%; height: 6px; background-color: #eee; border-radius: 3px; overflow: hidden;">
              <div id="compressProgressBar" style="height: 100%; background-color: #4caf50; transition: width 0.3s ease;" :style="{ width: compressProgress + '%' }"></div>
            </div>
            <div style="text-align: center; margin-top: 5px; font-size: 0.9rem; color: #666;" id="compressProgressText">{{ compressStatus }}</div>
          </div>
          <div style="margin-bottom: 1rem; display: none;" id="progressContainer" v-show="showProgress">
            <div style="width: 100%; height: 6px; background-color: #eee; border-radius: 3px; overflow: hidden;">
              <div id="progressBar" style="height: 100%; background-color: #00a1d6; transition: width 0.3s ease;" :style="{ width: progress + '%' }"></div>
            </div>
            <div style="text-align: center; margin-top: 5px; font-size: 0.9rem; color: #666;" id="progressText">{{ progress }}%</div>
          </div>
          <div class="modal-actions">
            <button type="button" id="backgroundUploadBtn" class="cancel-btn" style="display: none; margin-right: auto;" v-show="showBackgroundBtn" @click="backgroundUpload">后台上传</button>
            <button type="button" class="submit-btn" @click="submitForm" :disabled="isSubmitting">
              {{ isSubmitting ? '处理中...' : '提交' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<script>
import Header from '../components/Header.vue'
import { showToast } from '../composables/useToast'
import { api } from '../utils/api'

// CDN 全部走 jsDelivr（国内访问稳定）
const FFMPEG_MODULE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.10/+esm'
const UTIL_MODULE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.1/+esm'
const CORE_RAW = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm'

// 自包含的 worker 脚本（内联了 const.js、errors.js 的依赖，避免 blob 内部相对路径解析失败）
const workerSource = `
const CORE_VERSION = "0.12.6";
const CORE_URL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@" + CORE_VERSION + "/dist/umd/ffmpeg-core.js";
var FFMessageType;
(function (FFMessageType) {
  FFMessageType.LOAD = "LOAD";
  FFMessageType.EXEC = "EXEC";
  FFMessageType.WRITE_FILE = "WRITE_FILE";
  FFMessageType.READ_FILE = "READ_FILE";
  FFMessageType.DELETE_FILE = "DELETE_FILE";
  FFMessageType.RENAME = "RENAME";
  FFMessageType.CREATE_DIR = "CREATE_DIR";
  FFMessageType.LIST_DIR = "LIST_DIR";
  FFMessageType.DELETE_DIR = "DELETE_DIR";
  FFMessageType.ERROR = "ERROR";
  FFMessageType.DOWNLOAD = "DOWNLOAD";
  FFMessageType.PROGRESS = "PROGRESS";
  FFMessageType.LOG = "LOG";
  FFMessageType.MOUNT = "MOUNT";
  FFMessageType.UNMOUNT = "UNMOUNT";
})(FFMessageType || (FFMessageType = {}));
const ERROR_UNKNOWN_MESSAGE_TYPE = new Error("unknown message type");
const ERROR_NOT_LOADED = new Error("ffmpeg is not loaded");
const ERROR_TERMINATED = new Error("called FFmpeg.terminate()");
const ERROR_IMPORT_FAILURE = new Error("failed to import ffmpeg-core.js");
let ffmpeg;
const load = async ({ coreURL: _coreURL, wasmURL: _wasmURL, workerURL: _workerURL }) => {
  const first = !ffmpeg;
  try {
    if (!_coreURL) _coreURL = CORE_URL;
    importScripts(_coreURL);
  } catch {
    if (!_coreURL) _coreURL = CORE_URL.replace('/umd/', '/esm/');
    self.createFFmpegCore = (await import(_coreURL)).default;
    if (!self.createFFmpegCore) throw ERROR_IMPORT_FAILURE;
  }
  const coreURL = _coreURL;
  const wasmURL = _wasmURL ? _wasmURL : _coreURL.replace(/\\.js$/g, ".wasm");
  const workerURL = _workerURL ? _workerURL : _coreURL.replace(/\\.js$/g, ".worker.js");
  ffmpeg = await self.createFFmpegCore({
    mainScriptUrlOrBlob: coreURL + "#" + btoa(JSON.stringify({ wasmURL, workerURL })),
  });
  ffmpeg.setLogger((data) => self.postMessage({ type: FFMessageType.LOG, data }));
  ffmpeg.setProgress((data) => self.postMessage({ type: FFMessageType.PROGRESS, data }));
  return first;
};
const exec = ({ args, timeout = -1 }) => {
  ffmpeg.setTimeout(timeout);
  ffmpeg.exec(...args);
  const ret = ffmpeg.ret;
  ffmpeg.reset();
  return ret;
};
const writeFile = ({ path, data }) => { ffmpeg.FS.writeFile(path, data); return true; };
const readFile = ({ path, encoding }) => ffmpeg.FS.readFile(path, { encoding });
const deleteFile = ({ path }) => { ffmpeg.FS.unlink(path); return true; };
const rename = ({ oldPath, newPath }) => { ffmpeg.FS.rename(oldPath, newPath); return true; };
const createDir = ({ path }) => { ffmpeg.FS.mkdir(path); return true; };
const listDir = ({ path }) => {
  const names = ffmpeg.FS.readdir(path);
  const nodes = [];
  for (const name of names) {
    const stat = ffmpeg.FS.stat(path + "/" + name);
    nodes.push({ name, isDir: ffmpeg.FS.isDir(stat.mode) });
  }
  return nodes;
};
const deleteDir = ({ path }) => { ffmpeg.FS.rmdir(path); return true; };
const mount = ({ fsType, options, mountPoint }) => {
  const fs = ffmpeg.FS.filesystems[fsType];
  if (!fs) return false;
  ffmpeg.FS.mount(fs, options, mountPoint);
  return true;
};
const unmount = ({ mountPoint }) => { ffmpeg.FS.unmount(mountPoint); return true; };
self.onmessage = async ({ data: { id, type, data: _data } }) => {
  const trans = [];
  let data;
  try {
    if (type !== FFMessageType.LOAD && !ffmpeg) throw ERROR_NOT_LOADED;
    switch (type) {
      case FFMessageType.LOAD: data = await load(_data); break;
      case FFMessageType.EXEC: data = exec(_data); break;
      case FFMessageType.WRITE_FILE: data = writeFile(_data); break;
      case FFMessageType.READ_FILE: data = readFile(_data); break;
      case FFMessageType.DELETE_FILE: data = deleteFile(_data); break;
      case FFMessageType.RENAME: data = rename(_data); break;
      case FFMessageType.CREATE_DIR: data = createDir(_data); break;
      case FFMessageType.LIST_DIR: data = listDir(_data); break;
      case FFMessageType.DELETE_DIR: data = deleteDir(_data); break;
      case FFMessageType.MOUNT: data = mount(_data); break;
      case FFMessageType.UNMOUNT: data = unmount(_data); break;
      default: throw ERROR_UNKNOWN_MESSAGE_TYPE;
    }
  } catch (e) {
    self.postMessage({ id, type: FFMessageType.ERROR, data: e.toString() });
    return;
  }
  if (data instanceof Uint8Array) trans.push(data.buffer);
  self.postMessage({ id, type, data }, trans);
};
`

export default {
  name: 'Upload',
  components: {
    Header
  },
  data() {
    return {
      formData: {
        title: '',
        description: ''
      },
      coverFile: null,
      videoFile: null,
      coverFileName: '',
      videoFileName: '',
      showProgress: false,
      showCompressProgress: false,
      showBackgroundBtn: false,
      progress: 0,
      compressProgress: 0,
      compressStatus: '准备中...',
      isSubmitting: false,
      currentUploadXHR: null
    }
  },
  mounted() {
    this.checkLoginStatus()
  },
  methods: {
    async checkLoginStatus() {
      try {
        const token = localStorage.getItem('authToken')
        const response = await fetch(api('/users/current'), {
          headers: {
            'Authorization': token ? `Bearer ${token}` : ''
          }
        })
        const data = await response.json()
        
        if (data.code !== 200 || !data.data) {
          showToast('请先登录后再上传视频', true)
          this.$router.push('/login')
        }
      } catch (error) {
        console.error('检查登录状态失败:', error)
        showToast('请先登录后再上传视频', true)
        this.$router.push('/login')
      }
    },
    triggerFileInput(type) {
      if (type === 'cover') {
        document.getElementById('coverFileInput').click()
      } else if (type === 'video') {
        document.getElementById('videoFileInput').click()
      }
    },
    handleFileChange(event, type) {
      const file = event.target.files[0]
      if (file) {
        if (type === 'cover') {
          this.coverFile = file
          this.coverFileName = this.truncateFileName(file.name)
        } else if (type === 'video') {
          this.videoFile = file
          this.videoFileName = this.truncateFileName(file.name)
        }
      }
    },
    handleDrop(event, type) {
      const file = event.dataTransfer.files[0]
      if (file) {
        if (type === 'cover' && file.type.startsWith('image/')) {
          this.coverFile = file
          this.coverFileName = this.truncateFileName(file.name)
        } else if (type === 'video' && file.type.startsWith('video/')) {
          this.videoFile = file
          this.videoFileName = this.truncateFileName(file.name)
        }
      }
    },
    truncateFileName(fileName) {
      const maxLength = 20
      if (fileName.length <= maxLength) {
        return fileName
      }
      
      const lastDotIndex = fileName.lastIndexOf('.')
      if (lastDotIndex === -1) {
        return fileName.substring(0, maxLength) + '...'
      }
      
      const extension = fileName.substring(lastDotIndex)
      const nameWithoutExtension = fileName.substring(0, lastDotIndex)
      const availableLengthForName = maxLength - extension.length - 3
      
      if (availableLengthForName <= 0) {
        return fileName.substring(0, maxLength - 3) + '...'
      }
      
      return nameWithoutExtension.substring(0, availableLengthForName) + '...' + extension
    },
    async compressCover(file) {
      if (!window.imageCompression) {
        return file
      }
      try {
        this.compressStatus = '封面图片压缩中...'
        this.compressProgress = 10
        const compressedBlob = await window.imageCompression(file, {
          maxSizeMB: 1,
          maxWidthOrHeight: 1280,
          useWebWorker: true,
          fileType: 'image/jpeg',
          initialQuality: 0.8
        })
        this.compressProgress = 20
        const compressedFile = new File([compressedBlob], file.name.replace(/\.[^.]+$/, '.jpg'), {
          type: 'image/jpeg'
        })
        return compressedFile
      } catch (err) {
        console.error('封面压缩失败，使用原图:', err)
        return file
      }
    },
    async compressVideo(file) {
      // 只压缩 4K/2K：降到 1080P、码率固定 500k；1080P 及以下直接上传原文件
      // 先用浏览器原生 Video API 读分辨率，非高分辨率无需加载 ffmpeg
      let srcWidth = 0
      let srcHeight = 0
      try {
        const videoInfo = await new Promise((resolve, reject) => {
          const v = document.createElement('video')
          v.preload = 'metadata'
          v.muted = true
          const url = URL.createObjectURL(file)
          v.onloadedmetadata = () => {
            URL.revokeObjectURL(url)
            resolve({ width: v.videoWidth, height: v.videoHeight })
          }
          v.onerror = () => {
            URL.revokeObjectURL(url)
            reject(new Error('视频信息读取失败'))
          }
          v.src = url
        })
        srcWidth = videoInfo.width
        srcHeight = videoInfo.height
      } catch (e) {
        console.warn('无法通过 Video API 读取尺寸，跳过压缩:', e)
        return file
      }

      // 1080P 及以下不压缩，直接上传原文件
      if (!srcHeight || srcHeight <= 1080) {
        return file
      }

      try {
        this.compressStatus = '加载 ffmpeg.wasm 引擎...'
        this.compressProgress = 5

        const FFmpegModule = await import(/* @vite-ignore */ FFMPEG_MODULE)
        const UtilModule = await import(/* @vite-ignore */ UTIL_MODULE)
        const { FFmpeg } = FFmpegModule
        const { fetchFile, toBlobURL } = UtilModule

        const ffmpeg = new FFmpeg()

        ffmpeg.on('progress', ({ progress: p }) => {
          const percent = Math.round(p * 80) + 15
          this.compressProgress = Math.min(percent, 95)
          this.compressStatus = `视频压缩中: ${Math.round(p * 100)}%`
        })

        // 收集日志用于探测原视频信息
        const logLines = []
        ffmpeg.on('log', ({ message }) => logLines.push(message))

        this.compressStatus = '加载 ffmpeg 核心...'
        this.compressProgress = 10

        const workerBlob = new Blob([workerSource], { type: 'text/javascript' })
        const workerBlobUrl = URL.createObjectURL(workerBlob)
        const [coreBlobUrl, wasmBlobUrl] = await Promise.all([
          toBlobURL(`${CORE_RAW}/ffmpeg-core.js`, 'text/javascript'),
          toBlobURL(`${CORE_RAW}/ffmpeg-core.wasm`, 'application/wasm')
        ])

        await ffmpeg.load({
          classWorkerURL: workerBlobUrl,
          coreURL: coreBlobUrl,
          wasmURL: wasmBlobUrl
        })

        this.compressStatus = '分析视频信息...'
        this.compressProgress = 12

        const inputName = 'input' + this.getExtension(file.name)
        const outputName = 'output.mp4'

        await ffmpeg.writeFile(inputName, await fetchFile(file))

        this.compressStatus = '视频压缩中...'
        this.compressProgress = 15

        // 简化方案：4K/2K 缩到 1080P，视频码率固定 500k
        const targetHeight = 1080
        const TARGET_BITRATE = '500k'

        // 等比例缩放，宽度取偶数（h264 要求）
        const scaledWidth = Math.round((srcWidth * targetHeight / srcHeight) / 2) * 2

        const args = [
          '-i', inputName,
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-pix_fmt', 'yuv420p',
          '-threads', '0',
          '-vf', `scale=${scaledWidth}:${targetHeight}`,
          // 固定码率 500k（maxrate/bufsize 同值，避免波动）
          '-b:v', TARGET_BITRATE,
          '-minrate', TARGET_BITRATE,
          '-maxrate', TARGET_BITRATE,
          '-bufsize', '1000k',
          '-g', '250',
          '-keyint_min', '250',
          '-sc_threshold', '0',
          // 音频保持 96k AAC
          '-c:a', 'aac',
          '-b:a', '96k',
          '-ac', '2',
          '-movflags', '+faststart',
          '-y',
          outputName
        ]

        await ffmpeg.exec(args)

        this.compressStatus = '读取压缩结果...'
        this.compressProgress = 97

        const data = await ffmpeg.readFile(outputName)
        const compressedBlob = new Blob([data.buffer], { type: file.type || 'video/mp4' })
        const compressedFile = new File([compressedBlob], file.name, { type: file.type || 'video/mp4' })

        this.compressProgress = 100
        this.compressStatus = '视频压缩完成'

        return compressedFile
      } catch (err) {
        console.error('视频压缩失败，使用原文件:', err)
        showToast('视频压缩失败，将上传原始文件', true)
        return file
      }
    },
    async submitForm() {
      if (!this.formData.title) {
        showToast('请输入视频标题', true)
        return
      }
      
      if (!this.coverFile) {
        showToast('请选择封面图片', true)
        return
      }
      
      if (!this.videoFile) {
        showToast('请选择视频文件', true)
        return
      }
      
      try {
        this.isSubmitting = true
        this.showCompressProgress = true
        this.compressProgress = 0
        this.compressStatus = '开始压缩处理...'

        const compressedCover = await this.compressCover(this.coverFile)
        const compressedVideo = await this.compressVideo(this.videoFile)

        this.showCompressProgress = false
        this.showProgress = true
        this.progress = 0

        const formData = new FormData()
        formData.append('title', this.formData.title)
        formData.append('description', this.formData.description)
        formData.append('cover', compressedCover)
        formData.append('video', compressedVideo)
        
        const token = localStorage.getItem('authToken')
        
        this.currentUploadXHR = new XMLHttpRequest()
        this.currentUploadXHR.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) {
            this.progress = Math.round((event.loaded / event.total) * 100)
          }
        })
        
        this.currentUploadXHR.addEventListener('load', () => {
          try {
            const response = JSON.parse(this.currentUploadXHR.responseText)
            if (response.code === 200) {
              showToast(response.msg || '视频上传成功')
              this.$router.push('/')
            } else if (response.code === 401 || response.code === 403) {
              showToast('登录已过期，请重新登录', true)
              this.$router.push('/login')
            } else {
              showToast('上传失败: ' + (response.msg || '未知错误'), true)
              this.isSubmitting = false
              this.showProgress = false
            }
          } catch (error) {
            console.error('解析响应失败:', error)
            showToast('上传失败，请重试', true)
            this.isSubmitting = false
            this.showProgress = false
          }
        })
        
        this.currentUploadXHR.addEventListener('error', () => {
          showToast('上传失败，请重试', true)
          this.isSubmitting = false
          this.showProgress = false
        })
        
        this.currentUploadXHR.open('POST', api('/videos'))
        if (token) {
          this.currentUploadXHR.setRequestHeader('Authorization', `Bearer ${token}`)
        }
        this.currentUploadXHR.send(formData)
        
        setTimeout(() => {
          this.showBackgroundBtn = true
        }, 3000)
        
      } catch (error) {
        console.error('上传失败:', error)
        showToast('上传失败，请重试', true)
        this.isSubmitting = false
        this.showProgress = false
        this.showCompressProgress = false
      }
    },
    getExtension(filename) {
      const i = filename.lastIndexOf('.')
      return i !== -1 ? filename.substring(i) : '.mp4'
    },
    backgroundUpload() {
      this.showBackgroundBtn = false
      showToast('上传已移至后台')
      this.$router.push('/')
    }
  }
}
</script>

<style scoped>
.upload-container {
  min-height: 100vh;
  background: #f0f2f5;
}

.upload-content {
  max-width: 1200px;
  margin: 0 auto;
  padding: 2rem;
}

.upload-form-container {
  background: white;
  padding: 2rem;
  border-radius: 10px;
  box-shadow: 0 10px 30px rgba(0,0,0,0.1);
}

.upload-form-container h2 {
  text-align: center;
  margin-bottom: 2rem;
  color: #333;
}

.drop-area {
  border: 2px dashed #ddd;
  border-radius: 8px;
  padding: 2rem;
  text-align: center;
  cursor: pointer;
  transition: all 0.3s ease;
  background-color: #fafafa;
}

.drop-area:hover {
  border-color: #00a1d6;
  background-color: #f0f8ff;
}

.drop-area .icon {
  font-size: 3rem;
  color: #999;
  margin-bottom: 1rem;
}

.drop-area:hover .icon {
  color: #00a1d6;
}

.drop-area p {
  margin: 0.5rem 0;
  color: #666;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 1rem;
  margin-top: 1.5rem;
}

.submit-btn {
  background: #00a1d6;
  color: white;
  padding: 0.8rem 1.5rem;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.2s;
}

.submit-btn:hover:not(:disabled) {
  background: #008cc3;
}

.submit-btn:disabled {
  background: #ccc;
  cursor: not-allowed;
}

.cancel-btn {
  background: #f5f5f5;
  color: #666;
  padding: 0.8rem 1.5rem;
  border: 1px solid #ddd;
  border-radius: 6px;
  cursor: pointer;
  transition: background-color 0.2s;
}

.cancel-btn:hover {
  background: #e8e8e8;
}

@media (max-width: 768px) {
  .upload-content {
    padding: 1rem;
  }
  
  .upload-form-container {
    padding: 1.5rem;
  }
  
  .drop-area {
    padding: 1.5rem;
  }
  
  .drop-area .icon {
    font-size: 2rem;
  }
  
  .modal-actions {
    flex-direction: column;
  }
  
  .submit-btn,
  .cancel-btn {
    width: 100%;
  }
}
</style>