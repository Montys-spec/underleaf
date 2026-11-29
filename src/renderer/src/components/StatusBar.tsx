import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { countProseWords } from '@shared/spellScan'
import type { CompileResult, Compiler, LspStatus, ResolvedCompiler } from '@shared/types'
import { LATEX_EXT, type EditorManager } from '../editor/manager'
import { usePrefs } from '../prefs'
import { CheckIcon } from './icons'

interface Props {
  manager: EditorManager
  compiler: Compiler
  draftMode: boolean
  shellEscape: boolean
  lspStatus: LspStatus
  spellLang: string | null | undefined
  compiling: boolean
  compileStage: string | null
  result: CompileResult | null
  onOpenWordCount: () => void
  onOpenSettings: () => void
  onToggleLogs: () => void
  onSetSpellLanguage: (lang: string) => void
}

const RESOLVED_LABEL: Record<ResolvedCompiler, string> = {
  pdflatex: 'pdfLaTeX',
  xelatex: 'XeLaTeX',
  lualatex: 'LuaLaTeX'
}

const QUICK_LANGS: { code: string; label: string }[] = [
  { code: 'auto', label: 'Auto (detect)' },
  { code: 'en', label: 'English (US)' },
  { code: 'en_GB', label: 'English (UK)' },
  { code: 'de', label: 'Deutsch' }
]

const displayNames = new Intl.DisplayNames(['en'], { type: 'language' })
function langLabel(code: string): string {
  const preset = QUICK_LANGS.find((q) => q.code === code)
  if (preset) return preset.label
  try {
    return displayNames.of(code.replace('_', '-')) ?? code
  } catch {
    return code
  }
}

export const StatusBar = memo(function StatusBar({
  manager,
  compiler,
  draftMode,
  shellEscape,
  lspStatus,
  spellLang,
  compiling,
  compileStage,
  result,
  onOpenWordCount,
  onOpenSettings,
  onToggleLogs,
  onSetSpellLanguage
}: Props) {
  const prefs = usePrefs()
  const cursor = useSyncExternalStore(manager.subscribeCursor, manager.getCursorSnapshot)
  const [words, setWords] = useState<{ file: number; selection: number | null }>({ file: 0, selection: null })
  const [spellMenuOpen, setSpellMenuOpen] = useState(false)
  const [installedLangs, setInstalledLangs] = useState<string[]>([])
  const spellMenuRef = useRef<HTMLDivElement>(null)

  const isTex = !!cursor.path && LATEX_EXT.test(cursor.path)

  useEffect(() => {
    if (!cursor.path || !isTex) {
      setWords({ file: 0, selection: null })
      return
    }
    const timer = window.setTimeout(() => {
      const selText = manager.selectedText()
      const fileText = manager.content(cursor.path!) ?? ''
      setWords({
        file: countProseWords(fileText),
        selection: selText ? countProseWords(selText) : null
      })
    }, 280)
    return () => window.clearTimeout(timer)
  }, [manager, cursor.path, cursor.docVersion, cursor.selectionFrom, cursor.selectionTo, isTex])

  useEffect(() => {
    if (!spellMenuOpen) return
    if (!installedLangs.length) {
      window.underleaf
        .spellLanguages()
        .then((ls) => setInstalledLangs([...ls].sort((a, b) => langLabel(a).localeCompare(langLabel(b)))), () => {})
    }
    const close = (e: MouseEvent) => {
      if (!spellMenuRef.current?.contains(e.target as Node)) setSpellMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSpellMenuOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [spellMenuOpen, installedLangs.length])

  const errors = result?.entries.filter((e) => e.level === 'error').length ?? 0
  const warnings = result?.entries.filter((e) => e.level === 'warning').length ?? 0

  const engineDisplay =
    compiler === 'auto'
      ? result?.compiler
        ? `Auto · ${RESOLVED_LABEL[result.compiler]}`
        : 'Auto'
      : RESOLVED_LABEL[result?.compiler ?? compiler]

  const extraLangs = installedLangs.filter((code) => !QUICK_LANGS.some((q) => q.code === code))

  return (
    <footer className="status-bar">
      <div className="status-group">
        {cursor.path && (
          <span className="status-item" title="Cursor position">
            Ln {cursor.line}, Col {cursor.col}
          </span>
        )}
        {isTex && (
          <button className="status-item status-btn" onClick={onOpenWordCount} title="Click for full project word count (texcount)">
            {words.selection !== null
              ? `${words.selection.toLocaleString()} / ${words.file.toLocaleString()} words`
              : `${words.file.toLocaleString()} words`}
          </button>
        )}
      </div>

      <div className="status-group">
        {prefs.spellCheck && isTex && (
          <div className="status-popover-anchor" ref={spellMenuRef}>
            <button
              className="status-item status-btn"
              onClick={() => setSpellMenuOpen((v) => !v)}
              title="Click to switch spelling language"
            >
              Spell: {prefs.spellLanguage === 'auto' ? (spellLang ?? 'auto') : prefs.spellLanguage}
            </button>
            {spellMenuOpen && (
              <div className="status-popover">
                <div className="menu-label">Spelling language</div>
                {QUICK_LANGS.map((q) => (
                  <button
                    key={q.code}
                    className="menu-item"
                    onClick={() => {
                      setSpellMenuOpen(false)
                      onSetSpellLanguage(q.code)
                    }}
                  >
                    <span className="menu-check">{prefs.spellLanguage === q.code && <CheckIcon size={13} />}</span>
                    {q.label}
                  </button>
                ))}
                {extraLangs.length > 0 && <div className="menu-sep" />}
                {extraLangs.map((code) => (
                  <button
                    key={code}
                    className="menu-item"
                    onClick={() => {
                      setSpellMenuOpen(false)
                      onSetSpellLanguage(code)
                    }}
                  >
                    <span className="menu-check">{prefs.spellLanguage === code && <CheckIcon size={13} />}</span>
                    {langLabel(code)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button className="status-item status-btn" onClick={onOpenSettings} title={lspStatus.available ? `texlab ${lspStatus.version ?? ''}` : lspStatus.error}>
          <span className={`status-dot ${lspStatus.available ? 'ok' : 'off'}`} />
          texlab
        </button>
        <button className="status-item status-btn" onClick={onOpenSettings} title="Build settings">
          {engineDisplay}
          {draftMode && <span className="status-pill">Draft</span>}
          {shellEscape && <span className="status-pill warn">shell-escape</span>}
        </button>
        <button className="status-item status-btn" onClick={onToggleLogs} title="Toggle build logs (⌘L)">
          {compiling ? (
            compileStage ?? 'Compiling…'
          ) : result ? (
            result.status === 'cancelled' ? (
              'Stopped'
            ) : (
              <>
                {errors > 0 ? <span className="status-err">{errors} err</span> : warnings > 0 ? <span className="status-warn">{warnings} warn</span> : 'OK'}
                {' · '}
                {(result.durationMs / 1000).toFixed(1)}s
              </>
            )
          ) : (
            'Idle'
          )}
        </button>
      </div>
    </footer>
  )
})
