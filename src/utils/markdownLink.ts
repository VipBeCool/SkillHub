import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { showToast } from '../components/ui/Toast';

export interface MarkdownLinkContext {
  /** 当前本地 Markdown 文件绝对路径（优先相对于其所在父目录解析相对路径） */
  baseFilePath?: string;
  /** 当前技能根目录绝对路径（用于路径越界校验与根目录回退） */
  localRootPath?: string;
  /** 远程 Markdown 文件网页地址（如 GitHub blob/ URL，用于解析远程相对链接） */
  remoteBaseUrl?: string;
  /** 若目标文件在当前详情页已加载标签中，直接切页签并返回 true */
  onOpenLocalFile?: (absolutePath: string) => boolean;
}

const DANGEROUS_SCHEME_RE = /^(?:javascript|data|vbscript|file):/i;
const EXTERNAL_URL_RE = /^(?:https?:\/\/|mailto:)/i;
const WINDOWS_ABS_RE = /^[A-Za-z]:[/\\]/;

/** 截去末尾文件名返回所在父目录（兼容 `/` 与 `\`） */
function getParentDir(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';
  const clean = trimmed.length > 1 ? trimmed.replace(/[/\\]+$/, '') : trimmed;
  const sepIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (sepIdx <= 0) return '';
  return clean.slice(0, sepIdx);
}

/**
 * 在边界目录限制内安全解析相对路径，防止 `../` 越界访问技能目录外文件
 */
function resolveSafeLocalPath(
  baseDir: string,
  relativeHref: string,
  rootDir?: string
): string | null {
  const trimmedBase = baseDir.trim();
  if (!trimmedBase) return null;

  const stripped = relativeHref.split('#')[0].split('?')[0].trim();
  if (!stripped) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    decoded = stripped;
  }

  if (
    !decoded ||
    decoded.includes('\0') ||
    decoded.startsWith('/') ||
    decoded.startsWith('\\') ||
    WINDOWS_ABS_RE.test(decoded)
  ) {
    return null;
  }

  const preferBackslash = trimmedBase.includes('\\') && !trimmedBase.includes('/');
  const isWinRoot = WINDOWS_ABS_RE.test(trimmedBase) || WINDOWS_ABS_RE.test(rootDir || '');

  const normalizeParts = (rawPath: string): { prefix: string; parts: string[] } => {
    const unified = rawPath.replace(/\\/g, '/');
    let prefix = '';
    let rest = unified;
    if (/^[A-Za-z]:/.test(unified)) {
      prefix = unified.slice(0, 2);
      rest = unified.slice(2);
    } else if (unified.startsWith('/')) {
      prefix = '/';
      rest = unified.slice(1);
    }
    const parts = rest.split('/').filter((seg) => seg.length > 0 && seg !== '.');
    return { prefix, parts };
  };

  const baseNorm = normalizeParts(trimmedBase);
  const stack = [...baseNorm.parts];
  for (const seg of decoded.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        return null;
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  const resolvedForward =
    baseNorm.prefix === '/'
      ? `/${stack.join('/')}`
      : baseNorm.prefix
      ? `${baseNorm.prefix}/${stack.join('/')}`
      : stack.join('/');

  const boundaryRaw = (rootDir || trimmedBase).trim();
  const boundaryNorm = normalizeParts(boundaryRaw);
  const boundaryForward =
    boundaryNorm.prefix === '/'
      ? `/${boundaryNorm.parts.join('/')}`
      : boundaryNorm.prefix
      ? `${boundaryNorm.prefix}/${boundaryNorm.parts.join('/')}`
      : boundaryNorm.parts.join('/');

  const cmpResolved = isWinRoot ? resolvedForward.toLowerCase() : resolvedForward;
  const cmpBoundary = isWinRoot ? boundaryForward.toLowerCase() : boundaryForward;
  const boundaryPrefix = cmpBoundary.endsWith('/') ? cmpBoundary : `${cmpBoundary}/`;

  if (cmpResolved !== cmpBoundary && !cmpResolved.startsWith(boundaryPrefix)) {
    return null;
  }

  return preferBackslash ? resolvedForward.replace(/\//g, '\\') : resolvedForward;
}

/** 规范化标题文本用于锚点匹配 */
function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

/** 按锚点 ID 或规范化标题文本查找 `.prose` 内的目标标题 */
function findHeadingByHash(hash: string): HTMLElement | null {
  const rawId = hash.replace(/^#/, '').trim();
  if (!rawId) return null;

  let decodedId: string;
  try {
    decodedId = decodeURIComponent(rawId);
  } catch {
    decodedId = rawId;
  }

  const byExactId = document.getElementById(decodedId);
  if (byExactId) return byExactId;

  const targetSlug = slugifyHeading(decodedId);
  if (!targetSlug) return null;

  const headings = document.querySelectorAll<HTMLElement>(
    '.prose h1, .prose h2, .prose h3, .prose h4, .prose h5, .prose h6'
  );
  for (const el of headings) {
    if (slugifyHeading(el.innerText || el.textContent || '') === targetSlug) {
      return el;
    }
  }
  return null;
}

/** 构造去重后的本地候选文件路径列表 */
function buildLocalCandidates(href: string, ctx?: MarkdownLinkContext): string[] {
  if (!ctx) return [];
  const seen = new Set<string>();
  const list: string[] = [];

  const addCandidate = (p: string | null) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      list.push(p);
    }
  };

  if (ctx.baseFilePath) {
    const parent = getParentDir(ctx.baseFilePath);
    if (parent) {
      addCandidate(resolveSafeLocalPath(parent, href, ctx.localRootPath));
    }
  }
  if (ctx.localRootPath) {
    addCandidate(resolveSafeLocalPath(ctx.localRootPath, href, ctx.localRootPath));
  }

  return list;
}

