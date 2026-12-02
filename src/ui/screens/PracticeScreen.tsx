import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Tone from 'tone'
import { metronome, type Click } from '../../core/audio/metronome'
import { ScorePlayer } from '../../core/audio/player'
import { accompanimentNotes, ACCOMPANIMENT_NAMES, resolveStyle, stylesForTime, type AccompanimentStyle, type Harmony } from '../../core/exercises/accompaniment'
import { noteBus } from '../../core/input/bus'
import { midiToSolfege } from '../../core/music/pitch'
import { summarize, type PracticeSummary } from '../../core/practice/summary'
import { DEFAULT_WINDOWS, MICROPHONE_WINDOWS, TempoSession, type TempoEvent, type Timing } from '../../core/practice/tempoSession'
import { WaitSession, type WaitEvent } from '../../core/practice/waitSession'
import { beatsForSteps, beatsInMeasure } from '../../core/score/beats'
import { measureCount, playableNotes, wholeNotesToSeconds, type ScoreStep, type Timeline } from '../../core/score/timeline'
import { getInstrument, staffLabel } from '../../instruments'
import { pieceSource, type Piece } from '../../library/catalog'
import { microphoneInput } from '../../core/input/mic/microphone'
import { BeatIndicator } from '../components/BeatIndicator'
import { CalibrationWizard } from '../components/CalibrationWizard'
import { MicMeter, MicPanel } from '../components/MicPanel'
import { MidiPanel } from '../components/MidiPanel'
import { OnScreenKeyboard } from '../components/OnScreenKeyboard'
import { ScoreView, type ScoreViewHandle } from '../components/ScoreView'
import { SummaryCard } from '../components/SummaryCard'
import { ArrowLeft, ChevronLeft, ChevronRight, Footprints, KeyboardMusic, Metronome, StaffIcon, Music, PartyPopper, Piano, Play, RefreshCw, RotateCcw, Settings, SkipBack, Square, Volume2 } from '../icons'

export interface PracticeProps {
  piece: Piece
  onBack(): void
  /** Text of the back button. */
  backLabel?: string
  /** Shown for generated exercises: replaces the piece with a new one. */
  onAnother?(): void
  /** Each time the piece is played to the end (to save the student's progress). */
  onSummary?(summary: PracticeSummary): void
  /** Generated exercises: chords for a piano accompaniment and the chosen style. */
  accompaniment?: {
    harmony: Harmony
    style: AccompanimentStyle
    onChange(style: AccompanimentStyle): void
  }
  /** Generated exercises: the practice settings chosen for the previous exercise. */
  settings?: PracticeSettings
  /** Each time a practice setting changes, so the next exercise starts with the same ones. */
  onSettings?(settings: PracticeSettings): void
}

/** The practice settings kept from one generated exercise to the next. */
export interface PracticeSettings {
  mode: Mode
  tempo: number
  zoom: number
  staff: number | null
  loop: boolean
  ignoreOctave: boolean
  showKeyboard: boolean
  showSettings: boolean
  metronomeOn: boolean
}

type Mode = 'listen' | 'wait' | 'tempo'

type Feedback =
  | { kind: 'idle' }
  | { kind: 'wrong'; played: number; at: number }
  | { kind: 'good' }
  | { kind: 'timing'; timing: Timing; at: number }
  | { kind: 'finished' }

/** A running tempo-mode exercise. */
interface TempoRun {
  session: TempoSession
  /** performance.now() time at which the first step sounds. */
  origin: number
  beatSeconds: number
  countIn: number
  /** The microphone listens for whole steps (both hands, chords) instead of single notes. */
  listenChords: boolean
}

const COLORS = { correct: '#1f9d55', retried: '#e08a00', wrong: '#e2574c' }

// Notes played this long before the first beat are ignored (the student is getting ready).
const IGNORE_BEFORE_START_SECONDS = 0.4

const player = new ScorePlayer()

function audioContext(): AudioContext {
  return Tone.getContext().rawContext as AudioContext
}

/** Converts an AudioContext time into the moment it is heard, on the performance.now() clock. */
function heardAt(contextTime: number): number {
  const context = audioContext()
  const outputDelay = (context.baseLatency || 0) + (context.outputLatency || 0)
  return performance.now() + (contextTime - context.currentTime + outputDelay) * 1000
}

