import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { buildSummary } from '@shared/buildStatus'
import { countProseWords } from '@shared/spellScan'
import type { CompileResult, Compiler, LspStatus, ResolvedCompiler } from '@shared/types'
import { LATEX_EXT, type EditorManager } from '../editor/manager'
import { usePrefs } from '../prefs'
import { languageName, namedLanguages } from './Dialogs'
import { usePopover } from './focus'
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
  { code: 'auto', label: 'Detect automatically' },
  { code: 'en', label: 'English (US)' },
  { code: 'en_GB', label: 'English (UK)' },
  { code: 'de', label: 'Deutsch' }
]

const SUMMARY_CLASS: Partial<Record<ReturnType<typeof buildSummary>['kind'], string>> = {
  errors: 'status-err',
  failed: 'status-err',
  'no-tex': 'status-err',
  warnings: 'status-warn'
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
  usePopover(spellMenuOpen, spellMenuRef, () => setSpellMenuOpen(false))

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
        .then((ls) => setInstalledLangs(namedLanguages(ls)), () => {})
    }
  }, [spellMenuOpen, installedLangs.length])

  const summary = result && buildSummary(result)
  const spellCode = prefs.spellLanguage === 'auto' ? spellLang : prefs.spellLanguage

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
          <span className="status-item" title="Where the cursor is">
            Line {cursor.line}, column {cursor.col}
          </span>
        )}
        {isTex && (
          <button className="status-item status-btn" onClick={onOpenWordCount} title="Words in this file. Click to count the whole document (⇧⌘C)">
            {words.selection !== null
              ? `${words.selection.toLocaleString()} of ${words.file.toLocaleString()} words`
              : `${words.file.toLocaleString()} ${words.file === 1 ? 'word' : 'words'}`}
          </button>
        )}
      </div>

      <div className="status-group">
        {prefs.spellCheck && isTex && (
          <div className="status-popover-anchor" ref={spellMenuRef}>
            <button
              className="status-item status-btn"
              onClick={() => setSpellMenuOpen((v) => !v)}
              title="Spelling language"
              aria-haspopup="menu"
              aria-expanded={spellMenuOpen}
            >
              Spelling: {spellCode ? languageName(spellCode) : 'automatic'}
            </button>
            {spellMenuOpen && (
              <div className="status-popover" role="menu">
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
                    {languageName(code)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button className="status-item status-btn" onClick={onOpenSettings} title={lspStatus.available ? `Suggestions and explanations while you type (texlab ${lspStatus.version ?? ''})` : lspStatus.error}>
          <span className={`status-dot ${lspStatus.available ? 'ok' : 'off'}`} />
          Smart help {lspStatus.available ? 'on' : 'off'}
        </button>
        <button className="status-item status-btn" onClick={onOpenSettings} title="Build settings">
          {engineDisplay}
          {draftMode && <span className="status-pill">Draft</span>}
          {shellEscape && <span className="status-pill warn">shell-escape</span>}
        </button>
        <button className="status-item status-btn" onClick={onToggleLogs} title="Messages from LaTeX (⌘L)">
          {compiling ? (
            compileStage ?? 'Compiling…'
          ) : summary ? (
            <>
              <span className={SUMMARY_CLASS[summary.kind]}>{summary.label}</span>
              {summary.kind !== 'stopped' && summary.kind !== 'no-tex' && ` · ${(result.durationMs / 1000).toFixed(1)} s`}
            </>
          ) : (
            'Not compiled yet'
          )}
        </button>
      </div>
    </footer>
  )
})
