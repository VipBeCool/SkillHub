import type { AgentIconKey } from "./agentIcons";

export interface AgentPreset {
  /** 预设唯一标识（同步写入 AgentConfig.name） */
  id: string;
  /** 客户端展示名称 */
  name: string;
  /** 简短中文介绍 */
  desc: string;
  /** 对应 AGENT_ICON_SVGS 的图标键名 */
  iconKey: AgentIconKey;
  /** 相对用户主目录 `~` 的默认 Skills 目录 */
  defaultRelPath: string;
  /** 本机安装探测目录（省略时默认取 defaultRelPath 去掉末尾 /skills 后的父目录） */
  detectRelPath?: string;
  /** 根据 skills_path 自动识别品牌的路径片段（小写） */
  pathPatterns: string[];
  /** 根据 name / display_name 自动识别品牌的关键词（归一化小写） */
  keywords: string[];
  /** 是否为 currentColor 单色品牌图标 */
  monochrome?: boolean;
}

/**
 * 主流 AI Agent 快捷预设清单与图标识别注册表（29 个常用客户端，含国际/国内版独立技能目录）。
 * 所有默认目录均已逐一对照各客户端官方文档或开源实现源码校验。
 */
export const AGENT_PRESETS: AgentPreset[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    desc: "Anthropic 终端编程助手",
    iconKey: "claude",
    defaultRelPath: ".claude/skills",
    pathPatterns: ["/.claude/"],
    keywords: ["claude", "claudecode", "clauecode"],
  },
  {
    id: "codex",
    name: "Codex",
    desc: "OpenAI 终端编程助手",
    iconKey: "openai",
    defaultRelPath: ".codex/skills",
    pathPatterns: ["/.codex/"],
    keywords: ["codex", "openai"],
    monochrome: true,
  },
  {
    id: "cursor",
    name: "Cursor",
    desc: "AI 代码编辑器",
    iconKey: "cursor",
    defaultRelPath: ".cursor/skills",
    pathPatterns: ["/.cursor/"],
    keywords: ["cursor"],
    monochrome: true,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    desc: "Google Antigravity（App / IDE / CLI 共用）",
    iconKey: "antigravity",
    defaultRelPath: ".gemini/config/skills",
    pathPatterns: ["/.gemini/config/", "/.gemini/antigravity/"],
    keywords: ["antigravity", "antigravityide", "agy"],
  },
  {
    id: "kiro",
    name: "Kiro",
    desc: "AWS AI IDE 与终端 Agent",
    iconKey: "kiro",
    defaultRelPath: ".kiro/skills",
    pathPatterns: ["/.kiro/"],
    keywords: ["kiro"],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    desc: "AI 协作代码编辑器",
    iconKey: "windsurf",
    defaultRelPath: ".codeium/windsurf/skills",
    pathPatterns: ["/windsurf/", "/.codeium/"],
    keywords: ["windsurf", "codeium"],
    monochrome: true,
  },
  {
    id: "gemini-cli",
    name: "Gemini CLI",
    desc: "Google Gemini 命令行工具",
    iconKey: "gemini",
    defaultRelPath: ".gemini/skills",
    detectRelPath: ".gemini/skills",
    pathPatterns: ["/.gemini/skills/"],
    keywords: ["gemini", "geminicli"],
  },
  {
    id: "trae",
    name: "Trae",
    desc: "字节跳动 AI IDE（国际版）",
    iconKey: "trae",
    defaultRelPath: ".trae/skills",
    pathPatterns: ["/.trae/"],
    keywords: ["trae"],
  },
  {
    id: "trae-cn",
    name: "Trae CN",
    desc: "字节跳动 AI IDE（国内版）",
    iconKey: "trae",
    defaultRelPath: ".trae-cn/skills",
    pathPatterns: ["/.trae-cn/"],
    keywords: ["traecn"],
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    desc: "GitHub 终端编程助手",
    iconKey: "githubcopilot",
    defaultRelPath: ".copilot/skills",
    pathPatterns: ["/.copilot/"],
    keywords: ["copilot", "githubcopilot"],
    monochrome: true,
  },
  {
    id: "cline",
    name: "Cline",
    desc: "开源自主编程 Agent",
    iconKey: "cline",
    defaultRelPath: ".cline/skills",
    pathPatterns: ["/.cline/"],
    keywords: ["cline"],
    monochrome: true,
  },
  {
    id: "roo-code",
    name: "Roo Code",
    desc: "VS Code 开源自主编程 Agent",
    iconKey: "roocode",
    defaultRelPath: ".roo/skills",
    pathPatterns: ["/.roo/"],
    keywords: ["roocode", "roo"],
    monochrome: true,
  },
  {
    id: "kilo-code",
    name: "Kilo Code",
    desc: "开源 AI 编程扩展 Agent",
    iconKey: "kilocode",
    defaultRelPath: ".kilocode/skills",
    pathPatterns: ["/.kilocode/"],
    keywords: ["kilocode", "kilo"],
    monochrome: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    desc: "开源终端 AI 编程工具",
    iconKey: "opencode",
    defaultRelPath: ".config/opencode/skills",
    pathPatterns: ["/opencode/"],
    keywords: ["opencode"],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    desc: "开源多通道智能体框架",
    iconKey: "openclaw",
    defaultRelPath: ".openclaw/skills",
    pathPatterns: ["/.openclaw/"],
    keywords: ["openclaw"],
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    desc: "腾讯 AI 代码助手（国际版 / CN 共用）",
    iconKey: "codebuddy",
    defaultRelPath: ".codebuddy/skills",
    pathPatterns: ["/.codebuddy/"],
    keywords: ["codebuddy", "codebuddycn"],
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    desc: "腾讯 AI 办公协同助手（国内版）",
    iconKey: "workbuddy",
    defaultRelPath: ".workbuddy/skills",
    pathPatterns: ["/.workbuddy/"],
    keywords: ["workbuddy", "workbuddycn"],
  },
  {
    id: "workbuddy-ai",
    name: "WorkBuddy 国际版",
    desc: "腾讯 AI 办公协同助手（国际版）",
    iconKey: "workbuddy",
    defaultRelPath: ".workbuddy-ai/skills",
    pathPatterns: ["/.workbuddy-ai/"],
    keywords: ["workbuddyai", "workbuddyglobal", "workbuddy国际版"],
  },
  {
    id: "qoder",
    name: "Qoder CLI",
    desc: "阿里 Qoder 编程助手（国际版）",
    iconKey: "qoder",
    defaultRelPath: ".qoder/skills",
    pathPatterns: ["/.qoder/"],
    keywords: ["qoder"],
  },
  {
    id: "qoder-cn",
    name: "Qoder CN",
    desc: "阿里 Qoder 编程助手（国内版）",
    iconKey: "qoder",
    defaultRelPath: ".qoder-cn/skills",
    pathPatterns: ["/.qoder-cn/"],
    keywords: ["qodercn"],
  },
  {
    id: "kimi-code",
    name: "Kimi Code",
    desc: "月之暗面终端编程助手",
    iconKey: "kimi",
    defaultRelPath: ".kimi-code/skills",
    pathPatterns: ["/.kimi-code/", "/.kimi/"],
    keywords: ["kimi", "kimicode"],
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    desc: "DeepSeek 编程智能体",
    iconKey: "deepseek",
    defaultRelPath: ".dsh/skills",
    pathPatterns: ["/.dsh/"],
    keywords: ["deepseek", "dsh"],
  },
  {
    id: "mcode",
    name: "MiniMax Code",
    desc: "MiniMax 终端编程助手",
    iconKey: "minimax",
    defaultRelPath: ".minimax/skills",
    pathPatterns: ["/.minimax/"],
    keywords: ["minimax", "mcode"],
  },
  {
    id: "grokbuild",
    name: "Grok Build",
    desc: "xAI Grok 编程工具",
    iconKey: "grok",
    defaultRelPath: ".grok/skills",
    pathPatterns: ["/.grok/"],
    keywords: ["grok", "grokbuild"],
    monochrome: true,
  },
  {
    id: "goose",
    name: "Goose",
    desc: "Block 开源自主开发 Agent",
    iconKey: "goose",
    defaultRelPath: ".config/goose/skills",
    pathPatterns: ["/goose/"],
    keywords: ["goose"],
    monochrome: true,
  },
  {
    id: "amp",
    name: "Amp",
    desc: "Sourcegraph AI 编程 Agent",
    iconKey: "amp",
    defaultRelPath: ".config/agents/skills",
    detectRelPath: ".config/amp",
    pathPatterns: ["/.config/agents/", "/.config/amp/"],
    keywords: ["amp", "ampcode"],
    monochrome: true,
  },
  {
    id: "pi",
    name: "Pi",
    desc: "轻量可扩展终端编程 Agent",
    iconKey: "pi",
    defaultRelPath: ".pi/agent/skills",
    pathPatterns: ["/.pi/"],
    keywords: ["pi", "piagent"],
  },
  {
    id: "omp",
    name: "Oh My Pi",
    desc: "Pi 社区增强分支",
    iconKey: "omp",
    defaultRelPath: ".omp/agent/skills",
    pathPatterns: ["/.omp/"],
    keywords: ["omp", "ohmypi"],
  },
  {
    id: "agents-universal",
    name: "通用标准目录",
    desc: "跨客户端 Agent Skills 通用路径",
    iconKey: "agents",
    defaultRelPath: ".agents/skills",
    detectRelPath: ".agents/skills",
    pathPatterns: ["/.agents/"],
    keywords: ["agents", "agentskills", "universal", "通用标准目录"],
    monochrome: true,
  },
];

