import { forwardRef } from 'react'
import {
  ArrowClockwise as PhosphorArrowClockwise,
  ArrowCounterClockwise as PhosphorArrowCounterClockwise,
  ArrowDown as PhosphorArrowDown,
  ArrowLeft as PhosphorArrowLeft,
  ArrowRight as PhosphorArrowRight,
  ArrowSquareOut as PhosphorArrowSquareOut,
  ArrowUUpLeft as PhosphorArrowUUpLeft,
  ArrowUUpRight as PhosphorArrowUUpRight,
  ArrowUp as PhosphorArrowUp,
  ArrowUpRight as PhosphorArrowUpRight,
  ArrowsClockwise as PhosphorArrowsClockwise,
  ArrowsLeftRight as PhosphorArrowsLeftRight,
  BookOpenText as PhosphorBookOpenText,
  Books as PhosphorBooks,
  Brain as PhosphorBrain,
  BracketsCurly as PhosphorBracketsCurly,
  CaretDown as PhosphorCaretDown,
  CaretLeft as PhosphorCaretLeft,
  CaretRight as PhosphorCaretRight,
  CaretUp as PhosphorCaretUp,
  ChartBar as PhosphorChartBar,
  Chat as PhosphorChat,
  ChatText as PhosphorChatText,
  Check as PhosphorCheck,
  CheckCircle as PhosphorCheckCircle,
  Checks as PhosphorChecks,
  Circle as PhosphorCircle,
  CircleNotch as PhosphorCircleNotch,
  Clipboard as PhosphorClipboard,
  ClipboardText as PhosphorClipboardText,
  Clock as PhosphorClock,
  ClockCounterClockwise as PhosphorClockCounterClockwise,
  Code as PhosphorCode,
  Coffee as PhosphorCoffee,
  Compass as PhosphorCompass,
  Copy as PhosphorCopy,
  CornersOut as PhosphorCornersOut,
  Cpu as PhosphorCpu,
  Cube as PhosphorCube,
  Database as PhosphorDatabase,
  DotsSixVertical as PhosphorDotsSixVertical,
  DotsThree as PhosphorDotsThree,
  DownloadSimple as PhosphorDownloadSimple,
  Eye as PhosphorEye,
  EyeSlash as PhosphorEyeSlash,
  FileAudio as PhosphorFileAudio,
  FileCode as PhosphorFileCode,
  FileMagnifyingGlass as PhosphorFileMagnifyingGlass,
  FilePlus as PhosphorFilePlus,
  FileText as PhosphorFileText,
  FilmStrip as PhosphorFilmStrip,
  Flag as PhosphorFlag,
  Flask as PhosphorFlask,
  FlowArrow as PhosphorFlowArrow,
  FloppyDisk as PhosphorFloppyDisk,
  FolderOpen as PhosphorFolderOpen,
  Funnel as PhosphorFunnel,
  Gauge as PhosphorGauge,
  GearSix as PhosphorGearSix,
  GitBranch as PhosphorGitBranch,
  GitDiff as PhosphorGitDiff,
  GitFork as PhosphorGitFork,
  GitMerge as PhosphorGitMerge,
  GitPullRequest as PhosphorGitPullRequest,
  Globe as PhosphorGlobe,
  Handshake as PhosphorHandshake,
  HardDrive as PhosphorHardDrive,
  HardDrives as PhosphorHardDrives,
  Headphones as PhosphorHeadphones,
  Heart as PhosphorHeart,
  Image as PhosphorImage,
  ImageSquare as PhosphorImageSquare,
  Info as PhosphorInfo,
  Key as PhosphorKey,
  Layout as PhosphorLayout,
  Lightbulb as PhosphorLightbulb,
  Lightning as PhosphorLightning,
  Link as PhosphorLink,
  ListChecks as PhosphorListChecks,
  Lock as PhosphorLock,
  LockKey as PhosphorLockKey,
  MagicWand as PhosphorMagicWand,
  MagnifyingGlass as PhosphorMagnifyingGlass,
  Microphone as PhosphorMicrophone,
  Minus as PhosphorMinus,
  Monitor as PhosphorMonitor,
  Moon as PhosphorMoon,
  Network as PhosphorNetwork,
  NotePencil as PhosphorNotePencil,
  Palette as PhosphorPalette,
  PaperPlaneTilt as PhosphorPaperPlaneTilt,
  Path as PhosphorPath,
  PencilSimple as PhosphorPencilSimple,
  Play as PhosphorPlay,
  PlugsConnected as PhosphorPlugsConnected,
  Plus as PhosphorPlus,
  Prohibit as PhosphorProhibit,
  Pulse as PhosphorPulse,
  PushPin as PhosphorPushPin,
  PuzzlePiece as PhosphorPuzzlePiece,
  Quotes as PhosphorQuotes,
  Radio as PhosphorRadio,
  Record as PhosphorRecord,
  Repeat as PhosphorRepeat,
  Robot as PhosphorRobot,
  Scan as PhosphorScan,
  Scissors as PhosphorScissors,
  SealQuestion as PhosphorSealQuestion,
  ShieldCheck as PhosphorShieldCheck,
  ShieldWarning as PhosphorShieldWarning,
  SidebarSimple as PhosphorSidebarSimple,
  SignIn as PhosphorSignIn,
  SignOut as PhosphorSignOut,
  SlidersHorizontal as PhosphorSlidersHorizontal,
  Sparkle as PhosphorSparkle,
  SpeakerHigh as PhosphorSpeakerHigh,
  Square as PhosphorSquare,
  SquaresFour as PhosphorSquaresFour,
  Stack as PhosphorStack,
  Star as PhosphorStar,
  StopCircle as PhosphorStopCircle,
  Sun as PhosphorSun,
  Table as PhosphorTable,
  TerminalWindow as PhosphorTerminalWindow,
  ThumbsDown as PhosphorThumbsDown,
  ThumbsUp as PhosphorThumbsUp,
  Trash as PhosphorTrash,
  Translate as PhosphorTranslate,
  TrendUp as PhosphorTrendUp,
  Trophy as PhosphorTrophy,
  TrayArrowDown as PhosphorTrayArrowDown,
  TrayArrowUp as PhosphorTrayArrowUp,
  TreeView as PhosphorTreeView,
  UploadSimple as PhosphorUploadSimple,
  UserCheck as PhosphorUserCheck,
  Users as PhosphorUsers,
  UsersThree as PhosphorUsersThree,
  Warning as PhosphorWarning,
  WarningCircle as PhosphorWarningCircle,
  Waveform as PhosphorWaveform,
  Waves as PhosphorWaves,
  Wrench as PhosphorWrench,
  X as PhosphorX,
} from '@phosphor-icons/react'
import type { Icon as PhosphorIcon, IconProps, IconWeight } from '@phosphor-icons/react'

