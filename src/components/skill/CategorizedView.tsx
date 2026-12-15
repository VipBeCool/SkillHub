import React, { useState, useTransition, useMemo, useEffect, useRef } from 'react';
import { GroupedRepo, Skill, SyncRecord, AgentConfig, CloningRepo } from '../../types';
import { RepoCard } from './RepoCard';
import { SkillCard } from './SkillCard';
import { CloningCard } from './CloningCard';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { isRepoItemStarred } from '../../utils/favoriteStore';

const EMPTY_AGENTS: AgentConfig[] = [];
const INITIAL_GRID_SUB_SKILLS = 60;
const GRID_SUB_SKILLS_STEP = 100;

interface SubSkillsGridSectionProps {
  items: { skill: Skill; repo: GroupedRepo }[];
  renderLimit: number;
  selectedSkillIds: Set<string>;
  syncedAgentsBySkillId: Map<string, AgentConfig[]>;
  onSelectSkill: (skill: Skill, repo: GroupedRepo, e: React.MouseEvent) => void;
  onDoubleClickSkill: (skill: Skill, repo: GroupedRepo) => void;
  onContextMenuSkill: (e: React.MouseEvent, skill: Skill) => void;
  onFavoriteToggle: (e: React.MouseEvent, skill: Skill) => void;
}

/** 独立记忆化的子技能网格片段：切换勾选框显隐时跳过整块数百张卡片的同步重渲染 */
const SubSkillsGridSection = React.memo(function SubSkillsGridSection({
  items,
  renderLimit,
  selectedSkillIds,
  syncedAgentsBySkillId,
  onSelectSkill,
  onDoubleClickSkill,
  onContextMenuSkill,
  onFavoriteToggle,
}: SubSkillsGridSectionProps) {
  const visibleItems = useMemo(() => items.slice(0, renderLimit), [items, renderLimit]);
  return (
    <>
      {visibleItems.map(({ skill, repo }) => (
        <SkillCard
          key={skill.id}
          skill={skill}
          isSelected={selectedSkillIds.has(skill.id)}
          onClick={(e) => onSelectSkill(skill, repo, e)}
          onDoubleClick={() => onDoubleClickSkill(skill, repo)}
          onContextMenu={(e) => onContextMenuSkill(e, skill)}
          parentRepoName={repo.name}
          isSubSkill={true}
          syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
          onFavoriteToggle={onFavoriteToggle}
        />
      ))}
    </>
  );
});

interface CategorizedViewProps {
  repos: GroupedRepo[];
  cloningRepos: CloningRepo[];
  selectedRepoIds: Set<string>;
  selectedSkillIds: Set<string>;
  onSelectRepo: (repo: GroupedRepo, e: React.MouseEvent) => void;
  onSelectSkill: (skill: Skill, repo: GroupedRepo, e: React.MouseEvent) => void;
  onDoubleClickRepo: (repoId: string) => void;
  onDoubleClickSkill: (skill: Skill, repo: GroupedRepo) => void;
  onContextMenuRepo: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onContextMenuSkill: (e: React.MouseEvent, skill: Skill) => void;
  handleCancelClone: (e: React.MouseEvent, path: string) => void;
  onFavoriteToggle: (e: React.MouseEvent, skill: Skill) => void;
  /** 技能包或独立单技能仓库的统一星标切换回调 */
  onRepoFavoriteToggle?: (e: React.MouseEvent, repo: GroupedRepo) => void;
  /** 技能包星标版本戳，用于驱动父组件变更后同步重渲染 */
  repoFavoriteVersion?: number;
  syncRecords: SyncRecord[];
  agents: AgentConfig[];
  onUpdateRepo: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onDeleteRepo: (e: React.MouseEvent, repo: GroupedRepo) => void;
  onInspectClone?: (repo: CloningRepo) => void;
  /** 标签或星标筛选模式下额外命中的包内子技能，直接展示在「技能」分组下 */
  extraMatchedSubSkills?: { skill: Skill; repo: GroupedRepo }[];
}