const AGENT_PRESET_MAP = new Map(AGENT_PRESETS.map((preset) => [preset.id, preset]));

/** 获取用于探测本机是否已安装该客户端的相对路径（相对用户主目录） */
export function getPresetDetectPath(preset: AgentPreset): string {
  if (preset.detectRelPath) return preset.detectRelPath;
  return preset.defaultRelPath.replace(/\/skills$/, "");
}

/** 按预设 ID 精确获取预设信息 */
export function getAgentPresetById(presetId?: string | null): AgentPreset | null {
  if (!presetId) return null;
  return AGENT_PRESET_MAP.get(presetId) ?? null;
}

function normalizeToken(value?: string | null): string {
  return (value ?? "").toLowerCase().replace(/[\s_-]+/g, "").trim();
}

function normalizePath(value?: string | null): string {
  if (!value) return "";
  const unix = value.replace(/\\/g, "/").toLowerCase().trim();
  if (!unix) return "";
  return unix.endsWith("/") ? unix : `${unix}/`;
}

// 预计算路径规则表（按特征长度降序排序，保证 /.gemini/config/、/.trae-cn/、/.workbuddy-ai/ 等更具体路径优先匹配）
const PATH_RULES = AGENT_PRESETS.flatMap((preset) =>
  preset.pathPatterns.map((pattern) => ({ preset, pattern }))
).sort((a, b) => b.pattern.length - a.pattern.length);

