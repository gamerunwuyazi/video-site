<template>
  <div>
    <Header />
    <div class="messages-container">
      <div class="messages-header">
        <h2>站内消息</h2>
        <button v-if="unreadCount > 0" class="read-all-btn" @click="markAllRead">全部标为已读</button>
      </div>

      <div v-if="!token" class="empty-state">请先登录查看站内消息</div>
      <div v-else-if="loading" class="empty-state">加载中...</div>
      <div v-else-if="messages.length === 0" class="empty-state">暂无消息</div>

      <div v-else class="message-list">
        <div
          v-for="msg in messages"
          :key="msg.id"
          class="message-item"
          :class="{ unread: !msg.is_read }"
          @click="openMessage(msg)"
        >
          <div class="message-icon">{{ msg.type === 'review_approved' ? '✓' : msg.type === 'review_rejected' ? '✕' : '✉' }}</div>
          <div class="message-body">
            <div class="message-title-row">
              <span class="message-title">{{ msg.title }}</span>
              <span v-if="!msg.is_read" class="unread-dot"></span>
            </div>
            <div class="message-content">{{ msg.content }}</div>
            <div class="message-time">{{ formatTime(msg.created_at) }}</div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
import Header from '../components/Header.vue'
import { showToast } from '../composables/useToast'
import { api } from '../utils/api'

export default {
  name: 'Messages',
  components: { Header },
  data() {
    return {
      messages: [],
      unreadCount: 0,
      loading: false
    }
  },
  computed: {
    token() {
      return localStorage.getItem('authToken')
    }
  },
  mounted() {
    if (this.token) this.fetchMessages()
    // 收到 WS 实时推送的新消息时刷新列表
    this.onNewMessage = () => this.fetchMessages()
    window.addEventListener('inbox-new-message', this.onNewMessage)
  },
  beforeUnmount() {
    if (this.onNewMessage) window.removeEventListener('inbox-new-message', this.onNewMessage)
  },
  methods: {
    async fetchMessages() {
      this.loading = true
      try {
        const response = await fetch(api('/messages?limit=50'), {
          headers: { Authorization: `Bearer ${this.token}` }
        })
        const data = await response.json()
        if (data.code === 200) {
          this.messages = data.data || []
          this.unreadCount = data.unread_count || 0
        } else if (data.code === 401) {
          showToast('登录已过期，请重新登录', true)
          this.$router.push('/login')
        } else {
          showToast(data.msg || '获取消息失败', true)
        }
      } catch (error) {
        console.error('获取消息失败:', error)
        showToast('获取消息失败，请重试', true)
      } finally {
        this.loading = false
      }
    },
    async markRead(msg) {
      if (msg.is_read) return
      try {
        const response = await fetch(api(`/messages/${msg.id}/read`), {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.token}` }
        })
        const data = await response.json()
        if (data.code === 200) {
          msg.is_read = 1
          this.unreadCount = Math.max(0, this.unreadCount - 1)
        }
      } catch (error) {
        console.error('标记已读失败:', error)
      }
    },
    async markAllRead() {
      try {
        const response = await fetch(api('/messages/read-all'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.token}` }
        })
        const data = await response.json()
        if (data.code === 200) {
          this.messages.forEach(m => { m.is_read = 1 })
          this.unreadCount = 0
          showToast('已全部标记为已读')
        }
      } catch (error) {
        console.error('标记全部已读失败:', error)
      }
    },
    async openMessage(msg) {
      await this.markRead(msg)
      // 通过审核的消息可以直接跳转到视频
      if (msg.type === 'review_approved' && msg.related_video_id) {
        this.$router.push(`/player/${msg.related_video_id}`)
      }
    },
    formatTime(value) {
      if (!value) return ''
      const d = new Date(value)
      return isNaN(d.getTime()) ? value : d.toLocaleString('zh-CN')
    }
  }
}
</script>

<style scoped>
.messages-container {
  max-width: 800px;
  margin: 2rem auto;
  padding: 0 1rem;
}
.messages-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 1rem;
}
.messages-header h2 { margin: 0; }
.read-all-btn {
  background: #00a1d6;
  color: #fff;
  border: none;
  border-radius: 20px;
  padding: 0.5rem 1rem;
  cursor: pointer;
}
.message-list { display: flex; flex-direction: column; gap: 0.75rem; }
.message-item {
  display: flex;
  gap: 1rem;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 1rem;
  cursor: pointer;
  transition: box-shadow 0.2s;
}
.message-item:hover { box-shadow: 0 2px 12px rgba(0,0,0,0.08); }
.message-item.unread { border-left: 4px solid #00a1d6; background: #f5fcff; }
.message-icon {
  flex: 0 0 36px;
  height: 36px;
  border-radius: 50%;
  background: #e5f5fd;
  color: #00a1d6;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: bold;
}
.message-body { flex: 1; min-width: 0; }
.message-title-row { display: flex; align-items: center; gap: 0.5rem; }
.message-title { font-weight: bold; }
.unread-dot { width: 8px; height: 8px; border-radius: 50%; background: #f56c6c; }
.message-content { margin-top: 0.4rem; color: #555; white-space: pre-wrap; word-break: break-word; }
.message-time { margin-top: 0.5rem; font-size: 0.85rem; color: #999; }
.empty-state { text-align: center; padding: 4rem 1rem; color: #999; }
</style>
