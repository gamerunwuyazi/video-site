<template>
  <div class="video-player-page">
    <Header />
    <div class="video-player-container">
      <div class="player-header">
        <button class="back-btn" @click="navigateBack">
          ← 返回列表
        </button>
        <h1>{{ video.title }}</h1>
      </div>

      <div class="player-wrapper">
        <video
          id="videoPlayer"
          class="video-js vjs-default-skin vjs-big-play-centered"
          preload="auto"
          playsinline
          webkit-playsinline
          x5-playsinline
          x5-video-player-type="h5"
          x5-video-player-fullscreen="false"
          x5-video-orientation="portraint"
        >
          <source :src="videoSrc" type="video/mp4">
          您的浏览器不支持HTML5视频播放
        </video>
      </div>

      <div class="danmu-controls">
        <div class="div-input-container">
          <div class="div-input" id="danmuInput" contenteditable="true" placeholder="发送弹幕..." autocomplete="danmu"></div>
        </div>
        <div class="danmu-color-picker">
          <span class="color-label">颜色:</span>
          <div class="color-options">
            <button class="color-option" data-color="#ffffff" style="background-color: #ffffff; border: 1px solid #ccc;"></button>
            <button class="color-option" data-color="#ff0000" style="background-color: #ff0000;"></button>
            <button class="color-option" data-color="#00ff00" style="background-color: #00ff00;"></button>
            <button class="color-option" data-color="#00ffff" style="background-color: #00ffff;"></button>
            <button class="color-option" data-color="#ff00ff" style="background-color: #ff00ff;"></button>
            <button class="color-option" data-color="#ffff00" style="background-color: #ffff00;"></button>
          </div>
        </div>
        <button class="danmu-send" @click="sendDanmu">发送</button>
      </div>

      <div class="video-info">
        <div class="video-meta">
          <span class="video-author" @click="goToAuthor">{{ video.nickname || '匿名用户' }}</span>
          <span class="video-date">{{ formatDate(video.created_at) }}</span>
          <button v-if="isOwner" class="video-stats-btn" @click="openInteractions">互动信息</button>
          <button v-if="isOwner" class="video-delete-btn" @click="deleteVideo">删除视频</button>
        </div>
        <div class="video-description">
          {{ video.description || '暂无描述' }}
        </div>

        <!-- 点赞 / 收藏：左边人数，右边图标；已操作图标变实心 -->
        <div class="interaction-bar">
          <button class="interaction-btn" :class="{ active: video.liked }" @click="toggleInteraction(1)">
            <span class="interaction-count">{{ formatCount(video.like_count) }}</span>
            <svg class="interaction-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path :d="video.liked ? HEART_FILLED : HEART_OUTLINE" />
            </svg>
          </button>
          <button class="interaction-btn" :class="{ active: video.favorited }" @click="toggleInteraction(2)">
            <span class="interaction-count">{{ formatCount(video.favorite_count) }}</span>
            <svg class="interaction-icon" viewBox="0 0 24 24" aria-hidden="true">
              <path :d="video.favorited ? STAR_FILLED : STAR_OUTLINE" />
            </svg>
          </button>
        </div>
      </div>

      <!-- 发布者查看互动信息弹窗 -->
      <div v-if="showInteractions" class="modal-mask" @click.self="closeInteractions">
        <div class="interaction-modal">
          <div class="modal-header">
            <h2>互动信息</h2>
            <button class="modal-close" @click="closeInteractions">×</button>
          </div>
          <div class="modal-tabs">
            <button :class="{ active: statsType === 1 }" @click="switchStatsType(1)">点赞 ({{ video.like_count || 0 }})</button>
            <button :class="{ active: statsType === 2 }" @click="switchStatsType(2)">收藏 ({{ video.favorite_count || 0 }})</button>
          </div>
          <div class="interaction-list" ref="interactionList" @scroll="onInteractionScroll">
            <div v-if="interactionLoading && interactionPage === 1" class="interaction-empty">加载中...</div>
            <div v-else-if="interactionUsers.length === 0" class="interaction-empty">暂无{{ statsType === 1 ? '点赞' : '收藏' }}记录</div>
            <template v-else>
              <div v-for="u in interactionUsers" :key="u.user_id" class="interaction-user">
                <span class="interaction-user-name" @click="goToProfile(u.user_id)">{{ u.nickname }}</span>
                <span class="interaction-user-time">{{ formatDate(u.created_at) }}</span>
              </div>
              <div v-if="interactionLoadingMore" class="interaction-empty">加载更多...</div>
              <div v-else-if="interactionHasMore" class="interaction-empty">向下滚动加载更多</div>
              <div v-else class="interaction-empty">已加载全部</div>
            </template>
          </div>
        </div>
      </div>

      <CommentSection :videoId="id" />
    </div>
  </div>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import Header from '../components/Header.vue'
