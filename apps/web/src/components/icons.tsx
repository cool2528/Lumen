import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement>;

const base = (p: P) => ({
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  ...p,
});

export const IconSend = (p: P) => (
  <svg {...base(p)}>
    <path d="M4.5 12.5 20 4l-4.2 15.5-4.1-6.2-7.2-.8Z" />
  </svg>
);

export const IconClip = (p: P) => (
  <svg {...base(p)}>
    <path d="M20 11.5 11.6 20a4.5 4.5 0 0 1-6.4-6.4l8-8a3 3 0 0 1 4.3 4.3l-8 8a1.5 1.5 0 0 1-2.1-2.1l7.3-7.3" />
  </svg>
);

export const IconCamera = (p: P) => (
  <svg {...base(p)}>
    <path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h1.2a1.6 1.6 0 0 0 1.3-.7l.7-1a1.6 1.6 0 0 1 1.3-.7h3.9c.5 0 1 .2 1.3.7l.7 1c.3.4.8.7 1.3.7h1.3A2.5 2.5 0 0 1 21 8.5v9A2.5 2.5 0 0 1 18.5 20h-13A2.5 2.5 0 0 1 3 17.5v-9Z" />
    <circle cx="12" cy="13" r="3.4" />
  </svg>
);

export const IconQr = (p: P) => (
  <svg {...base(p)}>
    <rect x="3.5" y="3.5" width="6" height="6" rx="1.4" />
    <rect x="14.5" y="3.5" width="6" height="6" rx="1.4" />
    <rect x="3.5" y="14.5" width="6" height="6" rx="1.4" />
    <path d="M14.5 14.5h2.6v2.6h-2.6zM18.4 18.4h2.1v2.1h-2.1z" />
  </svg>
);

export const IconCopy = (p: P) => (
  <svg {...base(p)}>
    <rect x="9" y="9" width="11" height="11" rx="2.4" />
    <path d="M15 6.2V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h1.2" />
  </svg>
);

export const IconDownload = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 3.5v11.5M7.5 10.5 12 15l4.5-4.5M4.5 19.5h15" />
  </svg>
);

export const IconCheck = (p: P) => (
  <svg {...base(p)}>
    <path d="M4.5 12.5 9.5 17.5 19.5 6.5" />
  </svg>
);

export const IconX = (p: P) => (
  <svg {...base(p)}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
);

export const IconUsers = (p: P) => (
  <svg {...base(p)}>
    <circle cx="9.5" cy="8.5" r="3.4" />
    <path d="M3.5 20c.7-3.2 3.1-5 6-5s5.3 1.8 6 5" />
    <path d="M16.2 6.2a3.2 3.2 0 0 1 0 6.1M18 14.6c2 .6 3.4 2.3 3.9 5" />
  </svg>
);

export const IconBolt = (p: P) => (
  <svg {...base(p)}>
    <path d="M13.2 2.5 5 13.8h5.4L9.8 21.5 18.5 9.9h-5.6l.3-7.4Z" />
  </svg>
);

export const IconArrowLeft = (p: P) => (
  <svg {...base(p)}>
    <path d="M14.5 5.5 8 12l6.5 6.5" />
  </svg>
);

export const IconFile = (p: P) => (
  <svg {...base(p)}>
    <path d="M13.5 3.5H7A2 2 0 0 0 5 5.5v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9l-5.5-5.5Z" />
    <path d="M13.5 3.5V9H19" />
  </svg>
);

export const IconImage = (p: P) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.4" />
    <circle cx="8.6" cy="9.6" r="1.6" />
    <path d="M4.5 17.5 9.8 12l3.4 3.4 2.6-2.4 3.7 4.5" />
  </svg>
);

export const IconWifi = (p: P) => (
  <svg {...base(p)}>
    <path d="M2.8 8.5a14 14 0 0 1 18.4 0M6 12.2a9.4 9.4 0 0 1 12 0M9.2 15.9a4.6 4.6 0 0 1 5.6 0" />
    <circle cx="12" cy="19.4" r="1.1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconCloud = (p: P) => (
  <svg {...base(p)}>
    <path d="M7.2 18.5a4.2 4.2 0 0 1-.5-8.4 5.6 5.6 0 0 1 10.7-1.3 3.9 3.9 0 0 1 .9 7.7" />
    <path d="M12 12.5v6M9.6 16.2 12 18.7l2.4-2.5" />
  </svg>
);

export const IconRefresh = (p: P) => (
  <svg {...base(p)}>
    <path d="M20 12a8 8 0 1 1-2.6-5.9M20 4.5V10h-5.4" />
  </svg>
);

export const IconSpinner = (p: P) => (
  <svg {...base(p)} className={`spin ${p.className || ''}`}>
    <path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5" />
  </svg>
);

export const IconSun = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2.4M12 19.1v2.4M2.5 12h2.4M19.1 12h2.4M5 5l1.7 1.7M17.3 17.3 19 19M19 5l-1.7 1.7M6.7 17.3 5 19" />
  </svg>
);

