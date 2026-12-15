import { useState, useEffect, useRef, useCallback } from "react";
import { X, Copy, Check, Sparkles, Loader2 } from "lucide-react";
import { showToast } from "../ui/Toast";

interface PromptPreviewModalProps {
  isOpen: boolean;
  skillName: string;
  content: string;
  loading: boolean;
  onClose: () => void;
}

export function PromptPreviewModal({
  isOpen,
  skillName,
  content,
  loading,
  onClose,
}: PromptPreviewModalProps) {
  const [copied, setCopied] = useState(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 每次弹窗打开或内容更新时重置复制状态，并收回背景旧焦点（无输入光标）
  useEffect(() => {
    setCopied(false);
    if (isOpen && modalRef.current) {
      modalRef.current.focus();
    }
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, [content, isOpen]);

  const handleCopy = useCallback(async () => {
    if (loading || !content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopied(false), 2500);
    } catch (e) {
      console.error("复制失败:", e);
      showToast("复制失败，请手动选中复制", "error");
    }
  }, [loading, content]);

  const handleCopyAndClose = useCallback(async () => {
    if (loading || !content) return;
    try {
      await navigator.clipboard.writeText(content);
      showToast("引用提示词已复制到剪贴板", "success");
      onClose();
    } catch (e) {
      console.error("复制失败:", e);
      showToast("复制失败，请手动选中复制", "error");
    }
  }, [loading, content, onClose]);

  // 捕获阶段监听 Esc 退出与回车复制并关闭，防止冒泡触发背景全局快捷键
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (
        e.key === "Enter" &&
        !e.isComposing &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!loading && content) {
          void handleCopyAndClose();
        }
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [isOpen, loading, content, onClose, handleCopyAndClose]);

  const charCount = content.length;

  if (!isOpen) return null;

  return (
    <>
      {/* 背景遮罩 */}
      <div
        className="fixed inset-0 z-[100] modal-backdrop transition-opacity"
        onClick={onClose}
      />

      {/* 弹窗主体 */}
      <div className="fixed inset-0 z-[101] flex items-center justify-center p-6 pointer-events-none">
        <div
          ref={modalRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={`智能引用提示词 - ${skillName}`}
          className="pointer-events-auto w-full max-w-2xl modal-glass rounded-2xl flex flex-col outline-none"
          style={{ maxHeight: "80vh" }}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 头部 */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--color-border)] shrink-0">
            <div className="flex items-center space-x-2.5">
              <div className="w-7 h-7 rounded-lg bg-[var(--color-primary)]/15 text-[var(--color-primary)] flex items-center justify-center shrink-0">
                <Sparkles className="w-3.5 h-3.5" />
              </div>
              <div>
                <h3 className="text-[14px] font-semibold text-[var(--foreground)] leading-snug">
                  智能引用提示词
                </h3>
                <p className="text-[11px] text-[var(--color-muted)] leading-normal truncate max-w-[360px]">
                  {skillName}
                </p>
              </div>
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={onClose}
              className="p-1.5 rounded-lg text-[var(--color-muted)] hover:bg-black/5 hover:text-[var(--foreground)] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* 只读内容区（支持自由划词选中与复制，不可编辑） */}
          <div className="flex-1 overflow-hidden relative flex flex-col">
            {loading ? (
              <div className="flex flex-col items-center justify-center h-48 space-y-3">
                <Loader2 className="w-6 h-6 text-[var(--color-primary)] animate-spin" />
                <p className="text-[12px] text-[var(--color-muted)]">正在生成提示词...</p>
              </div>
            ) : content ? (
              <pre
                className="w-full flex-1 overflow-y-auto custom-scrollbar p-5 font-mono text-[12px] leading-relaxed text-[var(--foreground)] whitespace-pre-wrap break-words select-text cursor-text m-0"
                style={{
                  minHeight: "320px",
                  maxHeight: "calc(80vh - 140px)",
                  fontFamily: "'JetBrains Mono', 'Fira Code', 'SF Mono', Consolas, monospace",
                }}
              >
                {content}
              </pre>
            ) : (
              <div
                className="flex items-center justify-center p-5 text-[12px] text-[var(--color-muted)]"
                style={{ minHeight: "320px" }}
              >
                生成的提示词将在这里显示...
              </div>
            )}
          </div>

          {/* 底部操作栏 */}
          <div className="flex items-center justify-between px-5 py-3.5 border-t border-[var(--color-border)] bg-black/[0.02] shrink-0">
            <span className="text-[11px] text-[var(--color-muted)]">
              {loading ? "生成中..." : `${charCount.toLocaleString()} 字符`}
            </span>
            <div className="flex items-center space-x-2">
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[12px] text-[var(--color-muted)] hover:bg-black/5 hover:text-[var(--foreground)] transition-colors cursor-pointer"
              >
                <span>关闭</span>
                <kbd className="text-[10px] font-mono px-1 py-0.5 rounded bg-black/[0.05] dark:bg-white/[0.08] text-[var(--color-muted)]/80 leading-none">
                  Esc
                </kbd>
              </button>
              <button
                type="button"
                onClick={handleCopy}
                disabled={loading || !content}
                className={`flex items-center space-x-1.5 px-4 py-1.5 rounded-lg text-[12px] font-medium transition-all duration-200 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  copied
                    ? "bg-green-500 text-white"
                    : "bg-[var(--color-primary)] hover:bg-[var(--color-primary)]/90 text-white"
                }`}
              >
                {copied ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>已复制！</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>复制提示词</span>
                    <kbd className="text-[10px] font-mono px-1 py-0.5 rounded bg-white/20 text-white/90 leading-none ml-0.5">
                      ↵
                    </kbd>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
