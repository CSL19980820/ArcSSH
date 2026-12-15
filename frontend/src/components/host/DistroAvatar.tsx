import type { CSSProperties } from 'react'
import { contrastingTextColor } from '@/lib/themes'
import { cn } from '@/lib/utils'

export type DistroKey =
  | 'ubuntu'
  | 'debian'
  | 'centos'
  | 'rocky'
  | 'alma'
  | 'redhat'
  | 'fedora'
  | 'arch'
  | 'alpine'
  | 'opensuse'
  | 'oracle'
  | 'kali'
  | 'amazon'
  | 'openeuler'
  | 'kylin'
  | 'uos'
  | 'anolis'
  | 'freebsd'
  | 'macos'
  | 'windows'
  | 'docker'
  | 'openwrt'
  | 'cisco'
  | 'huawei'
  | 'linux'

interface DistroSpec {
  key: DistroKey
  label: string
  bg: string
  fg: string
  patterns: RegExp[]
  /** 易在普通主机名中误判的短词，仅在实时探针 osName 与显式 osHint 中匹配 */
  osOnlyPatterns?: RegExp[]
  /** 基于 24x24 坐标系精确居中（主体落在 [4,20] 安全区）的精致矢量图形 */
  glyph: (fg: string) => React.ReactNode
}