export function CategorizedView({
  repos,
  cloningRepos,
  selectedRepoIds,
  selectedSkillIds,
  onSelectRepo,
  onSelectSkill,
  onDoubleClickRepo,
  onDoubleClickSkill,
  onContextMenuRepo,
  onContextMenuSkill,
  handleCancelClone,
  onFavoriteToggle,
  onRepoFavoriteToggle,
  syncRecords,
  agents,
  onUpdateRepo,
  onDeleteRepo,
  onInspectClone,
  extraMatchedSubSkills,
}: CategorizedViewProps) {
  // 1. 立即响应的勾选状态（保证勾选框 0 延迟响应，视觉极其跟手）
  const [showSubSkills, setShowSubSkills] = useState(() => {
    return localStorage.getItem('skillhub_show_sub_skills') === 'true';
  });

  // 2. 实际用于子技能网格挂载的状态（勾选时异步挂载，取消勾选时先首帧隐藏再延后卸载）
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

  const collections = useMemo(() => repos.filter(r => r.repo_type === 'collection'), [repos]);
  const singles = useMemo(() => repos.filter(r => r.repo_type !== 'collection'), [repos]);

  // 将线上收藏统一归为"技能"
  const onlineSingles = useMemo(() => singles.filter(r => r.source_type === 'online'), [singles]);

  // 缓存展平的所有子技能列表，避免重复 flatMap 计算
  const allSubSkillItems = useMemo(() => {
    return collections.flatMap(repo => (repo.skills || []).map(skill => ({ skill, repo })));
  }, [collections]);

  // 一次性预计算每个技能的已同步 Agent，避免大列表逐项 O(N*M) 过滤
  const syncedAgentsBySkillId = useMemo(() => {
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
  }, [syncRecords, agents]);

  // 3. 按需滚动分批加载（首屏挂载 60 张卡片，接近底部自动续载，避免一次性挂载数百张卡片造成主线程负担）
  const [renderLimit, setRenderLimit] = useState(INITIAL_GRID_SUB_SKILLS);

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
          setRenderLimit((prev) => Math.min(allSubSkillItems.length, prev + GRID_SUB_SKILLS_STEP));
        }
      },
      { root, rootMargin: '600px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [showSubSkills, renderedSubSkills, renderLimit, allSubSkillItems.length]);

  // 统计当前实际展示的技能总数（单技能 + 展开的组合包子技能 / 或标签筛选命中的子技能）
  const isTagMatchedMode = extraMatchedSubSkills !== undefined;
  const matchedSubSkills = extraMatchedSubSkills || [];
  const subSkillsCount = allSubSkillItems.length;
  const displayedSkillsCount = singles.length + (isTagMatchedMode ? matchedSubSkills.length : (showSubSkills ? subSkillsCount : 0));

  const handleToggleSubSkills = () => {
    const newValue = !showSubSkills;
    clearPendingUnmount();
    // 立即更新复选框与显隐状态，首帧 0 延迟响应
    setShowSubSkills(newValue);
    localStorage.setItem('skillhub_show_sub_skills', String(newValue));

    if (newValue) {
      setRenderLimit(INITIAL_GRID_SUB_SKILLS);
      if (!renderedSubSkills) {
        startTransition(() => {
          setRenderedSubSkills(true);
        });
      }
    } else {
      // 取消勾选时已通过 CSS hidden 在首帧瞬时隐藏，等本帧绘制完成后再卸载 DOM 节点
      unmountFrameRef.current = requestAnimationFrame(() => {
        unmountFrameRef.current = null;
        unmountTimerRef.current = window.setTimeout(() => {
          unmountTimerRef.current = null;
          setRenderedSubSkills(false);
          setRenderLimit(INITIAL_GRID_SUB_SKILLS);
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

  return (
    <div
      ref={scrollContainerRef}
      className="flex-1 flex flex-col px-6 pt-0 pb-20 overflow-y-auto hover-scroll"
    >
      {/* 正在拉取分组（独立展示，拉取中无需分类，完成后自动归类） */}
      {cloningRepos.length > 0 && (
        <div className="mb-5 relative">
          <div className="flex items-center sticky top-0 bg-white z-10 pt-3 pb-2 -mx-6 px-6">
            <h2 className="text-[12px] font-medium text-[var(--color-muted)] flex items-center gap-1.5">
              <span>正在拉取</span>
              <span className="w-1.5 h-1.5 rounded-full bg-blue-500 animate-pulse" />
              <span>({cloningRepos.length})</span>
            </h2>
          </div>
          <div className="grid gap-3 content-start" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
            {cloningRepos.map((repo) => (
              <CloningCard
                key={repo.path}
                name={repo.name}
                path={repo.path}
                repo={repo}
                onCancel={(e) => handleCancelClone(e, repo.path)}
                onInspect={onInspectClone}
              />
            ))}
          </div>
        </div>
      )}

      {/* 技能包分组 */}
      {collections.length > 0 && (
        <div className="mb-4 relative">
          <div className={`flex items-center sticky top-0 bg-white z-10 pt-2 pb-1.5 -mx-6 px-6 ${collectionsCollapsed ? 'mb-0' : 'mb-3'}`}>
            <div
              className="inline-flex items-center px-2.5 py-1.5 -ml-2.5 rounded-lg cursor-pointer select-none group hover:bg-black/[0.04] active:bg-black/[0.06] transition-colors"
              onClick={toggleCollections}
            >
              <h2 className="text-[12px] font-medium text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors">
                技能包 ({collections.length})
              </h2>
              {collectionsCollapsed ? (
                <ChevronRight className="w-4 h-4 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              ) : (
                <ChevronDown className="w-4 h-4 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              )}
            </div>

            <div className="flex-1" />
          </div>

          {!collectionsCollapsed && (
            <div className="grid gap-3 content-start mb-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
              {collections.map((repo) => (
                <RepoCard
                  key={repo.id}
                  repo={repo}
                  isSelected={selectedRepoIds.has(repo.id)}
                  isFavorite={isRepoItemStarred(repo)}
                  onClick={(e) => onSelectRepo(repo, e)}
                  onDoubleClick={() => onDoubleClickRepo(repo.id)}
                  onContextMenu={(e) => onContextMenuRepo(e, repo)}
                  syncRecords={syncRecords}
                  agents={agents}
                  onUpdateRepo={onUpdateRepo}
                  onDeleteRepo={onDeleteRepo}
                  onFavoriteToggle={onRepoFavoriteToggle}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* 技能分组：普通模式下有单技能/包时展示，筛选/星标模式下仅在存在命中的技能时展示 */}
      {(singles.length > 0 || onlineSingles.length > 0 || matchedSubSkills.length > 0 || (collections.length > 0 && !isTagMatchedMode)) && (
        <div className="relative">
          <div className={`flex items-center sticky top-0 bg-white z-10 pt-1.5 pb-1.5 -mx-6 px-6 ${singlesCollapsed ? 'mb-0' : 'mb-3'}`}>
            <div
              className="inline-flex items-center px-2.5 py-1.5 -ml-2.5 rounded-lg cursor-pointer select-none group hover:bg-black/[0.04] active:bg-black/[0.06] transition-colors"
              onClick={toggleSingles}
            >
              <h2 className="text-[12px] font-medium text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors">
                技能 ({displayedSkillsCount})
              </h2>
              {singlesCollapsed ? (
                <ChevronRight className="w-4 h-4 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
              ) : (
                <ChevronDown className="w-4 h-4 ml-1 text-[var(--color-muted)] group-hover:text-[var(--foreground)] transition-colors" />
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
                    <svg className="absolute w-3 h-3 text-white opacity-0 peer-checked:opacity-100 pointer-events-none transition-opacity" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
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
            <div className="grid gap-3 content-start pb-6" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
              {singles.map((repo) => (
                <RepoCard
                  key={repo.id}
                  repo={repo}
                  isSelected={selectedRepoIds.has(repo.id)}
                  isFavorite={isRepoItemStarred(repo)}
                  onClick={(e) => onSelectRepo(repo, e)}
                  onDoubleClick={() => onDoubleClickRepo(repo.id)}
                  onContextMenu={(e) => onContextMenuRepo(e, repo)}
                  syncRecords={syncRecords}
                  agents={agents}
                  onUpdateRepo={onUpdateRepo}
                  onDeleteRepo={onDeleteRepo}
                  onFavoriteToggle={onRepoFavoriteToggle || ((e, r) => r.skills[0] && onFavoriteToggle(e, r.skills[0]))}
                />
              ))}
              {isTagMatchedMode ? (
                matchedSubSkills.map(({ skill, repo }) => (
                  <SkillCard
                    key={skill.id}
                    skill={skill}
                    isSelected={selectedSkillIds.has(skill.id)}
                    onClick={(e) => onSelectSkill(skill, repo, e)}
                    onDoubleClick={() => onDoubleClickSkill(skill, repo)}
                    onContextMenu={(e) => onContextMenuSkill(e, skill)}
                    parentRepoName={repo.name}
                    isSubSkill={true}
                    syncedAgents={syncedAgentsBySkillId.get(skill.id) ?? EMPTY_AGENTS}
                    onFavoriteToggle={onFavoriteToggle}
                  />
                ))
              ) : renderedSubSkills ? (
                <div className={showSubSkills ? 'contents' : 'hidden'}>
                  <SubSkillsGridSection
                    items={allSubSkillItems}
                    renderLimit={renderLimit}
                    selectedSkillIds={selectedSkillIds}
                    syncedAgentsBySkillId={syncedAgentsBySkillId}
                    onSelectSkill={onSelectSkill}
                    onDoubleClickSkill={onDoubleClickSkill}
                    onContextMenuSkill={onContextMenuSkill}
                    onFavoriteToggle={onFavoriteToggle}
                  />
                  {showSubSkills && renderLimit < allSubSkillItems.length && (
                    <div ref={loadMoreRef} className="col-span-full h-1" aria-hidden="true" />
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
