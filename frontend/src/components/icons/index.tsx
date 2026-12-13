import type { ComponentType } from 'react'
import {
  AppWindow,
  Archive as PhArchive,
  ArrowBendLeftUp,
  ArrowCounterClockwise,
  ArrowDown as PhArrowDown,
  ArrowLeft as PhArrowLeft,
  ArrowRight as PhArrowRight,
  ArrowSquareOut,
  ArrowUUpLeft,
  ArrowUp as PhArrowUp,
  ArrowsClockwise,
  ArrowsDownUp,
  ArrowsInSimple,
  ArrowsLeftRight,
  ArrowsOutSimple,
  BookBookmark,
  Broadcast,
  CaretDown,
  CaretRight,
  CaretUp,
  Check as PhCheck,
  CheckCircle,
  CheckSquare,
  Circle,
  CircleNotch,
  Clipboard,
  ClipboardText,
  Clock as PhClock,
  ClockCounterClockwise,
  Code,
  Columns,
  Copy as PhCopy,
  CopySimple,
  Cpu as PhCpu,
  Crosshair as PhCrosshair,
  DotsThree,
  DotsThreeVertical,
  DownloadSimple,
  Eraser as PhEraser,
  Eye as PhEye,
  EyeSlash,
  File as PhFile,
  FileArrowUp,
  FileCode,
  FileJs,
  FileLock,
  FilePlus as PhFilePlus,
  FileText as PhFileText,
  FileZip,
  Flame as PhFlame,
  FloppyDisk,
  Folder as PhFolder,
  FolderLock as PhFolderLock,
  FolderOpen as PhFolderOpen,
  FolderPlus as PhFolderPlus,
  FolderSimple,
  FolderSimplePlus,
  FolderStar,
  Folders,
  GearSix,
  GitBranch as PhGitBranch,
  GitDiff,
  Globe as PhGlobe,
  HardDrive as PhHardDrive,
  HardDrives,
  House,
  Info as PhInfo,
  Key,
  Keyboard as PhKeyboard,
  Layout,
  Lightning,
  Link,
  List as PhList,
  ListChecks as PhListChecks,
  ListDashes,
  Lock as PhLock,
  LockOpen as PhLockOpen,
  MagnifyingGlass,
  Memory,
  Minus as PhMinus,
  NotePencil,
  Package,
  Palette as PhPalette,
  PaperPlaneTilt,
  Pause as PhPause,
  PencilSimple,
  Play as PhPlay,
  PlayCircle as PhPlayCircle,
  Plug as PhPlug,
  PlugsConnected,
  Plus as PhPlus,
  Pulse,
  PushPin,
  PushPinSlash,
  PuzzlePiece,
  Robot,
  Rows,
  Scroll,
  ShareNetwork,
  Shield as PhShield,
  ShieldCheck as PhShieldCheck,
  ShieldSlash,
  ShieldWarning,
  Sidebar,
  SidebarSimple,
  SignOut,
  SlidersHorizontal,
  Square as PhSquare,
  SquaresFour,
  Stack,
  Star as PhStar,
  Terminal as PhTerminal,
  TerminalWindow,
  TextIndent,
  Trash,
  UploadSimple,
  Warning,
  WarningCircle,
  WarningOctagon,
  WifiHigh,
  Wrench as PhWrench,
  X as PhX,
  XCircle as PhXCircle,
  type IconProps as PhosphorIconProps,
  type IconWeight
} from '@phosphor-icons/react'

export interface AppIconProps extends Omit<PhosphorIconProps, 'weight'> {
  weight?: IconWeight
  /** 兼容历史 strokeWidth 传入：>= 2.5 时自动映射为 bold 字重 */
  strokeWidth?: number | string
}

export type AppIconComponent = ComponentType<AppIconProps>

function hasSolidFillClass(className?: string): boolean {
  if (!className) return false
  return /\bfill-(?!none\b)[a-z0-9-[\]/]+/i.test(className)
}

function makeIcon(
  Comp: ComponentType<PhosphorIconProps>,
  defaultWeight: IconWeight = 'regular',
  autoFillFromClass = false
): AppIconComponent {
  function WrappedIcon({ weight, strokeWidth, className, ...rest }: AppIconProps) {
    let resolvedWeight: IconWeight = weight ?? defaultWeight
    if (!weight) {
      if (autoFillFromClass && hasSolidFillClass(className)) {
        resolvedWeight = 'fill'
      } else if (strokeWidth !== undefined && Number(strokeWidth) >= 2.5) {
        resolvedWeight = 'bold'
      }
    }
    return <Comp weight={resolvedWeight} className={className} {...rest} />
  }
  WrappedIcon.displayName = Comp.displayName || Comp.name || 'AppIcon'
  return WrappedIcon
}

