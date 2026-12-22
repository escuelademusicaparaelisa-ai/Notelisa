import { OpenSheetMusicDisplay, PointF2D, type BoundingBox, type GraphicalNote } from 'opensheetmusicdisplay'
import { extractTimeline } from './osmdTimeline'
import type { Timeline } from './timeline'
import { spelledSolfege } from '../music/pitch'

const SVG_NS = 'http://www.w3.org/2000/svg'
/** Room added under each staff for the note names, in OSMD units (a staff is 4 units tall). */
const NAME_ROOM = 3
/** Width added to each note for its name (see VoiceSpacingAddendVexflow). */
const NAME_WIDTH = 1.5

/** Owns the OSMD instance: renders a score and moves its cursor to a given step. */
/** Name of the lyric line that holds chord names. */
export const CHORD_LYRICS = 'acordes'

export class ScoreController {
  private osmd: OpenSheetMusicDisplay
  private position = 0
  /** Painted elements with the fill they had before (notes coloured in the score itself keep their colour). */
  private colored: { el: SVGElement; fill: string | null; style: string }[] = []
  // Drawn notes of every step, so any step can be painted (not only the one under the cursor).
  private stepNotes: GraphicalNote[][] = []
  timeline: Timeline | null = null
  private disposed = false
  /** Note names written under each note (see setNoteNames). */
  private noteNames = false
  private nameLayer: SVGGElement | null = null

  constructor(container: HTMLElement) {
    this.osmd = new OpenSheetMusicDisplay(container, {
      autoResize: true,
      backend: 'svg',
      drawTitle: true,
      drawSubtitle: true,
      drawComposer: true,
      drawLyricist: true,
      drawCredits: true,
      drawPartNames: false,
      // Only the first measure of each line is numbered: numbers in between get mixed up with fingerings.
      drawMeasureNumbersOnlyAtSystemStart: true,
      followCursor: true,
      cursorsOptions: [{ type: 0, color: '#a457bd', alpha: 0.35, follow: true }],
    })
  }

  /** Loads a score from a URL or from MusicXML/MXL content already in memory. */
  async load(source: string): Promise<Timeline> {
    await this.osmd.load(source)
    // Disposed while loading (the screen changed score): drawing now would leave a
    // second copy of the score in the container.
    if (this.disposed) throw new Error('Score view closed while loading')
    // Chord names of generated exercises (written as lyrics) sit further from the staff than sung lyrics.
    if (source.includes(`name="${CHORD_LYRICS}"`)) this.osmd.EngravingRules.LyricsYOffsetToStaffHeight += 2
    this.osmd.render()
    this.osmd.cursor.show()
    this.timeline = extractTimeline(this.osmd)
    this.collectNotes()
    this.drawNoteNames()
    this.position = 0
    return this.timeline
  }

  get stepCount(): number {
    return this.timeline?.steps.length ?? 0
  }

  get currentStep(): number {
    return this.position
  }

  goTo(step: number): void {
    const target = Math.max(0, Math.min(step, this.stepCount - 1))
    const cursor = this.osmd.cursor
    if (target < this.position) {
      cursor.reset()
      this.position = 0
    }
    while (this.position < target && !cursor.Iterator.EndReached) {
      cursor.next()
      this.position++
    }
  }

  /**
   * Index of the measure drawn under a point of the screen (clientX/clientY), or null
   * when the point is outside every measure (margins, title, space between lines).
   */
  measureAt(clientX: number, clientY: number): number | null {
    const sheet = this.osmd.GraphicSheet
    if (!sheet) return null
    const point = sheet.svgToOsmd(sheet.domToSvg(new PointF2D(clientX, clientY)))
    const measures = this.osmd.Sheet.SourceMeasures
    // Taps a little above or below the staves (fingerings, dynamics) still count.
    const margin = 2
    let best: { index: number; distance: number } | null = null
    for (const staves of sheet.MeasureList) {
      const measure = staves.find(m => m?.ParentMusicSystem)
      if (!measure) continue
      const box = measure.PositionAndShape
      const left = box.AbsolutePosition.x + box.BorderLeft
      const right = box.AbsolutePosition.x + box.BorderRight
      if (point.x < left || point.x > right) continue
      const system = measure.ParentMusicSystem.PositionAndShape
      const distance = distanceOutside(point.y, edge(system, 'top'), edge(system, 'bottom'))
      if (distance > margin || (best && best.distance <= distance)) continue
      const index = measures.indexOf(measure.parentSourceMeasure)
      if (index >= 0) best = { index, distance }
    }
    return best?.index ?? null
  }

  private collectNotes(): void {
    const cursor = this.osmd.cursor
    this.stepNotes = []
    cursor.reset()
    while (!cursor.Iterator.EndReached) {
      this.stepNotes.push(cursor.GNotesUnderCursor())
      cursor.next()
    }
    cursor.reset()
  }

  /** Paints the noteheads under the cursor (see colorStep). */
  colorCurrent(midis: readonly number[], color: string): void {
    this.colorStep(this.position, midis, color)
  }

  /**
   * Paints the noteheads of a step. Only notes whose MIDI number is listed are
   * painted, so a chord can turn green note by note.
   */
  colorStep(step: number, midis: readonly number[], color: string): void {
    for (const gNote of this.stepNotes[step] ?? []) {
      const note = gNote.sourceNote
      if (note.isRest() || !midis.includes(note.halfTone + 12)) continue
      const heads = (gNote as unknown as { getNoteheadSVGs?: () => HTMLElement[] }).getNoteheadSVGs?.() ?? []
      for (const head of heads) {
        for (const el of [head, ...head.querySelectorAll<SVGElement>('path')]) {
          this.colored.push({ el: el as SVGElement, fill: el.getAttribute('fill'), style: el.style.fill })
          el.setAttribute('fill', color)
          el.style.fill = color
        }
      }
    }
  }

