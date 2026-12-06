import { motion, type Transition } from 'motion/react';
import type { ReactNode, RefObject } from 'react';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

/**
 * 统一的首页动效曲线与弹簧参数：
 * 如需整体调快/调慢或减弱首页动效强度，调整此处的 SPRING_SNAPPY 与 EASE_PRECISION 即可。
 */
export const EASE_PRECISION = [0.22, 1, 0.36, 1] as const;

export const SPRING_SNAPPY: Transition = {
  type: 'spring',
  stiffness: 420,
  damping: 34,
  mass: 0.85,
};

export const SPRING_GENTLE: Transition = {
  type: 'spring',
  stiffness: 260,
  damping: 28,
  mass: 1,
};

/** SSR 安全的客户端挂载标记，避免水合前访问 window / document。 */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  return mounted;
}

const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

function subscribeReducedMotion(notify: () => void) {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}

export function usePrefersReducedMotion() {
  return useSyncExternalStore(
    subscribeReducedMotion,
    () => window.matchMedia(reducedMotionQuery).matches,
    () => true,
  );
}

/** 装饰动画只在对应图形进入视口且标签页位于前台时播放。 */
export function useAnimationInView(ref: RefObject<Element | null>, threshold = 0): boolean {
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    let inView = false;
    const sync = () => setPlaying(inView && document.visibilityState === 'visible');
    const observer = new IntersectionObserver(([entry]) => {
      inView = !!entry?.isIntersecting && entry.intersectionRatio >= threshold;
      sync();
    }, { threshold });
    observer.observe(element);
    document.addEventListener('visibilitychange', sync);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
    };
  }, [ref, threshold]);
  return playing;
}

/** 两次信号之间让合成器休眠，真正播放时仍使用浏览器原生动画。 */
export function useSignalPulse(ref: RefObject<Element | null>) {
  const visible = useAnimationInView(ref);
  const reducedMotion = usePrefersReducedMotion();
  const playing = visible && !reducedMotion;
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    if (!playing) return;
    const timer = window.setInterval(() => setPulse(value => value + 1), 32000);
    return () => window.clearInterval(timer);
  }, [playing]);
  return playing ? pulse : null;
}

/** 轻量复制 Hook：在 HTTPS / localhost 环境下复制并展示带反馈的短暂成功态。 */
export function useCopyFeedback(timeoutMs = 1800) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const copy = useCallback(
    async (text: string, key = 'default') => {
      if (typeof navigator === 'undefined' || !navigator.clipboard) {
        return false;
      }
      try {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        window.setTimeout(() => {
          setCopiedKey((current) => (current === key ? null : current));
        }, timeoutMs);
        return true;
      } catch {
        return false;
      }
    },
    [timeoutMs],
  );

  return { copiedKey, copy };
}

interface SectionRevealProps {
  children: ReactNode;
  className?: string;
  delay?: number;
}

/**
 * 章节滚动叙事揭晓容器：
 * 仅在进入视口时触发一次轻量位移与渐显，SSR 首帧不破坏语义结构。
 */
export function SectionReveal({ children, className, delay = 0 }: SectionRevealProps) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.14 }}
      transition={{ duration: 0.52, delay, ease: EASE_PRECISION }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

interface SpotlightCardProps {
  children: ReactNode;
  className?: string;
}

/**
 * 鼠标微距聚光边框卡片：
 * 通过直接更新 DOM CSS 变量（--mx / --my）追踪指针，零 React 重渲染开销。
 */
export function SpotlightCard({ children, className = '' }: SpotlightCardProps) {
  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--mx', `${event.clientX - rect.left}px`);
    event.currentTarget.style.setProperty('--my', `${event.clientY - rect.top}px`);
  }, []);

  const handlePointerLeave = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.currentTarget.style.setProperty('--mx', '-400px');
    event.currentTarget.style.setProperty('--my', '-400px');
  }, []);

  return (
    <div
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className={`vl-spotlight-card rounded-2xl border border-fd-border/90 overflow-hidden ${className}`}
    >
      <div className="relative z-1 h-full">{children}</div>
    </div>
  );
}

/** GitHub Octocat 品牌矢量图标（lucide-react v1 已移除品牌图标） */
export function GitHubMark({ className = 'size-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
    </svg>
  );
}
