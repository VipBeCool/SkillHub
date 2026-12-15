import React, { useId, useMemo } from "react";
import { AGENT_ICON_SVGS } from "../../data/agentIcons";
import {
  getAgentPresetById,
  resolveAgentPreset,
  type AgentLike,
} from "../../data/agentPresets";

export interface AgentBrandIconProps {
  /** Agent 实体信息（将按 skills_path、name、display_name 自动识别品牌） */
  agent?: AgentLike | null;
  /** 明确指定预设 ID 时优先生效 */
  presetId?: string;
  /** 图标边长（px） */
  size?: number;
  className?: string;
  /** 自定义未知 Agent 的兜底样式：圆形首字母微标（默认）或无底色字母 */
  fallbackVariant?: "badge" | "plain";
}

// 为自定义名称 Agent 分配和谐柔和的圆标配色
const FALLBACK_PALETTE = [
  "bg-blue-500 text-white",
  "bg-indigo-500 text-white",
  "bg-violet-500 text-white",
  "bg-teal-500 text-white",
  "bg-amber-500 text-white",
  "bg-rose-500 text-white",
];

function getFallbackColorClass(label: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i++) {
    hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length];
}

function getInitialChar(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return "A";
  return Array.from(trimmed)[0]?.toUpperCase() || "A";
}

/**
 * 重写内联 SVG 中的 id / url(#...) 引用，避免多行列表同时渲染多个图标时发生 mask/gradient/filter ID 冲突，
 * 并统一将根节点宽高设为 100% 以随外层容器平滑缩放。
 */
function scopeAndSizeSvg(rawSvg: string, scopePrefix: string): string {
  const ids = new Set<string>();
  const idRegex = /\bid="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = idRegex.exec(rawSvg)) !== null) {
    ids.add(match[1]);
  }

  let processed = rawSvg;
  if (ids.size > 0) {
    ids.forEach((origId) => {
      const escaped = origId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const nextId = `${scopePrefix}_${origId}`;
      processed = processed
        .replace(new RegExp(`\\bid="${escaped}"`, "g"), `id="${nextId}"`)
        .replace(new RegExp(`url\\(#${escaped}\\)`, "g"), `url(#${nextId})`)
        .replace(new RegExp(`(href|xlink:href)="#${escaped}"`, "g"), `$1="#${nextId}"`);
    });
  }

  return processed.replace(/<svg\b([^>]*)>/, (_full, attrs: string) => {
    const cleaned = attrs
      .replace(/\swidth="[^"]*"/g, "")
      .replace(/\sheight="[^"]*"/g, "");
    return `<svg${cleaned} width="100%" height="100%" aria-hidden="true" focusable="false">`;
  });
}

/**
 * 统一的 AI Agent 品牌图标组件：
 * 自动识别主流 AI 客户端品牌并展示真实 SVG 图标；
 * 未命中预设的自定义客户端（如个人本地 Agent）回退为稳定的彩色首字母圆标。
 */
export const AgentBrandIcon: React.FC<AgentBrandIconProps> = ({
  agent,
  presetId,
  size = 16,
  className = "",
  fallbackVariant = "badge",
}) => {
  const rawUid = useId();
  const scopePrefix = useMemo(
    () => `agy_${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    [rawUid]
  );

  const preset = useMemo(() => {
    if (presetId) {
      const explicit = getAgentPresetById(presetId);
      if (explicit) return explicit;
    }
    return resolveAgentPreset(agent);
  }, [presetId, agent]);

  const scopedSvg = useMemo(() => {
    if (!preset) return "";
    const raw = AGENT_ICON_SVGS[preset.iconKey];
    return raw ? scopeAndSizeSvg(raw, scopePrefix) : "";
  }, [preset, scopePrefix]);

  if (preset && scopedSvg) {
    return (
      <span
        style={{ width: size, height: size }}
        className={`inline-flex items-center justify-center shrink-0 select-none leading-none ${
          preset.monochrome ? "text-[#1D1D1F] dark:text-white" : ""
        } ${className}`}
        dangerouslySetInnerHTML={{ __html: scopedSvg }}
      />
    );
  }

  const label = agent?.display_name || agent?.name || presetId || "Agent";
  const initial = getInitialChar(label);
  const fontSize = Math.max(8.5, Math.round(size * 0.56));

  if (fallbackVariant === "plain") {
    return (
      <span
        style={{ width: size, height: size, fontSize }}
        className={`inline-flex items-center justify-center shrink-0 font-bold text-[var(--color-muted)] select-none leading-none ${className}`}
      >
        {initial}
      </span>
    );
  }

  return (
    <span
      style={{ width: size, height: size, fontSize }}
      className={`inline-flex items-center justify-center shrink-0 rounded-full font-bold select-none leading-none ${getFallbackColorClass(
        label
      )} ${className}`}
    >
      {initial}
    </span>
  );
};
