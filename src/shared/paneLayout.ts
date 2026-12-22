/** Narrowest useful width of the editor and of the PDF pane. */
export const MIN_PANE = 300
export const MIN_SIDEBAR = 170
export const MAX_SIDEBAR = 520

/** Keeps the editor share within bounds that leave both panes usable. */
export function clampEditorShare(share: number, available: number): number {
  const min = Math.min(0.5, MIN_PANE / Math.max(1, available))
  return Math.min(1 - min, Math.max(min, share))
}

/** Which controls the PDF toolbar shows directly; the others move into its "…" menu. */
export interface PdfToolbarLayout {
  /** Fit to width, fit page, dark pages and Open in Preview. */
  view: boolean
  zoom: boolean
  find: boolean
  /** Jumping between the text and the PDF. */
  sync: boolean
  /** Text beside the icons of Save PDF and Recompile. */
  saveLabel: boolean
  recompileLabel: boolean
}

export function pdfToolbarLayout(width: number): PdfToolbarLayout {
  return {
    view: width >= 800,
    zoom: width >= 670,
    find: width >= 570,
    sync: width >= 540,
    saveLabel: width >= 460,
    recompileLabel: width >= 410
  }
}

/** Which groups the editor toolbar shows directly; the others move into its Insert menu. */
export interface EditorToolbarLayout {
  /** Formulas, links, references and citations. */
  inline: boolean
  lists: boolean
  /** Figure and table. */
  blocks: boolean
  /** Undo and redo, which also have shortcuts and menu items. */
  history: boolean
  /** Bold and italic. */
  styles: boolean
  /** The word beside the icon of the Insert menu. */
  insertLabel: boolean
}

export function editorToolbarLayout(width: number): EditorToolbarLayout {
  return {
    inline: width >= 770,
    lists: width >= 640,
    blocks: width >= 570,
    history: width >= 500,
    styles: width >= 430,
    insertLabel: width >= 320
  }
}
