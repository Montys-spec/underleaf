import type { CompileResult, LogLevel } from './types.ts'

export const MACTEX_URL = 'https://tug.org/mactex/'

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

export interface BuildSummary {
  kind: 'ok' | 'warnings' | 'errors' | 'failed' | 'stopped' | 'no-tex'
  label: string
}

/** One short line about a finished build. Only a build that really succeeded is shown as fine. */
export function buildSummary(result: Pick<CompileResult, 'status' | 'entries' | 'missingTex'>): BuildSummary {
  if (result.missingTex) return { kind: 'no-tex', label: 'LaTeX is not installed' }
  if (result.status === 'cancelled') return { kind: 'stopped', label: 'Stopped' }
  const count = (level: LogLevel) => result.entries.filter((e) => e.level === level).length
  const errors = count('error')
  if (errors) return { kind: 'errors', label: plural(errors, 'error') }
  if (result.status !== 'success') return { kind: 'failed', label: 'Not finished' }
  const warnings = count('warning')
  return warnings ? { kind: 'warnings', label: plural(warnings, 'warning') } : { kind: 'ok', label: 'No problems' }
}
