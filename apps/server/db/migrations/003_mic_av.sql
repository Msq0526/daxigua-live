-- 连麦音视频通路（AV）：streamKey 直接复用 mic_applications.id
-- 正常 id 由 genId("mic_") 生成、自带 mic_ 前缀，即契约中的 mic_<applicationId>。
-- 推流路径 = <streamKey>（RTMP/WHIP 任意名推到 MediaMTX all_others），
-- HLS 拉流 = /hls/<streamKey>/index.m3u8（server 内置反代），
-- WebRTC   = <webrtcBaseUrl>/<streamKey>/{whep,whip}。
-- 全部为派生值，mic_applications 无需新增列。
-- 本迁移仅补一个覆盖 list 热查询排序（WHERE room_id + status IN + ORDER BY created_at）的索引，
-- 002 的 idx_room_status (room_id, status) 缺 created_at。
-- 执行：mysql -uroot starlive < apps/server/db/migrations/003_mic_av.sql

ALTER TABLE mic_applications
  ADD INDEX idx_room_status_created (room_id, status, created_at);
