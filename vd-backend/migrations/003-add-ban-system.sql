-- 003: 封禁系统（IP / 用户ID / 混合封禁 + IP 操作日志）
-- 老库手动执行；新库由 server.js 的 initDatabase() 自动创建，字段一次写全。

CREATE TABLE IF NOT EXISTS vd_banned_entries (
  id INT AUTO_INCREMENT PRIMARY KEY,
  ip_address VARCHAR(45) DEFAULT NULL COMMENT '被封禁 IP，可为空',
  user_id INT DEFAULT NULL COMMENT '被封禁用户 ID，可为空；与 ip_address 同时有值即混合封禁',
  reason VARCHAR(255) DEFAULT NULL COMMENT '封禁原因',
  banned_by VARCHAR(50) DEFAULT '管理员' COMMENT '操作人',
  banned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NULL DEFAULT NULL COMMENT '解封时间；NULL 表示永久',
  INDEX idx_ban_ip (ip_address),
  INDEX idx_ban_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS vd_ip_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT DEFAULT NULL,
  ip_address VARCHAR(45) NOT NULL,
  action VARCHAR(50) NOT NULL COMMENT 'login / register / ban / unban 等',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_ip_log_ip (ip_address),
  INDEX idx_ip_log_action (action)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
