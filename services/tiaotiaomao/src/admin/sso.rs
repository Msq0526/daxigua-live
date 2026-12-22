//! 大西瓜后台单点登录（方案 3）。
//!
//! 开启 `JUMP_SSO_REQUIRED=1` 后，跳跳猫本地的账号密码登录被禁用；只有从大西瓜后台
//! （超管菜单「短链跳转」）拿到的一次性登录链接才能进入后台：
//!   - 链接形如 `/admin/sso?token=...`，token 由大西瓜签发（60 秒有效、只能用一次）；
//!   - 跳跳猫拿着 token 回调大西瓜的内部校验接口（共享密钥 `JUMP_SSO_KEY`），通过后建立自己的后台会话。
//! 通过环境变量配置：
//!   - `JUMP_SSO_REQUIRED=1`：启用 SSO 模式（禁用密码登录）
//!   - `JUMP_SSO_KEY`：与 大西瓜 共享的校验密钥
//!   - `JUMP_SSO_VERIFY_URL`：大西瓜内部校验接口地址（默认 http://app:3000/api/internal/jump-sso/verify）
//!   - `JUMP_SSO_ENTRY_URL`：登录页上「前往大西瓜后台」的链接（可空）

use std::time::Duration;

const DEFAULT_VERIFY_URL: &str = "http://app:3000/api/internal/jump-sso/verify";

/// 是否启用大西瓜 SSO 模式
pub fn required() -> bool {
    std::env::var("JUMP_SSO_REQUIRED")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false)
}

/// 登录页上跳回大西瓜后台的地址（可为空）
pub fn entry_url() -> String {
    std::env::var("JUMP_SSO_ENTRY_URL")
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

/// 回调大西瓜内部接口校验一次性 token；网络 / 服务异常返回 Err
pub async fn verify(token: &str) -> Result<bool, String> {
    let token = token.trim();
    if token.is_empty() {
        return Ok(false);
    }
    let key = std::env::var("JUMP_SSO_KEY").unwrap_or_default();
    if key.trim().is_empty() {
        return Err("未配置 JUMP_SSO_KEY".to_string());
    }
    let url = std::env::var("JUMP_SSO_VERIFY_URL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_VERIFY_URL.to_string());
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|err| err.to_string())?;
    let response = client
        .post(&url)
        .header("x-jump-sso-key", key.trim())
        .json(&serde_json::json!({ "token": token }))
        .send()
        .await
        .map_err(|err| err.to_string())?;
    if !response.status().is_success() {
        return Ok(false);
    }
    let body: serde_json::Value = response.json().await.unwrap_or(serde_json::Value::Null);
    // 大西瓜所有接口经统一拦截器包了一层 { code: 0, message, data: { ok: true } }；兼容裸 { ok: true }
    let ok = body.get("ok").and_then(|v| v.as_bool()) == Some(true)
        || body
            .get("data")
            .and_then(|d| d.get("ok"))
            .and_then(|v| v.as_bool())
            == Some(true);
    Ok(ok)
}
