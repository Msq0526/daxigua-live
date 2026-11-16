import * as crypto from "crypto";
import * as nodemailer from "nodemailer";
import { config } from "../config/config";

/**
 * 邮件发送（注册验证码）。
 * - 已配置 SMTP：nodemailer 真实发信（SSL 465 / STARTTLS 587 自动识别）
 * - 未配置 SMTP 且 EMAIL_VERIFY_DEV_BYPASS=true：console.log 模拟发送（仅限开发）
 * - 生产：QQ/163 免费邮箱 + 授权码即可，见 .env.example SMTP 段
 */
let transporter: nodemailer.Transporter | null = null;

function smtpConfigured(): boolean {
  return Boolean(config.smtpHost && config.smtpUser && config.smtpPass);
}

/** 邮件服务是否可用：已配置 SMTP，或开发旁路开启（接口据此提前给出明确报错，而不是发到一半失败） */
export function mailerReady(): boolean {
  return smtpConfigured() || config.emailVerifyDevBypass;
}

function getTransporter(): nodemailer.Transporter {
  if (!transporter) {
    const port = config.smtpPort;
    transporter = nodemailer.createTransport({
      host: config.smtpHost,
      port,
      secure: port === 465, // 465 直连 SSL；587 走 STARTTLS（nodemailer 自动升级）
      auth: { user: config.smtpUser, pass: config.smtpPass },
    });
  }
  return transporter;
}

function fromAddress(): string {
  // 未显式配置发件人时用 SMTP 账号本身（QQ/163 均要求发件人与账号一致）
  return config.smtpFrom || config.smtpUser;
}

/** 验证码哈希：sha256(盐 + 验证码)，盐来自 SMTP 密钥（进程级稳定，不落库） */
export function hashCode(email: string, code: string): string {
  const salt = config.smtpPass || config.jwtSecret || "starlive-dev-salt";
  return crypto.createHash("sha256").update(`${salt}:${email.toLowerCase()}:${code}`).digest("hex");
}

export function emailFormatOk(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) && email.length <= 128;
}

/** 生成 6 位数字验证码 */
export function genCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * 发送验证码邮件。
 * @returns devCode —— 仅开发旁路（无 SMTP + devBypass）时返回验证码供前端展示，生产恒为 undefined
 */
export async function sendVerifyCode(email: string, code: string): Promise<string | undefined> {
  const minutes = config.emailVerifyExpireMinutes;
  if (!smtpConfigured()) {
    if (config.emailVerifyDevBypass) {
      // eslint-disable-next-line no-console
      console.log(`[mailer] SMTP 未配置，开发旁路模拟发送：${email} -> ${code}`);
      return code;
    }
    throw new Error("邮件服务未配置，请联系管理员或在开发环境开启 EMAIL_VERIFY_DEV_BYPASS");
  }
  await getTransporter().sendMail({
    from: `"大西瓜直播" <${fromAddress()}>`,
    to: email,
    subject: `【大西瓜直播】注册验证码：${code}（${minutes} 分钟内有效）`,
    text: `你正在注册大西瓜直播账号。\n\n验证码：${code}\n\n${minutes} 分钟内有效，请勿泄露给他人。若非本人操作，请忽略本邮件。`,
    html: `<div style="max-width:520px;margin:0 auto;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#1f2937">
  <div style="background:linear-gradient(135deg,#16a34a,#2563eb);border-radius:12px 12px 0 0;padding:24px;text-align:center">
    <h1 style="color:#fff;margin:0;font-size:22px">🍉 大西瓜直播</h1>
  </div>
  <div style="border:1px solid #e5e7eb;border-top:none;border-radius:0 0 12px 12px;padding:28px 24px;text-align:center">
    <p style="margin:0 0 12px">你正在注册大西瓜直播账号，验证码为：</p>
    <div style="font-size:34px;font-weight:700;letter-spacing:8px;color:#16a34a;margin:8px 0 16px">${code}</div>
    <p style="color:#6b7280;font-size:13px;margin:0">${minutes} 分钟内有效 · 请勿泄露给他人 · 若非本人操作请忽略</p>
  </div>
</div>`,
  });
  return undefined;
}
