import React, { useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import {
  Check,
  Copy,
  MessageSquareQuote,
  RotateCcw,
  Star,
  Trash2,
} from 'lucide-react';
import { Prompt, PromptGroup } from '../../types';
import { showToast } from '../ui/Toast';
import { Tooltip } from '../ui/Tooltip';
import { parseTags } from '../../utils/tagStore';

/** 从提示词简介或正文提取单行预览文本 */
function extractPromptPreview(prompt: Prompt): string {
  const desc = prompt.description?.trim();
  if (desc) return desc;
  const raw = (prompt.content || '').trim();
  if (!raw) return '';
  // 去除常见行首 Markdown 符号并折叠空白，确保列表单行紧凑清晰
  const collapsed = raw
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*>]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > 120 ? collapsed.slice(0, 120) : collapsed;
}

/** 计算回收站中提示词距离自动清除的剩余天数（30 天保留期） */
function getTrashRemainingDays(deletedAt?: string | null): number {
  if (!deletedAt) return 0;
  const deletedTime = new Date(deletedAt).getTime();
  if (Number.isNaN(deletedTime)) return 0;
  const diffDays = Math.floor(Math.abs(Date.now() - deletedTime) / (1000 * 60 * 60 * 24));
  return Math.max(0, 30 - diffDays);
}

/** 列表顶部固定列头栏（与数据行严格对齐） */
const PromptListHeader: React.FC<{ isTrashMode?: boolean }> = ({ isTrashMode }) => (
  <div
    data-prompt-list-header="true"
    className="flex items-center gap-2.5 h-7 px-2.5 text-[11px] font-medium text-[var(--color-muted)] border-b border-black/[0.06] select-none shrink-0"
  >
    <div className="w-6 shrink-0" />
    <div className="flex-1 min-w-0">提示词</div>
    <div className="hidden @[520px]:block w-[148px] shrink-0 text-center">标签</div>
    <div className="hidden @[400px]:block w-[108px] shrink-0 text-right">
      {isTrashMode ? '剩余时间' : '分组'}
    </div>
  </div>
);

/**
 * 提示词标签紧凑预览组：
 * 行内最多展示 2 个标签并附带 +N 计数；鼠标整体移入后弹出浅色磨砂卡片，一次性展示所有标签。
 */
const PromptTagsBadges: React.FC<{ tags: string[] }> = ({ tags }) => {
  if (tags.length === 0) return null;

  const visibleTags = tags.slice(0, 2);
  const extraCount = tags.length - visibleTags.length;

  return (
    <TooltipPrimitive.Root delayDuration={200} disableHoverableContent={false}>
      <TooltipPrimitive.Trigger asChild>
        <div className="inline-flex items-center justify-center gap-1 max-w-full cursor-default">
          {visibleTags.map((tag) => (
            <span
              key={tag}
              className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--color-primary)]/8 text-[var(--color-primary)] font-medium truncate max-w-[54px]"
            >
              {tag}
            </span>
          ))}
          {extraCount > 0 && (
            <span className="text-[10px] text-[var(--color-muted)] shrink-0">
              +{extraCount}
            </span>
          )}
        </div>
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side="top"
          sideOffset={6}
          collisionPadding={10}
          style={{ zIndex: 100000 }}
          className="rounded-xl bg-white/95 backdrop-blur-xl border border-black/[0.08] shadow-lg px-3 py-2 min-w-[140px] max-w-[240px] select-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=closed]:zoom-out-95"
        >
          <div className="text-[10.5px] font-medium text-[var(--color-muted)] mb-1.5">
            共 {tags.length} 个标签
          </div>
          <div className="flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <span
                key={tag}
                className="text-[11px] px-2 py-0.5 rounded-md bg-[var(--color-primary)]/8 text-[var(--color-primary)] font-medium"
              >
                {tag}
              </span>
            ))}
          </div>
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
};

interface PromptListRowProps {
  prompt: Prompt;
  groupName?: string;
  selected: boolean;
  isTrashMode?: boolean;
  onSelect: (id: string, e: React.MouseEvent) => void;
  onClick: (e: React.MouseEvent, prompt: Prompt) => void;
  onDoubleClick: (prompt: Prompt) => void;
  onContextMenu: (e: React.MouseEvent, prompt: Prompt) => void;
  onFavoriteToggle: (id: string, newVal: boolean) => void;
  onCopy: (prompt: Prompt) => void;
  onRestore?: (prompt: Prompt) => void;
  onHardDelete?: (prompt: Prompt) => void;
}

