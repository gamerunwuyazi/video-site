import apiBaseUrl from './api'

// 由 HTTP(S) 资源域名推导 WS 地址：https -> wss, http -> ws
// 后端 WebSocket 挂在同一个 HTTP 服务上，路径 /ws，token 通过 query 传递（浏览器 WS 无法自定义请求头）
function buildWsUrl(token) {
  let base = apiBaseUrl
  if (!base) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    base = `${protocol}//${window.location.host}`
  }
  const wsBase = base.replace(/^https:\/\//, 'wss://').replace(/^http:\/\//, 'ws://').replace(/\/+$/, '')
  return `${wsBase}/ws?token=${encodeURIComponent(token)}`
}

let socket = null
let currentToken = null
let reconnectTimer = null
const INITIAL_DELAY = 3000
const MAX_DELAY = 60000
let reconnectDelay = INITIAL_DELAY
let failedAttempts = 0
const listeners = new Set()

function notify(message) {
  listeners.forEach(fn => {
    try { fn(message) } catch (e) { console.error('WS 监听器异常:', e) }
  })
}

function scheduleReconnect() {
  if (reconnectTimer) return
  // 指数退避：3s → 6s → 12s → ... → 60s 封顶，避免 WS 连不上时握手请求打满额度
  const delay = reconnectDelay
  reconnectDelay = Math.min(MAX_DELAY, reconnectDelay * 2)
  failedAttempts++
  console.warn(`WS 连接失败，${delay / 1000}s 后重试（第 ${failedAttempts} 次）`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (currentToken) connect(currentToken)
  }, delay)
}

function connect(token) {
  if (!token) return
  currentToken = token
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return

  try {
    socket = new WebSocket(buildWsUrl(token))
  } catch (e) {
    console.error('WS 连接创建失败:', e)
    scheduleReconnect()
    return
  }

  socket.onopen = () => {
    // 连接成功，重置退避计数
    reconnectDelay = INITIAL_DELAY
    failedAttempts = 0
    notify({ type: '__CONNECTED__' })
  }

  socket.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data)
      notify(message)
    } catch (e) {
      console.error('WS 消息解析失败:', e)
    }
  }

  socket.onclose = () => {
    socket = null
    notify({ type: '__DISCONNECTED__' })
    scheduleReconnect()
  }

  socket.onerror = () => {
    // close 事件会紧接着触发，统一在 onclose 里重连
    try { socket && socket.close() } catch (e) { /* ignore */ }
  }
}

function disconnect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
  currentToken = null
  if (socket) {
    try { socket.close() } catch (e) { /* ignore */ }
    socket = null
  }
}

// 订阅消息，返回取消订阅函数
function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function isConnected() {
  return !!socket && socket.readyState === WebSocket.OPEN
}

export { connect, disconnect, subscribe, isConnected }
export default { connect, disconnect, subscribe, isConnected }
