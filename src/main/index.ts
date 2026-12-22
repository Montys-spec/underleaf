import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net, protocol, session, shell, type MenuItemConstructorOptions } from 'electron'
import { promises as fs, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { MACTEX_URL } from '@shared/buildStatus'
import type { LspOptions, MenuCommand, ProjectInfo, ProjectSettings, RecentProject, SearchOptions, ThemePreference, TrustGrant } from '@shared/types'
import { CompileRunner, previewPdfPath } from './compiler'
import { gitCommit, gitDiff, gitDiscard, gitIgnorePattern, gitInit, gitPull, gitPush, gitStage, gitStatus, gitUnstage } from './git'
import { TexlabBridge } from './lsp'
import { atomicCopyFile, atomicWriteFile, Project } from './project'
import { projectOutline, projectPreambleContext, projectSymbols, replaceInProject, searchProject, wordCount } from './projectTools'
import { SpellService } from './spell'
import { forwardSearch, inverseSearch } from './synctex'
import { readTextFile } from './textFile'
import { gitCommands, TrustStore } from './trust'
import { getTemplate, listTemplates } from './templates'
import { findExecutable } from './tools'

// Register custom scheme for streaming compiled PDFs directly to pdf.js without cloning buffers over IPC.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'underleaf-pdf',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true }
  }
])

let win: BrowserWindow | null = null
let project: Project | null = null
let pendingOpen: string | null = initialProjectFromArgs()
let pdfVersion = 0
let closingConfirmed = false
let closeTimer: NodeJS.Timeout | undefined

const runner = new CompileRunner()
// Helper binaries ship in the app bundle; in development they live in resources/bin.
const bundledBin = app.isPackaged ? path.join(process.resourcesPath, 'bin') : path.join(app.getAppPath(), 'resources', 'bin')
// A texlab binary shipped inside the app bundle takes precedence over a Homebrew install.
const texlab = new TexlabBridge(bundledBin, path.join(app.getPath('userData'), 'no-latexmk'), (msg) => win?.webContents.send('lsp:message', msg))
const spell = new SpellService(bundledBin)
const trust = new TrustStore(path.join(app.getPath('userData'), 'trusted-projects.json'))

/** Commands the repository would run that the user has not allowed yet. */
async function untrustedGit(root: string): Promise<{ names: string[]; hash: string } | null> {
  const commands = await gitCommands(root)
  return commands && (await trust.get(root)).git !== commands.hash ? commands : null
}

const recentFile = (): string => path.join(app.getPath('userData'), 'recent-projects.json')

function resolveProjectRoot(candidate: string): string | null {
  const full = path.resolve(candidate)
  try {
    const st = statSync(full)
    if (st.isDirectory() && !full.endsWith('.app')) return full
    if (st.isFile() && /\.(tex|bib|sty|cls|ltx)$/i.test(full)) return path.dirname(full)
  } catch {
    // Not a readable path.
  }
  return null
}

function initialProjectFromArgs(): string | null {
  const candidates = [process.env.UNDERLEAF_OPEN, ...process.argv.slice(1)]
  for (const c of candidates) {
    if (!c || c.startsWith('-')) continue
    const root = resolveProjectRoot(c)
    if (root && root !== process.cwd()) return root
  }
  return process.env.UNDERLEAF_OPEN ? resolveProjectRoot(process.env.UNDERLEAF_OPEN) : null
}

async function readRecent(): Promise<RecentProject[]> {
  try {
    const list = JSON.parse(await fs.readFile(recentFile(), 'utf8')) as RecentProject[]
    return list.filter((p) => existsSync(p.root))
  } catch {
    return []
  }
}

async function addRecent(p: Project): Promise<void> {
  const list = (await readRecent()).filter((r) => r.root !== p.root)
  list.unshift({ root: p.root, name: p.name, openedAt: Date.now() })
  await fs.mkdir(path.dirname(recentFile()), { recursive: true })
  await atomicWriteFile(recentFile(), JSON.stringify(list.slice(0, 15), null, 2))
  app.addRecentDocument(p.root)
}

