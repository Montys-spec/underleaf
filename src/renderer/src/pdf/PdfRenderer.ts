import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import 'pdfjs-dist/web/pdf_viewer.css'
import type { SyncTexBox } from '@shared/types'

GlobalWorkerOptions.workerSrc = workerUrl

export type Zoom = { mode: 'fit' } | { mode: 'fit-page' } | { mode: 'scale'; value: number }

const GAP = 12
const PADDING = 16
const EVICT_MARGIN = 4

interface PageSlot {
  pageNumber: number
  page?: PDFPageProxy
  pagePromise?: Promise<PDFPageProxy>
  /** Unscaled (scale=1) CSS dimensions; starts with page 1's dimensions until this page is fetched. */
  width1x: number
  height1x: number
  el: HTMLDivElement
  rendered: number | null
  renderGen: number
  task?: { cancel(): void }
  textLayer?: TextLayer
}

interface LinkAnnotation {
  subtype: string
  rect: number[]
  url?: string
  dest?: string | unknown[]
}

interface SearchHit {
  pageIndex: number
  /** Item index within page's textContent.items (or character offset in joined text). */
  matchIndexInPage: number
  query: string
}

function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:'
  } catch {
    return false
  }
}

/**
 * Renders a PDF as a virtualized vertical stack of pages inside a scroll container:
 * lazy page loading, off-screen canvas/text-layer eviction, SyncTeX coordinate
 * mapping (rotation/crop aware), pinch-to-zoom, and in-PDF search.
 */
export class PdfRenderer {
  private doc?: PDFDocumentProxy
  private loading?: PDFDocumentLoadingTask
  private slots: PageSlot[] = []
  private stack?: HTMLDivElement
  private zoom: Zoom = { mode: 'fit' }
  private observer?: IntersectionObserver
  private visiblePages = new Set<number>()
  private loadToken = 0
  private resizeObserver: ResizeObserver
  private resizeTimer?: number
  private scrollTimer?: number
  private lastWidth = 0
  private lastHeight = 0
  private currentPage = 1

  private searchQuery = ''
  private searchHits: SearchHit[] = []
  private searchCursor = -1
  private searchToken = 0

  onScaleChange?: (scale: number) => void
  onPageChange?: (page: number, numPages: number) => void
  onSearchChange?: (state: { total: number; current: number }) => void
  /** Double-click on a page: page number (1-based) and position in PDF points from top-left. */
  onDoubleClick?: (page: number, x: number, y: number) => void

