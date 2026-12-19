import type { AppIconProps } from '../system/icons'
import {
  Activity,
  AudioLines,
  Bot,
  Boxes,
  Braces,
  ClipboardCheck,
  Database,
  Film,
  Gauge,
  GitBranch,
  Globe,
  Image,
  LayoutDashboard,
  MessageSquare,
  Radio,
  ScanLine,
  Settings2,
  ShieldCheck,
} from '../system/icons'

export const STUDIO_ICONS = {
  overview: LayoutDashboard,
  models: Boxes,
  chat: MessageSquare,
  router: GitBranch,
  review: ClipboardCheck,
  guard: ShieldCheck,
  research: Globe,
  vision: ScanLine,
  retrieval: Database,
  structured: Braces,
  image: Image,
  video: Film,
  voice: AudioLines,
  agents: Bot,
  channels: Radio,
  monitor: Activity,
  benchmarks: Gauge,
  settings: Settings2,
} as const

export type StudioPage = keyof typeof STUDIO_ICONS

export function StudioIcon({ page, ...props }: { page: string } & AppIconProps) {
  const Glyph = STUDIO_ICONS[page as StudioPage] ?? LayoutDashboard
  return <Glyph {...props} />
}
