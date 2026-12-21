import type { ComponentProps } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowDown,
  ArrowUp,
  Bot,
  Boxes,
  Brain,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CircleX,
  Circle,
  CircleDot,
  Clock,
  Check,
  ChevronsDown,
  ChevronsUp,
  Code2,
  Columns2,
  Command,
  Copy,
  CornerUpRight,
  Ellipsis,
  ExternalLink,
  Eye,
  File,
  FileDiff,
  FileText,
  Files,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Hammer,
  Hash,
  History,
  ImageIcon,
  Import,
  Info,
  Keyboard,
  LayoutDashboard,
  ListPlus,
  ListTree,
  MessageCircle,
  MessagesSquare,
  MessageSquareDashed,
  Maximize2,
  Minimize2,
  Palette,
  Play,
  PanelLeftClose,
  PanelLeftOpen,
  Paperclip,
  Pin,
  PinOff,
  Quote,
  RefreshCw,
  RotateCw,
  Rows3,
  SlidersHorizontal,
  Sparkles,
  Plus,
  Search,
  Settings,
  Smartphone,
  Square,
  Star,
  Pencil,
  SquarePen,
  SquareTerminal,
  Trash2,
  TriangleAlert,
  Undo2,
  UserRound,
  WifiOff,
  Wrench,
  WrapText,
  X,
} from "lucide-react";
import { cn } from "../lib/cn.ts";

/** T3 and OpenCode both draw the stop square filled; lucide's own square is hollow. */
function StopGlyph(props: ComponentProps<typeof Square>) {
  return <Square {...props} fill="currentColor" />;
}

const ICONS = {
  add: Plus,
  "add-project": FolderPlus,
  agent: Bot,
  appearance: Palette,
  attach: Paperclip,
  chat: MessagesSquare,
  comment: MessageCircle,
  back: ArrowLeft,
  defaults: SlidersHorizontal,
  devices: Smartphone,
  diagnostics: Wrench,
  down: ArrowDown,
  up: ArrowUp,
  board: LayoutDashboard,
  branch: GitBranch,
  close: X,
  collapse: ChevronDown,
  config: CircleAlert,
  connection: WifiOff,
  copy: Copy,
  expand: ChevronRight,
  image: ImageIcon,
  next: ChevronRight,
  previous: ChevronLeft,
  // The chat transcript's activity glyphs: T3 gives its work rows one per action (`presentation.ts`,
  // `toolGroupActionLabel`): eye for a read, square-pen for an edit, terminal for a command,
  // search for code search, wrench for anything else, hammer for a mixed group, brain for thinking.
  clock: Clock,
  code: Code2,
  pencil: Pencil,
  edit: SquarePen,
  external: ExternalLink,
  file: File,
  files: Files,
  diff: FileDiff,
  find: Search,
  folder: Folder,
  globe: Globe,
  hammer: Hammer,
  hash: Hash,
  import: Import,
  info: Info,
  keyboard: Keyboard,
  models: Boxes,
  more: Ellipsis,
  maximize: Maximize2,
  minimize: Minimize2,
  "no-project": MessageSquareDashed,
  naming: Sparkles,
  palette: Command,
  pin: Pin,
  // A queued message: its glyph in the composer's primary action and its row's action.
  queue: ListPlus,
  quote: Quote,
  read: Eye,
  refresh: RefreshCw,
  rotate: RotateCw,
  remembered: History,
  // Enter's action while a turn runs: steer the turn that is working.
  steer: CornerUpRight,
  thinking: Brain,
  unpin: PinOff,
  profiles: UserRound,
  project: Folder,
  remove: Trash2,
  reset: Undo2,
  retry: RefreshCw,
  restart: Play,
  unresolved: CircleDashed,
  settle: Archive,
  settings: Settings,
  skill: Sparkles,
  source: FileText,
  "hide-sidebar": PanelLeftClose,
  "show-sidebar": PanelLeftOpen,
  grouping: SlidersHorizontal,
  "expand-all": ChevronsDown,
  "collapse-all": ChevronsUp,
  stack: Rows3,
  split: Columns2,
  tree: ListTree,
  star: Star,
  starred: (props: ComponentProps<typeof Star>) => <Star {...props} fill="currentColor" />,
  stop: StopGlyph,
  task: SquarePen,
  terminal: SquareTerminal,
  unsettle: ArchiveRestore,
  warn: TriangleAlert,
  wrap: WrapText,
  "status-blocked": TriangleAlert,
  "status-error": CircleX,
  "status-working": CircleDot,
  "status-done": Check,
  "status-idle": Circle,
};

export type IconName = keyof typeof ICONS;

/** `row` is the 12 px glyph of sidebar rows, `chrome` the 14 px one of tabs and the task header. */
export type IconSize = "default" | "row" | "chrome" | "inline";

const SIZES: Readonly<Record<IconSize, string>> = {
  default: "size-4",
  row: "size-3",
  chrome: "size-3.5",
  inline: "size-[1em]",
};

/** One lucide glyph at the kit's size step, always hidden from the accessible name. */
export function Icon({
  name,
  size = "default",
  spin = false,
  className,
}: {
  name: IconName;
  size?: IconSize;
  /** A running-work indicator; the kit stylesheet owns the loop and its reduce override. */
  spin?: boolean | undefined;
  className?: string;
}) {
  const Glyph = ICONS[name];
  return (
    <Glyph
      aria-hidden
      className={cn("shrink-0", SIZES[size], spin && "visual-icon-spin", className)}
    />
  );
}

/**
 * The one disclosure chevron: it points right when the row is closed and turns a quarter turn
 * when it opens, over the kit's control motion token, and does not move under reduced motion. T3
 * rotates a single chevron the same way (`MessagesTimeline.tsx`) rather than swapping two
 * glyphs, so the two states share one shape.
 */
export function DisclosureIcon({ open, size = "chrome" }: { open: boolean; size?: IconSize }) {
  return (
    <Icon
      name="expand"
      size={size}
      className={cn(
        "transition-transform duration-(--motion-control) ease-enter motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}