  constructor(private container: HTMLDivElement) {
    this.resizeObserver = new ResizeObserver(() => {
      const w = this.container.clientWidth
      const h = this.container.clientHeight
      const relevant =
        (this.zoom.mode === 'fit' && Math.abs(w - this.lastWidth) > 4) ||
        (this.zoom.mode === 'fit-page' && (Math.abs(w - this.lastWidth) > 4 || Math.abs(h - this.lastHeight) > 4))
      if (relevant && this.doc) {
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
  }

  get numPages(): number {
    return this.slots.length
  }

  private scaleFor(slots: PageSlot[], refIndex = this.currentPage - 1): number {
    if (this.zoom.mode === 'scale') return this.zoom.value
    const ref = slots[refIndex] ?? slots[0]
    if (!ref) return 1
    const availW = Math.max(100, this.container.clientWidth - PADDING * 2)
    if (this.zoom.mode === 'fit-page') {
      const availH = Math.max(100, this.container.clientHeight - PADDING * 2)
      return Math.max(0.25, Math.min(availW / ref.width1x, availH / ref.height1x))
    }
    return Math.max(0.25, availW / ref.width1x)
  }

  get scale(): number {
    return this.scaleFor(this.slots)
  }

  /** Streams a PDF directly from a privileged `underleaf-pdf://` URL without IPC cloning. */
  async loadUrl(url: string): Promise<void> {
    await this.loadTask(getDocument({ url }))
  }

  /** Fallback loader accepting raw PDF bytes. */
  async load(data: Uint8Array): Promise<void> {
    await this.loadTask(getDocument({ data: data.slice() }))
  }

  private async loadTask(task: PDFDocumentLoadingTask): Promise<void> {
    const token = ++this.loadToken
    // Abort any in-flight search from the previous PDF immediately.
    this.searchToken++
    const anchor = this.captureAnchor()

    let doc: PDFDocumentProxy
    try {
      doc = await task.promise
    } catch (err) {
      void task.destroy()
      if (token !== this.loadToken) return
      throw err
    }

    if (token !== this.loadToken) {
      void task.destroy()
      return
    }

    // Load only page 1 upfront for default dimensions; remaining pages load lazily on demand.
    let firstPage: PDFPageProxy
    try {
      firstPage = await doc.getPage(1)
    } catch (err) {
      void task.destroy()
      if (token !== this.loadToken) return
      throw err
    }

    if (token !== this.loadToken) {
      void task.destroy()
      return
    }

    const vp1 = firstPage.getViewport({ scale: 1 })
    const newSlots: PageSlot[] = Array.from({ length: doc.numPages }, (_, i) => ({
      pageNumber: i + 1,
      page: i === 0 ? firstPage : undefined,
      width1x: vp1.width,
      height1x: vp1.height,
      el: document.createElement('div'),
      rendered: null,
      renderGen: 0
    }))

    // Keep new doc/slots strictly local until initial visible pages finish rendering,
    // so a superseded load never corrupts instance state or leaks oldTask.
    const nextScale = this.scaleFor(newSlots, Math.min(anchor.pageIndex, newSlots.length - 1))
    const stack = this.buildStack(newSlots, nextScale)
    const targetTop = this.scrollTopForAnchor(anchor, newSlots, nextScale)
    const visible = this.slotsInRange(targetTop, targetTop + this.container.clientHeight, newSlots, nextScale)

    await Promise.all(visible.map((s) => this.renderSlot(s, token, doc, nextScale)))
    if (token !== this.loadToken) {
      for (const s of newSlots) {
        s.renderGen++
        s.task?.cancel()
        s.textLayer?.cancel()
      }
      void task.destroy()
      return
    }

    const oldTask = this.loading
    const oldSlots = this.slots

    this.loading = task
    this.doc = doc
    this.slots = newSlots
    this.visiblePages.clear()
    this.lastWidth = this.container.clientWidth
    this.lastHeight = this.container.clientHeight

    for (const s of oldSlots) {
      s.renderGen++
      s.task?.cancel()
      s.textLayer?.cancel()
    }
    this.stack?.remove()
    this.container.appendChild(stack)
    this.stack = stack
    this.container.scrollTop = targetTop
    this.observe()
    this.updateCurrentPage()
    void oldTask?.destroy()
    this.onScaleChange?.(this.scale)
    if (this.searchQuery.trim()) {
      void this.search(this.searchQuery)
    } else {
      this.searchHits = []
      this.searchCursor = -1
      this.onSearchChange?.({ total: 0, current: 0 })
    }
  }

  setZoom(zoom: Zoom): void {
    this.zoom = zoom
    this.relayout()
  }

  zoomBy(factor: number): void {
    const next = Math.min(4, Math.max(0.25, this.scale * factor))
    this.setZoom({ mode: 'scale', value: Math.round(next * 100) / 100 })
  }

  goToPage(page: number): void {
    const idx = Math.max(0, Math.min(this.slots.length - 1, Math.floor(page) - 1))
    const slot = this.slots[idx]
    if (!slot) return
    this.container.scrollTo({ top: Math.max(0, slot.el.offsetTop - PADDING), behavior: 'smooth' })
    this.currentPage = idx + 1
    this.onPageChange?.(this.currentPage, this.slots.length)
  }

  /** Scrolls to and briefly highlights SyncTeX boxes (rotation & crop-box aware). */
  async showBoxes(boxes: SyncTexBox[]): Promise<void> {
    if (!boxes.length || !this.stack) return
    const scale = this.scale
    const first = boxes[0]
    const firstSlot = this.slots[first.page - 1]
    if (!firstSlot) return
    const firstPage = await this.ensurePage(firstSlot)
    if (!firstPage) return
    const firstVp = firstPage.getViewport({ scale })
    const firstRect = syncBoxToViewportRect(first, firstPage, firstVp)
    const top = firstSlot.el.offsetTop + firstRect.top
    this.container.scrollTo({ top: Math.max(0, top - this.container.clientHeight / 3), behavior: 'smooth' })

    for (const b of boxes) {
      const target = this.slots[b.page - 1]
      if (!target) continue
      const page = await this.ensurePage(target)
      if (!page) continue
      const vp = page.getViewport({ scale })
      const r = syncBoxToViewportRect(b, page, vp)
      const mark = document.createElement('div')
      mark.className = 'pdf-sync-mark'
      Object.assign(mark.style, {
        left: `${r.left}px`,
        top: `${r.top}px`,
        width: `${Math.max(r.width, 16)}px`,
        height: `${Math.max(r.height, 8)}px`
      })
      target.el.appendChild(mark)
      setTimeout(() => mark.classList.add('fade'), 1600)
      setTimeout(() => mark.remove(), 2600)
    }
  }

  /** Converts a client viewport coordinate (e.g. from "Go to code" button) into SyncTeX (page, x, y). */
  async pointAtClient(clientX: number, clientY: number): Promise<{ page: number; x: number; y: number } | null> {
    const el = document.elementsFromPoint(clientX, clientY).find((e) => e.classList.contains('pdf-page')) as HTMLElement | undefined
    if (!el) return null
    const index = this.slots.findIndex((s) => s.el === el)
    if (index < 0) return null
    const slot = this.slots[index]
    const page = await this.ensurePage(slot)
    if (!page) return null
    const rect = el.getBoundingClientRect()
    const scale = this.scale
    const vp = page.getViewport({ scale })
    const [x, y] = viewportPointToSyncTex(clientX - rect.left, clientY - rect.top, page, vp)
    return { page: index + 1, x, y }
  }

  /** Searches text across all pages of the PDF and navigates to the first match. */
  async search(query: string): Promise<{ total: number; current: number }> {
    const token = ++this.searchToken
    this.searchQuery = query
    this.clearSearchHighlights()
    this.searchHits = []
    this.searchCursor = -1
    const needle = query.trim().toLowerCase()
    if (!needle || !this.doc) {
      const empty = { total: 0, current: 0 }
      this.onSearchChange?.(empty)
      return empty
    }

    const hits: SearchHit[] = []
    for (let i = 0; i < this.slots.length; i++) {
      if (token !== this.searchToken) return { total: 0, current: 0 }
      const page = await this.ensurePage(this.slots[i])
      if (!page || token !== this.searchToken) return { total: 0, current: 0 }
      const tc = await page.getTextContent()
      const joined = tc.items
        .map((it) => ('str' in it ? it.str : ''))
        .join('')
        .toLowerCase()
      let from = 0
      let idxInPage = 0
      while (from < joined.length) {
        const at = joined.indexOf(needle, from)
        if (at === -1) break
        hits.push({ pageIndex: i, matchIndexInPage: idxInPage++, query: needle })
        from = at + needle.length
      }
    }
    if (token !== this.searchToken) return { total: 0, current: 0 }
    this.searchHits = hits
    if (hits.length === 0) {
      const empty = { total: 0, current: 0 }
      this.onSearchChange?.(empty)
      return empty
    }
    // Prefer first match on or after currentPage.
    const startIdx = hits.findIndex((h) => h.pageIndex >= this.currentPage - 1)
    this.searchCursor = startIdx === -1 ? 0 : startIdx
    const result = { total: hits.length, current: this.searchCursor + 1 }
    this.onSearchChange?.(result)
    await this.focusCurrentSearchHit()
    return result
  }

  async nextSearchMatch(dir: 1 | -1): Promise<{ total: number; current: number }> {
    if (!this.searchHits.length) return { total: 0, current: 0 }
    this.searchCursor = (this.searchCursor + dir + this.searchHits.length) % this.searchHits.length
    const result = { total: this.searchHits.length, current: this.searchCursor + 1 }
    this.onSearchChange?.(result)
    await this.focusCurrentSearchHit()
    return result
  }

  clearSearch(): void {
    this.searchToken++
    this.searchQuery = ''
    this.searchHits = []
    this.searchCursor = -1
    this.clearSearchHighlights()
    this.onSearchChange?.({ total: 0, current: 0 })
  }

  clear(): void {
    this.loadToken++
    this.searchToken++
    this.observer?.disconnect()
    for (const s of this.slots) {
      s.renderGen++
      s.task?.cancel()
      s.textLayer?.cancel()
    }
    this.stack?.remove()
    this.stack = undefined
    this.slots = []
    this.visiblePages.clear()
    this.searchHits = []
    this.searchCursor = -1
    void this.loading?.destroy()
    this.loading = undefined
    this.doc = undefined
    this.onPageChange?.(0, 0)
    this.onSearchChange?.({ total: 0, current: 0 })
  }

  destroy(): void {
    this.clear()
    window.clearTimeout(this.resizeTimer)
    window.clearTimeout(this.scrollTimer)
    this.resizeObserver.disconnect()
    this.container.removeEventListener('dblclick', this.handleDoubleClick)
    this.container.removeEventListener('wheel', this.handleWheel)
    this.container.removeEventListener('scroll', this.handleScroll)
  }

  private clearSearchHighlights(): void {
    for (const el of this.container.querySelectorAll('.pdf-search-hl')) {
      const parent = el.parentNode
      if (parent) {
        parent.replaceChild(document.createTextNode(el.textContent ?? ''), el)
        parent.normalize()
      }
    }
  }

  private async focusCurrentSearchHit(): Promise<void> {
    const hit = this.searchHits[this.searchCursor]
    if (!hit) return
    const slot = this.slots[hit.pageIndex]
    if (!slot) return
    this.container.scrollTo({ top: Math.max(0, slot.el.offsetTop - PADDING), behavior: 'smooth' })
    await this.renderSlot(slot, this.loadToken)
    this.applySearchHighlights(slot, hit.matchIndexInPage)
  }

  private applySearchHighlights(slot: PageSlot, activeIndexInPage?: number): void {
    if (!this.searchQuery.trim()) return
    const needle = this.searchQuery.trim().toLowerCase()
    const textLayer = slot.el.querySelector('.textLayer')
    if (!textLayer) return
    // Clear previous highlights on this page
    for (const mark of textLayer.querySelectorAll('.pdf-search-hl')) {
      const parent = mark.parentNode
      if (parent) {
        parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark)
        parent.normalize()
      }
    }

    // Build a concatenated range map across all DOM text nodes so matches spanning
    // multiple spans (kerning, ligatures, multi-word phrases) highlight accurately.
    const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT)
    const entries: { node: Text; start: number; end: number; raw: string }[] = []
    let joined = ''
    let cur = walker.nextNode()
    while (cur) {
      const node = cur as Text
      const raw = node.nodeValue ?? ''
      if (raw.length > 0) {
        const start = joined.length
        joined += raw
        entries.push({ node, start, end: joined.length, raw })
      }
      cur = walker.nextNode()
    }
    if (!entries.length) return

    const lower = joined.toLowerCase()
    const matches: { from: number; to: number; isCurrent: boolean }[] = []
    let pos = 0
    let seen = 0
    while (pos < lower.length) {
      const idx = lower.indexOf(needle, pos)
      if (idx === -1) break
      matches.push({ from: idx, to: idx + needle.length, isCurrent: activeIndexInPage !== undefined && seen === activeIndexInPage })
      seen++
      pos = idx + needle.length
    }
    if (!matches.length) return

    let activeMark: HTMLElement | null = null
    let mIdx = 0
    for (const entry of entries) {
      while (mIdx < matches.length && matches[mIdx].to <= entry.start) mIdx++
      if (mIdx >= matches.length || matches[mIdx].from >= entry.end) continue

      const frag = document.createDocumentFragment()
      let localPos = 0
      for (let k = mIdx; k < matches.length && matches[k].from < entry.end; k++) {
        const m = matches[k]
        const segStart = Math.max(0, m.from - entry.start)
        const segEnd = Math.min(entry.raw.length, m.to - entry.start)
        if (segEnd <= segStart) continue
        if (segStart > localPos) frag.appendChild(document.createTextNode(entry.raw.slice(localPos, segStart)))
        const span = document.createElement('mark')
        span.className = `pdf-search-hl${m.isCurrent ? ' current' : ''}`
        span.textContent = entry.raw.slice(segStart, segEnd)
        if (m.isCurrent && !activeMark) activeMark = span
        frag.appendChild(span)
        localPos = segEnd
      }
      if (localPos < entry.raw.length) frag.appendChild(document.createTextNode(entry.raw.slice(localPos)))
      entry.node.parentNode?.replaceChild(frag, entry.node)
    }

    if (activeMark) {
      activeMark.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }

  private handleDoubleClick = (e: MouseEvent): void => {
    const pageEl = (e.target as HTMLElement).closest('.pdf-page')
    if (!pageEl || (e.target as HTMLElement).closest('a')) return
    const index = this.slots.findIndex((s) => s.el === pageEl)
    if (index < 0) return
    const slot = this.slots[index]
    const rect = pageEl.getBoundingClientRect()
    const cssX = e.clientX - rect.left
    const cssY = e.clientY - rect.top
    window.getSelection()?.removeAllRanges()
    void this.ensurePage(slot).then((page) => {
      if (!page) return
      const vp = page.getViewport({ scale: this.scale })
      const [x, y] = viewportPointToSyncTex(cssX, cssY, page, vp)
      this.onDoubleClick?.(index + 1, x, y)
    })
  }

  private handleWheel = (e: WheelEvent): void => {
    // Trackpad pinch-to-zoom on macOS fires wheel events with ctrlKey = true.
    if (!e.ctrlKey || !this.doc) return
    e.preventDefault()
    const factor = Math.exp(-e.deltaY * 0.01)
    this.zoomBy(factor)
  }

  private handleScroll = (): void => {
    window.clearTimeout(this.scrollTimer)
    this.scrollTimer = window.setTimeout(() => {
      this.updateCurrentPage()
      this.evictOffscreen()
    }, 60)
  }

  private captureAnchor(): { pageIndex: number; offsetRatio: number } {
    if (!this.slots.length) return { pageIndex: 0, offsetRatio: 0 }
    const scrollTop = this.container.scrollTop
    for (let i = 0; i < this.slots.length; i++) {
      const el = this.slots[i].el
      const top = el.offsetTop
      const height = el.offsetHeight || 1
      if (top + height >= scrollTop) {
        return { pageIndex: i, offsetRatio: Math.max(0, Math.min(1, (scrollTop - top) / height)) }
      }
    }
    return { pageIndex: Math.max(0, this.slots.length - 1), offsetRatio: 0 }
  }

  private scrollTopForAnchor(anchor: { pageIndex: number; offsetRatio: number }, slots: PageSlot[], scale = this.scale): number {
    if (!slots.length) return 0
    const idx = Math.min(anchor.pageIndex, slots.length - 1)
    let y = PADDING
    for (let i = 0; i < idx; i++) {
      y += Math.floor(slots[i].height1x * scale) + GAP
    }
    const targetH = Math.floor(slots[idx].height1x * scale)
    return Math.max(0, Math.round(y + anchor.offsetRatio * targetH - (idx === 0 && anchor.offsetRatio === 0 ? PADDING : 0)))
  }

  private updateCurrentPage(): void {
    if (!this.slots.length) return
    const mid = this.container.scrollTop + this.container.clientHeight * 0.35
    let page = 1
    for (let i = 0; i < this.slots.length; i++) {
      const el = this.slots[i].el
      if (el.offsetTop <= mid) page = i + 1
      else break
    }
    if (page !== this.currentPage) {
      this.currentPage = page
      this.onPageChange?.(page, this.slots.length)
    } else if (this.slots.length > 0) {
      this.onPageChange?.(this.currentPage, this.slots.length)
    }
  }

  private relayout(): void {
    if (!this.doc || !this.stack) return
    const anchor = this.captureAnchor()
    for (const s of this.slots) {
      s.renderGen++
      s.task?.cancel()
      s.task = undefined
      s.textLayer?.cancel()
      s.textLayer = undefined
      s.rendered = null
    }
    this.visiblePages.clear()
    const scale = this.scale
    const stack = this.buildStack(this.slots, scale)
    this.stack.replaceWith(stack)
    this.stack = stack
    this.container.scrollTop = this.scrollTopForAnchor(anchor, this.slots, scale)
    this.observe()
    this.updateCurrentPage()
    this.onScaleChange?.(scale)
  }

  private buildStack(slots: PageSlot[], scale: number): HTMLDivElement {
    const stack = document.createElement('div')
    stack.className = 'pdf-stack'
    stack.style.padding = `${PADDING}px`
    stack.style.gap = `${GAP}px`
    for (const s of slots) {
      const el = document.createElement('div')
      el.className = 'pdf-page'
      el.style.width = `${Math.floor(s.width1x * scale)}px`
      el.style.height = `${Math.floor(s.height1x * scale)}px`
      // pdf.js text layers size themselves from these variables.
      el.style.setProperty('--scale-factor', String(scale))
      el.style.setProperty('--total-scale-factor', String(scale))
      el.style.setProperty('--scale-round-x', '1px')
      el.style.setProperty('--scale-round-y', '1px')
      s.el = el
      stack.appendChild(el)
    }
    return stack
  }

  private slotsInRange(top: number, bottom: number, slots = this.slots, scale = this.scale): PageSlot[] {
    let y = PADDING
    const out: PageSlot[] = []
    for (const s of slots) {
      const h = Math.floor(s.height1x * scale)
      if (y + h >= top - 200 && y <= bottom + 200) out.push(s)
      y += h + GAP
    }
    return out
  }

  private observe(): void {
    this.observer?.disconnect()
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const idx = this.slots.findIndex((s) => s.el === e.target)
          if (idx < 0) continue
          if (e.isIntersecting) {
            this.visiblePages.add(idx)
            void this.renderSlot(this.slots[idx], this.loadToken)
          } else {
            this.visiblePages.delete(idx)
          }
        }
        this.evictOffscreen()
      },
      { root: this.container, rootMargin: '400px 0px' }
    )
    for (const s of this.slots) this.observer.observe(s.el)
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
    const keepFrom = minVis - EVICT_MARGIN
    const keepTo = maxVis + EVICT_MARGIN
    for (let i = 0; i < this.slots.length; i++) {
      if (i >= keepFrom && i <= keepTo) continue
      const s = this.slots[i]
      if (s.rendered === null && !s.task && !s.textLayer) continue
      s.renderGen++
      s.task?.cancel()
      s.task = undefined
      s.textLayer?.cancel()
      s.textLayer = undefined
      s.rendered = null
      s.el.replaceChildren()
      s.page?.cleanup()
    }
  }

  private async ensurePage(slot: PageSlot, docOverride?: PDFDocumentProxy, scaleOverride?: number): Promise<PDFPageProxy | null> {
    if (slot.page) return slot.page
    const doc = docOverride ?? this.doc
    if (!doc) return null
    if (!slot.pagePromise) {
      slot.pagePromise = doc.getPage(slot.pageNumber).then((page) => {
        slot.page = page
        const vp1 = page.getViewport({ scale: 1 })
        if (Math.abs(vp1.width - slot.width1x) > 1 || Math.abs(vp1.height - slot.height1x) > 1) {
          slot.width1x = vp1.width
          slot.height1x = vp1.height
          const scale = scaleOverride ?? this.scale
          slot.el.style.width = `${Math.floor(vp1.width * scale)}px`
          slot.el.style.height = `${Math.floor(vp1.height * scale)}px`
        }
        return page
      })
    }
    try {
      return await slot.pagePromise
    } catch {
      slot.pagePromise = undefined
      return null
    }
  }

  private async renderSlot(slot: PageSlot, token: number, docOverride?: PDFDocumentProxy, scaleOverride?: number): Promise<void> {
    const scale = scaleOverride ?? this.scale
    if (slot.rendered === scale) return
    const gen = ++slot.renderGen
    slot.rendered = scale
    slot.task?.cancel()
    slot.task = undefined
    const page = await this.ensurePage(slot, docOverride, scale)
    if (!page || token !== this.loadToken || slot.renderGen !== gen) {
      if (slot.renderGen === gen) slot.rendered = null
      return
    }
    const dpr = window.devicePixelRatio || 1
    const vp = page.getViewport({ scale: scale * dpr })
    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(vp.width)
    canvas.height = Math.floor(vp.height)
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    const task = page.render({ canvas, viewport: vp })
    slot.task = task
    try {
      await task.promise
    } catch (err) {
      if ((err as Error)?.name !== 'RenderingCancelledException') console.error(err)
      if (slot.renderGen === gen) {
        slot.rendered = null
        slot.task = undefined
      }
      return
    }
    if (token !== this.loadToken || slot.renderGen !== gen) return
    slot.task = undefined
    const cssViewport = page.getViewport({ scale })
    const textDiv = document.createElement('div')
    textDiv.className = 'textLayer'
    const links = document.createElement('div')
    links.className = 'pdf-links'
    slot.el.replaceChildren(canvas, textDiv, links)

    slot.textLayer?.cancel()
    const textLayer = new TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport: cssViewport })
    slot.textLayer = textLayer
    textLayer
      .render()
      .then(() => {
        if (this.searchQuery && token === this.loadToken && slot.renderGen === gen) {
          const activeHit = this.searchHits[this.searchCursor]
          this.applySearchHighlights(slot, activeHit?.pageIndex === slot.pageNumber - 1 ? activeHit.matchIndexInPage : undefined)
        }
      })
      .catch(() => {
        // Cancelled because the page was re-rendered or evicted.
      })
    void this.renderLinks(page, cssViewport, links)
  }

  private async renderLinks(page: PDFPageProxy, viewport: ReturnType<PDFPageProxy['getViewport']>, layer: HTMLDivElement): Promise<void> {
    const annotations = (await page.getAnnotations({ intent: 'display' })) as LinkAnnotation[]
    for (const a of annotations) {
      if (a.subtype !== 'Link' || (!a.url && !a.dest)) continue
      if (a.url && !isSafeExternalUrl(a.url)) continue
      const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]) as number[]
      const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]) as number[]
      const link = document.createElement('a')
      link.className = 'pdf-link'
      Object.assign(link.style, {
        left: `${Math.min(x1, x2)}px`,
        top: `${Math.min(y1, y2)}px`,
        width: `${Math.abs(x2 - x1)}px`,
        height: `${Math.abs(y2 - y1)}px`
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
    if (!this.doc) return
    const explicit = typeof dest === 'string' ? await this.doc.getDestination(dest) : dest
    if (!explicit || !explicit[0]) return
    const ref = explicit[0] as { num: number; gen: number } | number
    const pageIndex = typeof ref === 'number' ? ref : await this.doc.getPageIndex(ref)
    const slot = this.slots[pageIndex]
    if (!slot) return
    const page = await this.ensurePage(slot)
    if (!page) return
    // XYZ destinations carry the target's top in PDF coordinates (origin bottom-left).
    const kind = (explicit[1] as { name?: string } | undefined)?.name
    const pdfTop = kind === 'XYZ' && typeof explicit[3] === 'number' ? (explicit[3] as number) : null
    const vp = page.getViewport({ scale: this.scale })
    let offset = 0
    if (pdfTop !== null) {
      const [, vy] = vp.convertToViewportPoint(page.view[0], pdfTop) as number[]
      offset = Math.max(0, vy)
    }
    this.container.scrollTo({ top: slot.el.offsetTop + offset - 20, behavior: 'smooth' })
  }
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