import CommentSection from '../components/CommentSection.vue'
import videojs from 'video.js'
import 'video.js/dist/video-js.css'
import '../plugins/danmu'
import '../plugins/pip'
import { showToast } from '../composables/useToast'
import { resolveUrl } from '../utils/url'
import { api } from '../utils/api'

const router = useRouter()
const isIframeEmbedded = window.self !== window.top
const route = useRoute()
const id = route.params.id

// 心形 / 星形图标：空心与实心两套 path
const HEART_OUTLINE = 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z M12 20.1l1.35-1.23C17.6 14.75 20.5 11.9 20.5 8.5 20.5 6.02 18.48 4 16 4c-1.67 0-3.2.95-4 2.4C11.2 4.95 9.67 4 8 4 5.52 4 3.5 6.02 3.5 8.5c0 3.4 2.9 6.25 7.15 10.37L12 20.1z'
const HEART_FILLED = 'M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z'
const STAR_OUTLINE = 'M22 9.24l-7.19-.62L12 2 9.19 8.62 2 9.24l5.46 4.73L5.82 21 12 17.27 18.18 21l-1.63-7.03L22 9.24zM12 15.4l-4.76 2.89 1.3-5.42-4.14-3.6 5.51-.48L12 4.8l2.09 4.99 5.51.48-4.14 3.6 1.3 5.42L12 15.4z'
const STAR_FILLED = 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z'

const video = reactive({
  id: '',
  title: '加载中...',
  description: '',
  cover_path: '',
  video_path: '',
  created_at: '',
  nickname: '',
  user_id: null,
  like_count: 0,
  favorite_count: 0,
  liked: false,
  favorited: false
})
const selectedDanmuColor = ref('#ffffff')
const player = ref(null)
const danmuPlugin = ref(null)

// 互动信息弹窗状态
const showInteractions = ref(false)
const statsType = ref(1)
const interactionUsers = ref([])
const interactionPage = ref(1)
const interactionTotalPages = ref(0)
const interactionLoading = ref(false)
const interactionLoadingMore = ref(false)
const interactionList = ref(null)

const videoSrc = computed(() => resolveUrl(video.video_path))

const isOwner = computed(() => {
  const userId = localStorage.getItem('userId')
  return userId && video.user_id && Number(video.user_id) === Number(userId)
})

onMounted(() => {
  fetchVideoDetail()
  initDanmuColorPicker()
})

onBeforeUnmount(() => {
  if (player.value) {
    player.value.dispose()
  }
})

function getAuthHeaders() {
  const token = localStorage.getItem('authToken')
  return token ? { Authorization: `Bearer ${token}` } : {}
}

