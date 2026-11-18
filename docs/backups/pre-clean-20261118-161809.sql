-- MySQL dump 10.13  Distrib 26.10.0, for macos15.8 (arm64)
--
-- Host: localhost    Database: starlive
-- ------------------------------------------------------
-- Server version	26.10.0

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;
SET @MYSQLDUMP_TEMP_LOG_BIN = @@SESSION.SQL_LOG_BIN;
SET @@SESSION.SQL_LOG_BIN= 0;

--
-- GTID state at the beginning of the backup 
--

SET @@GLOBAL.GTID_PURGED=/*!80000 '+'*/ '954eb70c-df2b-11f1-8ae5-6ba0de79c15d:1-1790';

--
-- Table structure for table `rooms`
--

DROP TABLE IF EXISTS `rooms`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `rooms` (
  `id` varchar(64) NOT NULL,
  `title` varchar(120) NOT NULL,
  `announcement` text,
  `owner_id` varchar(40) NOT NULL,
  `is_public` tinyint(1) NOT NULL DEFAULT '1',
  `password_hash` varchar(128) DEFAULT NULL COMMENT '私密房间密码哈希',
  `category` varchar(40) DEFAULT NULL,
  `tags` json DEFAULT NULL,
  `status` enum('idle','connected','active') NOT NULL DEFAULT 'idle' COMMENT '实时状态，写入 MySQL 仅供参考，真值以 MediaMTX API 为准',
  `stream_id` varchar(128) DEFAULT NULL,
  `stream_key` varchar(128) DEFAULT NULL COMMENT '推流 key（OBS/手机）',
  `playback_id` varchar(128) DEFAULT NULL,
  `playback_url` varchar(512) DEFAULT NULL,
  `provider` varchar(32) NOT NULL DEFAULT 'selfhosted',
  `room_type` enum('normal','redirect') NOT NULL DEFAULT 'normal' COMMENT '房间类型：normal=普通直播间 redirect=内容源观看房',
  `banned` tinyint(1) NOT NULL DEFAULT '0',
  `record_enabled` tinyint(1) NOT NULL DEFAULT '0' COMMENT '房间级录播开关（admin 接口/Worker 读取）',
  `last_check_failed` tinyint(1) NOT NULL DEFAULT '0' COMMENT '死链健康检查：连续2次探测不可达=1（广场不返回）',
  `is_paid` tinyint(1) NOT NULL DEFAULT '0' COMMENT '付费直播间开关',
  `price_per_min_coins` int NOT NULL DEFAULT '0' COMMENT '付费房每分钟价格（币）',
  `created_at` bigint NOT NULL,
  `updated_at` bigint NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_stream_key` (`stream_key`),
  KEY `idx_owner` (`owner_id`),
  KEY `idx_status_public` (`status`,`is_public`),
  KEY `idx_category` (`category`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='直播间';
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `rooms`
--

LOCK TABLES `rooms` WRITE;
/*!40000 ALTER TABLE `rooms` DISABLE KEYS */;
INSERT INTO `rooms` VALUES ('room_mwej00i7441e5908','P0 验证直播间','','u_mweizyvod59b77e4',1,NULL,NULL,'[]','idle','room_room_mwej00i7441e5908_0135fe2d215dc65b','room_room_mwej00i7441e5908_0135fe2d215dc65b','room_room_mwej00i7441e5908_0135fe2d215dc65b','http://127.0.0.1:3000/hls/room_room_mwej00i7441e5908_0135fe2d215dc65b/index.m3u8','selfhosted','normal',0,1,0,0,0,1794547084688,1794963517961),('room_mwejtrlq29b12be2','1111','','u_mweizyvod59b77e4',1,NULL,NULL,'[]','idle','room_room_mwejtrlq29b12be2_d057378ed9a944f7','room_room_mwejtrlq29b12be2_d057378ed9a944f7','room_room_mwejtrlq29b12be2_d057378ed9a944f7','http://127.0.0.1:3000/hls/room_room_mwejtrlq29b12be2_d057378ed9a944f7/index.m3u8','selfhosted','normal',0,0,0,0,0,1794548472832,1794553217251),('room_mweky7hp98e283c0','Bearer 认证测试房间','','u_mweizyvod59b77e4',1,NULL,NULL,'[]','idle','room_room_mweky7hp98e283c0_97f616d809e8a344','room_room_mweky7hp98e283c0_97f616d809e8a344','room_room_mweky7hp98e283c0_97f616d809e8a344','http://127.0.0.1:3000/hls/room_room_mweky7hp98e283c0_97f616d809e8a344/index.m3u8','selfhosted','normal',0,0,0,0,0,1794550359661,1794553217253),('room_mwekz30q3fa67c80','WS鉴权测试','','u_mweizyvod59b77e4',0,'fcf730b6d95236ecd3c9fc2d92d7b6b2bb061514961aec041d6c7a7192f592e4',NULL,'[]','idle','room_room_mwekz30q3fa67c80_676f990b81efb725','room_room_mwekz30q3fa67c80_676f990b81efb725','room_room_mwekz30q3fa67c80_676f990b81efb725','http://127.0.0.1:3000/hls/room_room_mwekz30q3fa67c80_676f990b81efb725/index.m3u8','selfhosted','normal',0,0,0,0,0,1794550400523,1794909698741),('room_mwem8caf9c27ebf0','P1 送礼测试房间','','u_mweizyvod59b77e4',1,NULL,NULL,'[]','idle','room_room_mwem8caf9c27ebf0_73d1730ca485b127','room_room_mwem8caf9c27ebf0_73d1730ca485b127','room_room_mwem8caf9c27ebf0_73d1730ca485b127','http://127.0.0.1:3000/hls/room_room_mwem8caf9c27ebf0_73d1730ca485b127/index.m3u8','selfhosted','normal',0,0,0,0,0,1794552512056,1794553217255),('room_mwemod9k3c093425','演示直播间（MySQL 迁移后）','公告测试','u_mweizyvod59b77e4',1,NULL,'游戏','[\"测试\", \"mysql\"]','idle',NULL,'room_room_mwemod9k3c093425_504088e2de387a5d','room_room_mwemod9k3c093425_504088e2de387a5d','http://127.0.0.1:3000/hls/room_room_mwemod9k3c093425_504088e2de387a5d/index.m3u8','selfhosted','normal',0,0,0,0,0,1794553259818,1794902400993),('room_mwhc6xvwebf6eea3','美颜测试房间','','u_mwhc6xtnff2898d7',1,NULL,NULL,'[]','idle','room_room_mwhc6xvwebf6eea3_acfc990c23c8b30c','room_room_mwhc6xvwebf6eea3_acfc990c23c8b30c','room_room_mwhc6xvwebf6eea3_acfc990c23c8b30c','http://127.0.0.1:3000/hls/room_room_mwhc6xvwebf6eea3_acfc990c23c8b30c/index.m3u8','selfhosted','normal',0,0,0,0,0,1794717049101,1794717869153),('room_mwheu73uc8460f3b','已授权测试房','','u_mwheu6xh3fdc9a00',1,NULL,NULL,'[]','idle','room_room_mwheu73uc8460f3b_e348f5b78e2e7bdf','room_room_mwheu73uc8460f3b_e348f5b78e2e7bdf','room_room_mwheu73uc8460f3b_e348f5b78e2e7bdf','http://127.0.0.1:3000/hls/room_room_mwheu73uc8460f3b_e348f5b78e2e7bdf/index.m3u8','selfhosted','normal',0,0,0,0,0,1794721493370,1794721493372);
/*!40000 ALTER TABLE `rooms` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `id` varchar(40) NOT NULL,
  `username` varchar(64) NOT NULL COMMENT '登录账号',
  `name` varchar(64) NOT NULL COMMENT '昵称',
  `email` varchar(128) DEFAULT NULL,
  `password_hash` varchar(128) DEFAULT NULL COMMENT 'sha256，上游实现；后续可换 bcrypt',
  `avatar_url` varchar(512) DEFAULT NULL,
  `oauth_id` varchar(128) DEFAULT NULL COMMENT '第三方登录ID',
  `oauth_name` varchar(128) DEFAULT NULL COMMENT '第三方昵称',
  `banned` tinyint(1) NOT NULL DEFAULT '0',
  `muted` tinyint(1) NOT NULL DEFAULT '0',
  `role_id` varchar(40) DEFAULT NULL COMMENT '关联 roles.id，NULL=普通用户',
  `is_super_admin` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` bigint NOT NULL,
  `updated_at` bigint NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_username` (`username`),
  UNIQUE KEY `uk_email` (`email`),
  KEY `idx_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='用户';
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `users`
--

LOCK TABLES `users` WRITE;
/*!40000 ALTER TABLE `users` DISABLE KEYS */;
INSERT INTO `users` VALUES ('u_mweizyvod59b77e4','admin','admin','admin@local.dev','$2a$10$ijKj34xrIYmnXhuTqLe6FeAUA63nVQ8k1KtovBjEGb1aa0ml3YSY6',NULL,NULL,NULL,0,0,'super_admin',1,1794547082580,1794552298108),('u_mwem7r5730a38279','mysqluser1','mysqluser1',NULL,'$2a$10$nuJLxjKOVZ.Zwy7BaHn3EOUPuFadUtHdkKDOF/KB8NWiVBxLTVNS.',NULL,NULL,NULL,0,0,NULL,0,1794552484651,1794552484651),('u_mwg3731ndcd25208','extuser641472','extuser641472',NULL,'$2a$10$8EhB1.xxWHhLyHRYVxPWK.I7zKJlFwHsIhizNNSNkgPQclq.p7rbK',NULL,NULL,NULL,0,0,NULL,0,1794641473067,1794641473067),('u_mwg37hlh52f0cdca','ext2afb19af','ext2afb19af',NULL,'$2a$10$8xR2o32d6dCeNWUCwHcOH.Mmp1FRx.yKMpDQx3nnWW1eFQcCJY7LG',NULL,NULL,NULL,0,0,NULL,0,1794641491925,1794641491925),('u_mwg37pbycbb17b16','ext2f16a611','ext2f16a611',NULL,'$2a$10$bfXMUkn7u0mI1XQeaSKEfOIYUsDBNTN8UyKyMw8cdGhHDcSniicpa',NULL,NULL,NULL,0,0,NULL,0,1794641501951,1794641501951),('u_mwg3805va684fc79','ext5ffb763d','ext5ffb763d',NULL,'$2a$10$lh2C.T.tDR6dsutyzLXTcebac3nftNsABPn3EQJibj7w2aRKHqTni',NULL,NULL,NULL,0,0,NULL,0,1794641515988,1794641515988),('u_mwhc6xtnff2898d7','beautytest','beautytest','beautytest@example.com','$2a$10$T4QyGwS5EYgsXI48ApZ6kulCXuTLXN9jm3HxbxThA/78GEnkiBTPa',NULL,NULL,NULL,0,0,NULL,0,1794717049020,1794717049020),('u_mwhdapi0bb6a09ac','test','test',NULL,'$2a$10$FR5assLCZ.JNYn/34A6dOeNvJo.GJGbkZB258./hfzhkAb2EZFehS',NULL,NULL,NULL,0,0,NULL,0,1794718904472,1794720449079),('u_mwheu6xh3fdc9a00','permtest5983','permtest5983',NULL,'$2a$10$bNbykZxZGjZvRh/ABnk2KOcw.W/7x.qcP8EpHnX0LUhW/yJ.6ApFK',NULL,NULL,NULL,0,0,NULL,0,1794721493141,1794721493141),('u_mwhlv6vd1be3ad85','permtest01','permtest01','permtest-1115@163.com','$2a$10$cWrrx1ZyV3riWrid9uVVeOc.Z3x1FpZ/qm74v57JSNlNNvaxSJKum',NULL,NULL,NULL,0,0,NULL,0,1794733297033,1794733297033);
/*!40000 ALTER TABLE `users` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `wallets`
--

DROP TABLE IF EXISTS `wallets`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `wallets` (
  `user_id` varchar(40) NOT NULL,
  `coins` bigint NOT NULL DEFAULT '0' COMMENT '可用余额',
  `frozen_coins` bigint NOT NULL DEFAULT '0' COMMENT '提现冻结',
  `total_recharged` bigint NOT NULL DEFAULT '0',
  `total_withdrawn` bigint NOT NULL DEFAULT '0',
  `total_received` bigint NOT NULL DEFAULT '0' COMMENT '收到的礼物总额（主播收益）',
  `updated_at` bigint NOT NULL,
  PRIMARY KEY (`user_id`),
  CONSTRAINT `ck_coins_nonneg` CHECK ((`coins` >= 0)),
  CONSTRAINT `ck_frozen_nonneg` CHECK ((`frozen_coins` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='钱包余额';
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `wallets`
--

LOCK TABLES `wallets` WRITE;
/*!40000 ALTER TABLE `wallets` DISABLE KEYS */;
INSERT INTO `wallets` VALUES ('platform',500,0,0,0,500,1794732236556),('u_mweizyvod59b77e4',999999,0,10000000000000,0,1117,1794963879000),('u_mwem7r5730a38279',584,0,800,0,0,1794732236556);
/*!40000 ALTER TABLE `wallets` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `user_permissions`
--

DROP TABLE IF EXISTS `user_permissions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_permissions` (
  `user_id` varchar(64) NOT NULL,
  `perm` varchar(32) NOT NULL,
  `granted_by` varchar(64) DEFAULT NULL,
  `created_at` bigint NOT NULL,
  PRIMARY KEY (`user_id`,`perm`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `user_permissions`
--

LOCK TABLES `user_permissions` WRITE;
/*!40000 ALTER TABLE `user_permissions` DISABLE KEYS */;
INSERT INTO `user_permissions` VALUES ('u_mwem7r5730a38279','broadcast','u_mweizyvod59b77e4',1794721384852),('u_mwem7r5730a38279','external_source','u_mweizyvod59b77e4',1794721028040),('u_mwheu6xh3fdc9a00','broadcast','u_mweizyvod59b77e4',1794721493365),('u_mwhlv6vd1be3ad85','broadcast','u_mweizyvod59b77e4',1794733663552);
/*!40000 ALTER TABLE `user_permissions` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `external_sources`
--

DROP TABLE IF EXISTS `external_sources`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `external_sources` (
  `id` varchar(64) NOT NULL,
  `room_id` varchar(64) NOT NULL,
  `source_url` varchar(512) NOT NULL,
  `consent` tinyint(1) NOT NULL DEFAULT '0',
  `status` enum('pulling','stopped','error') NOT NULL DEFAULT 'stopped',
  `created_by` varchar(40) DEFAULT NULL,
  `created_at` bigint NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_room` (`room_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `external_sources`
--

LOCK TABLES `external_sources` WRITE;
/*!40000 ALTER TABLE `external_sources` DISABLE KEYS */;
/*!40000 ALTER TABLE `external_sources` ENABLE KEYS */;
UNLOCK TABLES;

--
-- Table structure for table `tvbox_subs`
--

DROP TABLE IF EXISTS `tvbox_subs`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `tvbox_subs` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL COMMENT '订阅名称（后台自填）',
  `sub_url` varchar(512) NOT NULL COMMENT '订阅地址（TXT/M3U/config.json）',
  `channel_count` int NOT NULL DEFAULT '0' COMMENT '本次摄入成功创建的频道房间数',
  `created_by` varchar(40) DEFAULT NULL COMMENT '操作管理员 userId',
  `created_at` bigint NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci COMMENT='TVBox 订阅源（后台摄入登记）';
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping data for table `tvbox_subs`
--

LOCK TABLES `tvbox_subs` WRITE;
/*!40000 ALTER TABLE `tvbox_subs` DISABLE KEYS */;
/*!40000 ALTER TABLE `tvbox_subs` ENABLE KEYS */;
UNLOCK TABLES;
SET @@SESSION.SQL_LOG_BIN = @MYSQLDUMP_TEMP_LOG_BIN;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-11-18 16:18:10
