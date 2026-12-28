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
    pub status_idle: &'static str,
    pub status_active_prefix: &'static str,
    pub open: &'static str,
    pub start: &'static str,
    pub update: &'static str,
    pub stop: &'static str,
    pub mode_menu: &'static str,
    pub mode_hosts: &'static str,
    pub mode_sni: &'static str,
    pub mode_combined: &'static str,
    pub flush_dns: &'static str,
    pub quit: &'static str,
    pub action_failed_prefix: &'static str,
    pub restore_failed: &'static str,
    pub restore_partial: &'static str,
    pub apply_failed: &'static str,
    pub apply_partial: &'static str,
    pub flush_failed: &'static str,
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
                tooltip: "NetworkHelper",
                status_idle: "Idle",
                status_active_prefix: "Active",
                open: "Open",
                start: "Start",
                update: "Update",
                stop: "Restore mappings",
                mode_menu: "Mode",
                mode_hosts: "Hosts",
                mode_sni: "SNI",
                mode_combined: "Combined",
                flush_dns: "Flush DNS",
                quit: "Quit",
                action_failed_prefix: "Failed",
                restore_failed: "Hosts restore failed",
                restore_partial: "Hosts restore completed partially",
                apply_failed: "Hosts update failed",
                apply_partial: "Hosts update completed partially",
                flush_failed: "DNS cache flush failed",
            },
            Locale::ZhCN => TrayStrings {
                tooltip: "NetworkHelper",
                status_idle: "未启用",
                status_active_prefix: "已启用",
                open: "打开",
                start: "开始",
                update: "更新",
                stop: "还原映射",
                mode_menu: "模式",
                mode_hosts: "Hosts",
                mode_sni: "SNI",
                mode_combined: "组合",
                flush_dns: "刷新 DNS",
                quit: "退出",
                action_failed_prefix: "操作失败",
                restore_failed: "Hosts 还原失败",
                restore_partial: "Hosts 还原部分完成",
                apply_failed: "Hosts 更新失败",
                apply_partial: "Hosts 更新部分完成",
                flush_failed: "DNS 缓存刷新失败",
            },
            Locale::ZhTW => TrayStrings {
                tooltip: "NetworkHelper",
                status_idle: "未啟用",
                status_active_prefix: "已啟用",
                open: "開啟",
                start: "開始",
                update: "更新",
                stop: "還原對應",
                mode_menu: "模式",
                mode_hosts: "Hosts",
                mode_sni: "SNI",
                mode_combined: "組合",
                flush_dns: "清除 DNS",
                quit: "結束",
                action_failed_prefix: "操作失敗",
                restore_failed: "Hosts 還原失敗",
                restore_partial: "Hosts 還原部分完成",
                apply_failed: "Hosts 更新失敗",
                apply_partial: "Hosts 更新部分完成",
                flush_failed: "DNS 快取清除失敗",
            },
            Locale::JaJP => TrayStrings {
                tooltip: "NetworkHelper",
                status_idle: "待機中",
                status_active_prefix: "有効",
                open: "開く",
                start: "開始",
                update: "更新",
                stop: "マッピングを解除",
                mode_menu: "モード",
                mode_hosts: "Hosts",
                mode_sni: "SNI",
                mode_combined: "併用",
                flush_dns: "DNS 更新",
                quit: "終了",
                action_failed_prefix: "操作失敗",
                restore_failed: "Hosts の復元に失敗しました",
                restore_partial: "Hosts の復元が一部のみ完了しました",
                apply_failed: "Hosts の更新に失敗しました",
                apply_partial: "Hosts の更新が一部のみ完了しました",
                flush_failed: "DNS キャッシュのフラッシュに失敗しました",
            },
        }
    }

    /// Formats the localized tray menu live status header line (concise, no app name prefix).
    pub fn format_tray_status(self, active: bool, entry_count: usize) -> String {
        let s = self.tray_strings();
        if active && entry_count > 0 {
            format!("{} ({})", s.status_active_prefix, entry_count)
        } else {
            s.status_idle.to_string()
        }
    }

    /// Formats the native hover tooltip (`NetworkHelper · Active (83)` / `NetworkHelper · Idle`).
    pub fn format_tray_tooltip(self, active: bool, entry_count: usize) -> String {
        let s = self.tray_strings();
        format!(
            "{} · {}",
            s.tooltip,
            self.format_tray_status(active, entry_count)
        )
    }

    /// Returns the dynamic primary tray action label (`Start` when inactive, `Update` when active).
    pub fn format_tray_primary_action(self, active: bool, entry_count: usize) -> &'static str {
        let s = self.tray_strings();
        if active && entry_count > 0 {
            s.update
        } else {
            s.start
        }
    }

    /// Formats a localized summary when an apply outcome skips rules due to no usable candidate.
    pub fn format_skipped_rules(self, count: usize, rules: &[String]) -> String {
        let shown: Vec<&str> = rules.iter().take(4).map(String::as_str).collect();
        let extra = rules.len().saturating_sub(shown.len());
        let list = if shown.is_empty() {
            String::new()
        } else if extra > 0 {
            format!("{} (+{})", shown.join(", "), extra)
        } else {
            shown.join(", ")
        };
        let n = count.max(rules.len());
        match self {
            Locale::EnUS => {
                if list.is_empty() {
                    format!("Skipped {} rule(s) with no usable candidate", n)
                } else {
                    format!("Skipped {} rule(s) with no usable candidate: {}", n, list)
                }
            }
            Locale::ZhCN => {
                if list.is_empty() {
                    format!("已跳过 {} 条无可用候选的规则", n)
                } else {
                    format!("已跳过 {} 条无可用候选的规则：{}", n, list)
                }
            }
            Locale::ZhTW => {
                if list.is_empty() {
                    format!("已略過 {} 條無可用候選的規則", n)
                } else {
                    format!("已略過 {} 條無可用候選的規則：{}", n, list)
                }
            }
            Locale::JaJP => {
                if list.is_empty() {
                    format!("利用可能な候補がない {} 件のルールをスキップしました", n)
                } else {
                    format!(
                        "利用可能な候補がない {} 件のルールをスキップしました: {}",
                        n, list
                    )
                }
            }
        }
    }

    /// Formats a tray tooltip reflecting the latest error, safely bounded for OS tooltip limits
    /// (Windows `NOTIFYICONDATA.szTip` caps at 128 UTF-16 code units).
    pub fn format_tray_error_tooltip(self, detail: &str) -> String {
        let s = self.tray_strings();
        let cleaned = detail.replace(['\r', '\n'], " ");
        let trimmed = cleaned.trim();
        let raw = if trimmed.is_empty() {
            format!("{} — {}", s.tooltip, s.action_failed_prefix)
        } else {
            format!("{} — {}: {}", s.tooltip, s.action_failed_prefix, trimmed)
        };
        const MAX_CHARS: usize = 120;
        let mut count = 0usize;
        for (idx, ch) in raw.char_indices() {
            let units = ch.len_utf16();
            if count + units > MAX_CHARS - 1 {
                return format!("{}…", &raw[..idx]);
            }
            count += units;
        }
        raw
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
    fn tray_strings_concise_and_non_empty_for_all_locales() {
        for loc in [Locale::EnUS, Locale::ZhCN, Locale::ZhTW, Locale::JaJP] {
            let s = loc.tray_strings();
            assert!(!s.tooltip.is_empty());
            assert!(!s.status_idle.is_empty());
            assert!(!s.status_active_prefix.is_empty());
            assert!(!s.status_idle.contains("NetworkHelper"));
            assert!(!s.status_active_prefix.contains("NetworkHelper"));
            assert!(!s.open.is_empty() && !s.open.contains("NetworkHelper"));
            assert!(!s.start.is_empty());
            assert!(!s.update.is_empty());
            assert_ne!(s.start, s.update);
            assert!(!s.stop.is_empty());
            assert!(!s.mode_menu.is_empty());
            assert!(!s.mode_hosts.is_empty());
            assert!(!s.mode_sni.is_empty());
            assert!(!s.mode_combined.is_empty());
            assert!(!s.flush_dns.is_empty());
            assert!(!s.quit.is_empty() && !s.quit.contains("NetworkHelper"));
            assert!(!s.action_failed_prefix.is_empty());
            assert!(!s.restore_failed.is_empty());
            assert!(!s.restore_partial.is_empty());
            assert!(!s.apply_failed.is_empty());
            assert!(!s.apply_partial.is_empty());
            assert!(!s.flush_failed.is_empty());
            assert!(loc.format_tray_status(true, 6).contains("(6)"));
            assert!(!loc.format_tray_status(true, 6).contains("NetworkHelper"));
            assert_eq!(loc.format_tray_status(false, 0), s.status_idle);
            assert_eq!(loc.format_tray_primary_action(false, 0), s.start);
            assert_eq!(loc.format_tray_primary_action(true, 6), s.update);
            assert!(loc.format_tray_tooltip(true, 6).contains("NetworkHelper"));
            let skipped = loc.format_skipped_rules(2, &["steam".into(), "github".into()]);
            assert!(skipped.contains('2'));
            assert!(skipped.contains("steam"));
            let long_tip = loc.format_tray_error_tooltip(&"x".repeat(300));
            assert!(long_tip.encode_utf16().count() <= 120);
        }
    }
}
