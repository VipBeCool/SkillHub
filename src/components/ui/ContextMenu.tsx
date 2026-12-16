import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';

const VIEWPORT_MARGIN = 8;
// 二级菜单向主菜单边缘内缩微重叠的像素值，营造 macOS 原生关联感且不遮挡右侧箭头
const SUBMENU_OVERLAP = 4;
const SUBMENU_MAX_HEIGHT = 320;
const SUBMENU_CLOSE_DELAY_MS = 140;

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  /** 右侧尾部自定义元素（例如勾选状态图标） */
  trailing?: React.ReactNode;
  /** 为 true 时图标保持原色不透明度，不叠加 opacity-70 */
  iconFullOpacity?: boolean;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  separator?: boolean;
  children?: ContextMenuItem[];
  onClick?: () => void;
}

interface ContextMenuProps {
  items: ContextMenuItem[];
  position: { x: number; y: number } | null;
  onClose: () => void;
}

interface SubMenuLayout {
  left: number;
  top: number;
}

/** 过滤首尾及连续多余的分割线，供主菜单与子菜单共用 */
function cleanMenuSeparators(list: ContextMenuItem[]): ContextMenuItem[] {
  const result: ContextMenuItem[] = [];
  for (const item of list) {
    if (item.separator) {
      if (result.length === 0 || result[result.length - 1].separator) continue;
    }
    result.push(item);
  }
  while (result.length > 0 && result[result.length - 1].separator) {
    result.pop();
  }
  return result;
}