/** One measure of count-in clicks ending right before `startAt`, plus metronome beats for the steps. */
function clicksFor(timeline: Timeline, steps: ScoreStep[], startAt: number, tempoFactor: number, withBeats: boolean): Click[] {
  const beatSeconds = wholeNotesToSeconds(0.25, timeline.bpm, tempoFactor)
  const countIn = beatsInMeasure(timeline, steps[0].measureIndex)
  const clicks: Click[] = []
  for (let k = 0; k < countIn; k++) clicks.push({ at: startAt - (countIn - k) * beatSeconds, accent: k === 0 })
  if (withBeats) {
    for (const beat of beatsForSteps(timeline, steps)) {
      clicks.push({ at: startAt + wholeNotesToSeconds(beat.time, timeline.bpm, tempoFactor), accent: beat.accent })
    }
  }
  return clicks
}

export function PracticeScreen({ piece, onBack, backLabel = 'Biblioteca', onAnother, onSummary, accompaniment, settings, onSettings }: PracticeProps) {
  const scoreRef = useRef<ScoreViewHandle>(null)
  const [timeline, setTimeline] = useState<Timeline | null>(null)
  const [step, setStep] = useState(0)
  const [mode, setMode] = useState<Mode>(settings?.mode ?? 'wait')
  const [playing, setPlaying] = useState(false)
  const [audioLoading, setAudioLoading] = useState(false)
  const [tempo, setTempo] = useState(settings?.tempo ?? 100)
  const [zoom, setZoom] = useState(settings?.zoom ?? 1)
  const zoomRef = useRef(zoom)
  useEffect(() => { zoomRef.current = zoom }, [zoom])
  // null = all staves (both hands).
  const [staff, setStaff] = useState<number | null>(settings?.staff ?? null)
  const [fromMeasure, setFromMeasure] = useState(1)
  const [toMeasure, setToMeasure] = useState(1)
  const [loop, setLoop] = useState(settings?.loop ?? false)
  const [ignoreOctave, setIgnoreOctave] = useState(settings?.ignoreOctave ?? false)
  const [showKeyboard, setShowKeyboard] = useState(settings?.showKeyboard ?? false)
  const [showSettings, setShowSettings] = useState(settings?.showSettings ?? false)
  const [metronomeOn, setMetronomeOn] = useState(settings?.metronomeOn ?? false)
  const onSettingsRef = useRef(onSettings)
  useEffect(() => { onSettingsRef.current = onSettings }, [onSettings])
  useEffect(() => {
    onSettingsRef.current?.({ mode, tempo, zoom, staff, loop, ignoreOctave, showKeyboard, showSettings, metronomeOn })
  }, [mode, tempo, zoom, staff, loop, ignoreOctave, showKeyboard, showSettings, metronomeOn])
  const [session, setSession] = useState<WaitSession | null>(null)
  const [tempoRun, setTempoRun] = useState<TempoRun | null>(null)
  const [countdown, setCountdown] = useState<number | null>(null)
  const [summary, setSummary] = useState<PracticeSummary | null>(null)
  const onSummaryRef = useRef(onSummary)
  useEffect(() => { onSummaryRef.current = onSummary }, [onSummary])
  const [expected, setExpected] = useState<number[]>([])
  const [feedback, setFeedback] = useState<Feedback>({ kind: 'idle' })
  const [held, setHeld] = useState<Set<number>>(new Set())
  const [micOn, setMicOn] = useState(microphoneInput.isOn)
  const [calibrating, setCalibrating] = useState(false)
  const harmony = accompaniment?.harmony
  const [accompanimentStyle, setAccompanimentStyle] = useState<AccompanimentStyle>(() => (accompaniment ? resolveStyle(accompaniment.style, accompaniment.harmony.time) : 'off'))
  // Remembered so the footer chip turns the same style back on.
  const [lastStyle, setLastStyle] = useState<AccompanimentStyle>(() => (accompaniment ? resolveStyle(accompaniment.style, accompaniment.harmony.time) : 'off'))
  const backing = useMemo(() => (harmony && accompanimentStyle !== 'off' ? accompanimentNotes(harmony, accompanimentStyle) : undefined), [harmony, accompanimentStyle])
  const instrument = getInstrument(piece.instrument)
  const staves = useMemo(() => (staff === null ? undefined : [staff]), [staff])
  const measures = timeline ? measureCount(timeline) : 1

  const goTo = useCallback((target: number) => {
    if (!timeline) return
    const clamped = Math.max(0, Math.min(target, timeline.steps.length - 1))
    scoreRef.current?.goTo(clamped)
    setStep(clamped)
  }, [timeline])

  const stopListening = useCallback(() => {
    player.stop()
    metronome.stop()
    setPlaying(false)
  }, [])

  const stopPractice = useCallback(() => {
    // Also the accompaniment of tempo mode.
    player.stop()
    metronome.stop()
    setSession(null)
    setTempoRun(null)
    setCountdown(null)
    setExpected([])
  }, [])

  useEffect(() => () => {
    player.stop()
    metronome.stop()
  }, [])

  useEffect(() => microphoneInput.onStatus(status => {
    setMicOn(status.state === 'on')
    // The input changed: a running exercise would mix rules, so stop it.
    stopPractice()
  }), [stopPractice])

  const onLoaded = (t: Timeline) => {
    setTimeline(t)
    setStep(0)
    setFromMeasure(1)
    setToMeasure(measureCount(t))
    // A part kept from the previous exercise that this one does not have: play everything.
    setStaff(s => (s !== null && s >= t.staffCount ? null : s))
    if (zoomRef.current !== 1) scoreRef.current?.setZoom(zoomRef.current)
  }

  // Wait mode ---------------------------------------------------------------

  const startPractice = () => {
    if (!timeline) return
    stopListening()
    setSummary(null)
    scoreRef.current?.clearColors()
    const s = new WaitSession(timeline, {
      staves,
      fromMeasure: fromMeasure - 1,
      toMeasure: toMeasure - 1,
      loop,
      ignoreOctave,
      onlyHighest: micOn,
    })
    setFeedback({ kind: 'idle' })
    if (s.currentStep === null) {
      setSession(null)
      return
    }
    goTo(s.currentStep)
    setExpected(s.pendingNotes)
    setSession(s)
    void player.load()
    if (metronomeOn) {
      void Tone.start()
      const first = timeline.steps[s.currentStep].measureIndex
      metronome.startSteady(audioContext().currentTime + 0.1, wholeNotesToSeconds(0.25, timeline.bpm, tempo / 100), beatsInMeasure(timeline, first))
    }
  }

  const handleWaitEvents = useCallback((s: WaitSession, events: WaitEvent[]) => {
    for (const event of events) {
      switch (event.type) {
        case 'correct':
          scoreRef.current?.colorCurrent([event.midi], COLORS.correct)
          setFeedback({ kind: 'good' })
          break
        case 'wrong':
          scoreRef.current?.colorCurrent(s.pendingNotes, COLORS.wrong)
          setFeedback({ kind: 'wrong', played: event.midi, at: performance.now() })
          break
        case 'stepDone':
          if (!event.clean) scoreRef.current?.colorCurrent(event.notes, COLORS.retried)
          break
        case 'loop':
          scoreRef.current?.clearColors()
          goTo(event.step)
          break
        case 'advance':
          goTo(event.step)
          break
        case 'finished':
          metronome.stop()
          setFeedback({ kind: 'finished' })
          { const result = summarize(s.stats, false); setSummary(result); onSummaryRef.current?.(result) }
          setSession(null)
          break
      }
    }
    setExpected(s.finished ? [] : s.pendingNotes)
  }, [goTo])

  // With the microphone, both hands or a chord sound as a mix that has no single pitch:
  // the note tracker cannot follow it. For those steps the microphone checks, in the
  // spectrum, that every note of the step is sounding, and the tracker's guesses are
  // left out so they do not count as mistakes or move the cursor twice.
  const listeningForChords = useRef(false)
  useEffect(() => {
    listeningForChords.current = false
    if (!session || session.finished || !micOn) return
    const notes = session.allNotes
    const bothHands = staff === null && (timeline?.staffCount ?? 1) > 1
    if (notes.length < 2 && !bothHands) return
    listeningForChords.current = true
    microphoneInput.listenForNotes(notes, () => handleWaitEvents(session, session.completeStep()), ignoreOctave)
    return () => {
      listeningForChords.current = false
      microphoneInput.listenForNotes(null)
    }
  }, [session, step, expected, micOn, staff, timeline, ignoreOctave, handleWaitEvents])

  // Tempo mode --------------------------------------------------------------

  const startTempo = async () => {
    if (!timeline) return
    stopListening()
    stopPractice()
    setSummary(null)
    setFeedback({ kind: 'idle' })
    scoreRef.current?.clearColors()
    const tempoFactor = tempo / 100
    const s = new TempoSession(timeline, {
      staves,
      fromMeasure: fromMeasure - 1,
      toMeasure: toMeasure - 1,
      ignoreOctave,
      onlyHighest: micOn,
      tempoFactor,
      windows: micOn ? MICROPHONE_WINDOWS : DEFAULT_WINDOWS,
    })
    if (s.firstStep === null) return
    goTo(s.firstStep)
    const firstNotes = playableNotes(s.steps[0], staves).map(n => n.midi)
    setExpected(micOn ? [Math.max(...firstNotes)] : firstNotes)
    await player.load()
    const beatSeconds = wholeNotesToSeconds(0.25, timeline.bpm, tempoFactor)
    const countIn = beatsInMeasure(timeline, s.steps[0].measureIndex)
    const startAt = audioContext().currentTime + 0.3 + countIn * beatSeconds
    const clicks = clicksFor(timeline, s.steps, startAt, tempoFactor, metronomeOn)
    metronome.start(i => clicks[i] ?? null)
    // The microphone would hear the accompaniment as the student's notes.
    if (backing && !micOn) void player.accompany(timeline, s.steps, backing, tempoFactor, startAt)
    setCountdown(countIn)
    const bothHands = staff === null && timeline.staffCount > 1
    const listenChords = micOn && (bothHands || s.steps.some(step => playableNotes(step, staves).length > 1))
    setTempoRun({ session: s, origin: heardAt(startAt), beatSeconds, countIn, listenChords })
  }

  const handleTempoEvents = useCallback((s: TempoSession, events: TempoEvent[]) => {
    for (const event of events) {
      switch (event.type) {
        case 'step': {
          goTo(event.step)
          const notes = playableNotes(timeline!.steps[event.step], staves).map(n => n.midi)
          setExpected(micOn ? [Math.max(...notes)] : notes)
          break
        }
        case 'hit':
          scoreRef.current?.colorStep(event.step, [event.midi], event.timing === 'onTime' ? COLORS.correct : COLORS.retried)
          setFeedback({ kind: 'timing', timing: event.timing, at: performance.now() })
          break
        case 'wrong':
          setFeedback({ kind: 'wrong', played: event.midi, at: performance.now() })
          break
        case 'missed':
          scoreRef.current?.colorStep(event.step, [event.midi], COLORS.wrong)
          break
        case 'finished':
          metronome.stop()
          setTempoRun(null)
          setExpected([])
          setFeedback({ kind: 'finished' })
          { const result = summarize(s.stats, true); setSummary(result); onSummaryRef.current?.(result) }
          break
      }
    }
  }, [goTo, timeline, staves, micOn])

  // The clock of tempo mode: moves the cursor and spots notes that were not played.
  useEffect(() => {
    if (!tempoRun) return
    const { session: s, origin } = tempoRun
    // With both hands, the microphone listens for the earliest step not played yet
    // and says when it was played (see the wait mode above).
    let listening: number | null = null
    const followChords = () => {
      const position = s.openStep
      if (position === listening) return
      listening = position
      if (position === null) return microphoneInput.listenForNotes(null)
      const notes = playableNotes(s.steps[position], staves).map(n => n.midi)
      microphoneInput.listenForNotes(notes, playedAt => {
        handleTempoEvents(s, s.hitStep(position, (playedAt - origin) / 1000))
        listening = null // listen again: for the next step, or this one if it was off the beat
      }, ignoreOctave)
    }
    const timer = window.setInterval(() => {
      const now = (performance.now() - tempoRun.origin) / 1000
      if (tempoRun.listenChords && !s.finished) followChords()
      if (now < 0) {
        setCountdown(Math.min(tempoRun.countIn, Math.ceil(-now / tempoRun.beatSeconds)))
        return
      }
      setCountdown(null)
      handleTempoEvents(tempoRun.session, tempoRun.session.update(now))
    }, 25)
    return () => {
      window.clearInterval(timer)
      if (tempoRun.listenChords) microphoneInput.listenForNotes(null)
    }
  }, [tempoRun, handleTempoEvents, staves, ignoreOctave])

  // Every input (MIDI, on-screen keyboard) arrives here.
  useEffect(() => noteBus.subscribe(event => {
    if (event.type === 'noteon') {
      // An acoustic instrument heard by the microphone already makes its own sound.
      if (event.source !== 'microphone') void player.noteOn(event.midi, event.strength)
      setHeld(prev => new Set(prev).add(event.midi))
      const heardByChordListener = event.source === 'microphone' && listeningForChords.current
      if (session && !session.finished && !heardByChordListener) handleWaitEvents(session, session.play(event.midi))
      if (tempoRun && !tempoRun.session.finished && !(event.source === 'microphone' && tempoRun.listenChords)) {
        const at = (event.time - tempoRun.origin) / 1000
        if (at >= -IGNORE_BEFORE_START_SECONDS) handleTempoEvents(tempoRun.session, tempoRun.session.play(event.midi, at))
      }
    } else {
      player.noteOff(event.midi)
      setHeld(prev => {
        const next = new Set(prev)
        next.delete(event.midi)
        return next
      })
    }
  }), [session, handleWaitEvents, tempoRun, handleTempoEvents])

  // Listen mode -------------------------------------------------------------

  const listen = () => {
    if (playing) return stopListening()
    void startListening(step, fromMeasure, toMeasure)
  }

  /** Plays from a step; measures are 1-based, as in the settings. */
  const startListening = async (startStep: number, rangeFrom: number, rangeTo: number) => {
    if (!timeline) return
    stopPractice()
    setAudioLoading(true)
    try {
      setPlaying(true)
      const firstOfRange = timeline.steps.find(s => s.measureIndex >= rangeFrom - 1)?.index ?? 0
      const lastOfRange = [...timeline.steps].reverse().find(s => s.measureIndex <= rangeTo - 1)?.index
      const from = startStep >= (lastOfRange ?? timeline.steps.length - 1) || startStep < firstOfRange ? firstOfRange : startStep
      const tempoFactor = tempo / 100
      let startAt: number | undefined
      if (metronomeOn) {
        await player.load()
        const steps = timeline.steps.slice(from, (lastOfRange ?? timeline.steps.length - 1) + 1)
        const countIn = beatsInMeasure(timeline, steps[0].measureIndex)
        startAt = audioContext().currentTime + 0.3 + countIn * wholeNotesToSeconds(0.25, timeline.bpm, tempoFactor)
        const clicks = clicksFor(timeline, steps, startAt, tempoFactor, true)
        metronome.start(i => clicks[i] ?? null)
      }
      await player.play(timeline, {
        fromStep: from,
        toStep: lastOfRange,
        tempoFactor,
        staves,
        startAt,
        backing,
        onStep: goTo,
        onEnd: () => {
          metronome.stop()
          setPlaying(false)
        },
      })
    } catch (error) {
      console.error(error)
      setPlaying(false)
    } finally {
      setAudioLoading(false)
    }
  }

  /**
   * A measure was tapped on the score: the cursor jumps there and playing starts
   * there. Running exercises stop; listening carries on from the new place.
   */
  const jumpToMeasure = (measure: number) => {
    if (!timeline) return
    const target = timeline.steps.find(s => s.measureIndex === measure)
    if (!target) return
    const wasPlaying = playing
    stopListening()
    stopPractice()
    scoreRef.current?.clearColors()
    setFeedback({ kind: 'idle' })
    setSummary(null)
    let rangeFrom = fromMeasure
    let rangeTo = toMeasure
    // Exercises start at "del" compás, so it moves to the tapped one. Listening
    // starts at the cursor, so the range only changes when the tap falls outside it.
    if (mode !== 'listen' || measure + 1 < fromMeasure) rangeFrom = measure + 1
    if (measure + 1 > toMeasure) rangeTo = measures
    setFromMeasure(rangeFrom)
    setToMeasure(rangeTo)
    goTo(target.index)
    if (mode === 'listen' && wasPlaying) void startListening(target.index, rangeFrom, rangeTo)
  }

  const move = (delta: number) => {
    if (playing) stopListening()
    goTo(step + delta)
  }

  useEffect(() => {
    if (mode !== 'listen') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'ArrowRight') move(1)
      if (event.key === 'ArrowLeft') move(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // Settings changes restart whatever is running so the new values apply.
  const changeSetting = <T,>(setter: (value: T) => void) => (value: T) => {
    stopListening()
    stopPractice()
    setFeedback({ kind: 'idle' })
    setter(value)
  }

  const chooseAccompaniment = (style: AccompanimentStyle) => {
    changeSetting(setAccompanimentStyle)(style)
    if (style !== 'off') setLastStyle(style)
    accompaniment?.onChange(style)
  }

  const switchMode = (next: Mode) => {
    stopListening()
    stopPractice()
    scoreRef.current?.clearColors()
    setFeedback({ kind: 'idle' })
    setMode(next)
  }

  /** From the summary: loop one difficult measure, step by step. */
  const practiceMeasure = (measure: number) => {
    setSummary(null)
    switchMode('wait')
    setFromMeasure(measure + 1)
    setToMeasure(measure + 1)
    setLoop(true)
  }

  const again = () => {
    setSummary(null)
    if (mode === 'tempo') void startTempo()
    else startPractice()
  }

  const changeZoom = (delta: number) => {
    const next = Math.round(Math.max(0.6, Math.min(2, zoom + delta)) * 10) / 10
    setZoom(next)
    scoreRef.current?.setZoom(next)
  }

  const current = timeline?.steps[step]
  const currentNotes = current ? playableNotes(current, staves) : []
  const staffOptions = timeline ? Array.from({ length: timeline.staffCount }, (_, i) => i) : []
  const names = (midis: readonly number[]) => midis.map(m => midiToSolfege(m, !ignoreOctave)).join(' + ')

  return (
    <main className="practice">
      <header className="practice-header">
        <button className="big-button ghost" onClick={() => { stopListening(); onBack() }} aria-label={`Volver a ${backLabel.toLowerCase()}`}>
          <ArrowLeft /> {backLabel}
        </button>
        <h1>{piece.title}</h1>
        {onAnother && (
          <button className="big-button ghost" onClick={() => { stopListening(); stopPractice(); onAnother() }}><RefreshCw /> Otro ejercicio</button>
        )}
        <div className="segmented" role="tablist" aria-label="Modo">
          <button role="tab" aria-selected={mode === 'wait'} className={mode === 'wait' ? 'active' : ''} onClick={() => switchMode('wait')}>
            <Footprints /> Paso a paso
          </button>
          <button role="tab" aria-selected={mode === 'tempo'} className={mode === 'tempo' ? 'active' : ''} onClick={() => switchMode('tempo')}>
            <Music /> Con tempo
          </button>
          <button role="tab" aria-selected={mode === 'listen'} className={mode === 'listen' ? 'active' : ''} onClick={() => switchMode('listen')}>
            <Volume2 /> Escuchar
          </button>
        </div>
        <div className="zoom">
          <button className="round-button" onClick={() => changeZoom(-0.2)} aria-label="Partitura más pequeña">−</button>
          <button className="round-button" onClick={() => changeZoom(0.2)} aria-label="Partitura más grande">+</button>
        </div>
      </header>

      <ScoreView ref={scoreRef} source={pieceSource(piece)} onLoaded={onLoaded} onMeasureClick={jumpToMeasure} />

      {showSettings && (
        <section className="settings-panel" aria-label="Ajustes">
          <fieldset className="settings-group">
            <legend>Cómo tocas</legend>
            <div className="setting">
              <span className="setting-label">Teclado MIDI</span>
              <div className="setting-controls"><MidiPanel /></div>
            </div>
            <div className="setting">
              <span className="setting-label">Micrófono</span>
              <div className="setting-controls">
                <MicPanel onCalibrate={() => { stopPractice(); setCalibrating(true) }} />
              </div>
            </div>
            <div className="setting">
              <span className="setting-label">En pantalla</span>
              <div className="setting-controls">
                <label className="toggle">
                  <input id="show-keyboard" type="checkbox" checked={showKeyboard} onChange={e => setShowKeyboard(e.target.checked)} />
                  <KeyboardMusic /> Teclado en pantalla
                </label>
              </div>
            </div>
          </fieldset>

          <fieldset className="settings-group">
            <legend>Qué tocar</legend>
            {staffOptions.length > 1 && (
              <div className="setting">
                <span className="setting-label">Parte</span>
                <div className="setting-controls hands" role="group" aria-label="Parte">
                  <button className={`chip ${staff === null ? 'active' : ''}`} onClick={() => changeSetting(setStaff)(null)}>Todo</button>
                  {/* Piano: left hand first, as the hands sit on the keyboard. */}
                  {(instrument.id === 'piano' ? [...staffOptions].reverse() : staffOptions).map(i => (
                    <button key={i} className={`chip ${staff === i ? 'active' : ''}`} onClick={() => changeSetting(setStaff)(i)}>
                      {instrument.id === 'piano' && i === 0
                        ? <>{staffLabel(instrument, i)} <StaffIcon instrument={instrument.id} staff={i} /></>
                        : <><StaffIcon instrument={instrument.id} staff={i} /> {staffLabel(instrument, i)}</>}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="setting">
              <span className="setting-label">Compases</span>
              <div className="setting-controls">
                <label className="measure-input">
                  del
                  <input id="from-measure" type="number" min={1} max={toMeasure} value={fromMeasure}
                    onChange={e => changeSetting(setFromMeasure)(Math.max(1, Math.min(Number(e.target.value) || 1, toMeasure)))} />
                </label>
                <label className="measure-input">
                  al
                  <input id="to-measure" type="number" min={fromMeasure} max={measures} value={toMeasure}
                    onChange={e => changeSetting(setToMeasure)(Math.max(fromMeasure, Math.min(Number(e.target.value) || 1, measures)))} />
                </label>
                <label className="toggle">
                  <input id="loop" type="checkbox" checked={loop} onChange={e => changeSetting(setLoop)(e.target.checked)} />
                  Repetir en bucle
                </label>
              </div>
            </div>
          </fieldset>

          <fieldset className="settings-group">
            <legend>Ritmo y ayudas</legend>
            <div className="setting">
              <label className="setting-label" htmlFor="tempo">Velocidad</label>
              <div className="setting-controls tempo">
                <input id="tempo" type="range" min={40} max={120} step={5} value={tempo}
                  onChange={e => changeSetting(setTempo)(Number(e.target.value))} />
                <span className="tempo-value">
                  {tempo}%{timeline && <small>{Math.round(timeline.bpm * tempo / 100)} negras/min</small>}
                </span>
                <label className="toggle">
                  <input id="metronome" type="checkbox" checked={metronomeOn} onChange={e => changeSetting(setMetronomeOn)(e.target.checked)} />
                  <Metronome /> Metrónomo
                </label>
              </div>
            </div>
            <div className="setting">
              <span className="setting-label">Ayuda</span>
              <div className="setting-controls">
                <label className="toggle">
                  <input id="ignore-octave" type="checkbox" checked={ignoreOctave} onChange={e => changeSetting(setIgnoreOctave)(e.target.checked)} />
                  Vale cualquier octava
                </label>
              </div>
            </div>
            {harmony && (
              <div className="setting">
                <span className="setting-label">Acompañamiento</span>
                <div className="setting-controls hands" role="group" aria-label="Acompañamiento">
                  {(['off', ...stylesForTime(harmony.time)] as AccompanimentStyle[]).map(style => (
                    <button key={style} className={`chip ${accompanimentStyle === style ? 'active' : ''}`} aria-pressed={accompanimentStyle === style}
                      onClick={() => chooseAccompaniment(style)}>
                      {style === 'off' ? 'No' : ACCOMPANIMENT_NAMES[style]}
                    </button>
                  ))}
                  {micOn && accompanimentStyle !== 'off' && (
                    <p className="exercise-hint">Con el micrófono, el acompañamiento solo suena en «Escuchar»: el micrófono lo confundiría con tus notas.</p>
                  )}
                </div>
              </div>
            )}
          </fieldset>
        </section>
      )}

      <footer className="controls">
        <div className="now-playing" aria-live="polite">
          {mode === 'wait' ? (
            <WaitFeedback session={session} feedback={feedback} expected={expected} names={names} />
          ) : mode === 'tempo' ? (
            <TempoFeedback running={!!tempoRun} countdown={countdown} feedback={feedback} expected={expected} names={names} />
          ) : current && (
            <>
              <span>Compás {current.measureIndex + 1}</span>
              <button className="note-chip" onClick={() => currentNotes.forEach(n => void player.playNote(n.midi))} disabled={currentNotes.length === 0}>
                {currentNotes.length > 0 ? <><Volume2 /> {names(currentNotes.map(n => n.midi))}</> : 'Silencio'}
              </button>
            </>
          )}
        </div>

        <div className="transport">
          {mode === 'wait' ? (
            <button className={`big-button primary ${session ? 'stop' : ''}`} onClick={session ? stopPractice : startPractice} disabled={!timeline}>
              {session ? <><Square /> Parar</> : feedback.kind === 'finished' ? <><RotateCcw /> Otra vez</> : <><Play /> Empezar</>}
            </button>
          ) : mode === 'tempo' ? (
            <button className={`big-button primary ${tempoRun ? 'stop' : ''}`} onClick={tempoRun ? stopPractice : () => void startTempo()} disabled={!timeline}>
              {tempoRun ? <><Square /> Parar</> : feedback.kind === 'finished' ? <><RotateCcw /> Otra vez</> : <><Play /> Empezar</>}
            </button>
          ) : (
            <>
              <button className="big-button" onClick={() => move(-Infinity)} disabled={!timeline} aria-label="Ir al principio"><SkipBack /></button>
              <button className="big-button" onClick={() => move(-1)} disabled={!timeline} aria-label="Nota anterior"><ChevronLeft /></button>
              <button className={`big-button primary ${playing ? 'stop' : ''}`} onClick={listen} disabled={!timeline || audioLoading}>
                {audioLoading ? 'Cargando…' : playing ? <><Square /> Parar</> : <><Volume2 /> Escuchar</>}
              </button>
              <button className="big-button" onClick={() => move(1)} disabled={!timeline} aria-label="Nota siguiente"><ChevronRight /></button>
            </>
          )}
        </div>

        <div className="footer-actions">
          {micOn && mode !== 'listen' && <MicMeter />}
          {metronomeOn && <BeatIndicator />}
          {harmony && (
            <button className={`chip ${accompanimentStyle !== 'off' ? 'active' : ''}`} aria-pressed={accompanimentStyle !== 'off'}
              onClick={() => chooseAccompaniment(accompanimentStyle !== 'off' ? 'off' : lastStyle !== 'off' ? lastStyle : stylesForTime(harmony.time)[0])}
              title="Una base de piano que suena al escuchar y al tocar con tempo">
              <Piano /> {accompanimentStyle !== 'off' ? ACCOMPANIMENT_NAMES[accompanimentStyle] : 'Acompañamiento'}
            </button>
          )}
          <button className={`chip ${metronomeOn ? 'active' : ''}`} onClick={() => changeSetting(setMetronomeOn)(!metronomeOn)}
            aria-pressed={metronomeOn} title="El metrónomo suena al empezar">
            <Metronome /> Metrónomo
          </button>
          <button className={`chip ${showSettings ? 'active' : ''}`} onClick={() => setShowSettings(v => !v)} aria-expanded={showSettings}>
            <Settings /> Ajustes
          </button>
        </div>
      </footer>

      {showKeyboard && mode !== 'listen' && (
        <OnScreenKeyboard hints={expected} pressed={held} />
      )}

      {calibrating && <CalibrationWizard onClose={() => setCalibrating(false)} />}
      {summary && (
        <SummaryCard summary={summary} onPracticeMeasure={practiceMeasure} onAgain={again} onClose={() => setSummary(null)} />
      )}
    </main>
  )
}

interface WaitFeedbackProps {
  session: WaitSession | null
  feedback: Feedback
  expected: number[]
  names(midis: readonly number[]): string
}

function WaitFeedback({ session, feedback, expected, names }: WaitFeedbackProps) {
  if (feedback.kind === 'finished') return <span className="feedback finished"><PartyPopper /> ¡Terminado!</span>
  if (!session) return <span className="feedback">Pulsa <b>Empezar</b> y toca las notas de la partitura.</span>
  if (feedback.kind === 'wrong') {
    return (
      <span className="feedback wrong" key={feedback.at}>
        Has tocado {names([feedback.played])}. Busca <b>{names(expected)}</b>
      </span>
    )
  }
  return <span className="feedback">Toca: <b>{names(expected)}</b></span>
}

interface TempoFeedbackProps {
  running: boolean
  countdown: number | null
  feedback: Feedback
  expected: number[]
  names(midis: readonly number[]): string
}

const TIMING_TEXT: Record<Timing, string> = { onTime: '¡A tiempo!', early: 'Un poco pronto', late: 'Un poco tarde' }

function TempoFeedback({ running, countdown, feedback, expected, names }: TempoFeedbackProps) {
  if (feedback.kind === 'finished') return <span className="feedback finished"><PartyPopper /> ¡Terminado!</span>
  if (!running) return <span className="feedback">Pulsa <b>Empezar</b>: tras la cuenta atrás, la partitura avanza sola.</span>
  if (countdown !== null) return <span className="countdown" aria-label="Cuenta atrás">{countdown}…</span>
  if (feedback.kind === 'timing') {
    return <span className={`feedback ${feedback.timing === 'onTime' ? 'ontime' : 'offtime'}`} key={feedback.at}>{TIMING_TEXT[feedback.timing]}</span>
  }
  if (feedback.kind === 'wrong') {
    return <span className="feedback wrong" key={feedback.at}>Has tocado {names([feedback.played])}</span>
  }
  return <span className="feedback">{expected.length > 0 ? <>Toca: <b>{names(expected)}</b></> : '…'}</span>
}