async function fetchVideoDetail() {
  try {
    // 带上 token，后端才能返回「我是否已点赞/收藏」，刷新或重进都保持状态
    const response = await fetch(api(`/videos/${id}`), { headers: getAuthHeaders() })
    const data = await response.json()
    if (data.code === 200) {
      Object.assign(video, data.data)
      nextTick(() => {
        initVideoPlayer()
        loadDanmus()
      })
      // 登录拦截后跳回本页：补做登录前那次点赞/收藏（10 分钟内有效）
      const pending = await consumePendingInteraction()
      if (pending) await toggleInteraction(pending)
    }
  } catch (error) {
    console.error('获取视频详情失败:', error)
  }
}

// 读取并清除「登录前想做的互动」，过期或非法数据直接丢弃
async function consumePendingInteraction() {
  let pending = null
  try {
    pending = JSON.parse(localStorage.getItem('pendingInteraction') || 'null')
  } catch (e) {
    pending = null
  }
  localStorage.removeItem('pendingInteraction')
  if (!pending || (pending.type !== 1 && pending.type !== 2)) return null
  if (!Number.isFinite(pending.ts) || Date.now() - pending.ts > 10 * 60 * 1000) return null
  return localStorage.getItem('authToken') ? pending.type : null
}

// 切换点赞/收藏：乐观更新，失败回滚
async function toggleInteraction(type) {
  const token = localStorage.getItem('authToken')
  if (!token) {
    // 记住意图，登录成功后自动回到本视频并完成这次操作
    localStorage.setItem('pendingInteraction', JSON.stringify({ type, ts: Date.now() }))
    showToast('请先登录后再操作', true)
    const redirect = route.fullPath
    router.push({ path: '/login', query: { redirect } }).catch(() => {
      // 软跳转失败时：非 iframe 用硬跳转兜底；iframe 不改地址栏，只能软跳
      if (!isIframeEmbedded) window.location.href = '/login?redirect=' + encodeURIComponent(redirect)
    })
    return
  }
  const key = type === 1 ? 'liked' : 'favorited'
  const countKey = type === 1 ? 'like_count' : 'favorite_count'
  const prevActive = video[key]
  const prevCount = video[countKey]
  video[key] = !prevActive
  video[countKey] = prevCount + (prevActive ? -1 : 1)
  try {
    const response = await fetch(api(`/videos/${id}/interactions`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAuthHeaders() },
      body: JSON.stringify({ type })
    })
    const data = await response.json()
    if (data.code !== 200) throw new Error(data.msg || '操作失败')
    // 用服务端返回的最新值校准
    video[key] = data.active
    video[countKey] = data.count
  } catch (error) {
    video[key] = prevActive
    video[countKey] = prevCount
    showToast(error.message || '操作失败，请重试', true)
  }
}

function formatCount(n) {
  const count = Number(n || 0)
  return count >= 10000 ? (count / 10000).toFixed(1) + '万' : String(count)
}

function goToAuthor() {
  if (video.user_id) router.push(`/profile/${video.user_id}`)
}

function goToProfile(userId) {
  router.push(`/profile/${userId}`)
}

// ===== 互动信息（仅发布者） =====
function openInteractions() {
  showInteractions.value = true
  switchStatsType(1)
}

function closeInteractions() {
  showInteractions.value = false
}

async function switchStatsType(type) {
  statsType.value = type
  interactionUsers.value = []
  interactionPage.value = 1
  interactionTotalPages.value = 0
  await loadInteractions(1)
}

async function loadInteractions(page, append = false) {
  const loadingKey = append ? 'interactionLoadingMore' : 'interactionLoading'
  if (page === 1) interactionLoading.value = true
  else if (append) interactionLoadingMore.value = true
  try {
    const response = await fetch(
      api(`/videos/${id}/interactions?type=${statsType.value}&page=${page}&limit=20`),
      { headers: getAuthHeaders() }
    )
    const data = await response.json()
    if (data.code !== 200) throw new Error(data.msg || '加载失败')
    if (append) interactionUsers.value.push(...data.data)
    else interactionUsers.value = data.data
    interactionPage.value = data.pagination.page
    interactionTotalPages.value = data.pagination.pages
  } catch (error) {
    showToast(error.message || '加载互动信息失败', true)
  } finally {
    if (page === 1) interactionLoading.value = false
    else if (append) interactionLoadingMore.value = false
  }
}

