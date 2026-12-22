import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitChange, GitStatus } from '@shared/types'
import { usePrefs } from '../prefs'
import { errorMessage } from './Dialogs'
import { DiscardIcon, DownIcon, MinusIcon, PlusIcon, RefreshIcon, UpIcon } from './icons'

const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  M: { label: 'M', cls: 'modified' },
  A: { label: 'A', cls: 'added' },
  D: { label: 'D', cls: 'deleted' },
  R: { label: 'R', cls: 'renamed' },
  '?': { label: 'U', cls: 'added' }
}

function describeCode(code: string) {
  return STATUS_LABEL[code] ?? { label: code, cls: 'modified' }
}

function ago(ts: number): string {
  const mins = Math.round((Date.now() - ts) / 60000)
  if (mins < 60) return `${Math.max(mins, 1)} min`
  const h = Math.round(mins / 60)
  if (h < 48) return `${h} h`
  return new Date(ts).toLocaleDateString()
}

interface Props {
  refreshSeq: number
  beforeCommit: () => Promise<void>
  onShowDiff: (path: string) => void
  onNotify: (message: string) => void
  onConfirmDiscard: (path: string, run: () => Promise<void>) => void
  onDiscarded: (path: string) => Promise<void>
}

/** Source-control view: per-file stage/unstage/discard, commit, push/pull, history. */
export function GitPanel({ refreshSeq, beforeCommit, onShowDiff, onNotify, onConfirmDiscard, onDiscarded }: Props) {
  const prefs = usePrefs()
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const commitBtnRef = useRef<HTMLButtonElement>(null)

  const refresh = useCallback(async () => {
    try {
      setStatus(await window.underleaf.gitStatus())
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh, refreshSeq])

  const act = async (label: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(label)
    setError(null)
    try {
      await fn()
      if (done) onNotify(done)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
      await refresh()
    }
  }

  if (!status) {
    return (
      <div className="git-panel">
        <div className="pane-header">
          <span className="pane-title">Source control</span>
        </div>
      </div>
    )
  }

  const staged: GitChange[] = status.changes.filter((c) => c.status[0] !== ' ' && c.status[0] !== '?')
  const unstaged: GitChange[] = status.changes.filter((c) => c.status[1] !== ' ' || c.status === '??')
  const hasGeneratedPdf = prefs.savePdf && status.changes.some((c) => c.path.toLowerCase().endsWith('.pdf'))

  const commitCount = staged.length > 0 ? staged.length : status.changes.length
  const commitLabel =
    busy === 'commit'
      ? 'Committing…'
      : staged.length > 0
        ? `Commit ${staged.length} staged`
        : `Commit ${commitCount} change${commitCount === 1 ? '' : 's'}`

  return (
    <div className="git-panel">
      <div className="pane-header">
        <span className="pane-title">Source control</span>
        <div className="pane-actions">
          {status.isRepo && !status.untrusted && status.hasRemote && (
            <>
              <button className="icon-btn" title="Pull" disabled={!!busy} onClick={() => act('pull', () => window.underleaf.gitPull(), 'Pulled latest changes.')}>
                <DownIcon />
              </button>
              <button className="icon-btn" title="Push" disabled={!!busy} onClick={() => act('push', () => window.underleaf.gitPush(), 'Pushed to remote.')}>
                <UpIcon />
              </button>
            </>
          )}
          <button className="icon-btn" title="Refresh" onClick={() => void refresh()}>
            <RefreshIcon />
          </button>
        </div>
      </div>

      {!status.available && <p className="panel-note">Git is not installed. Run <code>xcode-select --install</code> in Terminal to get it.</p>}

      {status.available && !status.isRepo && (
        <div className="panel-note">
          <p>This project is not under version control yet. Git keeps a history of your changes and lets you sync with GitHub.</p>
          <button className="btn btn-primary" disabled={!!busy} onClick={() => act('init', () => window.underleaf.gitInit(), 'Repository created.')}>
            Initialize repository
          </button>
        </div>
      )}

      {status.untrusted && (
        <div className="panel-note">
          <p>
            This repository is set up to run its own commands on your Mac (<code>{status.untrusted.names.slice(0, 4).join(', ')}</code>). Allow them only if
            you trust where the project came from.
          </p>
          <button
            className="btn btn-primary"
            disabled={!!busy}
            onClick={() => act('trust', () => window.underleaf.trustProject({ git: status.untrusted!.hash }))}
          >
            Allow and continue
          </button>
          {error && <p className="form-error">{error}</p>}
        </div>
      )}

      {status.isRepo && !status.untrusted && (
        <div className="git-body">
          <div className="git-branch">
            On <b>{status.branch || 'main'}</b>
            {status.ahead > 0 && <span className="git-sync"> · {status.ahead} to push</span>}
            {status.behind > 0 && <span className="git-sync"> · {status.behind} to pull</span>}
          </div>
          <textarea
            className="git-message"
            placeholder="Describe your changes"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                e.stopPropagation()
                commitBtnRef.current?.click()
              }
            }}
            rows={3}
          />
          <button
            ref={commitBtnRef}
            data-git-commit="true"
            className="btn btn-primary git-commit"
            disabled={!!busy || status.changes.length === 0 || !message.trim()}
            onClick={() =>
              act(
                'commit',
                async () => {
                  await beforeCommit()
                  await window.underleaf.gitCommit(message)
                  setMessage('')
                },
                'Changes committed.'
              )
            }
            title={staged.length > 0 ? 'Commit staged changes (⌘↵)' : 'Commit all changes (⌘↵)'}
          >
            {commitLabel}
          </button>
          {error && <p className="form-error">{error}</p>}

          {hasGeneratedPdf && (
            <div className="git-tip">
              <span>Generated PDFs are tracked by Git while “Save PDF” is on.</span>
              <button
                className="btn btn-small"
                disabled={!!busy}
                onClick={() => act('ignore', () => window.underleaf.gitIgnorePattern('*.pdf'), 'Added *.pdf to .gitignore.')}
              >
                Ignore *.pdf
              </button>
            </div>
          )}

          {staged.length > 0 && (
            <>
              <h4 className="git-heading">Staged ({staged.length})</h4>
              <ul className="git-changes">
                {staged.map((c) => {
                  const d = describeCode(c.status[0])
                  return (
                    <li key={`staged:${c.path}`} className="git-change-row">
                      <button className="git-change-main" onClick={() => onShowDiff(c.path)} title={`Show diff for ${c.path}`}>
                        <span className="git-path">{c.path}</span>
                      </button>
                      <button
                        className="icon-btn git-row-btn"
                        title="Unstage file"
                        disabled={!!busy}
                        onClick={() => act('unstage', () => window.underleaf.gitUnstage(c.path))}
                      >
                        <MinusIcon size={13} />
                      </button>
                      <span className={`git-status ${d.cls}`}>{d.label}</span>
                    </li>
                  )
                })}
              </ul>
            </>
          )}

          <h4 className="git-heading">Changes{unstaged.length > 0 ? ` (${unstaged.length})` : ''}</h4>
          {unstaged.length === 0 && staged.length === 0 && <p className="panel-muted">No uncommitted changes.</p>}
          {unstaged.length === 0 && staged.length > 0 && <p className="panel-muted">All changes are staged.</p>}
          <ul className="git-changes">
            {unstaged.map((c) => {
              const code = c.status === '??' ? '?' : c.status[1]
              const d = describeCode(code)
              return (
                <li key={`unstaged:${c.path}`} className="git-change-row">
                  <button className="git-change-main" onClick={() => onShowDiff(c.path)} title={`Show diff for ${c.path}`}>
                    <span className="git-path">{c.path}</span>
                  </button>
                  <button
                    className="icon-btn git-row-btn"
                    title="Discard changes"
                    disabled={!!busy}
                    onClick={() =>
                      onConfirmDiscard(c.path, async () => {
                        await act('discard', async () => {
                          await window.underleaf.gitDiscard(c.path)
                          await onDiscarded(c.path)
                        }, `Discarded ${c.path}.`)
                      })
                    }
                  >
                    <DiscardIcon size={13} />
                  </button>
                  <button
                    className="icon-btn git-row-btn"
                    title="Stage file"
                    disabled={!!busy}
                    onClick={() =>
                      act('stage', async () => {
                        await beforeCommit()
                        await window.underleaf.gitStage(c.path)
                      })
                    }
                  >
                    <PlusIcon size={13} />
                  </button>
                  <span className={`git-status ${d.cls}`}>{d.label}</span>
                </li>
              )
            })}
          </ul>

          <h4 className="git-heading">History</h4>
          {status.commits.length === 0 && <p className="panel-muted">No commits yet.</p>}
          <ul className="git-log">
            {status.commits.map((c) => (
              <li key={c.hash} title={`${c.hash}\n${c.author}`}>
                <span className="git-subject">{c.subject}</span>
                <span className="git-meta">
                  {c.author} · {ago(c.date)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {!status.isRepo && error && <p className="form-error panel-note">{error}</p>}
    </div>
  )
}
