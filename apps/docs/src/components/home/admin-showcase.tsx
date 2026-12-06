import { useTheme } from 'fumadocs-ui/provider/base';
import {
  Accessibility,
  Activity,
  ArrowUpRight,
  Bell,
  Blocks,
  BookOpen,
  Bot,
  Building2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Copy,
  Download,
  Eye,
  FileCheck,
  FileText,
  FolderOpen,
  Languages,
  LayoutDashboard,
  LayoutGrid,
  LayoutTemplate,
  LockKeyhole,
  Megaphone,
  Monitor,
  MonitorSmartphone,
  Moon,
  Palette,
  PanelLeft,
  RotateCcw,
  Search,
  Settings2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Table2,
  Users,
  Webhook,
  X,
} from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { appLogoUrl } from '@/lib/shared';
import { SectionReveal, useCopyFeedback, useMounted } from './motion';

const SCENARIOS = [
  { id: 'appearance', title: '外观与设置', icon: Palette },
  { id: 'ai', title: 'AI 助手与审批闸门', icon: Bot },
] as const;

const PAGES = {
  dashboard: { title: '概览看板', path: 'dashboard', icon: LayoutDashboard },
  users: { title: '用户管理', path: 'system/users', icon: Users },
  roles: { title: '角色权限', path: 'system/roles', icon: ShieldCheck },
  notices: { title: '通知公告', path: 'system/notices', icon: FileText },
  audit: { title: '审计日志', path: 'system/audit-logs', icon: Activity },
} as const;

type NavMenuItem = {
  readonly title: string;
  readonly icon: typeof LayoutDashboard;
  readonly page?: Page;
};

type NavGroupDef = {
  readonly title: string;
  readonly icon: typeof LayoutDashboard;
  readonly defaultPage: Page;
  readonly items: readonly NavMenuItem[];
};

/** 与 apps/admin/src/components/layout/data/sidebar-data.ts 保持一致的完整侧栏菜单 */
const NAV_GROUPS: readonly NavGroupDef[] = [
  {
    title: '工作台',
    icon: LayoutGrid,
    defaultPage: 'dashboard',
    items: [{ title: '概览看板', icon: LayoutDashboard, page: 'dashboard' }],
  },
  {
    title: '组织与权限',
    icon: ShieldCheck,
    defaultPage: 'users',
    items: [
      { title: '用户管理', icon: Users, page: 'users' },
      { title: '角色权限', icon: Shield, page: 'roles' },
      { title: '组织部门', icon: Building2 },
    ],
  },
  {
    title: '系统管理',
    icon: Blocks,
    defaultPage: 'notices',
    items: [
      { title: '字典管理', icon: BookOpen },
      { title: '系统参数', icon: SlidersHorizontal },
      { title: '资源文件', icon: FolderOpen },
      { title: '在线会话', icon: MonitorSmartphone },
      { title: '导入导出', icon: Download },
      { title: '通知公告', icon: Megaphone, page: 'notices' },
    ],
  },
  {
    title: '安全审计',
    icon: FileCheck,
    defaultPage: 'audit',
    items: [
      { title: '审计日志', icon: FileCheck, page: 'audit' },
      { title: 'AI 审计', icon: Sparkles },
    ],
  },
  {
    title: '系统运维',
    icon: Activity,
    defaultPage: 'dashboard',
    items: [
      { title: '运行与缓存监控', icon: Activity },
      { title: 'Webhook 回调', icon: Webhook },
    ],
  },
];

type Page = keyof typeof PAGES;
type Scenario = (typeof SCENARIOS)[number]['id'];
type ThemeMode = 'light' | 'dark' | 'system';
type SurfaceMode = 'light' | 'dark';
type LayoutMode = 'sidebar' | 'header' | 'mixed' | 'dual';
type Density = 'compact' | 'default' | 'comfortable';
type Accent = 'default' | 'cyan' | 'indigo' | 'green' | 'amber';
type LightCanvas = 'default' | 'white' | 'blue' | 'sand';
type DarkCanvas = 'default' | 'cool' | 'charcoal';

const ACCENTS = {
  default: { label: '默认', light: '#27272a', dark: '#e4e4e7' },
  cyan: { label: '冰川青', light: '#0369a1', dark: '#38bdf8' },
  indigo: { label: '深海靛', light: '#4338ca', dark: '#a5b4fc' },
  green: { label: '翠绿', light: '#047857', dark: '#34d399' },
  amber: { label: '琥珀金', light: '#a14e08', dark: '#fbbf24' },
} satisfies Record<Accent, { label: string; light: string; dark: string }>;

const LIGHT_CANVASES = {
  default: { label: '默认', color: 'var(--color-fd-background)' },
  white: { label: '纯白', color: '#ffffff' },
  blue: { label: '雾蓝', color: '#eef4fb' },
  sand: { label: '暖米', color: '#f8f3e9' },
} satisfies Record<LightCanvas, { label: string; color: string }>;

const DARK_CANVASES = {
  default: { label: '默认', color: 'var(--color-fd-background)' },
  cool: { label: '冷调近黑', color: '#0e131e' },
  charcoal: { label: '中性炭灰', color: '#242424' },
} satisfies Record<DarkCanvas, { label: string; color: string }>;

type Preferences = {
  accent: Accent;
  lightCanvas: LightCanvas;
  darkCanvas: DarkCanvas;
  sidebar: SurfaceMode | null;
  header: SurfaceMode | null;
  layout: LayoutMode;
  density: Density;
  tabs: boolean;
  reduceMotion: boolean;
  focusRing: boolean;
  pageSize: number;
  zebra: boolean;
  sticky: boolean;
};

const DEFAULT_PREFERENCES: Preferences = {
  accent: 'default',
  lightCanvas: 'default',
  darkCanvas: 'default',
  sidebar: null,
  header: null,
  layout: 'sidebar',
  density: 'default',
  tabs: true,
  reduceMotion: false,
  focusRing: false,
  pageSize: 10,
  zebra: false,
  sticky: true,
};

const LAYOUTS = [
  { value: 'sidebar', label: '侧边导航' },
  { value: 'header', label: '顶部导航' },
  { value: 'mixed', label: '混合双栏' },
  { value: 'dual', label: '双侧边栏' },
] as const;

const DENSITIES = {
  compact: { spacing: 'gap-2 p-2.5', card: 'p-2.5', cell: 'px-3 py-1.5' },
  default: { spacing: 'gap-3 p-3.5 @xl:p-4', card: 'p-3.5', cell: 'px-3 py-2.5' },
  comfortable: { spacing: 'gap-4 p-4 @xl:p-5', card: 'p-4', cell: 'px-3 py-3.5' },
} satisfies Record<Density, { spacing: string; card: string; cell: string }>;

const ICON_BUTTON =
  'inline-grid size-7 shrink-0 cursor-pointer place-items-center rounded-md hover:bg-current/8 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-35';
const BUTTON =
  'inline-flex min-h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-fd-border bg-fd-card px-2.5 text-xs font-medium hover:bg-fd-accent focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-40';
const CARD = 'min-w-0 rounded-lg border border-fd-border bg-fd-card shadow-2xs';
const BADGE =
  'inline-flex items-center gap-1 rounded-md border border-fd-border px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap';
const ACCENT_TEXT = 'text-[color:var(--demo-accent)]';
const ACTIVE = 'bg-[color:var(--demo-accent-soft)] text-[color:var(--demo-accent)]';
const SCROLLER = 'vl-scroll-thin min-h-0 overflow-auto overscroll-auto';

function IconButton({
  label,
  children,
  ...props
}: React.ComponentPropsWithoutRef<'button'> & { label: string }) {
  return (
    <button
      {...props}
      type="button"
      aria-label={label}
      title={label}
      className={`${ICON_BUTTON} ${props.className ?? ''}`}
    >
      {children}
    </button>
  );
}

function Avatar({ className = 'size-7' }: { className?: string }) {
  const gradient = useId();
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 40 40"
      className={`${className} shrink-0 rounded-full ring-1 ring-current/20`}
    >
      <defs>
        <linearGradient id={gradient} x2="1" y2="1">
          <stop stopColor="#bae6fd" />
          <stop offset="1" stopColor="#818cf8" />
        </linearGradient>
      </defs>
      <path fill={`url(#${gradient})`} d="M0 0h40v40H0z" />
      <circle cx="30" cy="9" r="3" fill="#e0f2fe" />
      <path fill="#26365b" d="M4 40c1-8 7-12 16-12s16 4 17 12z" />
      <path fill="#ecc4aa" d="M17 25h7v7l-3.5 2.5L17 32z" />
      <path fill="#f6d4bc" d="M12 16c0-11 17-11 17 0l-1 7c-1 4-4 7-8 7s-7-3-8-7z" />
      <path fill="#192641" d="M11 21c-3-13 3-16 10-16 6 0 11 4 9 15l-2-1-1-5c-5 2-9-1-10-3l-3 5-1 5z" />
      <path fill="none" stroke="#394562" strokeLinecap="round" d="M16 20h1m6 0h1" />
      <path fill="none" stroke="#a65a4e" strokeLinecap="round" d="M19 25h3" />
    </svg>
  );
}

function Brand() {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <img src={appLogoUrl} alt="" width={23} height={23} className="shrink-0 object-contain" />
      <span className="truncate text-xs font-semibold">Verluma 管理平台</span>
    </span>
  );
}

function SearchField({
  label,
  placeholder,
  value,
  onChange,
  className = '',
}: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <label className={`relative flex min-w-0 items-center ${className}`}>
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-2.5 size-3.5 text-fd-muted-foreground"
      />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder ?? label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-full min-w-0 rounded-md border border-fd-border bg-fd-background pl-8 pr-2 text-xs placeholder:text-fd-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-1"
      />
    </label>
  );
}

function Segmented<T extends string | number>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T | undefined;
  options: readonly { value: T; label: string; icon?: typeof Sun }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex flex-wrap gap-0.5 rounded-md bg-fd-muted p-0.5"
    >
      {options.map(({ value: option, label: name, icon: Icon }) => (
        <button
          key={option}
          type="button"
          aria-pressed={option === value}
          onClick={() => onChange(option)}
          className={`inline-flex min-h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded border px-2 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-1 ${option === value ? 'border-fd-border bg-fd-card text-fd-foreground shadow-2xs' : 'border-transparent text-fd-muted-foreground hover:text-fd-foreground'}`}
        >
          {Icon && <Icon aria-hidden="true" className="size-3.5" />}
          {name}
        </button>
      ))}
    </div>
  );
}