export function ContextMenu({ items, position, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const closeTimerRef = useRef<number | null>(null);

  const [subMenuId, setSubMenuId] = useState<string | null>(null);
  const [adjustedPos, setAdjustedPos] = useState<{ x: number; y: number } | null>(null);
  const [subMenuLayout, setSubMenuLayout] = useState<SubMenuLayout | null>(null);

  const cleanedItems = useMemo(() => cleanMenuSeparators(items), [items]);
  const activeSubMenuItem = useMemo(
    () => cleanedItems.find((item) => item.id === subMenuId && item.children && item.children.length > 0) || null,
    [cleanedItems, subMenuId]
  );

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleCloseSubMenu = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setSubMenuId(null);
      setSubMenuLayout(null);
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  // 组件卸载时清理延迟关闭定时器
  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // 菜单关闭或位置切换（如直接右键另一项）时，重置子菜单状态与临时布局
  useLayoutEffect(() => {
    clearCloseTimer();
    setSubMenuId(null);
    setSubMenuLayout(null);
    if (!position) {
      setAdjustedPos(null);
    }
  }, [position, clearCloseTimer]);

  // 在绘制前同步计算主菜单视口安全位置，避免首帧闪烁与越界
  useLayoutEffect(() => {
    if (!position || !menuRef.current) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 使用 offsetWidth/offsetHeight 避免受入场缩放动画影响
    const width = menuRef.current.offsetWidth;
    const height = menuRef.current.offsetHeight;
    const maxX = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
    const maxY = Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
    setAdjustedPos({
      x: Math.min(Math.max(VIEWPORT_MARGIN, position.x), maxX),
      y: Math.min(Math.max(VIEWPORT_MARGIN, position.y), maxY),
    });
  }, [position, cleanedItems.length]);

  // 在绘制前同步计算二级子菜单的视口自适应位置（支持左右翻转与底部防裁切上移）
  useLayoutEffect(() => {
    if (!position || !subMenuId || !activeSubMenuItem) {
      setSubMenuLayout(null);
      return;
    }
    const menuEl = menuRef.current;
    const anchorEl = itemRefs.current[subMenuId];
    const subEl = subMenuRef.current;
    if (!menuEl || !anchorEl || !subEl) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuRect = menuEl.getBoundingClientRect();
    const anchorRect = anchorEl.getBoundingClientRect();
    const subWidth = subEl.offsetWidth;
    const subHeight = subEl.offsetHeight;

    const spaceRight = vw - VIEWPORT_MARGIN - (menuRect.right - SUBMENU_OVERLAP);
    const spaceLeft = (menuRect.left + SUBMENU_OVERLAP) - VIEWPORT_MARGIN;

    let left = menuRect.right - SUBMENU_OVERLAP;

    if (subWidth <= spaceRight) {
      left = menuRect.right - SUBMENU_OVERLAP;
    } else if (subWidth <= spaceLeft) {
      left = menuRect.left - subWidth + SUBMENU_OVERLAP;
    } else if (spaceLeft > spaceRight) {
      left = menuRect.left - subWidth + SUBMENU_OVERLAP;
    } else {
      left = menuRect.right - SUBMENU_OVERLAP;
    }
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, vw - subWidth - VIEWPORT_MARGIN));

    // 默认与触发行对齐（扣除 1px 边框与 4px 顶内边距）；若底部会超出视口下边界，则向上贴紧底边距并确保不越过顶部
    let top = anchorRect.top - 5;
    if (top + subHeight > vh - VIEWPORT_MARGIN) {
      top = vh - subHeight - VIEWPORT_MARGIN;
    }
    top = Math.max(VIEWPORT_MARGIN, top);

    setSubMenuLayout({ left, top });
  }, [position, adjustedPos, subMenuId, activeSubMenuItem]);

  // 点击外部 / 按 Esc / 窗口大小改变时关闭菜单
  useEffect(() => {
    if (!position) return;
    const handleDismiss = () => onClose();
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    // 延迟一帧绑定，避免触发右键的同一帧就关闭
    const rafId = requestAnimationFrame(() => {
      window.addEventListener('click', handleDismiss);
      window.addEventListener('contextmenu', handleDismiss);
      window.addEventListener('keydown', handleEscape);
      window.addEventListener('resize', handleDismiss);
    });
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('click', handleDismiss);
      window.removeEventListener('contextmenu', handleDismiss);
      window.removeEventListener('keydown', handleEscape);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [position, onClose]);

  if (!position) return null;

  const finalPos = adjustedPos || position;
  const viewportSafeMaxHeight = Math.max(120, window.innerHeight - VIEWPORT_MARGIN * 2);
  const subMenuMaxHeight = Math.max(120, Math.min(SUBMENU_MAX_HEIGHT, viewportSafeMaxHeight));

  const renderSubMenuPortal = () => {
    if (!activeSubMenuItem?.children) return null;
    const cleanedChildren = cleanMenuSeparators(activeSubMenuItem.children);
    if (cleanedChildren.length === 0) return null;
    const hasAnyChildIcon = cleanedChildren.some((c) => !c.separator && Boolean(c.icon));

    return createPortal(
      <div
        key={activeSubMenuItem.id}
        ref={subMenuRef}
        data-peek-keep-open="both"
        className="fixed z-[110] min-w-[180px] context-menu-surface rounded-lg overflow-visible"
        style={{
          left: subMenuLayout ? subMenuLayout.left : finalPos.x,
          top: subMenuLayout ? subMenuLayout.top : finalPos.y,
          opacity: subMenuLayout ? 1 : 0,
          pointerEvents: subMenuLayout ? 'auto' : 'none',
        }}
        onMouseEnter={clearCloseTimer}
        onMouseLeave={scheduleCloseSubMenu}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div
          role="menu"
          className="py-1 overflow-y-auto custom-scrollbar rounded-[inherit]"
          style={{ maxHeight: subMenuMaxHeight }}
        >
          {cleanedChildren.map((child) => {
            if (child.separator) {
              return <div key={child.id} className="my-1 mx-2 border-t border-black/8" />;
            }

            return (
              <button
                key={child.id}
                type="button"
                role="menuitem"
                disabled={child.disabled}
                onClick={() => {
                  if (child.disabled) return;
                  child.onClick?.();
                  onClose();
                }}
                className={`w-full flex items-center px-3 py-1.5 text-[13px] text-left transition-colors outline-none ${
                  child.disabled
                    ? 'text-black/25 cursor-not-allowed'
                    : child.danger
                      ? 'text-red-600 hover:bg-red-50'
                      : 'text-[var(--foreground)] hover:bg-black/5'
                }`}
              >
                {hasAnyChildIcon && (
                  <span className={`w-4 h-4 mr-2.5 flex items-center justify-center shrink-0 ${child.icon && !child.iconFullOpacity ? 'opacity-70' : ''}`}>
                    {child.icon}
                  </span>
                )}
                <span className="flex-1 truncate">{child.label}</span>
                {child.trailing && (
                  <span className="ml-2.5 flex items-center justify-center shrink-0">
                    {child.trailing}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>,
      document.body
    );
  };

  return (
    <>
      {createPortal(
        <div
          ref={menuRef}
          data-peek-keep-open="both"
          className="fixed z-[100] min-w-[200px] context-menu-surface rounded-lg overflow-visible"
          style={{
            left: finalPos.x,
            top: finalPos.y,
            opacity: adjustedPos ? 1 : 0,
            pointerEvents: adjustedPos ? 'auto' : 'none',
          }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div
            role="menu"
            className="py-1 overflow-y-auto custom-scrollbar rounded-[inherit]"
            style={{ maxHeight: viewportSafeMaxHeight }}
          >
            {cleanedItems.map((item) => {
              if (item.separator) {
                return <div key={item.id} className="my-1 mx-2 border-t border-black/8" />;
              }

              const hasChildren = Boolean(item.children && item.children.length > 0);
              const isSubMenuOpen = hasChildren && subMenuId === item.id;

              return (
                <div
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[item.id] = el;
                  }}
                  onMouseEnter={() => {
                    clearCloseTimer();
                    if (hasChildren) {
                      if (subMenuId !== item.id) {
                        setSubMenuLayout(null);
                        setSubMenuId(item.id);
                      }
                    } else if (subMenuId !== null) {
                      setSubMenuId(null);
                      setSubMenuLayout(null);
                    }
                  }}
                  onMouseLeave={() => {
                    if (hasChildren) {
                      scheduleCloseSubMenu();
                    }
                  }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup={hasChildren ? 'menu' : undefined}
                    aria-expanded={hasChildren ? isSubMenuOpen : undefined}
                    disabled={item.disabled}
                    onClick={() => {
                      if (item.disabled || hasChildren) return;
                      item.onClick?.();
                      onClose();
                    }}
                    className={`w-full flex items-center px-3 py-1.5 text-[13px] text-left transition-colors outline-none ${
                      item.disabled
                        ? 'text-black/25 cursor-not-allowed'
                        : item.danger
                          ? 'text-red-600 hover:bg-red-50'
                          : isSubMenuOpen
                            ? 'text-[var(--foreground)] bg-black/5'
                            : 'text-[var(--foreground)] hover:bg-black/5'
                    }`}
                  >
                    {item.icon && (
                      <span className={`w-4 h-4 mr-2.5 flex items-center justify-center shrink-0 ${item.iconFullOpacity ? '' : 'opacity-70'}`}>
                        {item.icon}
                      </span>
                    )}
                    <span className="flex-1">{item.label}</span>
                    {item.shortcut && (
                      <span className="text-[11px] text-black/30 ml-4 font-mono">{item.shortcut}</span>
                    )}
                    {hasChildren && (
                      <svg
                        className={`w-3 h-3 ml-2 transition-opacity ${isSubMenuOpen ? 'opacity-70' : 'opacity-40'}`}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>,
        document.body
      )}
      {renderSubMenuPortal()}
    </>
  );
}

// 便捷 Hook：管理右键菜单状态
export function useContextMenu() {
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const [menuTarget, setMenuTarget] = useState<any>(null);

  const showContextMenu = useCallback((e: React.MouseEvent, target?: any) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuPosition({ x: e.clientX, y: e.clientY });
    setMenuTarget(target ?? null);
  }, []);

  const hideContextMenu = useCallback(() => {
    setMenuPosition(null);
    setMenuTarget(null);
  }, []);

  return { menuPosition, menuTarget, showContextMenu, hideContextMenu };
}
