import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from "@nestjs/common";
import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { ErrorCode } from "@starlive/shared";
import { config } from "../config/config";
import { BizException } from "../common/errors";
import { EVT, eventBus } from "../common/event-bus";
import { listRoomMic } from "../common/mic-store";
import { getRoom } from "../common/room-store";
import { micStreamKey } from "../mic/mic-stream";
import { SystemService } from "../system/system.service";

/* ------------------------------------------------------------------ */
/* 纯布局计算：主播主画面 1280x720，连麦小窗右列（1=右下角，2=右两行，3=右三行） */
/* ------------------------------------------------------------------ */

export const MIX_MAIN_W = 1280;
export const MIX_MAIN_H = 720;
export const MIX_PIP_GAP = 16;
export const MIX_PIP_MARGIN = 16;
export const MIX_MAX_GUESTS = 3;

export interface MixLayout {
  /** 主播流 streamKey（MediaMTX 路径名） */
  main: string;
  /** 连麦流 streamKey 列表（1-3） */
  guests: string[];
  /** ffmpeg filter_complex 视频部分 */
  filterComplex: string;
  /** ffmpeg filter_complex 音频部分（amix） */
  audioFilter: string;
  /** 最终视频输出 label */
  outputLabel: string;
  /** 输入总数 = 主播 + 连麦 */
  inputCount: number;
}

export function mixStreamKey(roomId: string): string {
  return `mix_${roomId}`;
}

/** 混流输出推流地址 */
export function mixOutputUrl(roomId: string): string {
  return `rtmp://127.0.0.1:1935/${mixStreamKey(roomId)}`;
}

/** 混流 HLS 播放地址（走 server /hls 反代） */
export function mixPlaybackUrl(roomId: string): string {
  return `/hls/${mixStreamKey(roomId)}/index.m3u8`;
}

interface Cell {
  w: number;
  h: number;
  x: number;
  y: number;
}

/**
 * 计算 N 个连麦小窗的网格位置：
 * - 1 个：480x270 右下角（主画面叠画中画）
 * - 2 个：右列两行，垂直居中
 * - 3 个：右列三行，等高铺满（高度自动压缩以适配 720）
 */
export function computeMixCells(n: number): Cell[] {
  const cnt = Math.max(0, Math.min(n, MIX_MAX_GUESTS));
  if (cnt === 0) return [];
  let w = 480;
  let h = 270;
  if (cnt >= 3) {
    // 均分 720 高度，余数逐格 +1 保证无缝铺满
    const usable = MIX_MAIN_H - MIX_PIP_GAP * (cnt - 1);
    h = Math.floor(usable / cnt);
    w = Math.round((h * 16) / 9);
  }
  const x = MIX_MAIN_W - w - MIX_PIP_MARGIN;
  const total = h * cnt + MIX_PIP_GAP * (cnt - 1);
  // 1 个连麦按需求放右下角；2/3 个垂直居中
  const startY =
    cnt === 1 ? MIX_MAIN_H - h - MIX_PIP_MARGIN : Math.max(0, Math.floor((MIX_MAIN_H - total) / 2));
  return Array.from({ length: cnt }, (_, i) => ({
    w,
    h: cnt >= 3 ? h + (i === cnt - 1 ? MIX_MAIN_H - total : 0) : h,
    x,
    y: startY + i * (h + MIX_PIP_GAP),
  }));
}

/**
 * 构建 ffmpeg filter_complex：
 * 主画面缩放至 1280x720 居中，连麦流逐层 overlay 到右列小窗，最后输出 [vout]；
 * 音频全部 amix 为 [aout]。
 */
export function buildMixLayout(main: string, guests: string[]): MixLayout {
  const n = Math.min(guests.length, MIX_MAX_GUESTS);
  const v: string[] = [];
  v.push(
    `[0:v]scale=${MIX_MAIN_W}:${MIX_MAIN_H}:force_original_aspect_ratio=decrease,` +
      `pad=${MIX_MAIN_W}:${MIX_MAIN_H}:(ow-iw)/2:(oh-ih)/2,setpts=PTS-STARTPTS[base]`,
  );
  let prev = "base";
  const cells = computeMixCells(n);
  for (let i = 0; i < n; i += 1) {
    const c = cells[i];
    v.push(
      `[${i + 1}:v]scale=${c.w}:${c.h}:force_original_aspect_ratio=decrease,` +
        `pad=${c.w}:${c.h}:(ow-iw)/2:(oh-ih)/2,setpts=PTS-STARTPTS[g${i}]`,
    );
    v.push(`[${prev}][g${i}]overlay=${c.x}:${c.y}[ov${i}]`);
    prev = `ov${i}`;
  }
  const audioInputs = Array.from({ length: n + 1 }, (_, i) => `[${i}:a]`).join("");
  const audioFilter =
    n > 0
      ? `${audioInputs}amix=inputs=${n + 1}:duration=longest:normalize=0[aout]`
      : `[0:a]anull[aout]`;
  return {
    main,
    guests: guests.slice(0, n),
    filterComplex: v.join(";"),
    audioFilter,
    outputLabel: `[${prev}]`,
    inputCount: n + 1,
  };
}

