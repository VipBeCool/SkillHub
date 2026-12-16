import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { franc } from 'franc-min';
import {
  Languages,
  Loader2,
  ChevronDown,
  Check,
  RotateCcw,
  Square,
} from 'lucide-react';
import { showToast } from './Toast';

export const TRANSLATE_CANCELLED_ERR = '__CANCELLED__';

export interface TranslationLanguageOption {
  code: string;
  label: string;
  name: string;
  flag: string;
}

/** 目标语言列表（仅包含可翻译目标语种，彻底与「查看原文」操作解耦） */
export const TRANSLATION_LANGUAGES: TranslationLanguageOption[] = [
  { code: 'zh-CN', label: '中文', name: '中文', flag: '🇨🇳' },
  { code: 'en', label: 'English', name: '英文', flag: '🇺🇸' },
  { code: 'ja', label: '日本語', name: '日文', flag: '🇯🇵' },
  { code: 'ko', label: '한국어', name: '韩文', flag: '🇰🇷' },
  { code: 'fr', label: 'Français', name: '法文', flag: '🇫🇷' },
  { code: 'es', label: 'Español', name: '西班牙文', flag: '🇪🇸' },
  { code: 'de', label: 'Deutsch', name: '德文', flag: '🇩🇪' },
  { code: 'ru', label: 'Русский', name: '俄文', flag: '🇷🇺' },
];

export function getTranslationLangOption(code: string): TranslationLanguageOption {
  return (
    TRANSLATION_LANGUAGES.find((item) => item.code === code) ||
    TRANSLATION_LANGUAGES[0]
  );
}

