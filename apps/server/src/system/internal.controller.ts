import { Body, Controller, Headers, HttpCode, Post } from "@nestjs/common";
import { timingSafeEqual } from "crypto";
import { ErrorCode } from "@starlive/shared";
import { BizException } from "../common/errors";
import { consumeJumpSsoToken } from "../common/jump-sso";
import { config } from "../config/config";

/** 容器间内部接口：不走大西瓜登录态，靠共享密钥（JUMP_SSO_KEY）鉴权 */
@Controller("internal")
export class InternalController {
  /**
   * 跳跳猫容器拿一次性 SSO token 回来校验：校验通过即消费 token，跳跳猫据此建立自己的后台会话。
   * 只有同 compose 网络内的容器知道共享密钥，公网拿不到。
   */
  @Post("jump-sso/verify")
  @HttpCode(200)
  async verifyJumpSso(@Headers("x-jump-sso-key") key: string | undefined, @Body() body: { token?: string }) {
    const expected = config.jumpSsoKey;
    const given = String(key ?? "");
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (!expected || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BizException(ErrorCode.FORBIDDEN, "forbidden", 403);
    }
    if (!(await consumeJumpSsoToken(String(body?.token ?? "")))) {
      throw new BizException(ErrorCode.UNAUTHORIZED, "登录链接无效或已过期", 401);
    }
    return { ok: true };
  }
}
