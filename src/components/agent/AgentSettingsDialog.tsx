import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { homeDir, join } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import {
  X,
  Plus,
  Trash2,
  Folder,
  Bot,
  FolderOpen,
  Search,
  Pencil,
  RotateCcw,
  Loader2,
  ArrowRightLeft,
  Check,
  ArrowLeft,
} from "lucide-react";
import { Tooltip } from "../ui/Tooltip";
import { showToast } from "../ui/Toast";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import {
  AGENT_PRESETS,
  resolveAgentPreset,
  getPresetDetectPath,
  formatCompactSkillsPath,
  type AgentPreset,
} from "../../data/agentPresets";
import { AgentBrandIcon } from "./AgentBrandIcon";

interface AgentConfig {
  id: string;
  name: string;
  display_name: string;
  config_path: string;
  skills_path: string;
  sync_method: string;
  version?: string;
  is_enabled: boolean;
}

interface SyncRecordLite {
  skill_id: string;
  agent_id: string;
}

interface AgentSettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  isInline?: boolean;
}

type AgentViewMode = "list" | "add";
type AddClientMode = "presets" | "custom";

/** 展开路径开头的 ~ 为真实用户主目录 */
function expandHomePrefix(rawPath: string, home: string): string {
  const trimmed = rawPath.trim();
  if (!home) return trimmed;
  const cleanHome = home.replace(/[/\\]+$/, "");
  const sep = home.includes("\\") ? "\\" : "/";
  if (trimmed === "~") return cleanHome;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed.slice(2).replace(/[/\\]/g, sep);
    return `${cleanHome}${sep}${rest}`;
  }
  return trimmed;
}