// ============================================================================
// 实体与语义层次图标（Phosphor duotone：细腻双色层次，用于文件/目录/设备/安全）
// ============================================================================
export const Archive = makeIcon(PhArchive, 'duotone')
export const BookMarked = makeIcon(BookBookmark, 'duotone')
export const Bot = makeIcon(Robot, 'duotone')
export const CheckCircle2 = makeIcon(CheckCircle, 'duotone')
export const CircleCheckIcon = makeIcon(CheckCircle, 'duotone')
export const Cpu = makeIcon(PhCpu, 'duotone')
export const File = makeIcon(PhFile, 'duotone')
export const FileArchive = makeIcon(FileZip, 'duotone')
export const FileCode2 = makeIcon(FileCode, 'duotone')
export const FileJson = makeIcon(FileJs, 'duotone')
export const FileKey2 = makeIcon(FileLock, 'duotone')
export const FilePlus = makeIcon(PhFilePlus, 'regular')
export const FileTerminal = makeIcon(TerminalWindow, 'duotone')
export const FileText = makeIcon(PhFileText, 'duotone')
export const FileUp = makeIcon(FileArrowUp, 'regular')
export const FileWarning = makeIcon(WarningCircle, 'duotone')
export const Flame = makeIcon(PhFlame, 'duotone')
export const Folder = makeIcon(PhFolder, 'duotone')
export const FolderCog = makeIcon(FolderStar, 'duotone')
export const FolderInput = makeIcon(FolderSimplePlus, 'duotone')
export const FolderLock = makeIcon(PhFolderLock, 'duotone')
export const FolderOpen = makeIcon(PhFolderOpen, 'duotone')
export const FolderPlus = makeIcon(PhFolderPlus, 'regular')
export const FolderSearch = makeIcon(FolderSimple, 'duotone')
export const FolderSync = makeIcon(Folders, 'duotone')
export const FolderTree = makeIcon(Folders, 'duotone')
export const HardDrive = makeIcon(PhHardDrive, 'duotone')
export const Info = makeIcon(PhInfo, 'duotone')
export const InfoIcon = makeIcon(PhInfo, 'duotone')
export const KeyRound = makeIcon(Key, 'duotone')
export const Layers = makeIcon(Stack, 'duotone')
export const Lock = makeIcon(PhLock, 'duotone')
export const LockOpen = makeIcon(PhLockOpen, 'duotone')
export const MemoryStick = makeIcon(Memory, 'duotone')
export const OctagonXIcon = makeIcon(WarningOctagon, 'duotone')
export const PackageOpen = makeIcon(Package, 'duotone')
export const Palette = makeIcon(PhPalette, 'duotone')
export const PlugZap = makeIcon(PlugsConnected, 'duotone')
export const Puzzle = makeIcon(PuzzlePiece, 'duotone')
export const Radar = makeIcon(Broadcast, 'duotone')
export const ScrollText = makeIcon(Scroll, 'duotone')
export const Server = makeIcon(HardDrives, 'duotone')
export const Shield = makeIcon(PhShield, 'duotone')
export const ShieldAlert = makeIcon(ShieldWarning, 'duotone')
export const ShieldCheck = makeIcon(PhShieldCheck, 'duotone')
export const ShieldOff = makeIcon(ShieldSlash, 'duotone')
export const Terminal = makeIcon(PhTerminal, 'regular')
export const TerminalSquare = makeIcon(TerminalWindow, 'duotone')
export const AlertTriangle = makeIcon(Warning, 'duotone')
export const TriangleAlertIcon = makeIcon(Warning, 'duotone')
export const XCircle = makeIcon(PhXCircle, 'duotone')
export const Zap = makeIcon(Lightning, 'duotone')

// ============================================================================
// 状态点亮图标（常规清晰轮廓，传入 fill-* 时自动切换为饱满 fill 实心态）
// ============================================================================
export const Star = makeIcon(PhStar, 'regular', true)
export const CircleIcon = makeIcon(Circle, 'regular', true)
export const Pin = makeIcon(PushPin, 'regular', true)
export const PinOff = makeIcon(PushPinSlash, 'regular')