async function openProject(root: string): Promise<ProjectInfo> {
  // Load first: if the folder cannot be opened, the current project keeps working.
  const p = new Project(root)
  if (!existsSync(p.root)) throw new Error(`The folder "${p.root}" no longer exists.`)
  await p.load()
  if (p.settings.shellEscape && !(await trust.get(p.root)).shellEscape) p.settings.shellEscape = false
  await runner.stopAndWait()
  project?.close()
  builtFile = undefined
  pdfVersion++
  texlab.stop()
  project = p
  p.watch((e) => win?.webContents.send('fs:change', e))
  await addRecent(p)
  win?.setTitle(`${p.name} — Underleaf`)
  win?.setRepresentedFilename(p.root)
  return p.info()
}

/** The document the last compile built; the preview, SyncTeX and export use its PDF. */
let builtFile: string | undefined
/** Whether that PDF is from before the latest build, which failed. */
let pdfOutdated = false

function activeBuiltFile(p: Project): string {
  return builtFile ?? p.settings.mainFile
}

function pdfPath(p: Project): string {
  const file = activeBuiltFile(p)
  return previewPdfPath(p.buildDirFor(file), file)
}

function mainDirPath(p: Project): string {
  return path.dirname(p.resolve(activeBuiltFile(p)))
}

function requireProject(): Project {
  if (!project) throw new Error('No project is open')
  return project
}

function sendMenu(command: MenuCommand): void {
  win?.webContents.send('menu', command)
}

function uniqueDestPath(p: Project, targetDir: string, filename: string): string {
  const ext = path.extname(filename)
  const stem = path.basename(filename, ext)
  let candidate = p.resolve(path.posix.join(targetDir, filename))
  if (!existsSync(candidate)) return candidate
  for (let n = 2; n < 10_000; n++) {
    candidate = p.resolve(path.posix.join(targetDir, `${stem}-${n}${ext}`))
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`Too many files named "${filename}" in this folder.`)
}

/** A second shortcut for a command; macOS shows only one per menu item. */
function alias(accelerator: string, command: MenuCommand): MenuItemConstructorOptions {
  return { label: command, accelerator, visible: false, acceleratorWorksWhenHidden: true, click: () => sendMenu(command) }
}