/**
 * 统一处理 Markdown 及页面内超链接点击：
 * - 始终阻止 WebView 原生跳转/刷新；
 * - http/https/mailto 拉起系统默认浏览器或邮件客户端；
 * - #锚点 在正文内平滑滚动；
 * - 远程相对路径拼接远程基准地址后用默认浏览器打开；
 * - 本地相对路径优先切换内嵌文件页签，否则在文件管理器中安全高亮定位。
 */
export async function handleMarkdownLinkClick(
  e: { preventDefault: () => void },
  rawHref?: string | null,
  ctx?: MarkdownLinkContext
): Promise<void> {
  e.preventDefault();

  const href = (rawHref || '').trim();
  if (!href) return;

  // 1. 屏蔽危险协议
  if (DANGEROUS_SCHEME_RE.test(href)) {
    return;
  }

  // 2. 外部网页 / 邮件协议：使用系统默认浏览器或邮件客户端打开
  if (EXTERNAL_URL_RE.test(href)) {
    try {
      await openUrl(href);
    } catch (err) {
      console.error('打开外部链接失败:', err);
      showToast('无法打开外部链接', 'error');
    }
    return;
  }

  // 3. 页内锚点跳转
  if (href.startsWith('#')) {
    if (href === '#') return;
    const targetEl = findHeadingByHash(href);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }

  // 4. 相对路径：远程模式先解析完整 URL 并在默认浏览器打开
  if (ctx?.remoteBaseUrl) {
    try {
      const resolvedUrl = new URL(href, ctx.remoteBaseUrl).toString();
      if (/^https?:\/\//i.test(resolvedUrl)) {
        await openUrl(resolvedUrl);
        return;
      }
    } catch (err) {
      console.error('解析远程相对链接失败:', err);
    }
  }

  // 5. 相对路径：本地模式先尝试切至同页签，再通过 revealItemInDir 安全定位文件
  if (ctx?.baseFilePath || ctx?.localRootPath) {
    const candidates = buildLocalCandidates(href, ctx);
    if (ctx.onOpenLocalFile) {
      for (const candidate of candidates) {
        if (ctx.onOpenLocalFile(candidate)) {
          return;
        }
      }
    }

    for (const candidate of candidates) {
      try {
        await revealItemInDir(candidate);
        return;
      } catch {
        // 尝试下一个候选路径
      }
    }

    showToast('本地未找到该关联文件', 'info');
    return;
  }

  // 6. 无上下文兜底（如纯提示词正文里的相对路径）
  showToast('该链接为相对路径，无法直接打开', 'info');
}

/**
 * 为 Markdown 链接生成简洁明了的悬停提示文案
 */
export function getMarkdownLinkTitle(
  rawHref?: string | null,
  ctx?: MarkdownLinkContext
): string | undefined {
  const href = (rawHref || '').trim();
  if (!href || DANGEROUS_SCHEME_RE.test(href) || href.startsWith('#')) {
    return undefined;
  }
  if (EXTERNAL_URL_RE.test(href)) {
    return href;
  }
  if (ctx?.remoteBaseUrl) {
    try {
      const resolved = new URL(href, ctx.remoteBaseUrl).toString();
      if (/^https?:\/\//i.test(resolved)) {
        return resolved;
      }
    } catch {
      return undefined;
    }
  }
  if (ctx?.baseFilePath || ctx?.localRootPath) {
    const cleanHref = href.split('#')[0].split('?')[0].trim();
    if (cleanHref) {
      return `在文件管理器中定位：${cleanHref}`;
    }
  }
  return undefined;
}