// 预计算子串关键词规则表（仅保留长度 >= 4 的关键词并按长度降序排序，避免 trae/workbuddy/qoder 截胡国内或国际版）
const SUBSTRING_KEYWORD_RULES = AGENT_PRESETS.flatMap((preset) =>
  preset.keywords
    .filter((kw) => kw.length >= 4)
    .map((kw) => ({ preset, kw }))
).sort((a, b) => b.kw.length - a.kw.length);

export interface AgentLike {
  name?: string | null;
  display_name?: string | null;
  skills_path?: string | null;
}

/**
 * 将已配置或表单中的 Agent 匹配到已知预设品牌。
 * 优先级：skills_path 长路径特征 > name/display_name 精确匹配 > 长关键词（>= 4）按长度降序包含匹配。
 */
export function resolveAgentPreset(agent?: AgentLike | null): AgentPreset | null {
  if (!agent) return null;

  const path = normalizePath(agent.skills_path);
  if (path) {
    for (const rule of PATH_RULES) {
      if (path.includes(rule.pattern)) {
        return rule.preset;
      }
    }
  }

  const tokens = [normalizeToken(agent.name), normalizeToken(agent.display_name)].filter(Boolean);
  if (tokens.length === 0) return null;

  for (const preset of AGENT_PRESETS) {
    const idToken = normalizeToken(preset.id);
    if (tokens.some((t) => preset.keywords.includes(t) || t === idToken)) {
      return preset;
    }
  }

  for (const rule of SUBSTRING_KEYWORD_RULES) {
    if (tokens.some((t) => t.includes(rule.kw))) {
      return rule.preset;
    }
  }

  return null;
}

/** 将用户主目录路径紧凑展示为 ~/...，减少小浮层中的视觉干扰 */
export function formatCompactSkillsPath(path?: string | null): string {
  if (!path) return "";
  return path
    .replace(/^\/Users\/[^/]+(?=\/|$)/, "~")
    .replace(/^\/home\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}
