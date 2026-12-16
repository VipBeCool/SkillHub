import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Globe, X, HardDrive, Link as LinkIcon, Copy, FileOutput, AlertTriangle, Store, ChevronRight, ArrowUpRight, ArrowLeft } from "lucide-react";
import { Tooltip } from '../ui/Tooltip';
import { showToast } from "../ui/Toast";
import { GithubIcon } from "../search/SearchModal";

interface AddRepositoryDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  onOpenResourceHub?: () => void;
  onCloningStart?: (path: string, name: string) => void;
  onCloningSuccess?: (path: string) => void;
  onCloningError?: (path: string, err: any) => void;
  defaultTab?: "local" | "github" | "online" | null;
  defaultTargetDir?: string | null;
  defaultSourceDirId?: string;
  defaultWorkspaceLabel?: string | null;
  existingRepoNames?: string[];
}


// 从 URL 中尝试提取技能名称
function guessNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 0) return "";
    const last = parts[parts.length - 1];
    // 去掉 .md / .git 后缀
    return last.replace(/\.(md|mdx|git)$/i, "").replace(/[-_]/g, " ");
  } catch {
    return "";
  }
}

// 规范化清洗用户输入的 Git 仓库链接，支持剥离 git clone 前缀、网页目录等
export function sanitizeGitUrl(input: string): { url: string; repoName: string } {
  let clean = (input || "").trim();
  clean = clean.replace(/^(git\s+clone\s+)+/i, "").trim();
  clean = clean.replace(/^['"]|['"]$/g, "").trim();

  if (!clean) return { url: "", repoName: "" };

  if (/^github\.com[\/:].+/i.test(clean)) {
    clean = "https://" + clean.replace(/^github\.com:/, "github.com/");
  }

  const ghMatch = clean.match(/^(https?:\/\/[^\/]+\/([^\/]+)\/([^\/]+))(\/(tree|blob)\/.*)?$/i);
  if (ghMatch) {
    const rawRepo = ghMatch[3].replace(/\.git$/i, "").trim();
    const standardUrl = `${ghMatch[1].replace(/\.git$/i, "")}.git`;
    return { url: standardUrl, repoName: rawRepo || "repo" };
  }

  const sshMatch = clean.match(/^git@[^:]+:([^\/]+)\/([^\/]+?)(\.git)?$/i);
  if (sshMatch) {
    const repoName = sshMatch[2].replace(/\.git$/i, "").trim();
    return { url: clean, repoName: repoName || "repo" };
  }

  const segments = clean.split("/").filter(Boolean);
  const last = segments.pop() || "repo";
  const repoName = last.replace(/\.git$/i, "").trim();
  return { url: clean, repoName: repoName || "repo" };
}

function computePreviewFolderName(baseName: string, existingNames?: string[]): string {
  if (!baseName) return "repo";
  const existingSet = new Set((existingNames || []).map(n => n.toLowerCase()));
  if (!existingSet.has(baseName.toLowerCase())) return baseName;
  let counter = 1;
  while (existingSet.has(`${baseName}-${counter}`.toLowerCase())) {
    counter += 1;
  }
  return `${baseName}-${counter}`;
}

export function AddRepositoryDialog({
  isOpen,
  onClose,
  onSuccess,
  onOpenResourceHub,
  onCloningStart,
  onCloningSuccess,
  onCloningError,
  defaultTab,
  defaultTargetDir,
  defaultSourceDirId,
  defaultWorkspaceLabel,
  existingRepoNames,
}: AddRepositoryDialogProps) {
  const [step, setStep] = useState<"select" | "form">("select");
  const [tab, setTab] = useState<"local" | "github" | "online">("local");
  const [loading, setLoading] = useState(false);
  
  // Local state
  const [localPath, setLocalPath] = useState("");
  const [strategy, setStrategy] = useState<"link" | "copy" | "move">("copy");
  const [localTargetDir, setLocalTargetDir] = useState("");

  // GitHub state
  const [githubUrl, setGithubUrl] = useState("");
  const [githubTargetDir, setGithubTargetDir] = useState("");

  // Online state
  const [onlineUrl, setOnlineUrl] = useState("");
  const [onlineName, setOnlineName] = useState("");
  const [urlAutoNamed, setUrlAutoNamed] = useState(false); // 是否由 URL 自动填充了名称

  // 重复检测
  const localDirName = localPath ? localPath.split(/[/\\]/).filter(Boolean).pop() || "" : "";
  const isLocalDuplicate = Boolean(
    tab === "local" &&
    (strategy === "copy" || strategy === "move") &&
    localDirName &&
    existingRepoNames?.some(n => n.toLowerCase() === localDirName.toLowerCase())
  );

  const { repoName: githubRepoName } = sanitizeGitUrl(githubUrl);
  const isGithubDuplicate = Boolean(
    tab === "github" &&
    githubRepoName &&
    existingRepoNames?.some(n => n.toLowerCase() === githubRepoName.toLowerCase())
  );
  const previewGithubFolderName = computePreviewFolderName(githubRepoName || "repo", existingRepoNames);

  useEffect(() => {
    if (isOpen) {
      // 每次打开弹窗时，清空之前残留的表单状态
      setLocalPath("");
      setGithubUrl("");
      setOnlineUrl("");
      setOnlineName("");
      setUrlAutoNamed(false);

      if (defaultTab) {
        setTab(defaultTab);
        setStep("form");
      } else {
        setStep("select");
      }
      
      if (defaultTargetDir) {
         setLocalTargetDir(defaultTargetDir);
         setGithubTargetDir(defaultTargetDir);
      } else {
         setLocalTargetDir("");
         setGithubTargetDir("");
      }
    }
  }, [isOpen, defaultTab, defaultTargetDir]);

  // 支持按 Esc 快捷关闭弹窗（提交克隆/导入过程中暂不中断）
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !loading) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, loading, onClose]);

  if (!isOpen) return null;

  const handleSelectType = (type: "local" | "github" | "online") => {
    setTab(type);
    setStep("form");
  };

  const handleBrowseLocal = async () => {
    try {
      const selected = await open({ directory: true, multiple: false });
      if (selected && typeof selected === "string") setLocalPath(selected);
    } catch (e) { console.error(e); }
  };


  const handleOnlineUrlChange = (url: string) => {
    setOnlineUrl(url);
    // 如果名称还没被手动编辑过，自动从 URL 推断
    if (!urlAutoNamed || !onlineName) {
      const guessed = guessNameFromUrl(url);
      if (guessed) {
        setOnlineName(guessed);
        setUrlAutoNamed(true);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      if (tab === "local") {
        await invoke("import_local_skills_to_workspace", {
          path: localPath,
          strategy: strategy,
          targetDir: (strategy === "copy" || strategy === "move") ? localTargetDir : null,
          sourceDirId: defaultSourceDirId || ""
        });
        onSuccess();
        onClose();
        setLoading(false);
        setTimeout(() => setStep("select"), 300);
      } else if (tab === "online") {
        // 线上收藏：直接存 URL，不下载
        const sourceDirId = defaultSourceDirId || "";
        await invoke("add_online_skill", {
          url: onlineUrl,
          name: onlineName.trim() || onlineUrl,
          description: "",
          sourceDirId: sourceDirId,
        });
        showToast(`「${onlineName || onlineUrl}」已收藏`);
        onSuccess();
        onClose();
        // 重置表单
        setOnlineUrl(""); setOnlineName(""); setUrlAutoNamed(false);
        setTimeout(() => setStep("select"), 300);
      } else {
        // GitHub 克隆：先经后端校验是否同一仓库重复克隆，跨仓库撞名时自动追加 -1 / -2 后缀
        const { url: cloneUrl, repoName } = sanitizeGitUrl(githubUrl);
        const targetSourceDirId = defaultSourceDirId || "";
        const resolvedFolderName = await invoke<string>("resolve_github_clone_target", {
          url: cloneUrl,
          workspaceDir: githubTargetDir,
          repoName,
          sourceDirId: targetSourceDirId,
        });
        const finalTargetDir = `${githubTargetDir}/${resolvedFolderName}`.replace(/\\/g, '/').replace(/\/{2,}/g, '/');

        // 1. 触发主界面卡片 loading 状态
        onCloningStart?.(finalTargetDir, resolvedFolderName);
        showToast(`正在拉取「${resolvedFolderName}」...`);

        // 2. 立即关闭弹窗并重置状态，不阻塞用户操作
        onClose();
        setGithubUrl("");
        setLoading(false);
        setTimeout(() => setStep("select"), 300);

        // 3. 后台异步执行克隆任务
        invoke("import_github_skills_to_workspace", {
          url: cloneUrl,
          targetDir: finalTargetDir,
          sourceDirId: targetSourceDirId,
        }).then(() => {
          onCloningSuccess?.(finalTargetDir);
          showToast(`已成功拉取技能库: ${resolvedFolderName}`, 'success');
          onSuccess();
        }).catch(err => {
          onCloningError?.(finalTargetDir, err);
          showToast(String(err), 'error');
        });
        
        return;
      }
    } catch (err) {
      const errMsg = String(err);
      showToast(errMsg.includes("仓库") ? errMsg : `导入出错: ${errMsg}`, 'error');
      console.error(err);
      setLoading(false);
    }
  };


  const submitDisabled =
    loading ||
    (tab === "local" && (!localPath || isLocalDuplicate)) ||
    (tab === "local" && (strategy === "copy" || strategy === "move") && !localTargetDir) ||
    (tab === "github" && (!githubUrl || !githubTargetDir)) ||
    (tab === "online" && !onlineUrl);

  const titleMap = {
    select: "添加技能",
    form: tab === "local" ? "导入本地技能" : tab === "github" ? "克隆 GitHub 技能库" : "收藏线上技能",
  };

  const manualImportOptions: Array<{
    type: "github" | "local" | "online";
    title: string;
    description: string;
    icon: React.ReactNode;
  }> = [
    {
      type: "github",
      title: "克隆 GitHub 技能库",
      description: "输入 GitHub 仓库链接，后台自动克隆并提取可用技能",
      icon: <GithubIcon className="w-[18px] h-[18px]" />,
    },
    {
      type: "local",
      title: "导入本地技能",
      description: "选择本地文件夹，自动扫描单个技能或技能包",
      icon: <HardDrive className="w-[18px] h-[18px]" />,
    },
    {
      type: "online",
      title: "收藏线上地址",
      description: "保存任意公开链接，零磁盘占用，随时生成引用提示词",
      icon: <Globe className="w-[18px] h-[18px]" />,
    },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 modal-backdrop transition-opacity" onClick={onClose} />
      <div className="modal-glass rounded-2xl w-full max-w-[440px] overflow-hidden flex flex-col relative transition-all duration-300">
        
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[var(--color-border)] flex items-center justify-between gap-2 relative">
          <div className="flex items-center gap-1.5 flex-1 min-w-0">
            {step === "form" && (
              <Tooltip content="返回上一步" side="bottom">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => setStep("select")}
                  aria-label="返回上一步"
                  className="-ml-1.5 p-1.5 rounded-lg text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 disabled:opacity-40 transition-colors cursor-pointer shrink-0"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
              </Tooltip>
            )}
            <h2 className="text-[15px] font-semibold text-[var(--foreground)] truncate">
              {titleMap[step]}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="relative">
          
          {/* Step 1: Selection View */}
          {step === "select" && (
            <div className="p-4 space-y-2 animate-in fade-in slide-in-from-bottom-4 duration-300">
              {onOpenResourceHub && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenResourceHub();
                    }}
                    className="w-full text-left group flex items-center gap-3.5 px-3.5 py-3 rounded-xl bg-blue-500/[0.045] hover:bg-blue-500/[0.085] border border-blue-500/15 hover:border-blue-500/30 transition-all cursor-pointer"
                  >
                    <div className="w-9 h-9 rounded-lg bg-blue-500/12 text-blue-600 flex items-center justify-center shrink-0">
                      <Store className="w-[18px] h-[18px]" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="text-[13.5px] font-semibold text-[var(--foreground)] group-hover:text-blue-600 transition-colors">
                        前往资源社区
                      </h3>
                      <p className="text-[11.5px] text-[var(--color-muted)] mt-0.5 leading-snug">
                        浏览精选技能、热门榜单与订阅仓库，一键安装到本地
                      </p>
                    </div>
                    <ArrowUpRight className="w-4 h-4 text-blue-500/70 group-hover:text-blue-600 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 transition-all shrink-0" />
                  </button>

                  <div className="px-1 pt-2 pb-0.5 text-[11px] font-medium text-[var(--color-muted)]">
                    手动导入
                  </div>
                </>
              )}

              <div className="space-y-1.5">
                {manualImportOptions.map((opt) => (
                  <button
                    key={opt.type}
                    type="button"
                    onClick={() => handleSelectType(opt.type)}
                    className="w-full text-left group flex items-center gap-3.5 px-3.5 py-2.5 rounded-xl bg-black/[0.02] hover:bg-blue-500/[0.045] border border-black/[0.06] hover:border-blue-500/25 transition-all cursor-pointer"
                  >
                    <div className="w-9 h-9 rounded-lg bg-black/[0.045] text-[var(--foreground)]/75 group-hover:bg-blue-500/10 group-hover:text-blue-600 flex items-center justify-center shrink-0 transition-colors">
                      {opt.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <h3 className="text-[13.5px] font-semibold text-[var(--foreground)] group-hover:text-blue-600 transition-colors">
                        {opt.title}
                      </h3>
                      <p className="text-[11.5px] text-[var(--color-muted)] mt-0.5 leading-snug">
                        {opt.description}
                      </p>
                    </div>
                    <ChevronRight className="w-4 h-4 text-black/25 group-hover:text-blue-500 group-hover:translate-x-0.5 transition-all shrink-0" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Step 2: Form View */}
          {step === "form" && (
            <form onSubmit={handleSubmit} className="p-6 flex flex-col space-y-4 animate-in fade-in slide-in-from-right-8 duration-300">
              
              {/* 顶部目标技能库提示 */}
              {defaultWorkspaceLabel && (
                <div className="flex items-center p-2.5 bg-[var(--color-primary)]/5 border border-[var(--color-primary)]/20 rounded-lg -mt-2 mb-2">
                  <div className="w-6 h-6 rounded-md bg-[var(--color-primary)]/10 flex items-center justify-center shrink-0 mr-2.5">
                    <svg className="w-3.5 h-3.5 text-[var(--color-primary)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-[11px] text-[var(--color-primary)]/70 font-medium leading-none mb-1">将导入至技能库</p>
                    <p className="text-[13px] font-medium text-[var(--color-primary)] truncate leading-none">
                      {defaultWorkspaceLabel} <span className="text-[11px] opacity-70 font-normal ml-1">({defaultTargetDir})</span>
                    </p>
                  </div>
                </div>
              )}

              {tab === "local" ? (
                <>
                  <div className="space-y-2">
                    <label className="text-sm font-medium text-[var(--foreground)]">选择要导入的技能</label>
                    <div className="flex space-x-2">
                      <input
                        type="text"
                        required
                        readOnly
                        value={localPath}
                        placeholder="导入技能所在的文件夹"
                        className="input-field flex-1"
                      />
                      <button type="button" onClick={handleBrowseLocal} className="px-2.5 py-0.5 rounded-md border border-[var(--color-border)] bg-white text-[12px] font-medium hover:bg-black/5 transition-colors">
                        浏览
                      </button>
                    </div>
                    {isLocalDuplicate && (
                      <div className="flex items-center space-x-2 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-800 text-[12px] animate-in fade-in duration-200">
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                        <span>当前技能库中已存在同名技能包「{localDirName}」，已阻止重复导入</span>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <label className="text-sm font-medium text-[var(--foreground)]">导入策略</label>
                    <div className="grid grid-cols-3 gap-2 mt-1">
                      <button type="button" onClick={() => setStrategy("copy")}
                        className={`flex flex-col items-center justify-center py-2 px-2 rounded-md border transition-all ${strategy === "copy" ? "bg-blue-50 border-blue-200 text-blue-600" : "bg-transparent border-[var(--color-border)] text-[var(--color-muted)] hover:bg-black/5"}`}>
                        <Copy className="w-4 h-4 mb-1.5" />
                        <span className="text-[11px] font-semibold">复制导入</span>
                      </button>
                      <button type="button" onClick={() => setStrategy("move")}
                        className={`flex flex-col items-center justify-center py-2 px-2 rounded-md border transition-all ${strategy === "move" ? "bg-blue-50 border-blue-200 text-blue-600" : "bg-transparent border-[var(--color-border)] text-[var(--color-muted)] hover:bg-black/5"}`}>
                        <FileOutput className="w-4 h-4 mb-1.5" />
                        <span className="text-[11px] font-semibold">剪切导入</span>
                      </button>
                      <button type="button" onClick={() => setStrategy("link")}
                        className={`flex flex-col items-center justify-center py-2 px-2 rounded-md border transition-all ${strategy === "link" ? "bg-blue-50 border-blue-200 text-blue-600" : "bg-transparent border-[var(--color-border)] text-[var(--color-muted)] hover:bg-black/5"}`}>
                        <LinkIcon className="w-4 h-4 mb-1.5" />
                        <span className="text-[11px] font-semibold">原址引用</span>
                      </button>
                    </div>
                    <div className="text-[11px] mt-2 leading-relaxed bg-blue-50/50 text-blue-800 p-2.5 rounded-md border border-blue-100">
                      {strategy === "link" && <><span className="font-semibold text-blue-900">仅挂载读取：</span>保持你上面选择的文件夹在原地不动。</>}
                      {strategy === "copy" && <><span className="font-semibold text-blue-900">创建副本：</span>将上面选中的源文件夹安全复制到顶部的「目标技能库」中，保留双份。</>}
                      {strategy === "move" && <><span className="font-semibold text-blue-900">物理转移：</span>将上面选中的源文件夹直接剪切到顶部的「目标技能库」中，节约空间。</>}
                    </div>
                  </div>

                </>
              ) : tab === "online" ? (
                <>
                  {/* URL 输入 */}
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium text-[var(--foreground)]">技能地址</label>
                    <input
                      type="url"
                      required
                      value={onlineUrl}
                      onChange={(e) => handleOnlineUrlChange(e.target.value)}
                      placeholder="https://github.com/user/repo/blob/main/SKILL.md"
                      className="input-field w-full"
                    />
                    <p className="text-[11px] text-[var(--color-muted)]">支持 GitHub 文件/目录/仓库链接，或任意公开 URL</p>
                  </div>

                  {/* 技能名称 */}
                  <div className="space-y-1.5">
                    <label className="text-sm font-medium text-[var(--foreground)]">技能名称</label>
                    <input
                      type="text"
                      required
                      value={onlineName}
                      onChange={(e) => { setOnlineName(e.target.value); setUrlAutoNamed(false); }}
                      placeholder="技能名称（可自动从 URL 解析）"
                      className="input-field w-full"
                    />
                  </div>

                  {/* 说明 */}
                  <div className="flex items-start space-x-2.5 p-3 bg-amber-50 border border-amber-200 rounded-lg">
                    <AlertTriangle className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                    <div className="flex-1 min-w-0">
                      <p className="text-[12px] font-medium text-amber-800">关于线上收藏</p>
                      <p className="text-[11px] text-amber-700 mt-0.5 leading-relaxed">
                        线上模式仅保存地址，不下载文件，零磁盘占用，无法同步至 AI Agent，但可用于生成引用提示词。<br/>
                        如需完整功能或管理整个仓库，建议使用「克隆 GitHub 技能库」。
                      </p>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-2">
                    <label className="text-sm font-medium text-[var(--foreground)]">GitHub 存储库链接</label>
                    <input
                      type="url"
                      required
                      value={githubUrl}
                      onChange={(e) => setGithubUrl(e.target.value)}
                      placeholder="https://github.com/user/repo.git"
                      className="input-field w-full"
                    />
                  </div>

                  {githubUrl && githubTargetDir && (
                    <div className="mt-1 p-2.5 bg-blue-50/80 rounded-lg border border-blue-100 flex items-start space-x-2.5 animate-in fade-in zoom-in-95 duration-200">
                      <GithubIcon className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
                      <div className="flex-1 min-w-0">
                        <p className="text-[12px] font-medium text-blue-900 mb-0.5">将克隆至：</p>
                        <Tooltip content={`${githubTargetDir.replace(/\\/g, '/')}/${previewGithubFolderName}`}>
                          <p className="text-[11px] font-mono text-blue-700/90 truncate cursor-default">
                            {githubTargetDir.replace(/\\/g, '/')}/{previewGithubFolderName}
                          </p>
                        </Tooltip>
                      </div>
                    </div>
                  )}
                  {isGithubDuplicate && (
                    <div className="mt-2 flex items-center space-x-2 p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-amber-800 text-[12px] animate-in fade-in duration-200">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                      <span>当前技能库已存在同名目录「{githubRepoName}」，若为不同仓库将自动保存为「{previewGithubFolderName}」</span>
                    </div>
                  )}
                </>
              )}

              <div className="pt-1 flex justify-end space-x-3">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-2.5 py-1 rounded-md text-[13px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/5 transition-all"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitDisabled}
                  className="flex items-center justify-center space-x-1.5 bg-[var(--color-primary)] text-white px-3 py-1.5 rounded-md text-[13px] font-medium hover:bg-[var(--color-primary)]/90 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed transition-all"
                >
                  {loading ? (
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    <>
                      {tab === "online" && <Globe className="w-3.5 h-3.5" />}
                      <span>
                        {tab === "local" ? "开始导入" : tab === "github" ? "克隆仓库" : "确认收藏"}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}

        </div>
      </div>
    </div>
  );
}
