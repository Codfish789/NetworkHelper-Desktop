/// Canonical BCP-47 locale normalization and native system tray localization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locale {
    EnUS,
    ZhCN,
    ZhTW,
    JaJP,
}

#[derive(Debug, Clone, Copy)]
pub struct TrayStrings {
    pub tooltip: &'static str,
    pub open: &'static str,
    pub optimize: &'static str,
    pub restore: &'static str,
    pub quit: &'static str,
}

impl Locale {
    pub fn as_str(self) -> &'static str {
        match self {
            Locale::EnUS => "en-US",
            Locale::ZhCN => "zh-CN",
            Locale::ZhTW => "zh-TW",
            Locale::JaJP => "ja-JP",
        }
    }

    pub fn from_tag(raw: &str) -> Self {
        let base = raw
            .trim()
            .split(&['.', '@'][..])
            .next()
            .unwrap_or("")
            .to_lowercase()
            .replace('_', "-");
        if base.starts_with("zh-tw")
            || base.starts_with("zh-hk")
            || base.starts_with("zh-mo")
            || base.starts_with("zh-hant")
        {
            Locale::ZhTW
        } else if base.starts_with("zh") {
            Locale::ZhCN
        } else if base.starts_with("ja") {
            Locale::JaJP
        } else {
            Locale::EnUS
        }
    }

    pub fn detect_system() -> Self {
        for key in ["NETWORKHELPER_LANG", "LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(key) {
                if !val.trim().is_empty() && !val.eq_ignore_ascii_case("auto") {
                    return Self::from_tag(&val);
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            let mut buf = [0u16; 85];
            let len = unsafe {
                windows_sys::Win32::Globalization::GetUserDefaultLocaleName(
                    buf.as_mut_ptr(),
                    buf.len() as i32,
                )
            };
            if len > 1 {
                let tag = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
                if !tag.trim().is_empty() {
                    return Self::from_tag(&tag);
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Ok(out) = std::process::Command::new("/usr/bin/defaults")
                .args(["read", "-g", "AppleLanguages"])
                .output()
            {
                if out.status.success() {
                    let raw = String::from_utf8_lossy(&out.stdout);
                    for line in raw.lines() {
                        let cleaned = line
                            .trim()
                            .trim_matches(|c| matches!(c, '(' | ')' | ',' | '"' | '\''))
                            .trim();
                        if !cleaned.is_empty() {
                            return Self::from_tag(cleaned);
                        }
                    }
                }
            }
            if let Ok(out) = std::process::Command::new("/usr/bin/defaults")
                .args(["read", "-g", "AppleLocale"])
                .output()
            {
                if out.status.success() {
                    let tag = String::from_utf8_lossy(&out.stdout);
                    if !tag.trim().is_empty() {
                        return Self::from_tag(tag.trim());
                    }
                }
            }
        }
        Locale::EnUS
    }

    pub fn tray_strings(self) -> TrayStrings {
        match self {
            Locale::EnUS => TrayStrings {
                tooltip: "NetworkHelper Desktop",
                open: "Open NetworkHelper Desktop",
                optimize: "Quick Probe & Optimize",
                restore: "Restore Hosts",
                quit: "Quit Desktop UI (Core Keeps Running)",
            },
            Locale::ZhCN => TrayStrings {
                tooltip: "NetworkHelper 桌面端",
                open: "打开 NetworkHelper 桌面端",
                optimize: "快速测速并优化",
                restore: "还原 Hosts",
                quit: "退出桌面界面（Core 继续后台运行）",
            },
            Locale::ZhTW => TrayStrings {
                tooltip: "NetworkHelper 桌面端",
                open: "開啟 NetworkHelper 桌面端",
                optimize: "快速測速並最佳化",
                restore: "還原 Hosts",
                quit: "結束桌面介面（Core 繼續於背景執行）",
            },
            Locale::JaJP => TrayStrings {
                tooltip: "NetworkHelper デスクトップ",
                open: "NetworkHelper デスクトップを開く",
                optimize: "クイック測定＆最適化",
                restore: "Hosts を復元",
                quit: "デスクトップ UI を終了（Core は稼働継続）",
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Locale;

    #[test]
    fn normalizes_supported_locales() {
        assert_eq!(Locale::from_tag("en_US.UTF-8"), Locale::EnUS);
        assert_eq!(Locale::from_tag("zh-CN"), Locale::ZhCN);
        assert_eq!(Locale::from_tag("zh_HK.UTF-8"), Locale::ZhTW);
        assert_eq!(Locale::from_tag("zh-Hant-TW"), Locale::ZhTW);
        assert_eq!(Locale::from_tag("ja"), Locale::JaJP);
        assert_eq!(Locale::from_tag("fr-FR"), Locale::EnUS);
    }

    #[test]
    fn tray_strings_non_empty_for_all_locales() {
        for loc in [Locale::EnUS, Locale::ZhCN, Locale::ZhTW, Locale::JaJP] {
            let s = loc.tray_strings();
            assert!(!s.tooltip.is_empty());
            assert!(!s.open.is_empty());
            assert!(!s.optimize.is_empty());
            assert!(!s.restore.is_empty());
            assert!(!s.quit.is_empty());
        }
    }
}