function Switch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-fd-border p-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 ${checked ? 'justify-end bg-[color:var(--demo-accent)]' : 'bg-fd-muted'}`}
    >
      <span className="size-3.5 rounded-full border border-fd-border bg-fd-card shadow-2xs" />
    </button>
  );
}

function LayoutPreview({ layout }: { layout: LayoutMode }) {
  return (
    <span
      aria-hidden="true"
      className="flex aspect-[2/1] w-full flex-col overflow-hidden rounded border border-fd-border bg-fd-background"
    >
      {(layout === 'header' || layout === 'mixed') && (
        <span className="flex h-1/4 items-center gap-1 bg-[color:var(--demo-accent-soft)] px-1.5">
          <span className="h-1 w-2 rounded-full bg-[color:var(--demo-accent)]" />
          <span className="h-0.5 w-1/3 rounded-full bg-fd-muted-foreground/45" />
        </span>
      )}
      <span className="flex flex-1">
        {layout === 'dual' && (
          <span className="flex w-1/7 flex-col items-center gap-1 border-r border-fd-border bg-[color:var(--demo-accent-soft)] py-1.5">
            <span className="size-1 rounded-xs bg-[color:var(--demo-accent)]" />
            <span className="size-1 rounded-xs bg-fd-muted-foreground/45" />
          </span>
        )}
        {layout !== 'header' && (
          <span className="flex w-1/4 flex-col gap-1 border-r border-fd-border bg-fd-muted p-1">
            <span className="h-1 w-3/4 rounded-full bg-[color:var(--demo-accent)]" />
            <span className="h-0.5 w-full rounded-full bg-fd-muted-foreground/35" />
            <span className="h-0.5 w-2/3 rounded-full bg-fd-muted-foreground/35" />
          </span>
        )}
        <span className="flex flex-1 flex-col gap-1 p-1.5">
          <span className="h-0.5 w-2/5 rounded-full bg-fd-muted-foreground/55" />
          <span className="grid flex-1 grid-cols-[2fr_1fr] gap-1">
            <span className="rounded-xs border border-fd-border bg-fd-card" />
            <span className="rounded-xs border border-fd-border bg-fd-card" />
          </span>
        </span>
      </span>
    </span>
  );
}

const SETTINGS = {
  appearance: { title: '界面外观', icon: Palette },
  accessibility: { title: '无障碍', icon: Accessibility },
  layout: { title: '布局与密度', icon: LayoutTemplate },
  tables: { title: '数据表格', icon: Table2 },
  security: { title: '账号安全', icon: LockKeyhole },
  access: { title: '角色与权限', icon: ShieldCheck },
} as const;

type SettingSection = keyof typeof SETTINGS;
type SettingItem = {
  label: string;
  description?: string;
  keywords?: string;
  control: ReactNode;
  stacked?: boolean;
};
type PreferencesChange = <Key extends keyof Preferences>(key: Key, value: Preferences[Key]) => void;

const SETTINGS_GROUPS = [
  { title: '控制台偏好', sections: ['appearance', 'accessibility', 'layout', 'tables'] },
  { title: '我的账号', sections: ['security', 'access'] },
] as const;

const THEME_OPTIONS = [
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
] as const;
const SURFACE_OPTIONS = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
] as const;
const PERMISSIONS = ['user:write', 'notice:write', 'ai:mutate', 'audit:read', 'role:write'] as const;

function PermissionBadges({ permissions }: { permissions: readonly string[] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {permissions.map((permission) => (
        <code key={permission} className={`${BADGE} bg-fd-muted font-mono`}>
          {permission}
        </code>
      ))}
    </div>
  );
}

function ConsoleDialog({
  title,
  onClose,
  children,
  className,
  peeking = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className: string;
  peeking?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    const node = panel.current;
    if (!node) return;
    const bounds = node.getBoundingClientRect();
    if (
      !node.closest('#showcase')?.contains(previous) &&
      (bounds.bottom <= 0 || bounds.top >= window.innerHeight)
    )
      return;
    const initial = node.querySelector<HTMLElement>('[data-initial-focus]') ?? node;
    initial.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && !previous.closest('[inert]')) {
        previous.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <div className="absolute inset-0 z-30 flex items-center justify-center p-2.5 @xl:p-5">
      <div
        aria-hidden="true"
        onClick={onClose}
        className={`absolute inset-0 bg-black/30 ${peeking ? 'opacity-0' : ''}`}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
          if (event.key !== 'Tab') return;
          const targets = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([disabled]), input, select, [href], [tabindex="0"]',
            ),
          ).filter((element) => element.getClientRects().length > 0);
          const first = targets.at(0);
          const last = targets.at(-1);
          if (!first || !last) return;
          if (
            event.shiftKey &&
            (document.activeElement === first || document.activeElement === panel.current)
          ) {
            event.preventDefault();
            last.focus();
          } else if (
            !event.shiftKey &&
            (document.activeElement === last || document.activeElement === panel.current)
          ) {
            event.preventDefault();
            first.focus();
          }
        }}
        className={`relative flex min-h-0 min-w-0 overflow-hidden rounded-xl border border-fd-border bg-fd-card shadow-2xl outline-none ${className} ${peeking ? 'opacity-15' : ''}`}
      >
        {children}
      </div>
    </div>
  );
}

function SettingsWorkspace({
  preferences,
  update,
  theme,
  resolvedTheme,
  setTheme,
  onReset,
  onClose,
}: {
  preferences: Preferences;
  update: PreferencesChange;
  theme: ThemeMode | undefined;
  resolvedTheme: SurfaceMode | undefined;
  setTheme: (mode: ThemeMode) => void;
  onReset: () => void;
  onClose: () => void;
}) {
  const [history, setHistory] = useState<{ sections: SettingSection[]; index: number }>({
    sections: ['appearance'],
    index: 0,
  });
  const [query, setQuery] = useState('');
  const [peeking, setPeeking] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const section = history.sections[history.index];

  useEffect(() => {
    content.current?.scrollTo({ top: 0 });
  }, [section, query]);

  useEffect(() => {
    if (!peeking) return;
    const stop = () => setPeeking(false);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
    };
  }, [peeking]);

  function select(next: SettingSection) {
    setQuery('');
    if (next === section) return;
    setHistory({
      sections: [...history.sections.slice(0, history.index + 1), next],
      index: history.index + 1,
    });
  }

  function step(direction: number) {
    setQuery('');
    setHistory((current) => ({ ...current, index: current.index + direction }));
  }

  const items: Record<SettingSection, readonly SettingItem[]> = {
    appearance: [
      {
        label: '色彩模式',
        description: '同步文档站与控制台的浅色、深色模式。',
        keywords: '主题 系统',
        control: <Segmented label="色彩模式" value={theme} options={THEME_OPTIONS} onChange={setTheme} />,
      },
      {
        label: '主题色',
        description: '应用于选中状态、按钮和图表。',
        keywords: '默认 冰川青 深海靛 翠绿 琥珀金',
        control: (
          <div role="group" aria-label="主题色" className="flex flex-wrap gap-2">
            {(Object.keys(ACCENTS) as Accent[]).map((value) => (
              <button
                key={value}
                type="button"
                title={ACCENTS[value].label}
                aria-label={ACCENTS[value].label}
                aria-pressed={preferences.accent === value}
                onClick={() => update('accent', value)}
                style={
                  {
                    '--swatch-light': ACCENTS[value].light,
                    '--swatch-dark': ACCENTS[value].dark,
                  } as CSSProperties
                }
                className="grid size-7 cursor-pointer place-items-center rounded-full border border-fd-border bg-[color:var(--swatch-light)] text-white aria-pressed:ring-2 aria-pressed:ring-[color:var(--demo-accent)] aria-pressed:ring-offset-2 aria-pressed:ring-offset-fd-card focus-visible:outline-2 focus-visible:outline-offset-3 dark:bg-[color:var(--swatch-dark)] dark:text-black"
              >
                {preferences.accent === value && <Check aria-hidden="true" className="size-3.5" />}
              </button>
            ))}
          </div>
        ),
      },
      {
        label: '浅色背景',
        description: '浅色模式下的工作区底色。',
        keywords: '纯白 雾蓝 暖米',
        control: (
          <Segmented
            label="浅色背景"
            value={preferences.lightCanvas}
            options={(Object.keys(LIGHT_CANVASES) as LightCanvas[]).map((value) => ({
              value,
              label: LIGHT_CANVASES[value].label,
            }))}
            onChange={(value) => update('lightCanvas', value)}
          />
        ),
      },
      {
        label: '深色背景',
        description: '深色模式下的工作区底色。',
        keywords: '冷调近黑 中性炭灰',
        control: (
          <Segmented
            label="深色背景"
            value={preferences.darkCanvas}
            options={(Object.keys(DARK_CANVASES) as DarkCanvas[]).map((value) => ({
              value,
              label: DARK_CANVASES[value].label,
            }))}
            onChange={(value) => update('darkCanvas', value)}
          />
        ),
      },
      {
        label: '侧边栏配色',
        control: (
          <Segmented
            label="侧边栏配色"
            value={preferences.sidebar ?? resolvedTheme}
            options={SURFACE_OPTIONS}
            onChange={(value) => update('sidebar', value)}
          />
        ),
      },
      {
        label: '顶栏配色',
        control: (
          <Segmented
            label="顶栏配色"
            value={preferences.header ?? resolvedTheme}
            options={SURFACE_OPTIONS}
            onChange={(value) => update('header', value)}
          />
        ),
      },
      {
        label: '恢复默认偏好',
        description: '重置控制台偏好，色彩模式恢复为跟随系统。',
        control: (
          <button type="button" className={BUTTON} onClick={onReset}>
            <RotateCcw aria-hidden="true" className="size-3.5" />
            恢复默认偏好
          </button>
        ),
      },
    ],
    layout: [
      {
        label: '导航布局模式',
        description: '调整主导航与分组菜单的位置。',
        keywords: '侧边 顶部 混合 双侧边栏',
        stacked: true,
        control: (
          <div
            role="group"
            aria-label="导航布局模式"
            className="grid grid-cols-2 gap-2 @xl/settings:grid-cols-4"
          >
            {LAYOUTS.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={preferences.layout === value}
                onClick={() => update('layout', value)}
                className={`flex min-w-0 cursor-pointer flex-col gap-1.5 rounded-lg border p-1.5 text-center text-[11px] font-medium hover:bg-fd-accent focus-visible:outline-2 focus-visible:outline-offset-2 ${preferences.layout === value ? 'border-[color:var(--demo-accent)] ' + ACTIVE : 'border-fd-border bg-fd-card'}`}
              >
                <LayoutPreview layout={value} />
                <span>{label}</span>
              </button>
            ))}
          </div>
        ),
      },
      {
        label: '界面密度',
        description: '调整卡片与表格行的间距。',
        control: (
          <Segmented
            label="界面密度"
            value={preferences.density}
            options={[
              { value: 'compact', label: '紧凑' },
              { value: 'default', label: '默认' },
              { value: 'comfortable', label: '舒展' },
            ]}
            onChange={(value) => update('density', value)}
          />
        ),
      },
      {
        label: '多标签页栏',
        description: '保留打开的页面，点击标签快速切换。',
        control: (
          <Switch label="多标签页栏" checked={preferences.tabs} onChange={(value) => update('tabs', value)} />
        ),
      },
    ],
    accessibility: [
      {
        label: '减少动态效果',
        description: '停止看板趋势柱的过渡动画。',
        keywords: '动效 动画 reduce motion',
        control: (
          <Switch
            label="减少动态效果"
            checked={preferences.reduceMotion}
            onChange={(value) => update('reduceMotion', value)}
          />
        ),
      },
      {
        label: '高对比度焦点环',
        description: '增强键盘焦点轮廓。按 Tab 可预览焦点样式。',
        control: (
          <div className="flex items-center gap-3">
            <button type="button" className={BUTTON}>
              焦点预览
            </button>
            <Switch
              label="高对比度焦点环"
              checked={preferences.focusRing}
              onChange={(value) => update('focusRing', value)}
            />
          </div>
        ),
      },
    ],
    tables: [
      {
        label: '默认每页条数',
        description: '设置业务表格的分页大小。',
        keywords: '表格 分页 10 20 50',
        control: (
          <Segmented
            label="默认每页条数"
            value={preferences.pageSize}
            options={[
              { value: 10, label: '10' },
              { value: 20, label: '20' },
              { value: 50, label: '50' },
            ]}
            onChange={(value) => update('pageSize', value)}
          />
        ),
      },
      {
        label: '斑马纹',
        description: '交替显示表格行的底色。',
        control: (
          <Switch label="斑马纹" checked={preferences.zebra} onChange={(value) => update('zebra', value)} />
        ),
      },
      {
        label: '固定表头',
        description: '滚动表格时保留列名。',
        control: (
          <Switch
            label="固定表头"
            checked={preferences.sticky}
            onChange={(value) => update('sticky', value)}
          />
        ),
      },
    ],
    security: [
      {
        label: 'Passkey',
        description: '已登记一枚设备通行密钥。',
        control: <span className={`${BADGE} ${ACTIVE}`}>已启用</span>,
      },
      {
        label: 'TOTP 两步验证',
        description: '已绑定身份验证器。',
        control: <span className={`${BADGE} ${ACTIVE}`}>已启用</span>,
      },
      {
        label: 'DBSC 设备绑定会话',
        description: '当前会话已绑定受信设备。',
        control: <span className={`${BADGE} ${ACTIVE}`}>活跃</span>,
      },
    ],
    access: [
      { label: '所属部门', control: <span className={BADGE}>平台治理部</span> },
      { label: '数据范围', control: <code className={`${BADGE} font-mono`}>ALL</code> },
      {
        label: '已授予权限',
        description: 'Cedar · Permission',
        stacked: true,
        control: <PermissionBadges permissions={PERMISSIONS} />,
      },
    ],
  };

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = terms.length > 0;
  const matches = searching
    ? SETTINGS_GROUPS.flatMap((group) => group.sections).flatMap((id) => {
        const entries = items[id].filter((item) =>
          terms.every((term) =>
            [SETTINGS[id].title, item.label, item.keywords, item.description]
              .join(' ')
              .toLowerCase()
              .includes(term),
          ),
        );
        return entries.length ? [{ id, entries }] : [];
      })
    : [{ id: section, entries: items[section] }];

  const search = (className: string) => (
    <SearchField
      label="搜索设置"
      placeholder="搜索设置，如主题、布局、密度"
      value={query}
      onChange={setQuery}
      className={className}
    />
  );

  return (
    <ConsoleDialog
      title="设置"
      onClose={onClose}
      peeking={peeking}
      className="h-full max-h-[570px] w-full max-w-[890px]"
    >
      <aside className="hidden w-48 shrink-0 flex-col gap-3 border-r border-fd-border bg-fd-background p-3 @2xl:flex @4xl:w-60">
        {search('')}
        <div className="flex items-center gap-2.5 rounded-md border border-fd-border bg-fd-card p-2">
          <Avatar className="size-8" />
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold">系统超管</div>
            <div className="truncate text-[11px] text-fd-muted-foreground">@admin</div>
          </div>
        </div>
        <nav aria-label="设置分类" className={`${SCROLLER} space-y-3`}>
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.title}>
              <p className="px-2 pb-1.5 text-[11px] font-medium text-fd-muted-foreground">{group.title}</p>
              <div className="space-y-1">
                {group.sections.map((id) => {
                  const { icon: Icon, title } = SETTINGS[id];
                  const active = !searching && section === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      onClick={() => select(id)}
                      className={`flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 ${active ? ACTIVE : 'hover:bg-fd-accent'}`}
                    >
                      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                      {title}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-fd-border px-2.5 @xl:px-4">
          <div className="flex items-center rounded-md border border-fd-border">
            <IconButton label="返回上一项设置" disabled={history.index === 0} onClick={() => step(-1)}>
              <ChevronLeft className="size-4" />
            </IconButton>
            <IconButton
              label="前往下一项设置"
              disabled={history.index === history.sections.length - 1}
              onClick={() => step(1)}
            >
              <ChevronRight className="size-4" />
            </IconButton>
          </div>
          <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
            {searching ? '搜索结果' : SETTINGS[section].title}
          </h3>
          <IconButton
            label="透视工作台"
            aria-pressed={peeking}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') setPeeking(true);
            }}
            onPointerDown={() => setPeeking(true)}
            onPointerUp={() => setPeeking(false)}
            onPointerLeave={() => setPeeking(false)}
            onPointerCancel={() => setPeeking(false)}
            onBlur={() => setPeeking(false)}
            onKeyDown={(event) => {
              if (event.key === ' ' || event.key === 'Enter') setPeeking(true);
            }}
            onKeyUp={(event) => {
              if (event.key === ' ' || event.key === 'Enter') setPeeking(false);
            }}
          >
            <Eye className="size-4" />
          </IconButton>
          <IconButton label="关闭设置" data-initial-focus onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </header>
        <div className="grid shrink-0 gap-2 border-b border-fd-border p-2.5 @2xl:hidden">
          {search('')}
          <select
            aria-label="设置分类"
            value={searching ? '' : section}
            onChange={(event) => select(event.target.value as SettingSection)}
            className="min-w-0 rounded-md border border-fd-border bg-fd-background px-2 py-1.5 text-xs"
          >
            {searching && (
              <option value="" disabled>
                搜索结果
              </option>
            )}
            {SETTINGS_GROUPS.map((group) => (
              <optgroup key={group.title} label={group.title}>
                {group.sections.map((id) => (
                  <option key={id} value={id}>
                    {SETTINGS[id].title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>
        <div ref={content} className={`${SCROLLER} flex-1 space-y-3 bg-fd-background p-2.5 @xl:p-4`}>
          {searching && matches.length === 0 && (
            <p role="status" className="px-2 py-4 text-xs text-fd-muted-foreground">
              未找到匹配的设置。
            </p>
          )}
          {matches.map(({ id, entries }) => (
            <section key={id} aria-label={SETTINGS[id].title} className="@container/settings">
              {searching && (
                <h4 className="mb-1.5 px-1 text-xs font-semibold text-fd-muted-foreground">
                  {SETTINGS[id].title}
                </h4>
              )}
              <div className={`${CARD} divide-y divide-fd-border`}>
                {entries.map(({ label, description, control, stacked }) => (
                  <div
                    key={label}
                    className={`flex min-w-0 flex-col gap-2 px-3 py-2.5 @lg/settings:px-4 ${stacked ? '' : '@lg/settings:flex-row @lg/settings:items-center @lg/settings:justify-between'}`}
                  >
                    <div className="min-w-0">
                      <p className="text-xs font-semibold">{label}</p>
                      {description && (
                        <p className="mt-0.5 text-[11px] leading-relaxed text-fd-muted-foreground">
                          {description}
                        </p>
                      )}
                    </div>
                    <div className="min-w-0 shrink-0">{control}</div>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </ConsoleDialog>
  );
}

const RANGES = {
  '7d': {
    users: '1,284',
    actions: '342',
    delta: '+34%',
    login: 99.4,
    jobs: '98.2%',
    bars: [42, 65, 58, 84, 72, 91, 78],
    health: [94, 98, 91, 96, 99],
  },
  '30d': {
    users: '4,910',
    actions: '1,486',
    delta: '+21%',
    login: 99.1,
    jobs: '96.8%',
    bars: [55, 62, 74, 68, 88, 79, 94],
    health: [92, 97, 89, 94, 98],
  },
  '90d': {
    users: '12,640',
    actions: '4,290',
    delta: '+48%',
    login: 99.3,
    jobs: '97.5%',
    bars: [38, 52, 61, 75, 82, 87, 96],
    health: [96, 98, 91, 95, 99],
  },
} as const;
type Range = keyof typeof RANGES;

const HEALTH_LABELS = ['触达率', '回调成功率', '启用率', '导入通过率', '导出成功率'] as const;
const HEALTH_LABEL_POSITIONS = [
  [120, 14, 'middle'],
  [179, 67, 'start'],
  [171, 142, 'middle'],
  [69, 142, 'middle'],
  [61, 67, 'end'],
] as const;

function radarPoint(index: number, radius: number) {
  const angle = (index * 2 * Math.PI) / HEALTH_LABELS.length - Math.PI / 2;
  return [120 + Math.cos(angle) * radius, 78 + Math.sin(angle) * radius] as const;
}

function HealthRadar({ values }: { values: readonly number[] }) {
  return (
    <svg
      role="img"
      aria-label={`健康雷达图：${HEALTH_LABELS.map((label, index) => `${label} ${values[index]}%`).join('，')}`}
      viewBox="0 0 240 152"
      className="mx-auto h-[150px] w-full max-w-[270px]"
    >
      {[0.25, 0.5, 0.75, 1].map((scale) => (
        <polygon
          key={scale}
          points={HEALTH_LABELS.map((_, index) => radarPoint(index, 53 * scale).join(',')).join(' ')}
          fill="none"
          stroke="var(--color-fd-border)"
        />
      ))}
      {HEALTH_LABELS.map((label, index) => {
        const [x, y] = radarPoint(index, 53);
        const [labelX, labelY, anchor] = HEALTH_LABEL_POSITIONS[index];
        return (
          <g key={label}>
            <line x1="120" y1="78" x2={x} y2={y} stroke="var(--color-fd-border)" />
            <text
              x={labelX}
              y={labelY}
              fill="var(--color-fd-muted-foreground)"
              fontSize="10"
              textAnchor={anchor}
            >
              {label}
            </text>
          </g>
        );
      })}
      <polygon
        points={values.map((value, index) => radarPoint(index, (53 * value) / 100).join(',')).join(' ')}
        fill="var(--demo-accent-soft)"
        stroke="var(--demo-accent)"
        strokeWidth="1.5"
      />
      {values.map((value, index) => {
        const [x, y] = radarPoint(index, (53 * value) / 100);
        return <circle key={HEALTH_LABELS[index]} cx={x} cy={y} r="2.4" fill="var(--demo-accent)" />;
      })}
    </svg>
  );
}

function LoginDonut({ value }: { value: number }) {
  return (
    <div className="flex min-h-[150px] flex-wrap items-center justify-center gap-2 @3xl:gap-3">
      <svg
        role="img"
        aria-label={`登录成功率 ${value}%`}
        viewBox="0 0 112 112"
        className="size-[104px] shrink-0"
      >
        <circle cx="56" cy="56" r="44" fill="none" stroke="var(--color-fd-muted)" strokeWidth="8" />
        <circle
          cx="56"
          cy="56"
          r="44"
          fill="none"
          stroke="var(--demo-accent)"
          strokeWidth="8"
          pathLength="100"
          strokeDasharray={`${value} 100`}
          transform="rotate(-90 56 56)"
        />
        <text x="56" y="54" fill="currentColor" fontSize="19" fontWeight="650" textAnchor="middle">
          {value}%
        </text>
        <text x="56" y="69" fill="var(--color-fd-muted-foreground)" fontSize="9" textAnchor="middle">
          登录成功
        </text>
      </svg>
      <div className="flex flex-col gap-2 text-[11px] text-fd-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-[color:var(--demo-accent)]" />
          成功
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-full border border-fd-border bg-fd-muted" />
          失败 {(100 - value).toFixed(1)}%
        </span>
      </div>
    </div>
  );
}

const NOTICE_TITLE = 'Q4 平台安全维护通知';

type AuditReceipt = {
  readonly traceId: string;
  readonly action: string;
  readonly actor: string;
  readonly time: string;
  readonly snapshot: string;
  readonly success: boolean;
};

type Alert = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly time: string;
};

type ApprovalStatus = 'pending' | 'approved' | 'rejected';
type Approval = {
  readonly status: ApprovalStatus;
  readonly attempt: number;
  readonly receipts: readonly AuditReceipt[];
  readonly alerts: readonly Alert[];
};

const INITIAL_APPROVAL: Approval = { status: 'pending', attempt: 1, receipts: [], alerts: [] };

const INITIAL_ALERTS: readonly Alert[] = [
  {
    id: 'notice-passkey',
    title: 'Passkey 与两步验证上线指南',
    description: '系统公告 · 已发布至全体成员',
    time: '今天 10:24',
  },
  {
    id: 'sse-webhook',
    title: 'Webhook 重试队列恢复',
    description: 'SSE · 6 项回调已完成补投',
    time: '今天 09:42',
  },
];

const INITIAL_AUDIT: readonly AuditReceipt[] = [
  {
    traceId: '0194c9a4-7b24-7101-8000-000000000001',
    action: '更新角色权限',
    actor: '系统超管',
    time: '今天 10:36',
    snapshot: '运营管理员 · 追加 notice:write',
    success: true,
  },
  {
    traceId: '0194c9a4-7b24-7101-8000-000000000002',
    action: '发布通知公告',
    actor: '林若宁',
    time: '今天 10:24',
    snapshot: 'Passkey 与两步验证上线指南 · 草稿 → 已发布',
    success: true,
  },
  {
    traceId: '0194c9a4-7b24-7101-8000-000000000003',
    action: '禁用测试账号',
    actor: '系统超管',
    time: '今天 09:18',
    snapshot: 'staging_bot · 启用 → 停用',
    success: true,
  },
  {
    traceId: '0194c9a4-7b24-7101-8000-000000000004',
    action: '拦截越权导出',
    actor: '权限服务',
    time: '今天 08:56',
    snapshot: 'Cedar · 数据范围校验未通过',
    success: false,
  },
];

function Dashboard({
  range,
  onRangeChange,
  preferences,
  reduceMotion,
  receipts,
  alerts,
  navigate,
}: {
  range: Range;
  onRangeChange: (range: Range) => void;
  preferences: Preferences;
  reduceMotion: boolean;
  receipts: readonly AuditReceipt[];
  alerts: readonly Alert[];
  navigate: (page: Page) => void;
}) {
  const data = RANGES[range];
  const density = DENSITIES[preferences.density];
  const metrics = [
    { title: '活跃用户', value: data.users, icon: Users },
    { title: '管理操作', value: data.actions, icon: Activity, delta: data.delta },
    { title: '登录成功率', value: `${data.login}%`, icon: ShieldCheck },
    { title: '异步任务健康度', value: data.jobs, icon: Check },
  ];

  return (
    <div className={`flex flex-col ${density.spacing}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">概览看板</h3>
        <Segmented
          label="统计周期"
          value={range}
          options={[
            { value: '7d', label: '7d' },
            { value: '30d', label: '30d' },
            { value: '90d', label: '90d' },
          ]}
          onChange={onRangeChange}
        />
      </div>
      <div className="grid grid-cols-2 gap-[inherit] @2xl:grid-cols-4">
        {metrics.map(({ title, value, icon: Icon, delta }) => (
          <article key={title} className={`${CARD} ${density.card}`}>
            <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-fd-muted-foreground">
              <span>{title}</span>
              <Icon aria-hidden="true" className={`size-3.5 shrink-0 ${ACCENT_TEXT}`} />
            </div>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5">
              <span className="text-xl font-semibold tracking-tight tabular-nums @3xl:text-2xl">{value}</span>
              {delta && (
                <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                  {delta}
                </span>
              )}
            </div>
          </article>
        ))}
      </div>

      <div className="grid gap-[inherit] @xl:grid-cols-2 @4xl:grid-cols-[1.2fr_1fr_1fr]">
        <article className={`${CARD} ${density.card}`}>
          <h4 className="text-xs font-semibold">管理操作趋势</h4>
          <div
            role="img"
            aria-label={`管理操作趋势，分为七个时段，共 ${data.actions} 次`}
            className="mt-2 flex h-[132px] items-end gap-2 border-b border-fd-border px-1"
          >
            {data.bars.map((height, index) => (
              <motion.span
                key={index}
                initial={false}
                animate={{ height: `${height}%` }}
                transition={{ duration: reduceMotion ? 0 : 0.33, ease: 'easeOut' }}
                className={`min-w-0 flex-1 rounded-t-sm bg-[color:var(--demo-accent)] ${index === 6 ? '' : 'opacity-45'}`}
              />
            ))}
          </div>
          <div
            aria-hidden="true"
            className="mt-1.5 flex justify-between text-[10px] text-fd-muted-foreground"
          >
            <span>周期开始</span>
            <span>今天</span>
          </div>
        </article>
        <article className={`${CARD} ${density.card}`}>
          <h4 className="text-xs font-semibold">健康雷达</h4>
          <HealthRadar values={data.health} />
        </article>
        <article className={`${CARD} ${density.card}`}>
          <h4 className="text-xs font-semibold">登录统计</h4>
          <LoginDonut value={data.login} />
        </article>
      </div>

      <div className="grid gap-[inherit] @xl:grid-cols-2">
        <article className={`${CARD} ${density.card}`}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">近期审计</h4>
            <button
              type="button"
              className={`cursor-pointer text-[11px] hover:underline ${ACCENT_TEXT}`}
              onClick={() => navigate('audit')}
            >
              查看审计
            </button>
          </div>
          <ol className="mt-2 divide-y divide-fd-border" aria-live="polite">
            {receipts.slice(0, 3).map((receipt) => (
              <li key={receipt.traceId} className="flex min-w-0 items-start gap-2 py-2 text-xs">
                <Activity aria-hidden="true" className={`mt-0.5 size-3.5 shrink-0 ${ACCENT_TEXT}`} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{receipt.action}</span>
                  <span className="block truncate text-[11px] text-fd-muted-foreground">
                    {receipt.snapshot}
                  </span>
                </span>
                <span className="shrink-0 text-[10px] text-fd-muted-foreground">{receipt.time}</span>
              </li>
            ))}
          </ol>
        </article>
        <article className={`${CARD} ${density.card}`}>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold">公告与实时通知</h4>
            <button
              type="button"
              className={`cursor-pointer text-[11px] hover:underline ${ACCENT_TEXT}`}
              onClick={() => navigate('notices')}
            >
              查看公告
            </button>
          </div>
          <ol className="mt-2 divide-y divide-fd-border" aria-live="polite">
            {alerts.slice(0, 3).map((alert) => (
              <li key={alert.id} className="flex min-w-0 items-start gap-2 py-2 text-xs">
                <Bell aria-hidden="true" className={`mt-0.5 size-3.5 shrink-0 ${ACCENT_TEXT}`} />
                <span className="min-w-0 flex-1">
                  <span className="block font-medium">{alert.title}</span>
                  <span className="block truncate text-[11px] text-fd-muted-foreground">
                    {alert.description}
                  </span>
                </span>
                <span className="shrink-0 text-[10px] text-fd-muted-foreground">{alert.time}</span>
              </li>
            ))}
          </ol>
        </article>
      </div>
    </div>
  );
}

