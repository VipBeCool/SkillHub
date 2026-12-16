import { useState, useEffect, useRef, useMemo } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import { open } from '@tauri-apps/plugin-dialog';
import { 
  Folder, Copy, Globe, Store,
  FileText, FileCode, Package, ChevronRight, Loader2, PanelRightClose, PanelRightOpen, Plus,
  Layers, RefreshCw, Trash2, Download, FileArchive, Sparkles, X, ExternalLink,
  Tag, SlidersHorizontal, Star
} from 'lucide-react';
import { Tooltip } from '../ui/Tooltip';
import { GithubIcon } from '../search/SearchModal';
import { ExpandableDescription } from './ExpandableDescription';
import { DynamicIcon } from "../ui/DynamicIcon";
import { parseIconConfig } from "../../lib/iconTypes";
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { TagSelectorPopover } from '../ui/TagSelectorPopover';
import { AgentSelectorPopover } from '../ui/AgentSelectorPopover';
import { AgentBrandIcon } from '../agent/AgentBrandIcon';
import { isRepoItemStarred } from '../../utils/favoriteStore';
import {
  parseTags,
  serializeTags,
  recordRecentTag,
  computeTagStats,
  getRepoEffectiveTags,
  setRepoTags,
  collectSkillModuleTagItems,
  isCollectionRepo,
} from '../../utils/tagStore';
import { showToast } from '../ui/Toast';
import { formatTokens } from "../../utils";
import { getSkillFolderPath } from "../../utils/skillPath";
import { Skill, GroupedRepo, AgentConfig, SyncRecord, SourceDirectory } from '../../types';
import type { ResourceItem } from '../../types/resource';
import registryData from '../../data/resource-registry.json';
import { findStoreResourceForRepo, findStoreResourceForSkill } from '../../utils/resourceMatch';

interface InspectorPanelProps {
  // 选中状态
  selectedItemType: 'repo' | 'skill' | null;
  selectedRepos: GroupedRepo[];
  selectedSkills: Skill[];
  // 数据
  agents: AgentConfig[];
  syncRecords: SyncRecord[];
  currentLibrary: SourceDirectory | null;
  allRepos: GroupedRepo[];
  // 回调
  onOpenDrawer: (skill: Skill) => void;
  onSelectRepo: (_repoId: string) => void;
  onRefreshData: () => void;
  onUpdateRepos?: (e: React.MouseEvent, repos: GroupedRepo[]) => void;
  onDeleteRepos?: (e: React.MouseEvent, repos: GroupedRepo[]) => void;
  onGeneratePrompt: (skill: Skill) => void;
  onViewInStore?: (resource: ResourceItem) => void;
  onSelectTagFilter?: (tag: string) => void;
  onOpenTagManager?: () => void;
  onOpenAgentSettings?: () => void;
  openTagPopoverSignal?: number;
  /** 切换仓库（技能包/独立单技能）星标状态 */
  onToggleRepoFavorite?: (repo: GroupedRepo) => void;
  /** 切换单技能（含包内子技能）星标状态 */
  onToggleSkillFavorite?: (skillId: string) => void;
  /** 技能包星标版本戳，驱动父级状态变更时刷新面板 */
  repoFavoriteVersion?: number;
  isOpen: boolean;
  /** 是否处于隐藏后的边缘悬停临时滑出态 */
  isPeek?: boolean;
  onToggle: () => void;
  isDetailView?: boolean;
}

type SkillCapacity = {
  file_count: number;
  line_count: number;
  token_count: number;
  char_count: number;
  main_doc_file_count: number;
  main_doc_token_count: number;
  knowledge_file_count: number;
  knowledge_token_count: number;
  script_file_count: number;
  script_token_count: number;
};

