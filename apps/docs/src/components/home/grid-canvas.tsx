import { useEffect, useRef } from 'react';
import { useAnimationInView, usePrefersReducedMotion } from './motion';

const horizontalBeams = [
  { top: 96, width: 140, duration: 11.5, delay: 0 },
  { top: 192, width: 110, duration: 14, delay: -4.2 },
  { top: 336, width: 155, duration: 13, delay: -8.1 },
  { top: 480, width: 120, duration: 15.5, delay: -2.7 },
];

const verticalBeams = [
  { left: 16, height: 115, duration: 12.5, delay: -1.5 },
  { left: 38, height: 95, duration: 14.5, delay: -6.8 },
  { left: 66, height: 125, duration: 13.2, delay: -3.4 },
  { left: 84, height: 105, duration: 15, delay: -9.6 },
];

const horizontalKeyframes: Keyframe[] = [
  { offset: 0, transform: 'translateX(-160px)', opacity: 0 },
  { offset: 0.12, opacity: 1 },
  { offset: 0.82, opacity: 1 },
  { offset: 1, transform: 'translateX(115vw)', opacity: 0 },
];

const verticalKeyframes: Keyframe[] = [
  { offset: 0, transform: 'translateY(-140px)', opacity: 0 },
  { offset: 0.15, opacity: 1 },
  { offset: 0.8, opacity: 1 },
  { offset: 1, transform: 'translateY(760px)', opacity: 0 },
];

export function GridCanvas() {
  const signals = useRef<HTMLDivElement>(null);
  const playing = useAnimationInView(signals);
  const animations = useRef<Animation[]>([]);
  const reducedMotion = usePrefersReducedMotion();

  // 在整个时间线上统一采样，让八条光束共用一次合成帧；轨迹、周期和相位都沿用原稿。
  useEffect(() => {
    const field = signals.current;
    if (!field || reducedMotion) return;
    const beams = Array.from(field.children, (el) => {
      const horizontal = el.classList.contains('vl-signal-x');
      const seconds = Number(el.getAttribute('data-duration'));
      const frames = horizontal ? horizontalKeyframes : verticalKeyframes;
      return el.animate(frames, {
        duration: seconds * 1000,
        delay: Number(el.getAttribute('data-delay')) * 1000,
        iterations: Infinity,
        easing: `steps(${Math.round(seconds * 30)}, end)`,
      });
    });
    animations.current = beams;
    for (const beam of beams) beam.pause();
    return () => {
      for (const beam of beams) beam.cancel();
      animations.current = [];
    };
  }, [reducedMotion]);

  useEffect(() => {
    for (const beam of animations.current) {
      if (playing) beam.play();
      else beam.pause();
    }
  }, [playing, reducedMotion]);

  return (
    <div aria-hidden="true" className="vl-hero-field pointer-events-none absolute inset-0 overflow-hidden">
      <div
        ref={signals}
        data-playing={playing && !reducedMotion}
        className="vl-beams absolute inset-x-0 top-0 h-[900px] overflow-hidden"
      >
        {horizontalBeams.map(({ top, width, duration, delay }) => (
          <span
            key={top}
            className="vl-signal-x"
            style={{ top, width }}
            data-duration={duration}
            data-delay={delay}
          />
        ))}
        {verticalBeams.map(({ left, height, duration, delay }) => (
          <span
            key={left}
            className="vl-signal-y"
            style={{ left: `${left}%`, height }}
            data-duration={duration}
            data-delay={delay}
          />
        ))}
      </div>
      <div className="vl-signal-fade absolute inset-0" />
      <div className="vl-hero-grid absolute inset-0" />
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
