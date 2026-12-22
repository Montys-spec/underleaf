import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import 'pdfjs-dist/web/pdf_viewer.css'
import { findMatches, indexText, matchRanges, normalizeQuery, type TextRun } from '@shared/pdfSearch'
import type { SyncTexBox } from '@shared/types'

GlobalWorkerOptions.workerSrc = workerUrl

export type Zoom = { mode: 'fit' } | { mode: 'fit-page' } | { mode: 'scale'; value: number }

const GAP = 12
const PADDING = 16
const EVICT_MARGIN = 4
const MIN_SCALE = 0.25
const MAX_SCALE = 4
/** Largest canvas that still draws reliably; an A4 page at 400% on a Retina display just fits. */
const MAX_CANVAS_PIXELS = 2 ** 25
const MAX_CANVAS_SIDE = 16_384
/** Pages are stretched while pinching and drawn sharply again after this pause. */
const REPAINT_DELAY_MS = 120
const MAX_HISTORY = 50

interface PageSlot {
  pageNumber: number
  page?: PDFPageProxy
  pagePromise?: Promise<PDFPageProxy>
  /** Unscaled (scale=1) CSS dimensions; an estimate until the page is fetched. */
  width1x: number
  height1x: number
  el: HTMLDivElement
  /** Resolution (CSS scale × pixel ratio) the canvas has, or is being drawn at. */
  resolution: number | null
  paintGen: number
  painting?: Promise<void>
  task?: { cancel(): void }
  textLayer?: TextLayer
  /** Settles once the text layer is in place. */
  textReady?: Promise<void>
  runs?: TextRun[]
  /** Normalized text for searching, kept so that typing does not extract every page again. */
  searchText?: string
}

/** One opened PDF and its laid out pages. */
interface PdfView {
  task: PDFDocumentLoadingTask
  doc: PDFDocumentProxy
  slots: PageSlot[]
  stack: HTMLDivElement
  scale: number
}

/** A place in the document: a point on a page, as fractions of its size. */
interface Anchor {
  pageIndex: number
  x: number
  y: number
}

interface LinkAnnotation {
  subtype: string
  rect: number[]
  url?: string
  dest?: string | unknown[]
}

interface SearchHit {
  pageIndex: number
  /** Ordinal of the match on its page. */
  matchIndexInPage: number
}

function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:'
  } catch {
    return false
  }
}

const percent = (part: number, whole: number): string => `${(100 * part) / whole}%`

/**
 * Renders a PDF as a virtualized vertical stack of pages inside a scroll container:
 * lazy page loading, off-screen canvas/text-layer eviction, SyncTeX coordinate
 * mapping (rotation/crop aware), pinch-to-zoom, and in-PDF search.
 */
export class PdfRenderer {
  private view?: PdfView
  private zoom: Zoom = { mode: 'fit' }
  private observer?: IntersectionObserver
  private visiblePages = new Set<number>()
  private loadToken = 0
  private resizeObserver: ResizeObserver
  private resizeTimer?: number
  private scrollTimer?: number
  private repaintTimer?: number
  private lastWidth = 0
  private lastHeight = 0
  private currentPage = 1

  /** Which document is shown, and where the others were left. */
  private key = ''
  private places = new Map<string, { zoom: Zoom; anchor: Anchor }>()
  private history: Anchor[] = []

  private pinch?: { factor: number; x: number; y: number }
  private stopWatchingPixelRatio?: () => void

  private searchQuery = ''
  private searchHits: SearchHit[] = []
  private searchCursor = -1
  private searchToken = 0

  onScaleChange?: (scale: number) => void
  onPageChange?: (page: number, numPages: number) => void
  onSearchChange?: (state: { total: number; current: number }) => void
  /** Double-click on a page: page number (1-based) and position in PDF points from top-left. */
  onDoubleClick?: (page: number, x: number, y: number) => void
  /** Whether `goBack` has somewhere to return to after a link inside the PDF was followed. */
  onHistoryChange?: (canGoBack: boolean) => void

  constructor(private container: HTMLDivElement) {
    this.resizeObserver = new ResizeObserver(() => {
      const w = this.container.clientWidth
      const h = this.container.clientHeight
      const relevant =
        (this.zoom.mode === 'fit' && Math.abs(w - this.lastWidth) > 4) ||
        (this.zoom.mode === 'fit-page' && (Math.abs(w - this.lastWidth) > 4 || Math.abs(h - this.lastHeight) > 4))
      if (relevant && this.view) {
        this.lastWidth = w
        this.lastHeight = h
        window.clearTimeout(this.resizeTimer)
        this.resizeTimer = window.setTimeout(() => this.relayout(), 120)
      }
    })
    this.resizeObserver.observe(container)
    container.addEventListener('dblclick', this.handleDoubleClick)
    container.addEventListener('wheel', this.handleWheel, { passive: false })
    container.addEventListener('scroll', this.handleScroll, { passive: true })
    this.watchPixelRatio()
  }