export function InspectorPanel({
  selectedItemType,
  selectedRepos,
  selectedSkills,
  agents,
  syncRecords,
  currentLibrary,
  allRepos,
  onOpenDrawer,
  onSelectRepo: _onSelectRepo,
  onRefreshData,
  onUpdateRepos,
  onDeleteRepos,
  onGeneratePrompt,
  onViewInStore,
  onSelectTagFilter,
  onOpenTagManager,
  onOpenAgentSettings,
  openTagPopoverSignal,
  onToggleRepoFavorite,
  onToggleSkillFavorite,
  isOpen,
  isPeek = false,
  onToggle,
  isDetailView = false,
}: InspectorPanelProps) {
  const [syncing, setSyncing] = useState<Record<string, boolean>>({});
  const [optimisticSyncMap, setOptimisticSyncMap] = useState<Record<string, boolean>>({});
  const [isAgentPopoverOpen, setIsAgentPopoverOpen] = useState(false);
  const agentAnchorRef = useRef<HTMLButtonElement>(null);
  const [isSkillsExpanded, setIsSkillsExpanded] = useState(false);

  // 标签选择器状态（支持单技能、技能包、多选批量）
  const [isTagPopoverOpen, setIsTagPopoverOpen] = useState(false);
  const [optimisticTags, setOptimisticTags] = useState<Record<string, string>>({});
  const [tagMetaVersion, setTagMetaVersion] = useState(0);
  const [, setLocalRepoFavoriteVersion] = useState(0);
  const tagAnchorRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setOptimisticTags({});
  }, [allRepos]);

  useEffect(() => {
    setOptimisticSyncMap({});
  }, [syncRecords]);

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail || detail.module === 'skills') {
        setTagMetaVersion(v => v + 1);
      }
    };
    window.addEventListener('skillhub:tag-meta-changed', handler);
    return () => window.removeEventListener('skillhub:tag-meta-changed', handler);
  }, []);

  useEffect(() => {
    const handleFavoriteChanged = () => setLocalRepoFavoriteVersion(v => v + 1);
    window.addEventListener('skillhub:repo-favorites-changed', handleFavoriteChanged);
    return () => window.removeEventListener('skillhub:repo-favorites-changed', handleFavoriteChanged);
  }, []);

  useEffect(() => {
    if (openTagPopoverSignal && openTagPopoverSignal > 0) {
      const timer = setTimeout(() => setIsTagPopoverOpen(true), 50);
      return () => clearTimeout(timer);
    }
  }, [openTagPopoverSignal]);

  // 选中对象切换时自动收起浮层
  useEffect(() => {
    setIsTagPopoverOpen(false);
    setIsAgentPopoverOpen(false);
  }, [selectedItemType, selectedRepos, selectedSkills]);

  const effectiveRepos = useMemo(() => {
    return allRepos.map(repo => ({
      ...repo,
      skills: repo.skills.map(s =>
        optimisticTags[s.id] !== undefined ? { ...s, tags: optimisticTags[s.id] } : s
      ),
    }));
  }, [allRepos, optimisticTags]);

  // 当前选定资源库下的仓库集合（用于库概览统计与热门标签，避免混入其他资源库数据）
  const overviewRepos = useMemo(() => {
    return effectiveRepos.filter(
      repo => repo.skills.length > 0 && (!currentLibrary || repo.source_dir_id === currentLibrary.id)
    );
  }, [effectiveRepos, currentLibrary]);

  const allTagPoolItems = useMemo(() => {
    return collectSkillModuleTagItems(effectiveRepos);
  }, [effectiveRepos, tagMetaVersion]);

  const overviewTagItems = useMemo(() => {
    return collectSkillModuleTagItems(overviewRepos);
  }, [overviewRepos, tagMetaVersion]);

  const topOverviewTags = useMemo(() => {
    return computeTagStats('skills', overviewTagItems, 'count')
      .filter(t => t.count > 0)
      .slice(0, 10);
  }, [overviewTagItems, tagMetaVersion]);

  useEffect(() => {
    setIsSkillsExpanded(false);
  }, [selectedRepos]);

  // 技能容量统计状态
  const [skillCapacity, setSkillCapacity] = useState<SkillCapacity | null>(null);

  // 提取当前选中的单技能实体（无论是直接选中的 skill，还是首页选中的独立单技能 repo）
  const activeSingleSkill = useMemo(() => {
    if (selectedItemType === 'skill' && selectedSkills.length === 1) {
      return selectedSkills[0];
    }
    if (
      selectedItemType === 'repo' &&
      selectedRepos.length === 1 &&
      selectedRepos[0].repo_type !== 'collection' &&
      selectedRepos[0].skills.length === 1
    ) {
      return selectedRepos[0].skills[0];
    }
    return null;
  }, [selectedItemType, selectedSkills, selectedRepos]);

  // 当选中唯一技能时，加载该技能的容量统计（同步状态直接以全局 syncRecords + 乐观状态作为单一事实来源）
  useEffect(() => {
    if (activeSingleSkill) {
      if (activeSingleSkill.source_type === 'online') {
        setSkillCapacity(null);
      } else {
        invoke<SkillCapacity>('get_skill_token_count', { skillId: activeSingleSkill.id })
          .then(setSkillCapacity)
          .catch(() => setSkillCapacity(null));
      }
    } else {
      setSkillCapacity(null);
    }
  }, [activeSingleSkill?.id]);

  // 为单个或批量技能添加 / 移除标签（技能包层级同样复用）
  const handleBatchToggleTag = async (targetSkills: Skill[], tag: string, shouldAdd: boolean) => {
    const clean = tag.trim().replace(/[,，]/g, '');
    if (!clean || targetSkills.length === 0) return;

    const updates: { skill: Skill; nextStr: string }[] = [];
    const nextOptimistic: Record<string, string> = {};

    for (const skill of targetSkills) {
      const currentRaw = optimisticTags[skill.id] !== undefined ? optimisticTags[skill.id] : skill.tags;
      const currentList = parseTags(currentRaw);
      const exists = currentList.includes(clean);
      if (shouldAdd && exists) continue;
      if (!shouldAdd && !exists) continue;

      const nextList = shouldAdd
        ? [...currentList, clean]
        : currentList.filter(t => t !== clean);
      const nextStr = serializeTags(nextList);
      updates.push({ skill, nextStr });
      nextOptimistic[skill.id] = nextStr;
    }

    if (updates.length === 0) return;

    setOptimisticTags(prev => ({ ...prev, ...nextOptimistic }));
    if (shouldAdd) {
      recordRecentTag('skills', clean);
    }

    try {
      await Promise.all(
        updates.map(u =>
          invoke('update_skill_tags', { id: u.skill.id, tags: u.nextStr || null })
        )
      );
      if (updates.length > 1) {
        showToast(`已为 ${updates.length} 个技能${shouldAdd ? '添加' : '移除'}标签 #${clean}`, 'success');
      }
      onRefreshData();
    } catch (e) {
      showToast(`更新标签失败: ${e}`, 'error');
      onRefreshData();
    }
  };

  // 为一级卡片（技能包或独立单技能，支持混合多选）添加 / 移除标签：技能包仅打在包自身，单技能打在技能实体
  const handleBatchToggleRepoItemsTags = async (targetRepos: GroupedRepo[], tag: string, shouldAdd: boolean) => {
    const clean = tag.trim().replace(/[,，]/g, '');
    if (!clean || targetRepos.length === 0) return;

    const singleSkillUpdates: { skill: Skill; nextStr: string }[] = [];
    const nextOptimistic: Record<string, string> = {};
    let changedCount = 0;

    for (const repo of targetRepos) {
      const isCol = isCollectionRepo(repo);
      const currentRaw = isCol
        ? getRepoEffectiveTags(repo)
        : (repo.skills[0] && optimisticTags[repo.skills[0].id] !== undefined
          ? optimisticTags[repo.skills[0].id]
          : getRepoEffectiveTags(repo));
      const currentList = parseTags(currentRaw);
      const exists = currentList.includes(clean);
      if (shouldAdd && exists) continue;
      if (!shouldAdd && !exists) continue;

      const nextList = shouldAdd ? [...currentList, clean] : currentList.filter(t => t !== clean);
      const nextStr = serializeTags(nextList);
      changedCount++;

      if (isCol) {
        setRepoTags(repo.id, nextStr);
      } else if (repo.skills[0]) {
        const s = repo.skills[0];
        singleSkillUpdates.push({ skill: s, nextStr });
        nextOptimistic[s.id] = nextStr;
      }
    }

    if (changedCount === 0) return;
    if (Object.keys(nextOptimistic).length > 0) {
      setOptimisticTags(prev => ({ ...prev, ...nextOptimistic }));
    }
    if (shouldAdd) {
      recordRecentTag('skills', clean);
    }

    try {
      if (singleSkillUpdates.length > 0) {
        await Promise.all(
          singleSkillUpdates.map(u =>
            invoke('update_skill_tags', { id: u.skill.id, tags: u.nextStr || null })
          )
        );
        onRefreshData();
      }
      if (changedCount > 1) {
        showToast(`已为 ${changedCount} 项${shouldAdd ? '添加' : '移除'}标签 #${clean}`, 'success');
      }
    } catch (e) {
      showToast(`更新标签失败: ${e}`, 'error');
      onRefreshData();
    }
  };

  // 统一判断技能对指定 Agent 的同步状态（乐观覆盖优先，其余以全局 syncRecords 为准）
  const isSkillSynced = (skillId: string, agentId: string): boolean => {
    const key = `${skillId}:${agentId}`;
    if (optimisticSyncMap[key] !== undefined) {
      return optimisticSyncMap[key];
    }
    return syncRecords.some(r => r.skill_id === skillId && r.agent_id === agentId);
  };

  // 统一切换单技能或技能包对目标 Agent 的同步状态
  const handleToggleSkillsSync = async (
    agentId: string,
    targetSkills: Skill[],
    shouldSync: boolean,
    targetLabel?: string
  ) => {
    if (targetSkills.length === 0) return;
    const toProcess = targetSkills.filter(s => {
      const current = isSkillSynced(s.id, agentId);
      return shouldSync ? !current : current;
    });
    if (toProcess.length === 0) return;

    setSyncing(prev => ({ ...prev, [agentId]: true }));
    setOptimisticSyncMap(prev => {
      const next = { ...prev };
      for (const s of toProcess) {
        next[`${s.id}:${agentId}`] = shouldSync;
      }
      return next;
    });

    try {
      for (const s of toProcess) {
        await invoke(shouldSync ? 'sync_skill' : 'unsync_skill', { skillId: s.id, agentId });
      }
      if (targetSkills.length > 1 && targetLabel) {
        showToast(
          shouldSync
            ? `已将 "${targetLabel}" 的技能同步至目标 Agent`
            : `已取消 "${targetLabel}" 在该 Agent 上的同步`,
          'success'
        );
      }
      onRefreshData();
    } catch (e) {
      console.error(e);
      // 发生异常时回滚本次乐观覆盖并从后端重拉真实状态
      setOptimisticSyncMap(prev => {
        const next = { ...prev };
        for (const s of toProcess) {
          delete next[`${s.id}:${agentId}`];
        }
        return next;
      });
      showToast(`操作失败: ${e}`, 'error');
      onRefreshData();
    } finally {
      setSyncing(prev => ({ ...prev, [agentId]: false }));
    }
  };

  const [showExportMenu, setShowExportMenu] = useState(false);
  // key: repo.path, value: 进度文字（空字符串表示未在导出）
  const [exportingMap, setExportingMap] = useState<Record<string, string>>({});
  const [confirmData, setConfirmData] = useState<{
    isOpen: boolean;
    message: string;
    onConfirm: () => void;
    onCancel: () => void;
  } | null>(null);

  const waitConfirm = (msg: string) => new Promise<boolean>((resolve) => {
    setConfirmData({
      isOpen: true,
      message: msg,
      onConfirm: () => { setConfirmData(null); resolve(true); },
      onCancel: () => { setConfirmData(null); resolve(false); }
    });
  });

  const setRepoExporting = (path: string, status: string | null) => {
    setExportingMap(prev => {
      const next = { ...prev };
      if (status === null) delete next[path];
      else next[path] = status;
      return next;
    });
  };

  // 并发安全：每个 handleExport 只锁自己那个 repo
  const handleExport = async (repo: GroupedRepo, isZip: boolean) => {
    // 统一让用户选择导出的目标父目录
    const destDir = await open({ directory: true, title: '选择导出位置', multiple: false });
    if (!destDir) return;

    let targetPath = isZip ? `${destDir}/${repo.name}.zip` : `${destDir}/${repo.name}`;
    
    let exists = false;
    try {
      exists = await invoke<boolean>('check_exists', { path: targetPath });
    } catch (e) {
      showToast(`检测文件冲突失败，请确认是否已重启应用: ${e}`, 'error');
      return;
    }

    if (exists) {
      const typeStr = isZip ? '压缩包' : '文件夹';
      const yes = await waitConfirm(`导出路径 ${destDir} 下已有同名${typeStr} "${repo.name}${isZip ? '.zip' : ''}"，确定要覆盖重复的文件吗？`);
      if (!yes) return;
    }

    setRepoExporting(repo.path, '导出中...');
    try {
      await invoke('export_batch', {
        sourcePaths: [repo.path],
        destPath: targetPath,
        isZip: isZip,
      });
      showToast(`仓库 "${repo.name}" 已导出${isZip ? '为压缩包' : ''}`);
    } catch (e) {
      console.error(e);
      showToast(`导出失败: ${e}`, 'error');
    } finally {
      setRepoExporting(repo.path, null);
    }
  };

  const handleBatchExport = async (repos: GroupedRepo[], isZip: boolean) => {
    const destDir = await open({ directory: true, title: '选择批量导出位置', multiple: false });
    if (!destDir) return;

    const getExportTimeStr = () => new Date().toISOString().replace(/[:.]/g, '-');
    const zipName = `SkillHub_Batch_${getExportTimeStr()}.zip`;
    let targetPath = isZip ? `${destDir}/${zipName}` : (destDir as string);

    if (isZip) {
      try {
        const exists = await invoke<boolean>('check_exists', { path: targetPath });
        if (exists) {
          const yes = await waitConfirm(`导出路径下已有同名压缩包，确定要覆盖吗？`);
          if (!yes) return;
        }
      } catch (e) {
        showToast(`检测文件冲突失败，请确认是否已重启应用: ${e}`, 'error');
        return;
      }
    } else {
      let conflictCount = 0;
      try {
        for (const repo of repos) {
          const exists = await invoke<boolean>('check_exists', { path: `${destDir}/${repo.name}` });
          if (exists) conflictCount++;
        }
      } catch (e) {
        showToast(`检测文件冲突失败，请确认是否已重启应用: ${e}`, 'error');
        return;
      }
      if (conflictCount > 0) {
        const yes = await waitConfirm(`选定的目录中已有 ${conflictCount} 个同名仓库文件夹，确定要覆盖重复的文件吗？`);
        if (!yes) return;
      }
    }

    repos.forEach(r => setRepoExporting(r.path, '导出中...'));

    try {
      await invoke('export_batch', {
        sourcePaths: repos.map(r => r.path),
        destPath: targetPath,
        isZip: isZip,
      });
      showToast(`成功导出 ${repos.length} 个仓库`);
    } catch (e) {
      console.error(e);
      showToast(`批量导出失败: ${e}`, 'error');
    } finally {
      repos.forEach(r => setRepoExporting(r.path, null));
    }
  };

  // 辅助：当前展示的仓库是否正在导出
  const selectedRepo = selectedItemType === 'repo' && selectedRepos.length === 1 ? selectedRepos[0] : null;
  const isExporting = selectedRepo ? !!exportingMap[selectedRepo.path] : false;
  const exportProgress = selectedRepo ? (exportingMap[selectedRepo.path] ?? '') : '';
  const isBatchExporting = selectedRepos.length > 0 && selectedRepos.some(r => !!exportingMap[r.path]);

  // 收起按钮

  const toggleButton = (
    <Tooltip content={isPeek ? "锁定打开检查器 (⌘/)" : "收起检查器 (⌘/)"} side="bottom">
      <button
        type="button"
        aria-label={isPeek ? "锁定打开检查器" : "收起检查器"}
        onClick={onToggle}
        className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors cursor-pointer"
      >
        {isPeek ? <PanelRightOpen className="w-4 h-4" /> : <PanelRightClose className="w-4 h-4" />}
      </button>
    </Tooltip>
  );

  if (!isOpen) {
    return null;
  }

  // 共用标签编辑 UI（同时支撑子技能与技能包两套作用域）
  const renderTagEditorBlock = (opts: {
    title: string;
    total: number;
    unitLabel: string;
    tagCountMap: Map<string, number>;
    onToggleTag: (tag: string, shouldAdd: boolean) => Promise<void>;
    extraFooter?: React.ReactNode;
  }) => {
    const { title, total, unitLabel, tagCountMap, onToggleTag, extraFooter } = opts;
    const fullTags: string[] = [];
    const partialTags: { name: string; count: number }[] = [];
    for (const [name, count] of tagCountMap.entries()) {
      if (count >= total) {
        fullTags.push(name);
      } else {
        partialTags.push({ name, count });
      }
    }
    fullTags.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    partialTags.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
    const hasAnyTags = fullTags.length > 0 || partialTags.length > 0;

    return (
      <div className="mb-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">{title}</h4>
            {total > 1 && (
              <span className="text-[10px] text-[var(--color-muted)]/80">({total} {unitLabel})</span>
            )}
          </div>
          {onOpenTagManager && (
            <Tooltip content="管理标签" side="left">
              <button
                type="button"
                onClick={onOpenTagManager}
                className="p-0.5 -mr-1 rounded text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
              >
                <SlidersHorizontal className="w-3 h-3" />
              </button>
            </Tooltip>
          )}
        </div>

        {!hasAnyTags ? (
          <button
            ref={tagAnchorRef}
            type="button"
            onClick={() => setIsTagPopoverOpen(prev => !prev)}
            className={`w-full py-1.5 px-3 rounded-md border text-[12px] flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              isTagPopoverOpen
                ? 'bg-[var(--color-primary)]/5 border-[var(--color-primary)]/40 text-[var(--color-primary)] font-medium'
                : 'bg-black/5 hover:bg-black/10 border-transparent text-[var(--color-muted)] hover:text-[var(--foreground)]'
            }`}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>添加标签</span>
          </button>
        ) : (
          <div className="flex flex-wrap gap-1.5 items-center">
            {fullTags.map(tag => (
              <span
                key={tag}
                className="group/tag h-6 inline-flex items-center text-[11.5px] px-2 rounded-md bg-[var(--color-primary)]/10 text-[var(--color-primary)] font-medium border border-transparent box-border transition-all duration-150"
              >
                <span className="opacity-60 mr-0.5 select-none">#</span>
                <span className="truncate max-w-[120px]">{tag}</span>
                <Tooltip content={total > 1 ? `从全部 ${total} ${unitLabel}移除 #${tag}` : `删除标签 #${tag}`}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleTag(tag, false);
                    }}
                    className="w-0 opacity-0 group-hover/tag:w-3.5 group-hover/tag:opacity-100 group-hover/tag:ml-1 overflow-hidden inline-flex items-center justify-center text-[var(--color-primary)] hover:text-red-500 transition-all duration-150"
                  >
                    <X className="w-3 h-3 shrink-0" />
                  </button>
                </Tooltip>
              </span>
            ))}

            {partialTags.map(({ name: tag, count }) => (
              <Tooltip
                key={tag}
                content={`部分包含 (${count}/${total})，点击 + 面板可统一设为全部拥有，或点击 × 移除`}
              >
                <span className="group/tag h-6 inline-flex items-center text-[11.5px] px-2 rounded-md bg-amber-500/10 text-amber-700 font-medium border border-dashed border-amber-500/35 box-border transition-all duration-150">
                  <span className="opacity-60 mr-0.5 select-none">#</span>
                  <span className="truncate max-w-[96px]">{tag}</span>
                  <span className="text-[9.5px] opacity-70 ml-1 shrink-0">{count}/{total}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleTag(tag, false);
                    }}
                    className="w-0 opacity-0 group-hover/tag:w-3.5 group-hover/tag:opacity-100 group-hover/tag:ml-1 overflow-hidden inline-flex items-center justify-center text-amber-700 hover:text-red-500 transition-all duration-150"
                  >
                    <X className="w-3 h-3 shrink-0" />
                  </button>
                </span>
              </Tooltip>
            ))}

            <Tooltip content="添加或批量设置标签">
              <button
                ref={tagAnchorRef}
                type="button"
                onClick={() => setIsTagPopoverOpen(prev => !prev)}
                className={`h-6 w-6 inline-flex items-center justify-center rounded-md border border-dashed box-border shrink-0 transition-all cursor-pointer ${
                  isTagPopoverOpen
                    ? 'border-[var(--color-primary)] text-[var(--color-primary)] bg-[var(--color-primary)]/10 font-medium'
                    : 'border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/5'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          </div>
        )}

        {extraFooter}

        <TagSelectorPopover
          isOpen={isTagPopoverOpen}
          anchorEl={tagAnchorRef.current}
          module="skills"
          allItems={allTagPoolItems}
          selectedTags={fullTags}
          indeterminateTags={partialTags.map(p => p.name)}
          onToggleTag={onToggleTag}
          onClose={() => setIsTagPopoverOpen(false)}
          onOpenManager={onOpenTagManager}
        />
      </div>
    );
  };

  // 渲染单个或多个具体技能的标签区
  const renderTagSection = (targetSkills: Skill[], title: string = '标签') => {
    const tagCountMap = new Map<string, number>();
    for (const s of targetSkills) {
      const raw = optimisticTags[s.id] !== undefined ? optimisticTags[s.id] : s.tags;
      for (const t of parseTags(raw)) {
        tagCountMap.set(t, (tagCountMap.get(t) || 0) + 1);
      }
    }
    return renderTagEditorBlock({
      title,
      total: targetSkills.length,
      unitLabel: '个技能',
      tagCountMap,
      onToggleTag: (tag, shouldAdd) => handleBatchToggleTag(targetSkills, tag, shouldAdd),
    });
  };

  // 共用 Agent 同步区块（方案 B：已同步品牌胶囊 + hover × 快速取消 + 虚线 [+] 多选浮层）
  const renderAgentSyncSection = (targetSkills: Skill[], targetLabel?: string) => {
    if (targetSkills.length === 0) return null;

    const total = targetSkills.length;
    const getSyncedCount = (agentId: string) =>
      targetSkills.filter(s => isSkillSynced(s.id, agentId)).length;

    const fullSyncedAgents: AgentConfig[] = [];
    const partialSyncedAgents: { agent: AgentConfig; count: number }[] = [];

    for (const agent of agents) {
      const count = getSyncedCount(agent.id);
      if (count >= total) {
        fullSyncedAgents.push(agent);
      } else if (count > 0) {
        partialSyncedAgents.push({ agent, count });
      }
    }

    const activeSyncedTotal = fullSyncedAgents.length + partialSyncedAgents.length;

    return (
      <div className="mb-4">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <h4 className="text-[11px] font-semibold text-[var(--color-muted)] tracking-wider">
              同步至 Agent
            </h4>
            {agents.length > 0 && activeSyncedTotal > 0 && (
              <span className="text-[10px] text-[var(--color-muted)]/80 tabular-nums">
                ({activeSyncedTotal}/{agents.length})
              </span>
            )}
          </div>
          {onOpenAgentSettings && (
            <Tooltip content="管理 Agent 配置" side="left">
              <button
                type="button"
                onClick={onOpenAgentSettings}
                className="p-0.5 -mr-1 rounded text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
              >
                <SlidersHorizontal className="w-3 h-3" />
              </button>
            </Tooltip>
          )}
        </div>

        {agents.length === 0 ? (
          <button
            type="button"
            onClick={() => onOpenAgentSettings?.()}
            className="w-full py-1.5 px-3 rounded-md border border-transparent bg-black/5 hover:bg-black/10 text-[12px] text-[var(--color-muted)] hover:text-[var(--foreground)] flex items-center justify-center gap-1.5 transition-all cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>配置 AI Agent</span>
          </button>
        ) : activeSyncedTotal === 0 ? (
          <button
            ref={agentAnchorRef}
            type="button"
            onClick={() => setIsAgentPopoverOpen(prev => !prev)}
            className={`w-full py-1.5 px-3 rounded-md border text-[12px] flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
              isAgentPopoverOpen
                ? 'bg-[var(--color-primary)]/5 border-[var(--color-primary)]/40 text-[var(--color-primary)] font-medium'
                : 'bg-black/5 hover:bg-black/10 border-transparent text-[var(--color-muted)] hover:text-[var(--foreground)]'
            }`}
          >
            <Plus className="w-3.5 h-3.5" />
            <span>选择同步 Agent</span>
          </button>
        ) : (
          <div className="flex flex-wrap gap-1.5 items-center">
            {fullSyncedAgents.map(agent => {
              const isBusy = !!syncing[agent.id];
              return (
                <span
                  key={agent.id}
                  className="group/agent h-[26px] inline-flex items-center gap-1.5 text-[11.5px] pl-1.5 pr-2 rounded-md bg-[var(--color-primary)]/[0.08] text-[var(--foreground)]/75 font-medium border border-[var(--color-primary)]/15 box-border transition-all duration-150"
                >
                  {isBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--color-primary)] shrink-0" />
                  ) : (
                    <AgentBrandIcon agent={agent} size={14} className="shrink-0" />
                  )}
                  <span className="truncate max-w-[110px]">{agent.display_name}</span>
                  <Tooltip content={`取消同步 ${agent.display_name}`}>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`取消同步 ${agent.display_name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleSkillsSync(agent.id, targetSkills, false, targetLabel);
                      }}
                      className="w-0 opacity-0 group-hover/agent:w-3.5 group-hover/agent:opacity-100 overflow-hidden inline-flex items-center justify-center text-[var(--color-muted)] hover:text-red-500 transition-all duration-150 cursor-pointer disabled:pointer-events-none"
                    >
                      <X className="w-3 h-3 shrink-0" />
                    </button>
                  </Tooltip>
                </span>
              );
            })}

            {partialSyncedAgents.map(({ agent, count }) => {
              const isBusy = !!syncing[agent.id];
              return (
                <Tooltip
                  key={agent.id}
                  content={`部分包含 (${count}/${total})，点击 + 面板可全部同步，或点击 × 取消同步`}
                >
                  <span className="group/agent h-[26px] inline-flex items-center gap-1.5 text-[11.5px] pl-1.5 pr-2 rounded-md bg-amber-500/10 text-amber-800 font-medium border border-dashed border-amber-500/35 box-border transition-all duration-150">
                    {isBusy ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-600 shrink-0" />
                    ) : (
                      <AgentBrandIcon agent={agent} size={14} className="shrink-0" />
                    )}
                    <span className="truncate max-w-[92px]">{agent.display_name}</span>
                    <span className="text-[9.5px] opacity-75 tabular-nums shrink-0">
                      {count}/{total}
                    </span>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-label={`取消同步 ${agent.display_name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleToggleSkillsSync(agent.id, targetSkills, false, targetLabel);
                      }}
                      className="w-0 opacity-0 group-hover/agent:w-3.5 group-hover/agent:opacity-100 overflow-hidden inline-flex items-center justify-center text-amber-700 hover:text-red-500 transition-all duration-150 cursor-pointer disabled:pointer-events-none"
                    >
                      <X className="w-3 h-3 shrink-0" />
                    </button>
                  </span>
                </Tooltip>
              );
            })}

            <Tooltip content="添加或取消同步 Agent">
              <button
                ref={agentAnchorRef}
                type="button"
                aria-label="添加或取消同步 Agent"
                onClick={() => setIsAgentPopoverOpen(prev => !prev)}
                className={`h-[26px] w-[26px] inline-flex items-center justify-center rounded-md border border-dashed box-border shrink-0 transition-all cursor-pointer ${
                  isAgentPopoverOpen
                    ? 'border-[var(--color-primary)] text-[var(--color-primary)] bg-[var(--color-primary)]/10 font-medium'
                    : 'border-[var(--color-border)] text-[var(--color-muted)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/5'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          </div>
        )}

        <AgentSelectorPopover
          isOpen={isAgentPopoverOpen}
          anchorEl={agentAnchorRef.current}
          agents={agents}
          totalSkills={total}
          getSyncedCount={getSyncedCount}
          isAgentBusy={(agentId) => !!syncing[agentId]}
          onToggleAgent={(agentId, shouldSync) =>
            handleToggleSkillsSync(agentId, targetSkills, shouldSync, targetLabel)
          }
          onClose={() => setIsAgentPopoverOpen(false)}
          onOpenAgentSettings={onOpenAgentSettings}
        />
      </div>
    );
  };

  // 渲染一级卡片（技能包或独立单技能）的标签区：技能包打在包自身，并在包详情检查器下方附带只读子技能标签汇总
  const renderRepoTagSection = (targetRepos: GroupedRepo[], title: string = '标签') => {
    const tagCountMap = new Map<string, number>();
    for (const repo of targetRepos) {
      const isCol = isCollectionRepo(repo);
      const raw = isCol
        ? getRepoEffectiveTags(repo)
        : (repo.skills[0] && optimisticTags[repo.skills[0].id] !== undefined
          ? optimisticTags[repo.skills[0].id]
          : getRepoEffectiveTags(repo));
      for (const t of parseTags(raw)) {
        tagCountMap.set(t, (tagCountMap.get(t) || 0) + 1);
      }
    }

    let extraFooter: React.ReactNode = null;
    if (targetRepos.length === 1 && isCollectionRepo(targetRepos[0])) {
      const subMap = new Map<string, number>();
      for (const s of targetRepos[0].skills) {
        const raw = optimisticTags[s.id] !== undefined ? optimisticTags[s.id] : s.tags;
        for (const t of parseTags(raw)) {
          subMap.set(t, (subMap.get(t) || 0) + 1);
        }
      }
      const subTags = Array.from(subMap.entries())
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
      if (subTags.length > 0) {
        extraFooter = (
          <div className="mt-2.5 pt-2 border-t border-black/[0.05]">
            <div className="text-[10.5px] font-medium text-[var(--color-muted)] mb-1.5">
              包内子技能标签（只读汇总）
            </div>
            <div className="flex flex-wrap gap-1">
              {subTags.map(t => (
                <button
                  key={t.name}
                  type="button"
                  onClick={() => onSelectTagFilter?.(t.name)}
                  title={`包内 ${t.count} 个子技能带有此标签，点击筛选`}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-black/[0.04] hover:bg-[var(--color-primary)]/10 hover:text-[var(--color-primary)] text-[10.5px] text-[var(--color-muted)] transition-colors cursor-pointer"
                >
                  <span>#{t.name}</span>
                  <span className="opacity-65 text-[9.5px]">({t.count})</span>
                </button>
              ))}
            </div>
          </div>
        );
      }
    }

    return renderTagEditorBlock({
      title,
      total: targetRepos.length,
      unitLabel: '项',
      tagCountMap,
      onToggleTag: (tag, shouldAdd) => handleBatchToggleRepoItemsTags(targetRepos, tag, shouldAdd),
      extraFooter,
    });
  };

  // ========== 库概览模式 ==========
  if (!selectedItemType) {
    const collectionCount = overviewRepos.filter(isCollectionRepo).length;
    const totalTopLevelCount = overviewRepos.length;
    const taggedItemCount = overviewTagItems.filter(item => parseTags(item.tags).length > 0).length;
    const githubCount = overviewRepos.filter(r => r.source_type === 'github').length;
    const localCount = overviewRepos.filter(r => r.source_type === 'local').length;
    const onlineCount = overviewRepos.filter(r => r.source_type === 'online').length;

    return (
      <div 
        className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container"
      >
        {/* 头部 */}
        <div 
          data-tauri-drag-region
          onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
          onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
          className="px-4 h-10 flex items-center justify-between shrink-0"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
          {toggleButton}
        </div>

        <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area">
          {/* 库名称（默认图标与左侧 SkillLibrarySelector 保持一致） */}
          <div className="mb-5">
            <div className="flex items-center space-x-2 mb-1">
              {currentLibrary?.icon ? (
                <div 
                  className="w-6 h-6 rounded-md flex items-center justify-center bg-gray-100 shrink-0"
                  style={(() => {
                    const config = parseIconConfig(currentLibrary.icon);
                    return config?.type === 'icon' && config.color ? { backgroundColor: `${config.color}26` } : {};
                  })()}
                >
                  <DynamicIcon config={parseIconConfig(currentLibrary.icon)} size={16} />
                </div>
              ) : (
                <div className="w-6 h-6 rounded-md flex items-center justify-center bg-blue-500 shrink-0">
                  <Layers className="w-3.5 h-3.5 text-white fill-white/20" />
                </div>
              )}
              <span className="text-[14px] font-semibold text-[var(--foreground)] truncate">
                {currentLibrary?.label || '未选择技能库'}
              </span>
            </div>
            {currentLibrary?.path && (
              <Tooltip content={currentLibrary.path} side="bottom">
                <p 
                  className="text-[11px] text-[var(--color-muted)] truncate ml-8 cursor-default select-none"
                  onDoubleClick={() => { navigator.clipboard.writeText(currentLibrary.path); showToast('路径已复制'); }}
                >
                  {currentLibrary.path.replace(/[/\\][^/\\]+$/, '')}
                </p>
              </Tooltip>
            )}
          </div>

          {/* 统计卡片（按一级条目统计，不展开子技能） */}
          <div className="grid grid-cols-2 gap-2 mb-5">
            <div className="bg-black/[0.03] rounded-lg p-3 text-center">
              <div className="text-[20px] font-bold text-[var(--foreground)]">{totalTopLevelCount}</div>
              <div className="text-[11px] text-[var(--color-muted)]">技能</div>
            </div>
            <div className="bg-black/[0.03] rounded-lg p-3 text-center">
              <div className="text-[20px] font-bold text-[var(--foreground)]">{collectionCount}</div>
              <div className="text-[11px] text-[var(--color-muted)]">技能包</div>
            </div>
          </div>

          {/* 来源分布 */}
          <div className="mb-5">
            <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider mb-2">来源分布</h4>
            <div className="space-y-1.5">
              {githubCount > 0 && (
                <div className="flex items-center justify-between text-[12px]">
                  <div className="flex items-center space-x-1.5">
                    <span className="w-2 h-2 rounded-full bg-[#0066FF]" />
                    <span className="text-[var(--foreground)]">GitHub</span>
                  </div>
                  <span className="text-[var(--color-muted)] font-medium">{githubCount}</span>
                </div>
              )}
              {localCount > 0 && (
                <div className="flex items-center justify-between text-[12px]">
                  <div className="flex items-center space-x-1.5">
                    <span className="w-2 h-2 rounded-full bg-[#86868B]" />
                    <span className="text-[var(--foreground)]">本地</span>
                  </div>
                  <span className="text-[var(--color-muted)] font-medium">{localCount}</span>
                </div>
              )}
              {onlineCount > 0 && (
                <div className="flex items-center justify-between text-[12px]">
                  <div className="flex items-center space-x-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" />
                    <span className="text-[var(--foreground)]">线上技能</span>
                  </div>
                  <span className="text-[var(--color-muted)] font-medium">{onlineCount}</span>
                </div>
              )}
              <div className="flex items-center justify-between text-[12px]">
                <div className="flex items-center space-x-1.5">
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  <span className="text-[var(--foreground)]">已标签</span>
                </div>
                <span className="text-[var(--color-muted)] font-medium">{taggedItemCount}</span>
              </div>
            </div>
          </div>

          {/* 热门标签（与提示词模块统一） */}
          {(topOverviewTags.length > 0 || onOpenTagManager) && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">热门标签</h4>
                {onOpenTagManager && (
                  <Tooltip content="管理标签" side="left">
                    <button
                      type="button"
                      onClick={onOpenTagManager}
                      className="p-0.5 -mr-1 rounded text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer"
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                    </button>
                  </Tooltip>
                )}
              </div>
              {topOverviewTags.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {topOverviewTags.map(t => (
                    <button
                      key={t.name}
                      type="button"
                      onClick={() => onSelectTagFilter?.(t.name)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-black/[0.04] hover:bg-[var(--color-primary)]/10 hover:text-[var(--color-primary)] text-[11px] text-[var(--foreground)] transition-colors cursor-pointer"
                    >
                      <Tag className="w-2.5 h-2.5 opacity-60 shrink-0" />
                      <span className="truncate max-w-[110px]">{t.name}</span>
                      <span className="text-[var(--color-muted)] text-[10px]">({t.count})</span>
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-[var(--color-muted)]/70">暂无热门标签，点击右上角可管理预设标签</p>
              )}
            </div>
          )}

        </div>
      </div>
    );
  }

  // ========== 多选模式 (仓库) ==========
  if (selectedItemType === 'repo' && selectedRepos.length > 1) {
    return (
      <div className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container">
        <div 
          data-tauri-drag-region
          onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
          onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
          className="px-4 h-10 flex items-center justify-between shrink-0"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
          {toggleButton}
        </div>
        <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area flex flex-col">
          <div className="flex flex-col items-center pt-4 pb-5">
            <div className="w-16 h-16 bg-[var(--color-primary)]/10 rounded-full flex items-center justify-center mb-4">
              <span className="text-2xl font-bold text-[var(--color-primary)]">{selectedRepos.length}</span>
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--foreground)] mb-1">已选 {selectedRepos.length} 项</h3>
            <p className="text-[12px] text-[var(--color-muted)] text-center">你可以对选中内容进行批量打标或操作</p>
          </div>

          {renderRepoTagSection(selectedRepos, '批量标签')}

          <div className="flex flex-col space-y-2 w-full mt-auto pt-2">
            <div className="relative w-full">
              <button
                onClick={() => !isBatchExporting && setShowExportMenu(!showExportMenu)}
                disabled={isBatchExporting}
                className="w-full flex items-center justify-center space-x-1.5 py-2 bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] rounded-lg transition-colors text-[13px] font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isBatchExporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                <span>{isBatchExporting ? `导出中 (${selectedRepos.filter(r => !exportingMap[r.path]).length}/${selectedRepos.length} 完成)` : '批量导出'}</span>
              </button>

              {showExportMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowExportMenu(false)} />
                  <div className="absolute top-full left-0 mt-1 w-full bg-white rounded-lg shadow-lg border border-[var(--color-border)]/60 p-1 z-50">
                    <button
                      onClick={() => {
                        setShowExportMenu(false);
                        handleBatchExport(selectedRepos, false);
                      }}
                      className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                    >
                      <Folder size={12} />
                      <span>直接导出目录</span>
                    </button>
                    <button
                      onClick={() => {
                        setShowExportMenu(false);
                        handleBatchExport(selectedRepos, true);
                      }}
                      className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                    >
                      <FileArchive size={12} />
                      <span>打包为 ZIP</span>
                    </button>
                  </div>
                </>
              )}
            </div>
            <button
              onClick={async (e) => {
                if (onUpdateRepos) {
                  onUpdateRepos(e, selectedRepos);
                  return;
                }
                try {
                  for (const repo of selectedRepos) {
                    await invoke('rescan_directory', { path: repo.source_dir_id || repo.path });
                  }
                  onRefreshData();
                  showToast(`已批量下发更新指令 (${selectedRepos.length} 个)`);
                } catch (err) {
                  console.error(err);
                  showToast('批量更新失败', 'error');
                }
              }}
              className="flex items-center justify-center space-x-2 w-full py-2 bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-lg transition-colors text-[13px] font-medium"
            >
              <RefreshCw size={14} />
              <span>批量更新</span>
            </button>
            <button
              onClick={(e) => {
                if (onDeleteRepos) onDeleteRepos(e, selectedRepos);
              }}
              className="flex items-center justify-center space-x-2 w-full py-2 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg transition-colors text-[13px] font-medium"
            >
              <Trash2 size={14} />
              <span>批量删除</span>
            </button>
          </div>
        </div>
        {confirmData && <ConfirmDialog {...confirmData} />}
      </div>
    );
  }

  // 渲染通用上下文占用统计模块
  const renderCapacitySection = () => {
    if (!skillCapacity) return null;
    return (
      <div className="mb-4">
        <div className="flex justify-between items-center mb-1.5">
          <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">上下文占用</h4>
        </div>
        <Tooltip
          content={
            <div className="flex flex-col gap-1.5 min-w-[210px]">
              <div className="font-medium pb-1 border-b border-white/20 flex justify-between items-center">
                <span>上下文与规模</span>
                <span className="text-[10px] opacity-80">{skillCapacity.file_count} 个文件 · {skillCapacity.line_count.toLocaleString()} 行</span>
              </div>
              <div className="flex justify-between items-center text-[11px]">
                <span>主文档 ({skillCapacity.main_doc_file_count} 个):</span>
                <span>约 {formatTokens(skillCapacity.main_doc_token_count)} Tokens</span>
              </div>
              {skillCapacity.knowledge_file_count > 0 && (
                <div className="flex justify-between items-center text-[11px]">
                  <span>知识库 ({skillCapacity.knowledge_file_count} 个):</span>
                  <span>约 {formatTokens(skillCapacity.knowledge_token_count)} Tokens</span>
                </div>
              )}
              {skillCapacity.script_file_count > 0 && (
                <div className="flex justify-between items-center text-[11px]">
                  <span>配套脚本 ({skillCapacity.script_file_count} 个):</span>
                  <span>约 {formatTokens(skillCapacity.script_token_count)} Tokens</span>
                </div>
              )}
              <div className="flex justify-between items-center text-[11px] font-medium pt-1 border-t border-white/10 mt-1">
                <span>总基础占用:</span>
                <span>~{formatTokens(skillCapacity.token_count)} Tokens</span>
              </div>
              <div className="text-[10px] opacity-70 mt-1 italic leading-relaxed">
                * 仅统计当前目录及子目录下的文本实体
              </div>
            </div>
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 px-2.5 py-1.5 rounded-lg bg-black/[0.03] border border-black/[0.04] text-[10.5px] text-[var(--color-muted)] cursor-default select-none hover:bg-black/[0.05] transition-colors">
            <span className="flex items-center gap-0.5">
              <span className="font-medium text-[var(--foreground)]">{skillCapacity.file_count}</span>
              <span>文件</span>
            </span>
            <span className="text-[10px] text-[var(--color-muted)]/40">•</span>
            <span className="flex items-center gap-0.5">
              <span className="font-medium text-[var(--foreground)]">
                {skillCapacity.line_count >= 10000 
                  ? `${(skillCapacity.line_count / 10000).toFixed(1)}w` 
                  : skillCapacity.line_count.toLocaleString()}
              </span>
              <span>行</span>
            </span>
            <span className="text-[10px] text-[var(--color-muted)]/40">•</span>
            <span className="flex items-center gap-0.5 shrink-0">
              <span>约</span>
              <span className="font-medium text-[var(--foreground)]">{formatTokens(skillCapacity.token_count)}</span>
              <span>Tokens</span>
            </span>
          </div>
        </Tooltip>
      </div>
    );
  };

  // ========== 仓库 / 独立单技能详情模式 ==========
  if (selectedItemType === 'repo' && selectedRepos.length === 1) {
    const selectedRepo = selectedRepos[0];
    const isGithub = selectedRepo.source_type === 'github';
    const isOnline = selectedRepo.source_type === 'online';
    const isSingleSkillRepo = selectedRepo.repo_type !== 'collection' && selectedRepo.skills.length === 1;
    const singleSkill = isSingleSkillRepo ? selectedRepo.skills[0] : null;
    const onlineUrl = isOnline ? (selectedRepo.skills[0]?.online_url || selectedRepo.path) : null;

    if (isSingleSkillRepo && singleSkill) {
      return (
        <div 
          className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container"
        >
          {/* 头部工具栏：将星标与刷新操作收纳至顶栏右侧，为下方技能标题与作者释放 100% 展示宽度 */}
          <div 
            data-tauri-drag-region
            onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
            onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
            className="px-4 h-10 flex items-center justify-between shrink-0"
            style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
          >
            <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
            <div
              className="flex items-center gap-1"
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            >
              {onToggleRepoFavorite && (
                <Tooltip content={singleSkill.is_favorite ? "取消星标" : "星标"} side="bottom">
                  <button
                    type="button"
                    aria-label={singleSkill.is_favorite ? "取消星标" : "星标"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleRepoFavorite(selectedRepo);
                    }}
                    className={`p-1.5 rounded-md transition-all active:scale-90 shrink-0 cursor-pointer ${
                      singleSkill.is_favorite
                        ? 'text-amber-500 hover:bg-black/[0.06]'
                        : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-black/[0.06]'
                    }`}
                  >
                    <Star className={`w-4 h-4 ${singleSkill.is_favorite ? 'text-amber-500' : ''}`} />
                  </button>
                </Tooltip>
              )}
              {!isOnline && (
                <Tooltip content={isGithub ? "拉取更新" : "重新扫描目录"} side="bottom">
                  <button
                    type="button"
                    aria-label={isGithub ? "拉取更新" : "重新扫描目录"}
                    onClick={(e) => {
                      if (onUpdateRepos) {
                        onUpdateRepos(e, [selectedRepo]);
                      } else {
                        invoke('rescan_directory', { path: selectedRepo.source_dir_id || selectedRepo.path })
                          .then(() => {
                            onRefreshData();
                            showToast('已刷新技能信息');
                          })
                          .catch(console.error);
                      }
                    }}
                    className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors shrink-0 cursor-pointer"
                  >
                    <RefreshCw className="w-4 h-4" />
                  </button>
                </Tooltip>
              )}
              {isOnline && onlineUrl && (
                <Tooltip content="在浏览器中打开" side="bottom">
                  <button
                    type="button"
                    aria-label="在浏览器中打开"
                    onClick={() => openUrl(onlineUrl).catch(console.error)}
                    className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-emerald-600 hover:bg-emerald-500/10 transition-colors shrink-0 cursor-pointer"
                  >
                    <ExternalLink className="w-4 h-4" />
                  </button>
                </Tooltip>
              )}
              {(onToggleRepoFavorite || !isOnline || (isOnline && onlineUrl)) && (
                <span className="w-px h-3.5 bg-black/[0.08] mx-0.5 shrink-0" />
              )}
              {toggleButton}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area">
            {/* 技能标题与来源（独享全宽，不再被操作按钮挤压） */}
            <div className="mb-4">
              <div className="flex items-start space-x-2.5 mb-2.5">
                <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                  isOnline ? 'bg-emerald-500/10 text-emerald-600' :
                  isGithub ? 'bg-[#0066FF]/10 text-[#0066FF]' : 'bg-[#86868B]/10 text-[#86868B]'
                }`}>
                  {isOnline ? <Globe size={16} /> : <FileCode className="w-4.5 h-4.5" />}
                </div>
                <div className="min-w-0 flex-1">
                  <Tooltip content={singleSkill.name}>
                    <h3 className="text-[14px] font-semibold text-[var(--foreground)] line-clamp-2 break-words leading-snug cursor-default">
                      {singleSkill.name}
                    </h3>
                  </Tooltip>
                  <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                    <span className={`text-[10px] font-medium uppercase tracking-wider shrink-0 ${
                      isOnline ? 'text-emerald-600' : isGithub ? 'text-[#0066FF]' : 'text-[#86868B]'
                    }`}>
                      {isOnline ? '线上收藏' : isGithub ? 'GITHUB' : '本地技能'}
                    </span>
                    {selectedRepo.author && (
                      <Tooltip content={`@${selectedRepo.author}`}>
                        <span className="text-[10.5px] font-medium text-[var(--color-muted)] truncate min-w-0 cursor-default">
                          @{selectedRepo.author}
                        </span>
                      </Tooltip>
                    )}
                  </div>
                </div>
              </div>

              {singleSkill.description && (
                <ExpandableDescription
                  text={singleSkill.description}
                  resetKey={singleSkill.id}
                />
              )}
            </div>

            {/* 操作按钮区 */}
            <div className={`grid gap-2 mb-4 ${isDetailView && !isOnline ? 'grid-cols-1' : 'grid-cols-2'}`}>
              {isOnline && onlineUrl ? (
                <button
                  onClick={() => openUrl(onlineUrl).catch(console.error)}
                  className="flex items-center justify-center space-x-1 px-2 py-2 bg-black/[0.04] hover:bg-black/[0.07] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors whitespace-nowrap"
                >
                  <Globe className="w-3.5 h-3.5" />
                  <span>打开网页</span>
                </button>
              ) : !isDetailView ? (
                <button
                  onClick={() => onOpenDrawer(singleSkill)}
                  className="flex items-center justify-center space-x-1 px-2 py-2 bg-black/[0.04] hover:bg-black/[0.07] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors whitespace-nowrap"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>查看文档</span>
                </button>
              ) : null}
              <button
                onClick={() => onGeneratePrompt(singleSkill)}
                className="flex items-center justify-center space-x-1 px-2 py-2 bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] rounded-lg text-[12px] font-medium transition-colors whitespace-nowrap"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>引用提示词</span>
              </button>
            </div>

            {/* 路径 / 线上地址 */}
            <div className="mb-4">
              <div className="flex justify-between items-center mb-1.5">
                <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">
                  {isOnline ? '技能地址' : '路径'}
                </h4>
                <div className="flex items-center space-x-0.5">
                  <Tooltip content={isOnline ? "复制链接" : "复制路径"}>
                    <button
                      onClick={() => {
                        navigator.clipboard.writeText(
                          isOnline && onlineUrl ? onlineUrl : getSkillFolderPath(singleSkill, selectedRepo.path)
                        );
                        showToast(isOnline ? '链接已复制' : '路径已复制');
                        invoke('increment_skill_use_count', { id: singleSkill.id }).catch(() => {});
                      }}
                      className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                    >
                      <Copy size={12} />
                    </button>
                  </Tooltip>
                  {!isOnline && (
                    <Tooltip content="在文件夹中显示">
                      <button
                        onClick={async () => {
                          try { await invoke('reveal_in_finder', { path: singleSkill.local_path }); } catch (e) { console.error(e); }
                        }}
                        className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                      >
                        <Folder size={12} />
                      </button>
                    </Tooltip>
                  )}
                  {isGithub && (
                    <Tooltip content="在 GitHub 中查看">
                      <button
                        onClick={async () => {
                          try {
                            const url = await invoke<string>('get_git_remote_url', { path: selectedRepo.path });
                            if (url) {
                              await openUrl(url);
                            } else {
                              showToast('未找到远程仓库地址', 'error');
                            }
                          } catch (e) {
                            showToast(`获取仓库地址失败: ${e}`, 'error');
                          }
                        }}
                        className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                      >
                        <GithubIcon className="w-3 h-3" />
                      </button>
                    </Tooltip>
                  )}
                  {(() => {
                    const storeRes = findStoreResourceForRepo(selectedRepo, registryData.resources as ResourceItem[]);
                    if (!storeRes) return null;
                    return (
                      <Tooltip content="在资源社区中查看">
                        <button
                          onClick={() => onViewInStore?.(storeRes)}
                          className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                        >
                          <Store size={12} />
                        </button>
                      </Tooltip>
                    );
                  })()}
                </div>
              </div>
              {isOnline && onlineUrl ? (
                <button
                  type="button"
                  onClick={() => openUrl(onlineUrl).catch(console.error)}
                  className="block w-full text-left text-[11px] text-[var(--color-primary)] hover:underline break-all bg-[var(--color-primary)]/5 px-2 py-1.5 rounded border border-[var(--color-primary)]/10 transition-colors"
                >
                  {onlineUrl}
                </button>
              ) : (() => {
                const folderPath = getSkillFolderPath(singleSkill, selectedRepo.path);
                return (
                  <Tooltip content={folderPath} side="bottom">
                    <p
                      onDoubleClick={() => {
                        navigator.clipboard.writeText(folderPath);
                        showToast('路径已复制');
                        invoke('increment_skill_use_count', { id: singleSkill.id }).catch(() => {});
                      }}
                      className="text-[11px] text-[var(--color-muted)] truncate w-full bg-black/[0.03] border border-black/[0.04] px-2 py-1.5 rounded cursor-default select-none"
                    >
                      {folderPath}
                    </p>
                  </Tooltip>
                );
              })()}
            </div>

            {/* 上下文占用（非线上技能展示） */}
            {!isOnline && renderCapacitySection()}

            {/* 标签 */}
            {renderTagSection([singleSkill])}

            {/* 同步至 AI Agent（非线上技能展示） */}
            {!isOnline && renderAgentSyncSection([singleSkill], singleSkill.name)}

            {/* 信息 */}
            <div>
              <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider mb-2">信息</h4>
              <div className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between">
                  <span className="text-[var(--color-muted)]">来源</span>
                  <span className="text-[var(--foreground)] font-medium uppercase text-[11px]">
                    {isOnline ? '线上收藏' : isGithub ? 'GITHUB' : '本地'}
                    {selectedRepo.author && (
                      <span className="ml-1 text-[var(--color-muted)]">@{selectedRepo.author}</span>
                    )}
                  </span>
                </div>
                {singleSkill.updated_at && (
                  <div className="flex items-center justify-between">
                    <span className="text-[var(--color-muted)]">更新时间</span>
                    <span className="text-[var(--foreground)] font-medium">
                      {new Date(singleSkill.updated_at).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-')}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 底部固定操作区 */}
          <div className="p-4 border-t border-[var(--color-border)]/60 bg-white/30 shrink-0">
            <div className="flex items-center space-x-2">
              {!isOnline && (
                <div className="relative flex-1">
                  <button
                    onClick={() => !isExporting && setShowExportMenu(!showExportMenu)}
                    disabled={isExporting}
                    className="w-full flex items-center justify-center space-x-1.5 py-1.5 bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] rounded-lg transition-colors text-[12px] font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isExporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                    <span>{isExporting ? exportProgress : '导出'}</span>
                  </button>
                  
                  {showExportMenu && (
                    <>
                      <div className="fixed inset-0 z-40" onClick={() => setShowExportMenu(false)} />
                      <div className="absolute bottom-full left-0 mb-2 w-full bg-white rounded-lg shadow-lg border border-[var(--color-border)]/60 p-1 z-50">
                        <button
                          onClick={() => {
                            setShowExportMenu(false);
                            handleExport(selectedRepo, false);
                          }}
                          className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                        >
                          <Folder size={12} />
                          <span>导出文件</span>
                        </button>
                        <button
                          onClick={() => {
                            setShowExportMenu(false);
                            handleExport(selectedRepo, true);
                          }}
                          className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                        >
                          <FileArchive size={12} />
                          <span>压缩并导出</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              <button
                onClick={(e) => {
                  if (onDeleteRepos) onDeleteRepos(e, [selectedRepo]);
                }}
                className="flex-1 flex items-center justify-center space-x-1.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg transition-colors text-[12px] font-medium"
              >
                <Trash2 size={12} />
                <span>{isOnline ? '删除收藏' : '删除技能'}</span>
              </button>
            </div>
          </div>
          {confirmData && <ConfirmDialog {...confirmData} />}
        </div>
      );
    }

    return (
      <div 
        className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container"
      >
        {/* 头部工具栏：将星标与更新操作收纳至顶栏右侧，为技能包标题与作者释放完整宽度 */}
        <div 
          data-tauri-drag-region
          onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
          onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
          className="px-4 h-10 flex items-center justify-between shrink-0"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
          <div
            className="flex items-center gap-1"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {onToggleRepoFavorite && (() => {
              const isCollectionStarred = isRepoItemStarred(selectedRepo);
              return (
                <Tooltip content={isCollectionStarred ? "取消星标" : "星标"} side="bottom">
                  <button
                    type="button"
                    aria-label={isCollectionStarred ? "取消星标" : "星标"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleRepoFavorite(selectedRepo);
                    }}
                    className={`p-1.5 rounded-md transition-all active:scale-90 shrink-0 cursor-pointer ${
                      isCollectionStarred
                        ? 'text-amber-500 hover:bg-black/[0.06]'
                        : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-black/[0.06]'
                    }`}
                  >
                    <Star className={`w-4 h-4 ${isCollectionStarred ? 'text-amber-500' : ''}`} />
                  </button>
                </Tooltip>
              );
            })()}
            {!isOnline && (
              <Tooltip content="更新当前仓库" side="bottom">
                <button
                  type="button"
                  aria-label="更新当前仓库"
                  onClick={(e) => {
                    if (onUpdateRepos) {
                      onUpdateRepos(e, [selectedRepo]);
                    } else {
                      invoke('rescan_directory', { path: selectedRepo.source_dir_id || selectedRepo.path })
                        .then(() => {
                          onRefreshData();
                          showToast('已下发更新指令，请稍候查看');
                        })
                        .catch(console.error);
                    }
                  }}
                  className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors shrink-0 cursor-pointer"
                >
                  <RefreshCw className="w-4 h-4" />
                </button>
              </Tooltip>
            )}
            {isOnline && onlineUrl && (
              <Tooltip content="在浏览器中打开" side="bottom">
                <button
                  type="button"
                  aria-label="在浏览器中打开"
                  onClick={() => openUrl(onlineUrl).catch(console.error)}
                  className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-emerald-600 hover:bg-emerald-500/10 transition-colors shrink-0 cursor-pointer"
                >
                  <ExternalLink className="w-4 h-4" />
                </button>
              </Tooltip>
            )}
            {(onToggleRepoFavorite || !isOnline || (isOnline && onlineUrl)) && (
              <span className="w-px h-3.5 bg-black/[0.08] mx-0.5 shrink-0" />
            )}
            {toggleButton}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area">
          {/* 技能包名称与来源（全宽展示） */}
          <div className="flex items-start space-x-2.5 mb-4">
            <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
              isOnline ? 'bg-emerald-500/10 text-emerald-600' :
              isGithub ? 'bg-[#0066FF]/10 text-[#0066FF]' : 'bg-[#86868B]/10 text-[#86868B]'
            }`}>
              {isOnline ? <Globe size={16} /> : <Package className="w-4.5 h-4.5" />}
            </div>
            <div className="min-w-0 flex-1">
              <Tooltip content={selectedRepo.name}>
                <h3 className="text-[14px] font-semibold text-[var(--foreground)] line-clamp-2 break-words leading-snug cursor-default">
                  {selectedRepo.name}
                </h3>
              </Tooltip>
              <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                <span className={`text-[10px] font-medium uppercase tracking-wider shrink-0 ${
                  isOnline ? 'text-emerald-600' : isGithub ? 'text-[#0066FF]' : 'text-[#86868B]'
                }`}>
                  {isOnline ? '线上收藏' : isGithub ? 'GITHUB' : '本地技能'}
                </span>
                {selectedRepo.author && (
                  <Tooltip content={`@${selectedRepo.author}`}>
                    <span className="text-[10.5px] font-medium text-[var(--color-muted)] truncate min-w-0 cursor-default">
                      @{selectedRepo.author}
                    </span>
                  </Tooltip>
                )}
              </div>
            </div>
          </div>

          {/* 路径/URL */}
          <div className="mb-4">
            <div className="flex justify-between items-center mb-1.5">
              <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">
                {isOnline ? '技能地址' : '路径'}
              </h4>
              {!isOnline && (
                <div className="flex items-center space-x-0.5">
                  <Tooltip content="复制路径">
                    <button
                      onClick={() => { navigator.clipboard.writeText(selectedRepo.path); showToast('路径已复制'); }}
                      className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                    >
                      <Copy size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip content="在 Finder 中打开">
                    <button
                      onClick={async () => {
                        try { await invoke('open_local_folder', { path: selectedRepo.path }); } catch (e) { console.error(e); }
                      }}
                      className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                    >
                      <Folder size={12} />
                    </button>
                  </Tooltip>
                  {isGithub && (
                    <Tooltip content="在 GitHub 中查看">
                      <button
                        onClick={async () => {
                          try {
                            const url = await invoke<string>('get_git_remote_url', { path: selectedRepo.path });
                            if (url) {
                              await openUrl(url);
                            } else {
                              showToast('未找到远程仓库地址', 'error');
                            }
                          } catch (e) {
                            showToast(`获取仓库地址失败: ${e}`, 'error');
                          }
                        }}
                        className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                      >
                        <GithubIcon className="w-3 h-3" />
                      </button>
                    </Tooltip>
                  )}
                  {(() => {
                    const storeRes = findStoreResourceForRepo(selectedRepo, registryData.resources as ResourceItem[]);
                    if (!storeRes) return null;
                    return (
                      <Tooltip content="在资源社区中查看">
                        <button
                          onClick={() => onViewInStore?.(storeRes)}
                          className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                        >
                          <Store size={12} />
                        </button>
                      </Tooltip>
                    );
                  })()}
                </div>
              )}
            </div>
            {isOnline && onlineUrl ? (
              <a
                href={onlineUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-[11px] text-[var(--color-primary)] hover:underline break-all bg-[var(--color-primary)]/5 px-2 py-1.5 rounded border border-[var(--color-primary)]/10 transition-colors"
              >
                {onlineUrl}
              </a>
            ) : (
              <Tooltip content={selectedRepo.path} side="bottom">
                <p 
                  onDoubleClick={() => { navigator.clipboard.writeText(selectedRepo.path); showToast('路径已复制'); }}
                  className="text-[11px] text-[var(--color-muted)] truncate w-full bg-black/[0.03] border border-black/[0.04] px-2 py-1.5 rounded cursor-default select-none"
                >
                  {selectedRepo.path}
                </p>
              </Tooltip>
            )}
          </div>

          {/* 技能包独立标签及包内子技能标签汇总 */}
          {renderRepoTagSection([selectedRepo], '标签')}

          {/* 包含技能列表 */}
          <div className="mb-4">
            <div className="flex justify-between items-center mb-2">
              <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">
                包含技能 ({selectedRepo.skills.length})
              </h4>
              {selectedRepo.skills.length > 5 && isSkillsExpanded && (
                <button
                  onClick={() => setIsSkillsExpanded(false)}
                  className="text-[11px] text-[var(--color-primary)] hover:underline shrink-0"
                >
                  收起
                </button>
              )}
            </div>
            <div className="space-y-0.5 max-h-[300px] overflow-y-auto inspector-scroll-area">
              {(isSkillsExpanded ? selectedRepo.skills : selectedRepo.skills.slice(0, 5)).map(skill => (
                <button
                  key={skill.id}
                  onClick={() => onOpenDrawer(skill)}
                  className="w-full flex items-center space-x-2 px-2 py-1.5 rounded-md text-left hover:bg-black/5 transition-colors group"
                >
                  <FileCode className="w-3.5 h-3.5 text-[var(--color-muted)] shrink-0" />
                  <span className="text-[12px] text-[var(--foreground)] truncate flex-1">{skill.name}</span>
                  <ChevronRight className="w-3 h-3 text-[var(--color-muted)] opacity-0 group-hover:opacity-100 transition-opacity shrink-0" />
                </button>
              ))}
              {!isSkillsExpanded && selectedRepo.skills.length > 5 && (
                <button
                  onClick={() => setIsSkillsExpanded(true)}
                  className="w-full text-center py-1.5 mt-1 text-[11px] text-[var(--color-primary)] hover:bg-[var(--color-primary)]/5 rounded transition-colors"
                >
                  查看全部 (+{selectedRepo.skills.length - 5})
                </button>
              )}
            </div>
          </div>

          {/* 同步至 AI Agent（线上收藏模式不显示） */}
          {!isOnline && renderAgentSyncSection(selectedRepo.skills, selectedRepo.name)}

          {/* 信息 */}
          <div>
            <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider mb-2">信息</h4>
            <div className="space-y-1.5 text-[12px]">
              {selectedRepo.category && !["正式技能", "其他", "other"].includes(selectedRepo.category.toLowerCase().trim()) && (
                <div className="flex items-center justify-between">
                  <span className="text-[var(--color-muted)]">分类</span>
                  <span className="text-[var(--foreground)] font-medium">{selectedRepo.category}</span>
                </div>
              )}
              {selectedRepo.updated_at && (
                <div className="flex items-center justify-between">
                  <span className="text-[var(--color-muted)]">更新时间</span>
                  <span className="text-[var(--foreground)] font-medium">
                    {new Date(selectedRepo.updated_at).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-')}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
        {/* 底部固定操作区 */}
        <div className="p-4 border-t border-[var(--color-border)]/60 bg-white/30 shrink-0">
          <div className="flex items-center space-x-2">
            <div className="relative flex-1">
              <button
                onClick={() => !isExporting && setShowExportMenu(!showExportMenu)}
                disabled={isExporting}
                className="w-full flex items-center justify-center space-x-1.5 py-1.5 bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] rounded-lg transition-colors text-[12px] font-medium disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isExporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                <span>{isExporting ? exportProgress : '导出'}</span>
              </button>
              
              {showExportMenu && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setShowExportMenu(false)} />
                  <div className="absolute bottom-full left-0 mb-2 w-full bg-white rounded-lg shadow-lg border border-[var(--color-border)]/60 p-1 z-50">
                    <button
                      onClick={() => {
                        setShowExportMenu(false);
                        handleExport(selectedRepo, false);
                      }}
                      className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                    >
                      <Folder size={12} />
                      <span>导出文件</span>
                    </button>
                    <button
                      onClick={() => {
                        setShowExportMenu(false);
                        handleExport(selectedRepo, true);
                      }}
                      className="w-full flex items-center space-x-2 px-2 py-1.5 rounded hover:bg-black/5 text-[12px] text-[var(--foreground)] text-left"
                    >
                      <FileArchive size={12} />
                      <span>压缩并导出</span>
                    </button>
                  </div>
                </>
              )}
            </div>

            <button
              onClick={(e) => {
                if (onDeleteRepos) onDeleteRepos(e, [selectedRepo]);
              }}
              className="flex-1 flex items-center justify-center space-x-1.5 py-1.5 bg-red-50 hover:bg-red-100 text-red-600 rounded-lg transition-colors text-[12px] font-medium"
            >
              <Trash2 size={12} />
              <span>删除技能包</span>
            </button>
          </div>
        </div>
        {confirmData && <ConfirmDialog {...confirmData} />}
      </div>
    );
  }

  // ========== 多选模式 (技能) ==========
  if (selectedItemType === 'skill' && selectedSkills.length > 1) {
    return (
      <div 
        className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container"
      >
        <div 
          data-tauri-drag-region
          onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
          onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
          className="px-4 h-10 flex items-center justify-between shrink-0"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
          {toggleButton}
        </div>
        <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area flex flex-col">
          <div className="flex flex-col items-center pt-6 pb-6">
            <div className="w-16 h-16 bg-[var(--color-primary)]/10 rounded-full flex items-center justify-center mb-4">
              <span className="text-2xl font-bold text-[var(--color-primary)]">{selectedSkills.length}</span>
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--foreground)] mb-1">已选 {selectedSkills.length} 个技能</h3>
            <p className="text-[12px] text-[var(--color-muted)] text-center">你可以对选中的技能进行批量标签管理</p>
          </div>

          {renderTagSection(selectedSkills, '批量标签')}
        </div>
      </div>
    );
  }

  // ========== 技能详情模式 ==========
  if (selectedItemType === 'skill' && selectedSkills.length === 1) {
    const selectedSkill = selectedSkills[0];
    const parentRepo = allRepos.find(r => r.skills.some(s => s.id === selectedSkill.id));
    const isOnline = selectedSkill.source_type === 'online';
    const isGithub = selectedSkill.source_type === 'github';
    const onlineUrl = isOnline ? (selectedSkill.online_url || selectedSkill.local_path) : null;
    const isFromCollection = parentRepo && (parentRepo.repo_type === 'collection' || parentRepo.skills.length > 1);
    return (
      <div 
        className="w-full bg-transparent flex flex-col shrink-0 h-full overflow-hidden inspector-container"
      >
        {/* 头部工具栏：将星标与外链操作收纳至顶栏右侧，为技能名与描述释放完整宽度 */}
        <div 
          data-tauri-drag-region
          onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
          onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
          className="px-4 h-10 flex items-center justify-between shrink-0"
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
          <div
            className="flex items-center gap-1"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {onToggleSkillFavorite && (
              <Tooltip content={selectedSkill.is_favorite ? "取消星标" : "星标"} side="bottom">
                <button
                  type="button"
                  aria-label={selectedSkill.is_favorite ? "取消星标" : "星标"}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleSkillFavorite(selectedSkill.id);
                  }}
                  className={`p-1.5 rounded-md transition-all active:scale-90 shrink-0 cursor-pointer ${
                    selectedSkill.is_favorite
                      ? 'text-amber-500 hover:bg-black/[0.06]'
                      : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-black/[0.06]'
                  }`}
                >
                  <Star className={`w-4 h-4 ${selectedSkill.is_favorite ? 'text-amber-500' : ''}`} />
                </button>
              </Tooltip>
            )}
            {isOnline && onlineUrl && (
              <Tooltip content="在浏览器中打开" side="bottom">
                <button
                  type="button"
                  aria-label="在浏览器中打开"
                  onClick={() => openUrl(onlineUrl).catch(console.error)}
                  className="p-1.5 rounded-md text-[var(--color-muted)] hover:text-emerald-600 hover:bg-emerald-500/10 transition-colors shrink-0 cursor-pointer"
                >
                  <ExternalLink className="w-4 h-4" />
                </button>
              </Tooltip>
            )}
            {(onToggleSkillFavorite || (isOnline && onlineUrl)) && (
              <span className="w-px h-3.5 bg-black/[0.08] mx-0.5 shrink-0" />
            )}
            {toggleButton}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 inspector-scroll-area">
          {/* 技能名与来源 */}
          <div className="mb-4">
            <div className="flex items-start space-x-2.5 mb-2.5">
              <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${
                isOnline ? 'bg-emerald-500/10 text-emerald-600' :
                isGithub ? 'bg-[#0066FF]/10 text-[#0066FF]' : 'bg-[#86868B]/10 text-[#86868B]'
              }`}>
                {isOnline ? <Globe className="w-4.5 h-4.5" /> : <FileCode className="w-4.5 h-4.5" />}
              </div>
              <div className="min-w-0 flex-1">
                <Tooltip content={selectedSkill.name}>
                  <h3 className="text-[14px] font-semibold text-[var(--foreground)] line-clamp-2 break-words leading-snug cursor-default">
                    {selectedSkill.name}
                  </h3>
                </Tooltip>
                <div className="flex items-center gap-1.5 min-w-0 mt-0.5">
                  <span className={`text-[10px] font-medium uppercase tracking-wider shrink-0 ${
                    isOnline ? 'text-emerald-600' : isGithub ? 'text-[#0066FF]' : 'text-[#86868B]'
                  }`}>
                    {isOnline ? '线上收藏' : isFromCollection ? '子技能' : isGithub ? 'GITHUB' : '本地技能'}
                  </span>
                  {isFromCollection && parentRepo ? (
                    <Tooltip content={`所属技能包：${parentRepo.name}`}>
                      <span className="text-[10.5px] font-medium text-[var(--color-muted)] truncate min-w-0 cursor-default">
                        {parentRepo.name}
                      </span>
                    </Tooltip>
                  ) : parentRepo?.author ? (
                    <Tooltip content={`@${parentRepo.author}`}>
                      <span className="text-[10.5px] font-medium text-[var(--color-muted)] truncate min-w-0 cursor-default">
                        @{parentRepo.author}
                      </span>
                    </Tooltip>
                  ) : null}
                </div>
              </div>
            </div>
            {selectedSkill.description && (
              <ExpandableDescription
                text={selectedSkill.description}
                resetKey={selectedSkill.id}
              />
            )}
          </div>

          {/* 操作按钮区 */}
          <div className={`grid gap-2 mb-4 ${isDetailView && !isOnline ? 'grid-cols-1' : 'grid-cols-2'}`}>
            {isOnline && onlineUrl ? (
              <button
                onClick={() => openUrl(onlineUrl).catch(console.error)}
                className="flex items-center justify-center space-x-1 px-2 py-2 bg-black/[0.04] hover:bg-black/[0.07] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors whitespace-nowrap"
              >
                <Globe className="w-3.5 h-3.5" />
                <span>打开网页</span>
              </button>
            ) : !isDetailView ? (
              <button
                onClick={() => onOpenDrawer(selectedSkill)}
                className="flex items-center justify-center space-x-1 px-2 py-2 bg-black/[0.04] hover:bg-black/[0.07] rounded-lg text-[12px] font-medium text-[var(--foreground)] transition-colors whitespace-nowrap"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>查看文档</span>
              </button>
            ) : null}
            <button
              onClick={() => onGeneratePrompt(selectedSkill)}
              className="flex items-center justify-center space-x-1 px-2 py-2 bg-[var(--color-primary)]/10 hover:bg-[var(--color-primary)]/20 text-[var(--color-primary)] rounded-lg text-[12px] font-medium transition-colors whitespace-nowrap"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>引用提示词</span>
            </button>
          </div>

          {/* 路径 / 地址 */}
          <div className="mb-4">
            <div className="flex justify-between items-center mb-1.5">
              <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider">
                {isOnline ? '技能地址' : '路径'}
              </h4>
              <div className="flex items-center space-x-0.5">
                <Tooltip content={isOnline ? "复制链接" : "复制路径"}>
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(
                        isOnline && onlineUrl ? onlineUrl : getSkillFolderPath(selectedSkill, parentRepo?.path)
                      );
                      showToast(isOnline ? '链接已复制' : '路径已复制');
                      invoke('increment_skill_use_count', { id: selectedSkill.id }).catch(() => {});
                    }}
                    className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                  >
                    <Copy size={12} />
                  </button>
                </Tooltip>
                {!isOnline && (
                  <Tooltip content="在文件夹中显示">
                    <button
                      onClick={async () => {
                        try { await invoke('reveal_in_finder', { path: selectedSkill.local_path }); } catch (e) { console.error(e); }
                      }}
                      className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[var(--foreground)] transition-colors shrink-0"
                    >
                      <Folder size={12} />
                    </button>
                  </Tooltip>
                )}
                {isGithub && parentRepo && (
                  <Tooltip content="在 GitHub 中查看">
                    <button
                      onClick={async () => {
                        try {
                          const url = await invoke<string>('get_git_remote_url', { path: parentRepo.path });
                          if (url) {
                            await openUrl(url);
                          } else {
                            showToast('未找到远程仓库地址', 'error');
                          }
                        } catch (e) {
                          showToast(`获取仓库地址失败: ${e}`, 'error');
                        }
                      }}
                      className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                    >
                      <GithubIcon className="w-3 h-3" />
                    </button>
                  </Tooltip>
                )}
                {(() => {
                  const storeRes = findStoreResourceForSkill(selectedSkill, registryData.resources as ResourceItem[], allRepos);
                  if (!storeRes) return null;
                  return (
                    <Tooltip content="在资源社区中查看">
                      <button
                        onClick={() => onViewInStore?.(storeRes)}
                        className="p-1 rounded hover:bg-black/5 text-[var(--color-muted)] hover:text-[#0066FF] transition-colors shrink-0"
                      >
                        <Store size={12} />
                      </button>
                    </Tooltip>
                  );
                })()}
              </div>
            </div>
            {isOnline && onlineUrl ? (
              <button
                type="button"
                onClick={() => openUrl(onlineUrl).catch(console.error)}
                className="block w-full text-left text-[11px] text-[var(--color-primary)] hover:underline break-all bg-[var(--color-primary)]/5 px-2 py-1.5 rounded border border-[var(--color-primary)]/10 transition-colors"
              >
                {onlineUrl}
              </button>
            ) : (() => {
              const folderPath = getSkillFolderPath(selectedSkill, parentRepo?.path);
              return (
                <Tooltip content={folderPath} side="bottom">
                  <p
                    onDoubleClick={() => {
                      navigator.clipboard.writeText(folderPath);
                      showToast('路径已复制');
                      invoke('increment_skill_use_count', { id: selectedSkill.id }).catch(() => {});
                    }}
                    className="text-[11px] text-[var(--color-muted)] truncate w-full bg-black/[0.03] border border-black/[0.04] px-2 py-1.5 rounded cursor-default select-none"
                  >
                    {folderPath}
                  </p>
                </Tooltip>
              );
            })()}
          </div>

          {/* 上下文占用 / 规模 */}
          {!isOnline && renderCapacitySection()}

          {/* 标签 */}
          {renderTagSection([selectedSkill])}

          {/* 同步至 AI Agent */}
          {!isOnline && renderAgentSyncSection([selectedSkill], selectedSkill.name)}

          {/* 信息 */}
          <div>
            <h4 className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider mb-2">信息</h4>
            <div className="space-y-1.5 text-[12px]">
              {isFromCollection && parentRepo && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--color-muted)] shrink-0">所属技能包</span>
                  <span className="text-[var(--foreground)] font-medium truncate">{parentRepo.name}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-[var(--color-muted)]">来源</span>
                <span className="text-[var(--foreground)] font-medium uppercase text-[11px]">
                  {isOnline ? '线上收藏' : isGithub ? 'GITHUB' : '本地'}
                  {parentRepo?.author && (
                    <span className="ml-1 text-[var(--color-muted)]">@{parentRepo.author}</span>
                  )}
                </span>
              </div>
              {selectedSkill.updated_at && (
                <div className="flex items-center justify-between">
                  <span className="text-[var(--color-muted)]">更新时间</span>
                  <span className="text-[var(--foreground)] font-medium">
                    {new Date(selectedSkill.updated_at).toLocaleString('zh-CN', { hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(/\//g, '-')}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 兜底
  return (
    <div className="w-full bg-transparent flex flex-col shrink-0 h-full">
      <div 
        data-tauri-drag-region
        onPointerDown={(e) => { if (e.target === e.currentTarget) getCurrentWindow().startDragging(); }}
        onDoubleClick={(e) => { if (e.target === e.currentTarget) getCurrentWindow().toggleMaximize(); }}
        className="px-4 h-10 flex items-center justify-between shrink-0"
        style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        <span className="text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider"></span>
        {toggleButton}
      </div>
      <div className="flex-1 flex items-center justify-center p-4">
        <p className="text-[12px] text-[var(--color-muted)] text-center">选择一个仓库或技能查看详情</p>
      </div>
    </div>
  );
}