export type AppIconMotion =
  | 'nudge-up'
  | 'nudge-down'
  | 'nudge-left'
  | 'nudge-right'
  | 'nudge-ur'
  | 'pop'
  | 'pulse'
  | 'bob'
  | 'tilt'
  | 'wave'
  | 'sparkle'
  | 'blink'
  | 'flip'
  | 'rotate'
  | 'rotate-reverse'
  | 'gear'
  | 'branch'
  | 'merge'
  | 'connect'
  | 'launch'
  | 'save'
  | 'search'
  | 'send'
  | 'close'
  | 'expand'
  | 'nodes'
  | 'flow'
  | 'stack'
  | 'shield'
  | 'check'
  | 'panel'
  | 'press'
  | 'globe'
  | 'play'
  | 'lock'
  | 'exit'

export type AppIconProps = Omit<IconProps, 'weight'> & {
  weight?: IconWeight
  strokeWidth?: number | string
  absoluteStrokeWidth?: boolean
  motion?: AppIconMotion
}

type IconOptions = {
  weight?: IconWeight
  flip?: boolean
}

function weightFromStroke(strokeWidth: number | string | undefined): IconWeight | undefined {
  const value = typeof strokeWidth === 'number' ? strokeWidth : Number.parseFloat(strokeWidth ?? '')
  if (!Number.isFinite(value)) return undefined
  if (value >= 2.05) return 'bold'
  if (value > 0 && value <= 1.25) return 'light'
  return undefined
}

function createIcon(name: string, Glyph: PhosphorIcon, motion: AppIconMotion, options: IconOptions = {}) {
  const Component = forwardRef<SVGSVGElement, AppIconProps>(function IconComponent(
    { className, weight, strokeWidth, absoluteStrokeWidth: _absoluteStrokeWidth, motion: motionOverride, alt, ...props },
    ref,
  ) {
    const resolvedWeight = weight ?? weightFromStroke(strokeWidth) ?? options.weight ?? 'regular'
    const resolvedMotion = motionOverride ?? motion
    const labelled = Boolean(alt) || Boolean(props['aria-label'])
    const classes = ['ofm-icon', `ofm-m-${resolvedMotion}`, options.flip && 'ofm-icon-flipped', className]
      .filter(Boolean)
      .join(' ')
    return (
      <Glyph
        ref={ref}
        {...props}
        alt={alt}
        weight={resolvedWeight}
        aria-hidden={props['aria-hidden'] ?? (labelled ? undefined : 'true')}
        className={classes}
        data-icon={name}
        data-icon-motion={resolvedMotion}
        data-weight={resolvedWeight}
      />
    )
  })
  Component.displayName = `${name}Icon`
  return Component
}