/** 单个提示词的紧凑单行列表项（按需挂载 Tooltip，保障大列表滚动流畅） */
const PromptListRow = React.memo(function PromptListRow({
  prompt,
  groupName,
  selected,
  isTrashMode,
  onSelect,
  onClick,
  onDoubleClick,
  onContextMenu,
  onFavoriteToggle,
  onCopy,
  onRestore,
  onHardDelete,
}: PromptListRowProps) {
  const [isHovered, setIsHovered] = useState(false);
  const [copied, setCopied] = useState(false);

  const preview = useMemo(() => extractPromptPreview(prompt), [prompt]);
  const tags = useMemo(() => parseTags(prompt.tags), [prompt.tags]);
  const remainingDays = isTrashMode ? getTrashRemainingDays(prompt.deleted_at) : 0;

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(prompt.content);
    await invoke('increment_prompt_use_count', { id: prompt.id }).catch(() => {});
    onCopy(prompt);
    setCopied(true);
    showToast('已复制到剪贴板', 'success');
    setTimeout(() => setCopied(false), 2000);
  };

  const handleFavorite = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const prevVal = prompt.is_favorite;
    const nextVal = !prevVal;
    onFavoriteToggle(prompt.id, nextVal);
    try {
      const actualVal = await invoke<boolean>('toggle_prompt_favorite', { id: prompt.id });
      if (actualVal !== nextVal) {
        onFavoriteToggle(prompt.id, actualVal);
      }
    } catch {
      onFavoriteToggle(prompt.id, prevVal);
      showToast('操作失败', 'error');
    }
  };

  const titleEl = (
    <span
      className={`text-[13px] font-medium text-[var(--foreground)] truncate cursor-default ${
        preview ? 'shrink-0 max-w-[46%]' : 'min-w-0'
      }`}
    >
      {prompt.title}
    </span>
  );

  return (
    <div
      data-prompt-id={prompt.id}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onMouseDown={(e) => onSelect(prompt.id, e)}
      onClick={(e) => {
        e.stopPropagation();
        onClick(e, prompt);
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
        onDoubleClick(prompt);
      }}
      onContextMenu={(e) => onContextMenu(e, prompt)}
      className={`prompt-list-row group relative flex items-center gap-2.5 h-9 px-2.5 rounded-lg transition-colors duration-100 cursor-pointer select-none ${
        selected
          ? 'bg-[var(--color-primary)]/[0.09] ring-1 ring-inset ring-[var(--color-primary)]/35'
          : 'hover:bg-black/[0.035]'
      }`}
    >
      {/* 类型图标 */}
      <div
        className={`w-6 h-6 rounded-md flex items-center justify-center shrink-0 ${
          isTrashMode
            ? 'bg-black/[0.05] text-[var(--color-muted)]'
            : 'bg-[#0066FF]/10 text-[#0066FF]'
        }`}
      >
        <MessageSquareQuote className="w-3.5 h-3.5" />
      </div>

      {/* 主列：标题 + 星标 + 单行摘要 */}
      <div className="min-w-0 flex-1 flex items-center gap-2.5">
        {isHovered ? <Tooltip content={prompt.title}>{titleEl}</Tooltip> : titleEl}

        {!isTrashMode && prompt.is_favorite && (
          <Star
            className="w-3 h-3 fill-amber-500 text-amber-500 shrink-0 -ml-1"
            aria-label="已星标"
          />
        )}

        {preview && (
          <span className="hidden @[480px]:inline min-w-0 flex-1 text-[11.5px] text-[var(--color-muted)]/85 truncate">
            {preview}
          </span>
        )}
      </div>

      {/* 标签列（居中展示 + 整体悬浮卡片预览全部标签） */}
      <div className="hidden @[520px]:flex items-center justify-center w-[148px] shrink-0 min-w-0">
        <PromptTagsBadges tags={tags} />
      </div>

      {/* 右列：分组 / 回收站剩余天数（hover 时淡出让位给右侧原地悬浮操作条） */}
      <div className="hidden @[400px]:flex items-center justify-end w-[108px] shrink-0 min-w-0 transition-opacity duration-100 group-hover:opacity-0">
        {isTrashMode ? (
          <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-red-50 text-red-500 font-medium border border-red-100">
            {remainingDays}天后清除
          </span>
        ) : groupName ? (
          <span className="text-[11px] text-[var(--color-muted)] truncate">{groupName}</span>
        ) : (
          <span className="text-[11px] text-[var(--color-muted)]/55">未分组</span>
        )}
      </div>

      {/* 右侧原地悬浮快捷操作条 */}
      {(isHovered || copied) && (
        <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 @max-[400px]:bg-white/90 @max-[400px]:backdrop-blur-xs @max-[400px]:rounded-lg @max-[400px]:px-0.5 @max-[400px]:shadow-xs">
          {isTrashMode ? (
            <>
              <Tooltip content="恢复">
                <button
                  type="button"
                  aria-label="恢复"
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRestore?.(prompt);
                  }}
                  className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-green-600 hover:bg-green-50 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              </Tooltip>
              <Tooltip content="彻底删除">
                <button
                  type="button"
                  aria-label="彻底删除"
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onHardDelete?.(prompt);
                  }}
                  className="w-7 h-7 flex items-center justify-center rounded-md text-[var(--color-muted)] hover:text-red-500 hover:bg-red-50 transition-colors cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </Tooltip>
            </>
          ) : (
            <>
              <Tooltip content="复制内容">
                <button
                  type="button"
                  aria-label="复制内容"
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={handleCopy}
                  className={`w-7 h-7 flex items-center justify-center rounded-md transition-[color,background-color,transform] duration-150 active:scale-90 cursor-pointer ${
                    copied
                      ? 'text-green-500'
                      : 'text-[var(--color-muted)] hover:text-[var(--color-primary)] hover:bg-[var(--color-primary)]/10'
                  }`}
                >
                  {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                </button>
              </Tooltip>
              <Tooltip content={prompt.is_favorite ? '取消星标' : '星标'}>
                <button
                  type="button"
                  aria-label={prompt.is_favorite ? '取消星标' : '星标'}
                  onMouseDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onClick={handleFavorite}
                  className={`w-7 h-7 flex items-center justify-center rounded-md transition-[color,background-color,transform] duration-150 active:scale-90 cursor-pointer ${
                    prompt.is_favorite
                      ? 'text-amber-500 hover:bg-amber-50'
                      : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-amber-50'
                  }`}
                >
                  <Star
                    className={`w-3 h-3 ${prompt.is_favorite ? 'fill-amber-500 text-amber-500' : ''}`}
                  />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      )}
    </div>
  );
});