/** 归一化路径用于精确比对（避免自定义路径错误占用官方预设槽位） */
function normalizePathForCompare(rawPath: string, home: string): string {
  return expandHomePrefix(rawPath, home)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/** 获取路径的上级目录（用于子目录尚未创建时的友好降级打开） */
function getParentDirectory(absPath: string): string | null {
  const trimmed = absPath.replace(/[/\\]+$/, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash <= 0) return null;
  return trimmed.slice(0, lastSlash);
}

/** 轻量 macOS 风格开关，仅负责已添加客户端的启用/停用 */
function AgentSwitch({
  checked,
  disabled = false,
  loading = false,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  loading?: boolean;
  onChange: () => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={checked}
      disabled={disabled || loading}
      onClick={(e) => {
        e.stopPropagation();
        onChange();
      }}
      className={`relative inline-flex h-[20px] w-[36px] shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed ${checked ? "bg-[var(--color-primary)]" : "bg-black/15 dark:bg-white/20"
        }`}
    >
      <span
        className={`pointer-events-none inline-flex items-center justify-center h-[16px] w-[16px] transform rounded-full bg-white shadow-xs ring-0 transition duration-200 ease-in-out ${checked ? "translate-x-[16px]" : "translate-x-0"
          }`}
      >
        {loading && <Loader2 className="w-2.5 h-2.5 animate-spin text-[var(--color-primary)]" />}
      </span>
    </button>
  );
}

export function AgentSettingsDialog({
  isOpen,
  onClose,
  isInline = false,
}: AgentSettingsDialogProps) {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [syncCountMap, setSyncCountMap] = useState<Record<string, number>>({});
  const [detectedPaths, setDetectedPaths] = useState<Set<string>>(new Set());
  const [cachedHomeDir, setCachedHomeDir] = useState<string>("");

  // 二级导航：主列表视图 vs 添加客户端子页（并行提供「从预设添加」与「自定义目录」）
  const [viewMode, setViewMode] = useState<AgentViewMode>("list");
  const [addMode, setAddMode] = useState<AddClientMode>("presets");
  const [presetQuery, setPresetQuery] = useState("");
  const [highlightedPresetId, setHighlightedPresetId] = useState<string | null>(null);
  const pendingScrollPresetIdRef = useRef<string | null>(null);
  const presetRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [busyKeys, setBusyKeys] = useState<Record<string, boolean>>({});

  // 自定义客户端表单字段
  const [newDisplayName, setNewDisplayName] = useState("");
  const [newSkillsPath, setNewSkillsPath] = useState("");
  const [isSubmittingCustom, setIsSubmittingCustom] = useState(false);

  // 原地内联编辑状态
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editSkillsPath, setEditSkillsPath] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // 应用内确认弹窗
  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmText: string;
    confirmButtonClassName?: string;
    onConfirm: () => Promise<void> | void;
  } | null>(null);

  const resolvePresetAbsPath = useCallback(
    async (preset: AgentPreset): Promise<string> => {
      try {
        const home = cachedHomeDir || (await homeDir());
        if (!cachedHomeDir && home) setCachedHomeDir(home);
        return await join(home, ...preset.defaultRelPath.split("/"));
      } catch {
        return `~/${preset.defaultRelPath}`;
      }
    },
    [cachedHomeDir]
  );

  const getPresetResolvedPathSync = useCallback(
    (preset: AgentPreset): string => {
      if (!cachedHomeDir) return `~/${preset.defaultRelPath}`;
      const sep = cachedHomeDir.includes("\\") ? "\\" : "/";
      const cleanHome = cachedHomeDir.replace(/[/\\]+$/, "");
      const rel = preset.defaultRelPath.replace(/\//g, sep);
      return `${cleanHome}${sep}${rel}`;
    },
    [cachedHomeDir]
  );

  const fetchAgentsAndCounts = useCallback(async () => {
    try {
      const data = await invoke<AgentConfig[]>("get_agents");
      const list = (data || []).map(a => ({
        ...a,
        is_enabled: a.is_enabled !== false,
      }));
      setAgents(list);

      const countsEntries = await Promise.all(
        list.map(async a => {
          try {
            const recs = await invoke<SyncRecordLite[]>("get_sync_records_for_agent", {
              agentId: a.id,
            });
            return [a.id, recs?.length || 0] as const;
          } catch {
            return [a.id, 0] as const;
          }
        })
      );
      setSyncCountMap(Object.fromEntries(countsEntries));
    } catch (e) {
      console.error(e);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setViewMode("list");
      setAddMode("presets");
      setPresetQuery("");
      setHighlightedPresetId(null);
      pendingScrollPresetIdRef.current = null;
      setEditingAgentId(null);
      return;
    }
    fetchAgentsAndCounts();

    homeDir()
      .then(h => {
        if (h) setCachedHomeDir(h);
      })
      .catch(() => { });

    const detectPaths = Array.from(new Set(AGENT_PRESETS.map(getPresetDetectPath)));
    invoke<string[]>("detect_installed_agent_paths", { relPaths: detectPaths })
      .then(found => setDetectedPaths(new Set(found || [])))
      .catch(() => setDetectedPaths(new Set()));
  }, [isOpen, fetchAgentsAndCounts]);

  // 在添加子页内按 Esc 返回主列表页（不冒泡关闭外部设置弹窗）
  useEffect(() => {
    if (!isOpen || viewMode !== "add" || confirmState) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setViewMode("list");
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen, viewMode, confirmState]);

  // 点击空状态走马灯品牌进入预设列表时，平滑滚动定位到对应行并短暂高亮提示
  useEffect(() => {
    if (viewMode !== "add" || addMode !== "presets") {
      setHighlightedPresetId(null);
      pendingScrollPresetIdRef.current = null;
      return;
    }
    const targetId = pendingScrollPresetIdRef.current;
    if (!targetId) return;
    pendingScrollPresetIdRef.current = null;

    let highlightTimer: number | null = null;
    const rafId = requestAnimationFrame(() => {
      const rowEl = presetRowRefs.current.get(targetId);
      if (!rowEl) return;
      rowEl.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightedPresetId(targetId);
      highlightTimer = window.setTimeout(() => {
        setHighlightedPresetId(curr => (curr === targetId ? null : curr));
      }, 1800);
    });

    return () => {
      cancelAnimationFrame(rafId);
      if (highlightTimer !== null) {
        window.clearTimeout(highlightTimer);
      }
    };
  }, [viewMode, addMode]);

  // 严格按归一化绝对路径建立索引：仅当用户实际添加了该官方默认目录时才算「已添加」，绝不被自定义路径占用
  const agentByOfficialPath = useMemo(() => {
    const map = new Map<string, AgentConfig>();
    for (const agent of agents) {
      const norm = normalizePathForCompare(agent.skills_path, cachedHomeDir);
      if (norm && !map.has(norm)) {
        map.set(norm, agent);
      }
    }
    return map;
  }, [agents, cachedHomeDir]);

  // 走马灯展示的品牌列表：按 iconKey 去重并排除通用目录占位，避免同品牌重复滚动
  const marqueePresets = useMemo(() => {
    const seen = new Set<string>();
    const list: AgentPreset[] = [];
    for (const preset of AGENT_PRESETS) {
      if (preset.iconKey === "agents" || seen.has(preset.iconKey)) continue;
      seen.add(preset.iconKey);
      list.push(preset);
    }
    return list;
  }, []);

  // 官方预设库排序（本机已检测置顶）与关键词搜索
  const { sortedFilteredPresets, detectedPresetCount } = useMemo(() => {
    const q = presetQuery.trim().toLowerCase();
    const detected: AgentPreset[] = [];
    const others: AgentPreset[] = [];

    for (const preset of AGENT_PRESETS) {
      const isDetected = detectedPaths.has(getPresetDetectPath(preset));
      if (isDetected) detected.push(preset);
      else others.push(preset);
    }

    const ordered = [...detected, ...others];
    const filtered = !q
      ? ordered
      : ordered.filter(
        p =>
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          p.desc.toLowerCase().includes(q) ||
          p.defaultRelPath.toLowerCase().includes(q)
      );

    return {
      sortedFilteredPresets: filtered,
      detectedPresetCount: detected.length,
    };
  }, [presetQuery, detectedPaths]);

  const setKeyBusy = (key: string, busy: boolean) => {
    setBusyKeys(prev => ({ ...prev, [key]: busy }));
  };

  const pickDirectory = async (onPick: (dir: string) => void) => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
      });
      if (selected && typeof selected === "string") {
        onPick(selected);
      }
    } catch (e) {
      console.error(e);
    }
  };

  // 打开/定位到该客户端的技能文件夹（兼容 ~/ 路径与目录尚未创建场景）
  const handleOpenSkillsFolder = async (rawPath: string) => {
    try {
      const home = cachedHomeDir || (await homeDir().catch(() => ""));
      if (!cachedHomeDir && home) setCachedHomeDir(home);
      const absPath = expandHomePrefix(rawPath, home);
      if (!absPath) return;

      const exists = await invoke<boolean>("check_exists", { path: absPath });
      if (exists) {
        await invoke("open_local_folder", { path: absPath });
        return;
      }

      const parentDir = getParentDirectory(absPath);
      if (parentDir) {
        const parentExists = await invoke<boolean>("check_exists", { path: parentDir });
        if (parentExists) {
          await invoke("open_local_folder", { path: parentDir });
          showToast("技能子目录尚未创建，已为你打开上级目录（首次同步时会自动生成）", "info");
          return;
        }
      }

      showToast("该技能目录尚未创建（首次同步技能时会自动生成）", "info");
    } catch (e) {
      console.error(e);
      showToast(`打开目录失败: ${e}`, "error");
    }
  };

  const startEditing = (agent: AgentConfig) => {
    if (editingAgentId === agent.id) {
      setEditingAgentId(null);
      return;
    }
    setEditingAgentId(agent.id);
    setEditDisplayName(agent.display_name);
    setEditSkillsPath(agent.skills_path);
  };

  const handleSaveEdit = async (agent: AgentConfig) => {
    const trimmedDisplay = editDisplayName.trim();
    const trimmedPath = editSkillsPath.trim();
    if (!trimmedDisplay || !trimmedPath) {
      showToast("名称和 Skills 目录不能为空", "error");
      return;
    }

    setIsSavingEdit(true);
    try {
      const migrated = await invoke<number>("update_agent", {
        agent: {
          ...agent,
          name: agent.name,
          display_name: trimmedDisplay,
          skills_path: trimmedPath,
        },
      });
      await fetchAgentsAndCounts();
      setEditingAgentId(null);
      if (migrated > 0) {
        showToast(`已保存「${trimmedDisplay}」，并自动迁移 ${migrated} 个技能软链接`, "success");
      } else {
        showToast(`已更新「${trimmedDisplay}」配置`, "success");
      }
    } catch (e) {
      console.error(e);
      showToast(`保存失败: ${e}`, "error");
    } finally {
      setIsSavingEdit(false);
    }
  };

  // 从只读官方预设库一键添加（保证唯一标识不与已有自定义项冲突）
  const handleAddOfficialPreset = async (preset: AgentPreset) => {
    const busyKey = `preset_${preset.id}`;
    setKeyBusy(busyKey, true);
    try {
      const resolvedPath = await resolvePresetAbsPath(preset);
      const existingNames = new Set(agents.map(a => a.name.toLowerCase()));
      let safeSlug = preset.id;
      if (existingNames.has(safeSlug.toLowerCase())) {
        let suffix = 2;
        while (existingNames.has(`${preset.id}-${suffix}`.toLowerCase())) {
          suffix += 1;
        }
        safeSlug = `${preset.id}-${suffix}`;
      }

      const newAgent: AgentConfig = {
        id: crypto.randomUUID(),
        name: safeSlug,
        display_name: preset.name,
        config_path: "",
        skills_path: resolvedPath,
        sync_method: "symlink",
        is_enabled: true,
      };
      await invoke("add_agent", { agent: newAgent });
      await fetchAgentsAndCounts();
      showToast(`已添加 ${preset.name}（~/${preset.defaultRelPath}）`, "success");
    } catch (e) {
      console.error(e);
      showToast(`添加失败: ${e}`, "error");
    } finally {
      setKeyBusy(busyKey, false);
    }
  };

  // 切换已添加客户端的启用/停用状态（纯粹启停，保留配置）
  const handleToggleAgentEnabled = async (agent: AgentConfig, nextEnabled: boolean) => {
    const syncCount = syncCountMap[agent.id] || 0;

    if (!nextEnabled && syncCount > 0) {
      setConfirmState({
        title: `停用「${agent.display_name}」？`,
        message: `该客户端当前已同步 ${syncCount} 个技能。停用后将取消这些同步并清理对应磁盘软链接。\n\n客户端名称与路径配置会保留在列表中，后续可随时重新开启。`,
        confirmText: "确认停用",
        confirmButtonClassName: "bg-amber-600 hover:bg-amber-700",
        onConfirm: async () => {
          setConfirmState(null);
          setKeyBusy(agent.id, true);
          try {
            const cleared = await invoke<number>("toggle_agent_enabled", {
              id: agent.id,
              isEnabled: false,
              clearSymlinks: true,
            });
            await fetchAgentsAndCounts();
            showToast(
              cleared > 0
                ? `已停用 ${agent.display_name}，并清理 ${cleared} 个软链接`
                : `已停用 ${agent.display_name}`,
              "info"
            );
          } catch (e) {
            console.error(e);
            showToast(`停用失败: ${e}`, "error");
          } finally {
            setKeyBusy(agent.id, false);
          }
        },
      });
      return;
    }

    setKeyBusy(agent.id, true);
    try {
      await invoke<number>("toggle_agent_enabled", {
        id: agent.id,
        isEnabled: nextEnabled,
        clearSymlinks: false,
      });
      await fetchAgentsAndCounts();
      showToast(
        nextEnabled ? `已启用 ${agent.display_name}` : `已停用 ${agent.display_name}`,
        nextEnabled ? "success" : "info"
      );
    } catch (e) {
      console.error(e);
      showToast(`操作失败: ${e}`, "error");
    } finally {
      setKeyBusy(agent.id, false);
    }
  };

  // 底层从 SkillHub 同步列表移除客户端（后端同步清理通过 SkillHub 创建的磁盘软链，不动原客户端文件）
  const executeRemoveAgent = async (agent: AgentConfig, toastPrefix: string = "已移除") => {
    setKeyBusy(agent.id, true);
    try {
      await invoke("delete_agent", { id: agent.id });
      if (editingAgentId === agent.id) setEditingAgentId(null);
      await fetchAgentsAndCounts();
      showToast(`${toastPrefix} ${agent.display_name}`, "info");
    } catch (e) {
      console.error(e);
      showToast(`移除失败: ${e}`, "error");
    } finally {
      setKeyBusy(agent.id, false);
    }
  };

  // 弹出移除确认（明确说明仅移出同步列表，不会影响客户端本身与原有文件）
  const handleRequestDeleteAgent = (agent: AgentConfig) => {
    const syncCount = syncCountMap[agent.id] || 0;
    setConfirmState({
      title: `移除「${agent.display_name}」？`,
      message:
        syncCount > 0
          ? `仅从 SkillHub 同步列表中移除，不会影响客户端软件及其原有文件。此前通过 SkillHub 同步的 ${syncCount} 个技能软链接将被清理。`
          : `仅从 SkillHub 同步列表中移除，不会影响客户端软件及其原有文件，后续可随时通过「+ 添加客户端」重新添加。`,
      confirmText: "确认移除",
      confirmButtonClassName: "bg-red-500 hover:bg-red-600",
      onConfirm: async () => {
        setConfirmState(null);
        await executeRemoveAgent(agent, "已移除");
      },
    });
  };

  const handleAddCustomAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedDisplay = newDisplayName.trim();
    const trimmedPath = newSkillsPath.trim();
    if (!trimmedDisplay || !trimmedPath) return;

    // 基于客户端名称自动生成唯一内部标识，避免用户手动填写及与已有客户端重名冲突
    const baseSlug =
      trimmedDisplay
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "custom-agent";
    const existingNames = new Set(agents.map(a => a.name.toLowerCase()));
    let safeSlug = baseSlug;
    if (existingNames.has(safeSlug.toLowerCase())) {
      let suffix = 2;
      while (existingNames.has(`${baseSlug}-${suffix}`.toLowerCase())) {
        suffix += 1;
      }
      safeSlug = `${baseSlug}-${suffix}`;
    }

    setIsSubmittingCustom(true);
    try {
      const newAgent: AgentConfig = {
        id: crypto.randomUUID(),
        name: safeSlug,
        display_name: trimmedDisplay,
        config_path: "",
        skills_path: trimmedPath,
        sync_method: "symlink",
        is_enabled: true,
      };
      await invoke("add_agent", { agent: newAgent });
      await fetchAgentsAndCounts();
      setViewMode("list");
      setNewDisplayName("");
      setNewSkillsPath("");
      showToast(`已添加 ${trimmedDisplay}`, "success");
    } catch (e) {
      console.error(e);
      showToast(`添加失败: ${e}`, "error");
    } finally {
      setIsSubmittingCustom(false);
    }
  };

  if (!isOpen) return null;

  const renderInlineEditor = (agent: AgentConfig) => {
    const liveMatchedPreset = resolveAgentPreset({
      name: agent.name,
      display_name: editDisplayName,
      skills_path: editSkillsPath,
    });
    const defaultAbsPath = liveMatchedPreset ? getPresetResolvedPathSync(liveMatchedPreset) : "";
    const canRestoreDefault =
      Boolean(liveMatchedPreset) &&
      Boolean(defaultAbsPath) &&
      normalizePathForCompare(editSkillsPath, cachedHomeDir) !==
      normalizePathForCompare(defaultAbsPath, cachedHomeDir);
    const syncCount = syncCountMap[agent.id] || 0;
    const pathWillMigrate =
      syncCount > 0 &&
      normalizePathForCompare(editSkillsPath, cachedHomeDir) !==
      normalizePathForCompare(agent.skills_path, cachedHomeDir);

    return (
      <div className="bg-black/[0.02] dark:bg-white/[0.025] border-t border-black/[0.06] dark:border-white/[0.06] px-4 py-3.5 space-y-3 animate-in fade-in duration-150">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-6 h-6 rounded-md bg-white dark:bg-white/[0.08] border border-black/[0.08] flex items-center justify-center shrink-0">
              <AgentBrandIcon
                agent={{
                  name: agent.name,
                  display_name: editDisplayName,
                  skills_path: editSkillsPath,
                }}
                presetId={liveMatchedPreset?.id}
                size={14}
              />
            </div>
            <span className="text-[12px] font-medium text-[var(--foreground)] truncate">
              编辑客户端配置
            </span>
          </div>
          {canRestoreDefault && liveMatchedPreset && (
            <button
              type="button"
              onClick={async () => {
                const resolved = await resolvePresetAbsPath(liveMatchedPreset);
                setEditSkillsPath(resolved);
              }}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-primary)] hover:underline cursor-pointer shrink-0"
            >
              <RotateCcw className="w-3 h-3" />
              <span>恢复官方默认目录</span>
            </button>
          )}
        </div>

        <div className="space-y-1">
          <label className="text-[11.5px] font-medium text-[var(--color-muted)] block">
            名称 <span className="text-red-500">*</span>
          </label>
          <input
            type="text"
            value={editDisplayName}
            onChange={e => setEditDisplayName(e.target.value)}
            placeholder="如 Claude Code、Kiro"
            className="w-full px-2.5 py-1.5 text-[12.5px] rounded-lg border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.04] text-[var(--foreground)] focus:outline-none focus:border-[var(--color-primary)]"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[11.5px] font-medium text-[var(--color-muted)] block">
            Skills 目录 <span className="text-red-500">*</span>
          </label>
          <div className="flex gap-2">
            <input
              type="text"
              value={editSkillsPath}
              onChange={e => setEditSkillsPath(e.target.value)}
              placeholder="输入或选择该客户端读取 Skills 的目录..."
              className="flex-1 min-w-0 px-2.5 py-1.5 text-[12px] font-mono rounded-lg border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.04] text-[var(--foreground)] focus:outline-none focus:border-[var(--color-primary)]"
            />
            <button
              type="button"
              onClick={() => pickDirectory(setEditSkillsPath)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.05] hover:bg-black/[0.03] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors cursor-pointer shrink-0"
            >
              <Folder className="w-3.5 h-3.5 opacity-65" />
              <span>选择目录</span>
            </button>
          </div>
        </div>

        {pathWillMigrate && (
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--color-primary)]/[0.07] text-[var(--color-primary)] text-[11.5px]">
            <ArrowRightLeft className="w-3.5 h-3.5 shrink-0" />
            <span>保存后将自动把已同步的 {syncCount} 个技能软链接迁移至新目录</span>
          </div>
        )}

        <div className="pt-2 border-t border-black/[0.05] dark:border-white/[0.05] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => setEditingAgentId(null)}
            className="px-3 py-1.5 rounded-lg text-[12px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isSavingEdit || !editDisplayName.trim() || !editSkillsPath.trim()}
            onClick={() => handleSaveEdit(agent)}
            className="px-3 py-1.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white rounded-lg text-[12px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            {isSavingEdit ? "保存中..." : "保存修改"}
          </button>
        </div>
      </div>
    );
  };

  const tabItemCls = (active: boolean) =>
    `px-3 py-1 rounded-md text-[12px] font-medium transition-all cursor-pointer select-none whitespace-nowrap ${active
      ? "bg-white dark:bg-white/12 text-[var(--foreground)] shadow-2xs"
      : "text-[var(--color-muted)] hover:text-[var(--foreground)]"
    }`;

  const content = (
    <div
      className={`flex-1 flex flex-col ${!isInline ? "modal-glass rounded-2xl w-full max-w-2xl max-h-[85vh] relative" : "w-full"
        }`}
    >
      {!isInline && (
        <div className="px-6 py-4 border-b border-black/[0.06] dark:border-white/[0.06] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 text-[var(--foreground)]">
            <Bot className="w-4 h-4 text-[var(--color-primary)]" />
            <h2 className="text-[15px] font-semibold">Agent 同步</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="p-1.5 rounded-lg text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className={`${isInline ? "space-y-5" : "p-6 overflow-y-auto space-y-5"} flex-1`}>
        {viewMode === "list" ? (
          <>
            {/* ==================== 一级主视图：Agent 同步与已添加客户端管理 ==================== */}
            {isInline && (
              <div>
                <h3 className="text-[17px] font-semibold text-[var(--foreground)] tracking-tight">
                  Agent 同步
                </h3>
                <p className="text-[12px] text-[var(--color-muted)] mt-1">
                  通过符号链接（Symlink）将技能同步至本地 AI 客户端
                </p>
              </div>
            )}

            <div className="space-y-2.5">
              {/* 列表头部：左侧标题计数 + 有数据时右侧展示统一添加入口（空状态不重复展示主按钮） */}
              <div className="flex items-center justify-between gap-2 px-0.5 min-h-[28px]">
                <h4 className="text-[11.5px] font-medium text-[var(--color-muted)]">
                  已添加客户端 <span className="tabular-nums">({agents.length})</span>
                </h4>
                {agents.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingAgentId(null);
                      setPresetQuery("");
                      setAddMode("presets");
                      setViewMode("add");
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[12px] font-medium bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white transition-colors cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>添加客户端</span>
                  </button>
                )}
              </div>

              {agents.length === 0 ? (
                <div className="space-y-6">
                  <div className="rounded-xl border border-dashed border-black/[0.1] dark:border-white/[0.12] py-10 px-6 text-center space-y-3">
                    <div>
                      <p className="text-[13.5px] font-medium text-[var(--foreground)]">
                        添加 AI Agent 客户端
                      </p>
                      <p className="text-[12px] text-[var(--color-muted)] mt-1">
                        将 SkillHub 统一管理的技能在各 Agent 间同步和共享，一处管理，各 AI 复用
                      </p>
                    </div>
                    <div className="pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setPresetQuery("");
                          setAddMode("presets");
                          setViewMode("add");
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white rounded-lg text-[12px] font-medium transition-colors cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>添加客户端</span>
                      </button>
                    </div>
                  </div>

                  {/* 仅未添加任何客户端时展示品牌 Logo 无缝走马灯 */}
                  <div className="space-y-2.5 pt-1">
                    <p className="text-[11.5px] text-[var(--color-muted)]/85 text-center">
                      支持 {AGENT_PRESETS.length} 款主流 AI Agent 客户端
                    </p>
                    <div className="agent-marquee-wrap agent-marquee-mask w-full overflow-hidden py-1">
                      <div className="flex w-max animate-agent-marquee">
                        {[0, 1].map(copyIdx => (
                          <div
                            key={copyIdx}
                            aria-hidden={copyIdx === 1 || undefined}
                            className="flex items-center gap-2.5 pr-2.5 shrink-0"
                          >
                            {marqueePresets.map(preset => (
                              <button
                                key={`${copyIdx}-${preset.id}`}
                                type="button"
                                tabIndex={copyIdx === 1 ? -1 : undefined}
                                onClick={() => {
                                  pendingScrollPresetIdRef.current = preset.id;
                                  setPresetQuery("");
                                  setAddMode("presets");
                                  setViewMode("add");
                                }}
                                className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white dark:bg-white/[0.04] border border-black/[0.07] dark:border-white/[0.1] shadow-[0_1px_2px_rgba(0,0,0,0.03)] hover:border-[var(--color-primary)]/40 hover:shadow-xs transition-all cursor-pointer shrink-0"
                              >
                                <AgentBrandIcon presetId={preset.id} size={17} />
                                <span className="text-[12px] font-medium text-[var(--foreground)]/85 whitespace-nowrap">
                                  {preset.name}
                                </span>
                              </button>
                            ))}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.1] bg-white dark:bg-white/[0.02] divide-y divide-black/[0.06] dark:divide-white/[0.06] overflow-hidden">
                  {agents.map(agent => {
                    const isEditing = editingAgentId === agent.id;
                    const isBusy = !!busyKeys[agent.id];
                    const syncCount = syncCountMap[agent.id] || 0;
                    const compactPath = formatCompactSkillsPath(agent.skills_path);

                    return (
                      <div key={agent.id}>
                        <div className="px-3.5 py-2.5 flex items-center justify-between gap-3 hover:bg-black/[0.015] dark:hover:bg-white/[0.02] transition-colors">
                          <div
                            className={`flex items-center gap-3 min-w-0 flex-1 transition-opacity ${agent.is_enabled ? "opacity-100" : "opacity-60"
                              }`}
                          >
                            <div className="w-8 h-8 rounded-lg bg-white dark:bg-white/[0.08] border border-black/[0.08] dark:border-white/[0.1] shadow-[0_1px_2px_rgba(0,0,0,0.04)] flex items-center justify-center shrink-0">
                              <AgentBrandIcon agent={agent} size={18} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[13px] font-medium text-[var(--foreground)] truncate">
                                  {agent.display_name}
                                </span>
                                {!agent.is_enabled ? (
                                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-black/[0.06] text-[var(--color-muted)] shrink-0 leading-none">
                                    已停用
                                  </span>
                                ) : syncCount > 0 ? (
                                  <span className="text-[10.5px] px-1.5 py-0.5 rounded-md bg-emerald-500/[0.09] text-emerald-700 font-medium tabular-nums shrink-0 leading-none">
                                    已同步 ({syncCount})
                                  </span>
                                ) : null}
                              </div>
                              <Tooltip content={`${agent.skills_path}（点击打开目录）`} side="bottom">
                                <button
                                  type="button"
                                  onClick={() => handleOpenSkillsFolder(agent.skills_path)}
                                  className="max-w-full text-[11px] text-[var(--color-muted)] hover:text-[var(--color-primary)] flex items-center gap-1 font-mono mt-0.5 transition-colors cursor-pointer text-left"
                                >
                                  <span className="truncate">{compactPath}</span>
                                </button>
                              </Tooltip>
                            </div>
                          </div>

                          {/* 4 个清晰分离的操作：打开目录 / 编辑 / 删除 | 启用开关 */}
                          <div className="flex items-center gap-0.5 shrink-0">
                            <Tooltip content="打开技能文件夹">
                              <button
                                type="button"
                                onClick={() => handleOpenSkillsFolder(agent.skills_path)}
                                aria-label={`打开 ${agent.display_name} 技能文件夹`}
                                className="p-1.5 rounded-lg text-[var(--color-muted)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/[0.08] transition-colors cursor-pointer"
                              >
                                <FolderOpen className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>

                            <Tooltip content={isEditing ? "收起编辑" : "编辑名称与目录"}>
                              <button
                                type="button"
                                onClick={() => startEditing(agent)}
                                aria-label={`编辑 ${agent.display_name}`}
                                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${isEditing
                                  ? "bg-[var(--color-primary)]/10 text-[var(--color-primary)]"
                                  : "text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5"
                                  }`}
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>

                            <Tooltip content="从列表移除">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleRequestDeleteAgent(agent)}
                                aria-label={`从列表移除 ${agent.display_name}`}
                                className="p-1.5 rounded-lg text-[var(--color-muted)] hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors cursor-pointer disabled:opacity-50"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </Tooltip>

                            <div className="w-px h-4 bg-black/[0.08] dark:bg-white/[0.1] mx-1.5" />

                            <Tooltip content={agent.is_enabled ? "停用该同步目标" : "启用该同步目标"}>
                              <div>
                                <AgentSwitch
                                  checked={agent.is_enabled}
                                  loading={isBusy}
                                  ariaLabel={
                                    agent.is_enabled
                                      ? `停用 ${agent.display_name}`
                                      : `启用 ${agent.display_name}`
                                  }
                                  onChange={() =>
                                    handleToggleAgentEnabled(agent, !agent.is_enabled)
                                  }
                                />
                              </div>
                            </Tooltip>
                          </div>
                        </div>

                        {isEditing && renderInlineEditor(agent)}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          /* ==================== 二级子页：添加客户端（从预设添加 / 自定义目录） ==================== */
          <div className="space-y-4 animate-in fade-in duration-150">
            {/* 顶部返回栏与标题 */}
            <div className={isInline ? "pr-8" : ""}>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] -ml-1.5 px-1.5 py-0.5 rounded-md hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer mb-1.5"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>返回 Agent 同步</span>
              </button>
              <h3 className="text-[17px] font-semibold text-[var(--foreground)] tracking-tight">
                添加客户端
              </h3>
              <p className="text-[12px] text-[var(--color-muted)] mt-1">
                选择常用 AI 客户端快速接入，或手动指定任意 Skills 目录
              </p>
            </div>

            {/* 吸顶并行切换栏：从预设添加 / 自定义目录 */}
            <div
              className={`sticky top-0 z-10 bg-white/95 dark:bg-[#1A1A1A]/95 backdrop-blur-md border-b border-black/[0.06] dark:border-white/[0.06] py-2.5 flex items-center justify-between gap-2 ${isInline ? "-mx-8 pl-8 pr-14" : "-mx-6 px-6"
                }`}
            >
              <div className="inline-flex items-center p-0.5 rounded-lg bg-black/[0.045] dark:bg-white/[0.06] shrink-0">
                <button
                  type="button"
                  onClick={() => setAddMode("presets")}
                  className={tabItemCls(addMode === "presets")}
                >
                  从预设添加{" "}
                  <span className="text-[10.5px] opacity-65 tabular-nums">{AGENT_PRESETS.length}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setAddMode("custom")}
                  className={tabItemCls(addMode === "custom")}
                >
                  自定义目录
                </button>
              </div>

              {addMode === "presets" && (
                <div className="relative w-40 sm:w-44">
                  <Search className="w-3 h-3 text-[var(--color-muted)]/70 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={presetQuery}
                    onChange={e => setPresetQuery(e.target.value)}
                    placeholder="搜索预设..."
                    className="w-full pl-7 pr-6 py-1 text-[11.5px] rounded-lg border border-black/[0.08] dark:border-white/[0.1] bg-black/[0.02] dark:bg-white/[0.04] text-[var(--foreground)] placeholder:text-[var(--color-muted)]/60 focus:bg-white focus:outline-none focus:border-[var(--color-primary)] transition-colors"
                  />
                  {presetQuery && (
                    <button
                      type="button"
                      onClick={() => setPresetQuery("")}
                      aria-label="清空搜索"
                      className="p-0.5 rounded-full text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              )}
            </div>

            {addMode === "presets" ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between px-0.5">
                  <span className="text-[11.5px] text-[var(--color-muted)]">
                    选择默认目录一键添加
                  </span>
                  {!presetQuery.trim() && detectedPresetCount > 0 && (
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-700 font-medium shrink-0">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span>本机检测到 {detectedPresetCount} 个</span>
                    </span>
                  )}
                </div>

                {sortedFilteredPresets.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-black/[0.08] dark:border-white/[0.1] py-8 text-center text-[12px] text-[var(--color-muted)]">
                    未找到匹配「{presetQuery}」的官方预设
                  </div>
                ) : (
                  <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.1] bg-white dark:bg-white/[0.02] divide-y divide-black/[0.06] dark:divide-white/[0.06] overflow-hidden">
                    {sortedFilteredPresets.map(preset => {
                      const officialAbsPath = getPresetResolvedPathSync(preset);
                      const officialNorm = normalizePathForCompare(officialAbsPath, cachedHomeDir);
                      const matchedOfficialAgent = officialNorm
                        ? agentByOfficialPath.get(officialNorm) ?? null
                        : null;
                      const isDetected = detectedPaths.has(getPresetDetectPath(preset));
                      const isEnabledAdded = Boolean(matchedOfficialAgent?.is_enabled);
                      const isHighlighted = highlightedPresetId === preset.id;
                      const busyKey = matchedOfficialAgent ? matchedOfficialAgent.id : `preset_${preset.id}`;
                      const isBusy = !!busyKeys[busyKey];

                      return (
                        <div
                          key={preset.id}
                          ref={el => {
                            if (el) presetRowRefs.current.set(preset.id, el);
                            else presetRowRefs.current.delete(preset.id);
                          }}
                          className={`px-3.5 py-2.5 flex items-center justify-between gap-3 transition-colors duration-300 ${isHighlighted
                              ? "bg-[var(--color-primary)]/[0.08] ring-1 ring-inset ring-[var(--color-primary)]/30"
                              : isEnabledAdded
                                ? "bg-black/[0.015] dark:bg-white/[0.015]"
                                : "hover:bg-black/[0.015] dark:hover:bg-white/[0.02]"
                            }`}
                        >
                          <div
                            className={`flex items-center gap-3 min-w-0 flex-1 transition-opacity ${isEnabledAdded ? "opacity-75" : "opacity-100"
                              }`}
                          >
                            <div className="w-8 h-8 rounded-lg bg-white dark:bg-white/[0.08] border border-black/[0.08] dark:border-white/[0.1] shadow-[0_1px_2px_rgba(0,0,0,0.04)] flex items-center justify-center shrink-0">
                              <AgentBrandIcon presetId={preset.id} size={18} />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[13px] font-medium text-[var(--foreground)] truncate shrink-0">
                                  {preset.name}
                                </span>
                                {isDetected && !matchedOfficialAgent && (
                                  <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/[0.1] text-emerald-700 font-medium shrink-0 leading-none">
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                    已检测
                                  </span>
                                )}
                                <span className="text-[11.5px] text-[var(--color-muted)] truncate min-w-0">
                                  {preset.desc}
                                </span>
                              </div>
                              <p className="text-[11px] font-mono text-[var(--color-muted)]/80 truncate mt-0.5">
                                ~/{preset.defaultRelPath}
                              </p>
                            </div>
                          </div>

                          {matchedOfficialAgent ? (
                            matchedOfficialAgent.is_enabled ? (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => {
                                  const syncCount = syncCountMap[matchedOfficialAgent.id] || 0;
                                  if (syncCount === 0) {
                                    void executeRemoveAgent(matchedOfficialAgent, "已取消添加");
                                  } else {
                                    handleRequestDeleteAgent(matchedOfficialAgent);
                                  }
                                }}
                                className="group/added min-w-[76px] justify-center inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-black/[0.04] hover:bg-red-50 text-[var(--color-muted)] hover:text-red-600 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                              >
                                {isBusy ? (
                                  <>
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                    <span>处理中</span>
                                  </>
                                ) : (
                                  <>
                                    <span className="inline-flex items-center gap-1 group-hover/added:hidden">
                                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                                      <span>已添加</span>
                                    </span>
                                    <span className="hidden group-hover/added:inline-flex items-center gap-1">
                                      <X className="w-3 h-3" />
                                      <span>取消添加</span>
                                    </span>
                                  </>
                                )}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleToggleAgentEnabled(matchedOfficialAgent, true)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-black/[0.05] hover:bg-[var(--color-primary)]/10 text-[var(--foreground)] hover:text-[var(--color-primary)] transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                              >
                                {isBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                                <span>重新启用</span>
                              </button>
                            )
                          ) : (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleAddOfficialPreset(preset)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11.5px] font-medium bg-[var(--color-primary)]/[0.09] hover:bg-[var(--color-primary)] text-[var(--color-primary)] hover:text-white transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                            >
                              {isBusy ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Plus className="w-3 h-3" />
                              )}
                              <span>添加</span>
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              /* 自定义目录表单卡片 */
              <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.1] bg-white dark:bg-white/[0.02] p-4 space-y-3.5">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-white dark:bg-white/[0.08] border border-black/[0.08] flex items-center justify-center shrink-0">
                    <AgentBrandIcon
                      agent={{
                        name: newDisplayName,
                        display_name: newDisplayName,
                        skills_path: newSkillsPath,
                      }}
                      size={18}
                    />
                  </div>
                  <div>
                    <h4 className="text-[13px] font-semibold text-[var(--foreground)] leading-tight">
                      自定义客户端目录
                    </h4>
                    <p className="text-[11px] text-[var(--color-muted)]">
                      手动添加未收录在预设列表中的其他 AI Agent 客户端
                    </p>
                  </div>
                </div>

                <form onSubmit={handleAddCustomAgent} className="space-y-3">
                  <div className="space-y-1">
                    <label className="text-[11.5px] font-medium text-[var(--foreground)] block">
                      名称 <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={newDisplayName}
                      onChange={e => setNewDisplayName(e.target.value)}
                      placeholder="如 My Agent"
                      className="w-full px-2.5 py-1.5 text-[12.5px] rounded-lg border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.04] text-[var(--foreground)] focus:outline-none focus:border-[var(--color-primary)]"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11.5px] font-medium text-[var(--foreground)] block">
                      Skills 目录 <span className="text-red-500">*</span>
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        required
                        value={newSkillsPath}
                        onChange={e => setNewSkillsPath(e.target.value)}
                        placeholder="输入或选择该客户端读取 Skills 的文件夹..."
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-[12px] font-mono rounded-lg border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.04] text-[var(--foreground)] focus:outline-none focus:border-[var(--color-primary)]"
                      />
                      <button
                        type="button"
                        onClick={() => pickDirectory(setNewSkillsPath)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 border border-black/[0.1] dark:border-white/[0.12] bg-white dark:bg-white/[0.05] hover:bg-black/[0.03] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors cursor-pointer shrink-0"
                      >
                        <Folder className="w-3.5 h-3.5 opacity-65" />
                        <span>选择目录</span>
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setViewMode("list")}
                      className="px-3 py-1.5 rounded-lg text-[12px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={isSubmittingCustom || !newDisplayName.trim() || !newSkillsPath.trim()}
                      className="px-3.5 py-1.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white rounded-lg text-[12px] font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                    >
                      {isSubmittingCustom ? "保存中..." : "添加"}
                    </button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}
      </div>

      {confirmState && (
        <ConfirmDialog
          isOpen={true}
          title={confirmState.title}
          message={confirmState.message}
          confirmText={confirmState.confirmText}
          confirmButtonClassName={confirmState.confirmButtonClassName}
          onConfirm={() => {
            void confirmState.onConfirm();
          }}
          onCancel={() => setConfirmState(null)}
        />
      )}
    </div>
  );

  if (isInline) return content;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 modal-backdrop transition-opacity" onClick={onClose} />
      {content}
    </div>
  );
}