  get numPages(): number {
    return this.slots.length
  }

  get scale(): number {
    return this.view?.scale ?? 1
  }

  private get slots(): PageSlot[] {
    return this.view?.slots ?? []
  }

  /** The scale for a zoom setting. Fitting always refers to page 1, so it never depends on the scroll position. */
  private scaleFor(slots: PageSlot[]): number {
    if (this.zoom.mode === 'scale') return this.zoom.value
    const ref = slots[0]
    if (!ref) return 1
    const availW = Math.max(100, this.container.clientWidth - PADDING * 2)
    if (this.zoom.mode === 'fit-page') {
      const availH = Math.max(100, this.container.clientHeight - PADDING * 2)
      return Math.max(MIN_SCALE, Math.min(availW / ref.width1x, availH / ref.height1x))
    }
    return Math.max(MIN_SCALE, availW / ref.width1x)
  }

  /**
   * Streams a PDF directly from a privileged `underleaf-pdf://` URL without IPC cloning.
   * `key` names the document: loading the same one again keeps the place, another one
   * opens where it was last left. Without a key everything counts as the same document.
   */
  async loadUrl(url: string, key = ''): Promise<void> {
    await this.loadTask(getDocument({ url }), key)
  }

  /** Fallback loader accepting raw PDF bytes. */
  async load(data: Uint8Array, key = ''): Promise<void> {
    await this.loadTask(getDocument({ data: data.slice() }), key)
  }

  private async loadTask(task: PDFDocumentLoadingTask, key: string): Promise<void> {
    const token = ++this.loadToken
    const superseded = () => token !== this.loadToken

    let doc: PDFDocumentProxy
    let firstPage: PDFPageProxy
    try {
      doc = await task.promise
      // Load only page 1 upfront for default dimensions; remaining pages load lazily on demand.
      firstPage = await doc.getPage(1)
    } catch (err) {
      void task.destroy()
      if (superseded()) return
      throw err
    }
    if (superseded()) {
      void task.destroy()
      return
    }

    const switching = key !== this.key
    if (switching) this.rememberPlace()
    const place = this.places.get(key)
    // The page sizes of the previous build are the best guess until each page is fetched.
    const known = switching ? [] : this.slots
    const vp1 = firstPage.getViewport({ scale: 1 })
    const slots: PageSlot[] = Array.from({ length: doc.numPages }, (_, i) => ({
      pageNumber: i + 1,
      page: i === 0 ? firstPage : undefined,
      width1x: (i > 0 && known[i]?.width1x) || vp1.width,
      height1x: (i > 0 && known[i]?.height1x) || vp1.height,
      el: document.createElement('div'),
      resolution: null,
      paintGen: 0
    }))
    const previousZoom = this.zoom
    if (switching) this.zoom = place?.zoom ?? { mode: 'fit' }
    const next: PdfView = { task, doc, slots, stack: document.createElement('div'), scale: this.scaleFor(slots) }
    // Until the new document is shown, the old one still answers to zooming and scrolling.
    if (switching) this.zoom = previousZoom
    this.buildStack(next)
    const target = () => (switching || !this.view ? place?.anchor : this.captureAnchor())

    // Draw what will be visible before swapping, so a recompile never flashes empty pages.
    const start = target()
    const top = start ? this.estimateTop(next, start) : 0
    await Promise.all(this.slotsInRange(next, top, top + this.container.clientHeight).map((s) => this.paint(next, s)))
    if (superseded()) {
      this.release(next)
      return
    }

    // Scrolling and zooming go on while the new document is prepared; take over the latest state.
    const anchor = target()
    const left = this.container.scrollLeft
    const old = this.view
    if (old) this.release(old)
    this.view = next
    this.key = key
    if (switching) {
      this.zoom = place?.zoom ?? { mode: 'fit' }
      this.setHistory([])
    }
    this.visiblePages.clear()
    this.lastWidth = this.container.clientWidth
    this.lastHeight = this.container.clientHeight
    this.container.appendChild(next.stack)
    const scale = this.scaleFor(slots)
    if (Math.abs(scale - next.scale) > 1e-6) this.applyScale(next, scale)
    if (anchor) this.scrollToAnchor(anchor, 0, 0)
    else this.container.scrollTo({ top: 0, left: 0, behavior: 'instant' })
    if (!switching) this.container.scrollLeft = left
    this.observe()
    this.updateCurrentPage()
    this.onScaleChange?.(next.scale)
    void this.refreshSearch()
  }

