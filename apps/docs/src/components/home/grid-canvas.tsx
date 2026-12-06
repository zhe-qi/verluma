import { useEffect, useRef, useState } from 'react';

interface GridCanvasProps {
  className?: string;
}

const HORIZONTAL_BEAMS = [
  { top: 96, width: 140, dur: '11.5s', delay: '0s', tone: 'cyan' },
  { top: 192, width: 110, dur: '14s', delay: '-4.2s', tone: 'teal' },
  { top: 336, width: 155, dur: '13s', delay: '-8.1s', tone: 'cyan' },
  { top: 480, width: 120, dur: '15.5s', delay: '-2.7s', tone: 'teal' },
] as const;

const VERTICAL_BEAMS = [
  { left: '16%', height: 115, dur: '12.5s', delay: '-1.5s', tone: 'cyan' },
  { left: '38%', height: 95, dur: '14.5s', delay: '-6.8s', tone: 'teal' },
  { left: '66%', height: 125, dur: '13.2s', delay: '-3.4s', tone: 'cyan' },
  { left: '84%', height: 105, dur: '15s', delay: '-9.6s', tone: 'teal' },
] as const;

/**
 * Hero 精密信号背景场（零发热纯 CSS GPU 合成方案）：
 * - 静态工程网格由 CSS 绘制一次（0 CPU 帧循环）；
 * - 轨道信号光束使用纯 transform: translate3d 合成层动画，极低 GPU 占用；
 * - 离屏（IntersectionObserver）或切后台（visibilitychange）立即暂停动画；
 * - 鼠标微光仅通过 CSS 变量按需更新，零 React 重渲染。
 */
export function GridCanvas({ className = '' }: GridCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let inView = true;
    let tabVisible = document.visibilityState === 'visible';
    const sync = () => setPaused(!(inView && tabVisible));

    const observer = new IntersectionObserver(
      (entries) => {
        inView = entries[0]?.isIntersecting ?? true;
        sync();
      },
      { threshold: 0.01 },
    );
    observer.observe(el);

    const onVis = () => {
      tabVisible = document.visibilityState === 'visible';
      sync();
    };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      data-paused={paused ? 'true' : 'false'}
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}
    >
      {/* 静态工程坐标网格（只绘制一次） */}
      <div className="vl-hero-grid absolute inset-0" />

      {/* 纯 GPU 合成层正交信号脉冲 */}
      <div
        className="absolute inset-0"
        style={{
          opacity: 'var(--vl-pulse-opacity)',
          maskImage:
            'radial-gradient(ellipse 85% 70% at 50% 24%, #000 35%, rgba(0,0,0,0.2) 75%, transparent 100%)',
          WebkitMaskImage:
            'radial-gradient(ellipse 85% 70% at 50% 24%, #000 35%, rgba(0,0,0,0.2) 75%, transparent 100%)',
        }}
      >
        {HORIZONTAL_BEAMS.map((beam, i) => {
          const rgb = beam.tone === 'cyan' ? 'var(--vl-accent-rgb)' : 'var(--vl-accent-2-rgb)';
          return (
            <span
              key={`hx-${i}`}
              className="vl-signal-beam-x absolute left-0 h-[1.5px] rounded-full"
              style={
                {
                  top: `${beam.top}px`,
                  width: `${beam.width}px`,
                  '--dur': beam.dur,
                  '--delay': beam.delay,
                  background: `linear-gradient(90deg, rgba(${rgb}, 0) 0%, rgba(${rgb}, 0.55) 75%, rgba(${rgb}, 0.92) 100%)`,
                } as React.CSSProperties
              }
            />
          );
        })}

        {VERTICAL_BEAMS.map((beam, i) => {
          const rgb = beam.tone === 'cyan' ? 'var(--vl-accent-rgb)' : 'var(--vl-accent-2-rgb)';
          return (
            <span
              key={`vy-${i}`}
              className="vl-signal-beam-y absolute top-0 w-[1.5px] rounded-full"
              style={
                {
                  left: beam.left,
                  height: `${beam.height}px`,
                  '--dur': beam.dur,
                  '--delay': beam.delay,
                  background: `linear-gradient(180deg, rgba(${rgb}, 0) 0%, rgba(${rgb}, 0.5) 75%, rgba(${rgb}, 0.88) 100%)`,
                } as React.CSSProperties
              }
            />
          );
        })}
      </div>

      {/* 顶部克制冰川青环境光（静态，无逐帧开销） */}
      <div
        className="absolute inset-x-0 -top-28 h-80 blur-3xl"
        style={{
          background:
            'radial-gradient(48% 58% at 50% 20%, rgba(var(--vl-accent-rgb), 0.14), rgba(var(--vl-accent-2-rgb), 0.05) 55%, transparent 100%)',
        }}
      />
    </div>
  );
}
