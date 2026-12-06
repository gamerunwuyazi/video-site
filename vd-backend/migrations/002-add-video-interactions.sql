-- ============================================================
-- 已有数据库结构升级：点赞/收藏功能
--
-- 用途：老库增加互动表和视频计数字段。
-- 注意：全新部署不需要执行本脚本 —— server.js 的 CREATE TABLE 已包含。
-- 执行前请备份数据库；若字段已存在，请先移除对应语句。
-- ============================================================

-- 1. vd_videos 增加点赞/收藏计数字段
ALTER TABLE `vd_videos`
  ADD COLUMN `like_count` INT NOT NULL DEFAULT 0 COMMENT '点赞数',
  ADD COLUMN `favorite_count` INT NOT NULL DEFAULT 0 COMMENT '收藏数';

-- 2. 互动表：点赞/收藏合一，type 1=点赞 2=收藏
--    复合主键防重复，无需自增 id；idx_video_type_time 支撑按视频+类型+时间倒序分页
CREATE TABLE IF NOT EXISTS `vd_video_interactions` (
  `user_id` INT NOT NULL,
  `video_id` INT NOT NULL,
  `type` TINYINT NOT NULL COMMENT '1=点赞 2=收藏',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`user_id`, `video_id`, `type`),
  KEY `idx_video_type_time` (`video_id`, `type`, `created_at`),
  CONSTRAINT `fk_interaction_user` FOREIGN KEY (`user_id`) REFERENCES `vd_users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_interaction_video` FOREIGN KEY (`video_id`) REFERENCES `vd_videos` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='视频点赞收藏互动表';