  /** Frees everything a document holds and takes it off the page. */
  private release(view: PdfView): void {
    for (const s of view.slots) this.dropPage(s)
    view.stack.remove()
    void view.task.destroy()
  }

  private rememberPlace(): void {
    if (this.view) this.places.set(this.key, { zoom: this.zoom, anchor: this.captureAnchor() })
  }

  setZoom(zoom: Zoom): void {
    this.zoom = zoom
    this.relayout()
  }

  /** Zooms by a factor. With a point (client coordinates) the spot under it stays where it is. */
  zoomBy(factor: number, point?: { clientX: number; clientY: number }): void {
    const value = Math.min(MAX_SCALE, Math.max(MIN_SCALE, this.scale * factor))
    this.zoom = { mode: 'scale', value }
    this.relayout(point)
  }

  goToPage(page: number): void {
    const idx = Math.max(0, Math.min(this.slots.length - 1, Math.floor(page) - 1))
    const slot = this.slots[idx]
    if (!slot) return
    this.container.scrollTo({ top: Math.max(0, slot.el.offsetTop - PADDING), behavior: 'smooth' })
    this.currentPage = idx + 1
    this.onPageChange?.(this.currentPage, this.slots.length)
  }

  get canGoBack(): boolean {
    return this.history.length > 0
  }

  /** Returns to the place where the last link inside the PDF was clicked. */
  goBack(): void {
    const anchor = this.history[this.history.length - 1]
    if (!anchor || !this.view) return
    this.setHistory(this.history.slice(0, -1))
    this.scrollToAnchor(anchor, 0, 0, 'smooth')
  }

  private setHistory(history: Anchor[]): void {
    const before = this.canGoBack
    this.history = history.slice(-MAX_HISTORY)
    if (before !== this.canGoBack) this.onHistoryChange?.(this.canGoBack)
  }

  /** Scrolls to and briefly highlights SyncTeX boxes (rotation & crop-box aware). */
  async showBoxes(boxes: SyncTexBox[]): Promise<void> {
    const view = this.view
    if (!boxes.length || !view) return
    let scrolled = false
    for (const b of boxes) {
      const slot = view.slots[b.page - 1]
      const page = slot && (await this.ensurePage(view, slot))
      if (view !== this.view) return
      if (!page) {
        if (!scrolled) return
        continue
      }
      const r = syncBoxToViewportRect(b, page, page.getViewport({ scale: 1 }))
      if (!scrolled) {
        scrolled = true
        const top = slot.el.offsetTop + r.top * view.scale
        this.container.scrollTo({ top: Math.max(0, top - this.container.clientHeight / 3), behavior: 'smooth' })
      }
      const mark = document.createElement('div')
      mark.className = 'pdf-sync-mark'
      Object.assign(mark.style, {
        left: percent(r.left, slot.width1x),
        top: percent(r.top, slot.height1x),
        width: percent(Math.max(r.width, 16 / view.scale), slot.width1x),
        height: percent(Math.max(r.height, 8 / view.scale), slot.height1x)
      })
      slot.el.appendChild(mark)
      setTimeout(() => mark.classList.add('fade'), 1600)
      setTimeout(() => mark.remove(), 2600)
    }
  }

  /** Converts a client viewport coordinate (e.g. from "Go to code" button) into SyncTeX (page, x, y). */
  async pointAtClient(clientX: number, clientY: number): Promise<{ page: number; x: number; y: number } | null> {
    const el = document.elementsFromPoint(clientX, clientY).find((e) => e.classList.contains('pdf-page'))
    return el ? this.syncTexPoint(el, clientX, clientY) : null
  }

  private async syncTexPoint(el: Element, clientX: number, clientY: number): Promise<{ page: number; x: number; y: number } | null> {
    const view = this.view
    const slot = view?.slots.find((s) => s.el === el)
    if (!view || !slot) return null
    const rect = el.getBoundingClientRect()
    const page = await this.ensurePage(view, slot)
    if (!page) return null
    const vp = page.getViewport({ scale: 1 })
    const cssX = ((clientX - rect.left) / rect.width) * vp.width
    const cssY = ((clientY - rect.top) / rect.height) * vp.height
    const [x, y] = viewportPointToSyncTex(cssX, cssY, page, vp)
    return { page: slot.pageNumber, x, y }
  }

