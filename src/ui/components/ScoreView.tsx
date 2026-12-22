import { forwardRef, type MouseEvent, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ScoreController } from '../../core/score/ScoreController'
import type { Timeline } from '../../core/score/timeline'

export interface ScoreViewHandle {
  goTo(step: number): void
  setZoom(zoom: number): void
  colorCurrent(midis: readonly number[], color: string): void
  colorStep(step: number, midis: readonly number[], color: string): void
  clearColors(): void
}

interface Props {
  source: string
  onLoaded(timeline: Timeline): void
  /** Called with the measure index (0-based) when a measure is clicked or tapped. */
  onMeasureClick?(measure: number): void
  /** Writes the name of each note under it. */
  noteNames?: boolean
}

export const ScoreView = forwardRef<ScoreViewHandle, Props>(function ScoreView({ source, onLoaded, onMeasureClick, noteNames = false }, ref) {
  const containerRef = useRef<HTMLDivElement>(null)
  const controllerRef = useRef<ScoreController | null>(null)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const noteNamesRef = useRef(noteNames)
  noteNamesRef.current = noteNames

  useEffect(() => {
    controllerRef.current?.setNoteNames(noteNames)
  }, [noteNames])

  useImperativeHandle(ref, () => ({
    goTo: step => controllerRef.current?.goTo(step),
    setZoom: zoom => controllerRef.current?.setZoom(zoom),
    colorCurrent: (midis, color) => controllerRef.current?.colorCurrent(midis, color),
    colorStep: (step, midis, color) => controllerRef.current?.colorStep(step, midis, color),
    clearColors: () => controllerRef.current?.clearColors(),
  }), [])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    let cancelled = false
    const controller = new ScoreController(container)
    controllerRef.current = controller
    controller.setNoteNames(noteNamesRef.current)
    setStatus('loading')
    controller.load(source)
      .then(timeline => {
        if (cancelled) return
        setStatus('ready')
        onLoaded(timeline)
      })
      .catch(error => {
        // A score replaced while loading fails harmlessly: only report the current one.
        if (cancelled) return
        console.error(error)
        setStatus('error')
      })
    return () => {
      cancelled = true
      controller.dispose()
      // The renderer leaves its empty drawing behind; a new score would be drawn under it.
      container.replaceChildren()
      controllerRef.current = null
    }
    // onLoaded is intentionally not a dependency: reload only when the score changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source])

  // 'click' also fires on a tap, but not when a finger scrolls the score.
  const handleClick = (event: MouseEvent) => {
    if (!onMeasureClick) return
    const measure = controllerRef.current?.measureAt(event.clientX, event.clientY)
    if (measure !== null && measure !== undefined) onMeasureClick(measure)
  }

  return (
    <div className="score-view">
      {status === 'loading' && <p className="score-message">Cargando partitura…</p>}
      {status === 'error' && <p className="score-message error">No se ha podido abrir esta partitura.</p>}
      <div ref={containerRef} className={`score-canvas ${onMeasureClick ? 'clickable' : ''}`} onClick={handleClick} />
    </div>
  )
})
