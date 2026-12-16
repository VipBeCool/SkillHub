import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FileCode, Globe, Edit2, Save, Loader2, Sparkles, Star } from "lucide-react";
import { Tooltip } from '../ui/Tooltip';
import { TranslationToolbar, useDocumentTranslation } from '../ui/TranslationToolbar';
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import { showToast } from '../ui/Toast';
import { Skill } from "../../types";
import { getSkillFolderPath } from "../../utils/skillPath";
import {
  getMarkdownLinkTitle,
  handleMarkdownLinkClick,
  MarkdownLinkContext,
} from "../../utils/markdownLink";

interface SkillFile {
  name: string;
  content: string;
  absolute_path: string;
}

interface SkillDetailPageProps {
  skillId: string;
  onGeneratePrompt?: (skill: Skill) => void;
  onFavoriteChange?: (skillId: string, isFavorite: boolean) => void;
}

export function SkillDetailPage({ skillId, onGeneratePrompt, onFavoriteChange }: SkillDetailPageProps) {
  const [skill, setSkill] = useState<Skill | null>(null);
  const [content, setContent] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const [isEditing, setIsEditing] = useState(false);
  const [editContent, setEditContent] = useState<string>("");
  const [saving, setSaving] = useState(false);

  const [files, setFiles] = useState<SkillFile[]>([]);
  const [activeFile, setActiveFile] = useState<string>("");
  const contentScrollRef = useRef<HTMLDivElement>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);

  // 动态自适应 textarea 高度（随内容输入自动撑开，确保全部内容完整展示，外层顺畅滚动）
  const adjustTextareaHeight = useCallback(() => {
    const el = editTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const targetH = Math.max(el.scrollHeight, 500);
    el.style.height = `${targetH}px`;
  }, []);

  useLayoutEffect(() => {
    if (isEditing) {
      adjustTextareaHeight();
      const rafId = requestAnimationFrame(adjustTextareaHeight);
      const timer = setTimeout(adjustTextareaHeight, 60);
      return () => {
        cancelAnimationFrame(rafId);
        clearTimeout(timer);
      };
    }
  }, [editContent, isEditing, adjustTextareaHeight]);

  // 去除 YAML Frontmatter 后的纯净 Markdown 正文，供展示与翻译共用
  const cleanContent = useMemo(
    () => (content ? content.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\r?\n?/, "") : ""),
    [content]
  );

  // 统一文档翻译状态（支持手动触发、停止与一键恢复原文，切换技能/文件自动重置）
  const {
    selectedLang,
    activeLang,
    cachedLangs,
    isTranslating,
    displayedText: displayedContent,
    handleSelectLang,
    handleTranslate,
    handleStop: handleStopTranslate,
    handleRestoreOriginal,
  } = useDocumentTranslation({
    sourceText: cleanContent,
    resetKey: `${skillId}::${activeFile}`,
  });

  // TOC 状态
  const [headings, setHeadings] = useState<{ id: string, text: string, level: number }[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [isTocHovered, setIsTocHovered] = useState(false);

  // 基于 DOM 真实渲染提取标题，确保与页面 100% 对应，不论是原文还是多语言译文
  useEffect(() => {
    const timer = setTimeout(() => {
      if (!contentScrollRef.current) return;
      const container = contentScrollRef.current;
      const elements = container.querySelectorAll<HTMLElement>('.prose h1, .prose h2, .prose h3, .prose h4, .prose h5, .prose h6');
      const list: { id: string; text: string; level: number }[] = [];
      elements.forEach((el, index) => {
        const id = `toc-heading-${index}`;
        el.id = id;
        el.classList.add('scroll-mt-4');
        const level = parseInt(el.tagName.replace('H', ''), 10) || 2;
        list.push({
          id,
          text: el.innerText.trim(),
          level
        });
      });
      setHeadings(list);
    }, 60);
    return () => clearTimeout(timer);
  }, [displayedContent, activeFile, isEditing]);

  const isClickScrollingRef = useRef(false);

  // 处理滚动联动（触底感知与视口倒序匹配，解决页面底部标题无法选中的顽疾）
  const handleScroll = useCallback(() => {
    if (!contentScrollRef.current || headings.length === 0) return;
    if (isClickScrollingRef.current) return;
    
    const container = contentScrollRef.current;
    const scrollBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
    
    // 1. 触底检测（距离最底部小于 45px）
    if (scrollBottom < 45) {
      const containerRect = container.getBoundingClientRect();
      for (let i = headings.length - 1; i >= 0; i--) {
        const el = document.getElementById(headings[i].id);
        if (el) {
          const rect = el.getBoundingClientRect();
          if (rect.top < containerRect.bottom - 30) {
            setActiveId(headings[i].id);
            return;
          }
        }
      }
      setActiveId(headings[headings.length - 1].id);
      return;
    }

    // 2. 常规顶部阈值检测
    const containerTop = container.getBoundingClientRect().top;
    const threshold = containerTop + 90;
    
    let currentActive = headings[0].id;
    for (const h of headings) {
      const el = document.getElementById(h.id);
      if (el) {
        const top = el.getBoundingClientRect().top;
        if (top <= threshold) {
          currentActive = h.id;
        } else {
          break;
        }
      }
    }
    setActiveId(currentActive);
  }, [headings]);

  // 初始化或 headings 变动时，默认选中
  useEffect(() => {
    if (headings.length > 0) {
      setTimeout(() => {
        handleScroll();
      }, 50);
    }
  }, [headings, handleScroll]);

  // 加载 skill 基本信息
  useEffect(() => {
    if (!skillId) return;
    const fetchSkill = async () => {
      try {
        const skillsData = await invoke<Skill[]>("get_skills");
        const found = skillsData.find(s => s.id === skillId);
        if (found) {
          setSkill(found);
        }
      } catch (e) {
        console.error("Failed to load skill", e);
      }
    };
    fetchSkill();
  }, [skillId]);

  useEffect(() => {
    if (skill) {
      const loadContent = async () => {
        setLoading(true);
        try {
          if (skill.source_type === 'online') {
            setFiles([]);
            const url = skill.online_url || skill.local_path;
            setContent(`这是一个线上收藏的技能，未将任何文件下载到本地。\n\n请点击链接访问：\n[${url}](${url})`);
            setEditContent("");
          } else {
            const filesData = await invoke<SkillFile[]>("get_skill_files", { path: skill.local_path });
            setFiles(filesData);
            
            if (filesData.length > 0) {
              setActiveFile(filesData[0].name);
              setContent(filesData[0].content);
              setEditContent(filesData[0].content);
            } else {
              setContent("*未找到任何核心文档 (README.md, SKILL.md 等)*");
              setEditContent("");
            }
          }
        } catch (e) {
          console.error(e);
          setContent(`*加载内容失败： ${skill.name}*\n\n\`\`\`\n${e}\n\`\`\``);
        } finally {
          setLoading(false);
        }
      };
      loadContent();
    }
  }, [skill?.id, skill?.local_path, skill?.source_type, skill?.online_url]);

  const handleTabChange = (filename: string) => {
    setActiveFile(filename);
    const file = files.find(f => f.name === filename);
    const text = file ? file.content : "";
    setContent(text);
    setEditContent(text);
    setIsEditing(false);
  };

  const handleSave = async () => {
    if (!skill) return;
    const activeFileData = files.find(f => f.name === activeFile);
    if (!activeFileData) return;
    
    setSaving(true);
    try {
      await invoke("save_skill_file_by_path", { absolutePath: activeFileData.absolute_path, content: editContent });
      setFiles(prev => prev.map(f => f.name === activeFile ? { ...f, content: editContent } : f));
      setContent(editContent);
      setIsEditing(false);
      showToast("保存成功", "success");
    } catch (e) {
      console.error(e);
      showToast(`保存失败: ${e}`, "error");
    } finally {
      setSaving(false);
    }
  };

  if (!skill) {
    return (
      <div className="flex-1 flex items-center justify-center h-full bg-white">
        <Loader2 className="w-8 h-8 text-[var(--color-primary)] animate-spin opacity-50" />
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col h-full min-w-0 bg-white relative">
      <div className="h-12 px-6 border-b border-[var(--color-border)] shrink-0 flex items-center justify-between gap-3 bg-white">
        <div className="flex items-center space-x-2.5 min-w-0 flex-1">
          <div className={`shrink-0 w-7 h-7 rounded-lg flex items-center justify-center ${
            skill.source_type === 'online'
              ? 'bg-emerald-500/10 text-emerald-600'
              : skill.source_type === 'github'
                ? 'bg-[#0066FF]/10 text-[#0066FF]'
                : 'bg-[#86868B]/10 text-[#86868B]'
          }`}>
            {skill.source_type === 'online' ? <Globe className="w-4 h-4" /> : <FileCode className="w-4 h-4" />}
          </div>
          <div className="flex items-center gap-1.5 min-w-0 py-0.5">
            <h2 className="text-[16px] font-semibold text-[var(--foreground)] leading-normal truncate">{skill.name}</h2>
            <Tooltip content={skill.is_favorite ? "取消星标" : "星标"}>
              <button
                type="button"
                onClick={async () => {
                  const prevVal = skill.is_favorite;
                  const nextVal = !prevVal;
                  // 立即乐观更新详情页与全局列表星标状态
                  setSkill(prev => prev ? { ...prev, is_favorite: nextVal } : prev);
                  onFavoriteChange?.(skill.id, nextVal);
                  try {
                    await invoke("toggle_skill_favorite", { id: skill.id });
                  } catch (e) {
                    setSkill(prev => prev ? { ...prev, is_favorite: prevVal } : prev);
                    onFavoriteChange?.(skill.id, prevVal);
                    showToast(`操作失败: ${e}`, "error");
                  }
                }}
                className={`w-7 h-7 flex items-center justify-center rounded-lg shrink-0 transition-[transform,background-color] duration-150 active:scale-90 cursor-pointer ${
                  skill.is_favorite
                    ? 'text-amber-500 hover:bg-amber-50'
                    : 'text-[var(--color-muted)] hover:text-amber-500 hover:bg-amber-50'
                }`}
              >
                <Star className={`w-4 h-4 ${skill.is_favorite ? 'fill-amber-500 text-amber-500' : ''}`} />
              </button>
            </Tooltip>
          </div>
        </div>
        <div className="flex items-center shrink-0 gap-1">
          {!isEditing ? (
            <>
              {/* 统一翻译工具栏：手动选语种 + 触发翻译 / 停止 / 一键查看原文 */}
              {cleanContent && (
                <TranslationToolbar
                  selectedLang={selectedLang}
                  activeLang={activeLang}
                  cachedLangs={cachedLangs}
                  isTranslating={isTranslating}
                  onSelectLang={handleSelectLang}
                  onTranslate={handleTranslate}
                  onStop={handleStopTranslate}
                  onRestoreOriginal={handleRestoreOriginal}
                />
              )}

              <Tooltip content="智能引用提示词">
                <button
                  onClick={() => onGeneratePrompt?.(skill)}
                  disabled={!onGeneratePrompt}
                  className="p-1.5 rounded-lg text-[var(--color-muted)] hover:bg-[var(--color-primary)]/10 hover:text-[var(--color-primary)] transition-colors disabled:opacity-30"
                >
                  <Sparkles className="w-4 h-4" />
                </button>
              </Tooltip>
              <Tooltip content="编辑文档">
                <button 
                  onClick={() => {
                    handleRestoreOriginal();
                    setEditContent(content);
                    setIsEditing(true);
                  }} 
                  className="p-1.5 rounded-lg text-[var(--color-muted)] hover:bg-[var(--color-primary)]/10 hover:text-[var(--color-primary)] transition-colors"
                >
                  <Edit2 className="w-4 h-4" />
                </button>
              </Tooltip>
            </>
          ) : (
            <div className="flex items-center space-x-2">
              <button 
                onClick={() => {
                  setIsEditing(false);
                  setEditContent(content);
                }} 
                className="px-2.5 py-1 rounded-md text-[12px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-all cursor-pointer"
              >
                取消
              </button>
              <button 
                onClick={handleSave} 
                disabled={saving} 
                className="flex items-center space-x-1 bg-[var(--color-primary)] text-white px-2.5 py-1 rounded-md text-[12px] font-medium hover:bg-[var(--color-primary-hover)] shadow-sm shadow-blue-500/20 transition-all disabled:opacity-50 cursor-pointer"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                <span>保存</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 内容展示区包裹容器：建立独立的定位上下文，严格位于顶栏红线下方 */}
      <div className="flex-1 relative min-h-0 flex flex-col overflow-hidden">
        {/* TOC 侧边导航指示器：下移至正文右侧舒适视野区，支持长章节多标题自适应 */}
        {headings.length > 0 && !isEditing && (
          <div className="absolute right-3 top-36 bottom-8 z-20 pointer-events-none flex flex-col justify-start items-end">
            <div 
              data-toc-nav="true"
              className="pointer-events-auto flex flex-col items-end max-h-full min-h-0"
              onMouseEnter={() => setIsTocHovered(true)}
              onMouseLeave={() => setIsTocHovered(false)}
            >
              <div className={`flex flex-col transition-all duration-200 max-h-full min-h-0 ${
                isTocHovered 
                  ? 'bg-white/95 backdrop-blur-md rounded-xl p-3.5 shadow-xl border border-[var(--color-border)] w-72 flex flex-col' 
                  : `w-9 py-2 px-1 items-end border border-transparent shadow-none bg-transparent overflow-y-auto no-scrollbar ${
                      headings.length > 60 ? 'gap-1' : headings.length > 35 ? 'gap-1.5' : 'gap-2.5'
                    }`
              }`}>
                {isTocHovered ? (
                   <div className="flex-1 min-h-0 w-full overflow-y-auto overflow-x-hidden space-y-0.5 custom-scrollbar pr-1">
                      <div className="flex items-center justify-between text-[11px] font-semibold text-[var(--color-muted)] uppercase tracking-wider mb-2 px-1">
                        <span>大纲导航</span>
                        <span className="text-[10px] opacity-70 font-normal">{headings.length} 节</span>
                      </div>
                    {headings.map(h => (
                      <button
                        key={h.id}
                        onClick={() => {
                          setActiveId(h.id);
                          isClickScrollingRef.current = true;
                          const el = document.getElementById(h.id);
                          if (el && contentScrollRef.current) {
                            const container = contentScrollRef.current;
                            const topPos = el.offsetTop - 20;
                            container.scrollTo({ top: topPos, behavior: 'smooth' });
                          }
                          setTimeout(() => {
                            isClickScrollingRef.current = false;
                          }, 650);
                        }}
                        className={`w-full text-left truncate px-2 py-1.5 rounded-lg text-[12px] transition-colors ${activeId === h.id ? 'text-[var(--color-primary)] bg-[var(--color-primary)]/10 font-medium' : 'text-[var(--foreground)] hover:bg-black/5'}`}
                        style={{ paddingLeft: `${(h.level - 1) * 12 + 8}px` }}
                      >
                        {h.text}
                      </button>
                    ))}
                 </div>
              ) : (
                  headings.map(h => (
                    <Tooltip key={h.id} content={h.text} side="left">
                      <div 
                        className={`h-[2px] rounded-full transition-all duration-200 cursor-pointer ${
                          h.level === 1 
                            ? (activeId === h.id ? 'w-6' : 'w-5') 
                            : h.level === 2 
                            ? (activeId === h.id ? 'w-5' : 'w-4') 
                            : h.level === 3 
                            ? (activeId === h.id ? 'w-4' : 'w-3') 
                            : (activeId === h.id ? 'w-3.5' : 'w-2.5')
                        } ${activeId === h.id ? 'bg-[var(--color-primary)] shadow-[0_0_4px_rgba(2,74,216,0.35)]' : 'bg-gray-300 hover:bg-gray-400'}`}
                      />
                    </Tooltip>
                  ))
               )}
            </div>
          </div>
        </div>
      )}

      <div 
        className="flex-1 overflow-y-auto pt-4 pb-48 relative flex flex-col px-6 sm:px-8 xl:px-[100px] hover-scrollbar" 
        ref={contentScrollRef} 
        onScroll={handleScroll}
        onMouseEnter={e => e.currentTarget.style.setProperty('--scroll-thumb-color', 'var(--scrollbar-thumb-base)')}
        onMouseLeave={e => e.currentTarget.style.setProperty('--scroll-thumb-color', 'transparent')}
      >
        {(!loading && !isEditing && files.length > 1) && (
          <div className="mb-8 shrink-0 w-full overflow-hidden">
            <div className="flex space-x-1.5 overflow-x-auto [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none] w-full p-1 bg-black/5 rounded-lg border border-black/5">
              {files.map(f => (
                <button 
                  key={f.name}
                  onClick={() => handleTabChange(f.name)}
                  className={`px-3 py-1 text-[13px] transition-all rounded-md whitespace-nowrap outline-none ${
                    activeFile === f.name 
                      ? 'bg-white text-[var(--foreground)] font-medium border border-black/5 shadow-sm' 
                      : 'text-[var(--color-muted)] hover:bg-black/5 hover:text-[var(--foreground)]'
                  }`}
                >
                  {f.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex items-center justify-center flex-1">
            <Loader2 className="w-8 h-8 text-[var(--color-primary)] animate-spin opacity-50" />
          </div>
        ) : isEditing ? (
          <div className="w-full flex flex-col animate-in fade-in duration-200 pb-32">
            <textarea 
              ref={editTextareaRef}
              value={editContent}
              onChange={(e) => {
                setEditContent(e.target.value);
                adjustTextareaHeight();
              }}
              onInput={adjustTextareaHeight}
              className="w-full bg-transparent border-0 outline-none p-0 resize-none font-mono text-[14px] text-[var(--foreground)] leading-relaxed placeholder:text-[var(--color-muted)]/40 overflow-y-auto hover-scrollbar"
              placeholder="在此编写您的 Markdown 文档..."
              style={{ minHeight: "500px" }}
            />
          </div>
        ) : (
          <div className="w-full">
            {(() => {
              const linkCtx: MarkdownLinkContext = {
                baseFilePath: files.find(f => f.name === activeFile)?.absolute_path,
                localRootPath: skill.source_type === 'online' ? undefined : getSkillFolderPath(skill),
                remoteBaseUrl: skill.source_type === 'online' ? (skill.online_url || undefined) : undefined,
                onOpenLocalFile: (targetPath) => {
                  const matched = files.find(f => f.absolute_path === targetPath);
                  if (matched) {
                    handleTabChange(matched.name);
                    return true;
                  }
                  return false;
                },
              };
              return (
                <div
                  key={activeLang || 'original'}
                  className="prose max-w-none prose-headings:text-left prose-a:text-[#024ad8] prose-p:leading-relaxed pb-12"
                >
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    rehypePlugins={[rehypeRaw]}
                    components={{
                      a: ({ href, children, ...props }) => (
                        <a
                          {...props}
                          href={href}
                          title={getMarkdownLinkTitle(href, linkCtx)}
                          onClick={(e) => {
                            void handleMarkdownLinkClick(e, href, linkCtx);
                          }}
                        >
                          {children}
                        </a>
                      ),
                    }}
                  >
                    {displayedContent}
                  </ReactMarkdown>
                </div>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  </div>
);
}