function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'New Project…', accelerator: 'CmdOrCtrl+Shift+N', click: () => sendMenu('new-project') },
        { label: 'Open Project…', accelerator: 'CmdOrCtrl+O', click: () => sendMenu('open-project') },
        { role: 'recentDocuments', submenu: [{ role: 'clearRecentDocuments' }] },
        { type: 'separator' },
        { label: 'New File…', accelerator: 'CmdOrCtrl+N', click: () => sendMenu('new-file') },
        { label: 'Go to File or Section…', accelerator: 'CmdOrCtrl+P', click: () => sendMenu('quick-open') },
        { label: 'Save and Recompile', accelerator: 'CmdOrCtrl+S', click: () => sendMenu('save') },
        { label: 'Close', accelerator: 'CmdOrCtrl+W', click: () => sendMenu('close-tab') },
        { type: 'separator' },
        { label: 'Export PDF…', accelerator: 'CmdOrCtrl+Shift+E', click: () => sendMenu('export-pdf') },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => sendMenu('settings') },
        { label: 'Close Project', accelerator: 'CmdOrCtrl+Shift+W', click: () => sendMenu('close-project') }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'selectAll' },
        { type: 'separator' },
        // The editor, the PDF and dialogs handle ⌘F themselves; this one is for everywhere else.
        { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: () => sendMenu('find') },
        { label: 'Find in Project…', accelerator: 'CmdOrCtrl+Shift+F', click: () => sendMenu('search') }
      ]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Code Editor', accelerator: 'CmdOrCtrl+Alt+1', click: () => sendMenu('mode-code') },
        { label: 'Visual Editor', accelerator: 'CmdOrCtrl+Alt+2', click: () => sendMenu('mode-visual') },
        { label: 'Switch Between Code and Visual', accelerator: 'CmdOrCtrl+Shift+V', click: () => sendMenu('toggle-visual') },
        { type: 'separator' },
        { label: 'Show or Hide Sidebar', accelerator: 'Ctrl+Cmd+S', click: () => sendMenu('toggle-sidebar') },
        alias('CmdOrCtrl+\\', 'toggle-sidebar'),
        { label: 'Show or Hide Build Messages', accelerator: 'CmdOrCtrl+L', click: () => sendMenu('toggle-logs') },
        { label: 'Show or Hide Outline', accelerator: 'CmdOrCtrl+Shift+O', click: () => sendMenu('toggle-outline') },
        { label: 'Versions (Git)', accelerator: 'CmdOrCtrl+Shift+G', click: () => sendMenu('git') },
        { type: 'separator' },
        { label: 'Next Error', accelerator: 'F8', click: () => sendMenu('next-error') },
        { label: 'Previous Error', accelerator: 'Shift+F8', click: () => sendMenu('prev-error') },
        { type: 'separator' },
        { label: 'Show Position in PDF', accelerator: 'CmdOrCtrl+J', click: () => sendMenu('sync-to-pdf') },
        { label: 'Find in PDF', accelerator: 'CmdOrCtrl+Alt+F', click: () => sendMenu('pdf-search') },
        { type: 'separator' },
        { label: 'Zoom PDF In', accelerator: 'CmdOrCtrl+=', click: () => sendMenu('zoom-in') },
        { label: 'Zoom PDF Out', accelerator: 'CmdOrCtrl+-', click: () => sendMenu('zoom-out') },
        { label: 'Fit PDF to Width', accelerator: 'CmdOrCtrl+0', click: () => sendMenu('zoom-fit') },
        { type: 'separator' },
        ...(app.isPackaged ? [] : ([{ role: 'reload', accelerator: 'CmdOrCtrl+Alt+R' }, { role: 'toggleDevTools' }] as MenuItemConstructorOptions[])),
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Build',
      submenu: [
        { label: 'Recompile', accelerator: 'CmdOrCtrl+Enter', click: () => sendMenu('compile') },
        alias('CmdOrCtrl+R', 'compile'),
        { type: 'separator' },
        { label: 'Word Count', accelerator: 'CmdOrCtrl+Shift+C', click: () => sendMenu('word-count') }
      ]
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }]
    },
    {
      role: 'help',
      submenu: [
        { label: 'Keyboard Shortcuts', click: () => sendMenu('shortcuts') },
        { type: 'separator' },
        { label: 'Get MacTeX', click: () => void shell.openExternal(MACTEX_URL) },
        { label: 'Underleaf on GitHub', click: () => void shell.openExternal('https://github.com/Montys-spec/underleaf') }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function registerPdfProtocol(): void {
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range'
  }
  protocol.handle('underleaf-pdf', async (req) => {
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders })
    }
    if (!project) return new Response('No project open', { status: 404, headers: corsHeaders })
    const file = pdfPath(project)
    if (!existsSync(file)) return new Response('PDF not found', { status: 404, headers: corsHeaders })
    const res = await net.fetch(pathToFileURL(file).toString())
    const headers = new Headers(res.headers)
    headers.set('Content-Type', 'application/pdf')
    headers.set('Cache-Control', 'no-store')
    headers.set('Accept-Ranges', 'bytes')
    for (const [k, v] of Object.entries(corsHeaders)) headers.set(k, v)
    return new Response(res.body, { status: res.status, headers })
  })
}

