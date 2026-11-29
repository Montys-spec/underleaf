import { memo, useEffect, useState, useSyncExternalStore } from 'react'
import { countProseWords } from '@shared/spellScan'
import type { CompileResult, Compiler, LspStatus } from '@shared/types'
import { LATEX_EXT, type EditorManager } from '../editor/manager'
import { usePrefs } from '../prefs'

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
}

const ENGINE_LABEL: Record<Compiler, string> = {
  pdflatex: 'pdfLaTeX',
  xelatex: 'XeLaTeX',
  lualatex: 'LuaLaTeX'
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
  onToggleLogs
}: Props) {
  const prefs = usePrefs()
  const cursor = useSyncExternalStore(manager.subscribeCursor, manager.getCursorSnapshot)
  const [words, setWords] = useState<{ file: number; selection: number | null }>({ file: 0, selection: null })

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

  const errors = result?.entries.filter((e) => e.level === 'error').length ?? 0
  const warnings = result?.entries.filter((e) => e.level === 'warning').length ?? 0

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
          <button className="status-item status-btn" onClick={onOpenSettings} title="Spelling language">
            Spell: {prefs.spellLanguage === 'auto' ? (spellLang ?? 'auto') : prefs.spellLanguage}
          </button>
        )}
        <button className="status-item status-btn" onClick={onOpenSettings} title={lspStatus.available ? `texlab ${lspStatus.version ?? ''}` : lspStatus.error}>
          <span className={`status-dot ${lspStatus.available ? 'ok' : 'off'}`} />
          texlab
        </button>
        <button className="status-item status-btn" onClick={onOpenSettings} title="Compiler settings">
          {ENGINE_LABEL[result?.compiler ?? compiler]}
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
