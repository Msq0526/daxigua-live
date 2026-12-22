//! WeChat / QQ in-app browser detection for the anti-blocking guide page.
//!
//! The switch is an operator choice: when it is on, a matching entry visitor gets a page that
//! asks them to open the same short link in the system browser. No target URL is shown or opened
//! here. Only the User-Agent is inspected, which is the same estimate used elsewhere: a client
//! can send anything.

/// The two in-app browsers the guide page can target.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuideClient {
    WeChat,
    Qq,
}

impl GuideClient {
    /// Name shown on the guide page.
    pub fn app_name(self) -> &'static str {
        match self {
            GuideClient::WeChat => "微信",
            GuideClient::Qq => "QQ",
        }
    }

    /// The menu the visitor has to open, as shown in the page's step list.
    pub fn menu_hint(self) -> &'static str {
        match self {
            GuideClient::WeChat => "右上角「…」",
            GuideClient::Qq => "右上角「⋮」或「…」",
        }
    }
}

/// Which in-app browser a User-Agent claims to be, if either. A missing or empty User-Agent is
/// not treated as either one.
pub fn detect(user_agent: Option<&str>) -> Option<GuideClient> {
    let ua = user_agent
        .map(str::trim)
        .filter(|ua| !ua.is_empty())?
        .to_ascii_lowercase();
    if ["micromessenger", "wechat", "weixin"]
        .iter()
        .any(|needle| ua.contains(needle))
    {
        Some(GuideClient::WeChat)
    } else if ["qq/", "qqbrowser", "mqqbrowser"]
        .iter()
        .any(|needle| ua.contains(needle))
    {
        Some(GuideClient::Qq)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WECHAT: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.54(0x1800363a) NetType/WIFI Language/zh_CN";
    const QQ: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 QQ/8.9.78.612 V1_IPH_SQ_8.9.78_1_APP_A";
    const QQ_BROWSER: &str = "Mozilla/5.0 (Linux; U; Android 13; zh-cn) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 MQQBrowser/14.1";
    const CHROME: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

    #[test]
    fn recognizes_wechat_qq_and_qq_browser() {
        assert_eq!(detect(Some(WECHAT)), Some(GuideClient::WeChat));
        assert_eq!(detect(Some(QQ)), Some(GuideClient::Qq));
        assert_eq!(detect(Some(QQ_BROWSER)), Some(GuideClient::Qq));
    }

    #[test]
    fn leaves_regular_browsers_and_empty_agents_alone() {
        assert_eq!(detect(Some(CHROME)), None);
        assert_eq!(detect(Some("")), None);
        assert_eq!(detect(None), None);
    }
}
