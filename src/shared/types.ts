export type ResolvedCompiler = 'pdflatex' | 'xelatex' | 'lualatex'
export type Compiler = 'auto' | ResolvedCompiler

export type CompileTargetMode = 'auto' | 'main'

export interface ProjectSettings {
  /** Path of the root document, relative to the project root. */
  mainFile: string
  compiler: Compiler
  /** 'auto' compiles standalone open files; 'main' always compiles mainFile. */
  compileTargetMode?: CompileTargetMode
  /** Pass -shell-escape to LaTeX (needed for minted, svg, etc.). */
  shellEscape?: boolean
  /** Fast single-pass compile (skips bibliography and extra cross-ref passes). */
  draftMode?: boolean
}

export interface CompileStageEvent {
  stage: string
  detail?: string
}

export interface ProjectOutlineItem {
  /** 0 = part, 1 = chapter, 2 = section, ... 6 = subparagraph. */
  level: number
  title: string
  line: number
  /** Project-relative file path. */
  file: string
}

export interface ProjectPreambleContext {
  macros: Record<string, string>
  graphicsPaths: string[]
  language: string | null
  needsUnicodeEngine: boolean
  files: string[]
}

export interface FileNode {
  name: string
  /** Path relative to the project root, always using `/`. */
  path: string
  type: 'file' | 'dir'
  children?: FileNode[]
}

export interface ProjectInfo {
  root: string
  name: string
  settings: ProjectSettings
  tree: FileNode[]
  texFiles: string[]
}

export interface RecentProject {
  root: string
  name: string
  openedAt: number
}

export type LogLevel = 'error' | 'warning' | 'typesetting'

export interface LogEntry {
  level: LogLevel
  message: string
  /** Project-relative file path, when the entry can be tied to a file. */
  file?: string
  line?: number
  /** Extra context lines from the log, e.g. the `l.12 ...` excerpt. */
  context?: string
  /** One plain sentence on what the message means and what to do about it. */
  hint?: string
}

/** A latexmk configuration file that belongs to the project; it is a program latexmk runs. */
export interface BuildScript {
  file: string
  /** Identifies the exact content, so a changed file has to be allowed again. */
  hash: string
}

/** What the user allows for the open project. Hashes name the exact content that was shown. */
export interface TrustGrant {
  rc?: string
  git?: string
  shellEscape?: boolean
}

export interface CompileResult {
  status: 'success' | 'failure' | 'cancelled'
  /** True when this run made a PDF (it may still contain errors). */
  hasPdf: boolean
  /** True when this run made none, but the PDF of an earlier build can still be shown. */
  pdfOutdated?: boolean
  /** True when no LaTeX installation was found. */
  missingTex?: boolean
  /** Project files the build read, relative to the project root. */
  inputs?: string[]
  pdfPath?: string
  entries: LogEntry[]
  rawLog: string
  /** Output of latexmk itself (stdout + stderr). */
  output: string
  durationMs: number
  /** The document that was built: the open file when it is a complete document, else the main file. */
  mainFile: string
  /** The engine used, after `% !TEX program` and package checks. */
  compiler: ResolvedCompiler
  /** Where the PDF was copied next to its source, relative to the project root. */
  savedPdf?: string
  /** The project's own build script, when it was skipped because it has not been allowed yet. */
  blockedScript?: BuildScript
}

export interface SyncTexBox {
  page: number
  /** Box position and size in PDF points, origin at the page's top-left; v is the baseline. */
  h: number
  v: number
  W: number
  H: number
}

export interface SyncTexSource {
  /** Project-relative path. */
  file: string
  line: number
  column?: number
}

export interface WordCount {
  words: number
  headers: number
  captions: number
  mathInline: number
  mathDisplay: number
  files: { file: string; words: number }[]
}

export interface SearchOptions {
  query: string
  regex: boolean
  caseSensitive: boolean
  wholeWord: boolean
}

export interface SearchMatch {
  line: number
  /** 0-based column of the match within the line. */
  column: number
  length: number
  /** The (possibly trimmed) line text, and where it starts within the original line. */
  preview: string
  previewOffset: number
}

export interface SearchFileResult {
  file: string
  matches: SearchMatch[]
}

export interface GitChange {
  path: string
  /** The previous name, for a staged rename. */
  from?: string
  /** Two-letter porcelain status, e.g. ' M', '??', 'A '. */
  status: string
}

export interface GitCommit {
  hash: string
  subject: string
  author: string
  date: number
}

export interface GitStatus {
  available: boolean
  isRepo: boolean
  branch?: string
  changes: GitChange[]
  commits: GitCommit[]
  hasRemote: boolean
  ahead: number
  behind: number
  /** Set when the repository brings commands of its own that have not been allowed yet; nothing else is filled in then. */
  untrusted?: { names: string[]; hash: string }
}

export interface LabelSymbol {
  name: string
  file: string
  line: number
}

export interface CitationSymbol {
  key: string
  type: string
  title?: string
  author?: string
  year?: string
}

export interface ProjectSymbols {
  labels: LabelSymbol[]
  citations: CitationSymbol[]
  files: string[]
}

export interface TemplateInfo {
  id: string
  name: string
  description: string
}

export interface LspStatus {
  available: boolean
  version?: string
  error?: string
}

/** Notification sent to the page when texlab stops unexpectedly. */
export const SERVER_EXIT = 'underleaf/serverExit'

export interface LspOptions {
  /** Run chktex style checks when files are opened and saved. */
  chktex: boolean
}