const DISTRO_SPECS: DistroSpec[] = [
  {
    key: 'ubuntu',
    label: 'Ubuntu',
    bg: '#E95420',
    fg: '#FFFFFF',
    patterns: [/ubuntu/i, /kubuntu/i, /xubuntu/i, /lubuntu/i],
    glyph: (fg) => (
      <g>
        {/* 120° 严格等距对称三圆点与三圆弧，圆心精确对齐 (12, 12) */}
        <circle cx="5.2" cy="12" r="1.8" fill={fg} />
        <circle cx="15.4" cy="6.11" r="1.8" fill={fg} />
        <circle cx="15.4" cy="17.89" r="1.8" fill={fg} />
        <g fill="none" stroke={fg} strokeWidth="2.1" strokeLinecap="round">
          <path d="M16.45 9.11A5.3 5.3 0 0 1 16.45 14.89" />
          <path d="M7.28 9.59A5.3 5.3 0 0 1 12.28 6.71" />
          <path d="M12.28 17.29A5.3 5.3 0 0 1 7.28 14.41" />
        </g>
      </g>
    )
  },
  {
    key: 'debian',
    label: 'Debian',
    bg: '#B22B59',
    fg: '#FFFFFF',
    patterns: [/debian/i, /raspbian/i, /proxmox/i],
    osOnlyPatterns: [/\bpve\b/i],
    glyph: (fg) => (
      <path
        d="M11.6 12.1c-.45.15-.85-.15-.85-.62 0-.82.68-1.45 1.5-1.45 1.28 0 2.25 1.05 2.25 2.35 0 1.92-1.58 3.45-3.52 3.45-2.55 0-4.58-2.05-4.58-4.62 0-3.28 2.68-5.92 5.98-5.92 3.85 0 6.72 3.02 6.72 6.86 0 3.65-2.58 6.85-6.28 7.52-1.85.33-3.6-.08-4.95-.95"
        fill="none"
        stroke={fg}
        strokeWidth="2.05"
        strokeLinecap="round"
      />
    )
  },
  {
    key: 'rocky',
    label: 'Rocky Linux',
    bg: '#10B981',
    fg: '#FFFFFF',
    patterns: [/rocky/i],
    glyph: (fg) => (
      <g transform="translate(3.6 3.6) scale(0.7)" fill={fg}>
        <path d="M23.332 15.957c.433-1.239.668-2.57.668-3.957 0-6.627-5.373-12-12-12S0 5.373 0 12c0 3.28 1.315 6.251 3.447 8.417L15.62 8.245l3.005 3.005zm-2.192 3.819l-5.52-5.52L6.975 22.9c1.528.706 3.23 1.1 5.025 1.1 3.661 0 6.94-1.64 9.14-4.224z" />
      </g>
    )
  },
  {
    key: 'alma',
    label: 'AlmaLinux',
    bg: '#0E7490',
    fg: '#FFFFFF',
    patterns: [/alma/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        {[0, 72, 144, 216, 288].map((deg) => (
          <path
            key={deg}
            d="M12 5.2c1.55 0 2.6 1.5 2.05 3.25-.45 1.4-1.3 2.55-2.05 3.55-.75-1-1.6-2.15-2.05-3.55C9.4 6.7 10.45 5.2 12 5.2z"
            transform={`rotate(${deg} 12 12)`}
          />
        ))}
      </g>
    )
  },
  {
    key: 'centos',
    label: 'CentOS',
    bg: '#8D2878',
    fg: '#FFFFFF',
    patterns: [/centos/i],
    glyph: (fg) => (
      <g>
        {/* 经典四象限拼片 + 外向四角风车箭头 */}
        <g fill={fg}>
          <rect x="6.5" y="6.5" width="4.7" height="4.7" rx="0.8" />
          <rect x="12.8" y="6.5" width="4.7" height="4.7" rx="0.8" fillOpacity="0.82" />
          <rect x="6.5" y="12.8" width="4.7" height="4.7" rx="0.8" fillOpacity="0.82" />
          <rect x="12.8" y="12.8" width="4.7" height="4.7" rx="0.8" />
        </g>
        <g fill={fg}>
          <path d="M12 3.8l2 2.1h-4z" />
          <path d="M12 20.2l2-2.1h-4z" />
          <path d="M3.8 12l2.1-2v4z" />
          <path d="M20.2 12l-2.1-2v4z" />
        </g>
      </g>
    )
  },
  {
    key: 'redhat',
    label: 'Red Hat',
    bg: '#DC2626',
    fg: '#FFFFFF',
    patterns: [/red\s*hat/i, /\brhel\b/i],
    glyph: (fg) => (
      <g transform="translate(3.6 3.6) scale(0.7)" fill={fg}>
        <path d="M16.009 13.386c1.577 0 3.86-.326 3.86-2.202a1.765 1.765 0 0 0-.04-.431l-.94-4.08c-.216-.898-.406-1.305-1.982-2.093-1.223-.625-3.888-1.658-4.676-1.658-.733 0-.947.946-1.822.946-.842 0-1.467-.706-2.255-.706-.757 0-1.25.515-1.63 1.576 0 0-1.06 2.99-1.197 3.424a.81.81 0 0 0-.028.245c0 1.162 4.577 4.974 10.71 4.974m4.101-1.435c.218 1.032.218 1.14.218 1.277 0 1.765-1.984 2.745-4.593 2.745-5.895.004-11.06-3.451-11.06-5.734a2.326 2.326 0 0 1 .19-.925C2.746 9.415 0 9.794 0 12.217c0 3.969 9.405 8.861 16.851 8.861 5.71 0 7.149-2.582 7.149-4.62 0-1.605-1.387-3.425-3.887-4.512" />
      </g>
    )
  },
  {
    key: 'fedora',
    label: 'Fedora',
    bg: '#3B6CB7',
    fg: '#FFFFFF',
    patterns: [/fedora/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
        {/* 对称双环交错 f 标志，精确居中 (12, 12) */}
        <path d="M9.05 12a2.95 2.95 0 1 0 2.95 2.95V9.05A2.95 2.95 0 1 1 14.95 12H9.05z" />
      </g>
    )
  },
  {
    key: 'arch',
    label: 'Arch Linux',
    bg: '#1793D1',
    fg: '#FFFFFF',
    patterns: [/\barch\b/i, /manjaro/i, /endeavour/i],
    glyph: (fg) => (
      <path
        d="M12 4.1c-.85 2.08-1.56 3.55-2.46 5.28.76.78 1.66 1.56 3.1 2.48-1.52-.54-2.66-1.2-3.54-1.88C7.64 12.75 6.18 15.62 4.7 19.35c2.28-1.26 4.02-2.06 5.64-2.38-.08-.45-.13-.95-.13-1.48 0-1.86.9-3.36 1.79-3.36s1.79 1.5 1.79 3.36c0 .53-.05 1.03-.13 1.48 1.62.32 3.36 1.12 5.64 2.38-1.92-4.64-4.24-9.86-7.3-15.25z"
        fill={fg}
      />
    )
  },
  {
    key: 'alpine',
    label: 'Alpine Linux',
    bg: '#0D597F',
    fg: '#FFFFFF',
    patterns: [/alpine/i],
    glyph: (fg) => (
      <g>
        <path d="M4.2 17.4L9.7 7l5.4 10.4H4.2z" fill={fg} />
        <path d="M9.7 7l2.5 10.4h2.9L9.7 7z" fill={fg} fillOpacity="0.32" />
        <path d="M13.2 17.4l2.9-5.3 3.7 5.3h-6.6z" fill={fg} fillOpacity="0.88" />
      </g>
    )
  },
  {
    key: 'opensuse',
    label: 'openSUSE',
    bg: '#6BAE23',
    fg: '#FFFFFF',
    patterns: [/suse/i, /sles/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10.4 14.9c-1.35 0-2.18-.98-1.82-2.16.34-1.08 1.62-1.62 2.7-1.08 1.08.54 1.54 1.88.92 2.98-.9 1.55-3.05 1.88-4.58.7-1.7-1.32-1.88-3.85-.35-5.65 1.88-2.15 5.28-2.75 8.15-1.52 1.98.88 3.12 2.15 3.12 3.5 0 1.18-.98 1.98-2.5 1.98h-1.85" />
        <circle cx="15.4" cy="9.9" r="1.1" fill={fg} stroke="none" />
      </g>
    )
  },
  {
    key: 'oracle',
    label: 'Oracle Linux',
    bg: '#C74634',
    fg: '#FFFFFF',
    patterns: [/oracle/i, /\bol[789]\b/i],
    glyph: (fg) => (
      <rect
        x="5"
        y="8.4"
        width="14"
        height="7.2"
        rx="3.6"
        fill="none"
        stroke={fg}
        strokeWidth="2.35"
      />
    )
  },
  {
    key: 'kali',
    label: 'Kali Linux',
    bg: '#2478D0',
    fg: '#FFFFFF',
    patterns: [/kali/i],
    glyph: (fg) => (
      <path
        d="M5.6 16.4c2.45-.88 4.45-2.42 5.9-4.72 1.4-2.22 3.45-3.42 6.1-3.55-1.55 1.72-2.08 3.25-1.22 4.88.72 1.38 1.66 2.15 2.52 2.48-2.72.52-5.22.05-7.15-1.52-1.65 1.55-3.65 2.38-6.15 2.43z"
        fill={fg}
      />
    )
  },
  {
    key: 'amazon',
    label: 'Amazon Linux',
    bg: '#F59E0B',
    fg: '#111827',
    patterns: [/amazon/i, /\bal2023\b/i, /\bal2\b/i, /\baws\b/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.15" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5.6 14.3c3.95 2.85 8.85 2.85 12.8 0" />
        <path d="M16 13.7l2.5.42-.58 2.48" />
        <path d="M8.3 10.6L12 6.8l3.7 3.8" />
      </g>
    )
  },
  {
    key: 'openeuler',
    label: 'openEuler',
    bg: '#0E399C',
    fg: '#FFFFFF',
    patterns: [/openeuler/i, /euleros/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7.3 16.4a6.2 6.2 0 0 1 0-8.8" />
        <path d="M16.7 7.6a6.2 6.2 0 0 1 0 8.8" />
        <path d="M9.1 15.1L12 8.2l2.9 6.9L12 13.3z" fill={fg} stroke="none" />
      </g>
    )
  },
  {
    key: 'kylin',
    label: 'Kylin Linux',
    bg: '#1D4ED8',
    fg: '#FFFFFF',
    patterns: [/kylin/i, /neokylin/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7.5 5.8v12.4" />
        <path d="M16.6 6.4L10.4 12l6.2 5.6" />
      </g>
    )
  },
  {
    key: 'uos',
    label: 'UOS',
    bg: '#0284C7',
    fg: '#FFFFFF',
    patterns: [/uniontech/i, /deepin/i],
    osOnlyPatterns: [/\buos\b/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M7.4 6.4v6.3a4.6 4.6 0 0 0 9.2 0V6.4" />
        <circle cx="12" cy="9.4" r="1.35" fill={fg} stroke="none" />
      </g>
    )
  },
  {
    key: 'anolis',
    label: 'Anolis / Alibaba',
    bg: '#F97316',
    fg: '#FFFFFF',
    patterns: [/anolis/i, /alibaba/i, /alinux/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6.4 17.2L12 5.8l5.6 11.4" />
        <path d="M8.5 14l7-1.35" />
      </g>
    )
  },
  {
    key: 'freebsd',
    label: 'FreeBSD',
    bg: '#B22B28',
    fg: '#FFFFFF',
    patterns: [/freebsd/i, /openbsd/i, /netbsd/i, /bsd/i],
    glyph: (fg) => (
      <g>
        <circle cx="12" cy="13.4" r="5.1" fill="none" stroke={fg} strokeWidth="2.05" />
        <path d="M7.7 10.2C5.7 8.4 5.3 5.8 6.65 5c.85 1.55 2.08 2.8 3.65 3.45z" fill={fg} />
        <path d="M16.3 10.2c2-1.8 2.4-4.4 1.05-5.2-.85 1.55-2.08 2.8-3.65 3.45z" fill={fg} />
      </g>
    )
  },
  {
    key: 'macos',
    label: 'macOS',
    bg: '#3B3B42',
    fg: '#FFFFFF',
    patterns: [/macos/i, /darwin/i, /osx/i, /apple/i],
    glyph: (fg) => (
      <g fill={fg}>
        <path d="M12.35 7.45c.72-.88 1.85-1.54 2.86-1.6.14 1.15-.35 2.28-1.08 3.04-.7.76-1.78 1.33-2.9 1.24-.13-1.06.38-2.02 1.12-2.68z" />
        <path d="M16.78 13.72c.02-1.62 1.32-2.42 1.38-2.46-.76-1.1-1.94-1.26-2.36-1.28-1-.1-1.96.6-2.46.6-.52 0-1.3-.58-2.14-.56-1.08.02-2.1.64-2.66 1.62-1.15 1.98-.3 4.9.8 6.5.56.8 1.2 1.68 2.06 1.65.84-.03 1.16-.54 2.18-.54 1.02 0 1.32.54 2.18.52.9-.02 1.46-.8 2-1.6.64-.92.9-1.82.91-1.86-.02-.01-1.73-.66-1.75-2.59z" />
      </g>
    )
  },
  {
    key: 'windows',
    label: 'Windows',
    bg: '#0078D4',
    fg: '#FFFFFF',
    patterns: [
      /windows/i,
      /microsoft\s+windows/i,
      /win32/i,
      /win64/i,
      /mingw/i,
      /msys/i,
      /openssh[_ -]?for[_ -]?windows/i
    ],
    osOnlyPatterns: [/\bwin(?:10|11|7|8|20\d\d|nt|srv)?\b/i, /\bnt\s*10\./i, /\bwin\d*\b/i],
    glyph: (fg) => (
      <g fill={fg}>
        <rect x="5.2" y="5.2" width="6.1" height="6.1" rx="0.65" />
        <rect x="12.7" y="5.2" width="6.1" height="6.1" rx="0.65" />
        <rect x="5.2" y="12.7" width="6.1" height="6.1" rx="0.65" />
        <rect x="12.7" y="12.7" width="6.1" height="6.1" rx="0.65" />
      </g>
    )
  },
  {
    key: 'docker',
    label: 'Docker / Container',
    bg: '#1D8FE1',
    fg: '#FFFFFF',
    patterns: [/docker/i, /container/i, /podman/i, /k8s/i, /kube/i],
    glyph: (fg) => (
      <g fill={fg}>
        <rect x="6.2" y="10.2" width="2.45" height="2.25" rx="0.35" />
        <rect x="9.35" y="10.2" width="2.45" height="2.25" rx="0.35" />
        <rect x="12.5" y="10.2" width="2.45" height="2.25" rx="0.35" />
        <rect x="9.35" y="7.3" width="2.45" height="2.25" rx="0.35" />
        <path d="M4.8 13.4h14.1c-.45 2.85-2.45 4.75-6.4 4.75-4.15 0-7.1-1.9-7.7-4.75z" />
      </g>
    )
  },
  {
    key: 'openwrt',
    label: 'OpenWrt / Router',
    bg: '#00A8D6',
    fg: '#FFFFFF',
    patterns: [/openwrt/i, /routeros/i, /mikrotik/i, /immortalwrt/i, /ikuai/i, /pfsense/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="2.05" strokeLinecap="round">
        <path d="M5.8 10.2a8.8 8.8 0 0 1 12.4 0" />
        <path d="M8.5 13.1a5 5 0 0 1 7 0" />
        <circle cx="12" cy="16.4" r="1.55" fill={fg} stroke="none" />
      </g>
    )
  },
  {
    key: 'cisco',
    label: 'Cisco',
    bg: '#049FD9',
    fg: '#FFFFFF',
    patterns: [/cisco/i, /\bnx-?os\b/i, /juniper/i, /arista/i],
    osOnlyPatterns: [/\bios\b/i],
    glyph: (fg) => (
      <g stroke={fg} strokeWidth="2" strokeLinecap="round">
        <line x1="5.4" y1="14.2" x2="5.4" y2="11.2" />
        <line x1="8.7" y1="15.8" x2="8.7" y2="8.6" />
        <line x1="12" y1="17.2" x2="12" y2="7" />
        <line x1="15.3" y1="15.8" x2="15.3" y2="8.6" />
        <line x1="18.6" y1="14.2" x2="18.6" y2="11.2" />
      </g>
    )
  },
  {
    key: 'huawei',
    label: 'Huawei / H3C',
    bg: '#B82E45',
    fg: '#FFFFFF',
    patterns: [/huawei/i, /\bvrp\b/i, /\bh3c\b/i, /ruijie/i],
    glyph: (fg) => (
      <g fill="none" stroke={fg} strokeWidth="1.95" strokeLinecap="round">
        <path d="M12 16.2V6.8" />
        <path d="M12 16.2L7 9.4M12 16.2l5-6.8" />
        <path d="M12 16.2l-6.4-2.1M12 16.2l6.4-2.1" />
      </g>
    )
  },
  {
    key: 'linux',
    label: 'Linux / Unix',
    bg: '#EAB308',
    fg: '#18181B',
    patterns: [/linux/i, /unix/i],
    glyph: (fg) => (
      <g transform="translate(3.4 3.4) scale(0.715)" fill={fg}>
        <path d="M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z" />
      </g>
    )
  }
]