export const Activity = createIcon('activity', PhosphorPulse, 'pulse')
export const AlertCircle = createIcon('alert-circle', PhosphorWarningCircle, 'pulse')
export const AlertTriangle = createIcon('alert-triangle', PhosphorWarning, 'pulse')
export const ArrowDown = createIcon('arrow-down', PhosphorArrowDown, 'nudge-down')
export const ArrowDownToLine = createIcon('arrow-down-to-line', PhosphorTrayArrowDown, 'nudge-down')
export const ArrowLeft = createIcon('arrow-left', PhosphorArrowLeft, 'nudge-left')
export const ArrowLeftRight = createIcon('arrow-left-right', PhosphorArrowsLeftRight, 'flip')
export const ArrowRight = createIcon('arrow-right', PhosphorArrowRight, 'nudge-right')
export const ArrowUp = createIcon('arrow-up', PhosphorArrowUp, 'nudge-up')
export const ArrowUpFromLine = createIcon('arrow-up-from-line', PhosphorTrayArrowUp, 'nudge-up')
export const ArrowUpRight = createIcon('arrow-up-right', PhosphorArrowUpRight, 'nudge-ur')
export const AudioLines = createIcon('audio-lines', PhosphorWaveform, 'wave')
export const Ban = createIcon('ban', PhosphorProhibit, 'pulse')
export const BarChart3 = createIcon('bar-chart-3', PhosphorChartBar, 'stack')
export const Blocks = createIcon('blocks', PhosphorSquaresFour, 'expand')
export const BookOpen = createIcon('book-open', PhosphorBookOpenText, 'wave')
export const Bot = createIcon('bot', PhosphorRobot, 'bob')
export const Boxes = createIcon('boxes', PhosphorCube, 'stack')
export const Brain = createIcon('brain', PhosphorBrain, 'pulse')
export const Braces = createIcon('braces', PhosphorBracketsCurly, 'tilt')
export const Cable = createIcon('cable', PhosphorPlugsConnected, 'connect')
export const Check = createIcon('check', PhosphorCheck, 'check')
export const CheckCheck = createIcon('check-check', PhosphorChecks, 'check')
export const CheckCircle2 = createIcon('check-circle-2', PhosphorCheckCircle, 'pop')
export const ChevronDown = createIcon('chevron-down', PhosphorCaretDown, 'nudge-down')
export const ChevronLeft = createIcon('chevron-left', PhosphorCaretLeft, 'nudge-left')
export const ChevronRight = createIcon('chevron-right', PhosphorCaretRight, 'nudge-right')
export const ChevronUp = createIcon('chevron-up', PhosphorCaretUp, 'nudge-up')
export const Circle = createIcon('circle', PhosphorCircle, 'pulse')
export const CircleAlert = createIcon('circle-alert', PhosphorWarningCircle, 'pulse')
export const CircleCheck = createIcon('circle-check', PhosphorCheckCircle, 'pop')
export const CircleDot = createIcon('circle-dot', PhosphorRecord, 'pulse')
export const CircleStop = createIcon('circle-stop', PhosphorStopCircle, 'press')
export const Clipboard = createIcon('clipboard', PhosphorClipboard, 'nudge-up')
export const ClipboardCheck = createIcon('clipboard-check', PhosphorClipboardText, 'check')
export const Compass = createIcon('compass', PhosphorCompass, 'nudge-ur')
export const Clock = createIcon('clock', PhosphorClock, 'rotate')
export const Clock3 = createIcon('clock-3', PhosphorClock, 'rotate')
export const Code2 = createIcon('code-2', PhosphorCode, 'tilt')
export const Coffee = createIcon('coffee', PhosphorCoffee, 'bob')
export const Copy = createIcon('copy', PhosphorCopy, 'pop')
export const Cpu = createIcon('cpu', PhosphorCpu, 'tilt')
export const Database = createIcon('database', PhosphorDatabase, 'stack')
export const Download = createIcon('download', PhosphorDownloadSimple, 'nudge-down')
export const ExternalLink = createIcon('external-link', PhosphorArrowSquareOut, 'launch')
export const Eye = createIcon('eye', PhosphorEye, 'blink')
export const EyeOff = createIcon('eye-off', PhosphorEyeSlash, 'blink')
export const FileAudio = createIcon('file-audio', PhosphorFileAudio, 'nudge-up')
export const FileCode2 = createIcon('file-code-2', PhosphorFileCode, 'nudge-up')
export const FileDiff = createIcon('file-diff', PhosphorGitDiff, 'tilt')
export const FileJson = createIcon('file-json', PhosphorFileCode, 'nudge-up')
export const FilePlus2 = createIcon('file-plus-2', PhosphorFilePlus, 'nudge-up')
export const FileSearch = createIcon('file-search', PhosphorFileMagnifyingGlass, 'search')
export const FileText = createIcon('file-text', PhosphorFileText, 'nudge-up')
export const Film = createIcon('film', PhosphorFilmStrip, 'tilt')
export const Flag = createIcon('flag', PhosphorFlag, 'wave')
export const FlaskConical = createIcon('flask-conical', PhosphorFlask, 'bob')
export const FolderGit2 = createIcon('folder-git-2', PhosphorFolderOpen, 'expand')
export const FolderSearch = createIcon('folder-search', PhosphorFolderOpen, 'expand')
export const Gauge = createIcon('gauge', PhosphorGauge, 'rotate')
export const GitBranch = createIcon('git-branch', PhosphorGitBranch, 'branch')
export const GitFork = createIcon('git-fork', PhosphorGitFork, 'branch')
export const GitMerge = createIcon('git-merge', PhosphorGitMerge, 'merge')
export const GitPullRequest = createIcon('git-pull-request', PhosphorGitPullRequest, 'merge')
export const Globe = createIcon('globe', PhosphorGlobe, 'globe')
export const GripVertical = createIcon('grip-vertical', PhosphorDotsSixVertical, 'press')
export const Handshake = createIcon('handshake', PhosphorHandshake, 'tilt')
export const HardDrive = createIcon('hard-drive', PhosphorHardDrive, 'pulse')
export const Headphones = createIcon('headphones', PhosphorHeadphones, 'bob')
export const Heart = createIcon('heart', PhosphorHeart, 'pop')
export const History = createIcon('history', PhosphorClockCounterClockwise, 'rotate-reverse')
export const Image = createIcon('image', PhosphorImage, 'pop')
export const ImagePlus = createIcon('image-plus', PhosphorImageSquare, 'pop')
export const Info = createIcon('info', PhosphorInfo, 'pulse')
export const KeyRound = createIcon('key-round', PhosphorKey, 'gear')
export const Layers = createIcon('layers', PhosphorStack, 'stack')
export const Layers3 = createIcon('layers-3', PhosphorStack, 'stack')
export const LayoutDashboard = createIcon('layout-dashboard', PhosphorSquaresFour, 'expand')
export const LibraryBig = createIcon('library-big', PhosphorBooks, 'wave')
export const Lightbulb = createIcon('lightbulb', PhosphorLightbulb, 'sparkle')
export const Link2 = createIcon('link-2', PhosphorLink, 'connect')
export const ListChecks = createIcon('list-checks', PhosphorListChecks, 'check')
export const ListFilter = createIcon('list-filter', PhosphorFunnel, 'tilt')
export const ListRestart = createIcon('list-restart', PhosphorArrowClockwise, 'rotate-reverse')
export const ListTree = createIcon('list-tree', PhosphorTreeView, 'nodes')
export const Loader2 = createIcon('loader-2', PhosphorCircleNotch, 'rotate')
export const LoaderCircle = createIcon('loader-circle', PhosphorCircleNotch, 'rotate')
export const Lock = createIcon('lock', PhosphorLock, 'lock')
export const LockKeyhole = createIcon('lock-keyhole', PhosphorLockKey, 'gear')
export const LogIn = createIcon('log-in', PhosphorSignIn, 'nudge-right')
export const LogOut = createIcon('log-out', PhosphorSignOut, 'exit')
export const Maximize2 = createIcon('maximize-2', PhosphorCornersOut, 'expand')
export const MessageSquare = createIcon('message-square', PhosphorChat, 'pop')
export const MessageSquareQuote = createIcon('message-square-quote', PhosphorQuotes, 'pop')
export const MessageSquareText = createIcon('message-square-text', PhosphorChatText, 'pop')
export const MessageSquareWarning = createIcon('message-square-warning', PhosphorChat, 'pulse')
export const Mic = createIcon('mic', PhosphorMicrophone, 'pulse')
export const Minus = createIcon('minus', PhosphorMinus, 'nudge-down')
export const Monitor = createIcon('monitor', PhosphorMonitor, 'pulse')
export const Moon = createIcon('moon', PhosphorMoon, 'bob')
export const MoreHorizontal = createIcon('more-horizontal', PhosphorDotsThree, 'pop')
export const Network = createIcon('network', PhosphorNetwork, 'nodes')
export const Palette = createIcon('palette', PhosphorPalette, 'tilt')
export const PanelLeft = createIcon('panel-left', PhosphorSidebarSimple, 'panel')
export const PanelRight = createIcon('panel-right', PhosphorSidebarSimple, 'panel', { flip: true })
export const PanelsTopLeft = createIcon('panels-top-left', PhosphorLayout, 'expand')
export const Pencil = createIcon('pencil', PhosphorPencilSimple, 'tilt')
export const Pin = createIcon('pin', PhosphorPushPin, 'press')
export const Play = createIcon('play', PhosphorPlay, 'play')
export const Plus = createIcon('plus', PhosphorPlus, 'pop')
export const Puzzle = createIcon('puzzle', PhosphorPuzzlePiece, 'press')
export const Radio = createIcon('radio', PhosphorRadio, 'pulse')
export const Redo2 = createIcon('redo-2', PhosphorArrowUUpRight, 'nudge-right')
export const RefreshCw = createIcon('refresh-cw', PhosphorArrowsClockwise, 'rotate')
export const Repeat = createIcon('repeat', PhosphorRepeat, 'rotate')
export const RotateCcw = createIcon('rotate-ccw', PhosphorArrowCounterClockwise, 'rotate-reverse')
export const RotateCw = createIcon('rotate-cw', PhosphorArrowClockwise, 'rotate')
export const Route = createIcon('route', PhosphorPath, 'flow')
export const Save = createIcon('save', PhosphorFloppyDisk, 'save')
export const ScanLine = createIcon('scan-line', PhosphorScan, 'search')
export const Scissors = createIcon('scissors', PhosphorScissors, 'press')
export const Search = createIcon('search', PhosphorMagnifyingGlass, 'search')
export const Send = createIcon('send', PhosphorPaperPlaneTilt, 'send')
export const Server = createIcon('server', PhosphorHardDrives, 'pulse')
export const Settings2 = createIcon('settings-2', PhosphorGearSix, 'gear')
export const ShieldAlert = createIcon('shield-alert', PhosphorShieldWarning, 'pulse')
export const ShieldCheck = createIcon('shield-check', PhosphorShieldCheck, 'shield')
export const ShieldQuestion = createIcon('shield-question', PhosphorSealQuestion, 'pulse')
export const SlidersHorizontal = createIcon('sliders-horizontal', PhosphorSlidersHorizontal, 'tilt')
export const Sparkles = createIcon('sparkles', PhosphorSparkle, 'sparkle')
export const Square = createIcon('square', PhosphorSquare, 'press')
export const SquarePen = createIcon('square-pen', PhosphorNotePencil, 'tilt')
export const Star = createIcon('star', PhosphorStar, 'pop')
export const Sun = createIcon('sun', PhosphorSun, 'rotate')
export const Table2 = createIcon('table-2', PhosphorTable, 'tilt')
export const Terminal = createIcon('terminal', PhosphorTerminalWindow, 'tilt')
export const ThumbsDown = createIcon('thumbs-down', PhosphorThumbsDown, 'nudge-down')
export const ThumbsUp = createIcon('thumbs-up', PhosphorThumbsUp, 'nudge-up')
export const Trash2 = createIcon('trash-2', PhosphorTrash, 'tilt')
export const Languages = createIcon('languages', PhosphorTranslate, 'flip')
export const TrendingUp = createIcon('trending-up', PhosphorTrendUp, 'nudge-ur')
export const Trophy = createIcon('trophy', PhosphorTrophy, 'pop')
export const Undo2 = createIcon('undo-2', PhosphorArrowUUpLeft, 'nudge-left')
export const Upload = createIcon('upload', PhosphorUploadSimple, 'nudge-up')
export const UserCheck = createIcon('user-check', PhosphorUserCheck, 'check')
export const Users = createIcon('users', PhosphorUsers, 'pop')
export const UsersRound = createIcon('users-round', PhosphorUsersThree, 'pop')
export const Volume2 = createIcon('volume-2', PhosphorSpeakerHigh, 'wave')
export const WandSparkles = createIcon('wand-sparkles', PhosphorMagicWand, 'sparkle')
export const Waves = createIcon('waves', PhosphorWaves, 'wave')
export const Workflow = createIcon('workflow', PhosphorFlowArrow, 'flow')
export const Wrench = createIcon('wrench', PhosphorWrench, 'gear')
export const X = createIcon('x', PhosphorX, 'close')
export const Zap = createIcon('zap', PhosphorLightning, 'sparkle')