  // ---- Search ------------------------------------------------------------------------------

  /** Searches text across all pages of the PDF and navigates to the first match. */
  async search(query: string): Promise<{ total: number; current: number }> {
    this.searchQuery = query
    this.searchHits = []
    this.searchCursor = -1
    this.updateHighlights()
    const hits = await this.collectHits()
    if (!hits) return { total: 0, current: 0 }
    this.searchHits = hits
    // Prefer first match on or after currentPage.
    if (hits.length) this.searchCursor = Math.max(0, hits.findIndex((h) => h.pageIndex >= this.currentPage - 1))
    this.updateHighlights()
    this.onSearchChange?.(this.searchState)
    await this.focusCurrentSearchHit()
    return this.searchState
  }

  /** Repeats the search in a newly loaded PDF, without moving the view or changing the selected match. */
  private async refreshSearch(): Promise<void> {
    const hits = await this.collectHits()
    if (!hits) return
    this.searchHits = hits
    this.searchCursor = hits.length ? Math.min(Math.max(0, this.searchCursor), hits.length - 1) : -1
    this.updateHighlights()
    this.onSearchChange?.(this.searchState)
  }

  private get searchState(): { total: number; current: number } {
    return { total: this.searchHits.length, current: this.searchCursor + 1 }
  }

  /** All matches of the current query, or null when a newer search or document took over. */
  private async collectHits(): Promise<SearchHit[] | null> {
    const token = ++this.searchToken
    const needle = normalizeQuery(this.searchQuery)
    const view = this.view
    const hits: SearchHit[] = []
    if (!needle || !view) return hits
    for (let i = 0; i < view.slots.length; i++) {
      const slot = view.slots[i]
      if (slot.searchText === undefined) {
        const runs = await this.textRuns(view, slot)
        if (token !== this.searchToken || view !== this.view) return null
        if (!runs) continue
        slot.searchText = indexText(runs).text
      }
      findMatches(slot.searchText, needle).forEach((_, n) => hits.push({ pageIndex: i, matchIndexInPage: n }))
    }
    return hits
  }

  private async textRuns(view: PdfView, slot: PageSlot): Promise<TextRun[] | null> {
    const page = await this.ensurePage(view, slot)
    const content = await page?.getTextContent().catch(() => null)
    return content ? content.items.filter((it) => 'str' in it) : null
  }

  async nextSearchMatch(dir: 1 | -1): Promise<{ total: number; current: number }> {
    if (!this.searchHits.length) return { total: 0, current: 0 }
    this.searchCursor = (this.searchCursor + dir + this.searchHits.length) % this.searchHits.length
    this.onSearchChange?.(this.searchState)
    await this.focusCurrentSearchHit()
    return this.searchState
  }

  clearSearch(): void {
    this.searchToken++
    this.searchQuery = ''
    this.searchHits = []
    this.searchCursor = -1
    this.updateHighlights()
    this.onSearchChange?.({ total: 0, current: 0 })
  }

  private async focusCurrentSearchHit(): Promise<void> {
    const view = this.view
    const cursor = this.searchCursor
    const hit = this.searchHits[cursor]
    const slot = hit && view?.slots[hit.pageIndex]
    if (!view || !slot) return
    const { scrollTop, clientHeight } = this.container
    if (slot.el.offsetTop > scrollTop + clientHeight || slot.el.offsetTop + slot.el.offsetHeight < scrollTop) {
      this.container.scrollTop = Math.max(0, slot.el.offsetTop - PADDING)
      this.updateCurrentPage()
    }
    await this.paint(view, slot)
    await slot.textReady
    if (view !== this.view || this.searchHits[this.searchCursor] !== hit) return
    this.updateHighlights()
    const mark = slot.el.querySelector('.pdf-search-hl.current')
    if (!mark) return
    const box = this.container.getBoundingClientRect()
    const at = mark.getBoundingClientRect()
    this.container.scrollTo({
      top: this.container.scrollTop + at.top + at.height / 2 - box.top - box.height / 2,
      left: at.left >= box.left && at.right <= box.right ? undefined : this.container.scrollLeft + at.left - box.left - box.width / 3,
      behavior: 'smooth'
    })
  }

  private updateHighlights(): void {
    for (const s of this.slots) if (s.runs) this.highlight(s)
  }

