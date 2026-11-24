export type Locale = "en" | "zh";

const DICT: Record<Locale, Record<string, string>> = {
  en: {
    overview: "Overview",
    rules: "Rules & Groups",
    subscriptions: "Subscriptions",
    results: "Probe Results",
    resolvers: "DNS Resolvers",
    proxy: "Local Proxy & CA",
    scheduler: "Scheduler & IP Update",
    service: "System Service",
    doctor: "Doctor",
    logs: "Live Logs",
    settings: "Settings",
    healthCheck: "Health Check",
    probeOnly: "Probe Only",
    previewApply: "Preview & Apply",
    restoreHosts: "Restore Hosts",
    cancel: "Cancel",
    serviceModeActive: "SYSTEM Service Mode",
    sidecarModeActive: "User Sidecar Mode",
    disconnected: "Core Disconnected",
  },
  zh: {
    overview: "概览",
    rules: "加速规则",
    subscriptions: "云端订阅",
    results: "测速结果",
    resolvers: "解析节点",
    proxy: "本地代理与 CA",
    scheduler: "定时与 IP 更新",
    service: "系统服务模式",
    doctor: "系统自检",
    logs: "实时日志",
    settings: "设置",
    healthCheck: "健康检查",
    probeOnly: "仅测速",
    previewApply: "预览并优化",
    restoreHosts: "还原 Hosts",
    cancel: "取消任务",
    serviceModeActive: "SYSTEM 系统服务模式",
    sidecarModeActive: "用户态 Sidecar 模式",
    disconnected: "未连接核心",
  },
};

export function translate(locale: Locale, key: string): string {
  return DICT[locale]?.[key] ?? DICT.en[key] ?? key;
}
