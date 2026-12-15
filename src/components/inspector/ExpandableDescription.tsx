import React, { useState, useRef, useLayoutEffect, useEffect } from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';

interface ExpandableDescriptionProps {
  text: string;
  /** 切换选中对象时传入唯一标识，自动重置为收起态 */
  resetKey: string;
  className?: string;
  /** 悬浮完整预览浮层的标题文案，默认为“技能描述” */
  tooltipTitle?: string;
}

/**
 * 右侧检查器专用的智能技能描述组件（Apple App Store 风格）：
 * 1. 基于真实 DOM 溢出检测（ResizeObserver），未超出 3 行时无遮罩、无多余提示；
 * 2. 超出 3 行且收起时：保留第 3 行清晰可读，并在末尾右下角通过横向底色渐变自然内嵌「更多」，同时提供悬浮浅色磨砂卡片预览（符合 WCAG 1.4.13，支持移入滚动/复制、Escape 关闭、视口边界自动翻转）；
 * 3. 点击文本或「更多」原地展开全文，并在段落末尾行内紧跟轻量「收起」。
 */
export const ExpandableDescription: React.FC<ExpandableDescriptionProps> = ({
  text,
  resetKey,
  className = '',
  tooltipTitle = '技能描述',
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const trimmedText = text.trimEnd();

  // 切换技能时自动重置展开状态
  useEffect(() => {
    setIsExpanded(false);
  }, [resetKey]);

  // 实时检测收起态下的文本是否真正溢出（兼容容器宽度变化与字体加载）
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || isExpanded) return;

    const measure = () => {
      if (!textRef.current) return;
      setIsOverflowing(textRef.current.scrollHeight > textRef.current.clientHeight + 1);
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [trimmedText, resetKey, isExpanded]);

  if (isExpanded) {
    return (
      <div className={className}>
        <p className="text-[12px] text-[var(--color-muted)] leading-relaxed break-words select-text cursor-text whitespace-pre-wrap">
          {trimmedText}
          <button
            type="button"
            aria-expanded={true}
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(false);
            }}
            className="inline ml-1.5 text-[12px] leading-relaxed font-medium text-[var(--foreground)]/65 hover:text-[var(--color-primary)] transition-colors cursor-pointer select-none"
          >
            收起
          </button>
        </p>
      </div>
    );
  }

  const descriptionParagraph = (
    <p
      ref={textRef}
      tabIndex={isOverflowing ? 0 : undefined}
      onClick={() => {
        if (isOverflowing) {
          setIsExpanded(true);
        }
      }}
      className={`text-[12px] text-[var(--color-muted)] leading-relaxed break-words line-clamp-3 outline-none ${
        isOverflowing ? 'cursor-pointer' : 'select-text'
      }`}
    >
      {trimmedText}
    </p>
  );

  return (
    <div className={className}>
      <div className="relative">
        {isOverflowing ? (
          <TooltipPrimitive.Root delayDuration={350} disableHoverableContent={false}>
            <TooltipPrimitive.Trigger asChild>
              {descriptionParagraph}
            </TooltipPrimitive.Trigger>
            <TooltipPrimitive.Portal>
              <TooltipPrimitive.Content
                side="left"
                align="start"
                sideOffset={12}
                collisionPadding={12}
                style={{ zIndex: 100000 }}
                className="w-[288px] max-w-[calc(100vw-24px)] max-h-[280px] overflow-y-auto custom-scrollbar rounded-xl bg-white/95 backdrop-blur-xl border border-black/[0.08] shadow-xl px-3.5 py-3 text-[12px] text-[var(--foreground)]/90 leading-relaxed select-text motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=closed]:zoom-out-95"
              >
                <div className="text-[10.5px] font-semibold text-[var(--color-muted)] tracking-wider mb-1.5 select-none">
                  {tooltipTitle}
                </div>
                <p className="whitespace-pre-wrap break-words select-text">{trimmedText}</p>
              </TooltipPrimitive.Content>
            </TooltipPrimitive.Portal>
          </TooltipPrimitive.Root>
        ) : (
          descriptionParagraph
        )}

        {/* 「更多」按钮放在 TooltipTrigger 外部，悬停按钮时不触发技能描述浮层 */}
        {isOverflowing && (
          <button
            type="button"
            aria-expanded={false}
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(true);
            }}
            style={{
              background:
                'linear-gradient(to right, transparent 0%, var(--color-background) 40%, var(--color-background) 100%)',
            }}
            className="absolute bottom-0 right-0 pl-8 pr-0.5 text-[12px] leading-relaxed font-medium text-[var(--foreground)]/75 hover:text-[var(--color-primary)] transition-colors cursor-pointer select-none"
          >
            更多
          </button>
        )}
      </div>
    </div>
  );
};