const SPEC_MAP = new Map<DistroKey, DistroSpec>(DISTRO_SPECS.map((s) => [s.key, s]))

/**
 * 识别发行版或设备厂商：优先尊重用户显式选择的 osHint（含通用 Linux），其次读取实时探针 osName，再次回退主机名称/标签关键词
 */
export function resolveDistroSpec(input: {
  osName?: string
  osHint?: string
  hostName?: string
  tags?: string[]
}): DistroSpec {
  const manualHint = input.osHint?.trim()
  if (manualHint) {
    const exactSpec = SPEC_MAP.get(manualHint.toLowerCase() as DistroKey)
    if (exactSpec) return exactSpec
    for (const spec of DISTRO_SPECS) {
      if (
        spec.patterns.some((re) => re.test(manualHint)) ||
        spec.osOnlyPatterns?.some((re) => re.test(manualHint))
      ) {
        return spec
      }
    }
  }

  const detectedOs = input.osName?.trim()
  if (detectedOs) {
    for (const spec of DISTRO_SPECS) {
      if (spec.key === 'linux') continue
      if (
        spec.patterns.some((re) => re.test(detectedOs)) ||
        spec.osOnlyPatterns?.some((re) => re.test(detectedOs))
      ) {
        return spec
      }
    }
  }

  const fallbackCandidates = [input.hostName, ...(input.tags || [])].filter((v): v is string =>
    Boolean(v && v.trim())
  )
  for (const text of fallbackCandidates) {
    for (const spec of DISTRO_SPECS) {
      if (spec.key === 'linux') continue
      if (spec.patterns.some((re) => re.test(text))) {
        return spec
      }
    }
  }
  return SPEC_MAP.get('linux')!
}