function onInteractionScroll(event) {
  // 滚动到底部附近时加载下一页；保持当前滚动位置由列表追加实现（不重置 scrollTop）
  const el = event.target
  if (interactionLoadingMore.value) return
  if (interactionPage.value >= interactionTotalPages.value) return
  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40) {
    loadInteractions(interactionPage.value + 1, true)
  }
}

function initVideoPlayer() {
  if (player.value) {
    player.value.dispose()
    player.value = null
  }

  const vjsPlayer = videojs('videoPlayer', {
    controls: true,
    autoplay: false,
    preload: 'metadata',
    language: 'zh-CN',
    responsive: true,
    bigPlayButton: true,
    disableContextMenu: true,
    userActions: {
      doubleClick: false
    },
    controlBar: {
      fullscreenToggle: true,
      pictureInPictureToggle: true
    },
    nativeControlsForTouch: false,
    inactivityTimeout: 3000,
    techOrder: ['html5'],
    html5: {
      nativeAudioTracks: false,
      nativeVideoTracks: false,
      nativeTextTracks: false,
      vhs: {
        enableLowInitialPlaylist: true,
        partiallyResumeEndOfStream: true
      }
    }
  })

  danmuPlugin.value = vjsPlayer.danmu()
  vjsPlayer.pip()
  player.value = vjsPlayer
}

async function loadDanmus() {
  try {
    const response = await fetch(api(`/danmus?video_id=${id}`))
    const { code, data } = await response.json()
    if (code === 200) {
      danmuPlugin.value.setDanmus(data || [])
    }
  } catch (error) {
    console.error('弹幕加载失败:', error)
    danmuPlugin.value.setDanmus([])
  }
}

function initDanmuColorPicker() {
  const colorOptions = document.querySelectorAll('.color-option')
  colorOptions.forEach(option => {
    option.addEventListener('click', () => {
      colorOptions.forEach(opt => opt.classList.remove('active'))
      option.classList.add('active')
      selectedDanmuColor.value = option.dataset.color
    })
  })
  if (colorOptions[0]) {
    colorOptions[0].classList.add('active')
  }
}

async function sendDanmu() {
  const input = document.getElementById('danmuInput')
  const content = input.textContent.trim()

  if (!content) {
    showToast('弹幕内容不能为空', true)
    return
  }

  try {
    const time = player.value ? player.value.currentTime() : 0
    const color = selectedDanmuColor.value

    const response = await fetch(api('/danmus'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': localStorage.getItem('authToken') ? `Bearer ${localStorage.getItem('authToken')}` : ''
      },
      body: JSON.stringify({
        video_id: id,
        content: content,
        time: time,
        color: color
      })
    })

    const result = await response.json()
    if (result.code === 200) {
      const newDanmu = {
        id: result.data?.id || 'temp_' + Date.now(),
        content: content,
        time: time,
        color: color,
        created_at: new Date().toISOString()
      }
      danmuPlugin.value.addDanmu(newDanmu)
      input.textContent = ''
      showToast('弹幕发送成功')
    } else if (result.code === 401 || result.code === 403) {
      showToast('登录已过期，请重新登录', true)
      router.push('/login')
    } else {
      throw new Error(result.msg)
    }
  } catch (error) {
    console.error('发送弹幕失败:', error)
    showToast('弹幕发送失败: ' + error.message, true)
  }
}

function navigateBack() {
  router.push('/')
}

function formatDate(dateString) {
  const date = new Date(dateString)
  return date.toLocaleDateString()
}