// ============================================================================
// 高频操作、导航与控件图标（Phosphor regular：精致流畅单色线条）
// ============================================================================
export const Activity = makeIcon(Pulse, 'regular')
export const ArrowDown = makeIcon(PhArrowDown, 'regular')
export const ArrowLeft = makeIcon(PhArrowLeft, 'regular')
export const ArrowLeftRight = makeIcon(ArrowsLeftRight, 'regular')
export const ArrowRight = makeIcon(PhArrowRight, 'regular')
export const ArrowUp = makeIcon(PhArrowUp, 'regular')
export const ArrowUpDown = makeIcon(ArrowsDownUp, 'regular')
export const Check = makeIcon(PhCheck, 'regular')
export const CheckIcon = makeIcon(PhCheck, 'regular')
export const ChevronDown = makeIcon(CaretDown, 'regular')
export const ChevronDownIcon = makeIcon(CaretDown, 'regular')
export const ChevronRight = makeIcon(CaretRight, 'regular')
export const ChevronRightIcon = makeIcon(CaretRight, 'regular')
export const ChevronUp = makeIcon(CaretUp, 'regular')
export const ChevronUpIcon = makeIcon(CaretUp, 'regular')
export const ClipboardCopy = makeIcon(ClipboardText, 'regular')
export const ClipboardPaste = makeIcon(Clipboard, 'regular')
export const Clock = makeIcon(PhClock, 'regular')
export const Code2 = makeIcon(Code, 'regular')
export const Columns2 = makeIcon(Columns, 'regular')
export const Copy = makeIcon(PhCopy, 'regular')
export const CopyPlus = makeIcon(CopySimple, 'regular')
export const CornerLeftUp = makeIcon(ArrowBendLeftUp, 'regular')
export const Crosshair = makeIcon(PhCrosshair, 'regular')
export const Download = makeIcon(DownloadSimple, 'regular')
export const Edit3 = makeIcon(NotePencil, 'regular')
export const Eraser = makeIcon(PhEraser, 'regular')
export const ExternalLink = makeIcon(ArrowSquareOut, 'regular')
export const Eye = makeIcon(PhEye, 'regular')
export const EyeOff = makeIcon(EyeSlash, 'regular')
export const GitBranch = makeIcon(PhGitBranch, 'regular')
export const GitCompareArrows = makeIcon(GitDiff, 'regular')
export const Globe = makeIcon(PhGlobe, 'regular')
export const History = makeIcon(ClockCounterClockwise, 'regular')
export const Home = makeIcon(House, 'regular')
export const Keyboard = makeIcon(PhKeyboard, 'regular')
export const KeyboardOff = makeIcon(PhKeyboard, 'light')
export const LayoutGrid = makeIcon(SquaresFour, 'regular')
export const Link2 = makeIcon(Link, 'regular')
export const List = makeIcon(PhList, 'regular')
export const ListChecks = makeIcon(PhListChecks, 'regular')
export const Loader2 = makeIcon(CircleNotch, 'regular')
export const Loader2Icon = makeIcon(CircleNotch, 'regular')
export const LogOut = makeIcon(SignOut, 'regular')
export const Maximize2 = makeIcon(ArrowsOutSimple, 'regular')
export const Menu = makeIcon(ListDashes, 'regular')
export const Minimize2 = makeIcon(ArrowsInSimple, 'regular')
export const Minus = makeIcon(PhMinus, 'regular')
export const MinusIcon = makeIcon(PhMinus, 'regular')
export const MoreHorizontal = makeIcon(DotsThree, 'bold')
export const MoreVertical = makeIcon(DotsThreeVertical, 'bold')
export const Network = makeIcon(ShareNetwork, 'regular')
export const PanelBottom = makeIcon(Layout, 'regular')
export const PanelLeft = makeIcon(SidebarSimple, 'regular')
export const PanelLeftOpen = makeIcon(Sidebar, 'regular')
export const Pause = makeIcon(PhPause, 'regular')
export const Pencil = makeIcon(PencilSimple, 'regular')
export const Play = makeIcon(PhPlay, 'regular')
export const PlayCircle = makeIcon(PhPlayCircle, 'regular')
export const Plug = makeIcon(PhPlug, 'regular')
export const Plus = makeIcon(PhPlus, 'regular')
export const Radio = makeIcon(Broadcast, 'regular')
export const RefreshCw = makeIcon(ArrowsClockwise, 'regular')
export const RotateCcw = makeIcon(ArrowCounterClockwise, 'regular')
export const Rows2 = makeIcon(Rows, 'regular')
export const Save = makeIcon(FloppyDisk, 'regular')
export const Search = makeIcon(MagnifyingGlass, 'regular')
export const Send = makeIcon(PaperPlaneTilt, 'regular')
export const Settings = makeIcon(GearSix, 'regular')
export const Sliders = makeIcon(SlidersHorizontal, 'regular')
export const Square = makeIcon(PhSquare, 'regular')
export const SquareCheckBig = makeIcon(CheckSquare, 'regular')
export const Trash2 = makeIcon(Trash, 'regular')
export const Undo2 = makeIcon(ArrowUUpLeft, 'regular')
export const Upload = makeIcon(UploadSimple, 'regular')
export const Wifi = makeIcon(WifiHigh, 'regular')
export const WrapText = makeIcon(TextIndent, 'regular')
export const Wrench = makeIcon(PhWrench, 'regular')
export const X = makeIcon(PhX, 'regular')
export const XIcon = makeIcon(PhX, 'regular')
export const AppWindowIcon = makeIcon(AppWindow, 'regular')
