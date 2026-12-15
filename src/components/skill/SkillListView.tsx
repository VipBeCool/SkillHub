import React, { useState, useTransition, useMemo, useEffect, useRef } from 'react';
import { GroupedRepo, Skill, SyncRecord, AgentConfig, CloningRepo } from '../../types';
import { Tooltip } from '../ui/Tooltip';
import { SyncedAgentsBadges } from './SyncedAgentsBadges';
import { isRepoItemStarred } from '../../utils/favoriteStore';
import {
  ChevronDown,
  ChevronRight,
  FileCode,
  Globe,
  Loader2,
  Package,
  RefreshCw,
  Sparkles,
  Star,
  X,
} from 'lucide-react';

const EMPTY_AGENTS: AgentConfig[] = [];
const INITIAL_LIST_SUB_SKILLS = 80;
const LIST_SUB_SKILLS_STEP = 120;

/** 一次性构建 skill_id -> AgentConfig[] 索引表，避免大列表逐行 O(N*M) 扫描 */
function buildSyncedAgentsMap(
  syncRecords: SyncRecord[],
  agents: AgentConfig[]
): Map<string, AgentConfig[]> {
  const map = new Map<string, AgentConfig[]>();
  if (syncRecords.length === 0 || agents.length === 0) return map;
  const agentById = new Map(agents.map((a) => [a.id, a]));
  for (const r of syncRecords) {
    const agent = agentById.get(r.agent_id);
    if (!agent) continue;
    let list = map.get(r.skill_id);
    if (!list) {
      list = [];
      map.set(r.skill_id, list);
    }
    if (!list.includes(agent)) {
      list.push(agent);
    }
  }
  return map;
}

interface RepoListRowProps {
  repo: GroupedRepo;
  syncRecords: SyncRecord[];
  agents: AgentConfig[];
  isSelected: boolean;
  isFavorite: boolean;
  isExpanded?: boolean;
  onToggleExpand?: (e: React.MouseEvent) => void;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: (e: React.MouseEvent) => void;
  onAuxClick?: (e: React.MouseEvent) => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onFavoriteToggle?: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onUpdateRepo?: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onGeneratePrompt?: (skill: Skill) => void;
}

