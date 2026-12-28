/**
 * 免费美颜参数工具：滑杆 0-100 → Android 原生 BeautyProcessor。
 *
 * 参数路径：AsyncStorage（记忆）→ NativeModules.Beauty.setParams（即时生效）
 *          → 原生 BeautySettings → ML Kit 人脸检测 + OpenGL/I420 美颜管线。
 *
 * 处理器挂在 react-native-webrtc 的 videoEffects 管道里
 * （Camera → 人脸检测 / 肤质 / 滤镜 → 瘦脸大眼 → VideoSource → 编码器/预览），
 * 所以推流与预览共用同一份滤镜结果，主播所见即观众所见。
 * 关闭美颜或全部参数为 0 时，原生层原帧直通（零损耗）。
 */
import { NativeModules } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";

/** 与 Android BeautyModule.PROCESSOR_NAME 一致 */
export const BEAUTY_PROCESSOR_NAME = "starlive-beauty";

// v2：降低默认白/磨皮强度后重置一次旧版过强的参数，避免升级后仍像“戴面膜”
const STORAGE_KEY = "beauty.params.v2";

export interface BeautyParams {
  /** 总开关（false 时原生层零损耗直通） */
  enabled: boolean;
  /** 左右镜像 / 自拍视角开关（同时作用于预览与推流） */
  mirror: boolean;
  /** 磨皮 0-100 */
  smooth: number;
  /** 美白 0-100 */
  white: number;
  /** 红润 0-100 */
  pink: number;
  /** 瘦脸 0-100 */
  slim: number;
  /** 大眼 0-100 */
  eye: number;
  /** 锐化/清晰度 0-100 */
  sharpen: number;
  /** 对比度增益 0-100（0 为原样） */
  contrast: number;
  /** 饱和度增益 0-100（0 为原样） */
  saturation: number;
}

export const DEFAULT_BEAUTY_PARAMS: BeautyParams = {
  enabled: true,
  mirror: false,
  smooth: 30,
  white: 40,
  pink: 8,
  slim: 12,
  eye: 8,
  sharpen: 8,
  contrast: 0,
  saturation: 0,
};

const clamp100 = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

/** 下发到原生层（下一帧即生效）。原生模块缺失（iOS/Web）时静默跳过。 */
export function applyBeautyParams(params: BeautyParams): void {
  const mod = NativeModules.Beauty;
  if (mod && typeof mod.setParams === "function") {
    mod.setParams({
      enabled: params.enabled,
      mirror: params.mirror,
      smooth: clamp100(params.smooth),
      white: clamp100(params.white),
      pink: clamp100(params.pink),
      slim: clamp100(params.slim),
      eye: clamp100(params.eye),
      sharpen: clamp100(params.sharpen),
      contrast: clamp100(params.contrast),
      saturation: clamp100(params.saturation),
    });
  }
}

/** 从 AsyncStorage 读取记忆的参数（没有存过则给默认值，老版本字段缺失自动补默认）。 */
export async function loadBeautyParams(): Promise<BeautyParams> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BEAUTY_PARAMS };
    const parsed = JSON.parse(raw) as Partial<BeautyParams>;
    const pick = (value: unknown, fallback: number) =>
      clamp100(typeof value === "number" ? value : fallback);
    return {
      enabled: parsed.enabled !== false,
      mirror: parsed.mirror === true,
      smooth: pick(parsed.smooth, DEFAULT_BEAUTY_PARAMS.smooth),
      white: pick(parsed.white, DEFAULT_BEAUTY_PARAMS.white),
      pink: pick(parsed.pink, DEFAULT_BEAUTY_PARAMS.pink),
      slim: pick(parsed.slim, DEFAULT_BEAUTY_PARAMS.slim),
      eye: pick(parsed.eye, DEFAULT_BEAUTY_PARAMS.eye),
      sharpen: pick(parsed.sharpen, DEFAULT_BEAUTY_PARAMS.sharpen),
      contrast: pick(parsed.contrast, DEFAULT_BEAUTY_PARAMS.contrast),
      saturation: pick(parsed.saturation, DEFAULT_BEAUTY_PARAMS.saturation),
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

/** 一键风格：只提供参数预设，真正的效果仍由原生管线计算。 */
export const BEAUTY_PRESETS: { key: string; label: string; params: Partial<BeautyParams> }[] = [
  {
    key: "natural",
    label: "自然",
    params: { smooth: 25, white: 14, pink: 6, slim: 10, eye: 7, sharpen: 7, contrast: 2, saturation: 1 },
  },
  {
    key: "bright",
    label: "白净",
    params: { smooth: 28, white: 32, pink: 4, slim: 12, eye: 8, sharpen: 9, contrast: 5, saturation: 2 },
  },
  {
    key: "rosy",
    label: "粉嫩",
    params: { smooth: 30, white: 20, pink: 18, slim: 12, eye: 8, sharpen: 7, contrast: 3, saturation: 3 },
  },
];
