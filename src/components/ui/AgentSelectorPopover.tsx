import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Search, X, Check, Minus, Loader2, SlidersHorizontal } from 'lucide-react';
import { AgentConfig } from '../../types';
import { formatCompactSkillsPath } from '../../data/agentPresets';
import { AgentBrandIcon } from '../agent/AgentBrandIcon';

export interface AgentSelectorPopoverProps {
  isOpen: boolean;
  anchorEl: HTMLElement | null;
  agents: AgentConfig[];
  /** 标题上下文数量：单技能为 1，技能包为包内技能数 */
  totalSkills: number;
  /** 计算某个 Agent 当前已同步的技能数量 */
  getSyncedCount: (agentId: string) => number;
  /** 某个 Agent 当前是否正在同步/取消同步中 */
  isAgentBusy: (agentId: string) => boolean;
  /** 切换同步状态：shouldSync=true 表示同步全部未同步项，false 表示取消同步全部已同步项 */
  onToggleAgent: (agentId: string, shouldSync: boolean) => Promise<void> | void;
  onClose: () => void;
  onOpenAgentSettings?: () => void;
}

/**
 * 贴靠右侧检查器左侧弹出的多选 Agent 同步浮层（视觉风格与 TagSelectorPopover 对齐）：
 * 支持快速检索、全同步/部分同步三态复选框、真实品牌图标与直达设置入口。
 */