export type ThemePreference = 'system' | 'light' | 'dark'

export type FsChangeEvent = { kind: 'tree'; paths: string[] } | { kind: 'file'; path: string }

export interface UnderleafApi {
  getRecentProjects(): Promise<RecentProject[]>
  openProjectDialog(): Promise<ProjectInfo | null>
  newProjectDialog(templateId?: string): Promise<ProjectInfo | null>
  listTemplates(): Promise<TemplateInfo[]>
  openProject(root: string): Promise<ProjectInfo>
  getInitialProject(): Promise<ProjectInfo | null>
  closeProject(): Promise<void>
  refreshProject(): Promise<ProjectInfo>
  /** Adds a template's files to the open project, which must not have any LaTeX files yet. */
  addTemplate(templateId: string): Promise<ProjectInfo>

  readFile(path: string): Promise<string>
  readBinary(path: string): Promise<Uint8Array>
  /**
   * Saves a file of the project at `root`; refused when another project is open by now.
   * `base` is the text the edits started from: if the file on disk differs, nothing is written.
   */
  writeFile(root: string, path: string, content: string, base?: string): Promise<'saved' | 'conflict'>
  createFile(path: string): Promise<void>
  createFolder(path: string): Promise<void>
  renamePath(from: string, to: string): Promise<void>
  trashPath(path: string): Promise<void>
  /** Copies files into the project; shows a file picker when no sources are given. */
  importFiles(targetDir: string, sources?: string[]): Promise<string[]>
  getPathForFile(file: File): string
  revealInFinder(path: string): Promise<void>

  saveSettings(settings: ProjectSettings): Promise<ProjectSettings>
  /** Allows the open project to run its own build script or git commands. */
  trustProject(grant: TrustGrant): Promise<void>
  /** Whether the LaTeX tools needed to make PDFs are installed. */
  hasLatex(): Promise<boolean>
  /** Builds `activeFile` if it is a complete document (or names its root), else the main file. */
  compile(activeFile?: string, savePdf?: boolean): Promise<CompileResult>
  stopCompile(): Promise<void>
  /** Deletes the build folder so the next compile starts from scratch. */
  clearCache(): Promise<void>
  readPdf(): Promise<Uint8Array | null>
  /** Returns a privileged streaming URL (`underleaf-pdf://...`) for the compiled PDF, or null. */
  getPdfUrl(): Promise<string | null>
  openPdfExternally(): Promise<void>
  exportPdf(): Promise<string | null>
  /** Atomically copies the compiled PDF next to its `.tex` source file on demand. */
  savePdfNow(): Promise<{ path: string; outdated: boolean }>
  syncForward(file: string, line: number, column: number): Promise<SyncTexBox[]>
  syncInverse(page: number, x: number, y: number): Promise<SyncTexSource | null>
  onCompileStage(cb: (stage: CompileStageEvent) => void): () => void

  wordCount(): Promise<WordCount>
  search(opts: SearchOptions, overrides?: Record<string, string>): Promise<SearchFileResult[]>
  replaceAll(opts: SearchOptions, replacement: string): Promise<{ files: string[]; replacements: number }>
  getSymbols(): Promise<ProjectSymbols>
  getProjectOutline(): Promise<ProjectOutlineItem[]>
  getPreambleContext(): Promise<ProjectPreambleContext>

  gitStatus(): Promise<GitStatus>
  gitInit(): Promise<void>
  gitCommit(message: string): Promise<void>
  gitDiff(path: string): Promise<string>
  gitStage(path: string): Promise<void>
  gitUnstage(path: string): Promise<void>
  gitDiscard(path: string): Promise<void>
  gitIgnorePattern(pattern: string): Promise<void>
  gitPush(): Promise<string>
  gitPull(): Promise<string>

  lspStart(opts: LspOptions): Promise<LspStatus>
  lspReconfigure(opts: LspOptions): Promise<void>
  lspSend(message: string): void
  onLspMessage(cb: (message: string) => void): () => void

  /** Spelling through macOS's spell checker; `lang` null means the system's default language. */
  spellCheck(words: string[], lang: string | null): Promise<string[]>
  spellSuggest(word: string, lang: string | null): Promise<string[]>
  spellLearn(word: string): Promise<void>
  spellDetect(text: string): Promise<string | null>
  spellLanguages(): Promise<string[]>
  setTheme(theme: ThemePreference): void

  onFsChange(cb: (e: FsChangeEvent) => void): () => void
  onMenu(cb: (command: MenuCommand) => void): () => void
  onCloseRequest(cb: () => void): () => void
  /** Tells the app the page is handling the close, so it is not forced after a timeout. */
  holdClose(): void
  confirmClose(): void
  /** Asks the window to close; open files are saved first. */
  closeWindow(): void
}

export type MenuCommand =
  | 'compile'
  | 'save'
  | 'open-project'
  | 'new-project'
  | 'close-project'
  | 'close-tab'
  | 'new-file'
  | 'settings'
  | 'toggle-logs'
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-fit'
  | 'open-pending'
  | 'word-count'
  | 'search'
  | 'export-pdf'
  | 'sync-to-pdf'
  | 'toggle-outline'
  | 'toggle-sidebar'
  | 'toggle-visual'
  | 'quick-open'
  | 'next-error'
  | 'prev-error'
  | 'pdf-search'
  | 'git'
  | 'find'
  | 'mode-code'
  | 'mode-visual'
  | 'shortcuts'
