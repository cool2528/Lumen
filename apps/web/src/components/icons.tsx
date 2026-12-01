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