export const AgentSelectorPopover: React.FC<AgentSelectorPopoverProps> = ({
  isOpen,
  anchorEl,
  agents,
  totalSkills,
  getSyncedCount,
  isAgentBusy,
  onToggleAgent,
  onClose,
  onOpenAgentSettings,
}) => {
  const popoverRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [coords, setCoords] = useState<{ left: number; top: number; maxHeight: number }>({
    left: 0,
    top: 120,
    maxHeight: 420,
  });

  const showSearch = agents.length > 4;

  useEffect(() => {
    if (isOpen) {
      setQuery('');
      if (showSearch) {
        const timer = setTimeout(() => inputRef.current?.focus(), 30);
        return () => clearTimeout(timer);
      }
    }
  }, [isOpen, showSearch]);

  // 计算悬浮面板位置：优先贴靠检查器左侧弹出，防止超出视口边界
  const updatePosition = useCallback(() => {
    const popoverWidth = 276;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const margin = 12;
    const estimatedHeight = Math.min(420, viewportH - margin * 2);

    const inspectorFallbackEl = document.querySelector('.inspector-container');
    const inspectorW = inspectorFallbackEl ? inspectorFallbackEl.getBoundingClientRect().width : 256;
    let left = viewportW - inspectorW - popoverWidth - 10;
    let top = 120;

    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const inspectorEl = anchorEl.closest('.inspector-container');
      if (inspectorEl) {
        const insRect = inspectorEl.getBoundingClientRect();
        left = insRect.left - popoverWidth - 10;
        top = rect.top - 16;
      } else if (rect.left > popoverWidth + 24) {
        left = rect.left - popoverWidth - 10;
        top = rect.top;
      } else {
        left = rect.left;
        top = rect.bottom + 8;
      }
    }

    if (left < margin) left = margin;
    if (left + popoverWidth > viewportW - margin) {
      left = Math.max(margin, viewportW - popoverWidth - margin);
    }
    if (top + estimatedHeight > viewportH - margin) {
      top = Math.max(margin, viewportH - estimatedHeight - margin);
    }
    if (top < margin) top = margin;

    setCoords({ left, top, maxHeight: viewportH - top - margin });
  }, [anchorEl]);

  useEffect(() => {
    if (!isOpen) return;
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, updatePosition]);

  // 点击外部或按 Escape 关闭
  useEffect(() => {
    if (!isOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (popoverRef.current?.contains(target)) return;
      if (anchorEl?.contains(target)) return;
      onClose();
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKey, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKey, true);
    };
  }, [isOpen, anchorEl, onClose]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredAgents = useMemo(() => {
    if (!trimmedQuery) return agents;
    return agents.filter(agent => {
      const haystacks = [agent.display_name, agent.name, agent.skills_path]
        .filter(Boolean)
        .map(s => s!.toLowerCase());
      return haystacks.some(s => s.includes(trimmedQuery));
    });
  }, [agents, trimmedQuery]);

  const syncedAgentTotal = useMemo(
    () => agents.filter(a => getSyncedCount(a.id) > 0).length,
    [agents, getSyncedCount]
  );

  if (!isOpen) return null;

  return createPortal(
    <div
      ref={popoverRef}
      data-peek-keep-open="right"
      style={{
        left: coords.left,
        top: coords.top,
        maxHeight: Math.min(420, coords.maxHeight),
      }}
      className="fixed w-[276px] z-[90] bg-white/95 backdrop-blur-2xl border border-black/10 rounded-xl shadow-[0_20px_50px_rgba(0,0,0,0.16)] flex flex-col overflow-hidden animate-in fade-in zoom-in-95 duration-150"
      onClick={(e) => e.stopPropagation()}
    >
      {/* 头部标题或搜索栏 */}
      {showSearch ? (
        <div className="px-3 py-2.5 border-b border-black/[0.06] flex items-center gap-1.5 shrink-0">
          <Search className="w-3.5 h-3.5 text-[var(--color-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 AI Agent..."
            className="flex-1 min-w-0 text-[12.5px] bg-transparent outline-none text-[var(--foreground)] placeholder:text-[var(--color-muted)]/60"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              className="p-0.5 rounded-full text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      ) : (
        <div className="px-3 py-2 border-b border-black/[0.06] flex items-center justify-between shrink-0">
          <span className="text-[11.5px] font-medium text-[var(--color-muted)]">
            同步至 AI Agent
          </span>
          <span className="text-[11px] text-[var(--color-muted)]/80 tabular-nums">
            {totalSkills > 1 ? `${totalSkills} 个技能` : '点击切换同步'}
          </span>
        </div>
      )}

      {/* Agent 列表 */}
      <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5 max-h-[280px] custom-scrollbar">
        {filteredAgents.length === 0 ? (
          <div className="py-6 text-center text-[12px] text-[var(--color-muted)]">
            未找到匹配的 AI Agent
          </div>
        ) : (
          filteredAgents.map((agent) => {
            const syncedCount = getSyncedCount(agent.id);
            const allSynced = totalSkills > 0 && syncedCount >= totalSkills;
            const partialSynced = syncedCount > 0 && !allSynced;
            const isBusy = isAgentBusy(agent.id);
            const compactPath = formatCompactSkillsPath(agent.skills_path);

            return (
              <button
                key={agent.id}
                type="button"
                disabled={isBusy}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onToggleAgent(agent.id, !allSynced)}
                className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors cursor-pointer disabled:opacity-60 ${
                  allSynced
                    ? 'bg-[var(--color-primary)]/[0.06] hover:bg-[var(--color-primary)]/[0.10]'
                    : partialSynced
                      ? 'bg-amber-500/[0.06] hover:bg-amber-500/[0.11]'
                      : 'hover:bg-black/[0.045]'
                }`}
              >
                {/* 复选框指示器 */}
                <span
                  className={`w-4 h-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors ${
                    isBusy
                      ? 'border-black/15 bg-black/[0.03]'
                      : allSynced
                        ? 'bg-[var(--color-primary)] border-[var(--color-primary)] text-white'
                        : partialSynced
                          ? 'bg-amber-500 border-amber-500 text-white'
                          : 'border-black/20 bg-white'
                  }`}
                >
                  {isBusy ? (
                    <Loader2 className="w-2.5 h-2.5 animate-spin text-[var(--color-primary)]" />
                  ) : allSynced ? (
                    <Check className="w-2.5 h-2.5 stroke-[2.75]" />
                  ) : partialSynced ? (
                    <Minus className="w-2.5 h-2.5 stroke-[2.75]" />
                  ) : null}
                </span>

                {/* 真实品牌图标 */}
                <div className="w-6 h-6 rounded-md bg-white border border-black/[0.07] shadow-[0_1px_1.5px_rgba(0,0,0,0.03)] flex items-center justify-center shrink-0">
                  <AgentBrandIcon agent={agent} size={15} />
                </div>

                {/* 名称与路径 */}
                <div className="flex-1 min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--foreground)] truncate leading-tight">
                    {agent.display_name}
                  </div>
                  {compactPath && (
                    <div className="text-[10px] font-mono text-[var(--color-muted)]/75 truncate mt-0.5 leading-tight">
                      {compactPath}
                    </div>
                  )}
                </div>

                {/* 右侧状态标识 */}
                {totalSkills > 1 ? (
                  <span
                    className={`text-[10.5px] font-medium tabular-nums shrink-0 ${
                      allSynced
                        ? 'text-[var(--color-primary)]'
                        : partialSynced
                          ? 'text-amber-700'
                          : 'text-[var(--color-muted)]/70'
                    }`}
                  >
                    {syncedCount}/{totalSkills}
                  </span>
                ) : allSynced ? (
                  <span className="text-[10.5px] font-medium text-[var(--color-primary)] shrink-0">
                    已同步
                  </span>
                ) : null}
              </button>
            );
          })
        )}
      </div>

      {/* 底部状态与配置入口 */}
      <div className="px-3 py-2 border-t border-black/[0.06] bg-black/[0.015] flex items-center justify-between text-[11px] text-[var(--color-muted)] shrink-0">
        <span className="tabular-nums">
          已同步 {syncedAgentTotal} / {agents.length} 个 Agent
        </span>
        {onOpenAgentSettings && (
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenAgentSettings();
            }}
            className="inline-flex items-center gap-1 font-medium text-[var(--foreground)]/75 hover:text-[var(--color-primary)] transition-colors cursor-pointer"
          >
            <SlidersHorizontal className="w-3 h-3" />
            <span>管理 Agent</span>
          </button>
        )}
      </div>
    </div>,
    document.body
  );
};