  /** Marks the matches on a page whose text layer is ready. */
  private highlight(slot: PageSlot): void {
    const divs = slot.textLayer?.textDivs
    const runs = slot.runs
    if (!divs || !runs) return
    for (const mark of slot.el.querySelectorAll('.pdf-search-hl')) {
      const parent = mark.parentNode
      if (!parent) continue
      mark.replaceWith(...mark.childNodes)
      parent.normalize()
    }
    const needle = normalizeQuery(this.searchQuery)
    if (!needle) return
    const matches = matchRanges(indexText(runs), needle)
    if (!matches.length) return
    const active = this.searchHits[this.searchCursor]
    const activeHere = active?.pageIndex === slot.pageNumber - 1 ? active.matchIndexInPage : -1

    let start = 0
    let first = 0
    for (let i = 0; i < runs.length && first < matches.length; i++) {
      const raw = runs[i].str
      const end = start + raw.length
      while (first < matches.length && matches[first].to <= start) first++
      const parts: (string | HTMLElement)[] = []
      let done = 0
      for (let k = first; k < matches.length && matches[k].from < end; k++) {
        const a = Math.max(0, matches[k].from - start)
        const b = Math.min(raw.length, matches[k].to - start)
        if (b <= a) continue
        const mark = document.createElement('mark')
        mark.className = `pdf-search-hl${k === activeHere ? ' current' : ''}`
        mark.textContent = raw.slice(a, b)
        parts.push(raw.slice(done, a), mark)
        done = b
      }
      if (parts.length) divs[i]?.replaceChildren(...parts, raw.slice(done))
      start = end
    }
  }

  // ------------------------------------------------------------------------------------------

  clear(): void {
    this.rememberPlace()
    this.loadToken++
    this.searchToken++
    this.observer?.disconnect()
    if (this.view) this.release(this.view)
    this.view = undefined
    this.visiblePages.clear()
    this.searchHits = []
    this.setHistory([])
    this.onPageChange?.(0, 0)
    this.onSearchChange?.({ total: 0, current: 0 })
  }

  destroy(): void {
    this.clear()
    window.clearTimeout(this.resizeTimer)
    window.clearTimeout(this.scrollTimer)
    window.clearTimeout(this.repaintTimer)
    this.stopWatchingPixelRatio?.()
    this.resizeObserver.disconnect()
    this.container.removeEventListener('dblclick', this.handleDoubleClick)
    this.container.removeEventListener('wheel', this.handleWheel)
    this.container.removeEventListener('scroll', this.handleScroll)
  }

