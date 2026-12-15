import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';

export interface SidebarResizeHandleProps {
  /** 所属边栏方向：left 表示左侧边栏的右边界；right 表示右侧边栏的左边界 */
  side: 'left' | 'right';
  /** 当前边栏是否处于固定展开态（false 表示处于隐藏后的临时滑出态） */
  isPinned: boolean;
  /** 快捷键提示文字，如 "⌘\\" 或 "⌘/" */
  shortcut: string;
  /** 当前实际渲染宽度（px） */
  width: number;
  minWidth: number;
  maxWidth: number;
  onResizeStart?: () => void;
  onResize: (nextWidth: number) => void;
  onResizeEnd?: (finalWidth: number) => void;
  /** 点击分割线切换隐藏/展示（固定态点击隐藏；悬停滑出态点击锁定打开） */
  onClickToggle: () => void;
}

const DRAG_THRESHOLD_PX = 4;

/**
 * 参考 Notion 的交互式边栏分割线：
 * - 鼠标移入显示精致高亮线与深色悬浮双行提示（关闭/锁定打开 + 调整大小）；
 * - 按住拖动实时调整边栏宽度（通过 Pointer Capture 保证高速拖动不脱手）；
 * - 轻点（位移 < 4px）直接切换边栏隐藏或锁定打开。
 */
export const SidebarResizeHandle: React.FC<SidebarResizeHandleProps> = ({
  side,
  isPinned,
  shortcut,
  width,
  minWidth,
  maxWidth,
  onResizeStart,
  onResize,
  onResizeEnd,
  onClickToggle,
}) => {
  const handleRef = useRef<HTMLDivElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number; alignRight: boolean } | null>(null);

  const dragStateRef = useRef<{
    pointerId: number | null;
    startX: number;
    startWidth: number;
    latestWidth: number;
    didDrag: boolean;
  }>({
    pointerId: null,
    startX: 0,
    startWidth: width,
    latestWidth: width,
    didDrag: false,
  });

  // 卸载时兜底清理全局拖动光标状态
  useEffect(() => {
    return () => {
      document.body.classList.remove('sidebar-resizing');
    };
  }, []);

  const updateTooltipCoords = (clientY: number) => {
    const el = handleRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const clampedY = Math.max(56, Math.min(window.innerHeight - 68, clientY));
    if (side === 'left') {
      setTooltipPos({ x: rect.right + 8, y: clampedY, alignRight: false });
    } else {
      setTooltipPos({ x: window.innerWidth - rect.left + 8, y: clampedY, alignRight: true });
    }
  };

  const handlePointerEnter = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current.pointerId !== null) return;
    setIsHovered(true);
    updateTooltipCoords(e.clientY);
  };

  const handlePointerLeave = () => {
    if (dragStateRef.current.pointerId !== null) return;
    setIsHovered(false);
    setTooltipPos(null);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startWidth: width,
      latestWidth: width,
      didDrag: false,
    };

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 忽略极端情况下的捕获失败
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (state.pointerId !== e.pointerId) {
      if (isHovered) updateTooltipCoords(e.clientY);
      return;
    }

    const rawDelta = side === 'left' ? e.clientX - state.startX : state.startX - e.clientX;
    if (!state.didDrag && Math.abs(rawDelta) >= DRAG_THRESHOLD_PX) {
      state.didDrag = true;
      setIsDragging(true);
      setIsHovered(false);
      setTooltipPos(null);
      document.body.classList.add('sidebar-resizing');
      onResizeStart?.();
    }

    if (state.didDrag) {
      const clamped = Math.round(Math.max(minWidth, Math.min(maxWidth, state.startWidth + rawDelta)));
      state.latestWidth = clamped;
      onResize(clamped);
    }
  };

  const finishPointer = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const state = dragStateRef.current;
    if (state.pointerId !== e.pointerId) return;

    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const wasDrag = state.didDrag;
    const finalWidth = state.latestWidth;
    state.pointerId = null;
    state.didDrag = false;
    setIsDragging(false);
    document.body.classList.remove('sidebar-resizing');

    if (wasDrag) {
      onResizeEnd?.(finalWidth);
    } else if (!cancelled) {
      setIsHovered(false);
      setTooltipPos(null);
      onClickToggle();
    }
  };

  const showTooltip = isHovered && !isDragging && tooltipPos !== null;

  return (
    <>
      <div
        ref={handleRef}
        role="separator"
        aria-orientation="vertical"
        aria-label={side === 'left' ? '调整左侧边栏宽度或切换显示' : '调整右侧检查器宽度或切换显示'}
        aria-valuenow={Math.round(width)}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointer(e, false)}
        onPointerCancel={(e) => finishPointer(e, true)}
        className={`group/resizer absolute top-0 bottom-0 w-[9px] z-40 cursor-col-resize select-none flex items-center justify-center ${
          side === 'left' ? '-right-[4px]' : '-left-[4px]'
        }`}
      >
        <div
          className={`h-full transition-colors duration-150 ${
            isDragging
              ? 'w-[2px] bg-[var(--color-primary)]'
              : isHovered
                ? 'w-[2px] bg-[var(--color-primary)]/55'
                : 'w-[1px] bg-transparent'
          }`}
        />
      </div>

      {showTooltip &&
        tooltipPos &&
        createPortal(
          <div
            style={{
              position: 'fixed',
              top: tooltipPos.y,
              ...(tooltipPos.alignRight ? { right: tooltipPos.x } : { left: tooltipPos.x }),
              transform: 'translateY(-50%)',
              zIndex: 100001,
            }}
            className="pointer-events-none select-none rounded-lg bg-[#1F1F23]/95 text-white shadow-xl border border-white/10 px-2.5 py-1.5 text-[11.5px] leading-snug space-y-0.5 backdrop-blur-md animate-in fade-in duration-100"
          >
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-white">{isPinned ? '关闭' : '锁定打开'}</span>
              <span className="text-white/55 text-[11px]">点击或 {shortcut}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-white">调整大小</span>
              <span className="text-white/55 text-[11px]">拖动</span>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
