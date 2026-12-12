import { createRouter, createWebHistory, createMemoryHistory } from 'vue-router'
import VideoList from '../views/VideoList.vue'
import VideoPlayer from '../views/VideoPlayer.vue'
import Login from '../views/Login.vue'
import Register from '../views/Register.vue'
import Upload from '../views/Upload.vue'
import Messages from '../views/Messages.vue'
import Profile from '../views/Profile.vue'

const routes = [
  {
    path: '/',
    name: 'VideoList',
    component: VideoList
  },
  {
    path: '/player/:id',
    name: 'VideoPlayer',
    component: VideoPlayer,
    props: true
  },
  {
    path: '/login',
    name: 'Login',
    component: Login
  },
  {
    path: '/register',
    name: 'Register',
    component: Register
  },
  {
    path: '/upload',
    name: 'Upload',
    component: Upload
  },
  {
    path: '/messages',
    name: 'Messages',
    component: Messages
  },
  {
    path: '/profile/:id',
    name: 'Profile',
    component: Profile,
    props: true
  }
]

// 判断是否被外部（iframe）以 iframe 嵌入
const isIframeEmbedded = window.self !== window.top

// iframe 嵌入用内存历史：跳转页面但不读/改写地址栏；否则用普通历史读地址栏
const history = isIframeEmbedded ? createMemoryHistory() : createWebHistory()

const router = createRouter({
  history,
  routes
})

export default router