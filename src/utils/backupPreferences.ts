import type { GeneralSettings } from "./appSettings";
import { STORAGE_KEY_GITHUB_TOKEN } from "./githubToken";
import { STORAGE_KEY_DEFAULT_INSTALL_DIR } from "./storeSettings";

export const STORAGE_KEY_BACKUP_INCLUDE_TOKENS = "skillhub_backup_include_tokens";

/** 需要随备份打包并在恢复时回写的前端持久化配置键（不含临时网络缓存与瞬态搜索词） */
const TRACKED_PREFERENCE_KEYS = [
  "skillhub_repo_favorites_set",
  "skillhub_repo_tags_map",
  "skillhub_tag_meta_skills",
  "skillhub_tag_meta_prompts",
  STORAGE_KEY_DEFAULT_INSTALL_DIR,
  "skillhub_selected_workspace",
  "skillhub_view_mode",
  "skillhub_prompt_view_mode",
  "skillhub_left_sidebar_open",
  "skillhub_left_sidebar_width",
  "skillhub_right_sidebar_open",
  "skillhub_right_sidebar_width",
  "skillhub_show_sub_skills",
  "skillhub_tray_show_sub_skills",
  "skillhub_collections_collapsed",
  "skillhub_singles_collapsed",
  "skillhub_recent_icons",
  "skillhub_about_star_state",
  "skillhub_last_search_scope",
  STORAGE_KEY_BACKUP_INCLUDE_TOKENS,
] as const;

export interface BackupPreferencesPayload {
  version: 2;
  data: Record<string, string>;
  github_token?: string;
}

export interface BackupPreviewInfo {
  app_version: string;
  export_time: string;
  backup_format: number;
  includes_tokens: boolean;
  has_preferences: boolean;
  library_count: number;
  skill_count: number;
  prompt_count: number;
  agent_count: number;
  subscribed_repo_count: number;
}

export interface ImportBackupResult {
  preferences_json: string | null;
  includes_tokens: boolean;
  valid_directory_ids: string[];
  general_settings: GeneralSettings;
  restored_symlinks: number;
}

/** 读取用户配置的“导出备份是否包含访问令牌”开关（默认关闭，优先保护凭证安全） */
export function getBackupIncludeTokens(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY_BACKUP_INCLUDE_TOKENS) === "true";
  } catch {
    return false;
  }
}

/** 保存“导出备份是否包含访问令牌”开关 */
export function setBackupIncludeTokens(include: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY_BACKUP_INCLUDE_TOKENS, include ? "true" : "false");
  } catch {
    // 忽略存储异常
  }
}

/** 收集当前前端全部用户配置（合集星标/标签、标签元数据、布局与安装偏好及可选 GitHub Token） */
export function collectBackupPreferencesJson(includeTokens: boolean): string {
  const data: Record<string, string> = {};

  for (const key of TRACKED_PREFERENCE_KEYS) {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        data[key] = raw;
      }
    } catch {
      // 忽略单项读取异常
    }
  }

  const payload: BackupPreferencesPayload = {
    version: 2,
    data,
  };

  if (includeTokens) {
    try {
      const token = (localStorage.getItem(STORAGE_KEY_GITHUB_TOKEN) || "").trim();
      if (token) {
        payload.github_token = token;
      }
    } catch {
      // 忽略异常
    }
  }

  return JSON.stringify(payload, null, 2);
}

/** 恢复数据库成功后对齐前端 localStorage 状态，并自动清理失效的工作区/默认库/标签页悬空 ID */
export function applyRestoredBackupPreferences(result: ImportBackupResult): void {
  const validDirSet = new Set(result.valid_directory_ids);
  const firstValidDirId = result.valid_directory_ids[0] ?? null;

  try {
    // 1. 清除旧的已打开详情标签页缓存，防止指向新库中不存在的技能或提示词 ID
    localStorage.removeItem("skillhub_tabs");
    localStorage.removeItem("skillhub_active_tab");

    // 2. 同步通用设置本地缓存，确保与恢复后的 SQLite app_settings 完全一致
    localStorage.setItem("skillhub_general_settings", JSON.stringify(result.general_settings));
  } catch {
    // 忽略异常
  }

  // 3. 若备份包内含 preferences.json（v2 格式），完整回写前端配置并校验目录 ID 合法性
  if (result.preferences_json) {
    try {
      const parsed = JSON.parse(result.preferences_json) as Partial<BackupPreferencesPayload>;
      const data = parsed && typeof parsed.data === "object" && parsed.data ? parsed.data : {};

      for (const key of TRACKED_PREFERENCE_KEYS) {
        if (key === STORAGE_KEY_DEFAULT_INSTALL_DIR) {
          const dirId = (data[key] || "").trim();
          if (dirId && validDirSet.has(dirId)) {
            localStorage.setItem(key, dirId);
          } else {
            localStorage.removeItem(key);
          }
          continue;
        }

        if (key === "skillhub_selected_workspace") {
          const wsId = (data[key] || "").trim();
          if (wsId && validDirSet.has(wsId)) {
            localStorage.setItem(key, wsId);
          } else if (firstValidDirId) {
            localStorage.setItem(key, firstValidDirId);
          } else {
            localStorage.removeItem(key);
          }
          continue;
        }

        if (key === STORAGE_KEY_BACKUP_INCLUDE_TOKENS) {
          // 保留用户本机当前的导出令牌勾选偏好，若本机尚未设置再用备份值兜底
          if (localStorage.getItem(key) === null && typeof data[key] === "string") {
            localStorage.setItem(key, data[key]);
          }
          continue;
        }

        if (Object.prototype.hasOwnProperty.call(data, key) && typeof data[key] === "string") {
          localStorage.setItem(key, data[key]);
        } else {
          localStorage.removeItem(key);
        }
      }

      // 仅当该备份包明确包含访问令牌时才覆盖 GitHub Token；无令牌备份保留本机已有 Token
      if (result.includes_tokens) {
        const restoredToken = typeof parsed.github_token === "string" ? parsed.github_token.trim() : "";
        if (restoredToken) {
          localStorage.setItem(STORAGE_KEY_GITHUB_TOKEN, restoredToken);
        } else {
          localStorage.removeItem(STORAGE_KEY_GITHUB_TOKEN);
        }
      }
      return;
    } catch (err) {
      console.warn("解析备份 preferences.json 失败，降级执行悬空 ID 清理:", err);
    }
  }

  // 4. 兼容旧版 v1 备份（无 preferences.json）：校验本机残留的默认安装库与选中工作区 ID 是否仍有效
  try {
    const currentDefaultDir = (localStorage.getItem(STORAGE_KEY_DEFAULT_INSTALL_DIR) || "").trim();
    if (currentDefaultDir && !validDirSet.has(currentDefaultDir)) {
      localStorage.removeItem(STORAGE_KEY_DEFAULT_INSTALL_DIR);
    }

    const currentWorkspace = (localStorage.getItem("skillhub_selected_workspace") || "").trim();
    if (!currentWorkspace || !validDirSet.has(currentWorkspace)) {
      if (firstValidDirId) {
        localStorage.setItem("skillhub_selected_workspace", firstValidDirId);
      } else {
        localStorage.removeItem("skillhub_selected_workspace");
      }
    }
  } catch {
    // 忽略异常
  }
}
