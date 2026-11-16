/**
 * 免费美颜参数工具：滑杆 0-100 → Android 原生 GPU 处理器（BeautyProcessor）。
 *
 * 参数路径：AsyncStorage（记忆）→ NativeModules.Beauty.setParams（即时生效）
 *          → BeautyController 静态原子变量 → GL shader uniforms（每帧读取）。
 *
 * 处理器挂在 react-native-webrtc 的 videoEffects 管道里
 * （Camera → BeautyProcessor GPU → VideoSource → 编码器/预览），
 * 所以推流与预览共用同一滤镜结果，主播所见即观众所见。
 * 关闭美颜或三参数全 0 时，原生层原帧直通（零损耗）。
 */
import { NativeModules } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

/** 与 Android BeautyRegistration.PROCESSOR_NAME 一致 */
export const BEAUTY_PROCESSOR_NAME = "starlive-beauty";

const STORAGE_KEY = "beauty.params.v1";

export interface BeautyParams {
  /** 总开关（false 时原生层零损耗直通） */
  enabled: boolean;
  /** 磨皮 0-100（双边滤波混合权重 + 采样半径） */
  smooth: number;
  /** 美白 0-100（POW 亮度增益） */
  white: number;
  /** 红润 0-100（肤色粉弱叠加） */
  pink: number;
}

export const DEFAULT_BEAUTY_PARAMS: BeautyParams = {
  enabled: true,
  smooth: 60,
  white: 30,
  pink: 20,
};

const clamp100 = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

/** 下发到原生层（下一帧即生效）。原生模块缺失（iOS/Web）时静默跳过。 */
export function applyBeautyParams(params: BeautyParams): void {
  const mod = NativeModules.Beauty;
  if (mod && typeof mod.setParams === "function") {
    mod.setParams({
      enabled: params.enabled,
      smooth: clamp100(params.smooth),
      white: clamp100(params.white),
      pink: clamp100(params.pink),
    });
  }
}

/** 从 AsyncStorage 读取记忆的参数（没有存过则给默认值）。 */
export async function loadBeautyParams(): Promise<BeautyParams> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BEAUTY_PARAMS };
    const parsed = JSON.parse(raw) as Partial<BeautyParams>;
    return {
      enabled: parsed.enabled !== false,
      smooth: clamp100(parsed.smooth ?? DEFAULT_BEAUTY_PARAMS.smooth),
      white: clamp100(parsed.white ?? DEFAULT_BEAUTY_PARAMS.white),
      pink: clamp100(parsed.pink ?? DEFAULT_BEAUTY_PARAMS.pink),
    };
  } catch {
    return { ...DEFAULT_BEAUTY_PARAMS };
  }
}

/** 持久化参数（滑杆拖动结束时调用）。 */
export async function saveBeautyParams(params: BeautyParams): Promise<void> {
  try {
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(params));
  } catch {
    /* 存储失败不影响功能，下次恢复默认值 */
  }
}

/** 组合：读 + 下发（进直播间/开播前调用一次）。 */
export async function restoreBeautyParams(): Promise<BeautyParams> {
  const params = await loadBeautyParams();
  applyBeautyParams(params);
  return params;
}
