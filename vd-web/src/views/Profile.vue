<template>
  <div>
    <Header />
    <div class="profile-container">
      <div class="profile-header">
        <h1>{{ profileUser ? profileUser.nickname || profileUser.username : '个人主页' }}</h1>
        <p class="profile-sub" v-if="profileUser">加入时间：{{ formatDate(profileUser.created_at) }}</p>
      </div>

      <div class="profile-tabs">
        <button :class="{ active: tab === 'videos' }" @click="switchTab('videos')">我发布的视频</button>
        <button :class="{ active: tab === 'favorites' }" @click="switchTab('favorites')">我收藏的视频</button>
      </div>

      <div class="video-grid" ref="grid" @scroll="onScroll">
        <div v-if="loading && videos.length === 0" class="empty">加载中...</div>
        <div v-else-if="videos.length === 0" class="empty">
          {{ tab === 'videos' ? '还没有发布视频' : '还没有收藏视频' }}
        </div>
        <template v-else>
          <div
            v-for="video in videos"
            :key="video.id"
            class="video-item"
            @click="navigateToPlayer(video.id)"
          >
            <div class="video-thumbnail">
              <img :src="resolveUrl(video.cover_path)" :alt="video.title" />
            </div>
            <div class="video-info">
              <h3 class="video-title">{{ video.title }}</h3>
              <p class="video-description">{{ truncateDescription(video.description) }}</p>
              <div class="video-meta">
                <span class="video-author">{{ video.nickname }}</span>
                <span class="video-date">{{ formatDate(video.favorited_at || video.created_at) }}</span>
              </div>
            </div>
          </div>
        </template>
      </div>
      <div class="load-tip">
        <span v-if="loadingMore">加载更多...</span>
        <span v-else-if="hasMore">向下滚动加载更多</span>
        <span v-else-if="videos.length > 0">已加载全部</span>
      </div>
    </div>
  </div>
</template>

<script>
import Header from '../components/Header.vue'
import { resolveUrl } from '../utils/url'
import { api } from '../utils/api'

export default {
  name: 'Profile',
  components: { Header },
  data() {
    return {
      userId: this.$route.params.id,
      profileUser: null,
      tab: 'videos',
      videos: [],
      page: 1,
      totalPages: 0,
      loading: false,
      loadingMore: false
    }
  },
  computed: {
    hasMore() {
      return this.page < this.totalPages
    }
  },
  mounted() {
    this.loadProfile(1)
  },
  methods: {
    resolveUrl,
    switchTab(tab) {
      if (this.tab === tab) return
      this.tab = tab
      this.videos = []
      this.page = 1
      this.totalPages = 0
      this.loadProfile(1)
    },
    async loadProfile(page, append = false) {
      if (page === 1) this.loading = true
      else this.loadingMore = true
      try {
        const token = localStorage.getItem('authToken')
        const response = await fetch(
          api(`/users/${this.userId}/profile?tab=${this.tab}&page=${page}&limit=20`),
          { headers: token ? { Authorization: `Bearer ${token}` } : {} }
        )
        const data = await response.json()
        if (data.code === 200) {
          this.profileUser = data.data.user
          if (append) this.videos.push(...data.data.videos)
          else this.videos = data.data.videos
          this.page = data.pagination.page
          this.totalPages = data.pagination.pages
        } else {
          console.error('加载主页失败:', data.msg)
        }
      } catch (error) {
        console.error('加载主页失败:', error)
      } finally {
        this.loading = false
        this.loadingMore = false
      }
    },
    onScroll(event) {
      if (this.loadingMore || !this.hasMore) return
      const el = event.target
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 60) {
        this.loadProfile(this.page + 1, true)
      }
    },
    navigateToPlayer(videoId) {
      this.$router.push(`/player/${videoId}`)
    },
    truncateDescription(description) {
      if (!description) return ''
      return description.length > 80 ? description.substring(0, 80) + '...' : description
    },
    formatDate(dateString) {
      if (!dateString) return ''
      const date = new Date(dateString)
      return date.toLocaleDateString()
    }
  }
}
</script>

<style scoped>
.profile-container {
  max-width: 1200px;
  margin: 0 auto;
  padding: 2rem;
}

.profile-header h1 {
  margin: 0 0 0.3rem;
  font-size: 1.6rem;
}

.profile-sub {
  margin: 0 0 1.5rem;
  color: #999;
  font-size: 0.9rem;
}

.profile-tabs {
  display: flex;
  gap: 1rem;
  margin-bottom: 1.5rem;
  border-bottom: 1px solid #eee;
}

.profile-tabs button {
  padding: 0.7rem 1.2rem;
  background: none;
  border: none;
  cursor: pointer;
  color: #666;
  border-bottom: 2px solid transparent;
  font-size: 1rem;
}

.profile-tabs button.active {
  color: #00a1d6;
  border-bottom-color: #00a1d6;
  font-weight: bold;
}

.video-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: 2rem;
  max-height: 75vh;
  overflow-y: auto;
  padding-right: 0.5rem;
}

.video-item {
  background-color: white;
  border-radius: 8px;
  overflow: hidden;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
  cursor: pointer;
  transition: transform 0.3s, box-shadow 0.3s;
}

.video-item:hover {
  transform: translateY(-5px);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.15);
}

.video-thumbnail img {
  width: 100%;
  height: 180px;
  object-fit: cover;
  display: block;
}

.video-info {
  padding: 1rem;
}

.video-title {
  margin: 0 0 0.5rem;
  font-size: 1.05rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.video-description {
  color: #666;
  font-size: 0.9rem;
  line-height: 1.5;
  min-height: 2.7rem;
  margin: 0 0 0.5rem;
}

.video-meta {
  display: flex;
  justify-content: space-between;
  color: #999;
  font-size: 0.8rem;
}

.empty, .load-tip {
  grid-column: 1 / -1;
  text-align: center;
  color: #999;
  padding: 2rem;
  font-size: 0.9rem;
}

.load-tip {
  padding: 1rem;
}
</style>
