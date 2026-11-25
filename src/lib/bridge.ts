import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AuditEntry,
  CoreSnapshot,
  DoctorReport,
  EndpointConfig,
  HostsBackupInfo,
  JobSnapshot,
  LogEntry,
  Rule,
  ServiceBridgeStatus,
  Subscription,
  SubscriptionPreviewResult,
  SubscriptionSyncResult,
} from "../types/api";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(`Tauri runtime unavailable for command '${cmd}'. Run via 'npm run tauri dev'.`);
  }
  return invoke<T>(cmd, args);
}

export const desktopApi = {
  setUiLocale: (locale: string) => call<string>("set_ui_locale", { locale }),
  getCoreEndpoint: () => call<EndpointConfig>("get_core_endpoint"),
  setCoreEndpoint: (httpUrl: string, secret?: string, mode?: string) =>
    call<EndpointConfig>("set_core_endpoint", { httpUrl, secret, mode }),
  resetCoreEndpoint: () => call<EndpointConfig>("reset_core_endpoint"),

  snapshot: () => call<CoreSnapshot>("core_snapshot"),
  doctor: () => call<DoctorReport>("core_doctor"),
  logs: (level?: string, limit = 200) => call<LogEntry[]>("core_logs", { level, limit }),
  auditLogs: (limit = 100) => call<AuditEntry[]>("core_audit_logs", { limit }),
  supportBundle: () => call<Record<string, unknown>>("core_support_bundle"),
  hostsBackups: () => call<HostsBackupInfo[]>("core_hosts_backups"),
  restoreBackup: (backupId: string) => call<Record<string, unknown>>("core_restore_backup", { backupId }),

  startProbe: (fresh = false, withSpeed = false, ruleIds?: string[]) =>
    call<JobSnapshot>("core_start_probe", { ruleIds, fresh, withSpeed }),
  startPreview: (fresh = false, withSpeed = false, ruleIds?: string[]) =>
    call<JobSnapshot>("core_start_preview", { ruleIds, fresh, withSpeed }),
  commitPreview: (planId: string) => call<Record<string, unknown>>("core_commit_preview", { planId }),
  restoreHosts: (fromBackup = false) => call<Record<string, unknown>>("core_restore_hosts", { fromBackup }),
  startHealth: () => call<JobSnapshot>("core_start_health"),
  startResolvers: (domain?: string) => call<JobSnapshot>("core_start_resolvers", { domain }),
  cancelJob: (jobId: string) => call<JobSnapshot>("core_cancel_job", { jobId }),

  upsertRule: (rule: Rule) => call("core_upsert_rule", { rule }),
  patchRule: (id: string, patch: Record<string, unknown>) => call("core_patch_rule", { id, patch }),
  deleteRule: (id: string) => call("core_delete_rule", { id }),
  toggleGroup: (group: string, enabled: boolean) => call("core_toggle_group", { group, enabled }),
  importRules: (content?: string, url?: string) => call("core_import_rules", { content, url }),
  exportRules: () => call<string>("core_export_rules"),
  patchConfig: (patch: Record<string, unknown>) => call("core_patch_config", { patch }),

  proxyAction: (action: "start" | "stop" | "restart") => call("core_proxy_action", { action }),
  caAction: (action: "init" | "install" | "remove") => call("core_ca_action", { action }),
  caRotate: (reinstallTrust = true) => call("core_ca_rotate", { reinstallTrust }),
  redirectAction: (action: "install" | "remove") => call("core_redirect_action", { action }),
  schedulerAction: (action: "start" | "stop", payload?: Record<string, unknown>) =>
    call("core_scheduler_action", { action, payload }),
  cloudflareRefresh: () => call("core_cloudflare_refresh"),
  listSubscriptions: () => call<{ version: number; subscriptions: Subscription[] }>("core_list_subscriptions"),
  upsertSubscription: (subscription: Subscription) => call("core_upsert_subscription", { subscription }),
  patchSubscription: (id: string, patch: Record<string, unknown>) => call("core_patch_subscription", { id, patch }),
  deleteSubscription: (id: string, removeRules = true) => call("core_delete_subscription", { id, removeRules }),
  previewSubscription: (id: string) => call<SubscriptionPreviewResult>("core_preview_subscription", { id }),
  syncSubscription: (id: string, force = false, apply = false) =>
    call<SubscriptionSyncResult>("core_sync_subscription", { id, force, apply }),
  syncAllSubscriptions: (force = false, apply = false) =>
    call<SubscriptionSyncResult[]>("core_sync_all_subscriptions", { force, apply }),
  ipUpdateAction: (action: "start" | "stop" | "run") => call("core_ip_update_action", { action }),

  // SYSTEM Service Mode & User Sidecar lifecycle
  serviceStatus: () => call<ServiceBridgeStatus>("service_status"),
  serviceInstall: () => call<string>("service_install"),
  serviceUninstall: () => call<string>("service_uninstall"),
  serviceStartCore: () => call("service_start_core"),
  serviceStopCore: () => call("service_stop_core"),
  serviceRestartCore: () => call("service_restart_core"),
  sidecarStartCore: (coreBinary?: string) => call<string>("sidecar_start_core", { coreBinary }),
  sidecarStopCore: () => call<string>("sidecar_stop_core"),

  onCoreEvent: async (cb: (event: Record<string, unknown>) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<Record<string, unknown>>("core-event", (ev) => cb(ev.payload));
  },
  onCoreConnection: async (cb: (connected: boolean) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ connected: boolean }>("core-connection", (ev) => cb(ev.payload.connected));
  },
};