  clearColors(): void {
    // Last painted first, so an element painted twice gets its first fill back.
    for (const { el, fill, style } of [...this.colored].reverse()) {
      if (fill === null) el.removeAttribute('fill')
      else el.setAttribute('fill', fill)
      el.style.fill = style
    }
    this.colored = []
  }

  setZoom(zoom: number): void {
    this.osmd.Zoom = zoom
    this.rerender()
  }

  /** Draws the score again (new zoom or spacing), keeping the cursor where it was. */
  private rerender(): void {
    this.osmd.render()
    this.colored = []
    // render() rebuilds the cursor and the drawn notes, so restore its position.
    const step = this.position
    this.osmd.cursor.show()
    this.collectNotes()
    this.drawNoteNames()
    this.position = 0
    this.goTo(step)
  }

  /** Shows or hides the name of each note (Do, Re♭…) written under it. */
  setNoteNames(on: boolean): void {
    if (on === this.noteNames) return
    this.noteNames = on
    // The names need room between the staves (piano) and between the lines of the score.
    const rules = this.osmd.EngravingRules
    const extra = on ? NAME_ROOM : -NAME_ROOM
    rules.BetweenStaffDistance += extra
    rules.MinSkyBottomDistBetweenStaves += extra
    rules.StaffDistance += extra
    rules.MinSkyBottomDistBetweenSystems += extra
    // Lyrics go under the names.
    rules.LyricsYOffsetToStaffHeight += extra
    // Short notes get a little more width, so neighbouring names don't touch.
    rules.VoiceSpacingAddendVexflow += on ? NAME_WIDTH : -NAME_WIDTH
    if (this.osmd.GraphicSheet) this.rerender()
  }

  private drawNoteNames(): void {
    this.nameLayer?.remove()
    this.nameLayer = null
    if (!this.noteNames || !this.osmd.GraphicSheet) return
    const backend = this.osmd.Drawer?.Backends?.[0] as { getSvgElement?: () => SVGElement } | undefined
    const svg = backend?.getSvgElement?.()
    if (!svg) return
    // OSMD measures in units of 10 SVG units (a staff is 4 units tall); the zoom is applied by the SVG viewBox.
    const scale = 10
    const layer = document.createElementNS(SVG_NS, 'g')
    layer.setAttribute('class', 'note-names')
    const fontSize = 1.5 * scale
    // Names of one staff line sit on the same line, below its lowest note (lyrics go further down).
    const lines = new Map<unknown, number>()
    const columns: { line: unknown; x: number; names: { name: string; halfTone: number }[] }[] = []
    for (const notes of this.stepNotes) {
      // One column of names per staff and step; a chord lists its notes from top to bottom.
      const stepColumns = new Map<unknown, (typeof columns)[number]>()
      for (const gNote of notes) {
        const note = gNote.sourceNote
        if (note.isRest() || !note.Pitch) continue
        // A tied note continues the one before it: it is not read again.
        if (note.NoteTie && note.NoteTie.StartNote !== note) continue
        const measure = gNote.parentVoiceEntry?.parentStaffEntry?.parentMeasure
        if (!measure) continue
        const line = measure.ParentStaffLine ?? measure
        const box = gNote.PositionAndShape
        const staffBottom = measure.PositionAndShape.AbsolutePosition.y + this.osmd.EngravingRules.StaffHeight
        const noteBottom = Math.max(box.AbsolutePosition.y + box.BorderBottom, drawnBottom(gNote) / scale)
        lines.set(line, Math.max(lines.get(line) ?? 0, staffBottom, noteBottom))
        let column = stepColumns.get(measure)
        if (!column) {
          column = { line, x: box.AbsolutePosition.x + (box.BorderLeft + box.BorderRight) / 2, names: [] }
          stepColumns.set(measure, column)
          columns.push(column)
        }
        column.names.push({ name: spelledSolfege(note.Pitch.FundamentalNote, note.Pitch.AccidentalHalfTones), halfTone: note.halfTone })
      }
    }
    for (const { line, x, names } of columns) {
      const top = (lines.get(line) ?? 0) + 2
      names.sort((a, b) => b.halfTone - a.halfTone).forEach(({ name }, i) => {
        const text = document.createElementNS(SVG_NS, 'text')
        text.setAttribute('x', String(x * scale))
        text.setAttribute('y', String((top + i * 1.7) * scale))
        text.setAttribute('font-size', String(fontSize))
        text.setAttribute('text-anchor', 'middle')
        text.textContent = name
        layer.appendChild(text)
      })
    }
    svg.appendChild(layer)
  }

  dispose(): void {
    this.disposed = true
    this.osmd.clear()
  }
}

/** Lowest point of a drawn note with its stem and flag, in SVG units (0 if not drawn). */
function drawnBottom(gNote: GraphicalNote): number {
  const heads = (gNote as unknown as { getNoteheadSVGs?: () => HTMLElement[] }).getNoteheadSVGs?.() ?? []
  const group = heads[0]?.closest('.vf-stavenote') as SVGGraphicsElement | null
  if (!group) return 0
  const box = group.getBBox()
  return box.y + box.height
}

function edge(box: BoundingBox, side: 'top' | 'bottom'): number {
  return box.AbsolutePosition.y + (side === 'top' ? box.BorderTop : box.BorderBottom)
}

/** How far a value lies outside a range (0 when inside). */
function distanceOutside(value: number, from: number, to: number): number {
  return value < from ? from - value : value > to ? value - to : 0
}