export interface DistroAvatarProps {
  osName?: string
  osHint?: string
  hostName?: string
  tags?: string[]
  /** 像素尺寸：顶栏 16 / 侧栏 20 / 表格 24 / 卡片 38 */
  size?: number
  className?: string
  /** 可选覆盖背景色（如自定义标签色） */
  accentBg?: string
  showTitle?: boolean
}

export function DistroAvatar({
  osName,
  osHint,
  hostName,
  tags,
  size = 24,
  className,
  accentBg,
  showTitle = true
}: DistroAvatarProps) {
  const spec = resolveDistroSpec({ osName, osHint, hostName, tags })
  const radius = Math.max(4, Math.round(size * 0.27))
  const resolvedBg = accentBg?.trim() || spec.bg
  const resolvedFg = accentBg?.trim() ? contrastingTextColor(resolvedBg) : spec.fg
  const glyphPx = Math.max(13, Math.round(size * 0.82))

  const style: CSSProperties = {
    width: size,
    height: size,
    borderRadius: radius,
    backgroundColor: resolvedBg,
    backgroundImage:
      'linear-gradient(180deg, rgba(255,255,255,0.12) 0%, rgba(255,255,255,0) 55%, rgba(0,0,0,0.08) 100%)',
    boxShadow:
      'inset 0 1px 0 rgba(255,255,255,0.28), inset 0 0 0 1px rgba(15,23,42,0.14)',
    color: resolvedFg
  }

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center overflow-hidden select-none',
        className
      )}
      style={style}
      title={showTitle ? osName || spec.label : undefined}
      aria-label={osName || spec.label}
    >
      <svg
        viewBox="0 0 24 24"
        width={glyphPx}
        height={glyphPx}
        aria-hidden="true"
      >
        {spec.glyph(resolvedFg)}
      </svg>
    </span>
  )
}