/** 去除代码块、行内代码与链接后的纯正文，供语种识别使用 */
function stripCodeForLangDetect(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

/**
 * 保守识别“高置信度单一主语种”的原文语言（混排双语文档返回 null，不限制用户翻译）
 */
export function detectStrongSourceLang(text: string): string | null {
  const plain = stripCodeForLangDetect(text).trim();
  if (!plain) return null;

  const chineseChars = (plain.match(/[\u4e00-\u9fa5]/g) || []).length;
  const kanaChars = (plain.match(/[\u3040-\u30ff]/g) || []).length;
  const hangulChars = (plain.match(/[\uac00-\ud7af]/g) || []).length;
  const cyrillicChars = (plain.match(/[\u0400-\u04ff]/g) || []).length;
  const latinWords = (plain.match(/[a-zA-Z]+/g) || []).length;

  if (kanaChars >= 10 && chineseChars + kanaChars > latinWords) {
    return 'ja';
  }
  if (hangulChars >= 10 && hangulChars > latinWords) {
    return 'ko';
  }
  if (cyrillicChars >= 15 && chineseChars === 0 && kanaChars === 0) {
    return 'ru';
  }
  const cjkTotal = chineseChars + latinWords;
  if (chineseChars >= 20 && kanaChars === 0 && cjkTotal > 0 && chineseChars / cjkTotal >= 0.75) {
    return 'zh-CN';
  }
  if (
    chineseChars === 0 &&
    kanaChars === 0 &&
    hangulChars === 0 &&
    cyrillicChars === 0 &&
    latinWords >= 20
  ) {
    const code3 = franc(plain, { minLength: 20 });
    const map: Record<string, string> = {
      eng: 'en',
      fra: 'fr',
      spa: 'es',
      deu: 'de',
    };
    return map[code3] || null;
  }

  return null;
}

/** 智能推导默认目标语言：中文占比 ≥ 45% 且汉字 ≥ 20 时推荐英文，否则推荐中文 */
export function detectSuggestedTargetLang(text: string): TranslationLanguageOption {
  const plain = stripCodeForLangDetect(text);
  const chineseChars = plain.match(/[\u4e00-\u9fa5]/g) || [];
  const englishWords = plain.match(/[a-zA-Z]+/g) || [];
  const totalTokens = chineseChars.length + englishWords.length;
  const isChinese =
    totalTokens > 0 &&
    chineseChars.length / totalTokens >= 0.45 &&
    chineseChars.length >= 20;

  return getTranslationLangOption(isChinese ? 'en' : 'zh-CN');
}

/** 生成本次翻译任务的唯一取消 ID */
export function createTranslationRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 判断后端返回错误是否为用户主动取消 */
export function isTranslationCancelledError(err: unknown): boolean {
  return String(err ?? '').includes(TRANSLATE_CANCELLED_ERR);
}

/** 取消正在执行的后端翻译任务 */
export function cancelBackendTranslation(requestId: string | null): void {
  if (!requestId) return;
  invoke<boolean>('cancel_translation', { requestId }).catch(() => {});
}

interface UseDocumentTranslationOptions {
  /** 待翻译主正文（已去除 frontmatter 等无需翻译的头部） */
  sourceText: string;
  /** 可选辅助文本（如远程详情页顶部的简介描述，与正文同步翻译、停止和恢复原文） */
  secondaryText?: string;
  /** 文档标识（切换技能/文件/提示词时自动取消在途请求并重置缓存） */
  resetKey: string;
}

interface TranslatedBundle {
  main: string;
  secondary?: string;
}

/**
 * 统一的文档翻译状态管理 Hook：
 * - 切换目标语言绝不自动触发请求，必须手动点击「翻译」
 * - 支持毫秒级停止正在进行的后端并发翻译任务
 * - 独立管理 activeLang（null 为原文），一键恢复原文不依赖下拉框
 * - 支持同时翻译主正文与可选辅助简介（如远程技能/提示词详情页）
 */
export function useDocumentTranslation({
  sourceText,
  secondaryText = '',
  resetKey,
}: UseDocumentTranslationOptions) {
  const detectText = useMemo(
    () => (sourceText.trim() ? sourceText : secondaryText),
    [sourceText, secondaryText]
  );
  const suggestedOption = useMemo(
    () => detectSuggestedTargetLang(detectText),
    [detectText]
  );
  const strongSourceLang = useMemo(
    () => detectStrongSourceLang(detectText),
    [detectText]
  );

  const [selectedLang, setSelectedLangState] = useState<string>(suggestedOption.code);
  const [activeLang, setActiveLang] = useState<string | null>(null);
  const [translations, setTranslations] = useState<Record<string, TranslatedBundle>>({});
  const [isTranslating, setIsTranslating] = useState(false);

  const userPickedLangRef = useRef(false);
  const activeRequestIdsRef = useRef<string[]>([]);
  const generationRef = useRef(0);
  const lastContentSigRef = useRef(`${sourceText}\0${secondaryText}`);

  const cancelSilent = useCallback(() => {
    generationRef.current += 1;
    if (activeRequestIdsRef.current.length > 0) {
      for (const id of activeRequestIdsRef.current) {
        cancelBackendTranslation(id);
      }
      activeRequestIdsRef.current = [];
    }
    setIsTranslating(false);
  }, []);

  // 切换文档或文件时重置状态与缓存，并中止旧任务防止译文串台
  useEffect(() => {
    cancelSilent();
    userPickedLangRef.current = false;
    setActiveLang(null);
    setTranslations({});
  }, [resetKey, cancelSilent]);

  // 正文或简介内容变更后清空过期的译文缓存
  useEffect(() => {
    const nextSig = `${sourceText}\0${secondaryText}`;
    if (lastContentSigRef.current !== nextSig) {
      lastContentSigRef.current = nextSig;
      cancelSilent();
      setActiveLang(null);
      setTranslations({});
    }
  }, [sourceText, secondaryText, cancelSilent]);

  // 用户尚未手动选过语言时，随文档加载完成自动预选推荐的目标语言
  useEffect(() => {
    if (!userPickedLangRef.current && detectText.trim()) {
      setSelectedLangState(suggestedOption.code);
    }
  }, [suggestedOption.code, detectText]);

  // 组件卸载时清理在途翻译请求
  useEffect(() => {
    return () => {
      if (activeRequestIdsRef.current.length > 0) {
        for (const id of activeRequestIdsRef.current) {
          cancelBackendTranslation(id);
        }
        activeRequestIdsRef.current = [];
      }
    };
  }, []);

  const handleSelectLang = useCallback((lang: string) => {
    userPickedLangRef.current = true;
    setSelectedLangState(lang);
  }, []);

  const handleTranslate = useCallback(async () => {
    const hasMain = Boolean(sourceText.trim());
    const hasSecondary = Boolean(secondaryText.trim());
    if ((!hasMain && !hasSecondary) || isTranslating) return;

    const target = selectedLang;
    const targetOption = getTranslationLangOption(target);

    // 若原文已明确是目标语言，不再重复翻译或进入伪“译文态”（避免点「查看原文」看起来无变化）
    if (strongSourceLang && strongSourceLang === target) {
      if (activeLang !== null) {
        setActiveLang(null);
        showToast('已恢复原文', 'info');
      } else {
        showToast(`当前原文已是${targetOption.name}`, 'info');
      }
      return;
    }

    // 命中当前文档内存缓存时直接秒切，无需重新请求网络
    if (translations[target]) {
      setActiveLang(target);
      return;
    }

    const requestIds: string[] = [];
    const mainReqId = hasMain ? createTranslationRequestId() : null;
    const secondaryReqId = hasSecondary ? createTranslationRequestId() : null;
    if (mainReqId) requestIds.push(mainReqId);
    if (secondaryReqId) requestIds.push(secondaryReqId);

    const currentGen = ++generationRef.current;
    activeRequestIdsRef.current = requestIds;
    setIsTranslating(true);

    try {
      const [translatedMain, translatedSecondary] = await Promise.all([
        hasMain
          ? invoke<string>('translate_text', {
              text: sourceText,
              targetLang: target,
              requestId: mainReqId,
            })
          : Promise.resolve(''),
        hasSecondary
          ? invoke<string>('translate_text', {
              text: secondaryText,
              targetLang: target,
              requestId: secondaryReqId,
            }).catch((err) => {
              // 取消错误继续向上抛出；若主正文成功但简介偶发失败，保留原简介避免整次失败
              if (isTranslationCancelledError(err) || !hasMain) {
                throw err;
              }
              return secondaryText;
            })
          : Promise.resolve(undefined),
      ]);
      if (generationRef.current !== currentGen) return;

      const mainUnchanged = !hasMain || translatedMain.trim() === sourceText.trim();
      const secondaryUnchanged =
        !hasSecondary ||
        !translatedSecondary ||
        translatedSecondary.trim() === secondaryText.trim();

      // 若译文与原文完全一致，直接恢复原文态而非展示无效的「查看原文」按钮
      if (mainUnchanged && secondaryUnchanged) {
        setActiveLang(null);
        showToast(`当前内容已是${targetOption.name}`, 'info');
        return;
      }

      setTranslations((prev) => ({
        ...prev,
        [target]: {
          main: hasMain ? translatedMain : sourceText,
          secondary: hasSecondary ? translatedSecondary : undefined,
        },
      }));
      setActiveLang(target);
      showToast('翻译完成', 'success');
    } catch (err) {
      if (generationRef.current !== currentGen || isTranslationCancelledError(err)) {
        return;
      }
      const msg = String(err || '翻译失败');
      showToast(msg.length > 60 ? '翻译失败，请检查网络连接后重试' : msg, 'error');
      console.error('翻译失败:', err);
    } finally {
      if (generationRef.current === currentGen) {
        activeRequestIdsRef.current = [];
        setIsTranslating(false);
      }
    }
  }, [sourceText, secondaryText, isTranslating, selectedLang, translations, strongSourceLang, activeLang]);

  const handleStop = useCallback(() => {
    if (!isTranslating) return;
    cancelSilent();
    showToast('已停止翻译', 'info');
  }, [isTranslating, cancelSilent]);

  const handleRestoreOriginal = useCallback(() => {
    if (isTranslating) {
      cancelSilent();
    }
    setActiveLang(null);
  }, [isTranslating, cancelSilent]);

  const activeBundle = activeLang ? translations[activeLang] : undefined;
  const displayedText = activeBundle ? activeBundle.main : sourceText;
  const displayedSecondaryText =
    activeBundle && activeBundle.secondary !== undefined
      ? activeBundle.secondary
      : secondaryText;
  const cachedLangs = useMemo(() => Object.keys(translations), [translations]);

  return {
    selectedLang,
    activeLang,
    cachedLangs,
    isTranslating,
    displayedText,
    displayedSecondaryText,
    handleSelectLang,
    handleTranslate,
    handleStop,
    handleRestoreOriginal,
    cancelSilent,
  };
}

export interface TranslationToolbarProps {
  selectedLang: string;
  activeLang: string | null;
  cachedLangs?: string[];
  isTranslating: boolean;
  onSelectLang: (lang: string) => void;
  onTranslate: () => void;
  onStop: () => void;
  onRestoreOriginal: () => void;
}

/**
 * 统一的文档翻译工具栏胶囊：
 * - 左侧：自定义轻量目标语言选择器（仅切换目标语种，不自动触发翻译）
 * - 右侧：清晰的手动触发「翻译」/ 翻译中「停止」/ 译文态一键「查看原文」操作
 */
export function TranslationToolbar({
  selectedLang,
  activeLang,
  cachedLangs = [],
  isTranslating,
  onSelectLang,
  onTranslate,
  onStop,
  onRestoreOriginal,
}: TranslationToolbarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const selectedOption = getTranslationLangOption(selectedLang);
  const isViewingSelectedLang = activeLang !== null && activeLang === selectedLang;

  // 翻译开始时自动关闭语言下拉菜单
  useEffect(() => {
    if (isTranslating) {
      setMenuOpen(false);
    }
  }, [isTranslating]);

  // 计算浮层对齐位置并监听外部点击 / Esc 关闭
  useEffect(() => {
    if (!menuOpen) return;

    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const menuWidth = 156;
      const left = Math.min(
        Math.max(8, rect.left),
        window.innerWidth - menuWidth - 8
      );
      setMenuPos({ top: rect.bottom + 6, left });
    };

    updatePosition();

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setMenuOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };

    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', updatePosition);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', updatePosition);
    };
  }, [menuOpen]);

  return (
    <>
      <div className="flex items-center bg-black/[0.045] rounded-lg p-0.5 mr-1.5 border border-black/[0.05]">
        {/* 目标语言选择触发器（仅选择语言，不自动翻译） */}
        <button
          ref={triggerRef}
          type="button"
          disabled={isTranslating}
          onClick={() => setMenuOpen((v) => !v)}
          aria-label="选择目标语言"
          aria-haspopup="listbox"
          aria-expanded={menuOpen}
          className={`h-6 pl-2 pr-1.5 rounded-md inline-flex items-center gap-1 text-[11.5px] font-medium transition-colors ${
            isTranslating
              ? 'text-[var(--color-muted)] cursor-not-allowed'
              : menuOpen
              ? 'bg-white/80 text-[var(--foreground)] cursor-pointer'
              : 'text-[var(--foreground)] hover:bg-black/[0.05] cursor-pointer'
          }`}
        >
          {isTranslating ? (
            <Loader2 className="w-3 h-3 animate-spin text-[var(--color-primary)] shrink-0" />
          ) : (
            <span className="leading-none">{selectedOption.flag}</span>
          )}
          <span className="max-w-[66px] truncate">{selectedOption.label}</span>
          <ChevronDown
            className={`w-3 h-3 text-[var(--color-muted)] transition-transform duration-150 ${
              menuOpen ? 'rotate-180' : ''
            }`}
          />
        </button>

        <div className="w-[1px] h-3.5 bg-black/10 mx-0.5 shrink-0" />

        {/* 主操作按钮区：翻译中可停止 / 原文态手动翻译 / 译文态一键恢复原文（按钮语义已清晰，不使用多余 Tooltip） */}
        {isTranslating ? (
          <button
            key="stop"
            type="button"
            onClick={onStop}
            className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-[11.5px] font-medium bg-red-50 text-red-600 hover:bg-red-100 active:scale-95 transition-all cursor-pointer"
          >
            <Square className="w-2.5 h-2.5 fill-current shrink-0" />
            <span>停止</span>
          </button>
        ) : isViewingSelectedLang ? (
          <button
            key="restore"
            type="button"
            onClick={onRestoreOriginal}
            className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-[11.5px] font-medium bg-[var(--color-primary)] text-white hover:bg-[var(--color-primary)]/90 shadow-2xs active:scale-95 transition-all cursor-pointer"
          >
            <RotateCcw className="w-3 h-3 shrink-0" />
            <span>查看原文</span>
          </button>
        ) : (
          <div key="actions" className="flex items-center gap-0.5">
            <button
              key="translate"
              type="button"
              onClick={onTranslate}
              className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-[11.5px] font-medium bg-white text-[var(--color-primary)] hover:bg-blue-50/70 shadow-2xs active:scale-95 transition-all cursor-pointer"
            >
              <Languages className="w-3 h-3 shrink-0" />
              <span>翻译</span>
            </button>

            {activeLang !== null && (
              <button
                key="restore-secondary"
                type="button"
                onClick={onRestoreOriginal}
                className="h-6 px-1.5 rounded-md inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--color-muted)] hover:text-[var(--foreground)] hover:bg-black/[0.06] transition-colors cursor-pointer"
              >
                <RotateCcw className="w-3 h-3 shrink-0" />
                <span>原文</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* 目标语言下拉浮层 */}
      {menuOpen &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            className="fixed z-[9999] w-[156px] context-menu-surface rounded-xl py-1 overflow-hidden"
            style={{ top: menuPos.top, left: menuPos.left }}
          >
            <div className="px-2.5 py-1 text-[10px] font-medium text-[var(--color-muted)] select-none">
              选择目标语言
            </div>
            {TRANSLATION_LANGUAGES.map((opt) => {
              const isSelected = opt.code === selectedLang;
              const isCached = cachedLangs.includes(opt.code);
              return (
                <button
                  key={opt.code}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onSelectLang(opt.code);
                    setMenuOpen(false);
                  }}
                  className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-[12px] text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--color-primary)]/[0.08] text-[var(--color-primary)] font-medium'
                      : 'text-[var(--foreground)] hover:bg-black/[0.04]'
                  }`}
                >
                  <span className="flex items-center gap-1.5 min-w-0 truncate">
                    <span className="leading-none">{opt.flag}</span>
                    <span className="truncate">{opt.label}</span>
                  </span>
                  <span className="flex items-center gap-1 shrink-0">
                    {isCached && (
                      <span className="text-[10px] text-[var(--color-muted)] font-normal">
                        已译
                      </span>
                    )}
                    {isSelected && <Check className="w-3.5 h-3.5 text-[var(--color-primary)]" />}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </>
  );
}
