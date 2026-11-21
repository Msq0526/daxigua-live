# 第二波安全修复清单(主 agent 亲手,2026-11-20)
- [x] C1 streamKey 泄漏: rooms.service.ts enrich() 改字段白名单(15 字段),列表/广场不再外泄 streamKey/streamId/playbackId —— tsc 0
- [x] C2 hook 无鉴权: stream.controller.ts 加 HMAC 签名校验(STREAM_HOOK_SECRET env,未配则旧行为) + 路径分类(mic_/ext_ 查记录存在、mix_ 服务端自管、未知路径拒绝) —— 307 全绿
- [x] M3 thumbnail DoS: rooms.controller.ts 按 IP 限流 60 次/分
- [x] L1 裸 Error: admin.service.ts adminRoomDelete 改 BizException 404
- [x] 孤儿源级联: room-store.ts deleteRoom/deleteRoomsBatch 删房间时级联删 external_sources
- [x] 僵尸 live 场次: room-reconciler.service.ts 每 15s 对账,房间非 active 的 live 场次自动封盘
- [ ] (不成立)僵尸 active 房卡建房: 一账号一房按房间总数算,不限 active —— 无需修
# 第一波(S1 agent 进行中): C3 红包/C4 mock/H1 JWT/H2 限流/H4 维护模式 + 6 medium
# 遍历泛化(M agent 进行中): 虎牙/斗鱼/抖音三 tab + CPU 自适应并发
