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
          <div style="margin-bottom: 1rem; display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap;">
            <label for="crfSelect" style="color: #666; font-size: 0.9rem;">压缩质量 (CRF，数值越小体积越大、上传越慢)：</label>
            <select id="crfSelect" v-model="crfValue" style="padding: 0.5rem; border: 1px solid #ddd; border-radius: 4px;">
              <option value="23">23 · 推荐 (默认)</option>
              <option value="25">25 · 高压缩</option>
              <option value="28">28 · 极致压缩</option>
            </select>
          </div>
          <div style="margin-bottom: 1rem; display: none;" id="compressProgressContainer" v-show="showCompressProgress">
            <div style="width: 100%; height: 6px; background-color: #eee; border-radius: 3px; overflow: hidden;">
              <div id="compressProgressBar" style="height: 100%; background-color: #4caf50; transition: width 0.3s ease;" :style="{ width: compressProgress + '%' }"></div>
            </div>
            <div style="text-align: center; margin-top: 5px; font-size: 0.9rem; color: #666;" id="compressProgressText">{{ compressStatus }}</div>
          </div>
          <div v-if="compressFailed" style="margin-bottom: 1rem; padding: 0.9rem 1rem; background: #fff5f5; border: 1px solid #ffccc7; border-radius: 6px; color: #a8071a; font-size: 0.9rem;">
            <div style="margin-bottom: 0.6rem;">视频压缩失败：{{ compressError }}</div>
            <div v-if="videoFile && videoFile.size <= rawUploadLimit">
              当前浏览器不支持视频压缩，可选择<button type="button" class="submit-btn" style="padding: 0.35rem 0.9rem; margin: 0 0.4rem;" @click="submitRawVideo">直接上传原文件（{{ (videoFile.size / 1048576).toFixed(1) }} MB）</button>
            </div>
            <div v-else>原文件超过 {{ rawUploadLimit / 1048576 }} MB，无法直接上传，建议换用 Chrome/Edge 浏览器或先压缩视频。</div>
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
import { api, uploadApi } from '../utils/api'
import { compressVideo } from '../utils/videoCompress'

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
      crfValue: '23',
      compressFailed: false,
      compressError: '',
      rawUploadLimit: 450 * 1024 * 1024,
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
      // 优先 WebCodecs 硬件编码；不可用时自动降级 MediaRecorder 实时录制。
      // 先读源平均码率，按 CRF 模拟出压缩后的码率与大小，再据此压缩。
      const crf = this.crfValue || '23'
      let engineLabel = ''
      this.compressStatus = `正在分析视频码率（CRF ${crf}）...`
      this.compressProgress = 5

      try {
        const result = await compressVideo(file, {
          crf,
          onEstimate: (est) => {
            const srcMbps = (est.srcBitrate / 1e6).toFixed(1)
            const tgtMbps = (est.targetBitrate / 1e6).toFixed(1)
            const estMB = (est.estimateBytes / 1048576).toFixed(1)
            this.compressStatus = `源 ${srcMbps}Mbps → CRF ${crf} 预计 ${tgtMbps}Mbps / ${estMB}MB，压缩中...`
          },
          onEngine: (engine) => {
            engineLabel = engine === 'mediarecorder' ? '（降级模式 MediaRecorder，实时录制较慢）' : ''
            if (engine === 'mediarecorder') {
              showToast('当前浏览器不支持 WebCodecs，已自动切换到 MediaRecorder 压缩（需实时录制，请耐心等待）', true)
            }
          },
          onProgress: (p) => {
            // 0-1 映射到 10-95
            this.compressProgress = Math.min(95, Math.round(10 + p * 85))
            this.compressStatus = `视频压缩中${engineLabel}: ${Math.round(p * 100)}%`
          }
        })

        // 降级路径可能输出 webm，扩展名与 MIME 以实际编码结果为准
        const ext = result.extension || 'mp4'
        const outName = file.name.replace(/\.[^.]+$/, '') + '.' + ext
        const compressedFile = new File([result.blob], outName, { type: result.type || 'video/mp4' })

        this.compressProgress = 100
        const originalMB = (file.size / 1048576).toFixed(1)
        const compressedMB = (compressedFile.size / 1048576).toFixed(1)
        const tgtMbps = (result.estimate.targetBitrate / 1e6).toFixed(1)
        const estMB = (result.estimate.estimateBytes / 1048576).toFixed(1)
        this.compressStatus = `压缩完成 ${originalMB}MB → ${compressedMB}MB${engineLabel ? ' ' + engineLabel : ''}（预估 ${estMB}MB）`
        showToast(`视频压缩完成：${originalMB}MB → ${compressedMB}MB（目标 ${tgtMbps}Mbps）`)

        return compressedFile
      } catch (err) {
        console.error('视频压缩失败:', err)
        // 不自动回退上传原文件，避免未经确认上传超大文件；由界面提供手动兜底入口
        this.compressFailed = true
        this.compressError = (err && err.message) ? err.message : '未知错误'
        showToast('视频压缩失败：' + this.compressError, true)
        throw err
      }
    },
    submitForm() {
      return this.doUpload(false)
    },
    submitRawVideo() {
      return this.doUpload(true)
    },
    async doUpload(skipCompress) {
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
        this.compressFailed = false
        this.compressError = ''
        this.showCompressProgress = !skipCompress
        this.compressProgress = 0
        this.compressStatus = '开始压缩处理...'

        const compressedCover = await this.compressCover(this.coverFile)
        const compressedVideo = skipCompress
          ? this.videoFile
          : await this.compressVideo(this.videoFile)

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
        
        // 上传走无 CDN 域名，避免大文件上传中途被 CDN 掐断
        this.currentUploadXHR.open('POST', uploadApi('/videos'))
        if (token) {
          this.currentUploadXHR.setRequestHeader('Authorization', `Bearer ${token}`)
        }
        this.currentUploadXHR.send(formData)
        
        setTimeout(() => {
          this.showBackgroundBtn = true
        }, 3000)
        
      } catch (error) {
        console.error('上传失败:', error)
        if (!this.compressFailed) {
          showToast('上传失败，请重试', true)
        }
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