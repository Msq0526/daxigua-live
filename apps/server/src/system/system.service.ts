import { Injectable } from "@nestjs/common";
import { Keys, PASSWORD_POLICY_DEFAULT_ENABLED, type SystemFeatures } from "@starlive/shared";
import { getBizConfig, setBizConfig } from "../common/config-store";
import { config } from "../config/config";
import { redis } from "../common/redis";
import { invalidateRuntimeConfig } from "../common/runtime-config";

const DEFAULT_FEATURES: SystemFeatures = {
  maintenanceEnabled: false,
  registrationEnabled: true,
  // 这一项不取 Redis：实际值见 getFeatures（只认 .env）
  emailVerifyRequired: true,
  inviteCodeEnabled: true,
  passwordPolicyEnabled: PASSWORD_POLICY_DEFAULT_ENABLED,
  recordingEnabled: false,
  transcodingEnabled: false,
  lotteryEnabled: true,
  publicListEnabled: true,
  // 影视库默认不对用户开放（用户拍板「整个先下掉」）：后台「功能开关 → 影视库」打开后才显示
  vodEnabled: false,
  userSocialEnabled: false,
  momentsEnabled: true,
};

function toBool(v: string | undefined, def: boolean): boolean {
  if (v === undefined) return def;
  return v === "true" || v === "1";
}

@Injectable()
export class SystemService {
  /** 功能开关仍放 Redis（高频读、无审计需求） */
  async getFeatures(): Promise<SystemFeatures> {
    const r = redis();
    const raw = await r.hgetall(Keys.systemFeatures);
    return {
      maintenanceEnabled: toBool(raw.maintenanceEnabled, DEFAULT_FEATURES.maintenanceEnabled),
      registrationEnabled: toBool(raw.registrationEnabled, DEFAULT_FEATURES.registrationEnabled),
      // 注册要不要邮箱验证码只认 .env 的 EMAIL_VERIFY_REQUIRED（部署方决定，后台的功能开关改不了它）；
      // 公开给网页 / App：关着时注册界面不出邮箱和验证码栏
      emailVerifyRequired: config.emailVerifyRequired,
      inviteCodeEnabled: toBool(raw.inviteCodeEnabled, DEFAULT_FEATURES.inviteCodeEnabled),
      passwordPolicyEnabled: toBool(raw.passwordPolicyEnabled, DEFAULT_FEATURES.passwordPolicyEnabled),
      recordingEnabled: toBool(raw.recordingEnabled, DEFAULT_FEATURES.recordingEnabled),
      transcodingEnabled: toBool(raw.transcodingEnabled, DEFAULT_FEATURES.transcodingEnabled),
      lotteryEnabled: toBool(raw.lotteryEnabled, DEFAULT_FEATURES.lotteryEnabled),
      publicListEnabled: toBool(raw.publicListEnabled, DEFAULT_FEATURES.publicListEnabled),
      vodEnabled: toBool(raw.vodEnabled, DEFAULT_FEATURES.vodEnabled),
      userSocialEnabled: toBool(raw.userSocialEnabled, DEFAULT_FEATURES.userSocialEnabled),
      momentsEnabled: toBool(raw.momentsEnabled, DEFAULT_FEATURES.momentsEnabled),
      // 是否下发 WebRTC(WHEP) 播放地址：后台可运行时切换；没设置过就用 .env 的 WEBRTC_PLAYBACK_ENABLED
      webrtcPlaybackEnabled:
        raw.webrtcPlaybackEnabled === undefined
          ? config.webrtcPlaybackEnabled !== false
          : raw.webrtcPlaybackEnabled === "true" || raw.webrtcPlaybackEnabled === "1",
      maintenanceMessage: raw.maintenanceMessage ?? "",
    };
  }

  async setFeature(key: string, value: boolean | string): Promise<void> {
    await redis().hset(Keys.systemFeatures, key, String(value));
  }

  /** 业务配置：MySQL system_config 的 k='config'（JSON），缺省自动补默认值 */
  async getConfig(): Promise<Record<string, string>> {
    return getBizConfig();
  }

  async setConfig(partial: Record<string, string>): Promise<void> {
    await setBizConfig(partial);
    invalidateRuntimeConfig();
  }

  async getAnnouncement(): Promise<{ title: string; content: string }> {
    const cfg = await this.getConfig();
    return { title: cfg.announcement_title ?? "", content: cfg.announcement ?? "" };
  }
}
