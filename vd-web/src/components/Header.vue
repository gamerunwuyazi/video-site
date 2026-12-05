<template>
  <header class="header">
    <h1>视频分享平台</h1>
    <div style="display: flex; gap: 1rem;">
      <button
        v-if="currentUser"
        class="upload-btn msg-btn"
        @click="navigateToMessages"
      >
        消息<span v-if="unreadCount > 0" class="badge">{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
      </button>
      <button 
        v-if="!currentUser" 
        id="loginBtn" 
        class="upload-btn" 
        @click="navigateToLogin"
      >
        登录
      </button>
      <button 
        v-else 
        id="loginBtn" 
        class="upload-btn" 
        @click="logout"
      >
        退出登录
      </button>
      <button class="upload-btn" @click="navigateToUpload">上传视频</button>
    </div>
  </header>
</template>

<script>
import { showToast } from '../composables/useToast'
import { api } from '../utils/api'
import ws from '../utils/ws'

export default {
  name: 'Header',
  data() {
    return {
      currentUser: null,
      unreadCount: 0,
      pollTimer: null,
      unsubscribeWs: null,
      wsConnected: false
    }
  },
  mounted() {
    this.unsubscribeWs = ws.subscribe(this.onWsMessage)
    this.checkLoginStatus()
    // WS 不可用时的低频兜底；WS 连上后会清掉
    this.pollTimer = setInterval(() => {
      if (!this.wsConnected) this.fetchUnreadCount()
    }, 60000)
  },
  beforeUnmount() {
    if (this.pollTimer) clearInterval(this.pollTimer)
    if (this.unsubscribeWs) this.unsubscribeWs()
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
        
        if (data.code === 200 && data.data) {
          this.currentUser = data.data
          this.fetchUnreadCount()
          // 登录后建立 WS 连接，实时接收站内消息
          ws.connect(token)
        } else {
          this.currentUser = null
          this.unreadCount = 0
          ws.disconnect()
        }
      } catch (error) {
        console.error('检查登录状态失败:', error)
        this.currentUser = null
      }
    },
    onWsMessage(message) {
      if (!message || !message.type) return
      if (message.type === '__CONNECTED__') {
        this.wsConnected = true
        // WS 已连通，停止兜底轮询并立即校准未读数
        if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null }
        this.fetchUnreadCount()
        return
      }
      if (message.type === '__DISCONNECTED__') {
        this.wsConnected = false
        // 断线恢复低频兜底轮询
        if (!this.pollTimer) this.pollTimer = setInterval(() => this.fetchUnreadCount(), 60000)
        return
      }
      if (message.type === 'NEW_MESSAGE') {
        // 重新拉取未读数，避免重复推送造成计数偏差
        this.fetchUnreadCount()
        const title = message.data?.title || '您有一条新站内消息'
        showToast(title)
        // 若正在消息页，让其刷新列表
        window.dispatchEvent(new CustomEvent('inbox-new-message', { detail: message.data }))
      }
    },
    async fetchUnreadCount() {
      const token = localStorage.getItem('authToken')
      if (!token) return
      try {
        const response = await fetch(api('/messages/unread-count'), {
          headers: { Authorization: `Bearer ${token}` }
        })
        const data = await response.json()
        if (data.code === 200) this.unreadCount = data.unread_count || 0
      } catch (error) {
        // 轮询失败不打扰用户
      }
    },
    navigateToMessages() {
      this.$router.push('/messages')
    },
    navigateToLogin() {
      this.$router.push('/login')
    },
    async logout() {
      try {
        const token = localStorage.getItem('authToken')
        const response = await fetch(api('/users/logout'), {
          method: 'POST',
          headers: {
            'Authorization': token ? `Bearer ${token}` : ''
          }
        })
        
        localStorage.removeItem('authToken')
        localStorage.removeItem('userId')
        ws.disconnect()
        this.currentUser = null
        this.unreadCount = 0
        showToast('已退出登录')
        this.$router.push('/')
      } catch (error) {
        console.error('退出登录失败:', error)
        localStorage.removeItem('authToken')
        localStorage.removeItem('userId')
        ws.disconnect()
        this.currentUser = null
        this.unreadCount = 0
        showToast('已退出登录')
        this.$router.push('/')
      }
    },
    navigateToUpload() {
      if (!this.currentUser) {
        showToast('请先登录后再上传视频', true)
        this.$router.push('/login')
        return
      }
      
      this.$router.push('/upload')
    }
  }
}
</script>

<style scoped>
.header {
  background: #00a1d6;
  color: white;
  padding: 1rem 2rem;
  display: flex;
  justify-content: space-between;
  align-items: center;
  box-shadow: 0 2px 10px rgba(0,0,0,0.1);
  position: sticky;
  top: 0;
  z-index: 100;
}

.upload-btn {
  background: #fff;
  color: #00a1d6;
  padding: 0.8rem 1.5rem;
  border-radius: 25px;
  border: none;
  cursor: pointer;
  font-weight: bold;
  transition: transform 0.2s, box-shadow 0.2s;
}

.upload-btn:hover {
  transform: scale(1.05);
  box-shadow: 0 4px 12px rgba(0,161,214,0.3);
}

.msg-btn { position: relative; }
.badge {
  position: absolute;
  top: -8px;
  right: -8px;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: #f56c6c;
  color: #fff;
  font-size: 12px;
  line-height: 18px;
  text-align: center;
}

@media (max-width: 768px) {
  .header {
    padding: 1rem;
  }
  
  .upload-btn {
    padding: 0.6rem 1.2rem;
    font-size: 0.9rem;
  }
}
</style>