export interface PromptListViewProps {
  prompts: Prompt[];
  groups: PromptGroup[];
  selectedIds: Set<string>;
  isTrashMode?: boolean;
  onSelect: (id: string, e: React.MouseEvent) => void;
  onClick: (e: React.MouseEvent, prompt: Prompt) => void;
  onDoubleClick: (prompt: Prompt) => void;
  onContextMenu: (e: React.MouseEvent, prompt: Prompt) => void;
  onFavoriteToggle: (id: string, newVal: boolean) => void;
  onCopy: (prompt: Prompt) => void;
  onRestore?: (prompt: Prompt) => void;
  onHardDelete?: (prompt: Prompt) => void;
  onEmptyPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
  onEmptyContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

/** 提示词单行列表视图（对齐技能列表视图的视觉规范与交互） */
export function PromptListView({
  prompts,
  groups,
  selectedIds,
  isTrashMode,
  onSelect,
  onClick,
  onDoubleClick,
  onContextMenu,
  onFavoriteToggle,
  onCopy,
  onRestore,
  onHardDelete,
  onEmptyPointerDown,
  onEmptyContextMenu,
}: PromptListViewProps) {
  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of groups) {
      map.set(g.id, g.name);
    }
    return map;
  }, [groups]);

  const isBlankAreaTarget = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return true;
    return !target.closest('[data-prompt-id]') && !target.closest('[data-prompt-list-header]');
  };

  return (
    <div
      className="@container prompt-list flex-1 flex flex-col px-6 pt-0 pb-20"
      onPointerDown={(e) => {
        if (isBlankAreaTarget(e.target)) {
          onEmptyPointerDown?.(e);
        }
      }}
      onContextMenu={(e) => {
        if (isBlankAreaTarget(e.target)) {
          onEmptyContextMenu?.(e);
        }
      }}
    >
      <div className="sticky top-0 bg-white/95 backdrop-blur-xs z-20 -mx-6 px-6">
        <PromptListHeader isTrashMode={isTrashMode} />
      </div>

      <div
        className="space-y-0.5 pt-2 flex-1"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            onEmptyPointerDown?.(e);
          }
        }}
        onContextMenu={(e) => {
          if (e.target === e.currentTarget) {
            onEmptyContextMenu?.(e);
          }
        }}
      >
        {prompts.map((prompt) => (
          <PromptListRow
            key={prompt.id}
            prompt={prompt}
            groupName={prompt.group_id ? groupNameMap.get(prompt.group_id) : undefined}
            selected={selectedIds.has(prompt.id)}
            isTrashMode={isTrashMode}
            onSelect={onSelect}
            onClick={onClick}
            onDoubleClick={onDoubleClick}
            onContextMenu={onContextMenu}
            onFavoriteToggle={onFavoriteToggle}
            onCopy={onCopy}
            onRestore={onRestore}
            onHardDelete={onHardDelete}
          />
        ))}
      </div>
    </div>
  );
}
