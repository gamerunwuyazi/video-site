-- ============================================================
-- 已有数据库结构升级：vd_videos 新增审核相关字段
--
-- 用途：老库在审核功能上线前缺少下列 5 列，执行一次即可。
-- 注意：全新部署不需要执行本脚本 —— server.js 的 CREATE TABLE
--       已经包含这些列，启动时会直接按完整结构建表。
-- 执行前请备份数据库；若某列已存在，请先移除对应的 ADD COLUMN 行。
-- ============================================================

ALTER TABLE `vd_videos`
  ADD COLUMN `local_video_path` VARCHAR(500) NULL COMMENT '本地待审核视频路径',
  ADD COLUMN `local_cover_path` VARCHAR(500) NULL COMMENT '本地待审核封面路径',
  ADD COLUMN `reviewed_at` TIMESTAMP NULL COMMENT '审核时间',
  ADD COLUMN `reviewer` VARCHAR(50) NULL COMMENT '审核人',
  ADD COLUMN `review_note` VARCHAR(500) NULL COMMENT '审核备注';

-- status 取值说明（字段本身无需修改，仅备注）：
--   0 = 待审核
--   1 = 已通过可见
--   2 = 未通过
--   3 = 上传中（后台传 OSS）