/** 顶层技能包或独立单技能的紧凑单行列表项（类访达风格） */
const RepoListRow: React.FC<RepoListRowProps> = ({
  repo,
  syncRecords,
  agents,
  isSelected,
  isFavorite,
  isExpanded = false,
  onToggleExpand,
  onClick,
  onDoubleClick,
  onAuxClick,
  onContextMenu,
  onFavoriteToggle,
  onUpdateRepo,
  onGeneratePrompt,
}) => {
  const isSingle = repo.repo_type !== 'collection' && repo.skills.length === 1;
  const primarySkill = isSingle ? repo.skills[0] : undefined;
  const description = primarySkill?.description?.trim() || '';

  const repoSyncs = useMemo(
    () => syncRecords.filter(r => repo.skills.some(s => s.id === r.skill_id)),
    [syncRecords, repo.skills]
  );
  const syncedAgents = useMemo(
    () => agents.filter(a => repoSyncs.some(r => r.agent_id === a.id)),
    [agents, repoSyncs]
  );

  return (
    <div
      data-id={repo.id}
      data-type="repo"
      onClick={(e) => {
        e.stopPropagation();
        onClick(e);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onDoubleClick(e);
      }}
      onAuxClick={onAuxClick}
      onContextMenu={onContextMenu}
      className={`group relative flex items-center gap-2.5 h-9 px-2.5 rounded-lg transition-colors duration-100 cursor-pointer select-none ${
        isSelected
          ? 'bg-[var(--color-primary)]/[0.09] ring-1 ring-inset ring-[var(--color-primary)]/35'
          : 'hover:bg-black/[0.035]'
      } ${repo.is_missing && repo.source_type !== 'online' ? 'opacity-60 grayscale-[50%]' : ''}`}
    >
      {/* 技能包原地展开箭头 / 对齐占位 */}
      <div className="w-4 flex items-center justify-center shrink-0">
        {!isSingle && onToggleExpand ? (
          <button
            type="button"
            aria-label={isExpanded ? `收起 ${repo.name}` : `展开 ${repo.name}`}
            aria-expanded={isExpanded}
            onMouseDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand(e);
            }}
            className="w-4 h-4 flex items-center justify-center rounded text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors cursor-pointer"
          >
            {isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
          </button>
        ) : null}
      </div>

      {/* 类型小图标 */}
      <div
        className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 relative ${
          repo.source_type === 'online'
            ? 'bg-emerald-500/10 text-emerald-600'
            : repo.source_type === 'github'
              ? 'bg-[#0066FF]/10 text-[#0066FF]'
              : 'bg-[#86868B]/10 text-[#86868B]'
        }`}
      >
        {repo.source_type === 'online' ? (
          <Globe className="w-3.5 h-3.5" />
        ) : !isSingle ? (
          <Package className="w-3.5 h-3.5" />
        ) : (
          <FileCode className="w-3.5 h-3.5" />
        )}
        {repo.is_missing && repo.source_type !== 'online' && (
          <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 bg-red-500 rounded-full flex items-center justify-center text-white text-[7px] font-bold border border-white">
            !
          </span>
        )}
      </div>

      {/* 名称 + 星标指示 + 简短描述（或技能数量） */}
      <div className="min-w-0 flex-1 flex items-center gap-2.5">
        <Tooltip content={repo.name}>
          <span
            className={`text-[13px] font-medium text-[var(--foreground)] truncate cursor-default ${
              description ? 'shrink-0 max-w-[46%]' : 'min-w-0'
            }`}
          >
            {repo.name}
          </span>
        </Tooltip>

        {isFavorite && (
          <Star className="w-3 h-3 fill-amber-500 text-amber-500 shrink-0 -ml-1" aria-label="已星标" />
        )}

        {!isSingle ? (
          <span className="shrink-0 text-[11px] text-[var(--color-muted)] bg-black/[0.04] px-1.5 py-0.5 rounded leading-none">
            {repo.skills.length} 个技能
          </span>
        ) : description ? (
          <span className="hidden @[480px]:inline min-w-0 flex-1 text-[11.5px] text-[var(--color-muted)]/85 truncate">
            {description}
          </span>
        ) : null}
      </div>

      {/* 同步指示列 */}
      <div className="hidden @[560px]:flex items-center justify-center w-[80px] shrink-0">
        <SyncedAgentsBadges agents={syncedAgents} maxVisible={3} size="sm" />
      </div>

      {/* 来源 / 作者列（hover 行时淡出让位给右侧原地悬浮快捷操作条） */}
      <div className="hidden @[420px]:flex items-center justify-end gap-1.5 w-[132px] shrink-0 min-w-0 transition-opacity duration-100 group-hover:opacity-0">
        {repo.source_type === 'online' ? (
          <span className="text-[10.5px] text-emerald-600 bg-emerald-500/10 px-1.5 py-0.5 rounded leading-none">
            线上技能
          </span>
        ) : repo.author ? (
          <>
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                repo.source_type === 'github' ? 'bg-[#0066FF]' : 'bg-[#86868B]'
              }`}
            />
            <Tooltip content={`@${repo.author}`}>
              <span className="text-[11.5px] text-[var(--color-muted)] truncate cursor-default">
                @{repo.author}
              </span>
            </Tooltip>
          </>
        ) : (
          <span className="text-[11px] text-[var(--color-muted)]">
            {repo.source_type === 'github' ? 'GitHub' : '本地技能'}
          </span>
        )}
      </div>

      {/* 右侧原地悬浮快捷操作条 */}
      {(onFavoriteToggle || (isSingle && primarySkill && onGeneratePrompt) || (repo.source_type !== 'online' && onUpdateRepo)) && (
        <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto transition-opacity duration-100 @max-[420px]:bg-white/90 @max-[420px]:backdrop-blur-xs @max-[420px]:rounded-lg @max-[420px]:px-0.5 @max-[420px]:shadow-xs">
          {isSingle && primarySkill && onGeneratePrompt && (
            <Tooltip content="引用提示词">
              <button
                type="button"
                aria-label="引用提示词"
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onGeneratePrompt(primarySkill);
                }}
                className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/10 transition-colors active:scale-90 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}
          {repo.source_type !== 'online' && onUpdateRepo && (
            <Tooltip content={repo.source_type === 'github' ? '拉取更新' : '重新扫描目录'}>
              <button
                type="button"
                aria-label={repo.source_type === 'github' ? '拉取更新' : '重新扫描目录'}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onUpdateRepo(e, repo);
                }}
                className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors active:scale-90 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}
          {onFavoriteToggle && (
            <Tooltip content={isFavorite ? '取消星标' : '星标'}>
              <button
                type="button"
                aria-label={isFavorite ? '取消星标' : '星标'}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onFavoriteToggle(e, repo);
                }}
                className={`w-7 h-7 flex items-center justify-center rounded-md transition-[color,background-color,transform] duration-150 active:scale-90 cursor-pointer ${
                  isFavorite
                    ? 'text-amber-500 hover:bg-amber-50'
                    : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-amber-50'
                }`}
              >
                <Star className={`w-3 h-3 ${isFavorite ? 'fill-amber-500 text-amber-500' : ''}`} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
};

