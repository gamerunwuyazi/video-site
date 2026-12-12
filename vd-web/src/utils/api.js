const apiBaseUrl = import.meta.env.VITE_RESOURCE_DOMAIN || ''
// 上传专用域名：无 CDN 直连源站，避免大文件上传途中被 CDN 掐断连接
const uploadBaseUrl = import.meta.env.VITE_UPLOAD_DOMAIN || apiBaseUrl

export function api(path) {
  if (!path.startsWith('/')) {
    path = '/' + path
  }
  return apiBaseUrl + '/api' + path
}

// 大文件上传走无 CDN 域名；未配置时自动回退到资源域名
export function uploadApi(path) {
  if (!path.startsWith('/')) {
    path = '/' + path
  }
  return uploadBaseUrl + '/api' + path
}

export default apiBaseUrl
