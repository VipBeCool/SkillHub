/**
 * 将技能条目路径规范化为用于展示与复制的目录路径（统一到文件夹层级）：
 * - 线上收藏技能保留原 URL；
 * - 本地/GitHub 技能若 local_path 指向 Markdown 入口文件（如 SKILL.md / SKILL.mdx / *.md），截去末尾文件名返回所在文件夹；
 * - 兼容 macOS / Linux (`/`) 与 Windows (`\`) 路径分隔符。
 */
export function getSkillFolderPath(
  skill: { local_path: string; source_type?: string; online_url?: string | null },
  fallbackDir?: string
): string {
  if (skill.source_type === "online") {
    return skill.online_url || skill.local_path;
  }

  const raw = (skill.local_path || "").trim();
  if (!raw) return (fallbackDir || "").trim();

  const trimmed = raw.length > 1 ? raw.replace(/[/\\]+$/, "") : raw;
  const lastSepIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSepIdx > 0) {
    const baseName = trimmed.slice(lastSepIdx + 1);
    if (/\.mdx?$/i.test(baseName)) {
      return trimmed.slice(0, lastSepIdx);
    }
  }

  return trimmed;
}