type TableRow = { id: string; cells: readonly ReactNode[]; highlighted?: boolean };

function DataTable({
  title,
  columns,
  rows,
  preferences,
  className = '',
}: {
  title: string;
  columns: readonly string[];
  rows: readonly TableRow[];
  preferences: Preferences;
  className?: string;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / preferences.pageSize));
  const currentPage = Math.min(page, pages - 1);
  const start = currentPage * preferences.pageSize;
  const visible = rows.slice(start, start + preferences.pageSize);
  const cell = DENSITIES[preferences.density].cell;
  const scroll = useRef<HTMLDivElement>(null);

  function changePage(next: number) {
    setPage(next);
    scroll.current?.scrollTo({ top: 0 });
  }

  return (
    <div className={`${CARD} overflow-hidden ${className}`}>
      <div ref={scroll} className={`${SCROLLER} max-h-[374px]`}>
        <table aria-label={title} className="w-full border-separate border-spacing-0 text-left text-xs">
          <thead
            className={`bg-fd-muted text-[11px] text-fd-muted-foreground ${preferences.sticky ? 'sticky top-0 z-1' : ''}`}
          >
            <tr>
              {columns.map((column) => (
                <th
                  scope="col"
                  key={column}
                  className={`border-b border-fd-border font-medium whitespace-nowrap ${cell}`}
                >
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((row) => (
              <tr
                key={row.id}
                className={`hover:bg-fd-accent ${row.highlighted ? 'bg-[color:var(--demo-accent-soft)]' : preferences.zebra ? 'even:bg-fd-muted/55' : ''}`}
              >
                {row.cells.map((content, index) => (
                  <td key={columns[index]} className={`border-b border-fd-border align-middle ${cell}`}>
                    {content}
                  </td>
                ))}
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={columns.length} className="px-3 py-10 text-center text-fd-muted-foreground">
                  没有匹配的记录。
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-fd-border px-3 py-1.5 text-[11px] text-fd-muted-foreground">
        <span>
          共 {rows.length} 条 · 每页 {preferences.pageSize} 条
        </span>
        <div className="flex items-center gap-1">
          <IconButton label="上一页" disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>
            <ChevronLeft className="size-3.5" />
          </IconButton>
          <span className="tabular-nums">
            {currentPage + 1} / {pages}
          </span>
          <IconButton
            label="下一页"
            disabled={currentPage >= pages - 1}
            onClick={() => changePage(currentPage + 1)}
          >
            <ChevronRight className="size-3.5" />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

const DEPARTMENTS = [
  { id: 'platform', label: '平台治理部', teams: [] },
  {
    id: 'engineering',
    label: '研发中心',
    teams: [
      { id: 'frontend', label: '前端工程组' },
      { id: 'backend', label: '后端工程组' },
    ],
  },
  { id: 'operations', label: '运维安全部', teams: [{ id: 'security', label: '安全响应组' }] },
] as const;

const DEPARTMENT_NAMES = Object.fromEntries(
  DEPARTMENTS.flatMap((department) => [department, ...department.teams]).map(({ id, label }) => [id, label]),
);

const USERS = [
  ['系统超管', 'admin', 'platform', '系统超管', true],
  ['林若宁', 'ruoning.lin', 'platform', '运营管理员', true],
  ['陈景行', 'jingxing.chen', 'engineering', '研发主管', true],
  ['沈安然', 'anran.shen', 'frontend', '研发成员', true],
  ['周予溪', 'yuxi.zhou', 'backend', '研发成员', true],
  ['许晨曦', 'chenxi.xu', 'operations', '安全审计员', true],
  ['江映雪', 'yingxue.jiang', 'security', '安全审计员', true],
  ['顾子墨', 'zimo.gu', 'frontend', '研发成员', true],
  ['宋知远', 'zhiyuan.song', 'backend', '研发成员', true],
  ['徐静舒', 'jingshu.xu', 'platform', '运营管理员', true],
  ['测试机器人', 'staging_bot', 'engineering', '研发成员', false],
  ['唐雨桐', 'yutong.tang', 'operations', '安全审计员', true],
  ['贺思源', 'siyuan.he', 'security', '安全审计员', true],
  ['叶书言', 'shuyan.ye', 'backend', '研发成员', true],
  ['方星野', 'xingye.fang', 'frontend', '研发成员', false],
  ['程嘉宁', 'jianing.cheng', 'frontend', '研发成员', true],
  ['谢云帆', 'yunfan.xie', 'engineering', '研发主管', true],
  ['傅明川', 'mingchuan.fu', 'backend', '研发成员', true],
  ['梁清和', 'qinghe.liang', 'platform', '运营管理员', true],
  ['何以沫', 'yimo.he', 'operations', '安全审计员', true],
  ['夏语禾', 'yuhe.xia', 'frontend', '研发成员', true],
  ['邵文渊', 'wenyuan.shao', 'security', '安全审计员', true],
] as const;

function UsersPage({ preferences }: { preferences: Preferences }) {
  const [department, setDepartment] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<readonly string[]>([]);
  const departments = DEPARTMENTS.find(({ id }) => id === department)?.teams;
  const accepted = [department, ...(departments ?? []).map(({ id }) => id)];
  const filtered = USERS.filter(
    ([name, username, dept, role]) =>
      (department === 'all' || accepted.includes(dept)) &&
      `${name} ${username} ${role}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const selectedUser = filtered.find((user) => user[1] === selected);

  function chooseDepartment(next: string) {
    setDepartment(next);
    setSelected(null);
  }

  function departmentButton(id: string, label: string) {
    return (
      <button
        type="button"
        aria-pressed={department === id}
        onClick={() => chooseDepartment(id)}
        className={`min-h-7 min-w-0 flex-1 cursor-pointer truncate rounded px-1.5 text-left text-[11px] focus-visible:outline-2 ${department === id ? ACTIVE + ' font-semibold' : 'hover:bg-fd-accent'}`}
      >
        {label}
      </button>
    );
  }

  return (
    <div className={`flex flex-col ${DENSITIES[preferences.density].spacing}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">用户管理</h3>
        <code className={`${BADGE} bg-fd-card font-mono`}>
          <ShieldCheck aria-hidden="true" className={`size-3.5 ${ACCENT_TEXT}`} />
          {'<Can permission="user:write" />'}
        </code>
      </div>
      <div className="grid min-w-0 gap-[inherit] @xl:grid-cols-[142px_minmax(0,1fr)] @3xl:grid-cols-[158px_minmax(0,1fr)]">
        <aside aria-label="部门树" className={`${CARD} self-start p-2.5`}>
          <h4 className="mb-1.5 flex items-center gap-1.5 px-1.5 text-[11px] font-semibold">
            <Building2 aria-hidden="true" className="size-3.5" />
            部门树
          </h4>
          <div className="flex flex-wrap gap-0.5 @xl:flex-col">
            <div className="flex">{departmentButton('all', '全部部门')}</div>
            {DEPARTMENTS.map(({ id, label, teams }) => {
              const expanded = !collapsed.includes(id);
              return (
                <div key={id}>
                  <div className="flex items-center gap-0.5">
                    {departmentButton(id, label)}
                    {teams.length > 0 && (
                      <IconButton
                        label={`${expanded ? '折叠' : '展开'}${label}`}
                        aria-expanded={expanded}
                        onClick={() =>
                          setCollapsed((current) =>
                            expanded ? [...current, id] : current.filter((item) => item !== id),
                          )
                        }
                        className="size-5"
                      >
                        {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                      </IconButton>
                    )}
                  </div>
                  {expanded && teams.length > 0 && (
                    <div className="ml-2.5 flex flex-wrap border-l border-fd-border pl-1 @xl:flex-col">
                      {teams.map((team) => (
                        <div key={team.id} className="flex">
                          {departmentButton(team.id, team.label)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>
        <div className="min-w-0 space-y-2.5">
          <SearchField
            label="搜索用户"
            placeholder="搜索姓名、账号、角色"
            value={query}
            onChange={setQuery}
            className="max-w-64"
          />
          {selectedUser && (
            <div className={`${CARD} flex flex-wrap items-center gap-2 p-2.5 text-xs`}>
              <Users aria-hidden="true" className={`size-4 ${ACCENT_TEXT}`} />
              <strong>{selectedUser[0]}</strong>
              <span className="text-fd-muted-foreground">
                @{selectedUser[1]} · {DEPARTMENT_NAMES[selectedUser[2]]} · {selectedUser[3]}
              </span>
              <IconButton label="关闭用户详情" onClick={() => setSelected(null)} className="ml-auto">
                <X className="size-3.5" />
              </IconButton>
            </div>
          )}
          <DataTable
            key={`${department}:${query}:${preferences.pageSize}`}
            title="用户列表"
            columns={['用户', '所属部门', '角色', '状态']}
            preferences={preferences}
            rows={filtered.map(([name, username, dept, role, enabled]) => ({
              id: username,
              highlighted: username === selected,
              cells: [
                <button
                  type="button"
                  aria-expanded={username === selected}
                  onClick={() => setSelected(username === selected ? null : username)}
                  className="block cursor-pointer text-left focus-visible:outline-2"
                >
                  <span className={`block font-medium whitespace-nowrap hover:underline ${ACCENT_TEXT}`}>
                    {name}
                  </span>
                  <span className="block font-mono text-[10px] whitespace-nowrap text-fd-muted-foreground">
                    @{username}
                  </span>
                </button>,
                <span className="whitespace-nowrap">{DEPARTMENT_NAMES[dept]}</span>,
                <span className={`${BADGE} bg-fd-muted`}>{role}</span>,
                <span
                  className={`${BADGE} ${enabled ? 'text-emerald-700 dark:text-emerald-400' : 'bg-fd-muted text-fd-muted-foreground'}`}
                >
                  <span className="size-1.5 rounded-full bg-current" />
                  {enabled ? '启用' : '停用'}
                </span>,
              ],
            }))}
          />
        </div>
      </div>
    </div>
  );
}

const ROLES = [
  { title: '系统超管', key: 'super_admin', scope: 'ALL', detail: '全局数据', permissions: PERMISSIONS },
  {
    title: '研发主管',
    key: 'engineering_lead',
    scope: 'DEPT_AND_CHILDREN',
    detail: '本部门及下级',
    permissions: ['user:read', 'department:read', 'audit:read'],
  },
  {
    title: '运营管理员',
    key: 'notice_manager',
    scope: 'DEPT_ONLY',
    detail: '仅本部门',
    permissions: ['user:read', 'notice:write', 'notice:read'],
  },
  {
    title: '安全审计员',
    key: 'security_auditor',
    scope: 'CUSTOM',
    detail: '平台治理部、运维安全部',
    permissions: ['audit:read', 'user:read'],
  },
  {
    title: '研发成员',
    key: 'developer',
    scope: 'SELF_ONLY',
    detail: '仅本人',
    permissions: ['notice:read', 'session:read'],
  },
] as const;

function RolesPage({ preferences }: { preferences: Preferences }) {
  return (
    <div className={`flex flex-col ${DENSITIES[preferences.density].spacing}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">角色权限</h3>
        <span className={`${BADGE} bg-fd-card`}>
          <ShieldCheck aria-hidden="true" className="size-3.5" />
          Cedar · 操作权限
        </span>
      </div>
      <DataTable
        key={preferences.pageSize}
        title="角色列表"
        columns={['角色', '数据范围', '操作权限']}
        preferences={preferences}
        rows={ROLES.map((role) => ({
          id: role.key,
          cells: [
            <div>
              <div className="font-medium whitespace-nowrap">{role.title}</div>
              <code className="text-[10px] text-fd-muted-foreground">{role.key}</code>
            </div>,
            <div>
              <code className={`${BADGE} ${ACTIVE} font-mono`}>{role.scope}</code>
              <div className="mt-1 whitespace-nowrap text-[11px] text-fd-muted-foreground">{role.detail}</div>
            </div>,
            <PermissionBadges permissions={role.permissions} />,
          ],
        }))}
      />
    </div>
  );
}

function NoticesPage({
  approval,
  preferences,
  openAssistant,
  openAudit,
}: {
  approval: Approval;
  preferences: Preferences;
  openAssistant: () => void;
  openAudit: () => void;
}) {
  const stateLabel = { pending: '草稿', approved: '已发布', rejected: '草稿（拒发）' }[approval.status];
  const notices = [
    {
      title: NOTICE_TITLE,
      audience: '研发中心、运维安全部',
      status: stateLabel,
      read: approval.status === 'approved' ? '0 / 42' : '—',
      updated: approval.status === 'pending' ? '今天 10:49' : '刚刚',
      selected: true,
    },
    {
      title: 'Passkey 与两步验证上线指南',
      audience: '全体成员',
      status: '已发布',
      read: '126 / 128',
      updated: '今天 10:24',
    },
    {
      title: '旧版导出任务归档策略',
      audience: '运维安全部',
      status: '已撤回',
      read: '18 / 18',
      updated: '昨天 17:16',
    },
    {
      title: '研发环境凭证轮换安排',
      audience: '研发中心',
      status: '已发布',
      read: '36 / 43',
      updated: '昨天 14:08',
    },
    { title: '年度数据权限复核', audience: '各部门负责人', status: '草稿', read: '—', updated: '昨天 09:55' },
  ];

  return (
    <div className={`flex flex-col ${DENSITIES[preferences.density].spacing}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">通知公告</h3>
        <button type="button" className={BUTTON} onClick={openAssistant}>
          <Bot aria-hidden="true" className={`size-3.5 ${ACCENT_TEXT}`} />
          查看 AI 提案
        </button>
      </div>
      <DataTable
        key={preferences.pageSize}
        title="公告列表"
        columns={['公告标题', '受众范围', '状态', '已读', '更新时间']}
        preferences={preferences}
        rows={notices.map((notice) => ({
          id: notice.title,
          highlighted: notice.selected,
          cells: [
            <span className="font-medium">{notice.title}</span>,
            <span className="text-fd-muted-foreground">{notice.audience}</span>,
            <span
              aria-live={notice.selected ? 'polite' : undefined}
              className={`${BADGE} ${notice.status === '已发布' ? 'text-emerald-700 dark:text-emerald-400' : 'text-fd-muted-foreground'}`}
            >
              {notice.status}
            </span>,
            <span className="font-mono whitespace-nowrap text-fd-muted-foreground">{notice.read}</span>,
            <span className="whitespace-nowrap text-fd-muted-foreground">{notice.updated}</span>,
          ],
        }))}
      />
      <div className={`${CARD} flex flex-wrap items-center justify-between gap-2 p-3 text-xs`}>
        <span className="flex items-center gap-1.5">
          <ShieldCheck aria-hidden="true" className={`size-3.5 ${ACCENT_TEXT}`} />
          <code className="font-mono">notice:write</code>
          <span className="text-fd-muted-foreground">· 写入前需人工审批</span>
        </span>
        <button
          type="button"
          onClick={openAudit}
          className={`cursor-pointer text-[11px] hover:underline ${ACCENT_TEXT}`}
        >
          查看审计回执
        </button>
      </div>
    </div>
  );
}

function AuditPage({
  receipts,
  preferences,
}: {
  receipts: readonly AuditReceipt[];
  preferences: Preferences;
}) {
  const { copiedKey, copy } = useCopyFeedback();
  const [copyError, setCopyError] = useState(false);

  return (
    <div className={`flex flex-col ${DENSITIES[preferences.density].spacing}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold tracking-tight">审计日志</h3>
        <span className={`${BADGE} bg-fd-card`}>
          <LockKeyhole aria-hidden="true" className="size-3.5" />
          不可变操作快照
        </span>
      </div>
      <DataTable
        key={preferences.pageSize}
        title="审计记录"
        columns={['操作', '执行人', '操作快照', 'traceId', '时间']}
        preferences={preferences}
        rows={receipts.map((receipt) => ({
          id: receipt.traceId,
          cells: [
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium whitespace-nowrap">{receipt.action}</span>
              <span
                className={`${BADGE} ${receipt.success ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'}`}
              >
                {receipt.success ? '成功' : '拦截'}
              </span>
            </div>,
            <span className="whitespace-nowrap">{receipt.actor}</span>,
            <span className="text-[11px] text-fd-muted-foreground">{receipt.snapshot}</span>,
            <button
              type="button"
              title={receipt.traceId}
              aria-label={`复制 traceId ${receipt.traceId}`}
              className={`${BADGE} cursor-pointer bg-fd-muted font-mono hover:bg-fd-accent focus-visible:outline-2`}
              onClick={() => {
                void copy(receipt.traceId, receipt.traceId).then((ok) => setCopyError(!ok));
              }}
            >
              {copiedKey === receipt.traceId ? (
                <>
                  <Check className="size-3" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="size-3" />
                  {receipt.traceId.slice(0, 13)}…{receipt.traceId.slice(-4)}
                </>
              )}
            </button>,
            <span className="whitespace-nowrap text-fd-muted-foreground">{receipt.time}</span>,
          ],
        }))}
      />
      {copyError && (
        <p role="status" className="text-xs text-fd-muted-foreground">
          无法访问剪贴板，可在 traceId 上悬停查看完整编号。
        </p>
      )}
    </div>
  );
}

function AssistantDrawer({
  page,
  approval,
  decide,
  replay,
  onClose,
  onAudit,
}: {
  page: Page;
  approval: Approval;
  decide: (status: Exclude<ApprovalStatus, 'pending'>) => void;
  replay: () => void;
  onClose: () => void;
  onAudit: () => void;
}) {
  const latest = approval.status === 'pending' ? undefined : approval.receipts[0];
  const label = { pending: '待审批', approved: '已批准 · 已执行', rejected: '已拒绝' }[approval.status];

  return (
    <aside
      aria-label="AI 助手"
      className="absolute inset-0 z-10 flex min-h-0 min-w-0 shrink-0 flex-col border-l border-fd-border bg-fd-card shadow-lg @3xl/shell:static @3xl/shell:w-[min(360px,49%)] @3xl/shell:shadow-none"
    >
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-fd-border px-3">
        <Bot aria-hidden="true" className={`size-4 ${ACCENT_TEXT}`} />
        <h3 className="flex-1 truncate text-xs font-semibold">Verluma AI 助手</h3>
        <IconButton label="关闭 AI 助手" onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </header>
      <div className={`${SCROLLER} flex flex-1 flex-col gap-3 p-3 @md:p-4`}>
        <div className="flex items-center gap-1.5 text-[11px] text-fd-muted-foreground">
          <span className="size-1.5 rounded-full bg-emerald-500" />
          页面上下文 · {PAGES[page].title}
        </div>
        <p className="ml-auto max-w-[94%] rounded-lg rounded-tr-xs bg-fd-foreground px-3 py-2 text-xs leading-relaxed text-fd-background">
          核对「{NOTICE_TITLE}」的定向部门，无误后发布并推送站内信。
        </p>
        <div className={`${CARD} space-y-1 p-2.5 text-xs`}>
          <div className="flex items-center gap-1.5 font-medium">
            <Check className={`size-3.5 ${ACCENT_TEXT}`} />
            只读工具核验完成{' '}
            <span className="ml-auto font-mono text-[10px] text-fd-muted-foreground">2 / 2</span>
          </div>
          <p className="font-mono text-[10px] leading-relaxed text-fd-muted-foreground">
            notices.getById · departments.list
          </p>
        </div>
        <div className={`${CARD} space-y-3 p-3 text-xs`}>
          <div className="flex items-start gap-2">
            <ShieldAlert aria-hidden="true" className={`mt-0.5 size-4 shrink-0 ${ACCENT_TEXT}`} />
            <div className="min-w-0 flex-1">
              <h4 className="font-semibold">发布系统公告</h4>
              <p className="mt-0.5 text-[11px] text-fd-muted-foreground">写入提案 · 需要人工审批</p>
            </div>
            <span
              aria-live="polite"
              className={`${BADGE} ${approval.status === 'pending' ? 'text-amber-800 dark:text-amber-300' : approval.status === 'approved' ? ACTIVE : 'text-rose-700 dark:text-rose-400'}`}
            >
              {label}
            </span>
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 rounded-md bg-fd-muted p-2.5 text-[11px]">
            <dt className="text-fd-muted-foreground">Cedar 权限</dt>
            <dd className="font-mono">ai:mutate + notice:write</dd>
            <dt className="text-fd-muted-foreground">状态跃迁</dt>
            <dd className="font-mono">draft → published</dd>
            <dt className="text-fd-muted-foreground">定向受众</dt>
            <dd>研发中心、运维安全部（42 人）</dd>
          </dl>
          {latest ? (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-fd-muted-foreground">
                {latest.success ? '已发布，SSE 通知已推送。' : '拦截写入，公告仍为草稿。'}
              </span>
              <button type="button" className={`${BUTTON} shrink-0`} onClick={replay}>
                <RotateCcw aria-hidden="true" className="size-3.5" />
                重演
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => decide('approved')}
                className="inline-flex min-h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md bg-[color:var(--demo-accent)] px-2.5 text-xs font-semibold text-[color:var(--demo-accent-contrast)] hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2"
              >
                <Check aria-hidden="true" className="size-3.5" />
                批准并执行
              </button>
              <button type="button" className={BUTTON} onClick={() => decide('rejected')}>
                <X aria-hidden="true" className="size-3.5" />
                拒绝
              </button>
            </div>
          )}
        </div>
        {latest && (
          <div className={`${CARD} p-2.5 text-[11px]`}>
            <div className="flex items-center justify-between gap-2">
              <strong>不可变审计回执</strong>
              <button
                type="button"
                className={`cursor-pointer hover:underline ${ACCENT_TEXT}`}
                onClick={onAudit}
              >
                查看审计日志
              </button>
            </div>
            <code className="mt-1 block break-all font-mono text-fd-muted-foreground">{latest.traceId}</code>
          </div>
        )}
      </div>
    </aside>
  );
}

function chromeClass(mode: SurfaceMode | null) {
  if (mode === 'dark')
    return 'border-zinc-800 bg-zinc-950 text-zinc-100 [--demo-accent:var(--demo-accent-dark)]';
  if (mode === 'light')
    return 'border-zinc-200 bg-white text-zinc-900 [--demo-accent:var(--demo-accent-light)]';
  return 'border-fd-border bg-fd-card text-fd-foreground';
}

function PageLink({
  page,
  current,
  navigate,
  className = '',
}: {
  page: Page;
  current: Page;
  navigate: (page: Page) => void;
  className?: string;
}) {
  const { title, icon: Icon } = PAGES[page];
  return (
    <button
      type="button"
      aria-current={page === current ? 'page' : undefined}
      onClick={() => navigate(page)}
      className={`flex min-h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-[11px] font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 ${page === current ? ACTIVE : 'opacity-75 hover:bg-current/8 hover:opacity-100'} ${className}`}
    >
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="truncate">{title}</span>
    </button>
  );
}

function Sidebar({
  page,
  preferences,
  navigate,
  onSettings,
}: {
  page: Page;
  preferences: Preferences;
  navigate: (page: Page) => void;
  onSettings: () => void;
}) {
  const activeGroup =
    NAV_GROUPS.find((group) => group.items.some((item) => item.page === page)) ?? NAV_GROUPS[0];
  const groups = preferences.layout === 'sidebar' ? NAV_GROUPS : [activeGroup];

  return (
    <aside
      className={`col-start-1 hidden shrink-0 border-r @xl/shell:flex ${preferences.layout === 'mixed' ? 'row-start-2' : 'row-span-2 row-start-1'} ${chromeClass(preferences.sidebar)}`}
    >
      {preferences.layout === 'dual' && (
        <nav
          aria-label="主导航"
          className="flex w-11 shrink-0 flex-col items-center gap-2 border-r border-inherit p-1.5"
        >
          <img src={appLogoUrl} alt="Verluma" width={23} height={23} className="mb-3 mt-1" />
          {NAV_GROUPS.map((group) => (
            <IconButton
              key={group.title}
              label={group.title}
              aria-pressed={group === activeGroup}
              className={group === activeGroup ? ACTIVE : ''}
              onClick={() => navigate(group.defaultPage)}
            >
              <group.icon className="size-4" />
            </IconButton>
          ))}
        </nav>
      )}
      <div className="flex w-[152px] flex-col px-2 py-2.5 @4xl/shell:w-[172px]">
        {preferences.layout === 'sidebar' && (
          <div className="px-1.5 pb-3 pt-0.5">
            <Brand />
          </div>
        )}
        <nav aria-label="侧边导航" className={`${SCROLLER} flex-1 space-y-3`}>
          {groups.map((group) => (
            <div key={group.title}>
              <p className="mb-1 px-1.5 text-[10px] font-medium opacity-55">{group.title}</p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon;
                  if (item.page) {
                    return (
                      <PageLink
                        key={item.title}
                        page={item.page}
                        current={page}
                        navigate={navigate}
                        className="w-full"
                      />
                    );
                  }
                  return (
                    <span
                      key={item.title}
                      className="flex min-h-7 w-full select-none items-center gap-1.5 rounded-md px-1.5 text-left text-[11px] font-medium opacity-65"
                    >
                      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span className="truncate">{item.title}</span>
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
        {/* 复刻 apps/admin/src/components/layout/nav-user.tsx 侧栏底部用户区样式 */}
        <div className="mt-2 pt-1.5">
          <button
            type="button"
            onClick={onSettings}
            aria-label="系统超管设置"
            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-current/8 focus-visible:outline-2"
          >
            <Avatar className="size-7 shrink-0" />
            <span className="grid min-w-0 flex-1 leading-tight">
              <span className="truncate text-[11.5px] font-semibold">系统超管</span>
              <span className="truncate text-[10.5px] opacity-60">@admin</span>
            </span>
            <ChevronsUpDown
              aria-hidden="true"
              className="ms-auto hidden size-3.5 shrink-0 opacity-60 @4xl/shell:block"
            />
          </button>
        </div>
      </div>
    </aside>
  );
}

type ToolbarPanel = 'navigation' | 'notifications' | 'profile';

function AdminHeader({
  page,
  preferences,
  assistantOpen,
  alerts,
  navigate,
  onSettings,
  onCommand,
  onTheme,
  onAssistant,
}: {
  page: Page;
  preferences: Preferences;
  assistantOpen: boolean;
  alerts: readonly Alert[];
  navigate: (page: Page) => void;
  onSettings: () => void;
  onCommand: () => void;
  onTheme: () => void;
  onAssistant: () => void;
}) {
  const [panel, setPanel] = useState<ToolbarPanel | null>(null);
  const [readAlert, setReadAlert] = useState<string | undefined>();
  const [locale, setLocale] = useState<'zh' | 'en'>('zh');
  const header = useRef<HTMLElement>(null);
  const panelsId = useId();
  const topNav = preferences.layout === 'header' || preferences.layout === 'mixed';
  const unread = readAlert !== alerts[0]?.id;

  useEffect(() => {
    if (!panel) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !header.current?.contains(event.target)) setPanel(null);
    }
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  }, [panel]);

  function togglePanel(next: ToolbarPanel) {
    setPanel((current) => (current === next ? null : next));
    if (next === 'notifications') setReadAlert(alerts[0]?.id);
  }

  function openPage(next: Page) {
    setPanel(null);
    navigate(next);
  }

  return (
    <header
      ref={header}
      className={`relative z-20 row-start-1 flex h-11 shrink-0 items-center gap-1.5 border-b px-2 @xl/shell:gap-2 @xl/shell:px-3 ${topNav ? 'col-span-2 col-start-1' : 'col-start-2'} ${chromeClass(preferences.header)}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && panel) {
          event.stopPropagation();
          setPanel(null);
          header.current?.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
        }
      }}
    >
      <IconButton
        label="打开导航"
        aria-expanded={panel === 'navigation'}
        aria-controls={panel === 'navigation' ? panelsId : undefined}
        onClick={() => togglePanel('navigation')}
        className={topNav ? '@4xl/shell:hidden' : '@xl/shell:hidden'}
      >
        <PanelLeft className="size-4" />
      </IconButton>
      {topNav && (
        <div className="hidden min-w-0 shrink-0 @2xl/shell:block">
          <Brand />
        </div>
      )}
      {topNav ? (
        <nav aria-label="顶部导航" className="hidden min-w-0 items-center gap-0.5 @4xl/shell:flex">
          {preferences.layout === 'header'
            ? (Object.keys(PAGES) as Page[]).map((item) => (
                <PageLink key={item} page={item} current={page} navigate={openPage} />
              ))
            : NAV_GROUPS.map((group) => {
                const isGroupActive = group.items.some((item) => item.page === page);
                return (
                  <button
                    type="button"
                    key={group.title}
                    onClick={() => openPage(group.defaultPage)}
                    aria-pressed={isGroupActive}
                    className={`min-h-7 cursor-pointer rounded-md px-2 text-[11px] font-medium whitespace-nowrap hover:bg-current/8 focus-visible:outline-2 ${isGroupActive ? ACTIVE : ''}`}
                  >
                    {group.title}
                  </button>
                );
              })}
        </nav>
      ) : (
        <div className="flex min-w-0 items-center gap-1 overflow-hidden text-[11px] font-medium">
          <span className="hidden shrink-0 opacity-60 @3xl/shell:inline">工作台</span>
          <ChevronRight aria-hidden="true" className="hidden size-3 shrink-0 opacity-50 @3xl/shell:block" />
          <span className="truncate">{PAGES[page].title}</span>
        </div>
      )}

      <div className="ml-auto flex shrink-0 items-center gap-0.5 @2xl/shell:gap-1">
        <button
          type="button"
          aria-label="快捷指令 ⌘K"
          title="快捷指令 ⌘K"
          aria-keyshortcuts="Meta+K Control+K"
          onClick={() => {
            setPanel(null);
            onCommand();
          }}
          className="inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-current/15 px-1.5 text-[11px] hover:bg-current/8 focus-visible:outline-2 @xl/shell:px-2"
        >
          <Search aria-hidden="true" className="size-3.5 shrink-0" />
          <span className={topNav ? 'hidden @5xl/shell:inline' : 'hidden @xl/shell:inline'}>快捷指令</span>
          <kbd className="hidden rounded border border-current/15 px-1 font-mono text-[10px] opacity-70 @xl/shell:inline">
            ⌘K
          </kbd>
        </button>
        <IconButton
          label={unread ? '通知（有未读）' : '通知'}
          aria-expanded={panel === 'notifications'}
          aria-controls={panel === 'notifications' ? panelsId : undefined}
          className="relative"
          onClick={() => togglePanel('notifications')}
        >
          <Bell className="size-3.5" />
          {unread && (
            <span className="absolute right-1 top-1 size-1.5 rounded-full bg-[color:var(--demo-accent)] ring-1 ring-current/10" />
          )}
        </IconButton>
        <button
          type="button"
          aria-label={`切换语言（${locale === 'zh' ? '简体中文' : 'EN'}）`}
          title={locale === 'zh' ? '简体中文' : 'EN'}
          onClick={() => setLocale((current) => (current === 'zh' ? 'en' : 'zh'))}
          className="relative inline-flex h-7 cursor-pointer items-center justify-center gap-0.5 rounded-md px-1.5 text-[10px] hover:bg-current/8 focus-visible:outline-2"
        >
          <Languages aria-hidden="true" className="size-3.5" />
          <span className="font-medium opacity-70">{locale === 'zh' ? '中' : 'EN'}</span>
        </button>
        <IconButton label="切换主题" onClick={onTheme}>
          <Moon className="size-3.5 dark:hidden" />
          <Sun className="hidden size-3.5 dark:block" />
        </IconButton>
        <IconButton
          label="设置"
          onClick={() => {
            setPanel(null);
            onSettings();
          }}
        >
          <Settings2 className="size-3.5" />
        </IconButton>
        <IconButton
          label={assistantOpen ? '收起 AI 助手' : '打开 AI 助手'}
          aria-pressed={assistantOpen}
          onClick={() => {
            setPanel(null);
            onAssistant();
          }}
          className={assistantOpen ? ACTIVE : ''}
        >
          <Bot className="size-4" />
        </IconButton>
        <IconButton
          label="系统超管个人菜单"
          aria-expanded={panel === 'profile'}
          aria-controls={panel === 'profile' ? panelsId : undefined}
          onClick={() => togglePanel('profile')}
          className="ml-0.5 size-8"
        >
          <Avatar className="size-6" />
        </IconButton>
      </div>

      {panel === 'navigation' && (
        <nav
          id={panelsId}
          aria-label="页面导航"
          className={`${CARD} absolute left-2 top-full mt-1 w-44 p-1.5 text-fd-foreground shadow-lg`}
        >
          {(Object.keys(PAGES) as Page[]).map((item) => (
            <PageLink key={item} page={item} current={page} navigate={openPage} className="w-full" />
          ))}
        </nav>
      )}
      {panel === 'notifications' && (
        <div
          id={panelsId}
          role="region"
          aria-label="最近通知"
          className={`${CARD} absolute right-2 top-full mt-1 w-[min(290px,calc(100%-1rem))] text-fd-foreground shadow-lg`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-fd-border px-3 py-2">
            <h3 className="text-xs font-semibold">最近通知</h3>
            <button
              type="button"
              className={`cursor-pointer text-[11px] hover:underline ${ACCENT_TEXT}`}
              onClick={() => openPage('notices')}
            >
              查看公告
            </button>
          </div>
          <ul className="divide-y divide-fd-border px-3">
            {alerts.slice(0, 4).map((alert) => (
              <li key={alert.id} className="py-2">
                <p className="text-xs font-medium">{alert.title}</p>
                <p className="mt-0.5 text-[11px] text-fd-muted-foreground">
                  {alert.description} · {alert.time}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
      {panel === 'profile' && (
        <div
          id={panelsId}
          role="region"
          aria-label="系统超管个人菜单"
          className={`${CARD} absolute right-2 top-full mt-1 w-40 p-1.5 text-fd-foreground shadow-lg`}
        >
          <div className="flex items-center gap-2 border-b border-fd-border px-1.5 py-2">
            <Avatar className="size-6" />
            <span>
              <strong className="block text-xs">系统超管</strong>
              <span className="block text-[11px] text-fd-muted-foreground">@admin</span>
            </span>
          </div>
          <button
            type="button"
            className="mt-1 flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-[11px] hover:bg-fd-accent focus-visible:outline-2"
            onClick={() => {
              setPanel(null);
              onSettings();
            }}
          >
            <Settings2 aria-hidden="true" className="size-3.5" />
            设置
          </button>
          <PageLink page="roles" current={page} navigate={openPage} className="w-full" />
        </div>
      )}
    </header>
  );
}

function TabBar({
  pages,
  current,
  navigate,
  close,
}: {
  pages: readonly Page[];
  current: Page;
  navigate: (page: Page) => void;
  close: (page: Page) => void;
}) {
  return (
    <nav
      aria-label="多标签页栏"
      className="vl-scroll-thin flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-fd-border bg-fd-card px-2"
    >
      {pages.map((page) => {
        const isCurrent = page === current;
        const { title, icon: Icon } = PAGES[page];
        return (
          <div
            key={page}
            className={`flex h-7 shrink-0 items-center rounded-md border transition-colors ${
              isCurrent
                ? `border-fd-border ${ACTIVE}`
                : 'border-transparent text-fd-muted-foreground hover:bg-fd-accent/60 hover:text-fd-foreground'
            }`}
          >
            <button
              type="button"
              aria-current={isCurrent ? 'page' : undefined}
              onClick={() => navigate(page)}
              className={`flex h-full cursor-pointer items-center gap-1.5 rounded-l-md px-2 text-[11px] font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 ${
                page === 'dashboard' ? 'rounded-r-md' : 'pr-1'
              }`}
            >
              <Icon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>{title}</span>
            </button>
            {page !== 'dashboard' && (
              <IconButton
                label={`关闭${title}标签`}
                className="mr-0.5 size-5 rounded-sm opacity-60 hover:bg-current/10 hover:opacity-100"
                onClick={() => close(page)}
              >
                <X className="size-3" />
              </IconButton>
            )}
          </div>
        );
      })}
    </nav>
  );
}

type PaletteCommand = {
  id: string;
  title: string;
  subtitle?: string;
  icon: typeof Sun;
  run: () => void;
};

function CommandPalette({ commands, onClose }: { commands: readonly PaletteCommand[]; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const listId = useId();
  const results = commands.filter(({ title, subtitle }) =>
    `${title} ${subtitle ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()),
  );

  function run(command: PaletteCommand) {
    onClose();
    command.run();
  }

  return (
    <ConsoleDialog title="快捷指令" onClose={onClose} className="max-h-full w-full max-w-[460px] flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-fd-border px-3">
        <Search aria-hidden="true" className="size-4 shrink-0 text-fd-muted-foreground" />
        <input
          role="combobox"
          data-initial-focus
          aria-label="搜索命令"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results[index] ? `${listId}-${results[index].id}` : undefined}
          value={query}
          placeholder="搜索页面或操作…"
          className="h-full min-w-0 flex-1 text-sm outline-none placeholder:text-fd-muted-foreground"
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
          }}
          onKeyDown={(event) => {
            if (!results.length) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              run(results[index]);
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
              setIndex(next);
              list.current?.children.item(next)?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
            }
          }}
        />
        <IconButton label="关闭快捷指令" onClick={onClose}>
          <X className="size-4" />
        </IconButton>
      </div>
      <ul
        id={listId}
        ref={list}
        role="listbox"
        aria-label="指令结果"
        className={`${SCROLLER} max-h-[290px] p-1.5`}
      >
        {results.map(({ id, title, subtitle, icon: Icon, run: command }, position) => (
          <li
            key={id}
            id={`${listId}-${id}`}
            role="option"
            aria-selected={position === index}
            onPointerMove={() => setIndex(position)}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              onClose();
              command();
            }}
            className={`flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-xs ${position === index ? ACTIVE : ''}`}
          >
            <Icon aria-hidden="true" className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 font-medium">{title}</span>
            {subtitle && (
              <span className="hidden text-[10px] text-fd-muted-foreground @md:block">{subtitle}</span>
            )}
          </li>
        ))}
      </ul>
      {!results.length && (
        <p role="status" className="p-4 text-center text-xs text-fd-muted-foreground">
          未找到指令。
        </p>
      )}
      <div className="flex items-center justify-end gap-3 border-t border-fd-border px-3 py-1.5 text-[10px] text-fd-muted-foreground">
        <span>↑ ↓ 选择</span>
        <span>↵ 执行</span>
        <span>Esc 关闭</span>
      </div>
    </ConsoleDialog>
  );
}

export function AdminShowcase() {
  const { theme, resolvedTheme, setTheme } = useTheme();
  const mounted = useMounted();
  const [systemReducedMotion, setSystemReducedMotion] = useState(false);
  const [scenario, setScenario] = useState<Scenario>('appearance');
  const [preferences, setPreferences] = useState(DEFAULT_PREFERENCES);
  const [workspace, setWorkspace] = useState<{ page: Page; tabs: readonly Page[] }>({
    page: 'dashboard',
    tabs: ['dashboard', 'users', 'roles', 'notices', 'audit'],
  });
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [dialog, setDialog] = useState<'settings' | 'command' | null>('settings');
  const [range, setRange] = useState<Range>('7d');
  const [approval, setApproval] = useState(INITIAL_APPROVAL);
  const frame = useRef<HTMLDivElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const scenarioId = useId();
  const { page, tabs } = workspace;
  const accent = ACCENTS[preferences.accent];
  const receipts = [...approval.receipts, ...INITIAL_AUDIT];
  const alerts = [...approval.alerts, ...INITIAL_ALERTS];
  const themeMode =
    mounted && (theme === 'light' || theme === 'dark' || theme === 'system') ? theme : undefined;
  const currentTheme =
    mounted && (resolvedTheme === 'dark' || resolvedTheme === 'light') ? resolvedTheme : undefined;

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setSystemReducedMotion(query.matches);
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    scrollArea.current?.scrollTo({ top: 0, left: 0 });
  }, [page]);

  useEffect(() => {
    // 仅当演示获得焦点或位于当前视口中央时接管快捷键，保留文档站的全局搜索。
    function handleShortcut(event: KeyboardEvent) {
      if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'k') return;
      const node = frame.current;
      if (!node || !(event.target instanceof HTMLElement)) return;
      const bounds = node.getBoundingClientRect();
      const center = window.innerHeight / 2;
      const inside = node.contains(event.target);
      if (
        !inside &&
        (bounds.top >= center ||
          bounds.bottom <= center ||
          event.target.closest('input, textarea, select, [contenteditable="true"]'))
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      setDialog((current) => (current === 'command' ? null : 'command'));
    }
    window.addEventListener('keydown', handleShortcut, true);
    return () => window.removeEventListener('keydown', handleShortcut, true);
  }, []);

  function navigate(next: Page) {
    setWorkspace((current) => ({
      page: next,
      tabs: current.tabs.includes(next) ? current.tabs : [...current.tabs, next],
    }));
  }

  function closePage(closing: Page) {
    setWorkspace((current) => {
      const remaining = current.tabs.filter((tab) => tab !== closing);
      return {
        tabs: remaining,
        page:
          current.page === closing
            ? (remaining[Math.max(0, current.tabs.indexOf(closing) - 1)] ?? 'dashboard')
            : current.page,
      };
    });
  }

  function chooseScenario(next: Scenario) {
    setScenario(next);
    navigate(next === 'ai' ? 'notices' : 'dashboard');
    setDialog(next === 'appearance' ? 'settings' : null);
    setAssistantOpen(next === 'ai');
  }

  function toggleTheme() {
    setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
  }

  function updatePreference<Key extends keyof Preferences>(key: Key, value: Preferences[Key]) {
    setPreferences((current) => ({ ...current, [key]: value }));
  }

  function resetPreferences() {
    setPreferences(DEFAULT_PREFERENCES);
    setTheme('system');
  }

  function decide(status: Exclude<ApprovalStatus, 'pending'>) {
    setApproval((current) => {
      if (current.status !== 'pending') return current;
      const traceId = `0195c9a4-7b2e-7000-8000-${String(current.attempt).padStart(12, '0')}`;
      const success = status === 'approved';
      const receipt: AuditReceipt = {
        traceId,
        success,
        actor: '系统超管',
        time: '刚刚',
        action: success ? '批准并发布公告' : '拒绝 AI 写入提案',
        snapshot: `${NOTICE_TITLE} · ${success ? '草稿 → 已发布，SSE 推送 42 人' : '草稿 → 草稿，审批拒绝'}`,
      };
      return {
        ...current,
        status,
        receipts: [receipt, ...current.receipts],
        alerts: success
          ? [
              { id: traceId, title: NOTICE_TITLE, description: 'SSE · 公告已推送至 42 名成员', time: '刚刚' },
              ...current.alerts,
            ]
          : current.alerts,
      };
    });
  }

  function replay() {
    setApproval((current) => ({ ...current, status: 'pending', attempt: current.attempt + 1 }));
  }

  const commands: PaletteCommand[] = [
    ...(Object.keys(PAGES) as Page[]).map((item) => ({
      id: item,
      title: PAGES[item].title,
      icon: PAGES[item].icon,
      subtitle: '跳转页面',
      run: () => navigate(item),
    })),
    {
      id: 'theme',
      title: '切换主题',
      subtitle: currentTheme === 'dark' ? '浅色模式' : '深色模式',
      icon: currentTheme === 'dark' ? Sun : Moon,
      run: toggleTheme,
    },
    { id: 'settings', title: '打开设置', icon: Settings2, run: () => setDialog('settings') },
    { id: 'assistant', title: '打开 AI 助手', icon: Bot, run: () => setAssistantOpen(true) },
  ];

  const content = {
    dashboard: (
      <Dashboard
        range={range}
        onRangeChange={setRange}
        preferences={preferences}
        reduceMotion={preferences.reduceMotion || systemReducedMotion}
        receipts={receipts}
        alerts={alerts}
        navigate={navigate}
      />
    ),
    users: <UsersPage preferences={preferences} />,
    roles: <RolesPage preferences={preferences} />,
    notices: (
      <NoticesPage
        preferences={preferences}
        approval={approval}
        openAssistant={() => setAssistantOpen(true)}
        openAudit={() => navigate('audit')}
      />
    ),
    audit: <AuditPage preferences={preferences} receipts={receipts} />,
  }[page];

  return (
    <section id="showcase" className="relative scroll-mt-20 py-20 sm:py-24">
      <div className="mx-auto max-w-7xl px-3 sm:px-6 lg:px-8">
        <SectionReveal>
          <div className="flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
            <div>
              <h2 className="text-2xl font-semibold tracking-tight text-fd-foreground sm:text-3xl lg:text-4xl">
                开箱即用的高定管理台
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-fd-muted-foreground sm:text-base">
                以下仅为精简交互预览，真实运行效果更惊艳，颜值远超绝大多数后台模板。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 self-start xl:self-auto">
              <div
                role="tablist"
                aria-label="管理台演示场景"
                className="inline-flex max-w-full flex-wrap gap-0.5 rounded-lg border border-fd-border bg-fd-card p-1 shadow-2xs"
                onKeyDown={(event) => {
                  const index = SCENARIOS.findIndex(({ id }) => id === scenario);
                  const steps = {
                    ArrowLeft: index - 1,
                    ArrowRight: index + 1,
                    Home: 0,
                    End: SCENARIOS.length - 1,
                  };
                  if (!(event.key in steps)) return;
                  event.preventDefault();
                  const next =
                    SCENARIOS[(steps[event.key as keyof typeof steps] + SCENARIOS.length) % SCENARIOS.length]
                      .id;
                  event.currentTarget.querySelector<HTMLButtonElement>(`[data-scenario="${next}"]`)?.focus();
                  chooseScenario(next);
                }}
              >
                {SCENARIOS.map(({ id, title, icon: Icon }) => (
                  <button
                    key={id}
                    id={`${scenarioId}-${id}`}
                    data-scenario={id}
                    type="button"
                    role="tab"
                    tabIndex={scenario === id ? 0 : -1}
                    aria-controls={`${scenarioId}-panel`}
                    aria-selected={scenario === id}
                    onClick={() => chooseScenario(id)}
                    className={`flex min-h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 text-[11px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 sm:px-2.5 sm:text-xs ${scenario === id ? 'bg-fd-accent text-fd-foreground' : 'text-fd-muted-foreground hover:bg-fd-muted hover:text-fd-foreground'}`}
                  >
                    <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                    {title}
                  </button>
                ))}
              </div>

              <a
                href="https://demo.zheqi.mom"
                target="_blank"
                rel="noreferrer"
                className="group inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[var(--vl-accent-border)] bg-[var(--vl-accent-soft)] px-3 text-xs font-medium text-[var(--vl-accent)] transition-colors hover:bg-[var(--vl-accent)] hover:text-white dark:hover:text-slate-950"
              >
                <span>前往在线体验</span>
                <ArrowUpRight className="size-3.5 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
              </a>
            </div>
          </div>
        </SectionReveal>

        <SectionReveal delay={0.08} className="mt-6">
          <div
            id={`${scenarioId}-panel`}
            role="tabpanel"
            aria-labelledby={`${scenarioId}-${scenario}`}
            className="overflow-hidden rounded-xl border border-fd-border bg-fd-card shadow-[0_20px_55px_-32px_rgba(15,23,42,0.35)] dark:shadow-[0_20px_55px_-32px_rgba(0,0,0,0.85)]"
          >
            <div className="flex h-9 items-center justify-between gap-2 border-b border-fd-border bg-fd-muted px-3">
              <div aria-hidden="true" className="hidden gap-1 sm:flex">
                {[1, 2, 3].map((dot) => (
                  <span
                    key={dot}
                    className="size-2 rounded-full border border-fd-muted-foreground/25 bg-fd-card"
                  />
                ))}
              </div>
              <span className="truncate rounded border border-fd-border bg-fd-card px-2.5 py-0.5 font-mono text-[10.5px] text-fd-muted-foreground">
                http://localhost:5173/{PAGES[page].path}
              </span>
              <a
                href="https://demo.zheqi.mom"
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] text-fd-muted-foreground transition-colors hover:text-[var(--vl-accent)]"
              >
                <span>demo.zheqi.mom</span>
                <ArrowUpRight className="size-3" />
              </a>
            </div>
            <div
              ref={frame}
              className={`@container/shell relative isolate h-[580px] overflow-hidden bg-fd-background text-fd-foreground [--demo-accent:var(--demo-accent-light)] [--demo-accent-contrast:#fff] [--demo-accent-soft:color-mix(in_srgb,var(--demo-accent)_12%,transparent)] md:h-[660px] lg:h-[700px] dark:[--demo-accent:var(--demo-accent-dark)] dark:[--demo-accent-contrast:#18181b] ${preferences.focusRing ? '[&_:focus-visible]:outline-3 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-current' : ''}`}
              style={
                {
                  '--demo-accent-light': accent.light,
                  '--demo-accent-dark': accent.dark,
                  '--demo-canvas-light': LIGHT_CANVASES[preferences.lightCanvas].color,
                  '--demo-canvas-dark': DARK_CANVASES[preferences.darkCanvas].color,
                } as CSSProperties
              }
            >
              <div
                inert={dialog !== null}
                className="grid h-full grid-cols-[auto_minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)]"
              >
                <AdminHeader
                  page={page}
                  preferences={preferences}
                  assistantOpen={assistantOpen}
                  alerts={alerts}
                  navigate={navigate}
                  onSettings={() => setDialog('settings')}
                  onTheme={toggleTheme}
                  onCommand={() => setDialog('command')}
                  onAssistant={() => setAssistantOpen((current) => !current)}
                />
                {preferences.layout !== 'header' && (
                  <Sidebar
                    page={page}
                    preferences={preferences}
                    navigate={navigate}
                    onSettings={() => setDialog('settings')}
                  />
                )}
                <div className="col-start-2 row-start-2 flex min-w-0 flex-col">
                  {preferences.tabs && (
                    <TabBar pages={tabs} current={page} navigate={navigate} close={closePage} />
                  )}
                  <div className="relative flex min-h-0 flex-1">
                    <div
                      ref={scrollArea}
                      role="region"
                      aria-label={PAGES[page].title}
                      className={`@container ${SCROLLER} min-w-0 flex-1 bg-[color:var(--demo-canvas-light)] dark:bg-[color:var(--demo-canvas-dark)] ${assistantOpen ? '@max-3xl/shell:invisible' : ''}`}
                    >
                      {content}
                    </div>
                    {assistantOpen && (
                      <AssistantDrawer
                        page={page}
                        approval={approval}
                        decide={decide}
                        replay={replay}
                        onClose={() => setAssistantOpen(false)}
                        onAudit={() => {
                          navigate('audit');
                          setAssistantOpen(false);
                        }}
                      />
                    )}
                  </div>
                </div>
              </div>
              {dialog === 'settings' && (
                <SettingsWorkspace
                  preferences={preferences}
                  update={updatePreference}
                  theme={themeMode}
                  resolvedTheme={currentTheme}
                  setTheme={setTheme}
                  onReset={resetPreferences}
                  onClose={() => setDialog(null)}
                />
              )}
              {dialog === 'command' && <CommandPalette commands={commands} onClose={() => setDialog(null)} />}
            </div>
          </div>
        </SectionReveal>
      </div>
    </section>
  );
}