  private handleDoubleClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement
    const pageEl = target.closest('.pdf-page')
    if (!pageEl || target.closest('a')) return
    window.getSelection()?.removeAllRanges()
    void this.syncTexPoint(pageEl, e.clientX, e.clientY).then((p) => p && this.onDoubleClick?.(p.page, p.x, p.y))
  }

  private handleWheel = (e: WheelEvent): void => {
    // Trackpad pinch-to-zoom on macOS fires wheel events with ctrlKey = true.
    if (!e.ctrlKey || !this.view) return
    e.preventDefault()
    const factor = Math.exp(-e.deltaY * 0.01)
    if (this.pinch) {
      this.pinch.factor *= factor
      return
    }
    // Several events can arrive per frame; lay out once for all of them.
    this.pinch = { factor, x: e.clientX, y: e.clientY }
    requestAnimationFrame(() => {
      const pinch = this.pinch
      this.pinch = undefined
      if (pinch) this.zoomBy(pinch.factor, { clientX: pinch.x, clientY: pinch.y })
    })
  }

  private handleScroll = (): void => {
    this.scrollTimer ??= window.setTimeout(() => {
      this.scrollTimer = undefined
      this.updateCurrentPage()
      this.evictOffscreen()
    }, 80)
  }

  /** Redraws the pages when the window moves to a display with another pixel density. */
  private watchPixelRatio(): void {
    this.stopWatchingPixelRatio?.()
    const media = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
    const changed = () => {
      this.watchPixelRatio()
      this.repaint()
    }
    media.addEventListener('change', changed)
    this.stopWatchingPixelRatio = () => media.removeEventListener('change', changed)
  }

  // ---- Layout ------------------------------------------------------------------------------

  /** The place at a point of the container, by default its top left corner. */
  private captureAnchor(offsetX = 0, offsetY = 0): Anchor {
    const x = this.container.scrollLeft + offsetX
    const y = this.container.scrollTop + offsetY
    const slots = this.slots
    let i = 0
    while (i < slots.length - 1 && slots[i].el.offsetTop + slots[i].el.offsetHeight < y) i++
    const el = slots[i]?.el
    if (!el) return { pageIndex: 0, x: 0, y: 0 }
    return { pageIndex: i, x: (x - el.offsetLeft) / (el.offsetWidth || 1), y: (y - el.offsetTop) / (el.offsetHeight || 1) }
  }

  /** Scrolls so that the anchor lies at the given offset from the container's top left corner. */
  private scrollToAnchor(anchor: Anchor, offsetX: number, offsetY: number, behavior: ScrollBehavior = 'instant'): void {
    const last = this.slots.length - 1
    const slot = this.slots[Math.min(anchor.pageIndex, last)]
    if (!slot) return
    const el = slot.el
    // The document got shorter: show the top of its last page.
    const y = anchor.pageIndex > last ? 0 : anchor.y
    this.container.scrollTo({
      top: el.offsetTop + y * el.offsetHeight - offsetY,
      left: el.offsetLeft + anchor.x * el.offsetWidth - offsetX,
      behavior
    })
  }

  /** Where an anchor will be in a view that is not on the page yet. */
  private estimateTop(view: PdfView, anchor: Anchor): number {
    const idx = Math.min(anchor.pageIndex, view.slots.length - 1)
    let y = PADDING
    for (let i = 0; i < idx; i++) y += Math.floor(view.slots[i].height1x * view.scale) + GAP
    const inPage = anchor.pageIndex > idx ? 0 : anchor.y * Math.floor(view.slots[idx].height1x * view.scale)
    return Math.max(0, y + inPage)
  }

  private updateCurrentPage(): void {
    if (!this.slots.length) return
    const mid = this.container.scrollTop + this.container.clientHeight * 0.35
    let page = 1
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i].el.offsetTop > mid) break
      page = i + 1
    }
    this.currentPage = page
    this.onPageChange?.(page, this.slots.length)
  }

  /** Applies the current zoom. The old drawings are stretched until the sharp ones are ready. */
  private relayout(point?: { clientX: number; clientY: number }): void {
    const view = this.view
    if (!view) return
    const scale = this.scaleFor(view.slots)
    if (scale !== view.scale) {
      const box = this.container.getBoundingClientRect()
      const x = point ? point.clientX - box.left : this.container.clientWidth / 2
      const y = point ? point.clientY - box.top : 0
      const anchor = this.captureAnchor(x, y)
      const atTop = !point && this.container.scrollTop === 0
      this.applyScale(view, scale)
      this.scrollToAnchor(anchor, x, y)
      if (atTop) this.container.scrollTop = 0
      this.updateCurrentPage()
    }
    window.clearTimeout(this.repaintTimer)
    if (point) this.repaintTimer = window.setTimeout(() => this.repaint(), REPAINT_DELAY_MS)
    else this.repaint()
    this.onScaleChange?.(scale)
  }

  private buildStack(view: PdfView): void {
    const { stack } = view
    stack.className = 'pdf-stack'
    stack.style.padding = `${PADDING}px`
    stack.style.gap = `${GAP}px`
    stack.style.setProperty('--scale-round-x', '1px')
    stack.style.setProperty('--scale-round-y', '1px')
    for (const s of view.slots) s.el.className = 'pdf-page'
    this.applyScale(view, view.scale)
    stack.append(...view.slots.map((s) => s.el))
  }

  private applyScale(view: PdfView, scale: number): void {
    view.scale = scale
    // Text layers size themselves from these variables; links and marks use percentages.
    view.stack.style.setProperty('--scale-factor', String(scale))
    view.stack.style.setProperty('--total-scale-factor', String(scale))
    for (const s of view.slots) sizePage(s, scale)
  }

  private slotsInRange(view: PdfView, top: number, bottom: number): PageSlot[] {
    let y = PADDING
    const out: PageSlot[] = []
    for (const s of view.slots) {
      const h = Math.floor(s.height1x * view.scale)
      if (y + h >= top - 200 && y <= bottom + 200) out.push(s)
      y += h + GAP
    }
    return out
  }

  private observe(): void {
    this.observer?.disconnect()
    const view = this.view
    if (!view) return
    const indexOf = new Map(view.slots.map((s, i) => [s.el as Element, i]))
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const idx = indexOf.get(e.target)
          if (idx === undefined) continue
          if (e.isIntersecting) {
            this.visiblePages.add(idx)
            void this.paint(view, view.slots[idx])
          } else {
            this.visiblePages.delete(idx)
          }
        }
        this.evictOffscreen()
      },
      { root: this.container, rootMargin: '400px 0px' }
    )
    for (const s of view.slots) this.observer.observe(s.el)
  }

  /** Draws the visible pages at the current resolution and frees the others, which are drawn again when needed. */
  private repaint(): void {
    const view = this.view
    if (!view) return
    view.slots.forEach((s, i) => {
      if (this.visiblePages.has(i)) void this.paint(view, s)
      else this.dropPage(s)
    })
  }

  /** Releases canvases and text layers outside ±EVICT_MARGIN pages of the viewport to cap RAM/VRAM. */
  private evictOffscreen(): void {
    if (!this.slots.length) return
    let minVis = this.currentPage - 1
    let maxVis = this.currentPage - 1
    for (const idx of this.visiblePages) {
      if (idx < minVis) minVis = idx
      if (idx > maxVis) maxVis = idx
    }
    this.slots.forEach((s, i) => {
      if (i < minVis - EVICT_MARGIN || i > maxVis + EVICT_MARGIN) this.dropPage(s)
    })
  }

  private dropPage(s: PageSlot): void {
    if (s.resolution === null && !s.textLayer) return
    s.paintGen++
    s.task?.cancel()
    s.textLayer?.cancel()
    s.task = s.textLayer = s.textReady = s.runs = s.painting = undefined
    s.resolution = null
    s.el.replaceChildren()
    s.page?.cleanup()
  }

  private async ensurePage(view: PdfView, slot: PageSlot): Promise<PDFPageProxy | null> {
    if (slot.page) return slot.page
    slot.pagePromise ??= view.doc.getPage(slot.pageNumber).then((page) => {
      slot.page = page
      const { width, height } = page.getViewport({ scale: 1 })
      if (Math.abs(width - slot.width1x) > 1 || Math.abs(height - slot.height1x) > 1) {
        slot.width1x = width
        slot.height1x = height
        sizePage(slot, view.scale)
      }
      return page
    })
    try {
      return await slot.pagePromise
    } catch {
      slot.pagePromise = undefined
      return null
    }
  }

  // ---- Drawing -----------------------------------------------------------------------------

  /** Draws a page at the current resolution; does nothing when it already has it. */
  private paint(view: PdfView, slot: PageSlot): Promise<void> {
    const pixelRatio = window.devicePixelRatio || 1
    const resolution = view.scale * pixelRatio
    if (slot.resolution === resolution) return slot.painting ?? Promise.resolve()
    slot.resolution = resolution
    slot.task?.cancel()
    slot.task = undefined
    slot.painting = this.drawPage(view, slot, view.scale, pixelRatio, ++slot.paintGen)
    return slot.painting
  }

  private async drawPage(view: PdfView, slot: PageSlot, scale: number, pixelRatio: number, gen: number): Promise<void> {
    const outdated = () => slot.paintGen !== gen
    const page = await this.ensurePage(view, slot)
    if (outdated()) return
    if (!page) {
      slot.resolution = null
      return
    }
    // Very large pages (posters) are drawn less sharply instead of failing.
    const limit = Math.min(Math.sqrt(MAX_CANVAS_PIXELS / (slot.width1x * slot.height1x)), MAX_CANVAS_SIDE / Math.max(slot.width1x, slot.height1x))
    const ratio = Math.min(pixelRatio, limit / scale)
    const viewport = page.getViewport({ scale: scale * ratio })
    const canvas = document.createElement('canvas')
    // Exactly the pixels the page covers on screen; one more or less would blur the text.
    canvas.width = Math.round(Math.floor(slot.width1x * scale) * ratio)
    canvas.height = Math.round(Math.floor(slot.height1x * scale) * ratio)
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    const task = page.render({ canvas, viewport })
    slot.task = task
    try {
      await task.promise
    } catch (err) {
      if ((err as Error)?.name !== 'RenderingCancelledException') console.error(err)
      if (!outdated()) {
        slot.resolution = null
        slot.task = undefined
      }
      return
    }
    if (outdated()) return
    slot.task = undefined
    const old = slot.el.querySelector(':scope > canvas')
    if (old) old.replaceWith(canvas)
    else slot.el.prepend(canvas)
    if (!slot.textLayer) this.addLayers(view, slot, page)
  }

  /** Adds selectable text and links. Both follow the zoom by themselves, so once per page is enough. */
  private addLayers(view: PdfView, slot: PageSlot, page: PDFPageProxy): void {
    const viewport = page.getViewport({ scale: view.scale })
    const text = document.createElement('div')
    text.className = 'textLayer'
    const links = document.createElement('div')
    links.className = 'pdf-links'
    slot.el.append(text, links)

    const runs: TextRun[] = []
    const source = page.streamTextContent().pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          for (const item of chunk.items) if (item.str !== undefined) runs.push({ str: item.str, hasEOL: item.hasEOL })
          controller.enqueue(chunk)
        }
      })
    )
    const layer = new TextLayer({ textContentSource: source, container: text, viewport })
    slot.textLayer = layer
    slot.textReady = layer.render().then(
      () => {
        if (slot.textLayer !== layer) return
        slot.runs = runs
        if (this.searchQuery) this.highlight(slot)
      },
      () => {
        // Cancelled because the page was dropped.
      }
    )
    void this.renderLinks(page, links)
  }

  private async renderLinks(page: PDFPageProxy, layer: HTMLDivElement): Promise<void> {
    const annotations = (await page.getAnnotations({ intent: 'display' }).catch(() => [])) as LinkAnnotation[]
    const viewport = page.getViewport({ scale: 1 })
    for (const a of annotations) {
      if (a.subtype !== 'Link' || (!a.url && !a.dest)) continue
      if (a.url && !isSafeExternalUrl(a.url)) continue
      const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]) as number[]
      const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]) as number[]
      const link = document.createElement('a')
      link.className = 'pdf-link'
      Object.assign(link.style, {
        left: percent(Math.min(x1, x2), viewport.width),
        top: percent(Math.min(y1, y2), viewport.height),
        width: percent(Math.abs(x2 - x1), viewport.width),
        height: percent(Math.abs(y2 - y1), viewport.height)
      })
      if (a.url) {
        link.href = a.url
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.title = a.url
      } else {
        link.href = '#'
        link.addEventListener('click', (e) => {
          e.preventDefault()
          void this.goToDestination(a.dest!)
        })
      }
      layer.appendChild(link)
    }
  }

  private async goToDestination(dest: string | unknown[]): Promise<void> {
    const view = this.view
    if (!view) return
    const explicit = typeof dest === 'string' ? await view.doc.getDestination(dest) : dest
    const ref = explicit?.[0] as { num: number; gen: number } | number | null | undefined
    if (!explicit || ref === null || ref === undefined) return
    const pageIndex = typeof ref === 'number' ? ref : await view.doc.getPageIndex(ref)
    const slot = view.slots[pageIndex]
    const page = slot && (await this.ensurePage(view, slot))
    if (!page || view !== this.view) return
    // XYZ and FitH destinations carry the target's top in PDF coordinates (origin bottom-left).
    const kind = (explicit[1] as { name?: string } | undefined)?.name
    const pdfTop = kind === 'XYZ' ? explicit[3] : kind === 'FitH' || kind === 'FitBH' ? explicit[2] : null
    let offset = 0
    if (typeof pdfTop === 'number') {
      const [, vy] = page.getViewport({ scale: view.scale }).convertToViewportPoint(page.view[0], pdfTop) as number[]
      offset = Math.max(0, vy)
    }
    this.setHistory([...this.history, this.captureAnchor()])
    this.container.scrollTo({ top: slot.el.offsetTop + offset - 20, behavior: 'smooth' })
  }
}

