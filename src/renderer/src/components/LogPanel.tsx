import { useState } from 'react'
import { buildSummary, MACTEX_URL } from '@shared/buildStatus'
import type { CompileResult, LogEntry, LogLevel } from '@shared/types'
import { moveFocus } from './focus'
import { DownloadIcon, ErrorIcon, InfoIcon, WarningIcon } from './icons'

const LABEL: Record<LogLevel, string> = { error: 'Errors', warning: 'Warnings', typesetting: 'Layout' }
const ICON = { error: ErrorIcon, warning: WarningIcon, typesetting: InfoIcon }
const ORDER: LogLevel[] = ['error', 'warning', 'typesetting']

interface Props {
  result: CompileResult | null
  onJump: (entry: LogEntry) => void
  onCompile: () => void
}

export function LogPanel({ result, onJump, onCompile }: Props) {
  const [filter, setFilter] = useState<LogLevel | 'all'>('all')
  const [showRaw, setShowRaw] = useState(false)

  if (!result) {
    return <div className="log-panel empty">Messages from LaTeX appear here after the first build.</div>
  }

  const rawLog = (
    <>
      <button className="raw-toggle" onClick={() => setShowRaw((v) => !v)} aria-expanded={showRaw}>
        {showRaw ? 'Hide the full log' : 'Show the full log'}
      </button>
      {showRaw && (
        <pre className="raw-log">
          {result.rawLog || '(no TeX log was written)'}
          {'\n\n──── latexmk output ────\n\n'}
          {result.output}
        </pre>
      )}
    </>
  )

  if (result.missingTex) {
    return (
      <div className="log-panel">
        <div className="setup-card">
          <h2>One more step: install LaTeX</h2>
          <p>Underleaf uses the LaTeX tools on your Mac to turn your text into a PDF, and they are not installed yet.</p>
          <p>MacTeX is free and contains everything you need. It is a large download, so give it a little time.</p>
          <div className="setup-actions">
            <a className="btn btn-primary" href={MACTEX_URL} target="_blank" rel="noreferrer">
              <DownloadIcon size={15} /> Get MacTeX
            </a>
            <button className="btn" onClick={onCompile}>
              Installed it? Try again
            </button>
          </div>
          <p className="hint">You can already write and save. Your text is safe in the project folder.</p>
        </div>
        {rawLog}
      </div>
    )
  }

  const summary = buildSummary(result)
  const counts = Object.fromEntries(ORDER.map((l) => [l, result.entries.filter((e) => e.level === l).length])) as Record<LogLevel, number>
  const entries = [...result.entries]
    .filter((e) => filter === 'all' || e.level === filter)
    .sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level))
  const chip = (value: LogLevel | 'all', label: string, count: number) => (
    <button key={value} className={`chip chip-${value}${filter === value ? ' active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
      {label} <b>{count}</b>
    </button>
  )

  return (
    <div className="log-panel">
      <div className="log-filters">
        {chip('all', 'All', result.entries.length)}
        {ORDER.map((l) => chip(l, LABEL[l], counts[l]))}
        <span className="log-meta">{result.status === 'cancelled' ? 'Stopped' : `${(result.durationMs / 1000).toFixed(1)} s`}</span>
      </div>

      {entries.length === 0 &&
        (result.entries.length > 0 ? (
          <div className="log-none">Nothing in this category.</div>
        ) : result.status === 'success' ? (
          <div className="log-clean">No errors or warnings. Nice work.</div>
        ) : (
          <div className="log-none">
            {summary.kind === 'stopped' ? 'The build was stopped before it finished.' : 'The build did not finish. The full log below has the details.'}
          </div>
        ))}

      <ul className="log-list" onKeyDown={(e) => moveFocus(e, [...e.currentTarget.querySelectorAll<HTMLElement>('.log-entry[tabindex]')])}>
        {entries.map((e, i) => {
          const Icon = ICON[e.level]
          const jump = e.file
            ? {
                role: 'button',
                tabIndex: 0,
                title: 'Go to this place in the text',
                // Selecting part of a message to copy it is not a click.
                onClick: () => !window.getSelection()?.toString() && onJump(e),
                onKeyDown: (ev: React.KeyboardEvent) => {
                  if (ev.key !== 'Enter' && ev.key !== ' ') return
                  ev.preventDefault()
                  onJump(e)
                }
              }
            : {}
          return (
            <li key={i}>
              <div className={`log-entry log-${e.level}${e.file ? ' clickable' : ''}`} {...jump}>
                <div className="log-head">
                  <Icon size={14} />
                  <span className="log-message">{e.message}</span>
                  {e.file && (
                    <span className="log-location">
                      {e.file}
                      {e.line ? `, line ${e.line}` : ''}
                    </span>
                  )}
                </div>
                {e.hint && <p className="log-hint">{e.hint}</p>}
                {e.context && <pre className="log-context">{e.context}</pre>}
              </div>
            </li>
          )
        })}
      </ul>

      {result.savedPdf && <div className="log-saved">PDF saved as {result.savedPdf}</div>}
      {rawLog}
    </div>
  )
}
