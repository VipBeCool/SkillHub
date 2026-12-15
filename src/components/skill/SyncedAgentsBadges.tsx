import React from 'react';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { AgentConfig } from '../../types';
import { resolveAgentPreset } from '../../data/agentPresets';
import { AgentBrandIcon } from '../agent/AgentBrandIcon';

export interface SyncedAgentsBadgesProps {
  agents: AgentConfig[];
  maxVisible?: number;
  size?: 'sm' | 'md';
  side?: 'top' | 'bottom' | 'left' | 'right';
}

/**
 * 已同步 Agent 叠放圆标组：
 * 展示真实 Agent 品牌 SVG 图标（未知自定义名称回退为彩色首字母圆标），
 * 鼠标移入弹出浅色磨砂卡片，一次性展示全部已同步的 Agent 名称（含 +N 折叠项）。
 */
export const SyncedAgentsBadges: React.FC<SyncedAgentsBadgesProps> = ({
  agents,
  maxVisible = 3,
  size = 'sm',
  side = 'top',
}) => {
  if (agents.length === 0) return null;

  const visibleAgents = agents.slice(0, maxVisible);
  const extraCount = agents.length - maxVisible;
  const circlePx = size === 'sm' ? 18 : 20;
  const brandIconSize = size === 'sm' ? 12 : 13;
  const circleSizeClass = size === 'sm' ? 'w-[18px] h-[18px] text-[8.5px]' : 'w-5 h-5 text-[9px]';

  return (
    <TooltipPrimitive.Root delayDuration={200} disableHoverableContent={false}>
      <TooltipPrimitive.Trigger asChild>
        <div className="inline-flex items-center -space-x-1 cursor-default">
          {visibleAgents.map((agent) => {
            const hasKnownBrand = Boolean(resolveAgentPreset(agent));
            if (!hasKnownBrand) {
              return (
                <AgentBrandIcon
                  key={agent.id}
                  agent={agent}
                  size={circlePx}
                  className="ring-[1.5px] ring-white shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                />
              );
            }
            return (
              <div
                key={agent.id}
                className={`${circleSizeClass} rounded-full bg-white border border-black/[0.1] ring-[1.5px] ring-white shadow-[0_1px_2px_rgba(0,0,0,0.06)] flex items-center justify-center overflow-hidden`}
              >
                <AgentBrandIcon agent={agent} size={brandIconSize} />
              </div>
            );
          })}
          {extraCount > 0 && (
            <div
              className={`${circleSizeClass} rounded-full bg-[#ECEEF2] border border-black/[0.08] ring-[1.5px] ring-white flex items-center justify-center font-semibold text-[var(--foreground)]/75`}
            >
              +{extraCount}
            </div>
          )}
        </div>
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          sideOffset={6}
          collisionPadding={10}
          style={{ zIndex: 100000 }}
          className="rounded-xl bg-white/95 backdrop-blur-xl border border-black/[0.08] shadow-lg px-3 py-2 min-w-[148px] max-w-[230px] select-none motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:data-[state=closed]:animate-out motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=closed]:zoom-out-95"
        >
          <div className="text-[10.5px] font-medium text-[var(--color-muted)] mb-1.5">
            已同步至 {agents.length} 个 Agent
          </div>
          <div className="space-y-1.5">
            {agents.map((agent) => (
              <div key={agent.id} className="flex items-center gap-2 min-w-0">
                <AgentBrandIcon agent={agent} size={14} className="shrink-0" />
                <span className="text-[12px] text-[var(--foreground)] truncate">
                  {agent.display_name}
                </span>
              </div>
            ))}
          </div>
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
};