export interface SkillListRowProps {
  skill: Skill;
  syncRecords?: SyncRecord[];
  agents?: AgentConfig[];
  /** 父层预计算好的已同步 Agent 列表（避免大列表逐行 O(N) 过滤） */
  syncedAgents?: AgentConfig[];
  isSelected: boolean;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onFavoriteToggle?: (e: React.MouseEvent, skill: Skill) => void;
  onGeneratePrompt?: (skill: Skill) => void;
  parentRepoName?: string;
  isSubSkill?: boolean;
  /** 技能包原地展开时的层级缩进 */
  indented?: boolean;
}

/** 单个技能（独立或子技能）的紧凑单行列表项 */
const SkillListRowInner: React.FC<SkillListRowProps> = ({
  skill,
  syncRecords = [],
  agents = [],
  syncedAgents: syncedAgentsProp,
  isSelected,
  onClick,
  onDoubleClick,
  onContextMenu,
  onFavoriteToggle,
  onGeneratePrompt,
  parentRepoName,
  isSubSkill,
  indented = false,
}) => {
  // 仅在鼠标悬停当前行时按需挂载 Radix Tooltip 与悬浮操作条，避免数百行同时挂载数千个 Tooltip 节点造成卡顿
  const [isHovered, setIsHovered] = useState(false);

  const syncedAgents = useMemo(() => {
    if (syncedAgentsProp !== undefined) return syncedAgentsProp;
    if (syncRecords.length === 0 || agents.length === 0) return EMPTY_AGENTS;
    const matchedIds = new Set<string>();
    for (const r of syncRecords) {
      if (r.skill_id === skill.id) matchedIds.add(r.agent_id);
    }
    if (matchedIds.size === 0) return EMPTY_AGENTS;
    return agents.filter((a) => matchedIds.has(a.id));
  }, [syncedAgentsProp, syncRecords, agents, skill.id]);

  const isActualSubSkill =
    isSubSkill !== undefined
      ? isSubSkill
      : skill.skill_scope === 'packed' || skill.skill_scope === 'loose';
  const description = skill.description?.trim() || '';

  const nameSpan = (
    <span
      className={`text-[13px] font-medium text-[var(--foreground)] truncate cursor-default ${
        description ? 'shrink-0 max-w-[46%]' : 'min-w-0'
      }`}
    >
      {skill.name}
    </span>
  );

  const repoSpan = parentRepoName ? (
    <span className="text-[11px] text-[var(--color-muted)] truncate cursor-default">
      {parentRepoName}
    </span>
  ) : null;

  return (
    <div
      data-id={skill.id}
      data-type="skill"
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onClick={(e) => {
        e.stopPropagation();
        onClick(e);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onDoubleClick();
      }}
      onContextMenu={onContextMenu}
      className={`group relative flex items-center gap-2.5 h-9 px-2.5 rounded-lg transition-colors duration-100 cursor-pointer select-none ${
        indented ? 'pl-8' : ''
      } ${
        isSelected
          ? 'bg-[var(--color-primary)]/[0.09] ring-1 ring-inset ring-[var(--color-primary)]/35'
          : 'hover:bg-black/[0.035]'
      }`}
    >
      {/* 非缩进模式下保留展开位对齐 */}
      {!indented && <div className="w-4 shrink-0" />}

      {/* 技能小图标 */}
      <div
        className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
          skill.source_type === 'online'
            ? 'bg-emerald-500/10 text-emerald-600'
            : skill.source_type === 'github'
              ? 'bg-[#0066FF]/10 text-[#0066FF]'
              : 'bg-[#86868B]/10 text-[#86868B]'
        }`}
      >
        {skill.source_type === 'online' ? (
          <Globe className="w-3.5 h-3.5" />
        ) : (
          <FileCode className="w-3.5 h-3.5" />
        )}
      </div>

      {/* 名称 + 星标指示 + 描述 */}
      <div className="min-w-0 flex-1 flex items-center gap-2.5">
        {isHovered ? <Tooltip content={skill.name}>{nameSpan}</Tooltip> : nameSpan}

        {skill.is_favorite && (
          <Star className="w-3 h-3 fill-amber-500 text-amber-500 shrink-0 -ml-1" aria-label="已星标" />
        )}

        {description && (
          <span className="hidden @[480px]:inline min-w-0 flex-1 text-[11.5px] text-[var(--color-muted)]/85 truncate">
            {description}
          </span>
        )}
      </div>

      {/* 同步指示列 */}
      <div className="hidden @[560px]:flex items-center justify-center w-[80px] shrink-0">
        {syncedAgents.length > 0 && <SyncedAgentsBadges agents={syncedAgents} maxVisible={3} size="sm" />}
      </div>

      {/* 所属技能包 / 来源列（hover 行时淡出让位给右侧原地悬浮快捷操作条） */}
      <div className="hidden @[420px]:flex items-center justify-end gap-1.5 w-[132px] shrink-0 min-w-0 transition-opacity duration-100 group-hover:opacity-0">
        {skill.source_type === 'online' ? (
          <span className="text-[10.5px] text-emerald-600 bg-emerald-500/10 px-1.5 py-0.5 rounded leading-none">
            线上技能
          </span>
        ) : repoSpan ? (
          isHovered ? <Tooltip content={`所属技能包：${parentRepoName}`}>{repoSpan}</Tooltip> : repoSpan
        ) : isActualSubSkill ? (
          <span className="text-[10.5px] text-[var(--color-muted)] bg-black/[0.04] px-1.5 py-0.5 rounded leading-none">
            子技能
          </span>
        ) : (
          <span className="text-[11px] text-[var(--color-muted)]">
            {skill.source_type === 'github' ? 'GitHub' : '本地技能'}
          </span>
        )}
      </div>

      {/* 右侧原地悬浮快捷操作条（仅在 hover 当前行时按需渲染） */}
      {isHovered && (onFavoriteToggle || onGeneratePrompt) && (
        <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 @max-[420px]:bg-white/90 @max-[420px]:backdrop-blur-xs @max-[420px]:rounded-lg @max-[420px]:px-0.5 @max-[420px]:shadow-xs">
          {onGeneratePrompt && (
            <Tooltip content="引用提示词">
              <button
                type="button"
                aria-label="引用提示词"
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onGeneratePrompt(skill);
                }}
                className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/10 transition-colors active:scale-90 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
              </button>
            </Tooltip>
          )}
          {onFavoriteToggle && (
            <Tooltip content={skill.is_favorite ? '取消星标' : '星标'}>
              <button
                type="button"
                aria-label={skill.is_favorite ? '取消星标' : '星标'}
                onMouseDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onFavoriteToggle(e, skill);
                }}
                className={`w-7 h-7 flex items-center justify-center rounded-md transition-[color,background-color,transform] duration-150 active:scale-90 cursor-pointer ${
                  skill.is_favorite
                    ? 'text-amber-500 hover:bg-amber-50'
                    : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-amber-50'
                }`}
              >
                <Star className={`w-3 h-3 ${skill.is_favorite ? 'fill-amber-500 text-amber-500' : ''}`} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
};

export const SkillListRow = React.memo(SkillListRowInner);

interface SubSkillsListSectionProps {
  items: { skill: Skill; repo: GroupedRepo }[];
  renderLimit: number;
  selectedSkillIds: Set<string>;
  syncedAgentsBySkillId: Map<string, AgentConfig[]>;
  onSelectSkill: (skill: Skill, repo: GroupedRepo, e: React.MouseEvent) => void;
  onDoubleClickSkill: (skill: Skill, repo: GroupedRepo) => void;
  onContextMenuSkill: (e: React.MouseEvent, skill: Skill) => void;
  onFavoriteToggle: (e: React.MouseEvent, skill: Skill) => void;
  onGeneratePrompt?: (skill: Skill) => void;
}

/** 独立记忆化的子技能列表区：切换勾选框显隐时跳过整块数百行的同步重渲染 */
const SubSkillsListSection = React.memo(function SubSkillsListSection({
  items,
  renderLimit,
  selectedSkillIds,
  syncedAgentsBySkillId,
  onSelectSkill,
  onDoubleClickSkill,
  onContextMenuSkill,
  onFavoriteToggle,
  onGeneratePrompt,
}: SubSkillsListSectionProps) {
  const visibleItems = useMemo(() => items.slice(0, renderLimit), [items, renderLimit]);
  return (
    <>
      {visibleItems.map(({ skill, repo }) => (
        <SkillListRow
          key={skill.id}
          skill={skill}
          syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
          isSelected={selectedSkillIds.has(skill.id)}
          onClick={(e) => onSelectSkill(skill, repo, e)}
          onDoubleClick={() => onDoubleClickSkill(skill, repo)}
          onContextMenu={(e) => onContextMenuSkill(e, skill)}
          onFavoriteToggle={onFavoriteToggle}
          onGeneratePrompt={onGeneratePrompt}
          parentRepoName={repo.name}
          isSubSkill={true}
        />
      ))}
    </>
  );
});

/** 列表顶部固定列头栏（与数据行严格列对齐，右侧来源贴齐右边缘） */
const ListColumnHeader: React.FC<{ sourceLabel?: string }> = ({ sourceLabel = '来源' }) => (
  <div className="flex items-center gap-2.5 h-7 px-2.5 text-[11px] font-medium text-[var(--color-muted)] border-b border-black/[0.06] select-none shrink-0">
    <div className="w-4 shrink-0" />
    <div className="flex-1 min-w-0">技能</div>
    <div className="hidden @[560px]:block w-[80px] shrink-0 text-center">同步Agent</div>
    <div className="hidden @[420px]:block w-[132px] shrink-0 text-right">{sourceLabel}</div>
  </div>
);

export interface SkillListViewProps {
  repos: GroupedRepo[];
  cloningRepos: CloningRepo[];
  selectedRepoIds: Set<string>;
  selectedSkillIds: Set<string>;
  onSelectRepo: (repo: GroupedRepo, e: React.MouseEvent) => void;
  onSelectSkill: (skill: Skill, repo: GroupedRepo, e: React.MouseEvent) => void;
  onDoubleClickRepo: (repoId: string, e: React.MouseEvent) => void;
  onDoubleClickSkill: (skill: Skill, repo: GroupedRepo) => void;
  onAuxClickRepo?: (repo: GroupedRepo, e: React.MouseEvent) => void;
  onContextMenuRepo: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onContextMenuSkill: (e: React.MouseEvent, skill: Skill) => void;
  handleCancelClone: (e: React.MouseEvent, path: string) => void;
  onFavoriteToggle: (e: React.MouseEvent, skill: Skill) => void;
  onRepoFavoriteToggle?: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onUpdateRepo?: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onGeneratePrompt?: (skill: Skill) => void;
  repoFavoriteVersion?: number;
  syncRecords: SyncRecord[];
  agents: AgentConfig[];
  onInspectClone?: (repo: CloningRepo) => void;
  extraMatchedSubSkills?: { skill: Skill; repo: GroupedRepo }[];
}

/** 顶层技能库的类访达单行列表视图（保留技能包/技能分组，并支持技能包原地展开子技能） */
export function SkillListView({
  repos,
  cloningRepos,
  selectedRepoIds,
  selectedSkillIds,
  onSelectRepo,
  onSelectSkill,
  onDoubleClickRepo,
  onDoubleClickSkill,
  onAuxClickRepo,
  onContextMenuRepo,
  onContextMenuSkill,
  handleCancelClone,
  onFavoriteToggle,
  onRepoFavoriteToggle,
  onUpdateRepo,
  onGeneratePrompt,
  syncRecords,
  agents,
  onInspectClone,
  extraMatchedSubSkills,
}: SkillListViewProps) {
  const [showSubSkills, setShowSubSkills] = useState(() => {
    return localStorage.getItem('skillhub_show_sub_skills') === 'true';
  });
  const [renderedSubSkills, setRenderedSubSkills] = useState(showSubSkills);
  const [isPending, startTransition] = useTransition();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const unmountFrameRef = useRef<number | null>(null);
  const unmountTimerRef = useRef<number | null>(null);

  const [collectionsCollapsed, setCollectionsCollapsed] = useState(() => {
    return localStorage.getItem('skillhub_collections_collapsed') === 'true';
  });
  const [singlesCollapsed, setSinglesCollapsed] = useState(() => {
    return localStorage.getItem('skillhub_singles_collapsed') === 'true';
  });

  // 类访达树形展开：记录在列表视图中原地展开了哪些技能包
  const [expandedCollectionIds, setExpandedCollectionIds] = useState<Set<string>>(() => new Set());

  const collections = useMemo(() => repos.filter(r => r.repo_type === 'collection'), [repos]);
  const singles = useMemo(() => repos.filter(r => r.repo_type !== 'collection'), [repos]);
  const onlineSingles = useMemo(() => singles.filter(r => r.source_type === 'online'), [singles]);

  const allSubSkillItems = useMemo(() => {
    return collections.flatMap(repo => (repo.skills || []).map(skill => ({ skill, repo })));
  }, [collections]);

  const syncedAgentsBySkillId = useMemo(
    () => buildSyncedAgentsMap(syncRecords, agents),
    [syncRecords, agents]
  );

  // 按需滚动分批加载：首屏挂载 80 行填满多屏视口，接近底部时自动续载
  const [renderLimit, setRenderLimit] = useState(INITIAL_LIST_SUB_SKILLS);

  const clearPendingUnmount = () => {
    if (unmountFrameRef.current !== null) {
      cancelAnimationFrame(unmountFrameRef.current);
      unmountFrameRef.current = null;
    }
    if (unmountTimerRef.current !== null) {
      window.clearTimeout(unmountTimerRef.current);
      unmountTimerRef.current = null;
    }
  };

  useEffect(() => clearPendingUnmount, []);

  useEffect(() => {
    if (!showSubSkills || !renderedSubSkills || renderLimit >= allSubSkillItems.length) return;
    const sentinel = loadMoreRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRenderLimit((prev) => Math.min(allSubSkillItems.length, prev + LIST_SUB_SKILLS_STEP));
        }
      },
      { root, rootMargin: '600px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [showSubSkills, renderedSubSkills, renderLimit, allSubSkillItems.length]);

  const isTagMatchedMode = extraMatchedSubSkills !== undefined;
  const matchedSubSkills = extraMatchedSubSkills || [];
  const displayedSkillsCount =
    singles.length + (isTagMatchedMode ? matchedSubSkills.length : showSubSkills ? allSubSkillItems.length : 0);

  const handleToggleSubSkills = () => {
    const newValue = !showSubSkills;
    clearPendingUnmount();
    // 立即更新复选框与显隐状态，首帧 0 延迟响应
    setShowSubSkills(newValue);
    localStorage.setItem('skillhub_show_sub_skills', String(newValue));

    if (newValue) {
      setRenderLimit(INITIAL_LIST_SUB_SKILLS);
      if (!renderedSubSkills) {
        startTransition(() => {
          setRenderedSubSkills(true);
        });
      }
    } else {
      // 取消勾选时已通过 CSS hidden 在首帧瞬时收起，等本帧绘制完成后再卸载 DOM 节点
      unmountFrameRef.current = requestAnimationFrame(() => {
        unmountFrameRef.current = null;
        unmountTimerRef.current = window.setTimeout(() => {
          unmountTimerRef.current = null;
          setRenderedSubSkills(false);
          setRenderLimit(INITIAL_LIST_SUB_SKILLS);
        }, 0);
      });
    }
  };

  const toggleCollections = () => {
    const newValue = !collectionsCollapsed;
    setCollectionsCollapsed(newValue);
    localStorage.setItem('skillhub_collections_collapsed', String(newValue));
  };

  const toggleSingles = () => {
    const newValue = !singlesCollapsed;
    setSinglesCollapsed(newValue);
    localStorage.setItem('skillhub_singles_collapsed', String(newValue));
  };

  const toggleExpandCollection = (repoId: string) => {
    setExpandedCollectionIds(prev => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  };

  return (
    <div ref={scrollContainerRef} className="@container flex-1 flex flex-col px-6 pt-0 pb-20 overflow-y-auto hover-scroll">
      {/* 顶部列头栏 */}
      <div className="sticky top-0 bg-white/95 backdrop-blur-xs z-20 -mx-6 px-6">
        <ListColumnHeader />
      </div>

      {/* 正在拉取行 */}
      {cloningRepos.length > 0 && (
        <div className="mt-3 mb-3">
          <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--color-muted)] mb-1.5 px-1">
            <span>正在拉取</span>
            <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
            <span>({cloningRepos.length})</span>
          </div>
          <div className="space-y-0.5">
            {cloningRepos.map((repo) => (
              <div
                key={repo.path}
                onClick={(e) => {
                  e.stopPropagation();
                  onInspectClone?.(repo);
                }}
                className="flex items-center gap-2.5 h-9 px-2.5 rounded-lg bg-blue-50/50 border border-blue-500/15 cursor-pointer hover:bg-blue-50 transition-colors"
              >
                <div className="w-4 shrink-0" />
                <div className="w-6 h-6 rounded-md bg-[#0066FF]/10 text-[#0066FF] flex items-center justify-center shrink-0">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                </div>
                <span className="text-[13px] font-medium text-[var(--foreground)] truncate max-w-[40%]">
                  {repo.name}
                </span>
                <span className="text-[11.5px] text-blue-600/80 truncate flex-1">
                  {repo.progress?.message || '正在准备拉取...'}
                </span>
                {typeof repo.progress?.percent === 'number' && (
                  <span className="text-[11px] font-mono text-blue-600 shrink-0">
                    {repo.progress.percent}%
                  </span>
                )}
                <Tooltip content="取消拉取">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleCancelClone(e, repo.path);
                    }}
                    className="w-6 h-6 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-red-500 hover:bg-red-50 transition-colors shrink-0 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </Tooltip>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 技能包分组 */}
      {collections.length > 0 && (
        <div className="mt-2 mb-3 relative">
          <div className="flex items-center pt-1 pb-1">
            <div
              className="inline-flex items-center px-2 py-1 -ml-2 rounded-md cursor-pointer select-none group hover:bg-black/[0.04] transition-colors"
              onClick={toggleCollections}
            >
              <h2 className="text-[12px] font-medium text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors">
                技能包 ({collections.length})
              </h2>
              {collectionsCollapsed ? (
                <ChevronRight className="w-3.5 h-3.5 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              )}
            </div>
          </div>

          {!collectionsCollapsed && (
            <div className="space-y-0.5">
              {collections.map((repo) => {
                const isExpanded = expandedCollectionIds.has(repo.id);
                return (
                  <div key={repo.id}>
                    <RepoListRow
                      repo={repo}
                      syncRecords={syncRecords}
                      agents={agents}
                      isSelected={selectedRepoIds.has(repo.id)}
                      isFavorite={isRepoItemStarred(repo)}
                      isExpanded={isExpanded}
                      onToggleExpand={() => toggleExpandCollection(repo.id)}
                      onClick={(e) => onSelectRepo(repo, e)}
                      onDoubleClick={(e) => onDoubleClickRepo(repo.id, e)}
                      onAuxClick={onAuxClickRepo ? (e) => onAuxClickRepo(repo, e) : undefined}
                      onContextMenu={(e) => onContextMenuRepo(e, repo)}
                      onFavoriteToggle={onRepoFavoriteToggle}
                      onUpdateRepo={onUpdateRepo}
                    />
                    {/* 原地展开该技能包内的子技能列表 */}
                    {isExpanded && repo.skills.length > 0 && (
                      <div className="relative ml-4 pl-1 border-l border-black/[0.07] my-0.5 space-y-0.5">
                        {repo.skills.map((skill) => (
                          <SkillListRow
                            key={skill.id}
                            skill={skill}
                            syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
                            isSelected={selectedSkillIds.has(skill.id)}
                            onClick={(e) => onSelectSkill(skill, repo, e)}
                            onDoubleClick={() => onDoubleClickSkill(skill, repo)}
                            onContextMenu={(e) => onContextMenuSkill(e, skill)}
                            onFavoriteToggle={onFavoriteToggle}
                            onGeneratePrompt={onGeneratePrompt}
                            parentRepoName={repo.name}
                            isSubSkill={true}
                            indented={true}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 技能分组 */}
      {(singles.length > 0 || onlineSingles.length > 0 || matchedSubSkills.length > 0 || (collections.length > 0 && !isTagMatchedMode)) && (
        <div className="mt-1 relative">
          <div className="flex items-center pt-1 pb-1">
            <div
              className="inline-flex items-center px-2 py-1 -ml-2 rounded-md cursor-pointer select-none group hover:bg-black/[0.04] transition-colors"
              onClick={toggleSingles}
            >
              <h2 className="text-[12px] font-medium text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors">
                技能 ({displayedSkillsCount})
              </h2>
              {singlesCollapsed ? (
                <ChevronRight className="w-3.5 h-3.5 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              )}
            </div>

            <div className="flex-1" />

            {collections.length > 0 && !isTagMatchedMode && (
              <div className="flex items-center">
                {isPending && (
                  <div className="flex items-center text-[var(--color-primary)] mr-2 select-none">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  </div>
                )}
                <label className="flex items-center space-x-2 cursor-pointer group select-none">
                  <div className="relative flex items-center justify-center">
                    <input
                      type="checkbox"
                      checked={showSubSkills}
                      onChange={handleToggleSubSkills}
                      className="peer appearance-none w-4 h-4 border border-[var(--color-border)] rounded shadow-sm bg-white checked:bg-[var(--color-primary)] checked:border-[var(--color-primary)] transition-all"
                    />
                    <svg
                      className="absolute w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none transition-opacity"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="20 6 9 17 4 12"></polyline>
                    </svg>
                  </div>
                  <span className="text-[12px] font-medium text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors">
                    显示技能包中的技能
                  </span>
                </label>
              </div>
            )}
          </div>

          {!singlesCollapsed && (
            <div className="space-y-0.5 pb-4">
              {singles.map((repo) => (
                <RepoListRow
                  key={repo.id}
                  repo={repo}
                  syncRecords={syncRecords}
                  agents={agents}
                  isSelected={selectedRepoIds.has(repo.id)}
                  isFavorite={isRepoItemStarred(repo)}
                  onClick={(e) => onSelectRepo(repo, e)}
                  onDoubleClick={(e) => onDoubleClickRepo(repo.id, e)}
                  onAuxClick={onAuxClickRepo ? (e) => onAuxClickRepo(repo, e) : undefined}
                  onContextMenu={(e) => onContextMenuRepo(e, repo)}
                  onFavoriteToggle={
                    onRepoFavoriteToggle || ((e, r) => r.skills[0] && onFavoriteToggle(e, r.skills[0]))
                  }
                  onUpdateRepo={onUpdateRepo}
                  onGeneratePrompt={onGeneratePrompt}
                />
              ))}
              {isTagMatchedMode ? (
                matchedSubSkills.map(({ skill, repo }) => (
                  <SkillListRow
                    key={skill.id}
                    skill={skill}
                    syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
                    isSelected={selectedSkillIds.has(skill.id)}
                    onClick={(e) => onSelectSkill(skill, repo, e)}
                    onDoubleClick={() => onDoubleClickSkill(skill, repo)}
                    onContextMenu={(e) => onContextMenuSkill(e, skill)}
                    onFavoriteToggle={onFavoriteToggle}
                    onGeneratePrompt={onGeneratePrompt}
                    parentRepoName={repo.name}
                    isSubSkill={true}
                  />
                ))
              ) : renderedSubSkills ? (
                <div className={showSubSkills ? 'space-y-0.5' : 'hidden'}>
                  <SubSkillsListSection
                    items={allSubSkillItems}
                    renderLimit={renderLimit}
                    selectedSkillIds={selectedSkillIds}
                    syncedAgentsBySkillId={syncedAgentsBySkillId}
                    onSelectSkill={onSelectSkill}
                    onDoubleClickSkill={onDoubleClickSkill}
                    onContextMenuSkill={onContextMenuSkill}
                    onFavoriteToggle={onFavoriteToggle}
                    onGeneratePrompt={onGeneratePrompt}
                  />
                  {showSubSkills && renderLimit < allSubSkillItems.length && (
                    <div ref={loadMoreRef} className="h-1" aria-hidden="true" />
                  )}
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export interface SkillFlatListViewProps {
  items: { skill: Skill; isSubSkill: boolean; parentRepoName?: string }[];
  selectedSkillIds: Set<string>;
  isSkillInspectorActive: boolean;
  syncRecords: SyncRecord[];
  agents: AgentConfig[];
  onSelectSkill: (skill: Skill, e: React.MouseEvent) => void;
  onDoubleClickSkill: (skill: Skill) => void;
  onContextMenuSkill: (e: React.MouseEvent, skill: Skill) => void;
  onFavoriteToggle: (e: React.MouseEvent, skill: Skill) => void;
  onGeneratePrompt?: (skill: Skill) => void;
}

/** 技能包内部详情与「最近使用」页的单行列表视图 */
export function SkillFlatListView({
  items,
  selectedSkillIds,
  isSkillInspectorActive,
  syncRecords,
  agents,
  onSelectSkill,
  onDoubleClickSkill,
  onContextMenuSkill,
  onFavoriteToggle,
  onGeneratePrompt,
}: SkillFlatListViewProps) {
  const syncedAgentsBySkillId = useMemo(
    () => buildSyncedAgentsMap(syncRecords, agents),
    [syncRecords, agents]
  );

  return (
    <div className="@container flex-1 flex flex-col px-6 pt-0 pb-20 overflow-y-auto hover-scroll">
      <div className="sticky top-0 bg-white/95 backdrop-blur-xs z-20 -mx-6 px-6">
        <ListColumnHeader sourceLabel="所属 / 来源" />
      </div>
      <div className="space-y-0.5 pt-2">
        {items.map(({ skill, isSubSkill, parentRepoName }) => (
          <SkillListRow
            key={skill.id}
            skill={skill}
            syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
            isSelected={isSkillInspectorActive && selectedSkillIds.has(skill.id)}
            onClick={(e) => onSelectSkill(skill, e)}
            onDoubleClick={() => onDoubleClickSkill(skill)}
            onContextMenu={(e) => onContextMenuSkill(e, skill)}
            onFavoriteToggle={onFavoriteToggle}
            onGeneratePrompt={onGeneratePrompt}
            parentRepoName={parentRepoName}
            isSubSkill={isSubSkill}
          />
        ))}
      </div>
    </div>
  );
}