function sizePage(slot: PageSlot, scale: number): void {
  slot.el.style.width = `${Math.floor(slot.width1x * scale)}px`
  slot.el.style.height = `${Math.floor(slot.height1x * scale)}px`
}

/** Converts a CSS point on a rendered PDF page into SyncTeX (h, v) PDF points (origin top-left of MediaBox). */
function viewportPointToSyncTex(
  cssX: number,
  cssY: number,
  page: PDFPageProxy,
  viewport: ReturnType<PDFPageProxy['getViewport']>
): [number, number] {
  const [pdfX, pdfY] = viewport.convertToPdfPoint(cssX, cssY) as [number, number]
  const [xMin, , , yMax] = page.view
  return [pdfX - xMin, yMax - pdfY]
}

/** Converts a SyncTeX box (origin top-left, v = baseline) to CSS viewport coordinates, accounting for rotation/cropBox. */
function syncBoxToViewportRect(
  b: SyncTexBox,
  page: PDFPageProxy,
  viewport: ReturnType<PDFPageProxy['getViewport']>
): { left: number; top: number; width: number; height: number } {
  const [xMin, , , yMax] = page.view
  const pdfX1 = xMin + b.h
  const pdfY1 = yMax - (b.v - b.H)
  const pdfX2 = xMin + b.h + Math.max(b.W, 20)
  const pdfY2 = yMax - b.v
  const [vx1, vy1] = viewport.convertToViewportPoint(pdfX1, pdfY1) as [number, number]
  const [vx2, vy2] = viewport.convertToViewportPoint(pdfX2, pdfY2) as [number, number]
  return {
    left: Math.min(vx1, vx2),
    top: Math.min(vy1, vy2),
    width: Math.abs(vx2 - vx1),
    height: Math.abs(vy2 - vy1)
  }
}
