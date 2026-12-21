import {
  Play, FileText, Sparkles, Bot, BookOpen, Brain, Wrench, Globe, Code2, GitFork, GitBranch,
  Repeat, ShieldCheck, UserCheck, Flag, Workflow, Plus, Trash2, Copy, Undo2, Redo2, Maximize2,
  Minus, Search, History, WandSparkles, X, Check, AlertCircle, Loader2, ArrowRight, Settings2,
  RefreshCw, Layers, ChevronDown, ChevronRight, GripVertical, CircleStop, Send, Save, SquarePen,
  Cpu, Database, Clock, PanelLeft, PanelRight, MoreHorizontal, ListTree, Route, ShieldAlert, FileCode2,
  Activity, CircleDot, Gauge, Eye, EyeOff,
} from '../system/icons'

export const WORKFLOW_ICONS = {
  play: Play, text: FileText, sparkles: Sparkles, bot: Bot, book: BookOpen, brain: Brain,
  wrench: Wrench, globe: Globe, code: Code2, gitFork: GitFork, branch: GitBranch, split: Route,
  repeat: Repeat, shield: ShieldCheck, userCheck: UserCheck, flag: Flag, workflow: Workflow,
  plus: Plus, trash: Trash2, copy: Copy, undo: Undo2, redo: Redo2, fit: Maximize2, minus: Minus,
  search: Search, history: History, magic: WandSparkles, x: X, check: Check, alert: AlertCircle,
  loader: Loader2, arrow: ArrowRight, settings: Settings2, refresh: RefreshCw, layers: Layers,
  chevronDown: ChevronDown, chevronRight: ChevronRight, grip: GripVertical, stop: CircleStop,
  send: Send, save: Save, edit: SquarePen, cpu: Cpu, database: Database, clock: Clock,
  panelLeft: PanelLeft, panelRight: PanelRight, more: MoreHorizontal, tree: ListTree,
  shieldAlert: ShieldAlert, fileCode: FileCode2,
  activity: Activity, dot: CircleDot, gauge: Gauge, eye: Eye, eyeOff: EyeOff,
} as const

export type WorkflowIconName = keyof typeof WORKFLOW_ICONS

export function WfIcon({ name, size = 16, className, strokeWidth = 1.8 }: { name: string; size?: number; className?: string; strokeWidth?: number }) {
  const Icon = (WORKFLOW_ICONS as Record<string, typeof Play>)[name] ?? Sparkles
  return <Icon size={size} weight={size >= 16 ? 'duotone' : 'regular'} className={className} strokeWidth={strokeWidth} aria-hidden="true" />
}