/** 布局签名：主+麦位组合，用于判断是否需要重启 */
export function layoutSignature(l: MixLayout): string {
  return `${l.main}|${l.guests.join(",")}`;
}

/* ------------------------------------------------------------------ */
/* 服务：进程管理（照 external.service 模式） */
/* ------------------------------------------------------------------ */

interface MixJob {
  roomId: string;
  layout: MixLayout;
  pid: number;
  proc: ChildProcessWithoutNullStreams;
  stderrTail: string;
  /** 已自动重启次数（每次启动重置预算，异常退出至多再拉起一次） */
  restarts: number;
  restartTimer?: NodeJS.Timeout;
}

const REBUILD_DEBOUNCE_MS = 300;
const RECONCILE_INTERVAL_MS = 15_000;

@Injectable()
export class MixService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MixService.name);
  /** roomId -> 混流进程 */
  private readonly jobs = new Map<string, MixJob>();
  private readonly debounce = new Map<string, NodeJS.Timeout>();
  private reconcileTimer?: NodeJS.Timeout;

  constructor(private readonly system: SystemService) {}

  onModuleInit(): void {
    // 麦位变化 → 自动重算混流图（防抖合并 burst）
    eventBus.on(EVT.MIC_UPDATED, (msg: { roomId: string }) => {
      this.scheduleRebuild(msg.roomId);
    });
    // 房间停播 → 清混流；开播/恢复 → 重算
    eventBus.on(EVT.ROOM_STATUS, (msg: { roomId: string; status: string }) => {
      if (msg.status === "idle") {
        this.killJob(msg.roomId);
      } else {
        this.scheduleRebuild(msg.roomId);
      }
    });
    // 对账兜底：主播流消失或麦位与 DB 不符 → 清理/重启
    this.reconcileTimer = setInterval(() => void this.reconcile(), RECONCILE_INTERVAL_MS);
    this.reconcileTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    for (const timer of this.debounce.values()) clearTimeout(timer);
    this.debounce.clear();
    for (const roomId of [...this.jobs.keys()]) this.killJob(roomId);
  }

  /** 该房间当前是否有活跃混流（rooms.service 用于切换播放地址） */
  hasActiveMix(roomId: string): boolean {
    return this.jobs.has(roomId);
  }

  /**
   * 重算混流图并启动/切换/清理。
   * - 无麦 / 房间未播 / mix_enabled=false → 清理进程，不动作
   * - 布局未变 → 保持
   * - 布局变化 → kill 旧进程按新布局重启（秒级，允许 1-2s 黑帧）
   */
  async rebuild(
    roomId: string,
  ): Promise<{ active: boolean; layout?: string; inputs?: string[]; reason?: string }> {
    if (!(await this.mixEnabled())) {
      this.killJob(roomId);
      return { active: false, reason: "mix_disabled" };
    }
    const layout = await this.computeLayout(roomId);
    if (!layout) {
      this.killJob(roomId);
      return { active: false, reason: "no_mix_needed" };
    }
    const existing = this.jobs.get(roomId);
    if (existing) {
      if (layoutSignature(existing.layout) === layoutSignature(layout)) {
        return { active: true, layout: layoutSignature(layout), inputs: layout.guests };
      }
      this.killJob(roomId);
    }
    this.startJob(roomId, layout);
    return { active: true, layout: layoutSignature(layout), inputs: layout.guests };
  }

  /** 调试：房主/admin 查看当前混流状态 */
  async status(roomId: string): Promise<{ active: boolean; layout?: string; inputs: string[] }> {
    const job = this.jobs.get(roomId);
    if (!job) return { active: false, layout: undefined, inputs: [] };
    return {
      active: true,
      layout: layoutSignature(job.layout),
      inputs: [job.layout.main, ...job.layout.guests],
    };
  }

  /** 清理混流进程（房间停播/删除/下播时调用） */
  cleanup(roomId: string): void {
    this.killJob(roomId);
  }

  /** 房主/管理员校验（controller 用） */
  async requireOwnerOrAdmin(roomId: string, actorId: string): Promise<void> {
    const room = await getRoom(roomId);
    if (!room) throw new BizException(ErrorCode.NOT_FOUND, "房间不存在");
    if (room.ownerId === actorId) return;
    const { resolveAdmin } = await import("../common/admin");
    const admin = await resolveAdmin(actorId).catch(() => null);
    if (!admin) throw new BizException(ErrorCode.FORBIDDEN, "只有房主可以操作");
  }

  /* ---------------- 内部 ---------------- */

  private async mixEnabled(): Promise<boolean> {
    const cfg = await this.system.getConfig().catch(() => ({} as Record<string, string>));
    return (cfg.mix_enabled ?? "true") !== "false";
  }

  /** 从 DB 派生混流图：房间 active + 有 streamKey + 1-3 个 active 麦位 */
  private async computeLayout(roomId: string): Promise<MixLayout | null> {
    const room = await getRoom(roomId);
    if (!room) return null;
    if (room.status !== "active") return null;
    if (!room.streamKey) return null;
    const apps = await listRoomMic(roomId);
    const active = apps.filter((a) => a.status === "active");
    if (active.length === 0) return null;
    return buildMixLayout(room.streamKey, active.map((a) => micStreamKey(a.id)));
  }

  private startJob(roomId: string, layout: MixLayout, restarts = 0): void {
    const target = mixOutputUrl(roomId);
    const args: string[] = [];
    for (const key of [layout.main, ...layout.guests]) {
      args.push("-i", `rtmp://127.0.0.1:1935/${key}`);
    }
    args.push(
      "-filter_complex",
      `${layout.filterComplex};${layout.audioFilter}`,
      "-map",
      layout.outputLabel,
      "-map",
      "[aout]",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-tune",
      "zerolatency",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "30",
      "-r",
      "30",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ar",
      "44100",
      "-f",
      "flv",
      target,
    );

    const proc = spawn(config.ffmpegPath, args) as ChildProcessWithoutNullStreams;
    const job: MixJob = {
      roomId,
      layout,
      pid: proc.pid ?? 0,
      proc,
      stderrTail: "",
      restarts,
    };
    this.jobs.set(roomId, job);
    this.logger.log(
      `[mix:${roomId}] ffmpeg 混流启动 pid=${proc.pid} layout=${layoutSignature(layout)} -> ${target}`,
    );

    proc.stderr.on("data", (chunk: Buffer) => {
      job.stderrTail = (job.stderrTail + chunk.toString()).slice(-2000);
    });
    proc.on("error", (err) => {
      this.logger.error(`[mix:${roomId}] ffmpeg 启动失败: ${err.message}`);
      this.jobs.delete(roomId);
    });
    proc.on("close", (code) => {
      const had = this.jobs.delete(roomId);
      if (!had) return; // 已被主动清理，不再拉起
      if (job.restartTimer) clearTimeout(job.restartTimer);
      if (job.restarts < 1) {
        this.logger.warn(
          `[mix:${roomId}] ffmpeg 异常退出 code=${code}，1 次内自动重启 tail=${job.stderrTail.slice(-300)}`,
        );
        job.restartTimer = setTimeout(() => {
          job.restartTimer = undefined;
          this.startJob(roomId, layout, job.restarts + 1);
        }, 1000);
      } else {
        this.logger.error(
          `[mix:${roomId}] ffmpeg 退出 code=${code}（已重启过，不再拉起）tail=${job.stderrTail.slice(-300)}`,
        );
      }
    });
  }

  private killJob(roomId: string): void {
    const job = this.jobs.get(roomId);
    if (!job) return;
    this.jobs.delete(roomId);
    if (job.restartTimer) {
      clearTimeout(job.restartTimer);
      job.restartTimer = undefined;
    }
    try {
      job.proc.kill("SIGTERM");
    } catch {
      /* 进程可能已退出 */
    }
  }

  private scheduleRebuild(roomId: string): void {
    const t = this.debounce.get(roomId);
    if (t) clearTimeout(t);
    this.debounce.set(
      roomId,
      setTimeout(() => {
        this.debounce.delete(roomId);
        void this.rebuild(roomId).catch((e) => {
          this.logger.warn(`[mix:${roomId}] 重算失败: ${e instanceof Error ? e.message : String(e)}`);
        });
      }, REBUILD_DEBOUNCE_MS),
    );
  }

  /** 对账：主播流已不存在则清混流；麦位与 DB 不符则重启 */
  private async reconcile(): Promise<void> {
    for (const roomId of [...this.jobs.keys()]) {
      const job = this.jobs.get(roomId);
      if (!job) continue;
      try {
        const mainLive = await this.livePathExists(job.layout.main);
        if (!mainLive) {
          this.logger.warn(`[mix:${roomId}] 主播流 ${job.layout.main} 已消失，清理混流`);
          this.killJob(roomId);
          continue;
        }
        const layout = await this.computeLayout(roomId);
        if (!layout || layoutSignature(layout) !== layoutSignature(job.layout)) {
          this.killJob(roomId);
          void this.rebuild(roomId);
        }
      } catch (e) {
        this.logger.warn(
          `[mix:${roomId}] 对账失败: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  private async livePathExists(path: string): Promise<boolean> {
    try {
      const res = await fetch(`${config.mediamtxApi}/v3/paths/get/${encodeURIComponent(path)}`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 404) return false;
      if (!res.ok) return true; // 未知错误保守视为存在
      const data = (await res.json()) as { ready?: boolean };
      return data.ready !== false;
    } catch {
      return true; // MediaMTX 不可达时保守视为存在
    }
  }
}