export const IconMoon = (p: P) => (
  <svg {...base(p)}>
    <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z" />
  </svg>
);

export const IconMinus = (p: P) => (
  <svg {...base(p)}>
    <path d="M4.5 12h15" />
  </svg>
);

export const IconSquare = (p: P) => (
  <svg {...base(p)}>
    <rect x="6" y="6" width="12" height="12" rx="1.6" />
  </svg>
);

export const IconRestore = (p: P) => (
  <svg {...base(p)}>
    <rect x="8.5" y="8.5" width="11" height="11" rx="1.8" />
    <path d="M15.5 8.5v-3a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 5.5v8A1.5 1.5 0 0 0 6 15h2.5" />
  </svg>
);

export const IconMonitor = (p: P) => (
  <svg {...base(p)}>
    <rect x="3" y="4.5" width="18" height="12.5" rx="2" />
    <path d="M9 20.5h6M12 17v3.5" />
  </svg>
);

export const IconPhone = (p: P) => (
  <svg {...base(p)}>
    <rect x="7" y="2.8" width="10" height="18.4" rx="2.2" />
    <path d="M10.8 18.6h2.4" />
  </svg>
);

export const IconGlobe = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5S9.6 5.8 12 3.5Z" />
  </svg>
);

/** 按对端声明的 platform 渲染设备图标；与 env.ts 的 PLATFORM_LABEL 配对。 */
export function PlatformIcon({ platform, ...p }: P & { platform?: string }) {
  if (platform === 'ios' || platform === 'android') return <IconPhone {...p} />;
  if (platform === 'macos' || platform === 'windows' || platform === 'linux') return <IconMonitor {...p} />;
  return <IconGlobe {...p} />;
}

export const IconVideo = (p: P) => (
  <svg {...base(p)}>
    <rect x="3" y="6" width="12.5" height="12" rx="2.4" />
    <path d="m15.5 10.8 5.5-3.4v9.2l-5.5-3.4" />
  </svg>
);

export const IconMusic = (p: P) => (
  <svg {...base(p)}>
    <path d="M9.5 18.5V6l10-2v11.5" />
    <circle cx="6.8" cy="18.5" r="2.7" />
    <circle cx="16.8" cy="15.5" r="2.7" />
  </svg>
);

export const IconArchive = (p: P) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4" width="17" height="4.4" rx="1.2" />
    <path d="M5.5 8.4V19a1.5 1.5 0 0 0 1.5 1.5h10A1.5 1.5 0 0 0 18.5 19V8.4M10 12.2h4" />
  </svg>
);

export const IconCode = (p: P) => (
  <svg {...base(p)}>
    <path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4" />
  </svg>
);

export const IconFileText = (p: P) => (
  <svg {...base(p)}>
    <path d="M13.5 3.5H7A2 2 0 0 0 5 5.5v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9l-5.5-5.5Z" />
    <path d="M13.5 3.5V9H19M8.5 13.5h7M8.5 16.8h7" />
  </svg>
);

export const IconSearch = (p: P) => (
  <svg {...base(p)}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4.5 4.5" />
  </svg>
);

export const IconChevronUp = (p: P) => (
  <svg {...base(p)}>
    <path d="m6 14.5 6-6 6 6" />
  </svg>
);

export const IconChevronDown = (p: P) => (
  <svg {...base(p)}>
    <path d="m6 9.5 6 6 6-6" />
  </svg>
);

export const IconEmoji = (p: P) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="8.6" />
    <path d="M8.4 14.2c.8 1.2 2 1.9 3.6 1.9s2.8-.7 3.6-1.9" />
    <path d="M9 9.6h.01M15 9.6h.01" strokeWidth={2.6} />
  </svg>
);

export const IconArrowDown = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 4v15M6.5 13.8 12 19.3l5.5-5.5" />
  </svg>
);

export const IconPlay = (p: P) => (
  <svg {...base(p)}>
    <path d="M8 5.2v13.6c0 .9 1 1.5 1.8 1L20 13c.8-.5.8-1.6 0-2L9.8 4.2C9 3.7 8 4.3 8 5.2Z" fill="currentColor" stroke="none" />
  </svg>
);

export const IconSettings = (p: P) => (
  <svg {...base(p)}>
    <path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1" />
    <circle cx="15" cy="7" r="2.2" />
    <circle cx="9" cy="12" r="2.2" />
    <circle cx="17" cy="17" r="2.2" />
  </svg>
);

export const IconShield = (p: P) => (
  <svg {...base(p)}>
    <path d="M12 3 5 5.8v5.4c0 4.5 2.9 7.8 7 9.3 4.1-1.5 7-4.8 7-9.3V5.8L12 3Z" />
    <path d="m9 11.8 2 2 4-4.3" />
  </svg>
);

export const IconLink = (p: P) => (
  <svg {...base(p)}>
    <path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 1 0-6.4-6.4l-1.5 1.5M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 1 0 6.4 6.4l1.5-1.5" />
  </svg>
);