async function deleteVideo() {
  if (!confirm('确定要删除此视频吗？此操作不可撤销。')) return
  try {
    const token = localStorage.getItem('authToken')
    const response = await fetch(api(`/videos/${id}`), {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` }
    })
    const data = await response.json()
    if (data.code === 200) {
      showToast('视频已删除')
      router.push('/')
    } else if (data.code === 401 || data.code === 403) {
      showToast('登录已过期，请重新登录', true)
      router.push('/login')
    } else {
      showToast(data.msg || '删除失败', true)
    }
  } catch (error) {
    console.error('删除视频失败:', error)
    showToast('删除视频失败', true)
  }
}
</script>

<style scoped>
.video-player-page {
  background: #f0f2f5;
  min-height: 100vh;
}

.video-player-container {
  max-width: 1200px;
  margin: 0 auto;
  padding: 2rem;
}

.player-header {
  display: flex;
  align-items: center;
  margin-bottom: 2rem;
}

.back-btn {
  background: rgba(255,255,255,0.2);
  border: none;
  color: #1890ff;
  padding: 10px 20px;
  border-radius: 5px;
  cursor: pointer;
  margin-right: 1rem;
  transition: background-color 0.2s;
}

.back-btn:hover {
  background: rgba(255,255,255,0.3);
}

.player-header h1 {
  flex: 1;
  font-size: 1.5rem;
  color: #333;
}

.player-wrapper {
  position: relative;
  background-color: black;
  border-radius: 8px;
  overflow: hidden;
  margin-bottom: 2rem;
  width: 100%;
  aspect-ratio: 16 / 9;
}

.player-wrapper :deep(.video-js) {
  width: 100% !important;
  height: 100% !important;
}

.player-wrapper :deep(.vjs-tech) {
  width: 100% !important;
  height: 100% !important;
  object-fit: contain;
}

.player-wrapper :deep(.vjs-poster) {
  background-size: contain;
}

.video-info {
  background-color: white;
  padding: 1.5rem;
  border-radius: 8px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
  margin-bottom: 2rem;
}

.video-meta {
  display: flex;
  align-items: center;
  gap: 1rem;
  margin-bottom: 1rem;
  color: #666;
  font-size: 0.9rem;
}

.video-author {
  margin-right: auto;
  color: #00a1d6;
  cursor: pointer;
}

.video-author:hover {
  text-decoration: underline;
}

.video-stats-btn {
  background: #409eff;
  color: white;
  border: none;
  padding: 0.4rem 1rem;
  border-radius: 4px;
  cursor: pointer;
  font-size: 0.85rem;
  transition: background-color 0.2s;
}

.video-stats-btn:hover {
  background: #337ecc;
}

.video-delete-btn {
  background: #ff4d4f;
  color: white;
  border: none;
  padding: 0.4rem 1rem;
  border-radius: 4px;
  cursor: pointer;
  font-size: 0.85rem;
  transition: background-color 0.2s;
}

.video-delete-btn:hover {
  background: #d9363e;
}

.video-description {
  color: #333;
  line-height: 1.6;
}

/* 点赞 / 收藏按钮：左边人数，右边图标 */
.interaction-bar {
  display: flex;
  gap: 1.5rem;
  margin-top: 1.2rem;
  padding-top: 1rem;
  border-top: 1px solid #f0f0f0;
}

.interaction-btn {
  display: inline-flex;
  align-items: center;
  gap: 0.5rem;
  background: #f5f5f5;
  border: 1px solid #e0e0e0;
  border-radius: 20px;
  padding: 0.5rem 1rem;
  cursor: pointer;
  color: #666;
  transition: all 0.2s;
}

.interaction-btn:hover {
  background: #eef5ff;
  border-color: #00a1d6;
}

.interaction-btn.active {
  background: #fff0f0;
  border-color: #ff4d4f;
  color: #ff4d4f;
}

.interaction-count {
  font-size: 0.95rem;
  min-width: 1.5rem;
  text-align: right;
}

.interaction-icon {
  width: 22px;
  height: 22px;
  fill: currentColor;
}

/* 互动信息弹窗 */
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.interaction-modal {
  background: #fff;
  border-radius: 10px;
  width: 420px;
  max-width: 90vw;
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 1rem 1.2rem;
  border-bottom: 1px solid #eee;
}

.modal-header h2 {
  margin: 0;
  font-size: 1.1rem;
}

.modal-close {
  background: none;
  border: none;
  font-size: 1.5rem;
  cursor: pointer;
  color: #999;
  line-height: 1;
}

.modal-tabs {
  display: flex;
  border-bottom: 1px solid #eee;
}

.modal-tabs button {
  flex: 1;
  padding: 0.8rem;
  background: none;
  border: none;
  cursor: pointer;
  color: #666;
  border-bottom: 2px solid transparent;
}

.modal-tabs button.active {
  color: #00a1d6;
  border-bottom-color: #00a1d6;
  font-weight: bold;
}

.interaction-list {
  flex: 1;
  overflow-y: auto;
  min-height: 200px;
}

.interaction-user {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.7rem 1.2rem;
  border-bottom: 1px solid #f5f5f5;
}

.interaction-user-name {
  color: #333;
  cursor: pointer;
}

.interaction-user-name:hover {
  color: #00a1d6;
}

.interaction-user-time {
  color: #999;
  font-size: 0.8rem;
}

.interaction-empty {
  text-align: center;
  color: #999;
  padding: 1.5rem;
  font-size: 0.9rem;
}

.danmu-controls {
  display: flex;
  gap: 1rem;
  align-items: center;
  background: #fff;
  padding: 0.8rem 1rem;
  border-radius: 8px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
  margin-bottom: 2rem;
}

.div-input-container {
  flex: 1;
  position: relative;
  min-width: 200px;
}

.div-input {
  width: 100%;
  padding: 0.5rem;
  border: 1px solid #ddd;
  border-radius: 4px;
  background: white;
  color: #333;
  font-size: 14px;
  outline: none;
  transition: border-color 0.3s;
  min-height: 36px;
  font-family: inherit;
  resize: none;
  overflow: hidden;
  line-height: 1.5;
  box-sizing: border-box;
}

.div-input:focus {
  border-color: #1890ff;
}

.div-input:empty:before {
  content: attr(placeholder);
  color: #999;
  pointer-events: none;
}

.danmu-color-picker {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.color-label {
  font-size: 14px;
  color: #333;
}

.color-options {
  display: flex;
  gap: 5px;
}

.color-option {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  cursor: pointer;
  border: 2px solid transparent;
  transition: all 0.2s ease;
}

.color-option:hover {
  transform: scale(1.1);
}

.color-option.active {
  border-color: #333;
  box-shadow: 0 0 0 2px #fff, 0 0 0 4px #333;
}

.danmu-send {
  padding: 0.5rem 1rem;
  background: #00a1d6;
  color: white;
  border: none;
  border-radius: 4px;
  cursor: pointer;
  transition: background-color 0.2s;
}

.danmu-send:hover:not(:disabled) {
  background: #008cc3;
}

.danmu-send:disabled {
  background: #444;
  cursor: not-allowed;
}

.vjs-big-play-button {
  position: absolute !important;
  top: 50% !important;
  left: 50% !important;
  transform: translate(-50%, -50%) !important;
  margin: 0 !important;
  z-index: 100 !important;
}

@media (max-width: 768px) {
  .video-player-container {
    padding: 1rem;
  }

  .danmu-controls {
    flex-wrap: wrap;
  }

  .div-input-container {
    min-width: 100%;
  }

  .player-header {
    flex-direction: column;
    align-items: flex-start;
  }

  .back-btn {
    margin-bottom: 1rem;
  }
}
</style>

<style>
@keyframes vjs-danmu-move {
  0% {
    left: 100%;
    opacity: 0;
  }
  5% {
    opacity: 0.9;
  }
  95% {
    opacity: 0.9;
  }
  100% {
    left: -100%;
    opacity: 0;
  }
}
</style>