function registerIpc(): void {
  ipcMain.handle('project:recent', () => readRecent())
  ipcMain.handle('project:initial', async () => {
    // Falls back to the open project, so reloading the window returns to it.
    const root = pendingOpen ?? project?.root
    pendingOpen = null
    return root && existsSync(root) ? openProject(root) : null
  })
  ipcMain.handle('project:open', (_e, root: string) => openProject(root))
  ipcMain.handle('project:openDialog', async () => {
    const res = await dialog.showOpenDialog(win!, {
      title: 'Open LaTeX Project',
      buttonLabel: 'Open Project',
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled || !res.filePaths[0] ? null : openProject(res.filePaths[0])
  })
  ipcMain.handle('project:templates', () => listTemplates())
  ipcMain.handle('project:newDialog', async (_e, templateId?: string) => {
    const res = await dialog.showSaveDialog(win!, {
      title: 'New LaTeX Project',
      buttonLabel: 'Create Project',
      nameFieldLabel: 'Project name:',
      defaultPath: path.join(app.getPath('documents'), 'Untitled Project')
    })
    if (res.canceled || !res.filePath) return null
    if (existsSync(res.filePath)) throw new Error(`"${path.basename(res.filePath)}" already exists.`)
    const template = getTemplate(templateId)
    for (const [rel, content] of Object.entries(template.files)) {
      const dest = path.join(res.filePath, rel)
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await atomicWriteFile(dest, content)
    }
    if (template.compiler) {
      await fs.mkdir(path.join(res.filePath, '.underleaf'), { recursive: true })
      await atomicWriteFile(
        path.join(res.filePath, '.underleaf', 'settings.json'),
        JSON.stringify({ mainFile: 'main.tex', compiler: template.compiler }, null, 2)
      )
    }
    return openProject(res.filePath)
  })
  ipcMain.handle('project:addTemplate', async (_e, templateId: string) => {
    const p = requireProject()
    if ((await p.info()).texFiles.length) throw new Error('This project already has LaTeX files.')
    const template = getTemplate(templateId)
    for (const [rel, content] of Object.entries(template.files)) {
      const dest = p.resolve(rel)
      if (existsSync(dest)) continue
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await atomicWriteFile(dest, content)
    }
    await p.saveSettings({ ...p.settings, mainFile: 'main.tex', ...(template.compiler && { compiler: template.compiler }) })
    return p.info()
  })
  ipcMain.handle('project:close', async () => {
    await runner.stopAndWait()
    texlab.stop()
    project?.close()
    project = null
    builtFile = undefined
    pdfVersion++
    win?.setTitle('Underleaf')
    win?.setRepresentedFilename('')
  })
  ipcMain.handle('project:refresh', () => requireProject().info())
  ipcMain.handle('project:saveSettings', async (_e, s: ProjectSettings) => {
    const p = requireProject()
    // Turning it on in the settings is the user's approval; a project file alone is not.
    if (s.shellEscape && !p.settings.shellEscape) await trust.grant(p.root, { shellEscape: true })
    return p.saveSettings(s)
  })
  ipcMain.handle('project:trust', (_e, grant: TrustGrant) => trust.grant(requireProject().root, grant))

  ipcMain.handle('fs:read', (_e, rel: string) => readTextFile(requireProject().resolve(rel)))
  ipcMain.handle('fs:readBinary', async (_e, rel: string) => new Uint8Array(await fs.readFile(requireProject().resolve(rel))))
  // `root` names the project the text was edited in, so a late save can never land in a
  // same-named file of a project that was opened in the meantime.
  ipcMain.handle('fs:write', async (_e, root: string, rel: string, content: string, base?: string) => {
    const p = requireProject()
    if (p.root !== root) throw new Error(`"${rel}" was not saved because its project is no longer open.`)
    return p.writeFileAtomic(rel, content, base)
  })
  ipcMain.handle('fs:createFile', async (_e, rel: string) => {
    const p = requireProject()
    const full = p.resolve(rel)
    if (existsSync(full)) throw new Error(`"${rel}" already exists.`)
    await fs.mkdir(path.dirname(full), { recursive: true })
    await atomicWriteFile(full, '')
  })
  ipcMain.handle('fs:createFolder', async (_e, rel: string) => {
    const full = requireProject().resolve(rel)
    if (existsSync(full)) throw new Error(`"${rel}" already exists.`)
    await fs.mkdir(full, { recursive: true })
  })
  ipcMain.handle('fs:rename', async (_e, from: string, to: string) => {
    const p = requireProject()
    const dest = p.resolve(to)
    // Changing only upper/lower case finds the file itself on a normal Mac disk.
    const sameFile = existsSync(dest) && statSync(dest).ino === statSync(p.resolve(from)).ino
    if (existsSync(dest) && !(sameFile && from.toLowerCase() === to.toLowerCase())) throw new Error(`"${to}" already exists.`)
    await fs.mkdir(path.dirname(dest), { recursive: true })
    await fs.rename(p.resolve(from), dest)
  })
  ipcMain.handle('fs:trash', (_e, rel: string) => shell.trashItem(requireProject().resolve(rel)))
  ipcMain.handle('fs:reveal', (_e, rel: string) => shell.showItemInFolder(requireProject().resolve(rel)))
  ipcMain.handle('fs:import', async (_e, targetDir: string, sources?: string[]) => {
    const p = requireProject()
    if (!sources) {
      const res = await dialog.showOpenDialog(win!, {
        title: 'Add Files',
        buttonLabel: 'Add to Project',
        properties: ['openFile', 'multiSelections']
      })
      if (res.canceled) return []
      sources = res.filePaths
    }
    const added: string[] = []
    for (const src of sources) {
      const srcResolved = path.resolve(src)
      const directDest = p.resolve(path.posix.join(targetDir, path.basename(src)))
      if (directDest === srcResolved) continue
      const dest = uniqueDestPath(p, targetDir, path.basename(src))
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.cp(srcResolved, dest, { recursive: true })
      added.push(p.relative(dest))
    }
    return added
  })

  ipcMain.handle('compile:run', async (_e, activeFile?: string, savePdf?: boolean) => {
    const p = requireProject()
    const res = await runner.compile(
      p,
      activeFile,
      savePdf,
      (stage) => win?.webContents.send('compile:stage', stage),
      async (script) => (await trust.get(p.root)).rc === script.hash
    )
    // The project may have been switched while this was running.
    if (res.status !== 'cancelled' && project === p) {
      if (res.hasPdf || builtFile !== res.mainFile) pdfVersion++
      builtFile = res.mainFile
      pdfOutdated = Boolean(res.pdfOutdated)
      texlab.updateAuxDir(p.buildDirFor(res.mainFile))
    }
    return res
  })
  ipcMain.handle('compile:hasLatex', () => findExecutable('latexmk') !== null)
  ipcMain.handle('compile:stop', () => runner.stopAndWait())
  ipcMain.handle('compile:clearCache', async () => {
    await runner.stopAndWait()
    await fs.rm(requireProject().buildDir, { recursive: true, force: true })
  })
  ipcMain.handle('compile:readPdf', async () => {
    try {
      return new Uint8Array(await fs.readFile(pdfPath(requireProject())))
    } catch {
      return null
    }
  })
  ipcMain.handle('compile:getPdfUrl', () => {
    const p = requireProject()
    return existsSync(pdfPath(p)) ? `underleaf-pdf://current/document.pdf?v=${pdfVersion}` : null
  })
  ipcMain.handle('compile:openPdf', async () => {
    const err = await shell.openPath(pdfPath(requireProject()))
    if (err) throw new Error(err)
  })
  ipcMain.handle('compile:exportPdf', async () => {
    const p = requireProject()
    const src = pdfPath(p)
    if (!existsSync(src)) throw new Error('There is no PDF yet. Compile the project first.')
    const res = await dialog.showSaveDialog(win!, {
      title: 'Export PDF',
      defaultPath: path.join(app.getPath('downloads'), `${p.name}.pdf`),
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    })
    if (res.canceled || !res.filePath) return null
    await fs.copyFile(src, res.filePath)
    return res.filePath
  })
  ipcMain.handle('compile:savePdfNow', async () => {
    const p = requireProject()
    const src = pdfPath(p)
    if (!existsSync(src)) throw new Error('There is no compiled PDF yet. Compile the project first.')
    const texRel = activeBuiltFile(p)
    const texAbs = p.resolve(texRel)
    const job = path.basename(texAbs, path.extname(texAbs))
    const destAbs = path.join(path.dirname(texAbs), `${job}.pdf`)
    const destRel = p.relative(destAbs)
    p.markOwnWrite(destRel)
    await atomicCopyFile(src, destAbs)
    p.markOwnWrite(destRel)
    return { path: destRel, outdated: pdfOutdated }
  })
  ipcMain.handle('synctex:forward', (_e, rel: string, line: number, column: number) => {
    const p = requireProject()
    return forwardSearch(pdfPath(p), p.resolve(rel), line, column, mainDirPath(p))
  })
  ipcMain.handle('synctex:inverse', async (_e, page: number, x: number, y: number) => {
    const p = requireProject()
    const hit = await inverseSearch(pdfPath(p), page, x, y, mainDirPath(p))
    if (!hit) return null
    const rel = p.relative(hit.file)
    return rel.startsWith('..') ? null : { ...hit, file: rel }
  })

  ipcMain.handle('tools:wordCount', () => wordCount(requireProject()))
  ipcMain.handle('tools:search', (_e, opts: SearchOptions, overrides?: Record<string, string>) => searchProject(requireProject(), opts, overrides))
  ipcMain.handle('tools:replaceAll', (_e, opts: SearchOptions, replacement: string) => replaceInProject(requireProject(), opts, replacement))
  ipcMain.handle('tools:symbols', () => projectSymbols(requireProject()))
  ipcMain.handle('tools:outline', () => projectOutline(requireProject()))
  ipcMain.handle('tools:preamble', () => projectPreambleContext(requireProject()))

  ipcMain.handle('git:status', async () => {
    const { root } = requireProject()
    const commands = await untrustedGit(root)
    if (commands) return { available: true, isRepo: true, changes: [], commits: [], hasRemote: false, ahead: 0, behind: 0, untrusted: commands }
    return gitStatus(root)
  })
  ipcMain.handle('git:init', () => gitInit(requireProject().root))
  /** Every other git action needs a repository whose own commands, if any, were allowed. */
  const handleGit = <A extends unknown[]>(channel: string, run: (p: Project, ...args: A) => Promise<unknown>) =>
    ipcMain.handle(channel, async (_e, ...args) => {
      const p = requireProject()
      if (await untrustedGit(p.root)) throw new Error('Allow this repository to run its own commands first.')
      return run(p, ...(args as A))
    })
  const inside = (p: Project, rel: string) => p.relative(p.resolve(rel))
  handleGit('git:commit', (p, message: string) => gitCommit(p.root, message))
  handleGit('git:diff', (p, rel: string) => gitDiff(p.root, inside(p, rel)))
  handleGit('git:stage', (p, rel: string) => gitStage(p.root, inside(p, rel)))
  handleGit('git:unstage', (p, rel: string) => gitUnstage(p.root, inside(p, rel)))
  handleGit('git:discard', (p, rel: string) => gitDiscard(p.root, inside(p, rel), (abs) => shell.trashItem(abs)))
  handleGit('git:ignorePattern', (p, pattern: string) => gitIgnorePattern(p.root, pattern))
  handleGit('git:push', (p) => gitPush(p.root))
  handleGit('git:pull', (p) => gitPull(p.root))

  ipcMain.handle('lsp:start', (_e, opts: LspOptions) => {
    const p = requireProject()
    return texlab.start(p.root, opts, p.buildDirFor(activeBuiltFile(p)))
  })
  ipcMain.handle('lsp:reconfigure', (_e, opts: LspOptions) => {
    const p = project
    texlab.reconfigure(opts, p ? p.buildDirFor(activeBuiltFile(p)) : undefined)
  })
  ipcMain.on('lsp:send', (_e, message: string) => texlab.send(message))

  ipcMain.handle('spell:check', (_e, words: string[], lang: string | null) => spell.check(words, lang))
  ipcMain.handle('spell:suggest', (_e, word: string, lang: string | null) => spell.suggest(word, lang))
  ipcMain.handle('spell:learn', (_e, word: string) => spell.learn(word))
  ipcMain.handle('spell:detect', (_e, text: string) => spell.detect(text))
  ipcMain.handle('spell:languages', () => (spell.available ? spell.languages() : []))
  ipcMain.on('app:theme', (_e, theme: ThemePreference) => {
    nativeTheme.themeSource = theme
    win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#161b22' : '#ffffff')
  })
  // The page is alive and handling the close (perhaps asking about unsaved work), so don't force it.
  ipcMain.on('app:hold-close', () => {
    if (closeTimer) clearTimeout(closeTimer)
    closeTimer = undefined
  })
  ipcMain.on('app:close-window', () => win?.close())
  ipcMain.on('app:confirm-close', () => {
    if (closeTimer) clearTimeout(closeTimer)
    closeTimer = undefined
    closingConfirmed = true
    win?.close()
  })
}

function createWindow(): void {
  closingConfirmed = false
  win = new BrowserWindow({
    width: 1500,
    height: 920,
    minWidth: 900,
    minHeight: 560,
    title: 'Underleaf',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Underleaf checks spelling itself (LaTeX-aware); Chromium's checker would flag every command.
      spellcheck: false
    }
  })
  win.once('ready-to-show', () => win?.show())
  // Flush unsaved buffers in the renderer before closing the window (without breaking Cmd+R reload).
  win.on('close', (e) => {
    if (closingConfirmed || !win || win.webContents.isDestroyed()) return
    e.preventDefault()
    win.webContents.send('app:before-close')
    if (closeTimer) clearTimeout(closeTimer)
    closeTimer = setTimeout(() => {
      closingConfirmed = true
      win?.close()
    }, 3000)
  })
  // If the page crashes, bring it back with the same project instead of leaving a blank window.
  win.webContents.on('render-process-gone', (_e, details) => {
    if (details.reason === 'clean-exit' || !win || win.isDestroyed()) return
    console.error('[renderer]', details.reason)
    win.webContents.reload()
  })
  win.on('closed', () => {
    if (closeTimer) clearTimeout(closeTimer)
    closeTimer = undefined
    win = null
  })
  // Links in the document or logs open in the default browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(?:https?|mailto):/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(path.join(__dirname, '../renderer/index.html'))

  scheduleDebugCapture()
}

/**
 * Developer aid: UNDERLEAF_CAPTURE=out.png saves a screenshot of the window and quits.
 * UNDERLEAF_CAPTURE_JS runs a script in the page first, to drive the UI in smoke tests.
 */
function scheduleDebugCapture(): void {
  const out = process.env.UNDERLEAF_CAPTURE
  if (!out || !win) return
  const delay = Number(process.env.UNDERLEAF_CAPTURE_DELAY ?? 6000)
  win.webContents.on('console-message', (e) => {
    if (e.level === 'warning' || e.level === 'error') console.log(`[renderer ${e.level}]`, e.message)
  })
  win.webContents.once('did-finish-load', () => {
    setTimeout(async () => {
      const script = process.env.UNDERLEAF_CAPTURE_JS
      if (script) {
        const res = await win!.webContents.executeJavaScript(script).catch((e) => `script error: ${e}`)
        console.log('[capture-js]', JSON.stringify(res))
        await new Promise((r) => setTimeout(r, 1500))
      }
      const img = await win!.webContents.capturePage()
      await fs.writeFile(out, img.toPNG())
      closingConfirmed = true
      app.quit()
    }, delay)
  })
}

app.on('open-file', (e, file) => {
  // Folders or .tex files dropped on the Dock icon or opened via `open -a Underleaf <path>`.
  e.preventDefault()
  const root = resolveProjectRoot(file)
  if (!root) return
  pendingOpen = root
  if (!app.isReady()) return
  if (!win || win.isDestroyed()) createWindow()
  // The window saves its open files first, then asks for the pending project.
  else if (!win.webContents.isLoading()) sendMenu('open-pending')
})

app.whenReady().then(() => {
  app.setName('Underleaf')
  // The page needs nothing beyond copy and paste (no location, camera, notifications…).
  const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write'])
  session.defaultSession.setPermissionRequestHandler((_w, permission, done) => done(allowed.has(permission)))
  session.defaultSession.setPermissionCheckHandler((_w, permission) => allowed.has(permission))
  registerPdfProtocol()
  buildMenu()
  registerIpc()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  runner.stop()
  texlab.stop()
  spell.stop()
  project?.close()
  app.quit()
})
